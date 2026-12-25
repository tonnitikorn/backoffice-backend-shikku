import { ClientSession, Types } from 'mongoose';
import { withTransaction } from '../config/db';
import { Account } from '../models/Account';
import { Contact } from '../models/Contact';
import { JournalEntry } from '../models/JournalEntry';
import { Payment } from '../models/Payment';
import { Sale } from '../models/Sale';
import { ISalesDoc, SalesDoc, SalesDocType, SALES_DOC_PREFIX } from '../models/SalesDoc';
import { ApiError } from '../utils/ApiError';
import { recordAudit } from './auditService';
import { getDailyReceipt, markExported, parseDateKey } from './accountingService';
import { accountBySystemKey, assertDateKey, bangkokDateKey, getLockDate, nextDocNo, postJournal, PostLine, reverseJournal } from './ledgerService';

export interface SalesLineInput {
  description: string;
  code?: string;
  qty: number;
  unit?: string;
  unitPrice: number;
  discount?: number;
  vatRate: number;
}

/** Same VAT method as PEAK and the expense side: once per rate on the group total, spread back over the lines. */
export function computeSales(priceType: 'include' | 'exclude' | 'none', input: SalesLineInput[]) {
  const lines = input.map((l) => {
    const discount = l.discount ?? 0;
    const amount = Math.round(l.qty * l.unitPrice) - discount;
    if (amount < 0) throw ApiError.badRequest(`ส่วนลดเกินมูลค่าบรรทัด: ${l.description}`);
    const vatRate = priceType === 'none' ? 0 : l.vatRate;
    return { ...l, discount, vatRate, amount, base: amount, vat: 0 };
  });
  for (const rate of [...new Set(lines.map((l) => l.vatRate).filter((r) => r > 0))]) {
    const group = lines.filter((l) => l.vatRate === rate);
    const groupAmount = group.reduce((s, l) => s + l.amount, 0);
    const groupVat = priceType === 'include' ? groupAmount - Math.round((groupAmount * 100) / (100 + rate)) : Math.round((groupAmount * rate) / 100);
    let left = groupVat;
    group.forEach((l, i) => {
      const share = i === group.length - 1 ? left : Math.round((groupVat * l.amount) / (groupAmount || 1));
      left -= share;
      l.vat = share;
      l.base = priceType === 'include' ? l.amount - share : l.amount;
    });
  }
  const base = lines.reduce((s, l) => s + l.base, 0);
  const vat = lines.reduce((s, l) => s + l.vat, 0);
  return { lines, base, vat, total: base + vat };
}

export interface SalesDocInput {
  docType: SalesDocType;
  dateKey: string;
  dueDateKey?: string;
  branchId: string;
  contactId?: string;
  customerName?: string;
  priceType: 'include' | 'exclude' | 'none';
  lines: SalesLineInput[];
  notes?: string;
  refDocId?: string;
  reason?: string;
  paymentAccountId?: string;
}

async function buildFields(input: SalesDocInput) {
  assertDateKey(input.dateKey);
  if (input.dueDateKey) assertDateKey(input.dueDateKey, 'dueDate');
  let customer: ISalesDoc['customer'] = { name: input.customerName?.trim() || 'ลูกค้าทั่วไป' };
  if (input.contactId) {
    const c = await Contact.findById(input.contactId).lean();
    if (!c) throw ApiError.badRequest('ไม่พบลูกค้า');
    customer = { name: c.name, taxId: c.taxId, branchCode: c.branchCode, address: c.address };
  }
  if (input.docType === 'credit_note') {
    if (!input.refDocId) throw ApiError.badRequest('ใบลดหนี้ต้องอ้างอิงเอกสารเดิม');
    const ref = await SalesDoc.findById(input.refDocId).lean();
    if (!ref || ref.status !== 'issued' || !['invoice', 'receipt'].includes(ref.docType)) throw ApiError.badRequest('ใบลดหนี้อ้างอิงได้เฉพาะใบแจ้งหนี้/ใบเสร็จที่ออกแล้ว');
    if (!input.reason?.trim()) throw ApiError.badRequest('ใบลดหนี้ต้องระบุเหตุผล');
  }
  return {
    docType: input.docType,
    dateKey: input.dateKey,
    dueDateKey: input.dueDateKey || undefined,
    branchId: input.branchId,
    contactId: input.contactId || undefined,
    customer,
    priceType: input.priceType,
    notes: input.notes,
    refDocId: input.refDocId || undefined,
    reason: input.reason,
    paymentAccountId: input.paymentAccountId || undefined,
    ...computeSales(input.priceType, input.lines),
  };
}

export async function createDraft(input: SalesDocInput, userId: string) {
  const doc = await SalesDoc.create({ ...(await buildFields(input)), createdBy: userId });
  await recordAudit({ userId, action: 'salesDoc.create', entityType: 'SalesDoc', entityId: doc._id.toString(), after: doc.toObject() });
  return doc;
}

export async function updateDraft(id: string, input: SalesDocInput, userId: string) {
  const before = await SalesDoc.findById(id);
  if (!before) throw ApiError.notFound();
  if (before.status !== 'draft') throw ApiError.badRequest('แก้ไขได้เฉพาะเอกสารร่าง');
  if (before.source) throw ApiError.badRequest('ใบเสร็จรายวันจากหน้าร้านแก้ไขไม่ได้');
  const after = await SalesDoc.findByIdAndUpdate(id, { $set: await buildFields({ ...input, docType: before.docType }) }, { new: true, runValidators: true });
  await recordAudit({ userId, action: 'salesDoc.update', entityType: 'SalesDoc', entityId: id, before: before.toObject(), after: after?.toObject() });
  return after!;
}

async function moneyAccount(accountId: string | undefined, session: ClientSession) {
  if (!accountId) throw ApiError.badRequest('เลือกบัญชีรับ/จ่ายเงิน (เงินสด/ธนาคาร)');
  const acc = await Account.findById(accountId).session(session);
  if (!acc || acc.type !== 'asset' || acc.isHeader || !acc.active) throw ApiError.badRequest('บัญชีรับ/จ่ายเงินต้องเป็นบัญชีสินทรัพย์ (เงินสด/ธนาคาร)');
  return acc;
}

/** Ledger lines for issuing a document (none for quotations). */
async function issueLines(doc: ISalesDoc, session: ClientSession): Promise<PostLine[]> {
  const common = { branchId: doc.branchId, contactId: doc.contactId };
  const sales = await accountBySystemKey('sales', session);
  const vat = await accountBySystemKey('output_vat', session);
  if (doc.docType === 'credit_note') {
    const returns = await accountBySystemKey('sales_returns', session);
    const creditAcc = doc.paymentAccountId ? await moneyAccount(doc.paymentAccountId.toString(), session) : await accountBySystemKey('receivable', session);
    return [
      { ...common, accountId: returns._id, description: doc.reason, debit: doc.base },
      { ...common, accountId: vat._id, description: 'ภาษีขาย (ลดหนี้)', debit: doc.vat },
      { ...common, accountId: creditAcc._id, description: doc.customer.name, credit: doc.total },
    ];
  }
  const credit: PostLine[] = [
    { ...common, accountId: sales._id, description: doc.customer.name, credit: doc.base },
    { ...common, accountId: vat._id, description: 'ภาษีขาย', credit: doc.vat },
  ];
  if (doc.docType === 'invoice') return [{ ...common, accountId: (await accountBySystemKey('receivable', session))._id, description: doc.customer.name, debit: doc.total }, ...credit];
  if (doc.paymentSplit?.length) return [...doc.paymentSplit.map((p) => ({ ...common, accountId: p.accountId, description: p.label, debit: p.amount })), ...credit];
  const acc = await moneyAccount(doc.paymentAccountId?.toString(), session);
  return [{ ...common, accountId: acc._id, description: doc.customer.name, debit: doc.total }, ...credit];
}

export async function issue(id: string, userId: string, session?: ClientSession) {
  const run = async (s: ClientSession) => {
    const doc = await SalesDoc.findById(id).session(s);
    if (!doc) throw ApiError.notFound();
    if (doc.status !== 'draft') throw ApiError.badRequest('ออกเอกสารได้เฉพาะเอกสารร่าง');
    if (doc.total <= 0) throw ApiError.badRequest('ยอดเอกสารต้องมากกว่า 0');
    if (doc.docType === 'credit_note') {
      const ref = await SalesDoc.findById(doc.refDocId).session(s);
      const priorCredits = await SalesDoc.find({ docType: 'credit_note', refDocId: doc.refDocId, status: 'issued' }).session(s);
      const credited = priorCredits.reduce((t, c) => t + c.total, 0);
      if (!ref || credited + doc.total > ref.total) throw ApiError.badRequest('ยอดลดหนี้รวมเกินมูลค่าเอกสารเดิม');
    }
    const docNo = await nextDocNo(SALES_DOC_PREFIX[doc.docType], doc.dateKey, s);
    const set: Record<string, unknown> = { status: 'issued', docNo, issuedBy: userId, issuedAt: new Date() };
    if (doc.docType !== 'quotation') {
      const entry = await postJournal(
        { dateKey: doc.dateKey, memo: `${docNo} ${doc.customer.name}`, sourceType: doc.source ? 'sales_receipt' : 'sales_doc', sourceId: doc._id, sourceDocNo: docNo, lines: await issueLines(doc, s), createdBy: userId },
        s,
      );
      set.journalEntryId = entry._id;
      if (doc.docType === 'receipt') set.paidTotal = doc.total;
    }
    await SalesDoc.updateOne({ _id: doc._id }, { $set: set }, { session: s });
    return (await SalesDoc.findById(id).session(s))!;
  };
  const result = session ? await run(session) : await withTransaction(run);
  await recordAudit({ userId, action: 'salesDoc.issue', entityType: 'SalesDoc', entityId: id, after: { docNo: result.docNo } });
  return result;
}

/** Settle (part of) an invoice: cash/bank in, plus any tax the customer withheld from us. */
export async function receivePayment(id: string, input: { dateKey: string; accountId: string; amount: number; whtAmount?: number }, userId: string) {
  assertDateKey(input.dateKey);
  const result = await withTransaction(async (session) => {
    const doc = await SalesDoc.findById(id).session(session);
    if (!doc) throw ApiError.notFound();
    if (doc.docType !== 'invoice' || doc.status !== 'issued') throw ApiError.badRequest('รับชำระได้เฉพาะใบแจ้งหนี้ที่ออกแล้ว');
    const wht = input.whtAmount ?? 0;
    const settle = input.amount + wht;
    const credited = (await SalesDoc.find({ docType: 'credit_note', refDocId: doc._id, status: 'issued' }).session(session)).reduce((t, c) => t + c.total, 0);
    if (settle <= 0 || doc.paidTotal + settle > doc.total - credited) throw ApiError.badRequest('ยอดรับชำระเกินยอดค้าง');
    const acc = await moneyAccount(input.accountId, session);
    const receiptNo = await nextDocNo('RE', input.dateKey, session);
    const common = { branchId: doc.branchId, contactId: doc.contactId };
    const lines: PostLine[] = [{ ...common, accountId: acc._id, description: doc.customer.name, debit: input.amount }];
    if (wht > 0) lines.push({ ...common, accountId: (await accountBySystemKey('wht_receivable', session))._id, description: 'ภาษีถูกหัก ณ ที่จ่าย', debit: wht });
    lines.push({ ...common, accountId: (await accountBySystemKey('receivable', session))._id, description: `${doc.docNo}`, credit: settle });
    const entry = await postJournal({ dateKey: input.dateKey, memo: `${receiptNo} รับชำระ ${doc.docNo}`, sourceType: 'payment_received', sourceId: doc._id, sourceDocNo: receiptNo, lines, createdBy: userId }, session);
    await SalesDoc.updateOne(
      { _id: doc._id },
      { $push: { payments: { receiptNo, dateKey: input.dateKey, accountId: acc._id, amount: input.amount, whtAmount: wht, journalEntryId: entry._id } }, $inc: { paidTotal: settle } },
      { session },
    );
    return SalesDoc.findById(id).session(session);
  });
  await recordAudit({ userId, action: 'salesDoc.receivePayment', entityType: 'SalesDoc', entityId: id, after: input });
  return result!;
}

export async function voidDoc(id: string, reason: string, userId: string) {
  const result = await withTransaction(async (session) => {
    const doc = await SalesDoc.findById(id).session(session);
    if (!doc) throw ApiError.notFound();
    if (doc.status === 'voided') throw ApiError.badRequest('เอกสารถูกยกเลิกแล้ว');
    if (doc.docType !== 'credit_note' && (await SalesDoc.exists({ docType: 'credit_note', refDocId: doc._id, status: 'issued' }).session(session))) {
      throw ApiError.badRequest('มีใบลดหนี้อ้างอิงเอกสารนี้ ยกเลิกใบลดหนี้ก่อน');
    }
    const lock = await getLockDate();
    const today = bangkokDateKey();
    const journalIds = [...doc.payments.filter((p) => !p.voided).map((p) => p.journalEntryId), doc.journalEntryId].filter(Boolean) as Types.ObjectId[];
    for (const jid of journalIds) {
      const entry = await JournalEntry.findById(jid).session(session);
      const dateKey = entry && (!lock || entry.dateKey > lock) ? entry.dateKey : today;
      await reverseJournal(jid, { dateKey, memo: `ยกเลิก ${doc.docNo}: ${reason}`, createdBy: userId }, session);
    }
    const set: Record<string, unknown> = { status: 'voided', voidedBy: userId, voidedAt: new Date(), voidReason: reason, 'payments.$[].voided': true };
    if (doc.source) set.voidedSource = doc.source;
    await SalesDoc.updateOne({ _id: doc._id }, { $set: set, $unset: { source: 1 } }, { session });
    return SalesDoc.findById(id).session(session);
  });
  await recordAudit({ userId, action: 'salesDoc.void', entityType: 'SalesDoc', entityId: id, after: { reason } });
  return result!;
}

/** Copy a quotation into a draft invoice or receipt. */
export async function convertQuotation(id: string, docType: 'invoice' | 'receipt', userId: string) {
  const qt = await SalesDoc.findById(id).lean();
  if (!qt || qt.docType !== 'quotation' || qt.status !== 'issued') throw ApiError.badRequest('แปลงได้เฉพาะใบเสนอราคาที่ออกแล้ว');
  return createDraft(
    {
      docType,
      dateKey: bangkokDateKey(),
      branchId: qt.branchId.toString(),
      contactId: qt.contactId?.toString(),
      customerName: qt.customer.name,
      priceType: qt.priceType,
      lines: qt.lines.map(({ description, code, qty, unit, unitPrice, discount, vatRate }) => ({ description, code, qty, unit, unitPrice, discount, vatRate })),
      notes: qt.notes,
      refDocId: qt._id.toString(),
    },
    userId,
  );
}

// --- Daily POS takings → one RT per branch-day ---

/** Cash vs everything else (transfer, QR, platform, online) for the completed POS bills of a branch-day. */
async function dailyPaymentSplit(branchId: string, dateKey: string, session: ClientSession) {
  const start = parseDateKey(dateKey);
  const end = new Date(start.getTime() + 86400000);
  const saleIds = await Sale.find({ branchId, status: 'completed', createdAt: { $gte: start, $lt: end } }).session(session).distinct('_id');
  const rows = await Payment.aggregate<{ _id: string; amount: number }>([
    { $match: { parentType: 'Sale', parentId: { $in: saleIds } } },
    { $group: { _id: '$method', amount: { $sum: '$amount' } } },
  ]).session(session);
  const cash = rows.filter((r) => r._id === 'cash').reduce((s, r) => s + r.amount, 0);
  const other = rows.filter((r) => r._id !== 'cash').reduce((s, r) => s + r.amount, 0);
  const split = [];
  if (cash) split.push({ accountId: (await accountBySystemKey('cash', session))._id, amount: cash, label: 'รับเงินสดหน้าร้าน' });
  if (other) split.push({ accountId: (await accountBySystemKey('bank', session))._id, amount: other, label: 'รับโอน/QR/แพลตฟอร์ม/Online' });
  return split;
}

export async function postDailyReceipt(branchId: string, dateKey: string, userId: string) {
  const receipt = await getDailyReceipt(branchId, dateKey);
  if (receipt.saleCount === 0) throw ApiError.badRequest('ไม่มียอดขายในวันนี้');
  if (receipt.unmapped.length > 0) throw ApiError.badRequest('ยังมีสินค้าที่ไม่ได้จับคู่ P-code', { unmapped: receipt.unmapped });
  if (receipt.total !== receipt.expectedTotal) throw ApiError.badRequest('ยอดรวมใบไม่ตรงกับยอดบิล');
  if (await SalesDoc.exists({ 'source.type': 'daily_sales', 'source.branchId': branchId, 'source.dateKey': dateKey })) throw ApiError.conflict('วันนี้ลงบัญชีแล้ว');

  const doc = await withTransaction(async (session) => {
    const split = await dailyPaymentSplit(branchId, dateKey, session);
    const paid = split.reduce((s, p) => s + p.amount, 0);
    if (paid !== receipt.total) throw ApiError.badRequest(`ยอดรับชำระ (${paid / 100}) ไม่ตรงกับยอดขาย (${receipt.total / 100})`);
    const [draft] = await SalesDoc.create(
      [
        {
          docType: 'receipt',
          dateKey,
          branchId,
          customer: { name: 'ลูกค้าทั่วไป', address: '-' },
          ...computeSales(
            'include',
            receipt.lines.map((l) => ({ description: l.peakName, code: l.peakCode, qty: l.qty, unit: l.unit, unitPrice: l.unitPrice, vatRate: 7 })),
          ),
          priceType: 'include',
          paymentSplit: split,
          source: { type: 'daily_sales', branchId, dateKey },
          notes: `สรุปยอดขายหน้าร้าน ${receipt.saleCount} บิล`,
          createdBy: userId,
        },
      ],
      { session },
    );
    return issue(draft._id.toString(), userId, session);
  });
  // Keep the phase-1 snapshot so later bill edits show up as "changed after posting".
  await markExported({ branchId, dateKey, peakDocNo: doc.docNo, userId });
  return doc;
}

/** Post every ready branch-day in a range; days that are not ready are reported, not forced. */
export async function postDailyRange(params: { fromKey: string; toKey: string; branchId?: string }, userId: string) {
  const { buildDailyReceipts } = await import('./accountingService');
  const receipts = await buildDailyReceipts(params);
  const posted: string[] = [];
  const skipped: { branchId: string; dateKey: string; reason: string }[] = [];
  for (const r of receipts) {
    if (r.status === 'empty') continue;
    if (r.status !== 'ready' && r.status !== 'exported') {
      skipped.push({ branchId: r.branchId, dateKey: r.dateKey, reason: r.status });
      continue;
    }
    if (await SalesDoc.exists({ 'source.type': 'daily_sales', 'source.branchId': r.branchId, 'source.dateKey': r.dateKey })) continue;
    try {
      const doc = await postDailyReceipt(r.branchId, r.dateKey, userId);
      posted.push(doc.docNo!);
    } catch (e) {
      skipped.push({ branchId: r.branchId, dateKey: r.dateKey, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { posted, skipped };
}
