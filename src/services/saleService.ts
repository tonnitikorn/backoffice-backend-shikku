import { Types, ClientSession } from 'mongoose';
import { Sale, ISale } from '../models/Sale';
import { SaleItem } from '../models/SaleItem';
import { Payment } from '../models/Payment';
import { ProductSku, IProductSku } from '../models/ProductSku';
import { ShiftSession } from '../models/ShiftSession';
import { Refund } from '../models/Refund';
import { Coupon } from '../models/Coupon';
import { Customer } from '../models/Customer';
import { withTransactionRetry } from '../config/db';
import { moveStock } from './inventoryService';
import { evaluateCart, applyPriceOverrides, CartLineInput } from './promotionService';
import { assertShiftIsOpenForSale, recomputeShiftAfterBillChange } from './shiftService';
import { recordAudit } from './auditService';
import { notify } from './notificationService';
import { ApiError } from '../utils/ApiError';
import { PaymentMethod, Role, SaleChannel } from '../config/constants';

export interface SaleItemInput {
  skuId: string;
  qty: number;
  /** Cashier-entered unit price in satang (0 = giveaway). Requires a reason. */
  unitPriceOverride?: number;
  overrideReason?: string;
  /** Cashier confirmed the item is on hand although the system count is short (stock may go negative). */
  allowOversell?: boolean;
}

export interface SalePaymentInput {
  method: PaymentMethod;
  amount: number;
  referenceNo?: string;
}

export interface CreateSaleInput {
  branchId: string;
  shiftSessionId: string;
  channel?: SaleChannel;
  customerId?: string;
  items: SaleItemInput[];
  payments: SalePaymentInput[];
  promotionIds?: string[]; // promotions the cashier picked; none apply otherwise
  couponCode?: string;
  idempotencyKey: string;
  soldBy: string;
}

type PreparedSale = {
  cart: ReturnType<typeof applyPriceOverrides>;
  skuMap: Map<string, IProductSku>;
  overrides: Map<string, number>;
  overrideReasons: Map<string, string>;
  oversellSkus: Set<string>;
  channel: SaleChannel;
};

/**
 * Validates a bill and prices it: hand-typed prices need a reason, every SKU
 * must exist, and split payments must sum exactly to the net total. Nothing
 * is written here.
 */
async function prepareSale(
  input: Pick<CreateSaleInput, 'branchId' | 'channel' | 'customerId' | 'items' | 'payments' | 'promotionIds' | 'couponCode'>,
  opts: { requireActiveSkus: boolean },
): Promise<PreparedSale> {
  if (input.items.length === 0) throw ApiError.badRequest('บิลต้องมีสินค้าอย่างน้อย 1 รายการ');
  const channel = input.channel ?? 'store';
  for (const item of input.items) {
    if (item.unitPriceOverride !== undefined && !item.overrideReason?.trim()) {
      throw ApiError.badRequest('กรุณาระบุเหตุผลที่แก้ราคา');
    }
  }

  const skuIds = input.items.map((i) => i.skuId);
  const skus = await ProductSku.find({ _id: { $in: skuIds } });
  if (skus.length !== new Set(skuIds).size) throw ApiError.badRequest('ไม่พบสินค้าบางรายการในระบบ');
  const skuMap = new Map(skus.map((s) => [s._id.toString(), s]));
  if (opts.requireActiveSkus) {
    for (const s of skus) {
      if (!s.active) throw ApiError.badRequest(`สินค้า ${s.skuCode} ปิดการขายอยู่`);
    }
  }

  const cartLines: CartLineInput[] = input.items.map((i) => ({ sku: skuMap.get(i.skuId)!, qty: i.qty }));
  const overrides = new Map(input.items.filter((i) => i.unitPriceOverride !== undefined).map((i) => [i.skuId, i.unitPriceOverride!]));
  const overrideReasons = new Map(input.items.filter((i) => i.overrideReason).map((i) => [i.skuId, i.overrideReason!.trim()]));
  const cart = applyPriceOverrides(
    await evaluateCart({
      branchId: input.branchId,
      channel,
      customerId: input.customerId,
      lines: cartLines,
      promotionIds: input.promotionIds,
      couponCode: input.couponCode,
    }),
    overrides,
  );

  // A giveaway-only bill (net 0) has nothing to pay; anything else needs payment lines.
  if (input.payments.length === 0 && cart.netTotal > 0) throw ApiError.badRequest('กรุณาระบุการชำระเงิน');

  const paymentSum = input.payments.reduce((sum, p) => sum + p.amount, 0);
  if (paymentSum !== cart.netTotal) {
    throw ApiError.badRequest(`ยอดชำระ (${paymentSum / 100} บาท) ต้องเท่ากับยอดสุทธิ (${cart.netTotal / 100} บาท)`, {
      paymentSum,
      netTotal: cart.netTotal,
    });
  }

  const oversellSkus = new Set(input.items.filter((i) => i.allowOversell).map((i) => i.skuId));
  return { cart, skuMap, overrides, overrideReasons, oversellSkus, channel };
}

/**
 * Writes a prepared bill inside the caller's transaction: stock out for every
 * line (ledger entries point back at the sale), then Sale/SaleItem/Payment,
 * coupon usage, customer spend and the audit entry.
 */
async function writeSale(
  session: ClientSession,
  prepared: PreparedSale,
  meta: {
    branchId: string;
    shiftSessionId: string;
    customerId?: string;
    payments: SalePaymentInput[];
    soldBy: string;
    performedBy: string;
    idempotencyKey: string;
    createdAt?: Date;
    replacesSaleId?: Types.ObjectId;
    allowOversellAll?: boolean;
    auditAction: string;
    auditExtra?: Record<string, unknown>;
  },
) {
  const { cart, skuMap, overrides, overrideReasons, oversellSkus, channel } = prepared;
  const saleId = new Types.ObjectId();
  const oversold = new Map<string, number>(); // per SKU, for the audit log
  const oversoldByLine: number[] = []; // a SKU can have a paid line and a gift line
  for (const line of cart.lines) {
    const { oversoldQty } = await moveStock({
      branchId: meta.branchId,
      skuId: line.skuId,
      type: 'sale_out',
      qty: line.qty,
      refType: 'Sale',
      refId: saleId,
      performedBy: meta.performedBy,
      saleChannel: channel === 'store' ? 'store' : 'online',
      allowOversell: meta.allowOversellAll || oversellSkus.has(line.skuId.toString()),
      session,
    });
    oversoldByLine.push(oversoldQty);
    if (oversoldQty > 0) oversold.set(line.skuId.toString(), (oversold.get(line.skuId.toString()) ?? 0) + oversoldQty);
  }

  const [saleDoc] = await Sale.create(
    [
      {
        _id: saleId,
        branchId: meta.branchId,
        shiftSessionId: meta.shiftSessionId,
        channel,
        customerId: meta.customerId,
        subtotal: cart.subtotal,
        discountTotal: cart.discountTotal,
        netTotal: cart.netTotal,
        paymentStatus: 'paid',
        status: 'completed',
        cartPromotionId: cart.cartPromotionId,
        couponId: cart.couponId,
        soldBy: meta.soldBy,
        idempotencyKey: meta.idempotencyKey,
        replacesSaleId: meta.replacesSaleId,
        ...(meta.createdAt && { createdAt: meta.createdAt }),
      },
    ],
    { session },
  );

  await SaleItem.create(
    cart.lines.map((line, i) => ({
      saleId: saleDoc._id,
      skuId: line.skuId,
      qty: line.qty,
      unitPriceAtSale: line.unitPriceFinal,
      unitCostAtSale: skuMap.get(line.skuId)!.cost,
      promotionId: line.promotionId,
      discountApplied: (line.unitPriceTiered - line.unitPriceFinal) * line.qty,
      priceOverrideReason: overrides.has(line.skuId) && !line.isGift ? overrideReasons.get(line.skuId) : undefined,
      lineTotal: line.lineTotal,
      oversoldQty: oversoldByLine[i] || undefined,
    })),
    { session, ordered: true },
  );

  if (meta.payments.length > 0) {
    await Payment.create(
      meta.payments.map((p) => ({
        parentType: 'Sale',
        parentId: saleDoc._id,
        method: p.method,
        amount: p.amount,
        referenceNo: p.referenceNo,
        createdBy: meta.performedBy,
      })),
      { session, ordered: true },
    );
  }

  if (cart.couponId) await Coupon.findByIdAndUpdate(cart.couponId, { $inc: { usedCount: 1 } }, { session });

  if (meta.customerId) {
    await Customer.findByIdAndUpdate(meta.customerId, { $inc: { totalSpend: cart.netTotal } }, { session });
  }

  await recordAudit(
    {
      userId: meta.performedBy,
      branchId: meta.branchId,
      action: meta.auditAction,
      entityType: 'Sale',
      entityId: saleDoc._id.toString(),
      after: {
        netTotal: cart.netTotal,
        itemCount: cart.lines.length,
        channel,
        priceOverrides: Object.fromEntries(overrides),
        ...(oversold.size > 0 && { oversold: Object.fromEntries(oversold) }),
        ...meta.auditExtra,
      },
    },
    session,
  );

  return saleDoc;
}

/**
 * Creates a completed in-store sale. This is the single most
 * concurrency-sensitive operation in the system (spec B6/B8):
 *   - Idempotency key short-circuits duplicate submits (double-tap, retry).
 *   - Every SKU's stock is decremented with one atomic conditional update
 *     per line, all inside the same DB transaction as the Sale/SaleItem/
 *     Payment writes, so a bill is never half-committed.
 *   - Split payments must sum exactly to the net total before anything is
 *     written.
 *   - Bounded retry only on transient transaction errors; any business
 *     rejection (insufficient stock, payment mismatch) surfaces to the
 *     caller immediately.
 */
export async function createSale(input: CreateSaleInput): Promise<ISale> {
  const existing = await Sale.findOne({ idempotencyKey: input.idempotencyKey });
  if (existing) return existing;

  if (input.items.length === 0) throw ApiError.badRequest('บิลต้องมีสินค้าอย่างน้อย 1 รายการ');
  for (const item of input.items) {
    if (item.unitPriceOverride !== undefined && !item.overrideReason?.trim()) {
      throw ApiError.badRequest('กรุณาระบุเหตุผลที่แก้ราคา');
    }
  }

  const shift = await assertShiftIsOpenForSale(input.shiftSessionId);
  if (shift.branchId.toString() !== input.branchId) {
    throw ApiError.badRequest('กะนี้ไม่ใช่ของสาขาที่เลือก');
  }

  const prepared = await prepareSale(input, { requireActiveSkus: true });

  try {
    const sale = await withTransactionRetry((session) =>
      writeSale(session, prepared, {
        branchId: input.branchId,
        shiftSessionId: input.shiftSessionId,
        customerId: input.customerId,
        payments: input.payments,
        soldBy: input.soldBy,
        performedBy: input.soldBy,
        idempotencyKey: input.idempotencyKey,
        auditAction: 'sale.create',
      }),
    );

    await notify({
      type: 'sale_completed',
      branchId: input.branchId,
      payload: { saleId: sale._id.toString(), netTotal: sale.netTotal },
    });

    return sale;
  } catch (err) {
    // Re-check idempotency: a retried request may have raced a prior
    // attempt that actually committed (e.g. client retried after a
    // network blip on the response, not the transaction itself).
    const raced = await Sale.findOne({ idempotencyKey: input.idempotencyKey });
    if (raced) return raced;
    throw err;
  }
}

export interface SaleActor {
  id: string;
  role: Role;
  branchIds: string[];
}

/**
 * Who may void/edit a bill: admins anywhere; branch managers for their
 * branches, including bills in shifts that are already closed; staff only
 * for bills in a shift of their branch that is still open. A bill with a
 * refund against it must be handled through the refund instead.
 */
async function loadModifiableSale(saleId: string, actor: SaleActor, reason: string) {
  if (!reason.trim()) throw ApiError.badRequest('กรุณาระบุเหตุผล');
  const sale = await Sale.findById(saleId);
  if (!sale) throw ApiError.notFound('ไม่พบบิล');
  if (sale.status !== 'completed') throw ApiError.conflict('บิลนี้ถูกยกเลิกไปแล้ว');
  if (actor.role !== 'admin' && !actor.branchIds.includes(sale.branchId.toString())) {
    throw ApiError.forbidden('คุณไม่มีสิทธิ์เข้าถึงสาขานี้');
  }
  const shift = await ShiftSession.findById(sale.shiftSessionId);
  if (!shift) throw ApiError.notFound('ไม่พบกะ');
  if (actor.role === 'staff' && shift.status !== 'open') {
    throw ApiError.forbidden('พนักงานแก้ไข/ยกเลิกได้เฉพาะบิลในกะที่ยังเปิดอยู่ — บิลย้อนหลังต้องให้ผู้จัดการสาขาหรือเจ้าของร้านทำ');
  }
  if (await Refund.exists({ originalType: 'Sale', originalId: sale._id, status: { $in: ['pending', 'approved'] } })) {
    throw ApiError.conflict('บิลนี้มีรายการคืนสินค้าอยู่ — ยกเลิกหรือแก้ไขบิลไม่ได้');
  }
  return { sale, shift };
}

/** Voids a bill inside the caller's transaction: stock goes back, coupon/customer totals are undone, the bill stays on record. */
async function voidSaleInSession(session: ClientSession, sale: ISale & { save: (o: { session: ClientSession }) => Promise<unknown> }, userId: string, reason: string) {
  const items = await SaleItem.find({ saleId: sale._id }).session(session);
  for (const item of items) {
    await moveStock({
      branchId: sale.branchId,
      skuId: item.skuId,
      type: 'reversal',
      qty: item.qty,
      refType: 'Sale',
      refId: sale._id,
      reason: `ยกเลิกบิล: ${reason}`,
      performedBy: userId,
      session,
    });
  }
  if (sale.couponId) await Coupon.findByIdAndUpdate(sale.couponId, { $inc: { usedCount: -1 } }, { session });
  if (sale.customerId) await Customer.findByIdAndUpdate(sale.customerId, { $inc: { totalSpend: -sale.netTotal } }, { session });

  sale.status = 'voided';
  sale.voidedAt = new Date();
  sale.voidedBy = new Types.ObjectId(userId);
  sale.voidReason = reason;
  await sale.save({ session });
}

export async function voidSale(input: { saleId: string; actor: SaleActor; reason: string }) {
  const reason = input.reason.trim();
  const { sale, shift } = await loadModifiableSale(input.saleId, input.actor, reason);

  await withTransactionRetry(async (session) => {
    const fresh = await Sale.findById(sale._id).session(session);
    if (!fresh || fresh.status !== 'completed') throw ApiError.conflict('บิลนี้ถูกยกเลิกไปแล้ว');
    await voidSaleInSession(session, fresh, input.actor.id, reason);
    await recordAudit(
      {
        userId: input.actor.id,
        branchId: sale.branchId,
        action: 'sale.void',
        entityType: 'Sale',
        entityId: sale._id.toString(),
        before: { netTotal: sale.netTotal, channel: sale.channel, status: 'completed' },
        after: { status: 'voided', reason, shiftStatus: shift.status },
      },
      session,
    );
  });

  if (shift.status !== 'open') await recomputeShiftAfterBillChange(shift._id.toString(), input.actor.id);
  return Sale.findById(sale._id);
}

export interface EditSaleInput {
  saleId: string;
  actor: SaleActor;
  reason: string;
  channel: SaleChannel;
  items: SaleItemInput[];
  payments: SalePaymentInput[];
  promotionIds?: string[];
}

/**
 * Edits a bill by voiding it and issuing a replacement in the same
 * transaction. The replacement keeps the original shift, seller, customer
 * and time, so reports and the shift summary treat it as the same sale.
 * Stock may go short on the replacement: the goods already left the shop.
 */
export async function editSale(input: EditSaleInput): Promise<ISale> {
  const reason = input.reason.trim();
  const { sale, shift } = await loadModifiableSale(input.saleId, input.actor, reason);
  const idempotencyKey = `edit-${sale._id.toString()}`;

  const prepared = await prepareSale(
    {
      branchId: sale.branchId.toString(),
      channel: input.channel,
      customerId: sale.customerId?.toString(),
      items: input.items,
      payments: input.payments,
      promotionIds: input.promotionIds,
    },
    { requireActiveSkus: false },
  );

  let replacement: ISale;
  try {
    replacement = await withTransactionRetry(async (session) => {
      const fresh = await Sale.findById(sale._id).session(session);
      if (!fresh || fresh.status !== 'completed') throw ApiError.conflict('บิลนี้ถูกยกเลิกไปแล้ว');
      await voidSaleInSession(session, fresh, input.actor.id, reason);
      const doc = await writeSale(session, prepared, {
        branchId: sale.branchId.toString(),
        shiftSessionId: sale.shiftSessionId.toString(),
        customerId: sale.customerId?.toString(),
        payments: input.payments,
        soldBy: sale.soldBy.toString(),
        performedBy: input.actor.id,
        idempotencyKey,
        createdAt: sale.createdAt,
        replacesSaleId: sale._id,
        allowOversellAll: true,
        auditAction: 'sale.edit',
        auditExtra: { replacesSaleId: sale._id.toString(), reason, before: { netTotal: sale.netTotal, channel: sale.channel }, shiftStatus: shift.status },
      });
      fresh.replacedBySaleId = doc._id;
      await fresh.save({ session });
      return doc;
    });
  } catch (err) {
    const raced = await Sale.findOne({ idempotencyKey });
    if (raced) return raced;
    throw err;
  }

  if (shift.status !== 'open') await recomputeShiftAfterBillChange(shift._id.toString(), input.actor.id);
  return replacement;
}

export async function getSale(saleId: string) {
  const sale = await Sale.findById(saleId).populate('branchId customerId soldBy');
  if (!sale) throw ApiError.notFound('ไม่พบบิล');
  const items = await SaleItem.find({ saleId }).populate({
    path: 'skuId',
    populate: [
      { path: 'productId', select: 'name' },
      { path: 'variantId', select: 'colorName' },
    ],
  });
  const payments = await Payment.find({ parentType: 'Sale', parentId: saleId });
  return { sale, items, payments };
}

export async function listSales(params: { branchId?: string | string[]; shiftSessionId?: string; from?: Date; to?: Date }) {
  const filter: Record<string, unknown> = {};
  if (params.branchId) filter.branchId = Array.isArray(params.branchId) ? { $in: params.branchId } : params.branchId;
  if (params.shiftSessionId) filter.shiftSessionId = params.shiftSessionId;
  if (params.from || params.to) {
    filter.createdAt = {};
    if (params.from) (filter.createdAt as Record<string, Date>).$gte = params.from;
    if (params.to) (filter.createdAt as Record<string, Date>).$lte = params.to;
  }
  return Sale.find(filter).sort({ createdAt: -1 }).limit(500).populate('customerId soldBy');
}
