import { Types } from 'mongoose';
import { Sale } from '../models/Sale';
import { SaleItem } from '../models/SaleItem';
import { ProductSku } from '../models/ProductSku';
import { Product } from '../models/Product';
import { Branch } from '../models/Branch';
import { Refund } from '../models/Refund';
import { Order } from '../models/Order';
import { DailySales } from '../models/DailySales';
import { PeakItemMapping, IPeakItemMapping } from '../models/PeakItemMapping';
import { AccountingDailySummary, IAccountingDailySummary, IAccountingLine } from '../models/AccountingDailySummary';
import { SETTING_KEYS } from '../models/Setting';
import { getSetting } from './settingsService';
import { recordAudit } from './auditService';
import { ApiError } from '../utils/ApiError';

// ---------------------------------------------------------------------------
// Dates: the receipt is per Bangkok calendar day (UTC+7, no DST), whatever the
// server's own timezone is.
// ---------------------------------------------------------------------------

const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_RANGE_DAYS = 62;

export function parseDateKey(dateKey: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) throw ApiError.badRequest('date must be YYYY-MM-DD');
  const start = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - BANGKOK_OFFSET_MS);
  if (toDateKey(start) !== dateKey) throw ApiError.badRequest('Invalid date');
  return start; // instant of Bangkok midnight
}

export function toDateKey(instant: Date): string {
  return new Date(instant.getTime() + BANGKOK_OFFSET_MS).toISOString().slice(0, 10);
}

function dateKeysBetween(fromKey: string, toKey: string): string[] {
  const from = parseDateKey(fromKey).getTime();
  const to = parseDateKey(toKey).getTime();
  if (to < from) throw ApiError.badRequest('to must not be before from');
  const days = Math.round((to - from) / DAY_MS) + 1;
  if (days > MAX_RANGE_DAYS) throw ApiError.badRequest(`Date range is limited to ${MAX_RANGE_DAYS} days`);
  return Array.from({ length: days }, (_, i) => toDateKey(new Date(from + i * DAY_MS)));
}

// ---------------------------------------------------------------------------
// Pure calculations (spec 2.4 / 4.3). All money is integer satang.
// ---------------------------------------------------------------------------

/** VAT-inclusive amount -> amount before 7% VAT, rounded half up to the satang, as PEAK does. */
export function vatBaseOf(amountInclVat: number): number {
  return Math.round((amountInclVat * 100) / 107);
}

/** PEAK takes the VAT base from the document total, not from the sum of the line bases. */
export function vatTotals(total: number) {
  const vatBase = vatBaseOf(total);
  return { total, vatBase, vat: total - vatBase };
}

/**
 * Spreads a bill-level discount (cart promotion / coupon) over the bill's lines in
 * proportion to their value, using largest remainders so the lines sum exactly to
 * the bill's net total. Lines worth 0 (giveaways) stay 0.
 */
export function allocateBillDiscount(lineTotals: number[], netTotal: number): number[] {
  const gross = lineTotals.reduce((a, b) => a + b, 0);
  const discount = gross - netTotal;
  if (discount <= 0 || gross === 0) return [...lineTotals];
  if (netTotal <= 0) return lineTotals.map(() => 0);

  const exact = lineTotals.map((t) => (t * netTotal) / gross);
  const result = exact.map(Math.floor);
  let leftover = netTotal - result.reduce((a, b) => a + b, 0);
  const order = exact.map((v, i) => ({ i, frac: v - Math.floor(v) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (leftover <= 0) break;
    if (lineTotals[i] === 0) continue;
    result[i] += 1;
    leftover -= 1;
  }
  return result;
}

/**
 * PEAK lines carry a whole-satang unit price. When an allocated amount does not
 * divide evenly by qty, split it: `remainder` units one satang dearer, the rest at
 * the base price. The pieces always add back to `amount`.
 */
export function splitToUnitPrices(amount: number, qty: number): { unitPrice: number; qty: number }[] {
  if (qty <= 0) return [];
  const unit = Math.floor(amount / qty);
  const remainder = amount - unit * qty;
  const parts: { unitPrice: number; qty: number }[] = [];
  if (remainder > 0) parts.push({ unitPrice: unit + 1, qty: remainder });
  if (qty - remainder > 0) parts.push({ unitPrice: unit, qty: qty - remainder });
  return parts;
}

type MappingRule = Pick<IPeakItemMapping, 'peakCode' | 'peakName' | 'unit' | 'productIds' | 'categoryIds' | 'power' | 'priority'>;

function powerMatches(rule: MappingRule['power'], power: number | null | undefined) {
  if (!rule) return true;
  const hasPower = power !== undefined && power !== null && power !== 0;
  return rule === 'nonzero' ? hasPower : !hasPower;
}

/** Best mapping for one SKU, or null when nothing matches (the day then cannot be filed). */
export function pickMapping(
  mappings: MappingRule[],
  sku: { productId: string; categoryId?: string | null; power?: number | null },
): MappingRule | null {
  let best: { m: MappingRule; specificity: number } | null = null;
  for (const m of mappings) {
    const byProduct = m.productIds.some((id) => id.toString() === sku.productId);
    const byCategory = !byProduct && Boolean(sku.categoryId) && m.categoryIds.some((id) => id.toString() === sku.categoryId);
    if (!byProduct && !byCategory) continue;
    if (!powerMatches(m.power, sku.power)) continue;
    const specificity = byProduct ? 1 : 0;
    if (!best || m.priority > best.m.priority || (m.priority === best.m.priority && specificity > best.specificity)) {
      best = { m, specificity };
    }
  }
  return best?.m ?? null;
}

/** Merge lines with the same P-code and unit price; priced lines first, giveaways (0 baht) last. */
export function mergeLines(lines: IAccountingLine[]): IAccountingLine[] {
  const merged = new Map<string, IAccountingLine>();
  for (const l of lines) {
    const key = `${l.peakCode}|${l.unitPrice}`;
    const existing = merged.get(key);
    if (existing) {
      existing.qty += l.qty;
      existing.amount += l.amount;
    } else {
      merged.set(key, { ...l });
    }
  }
  return [...merged.values()].sort(
    (a, b) => Number(a.unitPrice === 0) - Number(b.unitPrice === 0) || a.peakCode.localeCompare(b.peakCode) || b.unitPrice - a.unitPrice,
  );
}

// ---------------------------------------------------------------------------
// Building the branch-day receipts from POS sales
// ---------------------------------------------------------------------------

export interface UnmappedItem {
  skuId: string;
  skuCode: string;
  productName: string;
  qty: number;
  amount: number;
}

export interface DailyReceipt {
  branchId: string;
  dateKey: string;
  saleCount: number;
  lines: (IAccountingLine & { vatBase: number })[];
  total: number;
  vatBase: number;
  vat: number;
  expectedTotal: number; // sum of the bills' net totals
  unmapped: UnmappedItem[];
  refunds: { count: number; total: number };
  onlineOrders: { count: number; total: number };
  dayClosed: boolean;
  exported: null | {
    exportedAt: Date;
    exportedBy: string;
    peakDocNo?: string;
    total: number;
    changedSinceExport: boolean;
    totalDifference: number;
  };
  status: 'empty' | 'unmapped' | 'mismatch' | 'ready' | 'exported' | 'changed';
}

interface SaleLineSource {
  skuId: string;
  qty: number;
  lineTotal: number;
}

function sameLines(a: IAccountingLine[], b: IAccountingLine[]) {
  if (a.length !== b.length) return false;
  const key = (l: IAccountingLine) => `${l.peakCode}|${l.unitPrice}|${l.qty}`;
  const sa = a.map(key).sort();
  const sb = b.map(key).sort();
  return sa.every((v, i) => v === sb[i]);
}

/** Receipts for every (branch, day) in the range. One query per collection, whatever the range. */
export async function buildDailyReceipts(params: { fromKey: string; toKey: string; branchId?: string }): Promise<DailyReceipt[]> {
  const dateKeys = dateKeysBetween(params.fromKey, params.toKey);
  const rangeStart = parseDateKey(params.fromKey);
  const rangeEnd = new Date(parseDateKey(params.toKey).getTime() + DAY_MS);
  const createdAt = { $gte: rangeStart, $lt: rangeEnd };

  const branchFilter: Record<string, unknown> = { active: true };
  if (params.branchId) {
    if (!Types.ObjectId.isValid(params.branchId)) throw ApiError.badRequest('รหัสสาขาไม่ถูกต้อง');
    branchFilter._id = new Types.ObjectId(params.branchId);
    delete branchFilter.active;
  }
  const branches = await Branch.find(branchFilter, { _id: 1 }).lean();
  const branchIds = branches.map((b) => b._id);
  if (params.branchId && branchIds.length === 0) throw ApiError.notFound('ไม่พบสาขา');

  // Edited bills: the voided original is excluded by status, the replacement keeps the original's createdAt.
  const [sales, mappings, refunds, orders, closedDays, snapshots] = await Promise.all([
    Sale.find({ status: 'completed', branchId: { $in: branchIds }, createdAt }, { branchId: 1, netTotal: 1, createdAt: 1 }).lean(),
    PeakItemMapping.find({ active: true }).lean(),
    Refund.find({ status: 'approved', branchId: { $in: branchIds }, createdAt }, { branchId: 1, totalRefundAmount: 1, createdAt: 1 }).lean(),
    Order.find({ branchId: { $in: branchIds }, createdAt, orderStatus: { $ne: 'cancelled' } }, { branchId: 1, netTotal: 1, createdAt: 1 }).lean(),
    // DailySales.date is "local midnight" in whatever timezone the server ran in (Bangkok or UTC); both fall inside the Bangkok day.
    DailySales.find({ branchId: { $in: branchIds }, date: { $gte: rangeStart, $lt: rangeEnd }, closedStatus: 'closed' }, { branchId: 1, date: 1 }).lean(),
    AccountingDailySummary.find({ branchId: { $in: branchIds }, dateKey: { $in: dateKeys } }).lean(),
  ]);

  const items = await SaleItem.find({ saleId: { $in: sales.map((s) => s._id) } }, { saleId: 1, skuId: 1, qty: 1, lineTotal: 1 }).lean();
  const skuIds = [...new Set(items.map((i) => i.skuId.toString()))];
  const skus = await ProductSku.find({ _id: { $in: skuIds } }, { productId: 1, power: 1, skuCode: 1 }).lean();
  const products = await Product.find({ _id: { $in: [...new Set(skus.map((s) => s.productId.toString()))] } }, { name: 1, categoryId: 1 }).lean();
  const productById = new Map(products.map((p) => [p._id.toString(), p]));
  const skuById = new Map(skus.map((s) => [s._id.toString(), s]));

  const itemsBySale = new Map<string, SaleLineSource[]>();
  for (const it of items) {
    const key = it.saleId.toString();
    const list = itemsBySale.get(key) ?? [];
    list.push({ skuId: it.skuId.toString(), qty: it.qty, lineTotal: it.lineTotal });
    itemsBySale.set(key, list);
  }

  type Acc = { saleCount: number; expected: number; lines: IAccountingLine[]; unmapped: Map<string, UnmappedItem> };
  const acc = new Map<string, Acc>();
  const bucket = (branchId: string, dateKey: string) => {
    const k = `${branchId}|${dateKey}`;
    let a = acc.get(k);
    if (!a) {
      a = { saleCount: 0, expected: 0, lines: [], unmapped: new Map() };
      acc.set(k, a);
    }
    return a;
  };

  for (const sale of sales) {
    const a = bucket(sale.branchId.toString(), toDateKey(sale.createdAt));
    a.saleCount += 1;
    a.expected += sale.netTotal;
    const lines = itemsBySale.get(sale._id.toString()) ?? [];
    const allocated = allocateBillDiscount(
      lines.map((l) => l.lineTotal),
      sale.netTotal,
    );
    lines.forEach((line, idx) => {
      const sku = skuById.get(line.skuId);
      const product = sku ? productById.get(sku.productId.toString()) : undefined;
      const mapping = sku
        ? pickMapping(mappings, { productId: sku.productId.toString(), categoryId: product?.categoryId?.toString() ?? null, power: sku.power })
        : null;
      if (!mapping) {
        const u = a.unmapped.get(line.skuId) ?? { skuId: line.skuId, skuCode: sku?.skuCode ?? '?', productName: product?.name ?? '(ไม่พบสินค้า)', qty: 0, amount: 0 };
        u.qty += line.qty;
        u.amount += allocated[idx];
        a.unmapped.set(line.skuId, u);
        return;
      }
      for (const part of splitToUnitPrices(allocated[idx], line.qty)) {
        a.lines.push({ peakCode: mapping.peakCode, peakName: mapping.peakName, unit: mapping.unit, qty: part.qty, unitPrice: part.unitPrice, amount: part.qty * part.unitPrice });
      }
    });
  }

  const sumBy = (rows: { branchId: Types.ObjectId; createdAt: Date }[], value: (r: never) => number) => {
    const m = new Map<string, { count: number; total: number }>();
    for (const r of rows) {
      const k = `${r.branchId.toString()}|${toDateKey(r.createdAt)}`;
      const cur = m.get(k) ?? { count: 0, total: 0 };
      cur.count += 1;
      cur.total += value(r as never);
      m.set(k, cur);
    }
    return m;
  };
  const refundsByDay = sumBy(refunds, (r: { totalRefundAmount: number }) => r.totalRefundAmount);
  const ordersByDay = sumBy(orders, (o: { netTotal: number }) => o.netTotal);
  const closed = new Set(closedDays.map((d) => `${d.branchId.toString()}|${toDateKey(d.date)}`));
  const snapshotByDay = new Map(snapshots.map((s) => [`${s.branchId.toString()}|${s.dateKey}`, s]));

  const receipts: DailyReceipt[] = [];
  for (const b of branchIds) {
    const branchId = b.toString();
    for (const dateKey of dateKeys) {
      const k = `${branchId}|${dateKey}`;
      const a = acc.get(k);
      const lines = mergeLines(a?.lines ?? []).map((l) => ({ ...l, vatBase: vatBaseOf(l.amount) }));
      const totals = vatTotals(lines.reduce((s, l) => s + l.amount, 0));
      const unmapped = [...(a?.unmapped.values() ?? [])];
      const expectedTotal = a?.expected ?? 0;
      const snap = snapshotByDay.get(k);
      const changedSinceExport = Boolean(snap) && (snap!.total !== totals.total || !sameLines(snap!.lines, lines));

      let status: DailyReceipt['status'];
      if (snap) status = changedSinceExport ? 'changed' : 'exported';
      else if (!a || a.saleCount === 0) status = 'empty';
      else if (unmapped.length > 0) status = 'unmapped';
      else if (totals.total !== expectedTotal) status = 'mismatch';
      else status = 'ready';

      receipts.push({
        branchId,
        dateKey,
        saleCount: a?.saleCount ?? 0,
        lines,
        ...totals,
        expectedTotal,
        unmapped,
        refunds: refundsByDay.get(k) ?? { count: 0, total: 0 },
        onlineOrders: ordersByDay.get(k) ?? { count: 0, total: 0 },
        dayClosed: closed.has(k),
        exported: snap
          ? {
              exportedAt: snap.exportedAt,
              exportedBy: snap.exportedBy.toString(),
              peakDocNo: snap.peakDocNo,
              total: snap.total,
              changedSinceExport,
              totalDifference: totals.total - snap.total,
            }
          : null,
        status,
      });
    }
  }
  return receipts;
}

export async function getDailyReceipt(branchId: string, dateKey: string): Promise<DailyReceipt> {
  const [receipt] = await buildDailyReceipts({ fromKey: dateKey, toKey: dateKey, branchId });
  return receipt;
}

/** Records that this branch-day was keyed into PEAK, freezing what was filed. Re-marking after a change replaces the snapshot. */
export async function markExported(params: { branchId: string; dateKey: string; peakDocNo?: string; userId: string }): Promise<IAccountingDailySummary> {
  const receipt = await getDailyReceipt(params.branchId, params.dateKey);
  if (receipt.saleCount === 0) throw ApiError.badRequest('ไม่มียอดขายในวันนี้');
  if (receipt.unmapped.length > 0) throw ApiError.badRequest('ยังมีสินค้าที่ไม่ได้จับคู่ P-code', { unmapped: receipt.unmapped });
  if (receipt.total !== receipt.expectedTotal) {
    throw ApiError.badRequest('ยอดรวมใบไม่ตรงกับยอดบิล', { total: receipt.total, expectedTotal: receipt.expectedTotal });
  }

  const before = await AccountingDailySummary.findOne({ branchId: params.branchId, dateKey: params.dateKey }).lean();
  const doc = await AccountingDailySummary.findOneAndUpdate(
    { branchId: params.branchId, dateKey: params.dateKey },
    {
      $set: {
        lines: receipt.lines.map(({ peakCode, peakName, unit, qty, unitPrice, amount }) => ({ peakCode, peakName, unit, qty, unitPrice, amount })),
        total: receipt.total,
        vatBase: receipt.vatBase,
        vat: receipt.vat,
        peakDocNo: params.peakDocNo?.trim() || undefined,
        exportedAt: new Date(),
        exportedBy: params.userId,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  await recordAudit({
    userId: params.userId,
    branchId: params.branchId,
    action: before ? 'accounting.reexport' : 'accounting.export',
    entityType: 'AccountingDailySummary',
    entityId: doc!._id.toString(),
    before: before ? { total: before.total, peakDocNo: before.peakDocNo } : null,
    after: { dateKey: params.dateKey, total: doc!.total, peakDocNo: doc!.peakDocNo },
  });
  return doc!;
}

export async function unmarkExported(params: { branchId: string; dateKey: string; userId: string }) {
  const doc = await AccountingDailySummary.findOneAndDelete({ branchId: params.branchId, dateKey: params.dateKey });
  if (!doc) throw ApiError.notFound('ยังไม่ได้ยืนยันยอดวันนี้');
  await recordAudit({
    userId: params.userId,
    branchId: params.branchId,
    action: 'accounting.unexport',
    entityType: 'AccountingDailySummary',
    entityId: doc._id.toString(),
    before: { dateKey: doc.dateKey, total: doc.total, peakDocNo: doc.peakDocNo },
  });
}

export async function getBranchesWithPeakLabels() {
  const [branches, labels] = await Promise.all([
    Branch.find({}, { name: 1, code: 1, active: 1 }).sort({ name: 1 }).lean(),
    getSetting<Record<string, string>>(SETTING_KEYS.peakBranchLabels),
  ]);
  return branches.map((b) => ({ _id: b._id.toString(), name: b.name, code: b.code, active: b.active, peakLabel: labels?.[b._id.toString()] ?? '' }));
}
