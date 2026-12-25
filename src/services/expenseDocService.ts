import { ClientSession, Types } from 'mongoose';
import { withTransaction } from '../config/db';
import { Account } from '../models/Account';
import { Contact } from '../models/Contact';
import { ExpenseDoc, IExpenseDoc, IExpenseLine, PayMethod, PriceType } from '../models/ExpenseDoc';
import { Expense } from '../models/Expense';
import { Purchase } from '../models/Purchase';
import { Supplier } from '../models/Supplier';
import { WhtCertificate, WHT_TYPES } from '../models/WhtCertificate';
import { JournalEntry } from '../models/JournalEntry';
import { ApiError } from '../utils/ApiError';
import { recordAudit } from './auditService';
import { accountBySystemKey, assertDateKey, bangkokDateKey, getLockDate, nextCounter, nextDocNo, postJournal, PostLine, reverseJournal } from './ledgerService';

export interface ExpenseLineInput {
  accountId: string;
  description: string;
  qty: number;
  unitPrice: number;
  vatRate: number;
  whtType?: string;
  whtRate?: number;
}

/**
 * Amounts per line and for the document. VAT is worked out once per rate on the
 * group total (as on a tax invoice) and then spread over the lines, so the
 * document VAT never drifts from the vendor's invoice by summed rounding.
 */
export function computeExpense(priceType: PriceType, input: ExpenseLineInput[]) {
  const lines = input.map((l) => {
    const amount = Math.round(l.qty * l.unitPrice);
    const vatRate = priceType === 'none' ? 0 : l.vatRate;
    return { ...l, vatRate, whtRate: l.whtRate ?? 0, amount, base: amount, vat: 0, wht: 0 };
  });
  const rates = [...new Set(lines.map((l) => l.vatRate).filter((r) => r > 0))];
  for (const rate of rates) {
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
  for (const l of lines) l.wht = Math.round((l.base * l.whtRate) / 100);
  const base = lines.reduce((s, l) => s + l.base, 0);
  const vat = lines.reduce((s, l) => s + l.vat, 0);
  const wht = lines.reduce((s, l) => s + l.wht, 0);
  return { lines, base, vat, total: base + vat, wht, netPay: base + vat - wht };
}

export interface ExpenseInput {
  dateKey: string;
  branchId: string;
  contactId?: string;
  vendorName?: string;
  taxInvoiceNo?: string;
  taxInvoiceDateKey?: string;
  priceType: PriceType;
  lines: ExpenseLineInput[];
  notes?: string;
  attachments?: string[];
  payment: { method: PayMethod; accountId?: string; dateKey?: string };
}

async function buildFields(input: ExpenseInput) {
  assertDateKey(input.dateKey);
  if (input.taxInvoiceDateKey) assertDateKey(input.taxInvoiceDateKey, 'taxInvoiceDate');
  if (input.payment.dateKey) assertDateKey(input.payment.dateKey, 'paymentDate');
  for (const l of input.lines) {
    if (l.whtType && !WHT_TYPES[l.whtType]) throw ApiError.badRequest(`ประเภทหัก ณ ที่จ่ายไม่ถูกต้อง: ${l.whtType}`);
    if (l.whtType && l.whtRate === undefined) l.whtRate = WHT_TYPES[l.whtType].rate;
    if ((l.whtRate ?? 0) > 0 && !l.whtType) l.whtType = 'other';
  }
  let vendor: IExpenseDoc['vendor'] = { name: input.vendorName?.trim() || 'ผู้ขายทั่วไป', entityType: 'juristic' };
  if (input.contactId) {
    const c = await Contact.findById(input.contactId).lean();
    if (!c) throw ApiError.badRequest('ไม่พบผู้ขาย');
    vendor = { name: c.name, taxId: c.taxId, branchCode: c.branchCode, address: c.address, entityType: c.entityType };
  }
  const computed = computeExpense(input.priceType, input.lines);
  return {
    dateKey: input.dateKey,
    branchId: input.branchId,
    contactId: input.contactId || undefined,
    vendor,
    taxInvoiceNo: input.taxInvoiceNo?.trim() || undefined,
    taxInvoiceDateKey: input.taxInvoiceDateKey || undefined,
    priceType: input.priceType,
    notes: input.notes,
    attachments: input.attachments ?? [],
    payment: { method: input.payment.method, accountId: input.payment.accountId || undefined, dateKey: input.payment.dateKey || undefined },
    ...computed,
  };
}

export async function createDraft(input: ExpenseInput, userId: string, source?: IExpenseDoc['source']) {
  const fields = await buildFields(input);
  const doc = await ExpenseDoc.create({ ...fields, source, createdBy: userId });
  await recordAudit({ userId, action: 'expenseDoc.create', entityType: 'ExpenseDoc', entityId: doc._id.toString(), after: doc.toObject() });
  return doc;
}

export async function updateDraft(id: string, input: ExpenseInput, userId: string) {
  const before = await ExpenseDoc.findById(id);
  if (!before) throw ApiError.notFound();
  if (before.status !== 'draft') throw ApiError.badRequest('แก้ไขได้เฉพาะเอกสารร่าง');
  const fields = await buildFields(input);
  const after = await ExpenseDoc.findByIdAndUpdate(id, { $set: fields }, { new: true, runValidators: true });
  await recordAudit({ userId, action: 'expenseDoc.update', entityType: 'ExpenseDoc', entityId: id, before: before.toObject(), after: after?.toObject() });
  return after!;
}

async function assertPaymentAccount(accountId: string | undefined, session: ClientSession) {
  if (!accountId) throw ApiError.badRequest('เลือกบัญชีที่จ่ายเงิน (เงินสด/ธนาคาร)');
  const acc = await Account.findById(accountId).session(session);
  if (!acc || acc.type !== 'asset' || acc.isHeader || !acc.active) throw ApiError.badRequest('บัญชีที่จ่ายเงินต้องเป็นบัญชีสินทรัพย์ (เงินสด/ธนาคาร)');
  return acc;
}

function whtAccountKey(entityType: 'individual' | 'juristic') {
  return entityType === 'individual' ? 'wht_pnd3' : 'wht_pnd53';
}

/** Payment voucher number, ledger lines for the money leaving, and the 50 ทวิ when tax is withheld. */
async function paymentParts(doc: IExpenseDoc, accountId: string, dateKey: string, userId: string, session: ClientSession) {
  const payAcc = await assertPaymentAccount(accountId, session);
  const lines: PostLine[] = [{ accountId: payAcc._id, branchId: doc.branchId, contactId: doc.contactId, description: `จ่าย ${doc.vendor.name}`, credit: doc.netPay }];
  let whtCertificateId: Types.ObjectId | undefined;
  if (doc.wht > 0) {
    const whtAcc = await accountBySystemKey(whtAccountKey(doc.vendor.entityType), session);
    lines.push({ accountId: whtAcc._id, branchId: doc.branchId, contactId: doc.contactId, description: 'ภาษีหัก ณ ที่จ่าย', credit: doc.wht });
    const byType = new Map<string, { amount: number; tax: number }>();
    for (const l of doc.lines.filter((x) => x.wht > 0)) {
      const cur = byType.get(l.whtType ?? 'other') ?? { amount: 0, tax: 0 };
      cur.amount += l.base;
      cur.tax += l.wht;
      byType.set(l.whtType ?? 'other', cur);
    }
    const [cert] = await WhtCertificate.create(
      [
        {
          docNo: await nextDocNo('WT', dateKey, session),
          form: doc.vendor.entityType === 'individual' ? 'pnd3' : 'pnd53',
          dateKey,
          payee: { contactId: doc.contactId, name: doc.vendor.name, taxId: doc.vendor.taxId, address: doc.vendor.address, entityType: doc.vendor.entityType },
          items: [...byType].map(([type, v]) => ({
            row: WHT_TYPES[type]?.row ?? 6,
            incomeType: type,
            description: WHT_TYPES[type]?.label ?? type,
            dateKey,
            amount: v.amount,
            tax: v.tax,
          })),
          totalAmount: [...byType.values()].reduce((s, v) => s + v.amount, 0),
          totalTax: doc.wht,
          sourceType: 'expense',
          sourceId: doc._id,
          createdBy: userId,
        },
      ],
      { session },
    );
    whtCertificateId = cert._id;
  }
  return { lines, whtCertificateId, pvNo: await nextDocNo('PV', dateKey, session) };
}

export async function approve(id: string, userId: string) {
  const result = await withTransaction(async (session) => {
    const doc = await ExpenseDoc.findById(id).session(session);
    if (!doc) throw ApiError.notFound();
    if (doc.status !== 'draft') throw ApiError.badRequest('อนุมัติได้เฉพาะเอกสารร่าง');
    if (doc.total <= 0) throw ApiError.badRequest('ยอดเอกสารต้องมากกว่า 0');
    if (doc.vat > 0 && (!doc.taxInvoiceNo || !doc.taxInvoiceDateKey)) throw ApiError.badRequest('มีภาษีซื้อ ต้องใส่เลขที่และวันที่ใบกำกับภาษีของผู้ขาย');
    if (doc.wht > 0 && !doc.vendor.taxId) throw ApiError.badRequest('หัก ณ ที่จ่าย ต้องมีเลขผู้เสียภาษีของผู้ขาย (เลือกผู้ขายจากรายชื่อ)');

    const accounts = await Account.find({ _id: { $in: doc.lines.map((l) => l.accountId) } }).session(session);
    if (accounts.some((a) => a.isHeader || !a.active || !['expense', 'asset'].includes(a.type))) {
      throw ApiError.badRequest('บัญชีในรายการต้องเป็นบัญชีค่าใช้จ่ายหรือสินทรัพย์ที่ใช้งานอยู่');
    }

    const lines: PostLine[] = [];
    const byAccount = new Map<string, number>();
    for (const l of doc.lines) byAccount.set(l.accountId.toString(), (byAccount.get(l.accountId.toString()) ?? 0) + l.base);
    for (const [accountId, amount] of byAccount) lines.push({ accountId, branchId: doc.branchId, contactId: doc.contactId, description: doc.vendor.name, debit: amount });
    if (doc.vat > 0) lines.push({ accountId: (await accountBySystemKey('input_vat', session))._id, branchId: doc.branchId, contactId: doc.contactId, description: `ภาษีซื้อ ${doc.taxInvoiceNo}`, debit: doc.vat });

    const docNo = await nextDocNo('EXP', doc.dateKey, session);
    const set: Record<string, unknown> = { status: 'approved', docNo, approvedBy: userId, approvedAt: new Date() };
    if (doc.payment.method === 'unpaid') {
      lines.push({ accountId: (await accountBySystemKey('payable', session))._id, branchId: doc.branchId, contactId: doc.contactId, description: doc.vendor.name, credit: doc.total });
    } else {
      const payDate = doc.payment.dateKey ?? doc.dateKey;
      const parts = await paymentParts(doc, doc.payment.accountId?.toString() ?? '', payDate, userId, session);
      lines.push(...parts.lines);
      Object.assign(set, { paid: true, pvNo: parts.pvNo, whtCertificateId: parts.whtCertificateId, 'payment.dateKey': payDate });
    }
    const entry = await postJournal({ dateKey: doc.dateKey, memo: `${docNo} ${doc.vendor.name}`, sourceType: 'expense', sourceId: doc._id, sourceDocNo: docNo, lines, createdBy: userId }, session);
    set.journalEntryId = entry._id;
    await ExpenseDoc.updateOne({ _id: doc._id }, { $set: set }, { session });
    return ExpenseDoc.findById(id).session(session);
  });
  await recordAudit({ userId, action: 'expenseDoc.approve', entityType: 'ExpenseDoc', entityId: id, after: { docNo: result?.docNo } });
  return result!;
}

/** Pay an approved, unpaid expense (clears the payable). */
export async function pay(id: string, input: { dateKey: string; accountId: string }, userId: string) {
  assertDateKey(input.dateKey);
  const result = await withTransaction(async (session) => {
    const doc = await ExpenseDoc.findById(id).session(session);
    if (!doc) throw ApiError.notFound();
    if (doc.status !== 'approved' || doc.paid) throw ApiError.badRequest('จ่ายได้เฉพาะเอกสารที่อนุมัติแล้วและยังไม่จ่าย');
    if (doc.wht > 0 && !doc.vendor.taxId) throw ApiError.badRequest('หัก ณ ที่จ่าย ต้องมีเลขผู้เสียภาษีของผู้ขาย');
    const parts = await paymentParts(doc, input.accountId, input.dateKey, userId, session);
    const payable = await accountBySystemKey('payable', session);
    const entry = await postJournal(
      {
        dateKey: input.dateKey,
        memo: `${parts.pvNo} จ่าย ${doc.docNo} ${doc.vendor.name}`,
        sourceType: 'expense_payment',
        sourceId: doc._id,
        sourceDocNo: parts.pvNo,
        lines: [{ accountId: payable._id, branchId: doc.branchId, contactId: doc.contactId, description: doc.vendor.name, debit: doc.total }, ...parts.lines],
        createdBy: userId,
      },
      session,
    );
    await ExpenseDoc.updateOne(
      { _id: doc._id },
      { $set: { paid: true, pvNo: parts.pvNo, whtCertificateId: parts.whtCertificateId, paymentJournalId: entry._id, payment: { method: 'bank', accountId: input.accountId, dateKey: input.dateKey } } },
      { session },
    );
    return ExpenseDoc.findById(id).session(session);
  });
  await recordAudit({ userId, action: 'expenseDoc.pay', entityType: 'ExpenseDoc', entityId: id, after: { pvNo: result?.pvNo } });
  return result!;
}

/** Cancel: reverse every posting (dated in the original period when it is still open, otherwise today) and void the 50 ทวิ. */
export async function voidDoc(id: string, reason: string, userId: string) {
  const result = await withTransaction(async (session) => {
    const doc = await ExpenseDoc.findById(id).session(session);
    if (!doc) throw ApiError.notFound();
    if (doc.status === 'voided') throw ApiError.badRequest('เอกสารถูกยกเลิกแล้ว');
    if (doc.status === 'draft') {
      await ExpenseDoc.updateOne({ _id: doc._id }, { $set: { status: 'voided', voidedBy: userId, voidedAt: new Date(), voidReason: reason }, $unset: { source: 1 } }, { session });
      return ExpenseDoc.findById(id).session(session);
    }
    const lock = await getLockDate();
    const today = bangkokDateKey();
    for (const jid of [doc.paymentJournalId, doc.journalEntryId].filter(Boolean)) {
      const entry = await JournalEntry.findById(jid).session(session);
      const dateKey = entry && (!lock || entry.dateKey > lock) ? entry.dateKey : today;
      await reverseJournal(jid!, { dateKey, memo: `ยกเลิก ${doc.docNo}: ${reason}`, createdBy: userId }, session);
    }
    if (doc.whtCertificateId) await WhtCertificate.updateOne({ _id: doc.whtCertificateId }, { $set: { status: 'voided', voidReason: reason } }, { session });
    await ExpenseDoc.updateOne(
      { _id: doc._id },
      { $set: { status: 'voided', voidedBy: userId, voidedAt: new Date(), voidReason: reason, voidedSource: doc.source }, $unset: { source: 1 } },
      { session },
    );
    return ExpenseDoc.findById(id).session(session);
  });
  await recordAudit({ userId, action: 'expenseDoc.void', entityType: 'ExpenseDoc', entityId: id, after: { reason } });
  return result!;
}

// --- Inbox: what the shop recorded that accounting has not booked yet ---

const SHOP_CATEGORY_ACCOUNT: Record<string, string> = {
  rent: 'rent_expense',
  electricity: 'electricity_expense',
  water: 'water_expense',
  shipping: 'shipping_expense',
  packaging: 'packaging_expense',
  advertising: 'advertising_expense',
  other: 'misc_expense',
};

export async function getInbox() {
  const taken = await ExpenseDoc.find({ 'source.id': { $exists: true } }, { source: 1 }).lean();
  const takenIds = new Set(taken.map((d) => d.source!.id.toString()));
  const [expenses, purchases] = await Promise.all([
    Expense.find().sort({ date: -1 }).limit(1000).populate('branchId', 'name').lean(),
    Purchase.find({ status: 'confirmed' }).sort({ purchaseDate: -1 }).limit(1000).populate('branchId', 'name').populate('supplierId', 'name').lean(),
  ]);
  return {
    shopExpenses: expenses
      .filter((e) => !takenIds.has(e._id.toString()))
      .map((e) => ({
        id: e._id,
        dateKey: bangkokDateKey(e.date),
        branch: e.branchId,
        category: e.category,
        description: e.description,
        amount: e.amount,
        vat: e.vat ?? 0,
        fromCashDrawer: Boolean(e.linkedCashMovementId),
        attachment: e.attachment,
      })),
    purchases: purchases
      .filter((p) => !takenIds.has(p._id.toString()))
      .map((p) => ({
        id: p._id,
        dateKey: bangkokDateKey(p.purchaseDate),
        branch: p.branchId,
        supplier: p.supplierId,
        invoiceNo: p.invoiceNo,
        base: p.subtotal - p.discountTotal + p.shippingCost,
        vat: p.vat,
        total: p.totalCost,
      })),
  };
}

async function contactForSupplier(supplierId: Types.ObjectId) {
  const existing = await Contact.findOne({ supplierId });
  if (existing) return existing;
  const s = await Supplier.findById(supplierId).lean();
  if (!s) return null;
  const taxId = s.taxId?.replace(/\D/g, '');
  return Contact.create({
    code: await nextCounter('CONTACT', 'C'),
    name: s.name,
    role: 'vendor',
    entityType: 'juristic',
    taxId: taxId && taxId.length === 13 ? taxId : undefined,
    address: s.address,
    phone: s.phone,
    supplierId: s._id,
  });
}

/** Turn an inbox item into a draft the accountant completes and approves. */
export async function draftFromSource(type: 'shop_expense' | 'purchase', id: string, userId: string) {
  if (await ExpenseDoc.exists({ 'source.type': type, 'source.id': id })) throw ApiError.conflict('รายการนี้ถูกนำเข้าแล้ว');
  if (type === 'shop_expense') {
    const e = await Expense.findById(id).lean();
    if (!e) throw ApiError.notFound();
    const account = await accountBySystemKey(SHOP_CATEGORY_ACCOUNT[e.category] ?? 'misc_expense');
    const cash = await accountBySystemKey('cash');
    const vat = e.vat ?? 0;
    return createDraft(
      {
        dateKey: bangkokDateKey(e.date),
        branchId: e.branchId.toString(),
        vendorName: e.description,
        priceType: vat > 0 ? 'exclude' : 'none',
        lines: [{ accountId: account._id.toString(), description: e.description, qty: 1, unitPrice: e.amount, vatRate: vat > 0 ? 7 : 0 }],
        attachments: e.attachment ? [e.attachment] : [],
        notes: e.linkedCashMovementId ? 'เบิกจากลิ้นชักเงินสดในกะ' : undefined,
        payment: e.linkedCashMovementId ? { method: 'cash', accountId: cash._id.toString() } : { method: 'unpaid' },
      },
      userId,
      { type, id: e._id },
    );
  }
  const p = await Purchase.findById(id).lean();
  if (!p) throw ApiError.notFound();
  if (p.status !== 'confirmed') throw ApiError.badRequest('ใบซื้อยังไม่ยืนยัน');
  const contact = await contactForSupplier(p.supplierId);
  const inventory = await accountBySystemKey('inventory');
  const base = p.subtotal - p.discountTotal + p.shippingCost;
  return createDraft(
    {
      dateKey: bangkokDateKey(p.purchaseDate),
      branchId: p.branchId.toString(),
      contactId: contact?._id.toString(),
      taxInvoiceNo: p.invoiceNo,
      taxInvoiceDateKey: p.invoiceNo ? bangkokDateKey(p.purchaseDate) : undefined,
      priceType: p.vat > 0 ? 'exclude' : 'none',
      lines: [{ accountId: inventory._id.toString(), description: `ซื้อสินค้า ${p.invoiceNo ?? ''}`.trim(), qty: 1, unitPrice: base, vatRate: p.vat > 0 ? 7 : 0 }],
      payment: { method: 'unpaid' },
    },
    userId,
    { type, id: p._id },
  );
}

export type { IExpenseLine };
