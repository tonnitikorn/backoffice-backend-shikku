import { Types } from 'mongoose';
import { Account, isDebitNormal } from '../models/Account';
import { ExpenseDoc } from '../models/ExpenseDoc';
import { JournalEntry } from '../models/JournalEntry';
import { SalesDoc } from '../models/SalesDoc';
import { WhtCertificate } from '../models/WhtCertificate';
import { accountTotals, assertDateKey } from './ledgerService';
import { ApiError } from '../utils/ApiError';

function monthRange(period: string) {
  if (!/^\d{4}-\d{2}$/.test(period)) throw ApiError.badRequest('period must be YYYY-MM');
  const [y, m] = period.split('-').map(Number);
  return { from: `${period}-01`, to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) };
}

/** รายงานภาษีขาย: every issued tax invoice (RT/IV) and credit note of the month, voided ones listed at zero. */
export async function outputVatReport(period: string) {
  const { from, to } = monthRange(period);
  const docs = await SalesDoc.find({ docType: { $in: ['receipt', 'invoice', 'credit_note'] }, status: { $in: ['issued', 'voided'] }, docNo: { $exists: true }, dateKey: { $gte: from, $lte: to } })
    .sort({ dateKey: 1, docNo: 1 })
    .populate('branchId', 'name')
    .lean();
  const rows = docs.map((d, i) => {
    const sign = d.docType === 'credit_note' ? -1 : 1;
    const live = d.status === 'issued';
    return {
      no: i + 1,
      dateKey: d.dateKey,
      docNo: d.docNo,
      docType: d.docType,
      customer: d.customer.name,
      taxId: d.customer.taxId ?? '',
      branchCode: d.customer.branchCode ?? '',
      base: live ? sign * d.base : 0,
      vat: live ? sign * d.vat : 0,
      voided: !live,
    };
  });
  return { period, rows, totals: { base: rows.reduce((s, r) => s + r.base, 0), vat: rows.reduce((s, r) => s + r.vat, 0) } };
}

/** รายงานภาษีซื้อ: approved expenses with input VAT, by the vendor invoice date in the month. */
export async function inputVatReport(period: string) {
  const { from, to } = monthRange(period);
  const docs = await ExpenseDoc.find({ status: 'approved', vat: { $gt: 0 }, taxInvoiceDateKey: { $gte: from, $lte: to } }).sort({ taxInvoiceDateKey: 1 }).lean();
  const rows = docs.map((d, i) => ({
    no: i + 1,
    dateKey: d.taxInvoiceDateKey,
    taxInvoiceNo: d.taxInvoiceNo,
    docNo: d.docNo,
    vendor: d.vendor.name,
    taxId: d.vendor.taxId ?? '',
    branchCode: d.vendor.branchCode ?? '',
    base: d.lines.filter((l) => l.vatRate > 0).reduce((s, l) => s + l.base, 0),
    vat: d.vat,
  }));
  return { period, rows, totals: { base: rows.reduce((s, r) => s + r.base, 0), vat: rows.reduce((s, r) => s + r.vat, 0) } };
}

/** ภ.พ.30 summary: output VAT − input VAT. Positive = pay, negative = carry forward / refund. */
export async function pp30(period: string) {
  const [output, input] = await Promise.all([outputVatReport(period), inputVatReport(period)]);
  const net = output.totals.vat - input.totals.vat;
  return { period, salesBase: output.totals.base, outputVat: output.totals.vat, purchaseBase: input.totals.base, inputVat: input.totals.vat, net, payable: Math.max(0, net), credit: Math.max(0, -net) };
}

/** ภ.ง.ด.3 / ภ.ง.ด.53 attachment from the 50 ทวิ issued in the month. */
export async function whtReturn(form: 'pnd3' | 'pnd53', period: string) {
  const { from, to } = monthRange(period);
  const certs = await WhtCertificate.find({ form, status: 'issued', dateKey: { $gte: from, $lte: to } }).sort({ dateKey: 1, docNo: 1 }).lean();
  const rows = certs.flatMap((c) => c.items.map((it) => ({ certNo: c.docNo, dateKey: it.dateKey, payee: c.payee.name, taxId: c.payee.taxId ?? '', address: c.payee.address ?? '', incomeType: it.description, rate: it.amount ? Math.round((it.tax / it.amount) * 1000) / 10 : 0, amount: it.amount, tax: it.tax })));
  return { form, period, rows: rows.map((r, i) => ({ no: i + 1, ...r })), totals: { count: certs.length, amount: rows.reduce((s, r) => s + r.amount, 0), tax: rows.reduce((s, r) => s + r.tax, 0) } };
}

/** งบกำไรขาดทุน for a date range. */
export async function profitAndLoss(params: { from: string; to: string; branchId?: string }) {
  assertDateKey(params.from, 'from');
  assertDateKey(params.to, 'to');
  const rows = (await accountTotals({ fromKey: params.from, toKey: params.to, branchId: params.branchId })).filter((r) => r.type === 'income' || r.type === 'expense');
  const income = rows.filter((r) => r.type === 'income');
  const expense = rows.filter((r) => r.type === 'expense');
  const totalIncome = income.reduce((s, r) => s + r.balance, 0);
  const totalExpense = expense.reduce((s, r) => s + r.balance, 0);
  return { ...params, income, expense, totalIncome, totalExpense, netProfit: totalIncome - totalExpense };
}

/** งบแสดงฐานะการเงิน at a date; this year's unclosed profit shows as a line under equity. */
export async function balanceSheet(params: { asOf: string; branchId?: string }) {
  assertDateKey(params.asOf, 'asOf');
  const all = await accountTotals({ toKey: params.asOf, branchId: params.branchId });
  const pick = (t: string) => all.filter((r) => r.type === t && r.balance !== 0);
  const profit = all.filter((r) => r.type === 'income').reduce((s, r) => s + r.balance, 0) - all.filter((r) => r.type === 'expense').reduce((s, r) => s + r.balance, 0);
  const assets = pick('asset');
  const liabilities = pick('liability');
  const equity = pick('equity');
  const totalAssets = assets.reduce((s, r) => s + r.balance, 0);
  const totalLiabilities = liabilities.reduce((s, r) => s + r.balance, 0);
  const totalEquity = equity.reduce((s, r) => s + r.balance, 0) + profit;
  return { ...params, assets, liabilities, equity, currentProfit: profit, totalAssets, totalLiabilities, totalEquity, balanced: totalAssets === totalLiabilities + totalEquity };
}

/** Open receivables (invoices) or payables (expenses) with age buckets at a date. */
export async function aging(kind: 'receivable' | 'payable', asOf: string) {
  assertDateKey(asOf, 'asOf');
  const days = (from: string) => Math.floor((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
  const bucket = (d: number) => (d <= 30 ? '0-30' : d <= 60 ? '31-60' : d <= 90 ? '61-90' : '90+');
  let rows: { docNo?: string; dateKey: string; dueDateKey?: string; name: string; total: number; outstanding: number; days: number; bucket: string }[];
  if (kind === 'receivable') {
    const docs = await SalesDoc.find({ docType: 'invoice', status: 'issued', dateKey: { $lte: asOf } }).lean();
    const credits = await SalesDoc.aggregate<{ _id: Types.ObjectId; total: number }>([
      { $match: { docType: 'credit_note', status: 'issued', refDocId: { $in: docs.map((d) => d._id) }, paymentAccountId: { $exists: false } } },
      { $group: { _id: '$refDocId', total: { $sum: '$total' } } },
    ]);
    const credited = new Map(credits.map((c) => [c._id.toString(), c.total]));
    rows = docs
      .map((d) => {
        const paid = d.payments.filter((p) => !p.voided && p.dateKey <= asOf).reduce((s, p) => s + p.amount + p.whtAmount, 0);
        const age = days(d.dueDateKey ?? d.dateKey);
        return { docNo: d.docNo, dateKey: d.dateKey, dueDateKey: d.dueDateKey, name: d.customer.name, total: d.total, outstanding: d.total - paid - (credited.get(d._id.toString()) ?? 0), days: age, bucket: bucket(age) };
      })
      .filter((r) => r.outstanding > 0);
  } else {
    const docs = await ExpenseDoc.find({ status: 'approved', dateKey: { $lte: asOf }, $or: [{ paid: false }, { 'payment.dateKey': { $gt: asOf } }], 'payment.method': { $ne: 'cash' } }).lean();
    rows = docs.map((d) => {
      const age = days(d.dateKey);
      return { docNo: d.docNo, dateKey: d.dateKey, name: d.vendor.name, total: d.total, outstanding: d.total, days: age, bucket: bucket(age) };
    });
  }
  rows.sort((a, b) => b.days - a.days);
  const buckets = ['0-30', '31-60', '61-90', '90+'].map((b) => ({ bucket: b, total: rows.filter((r) => r.bucket === b).reduce((s, r) => s + r.outstanding, 0) }));
  return { kind, asOf, rows, buckets, total: rows.reduce((s, r) => s + r.outstanding, 0) };
}

/** Accounts with a balance in the ledger that never moved (sanity check for opening balances). */
export async function accountsSummary() {
  const accounts = await Account.find({ isHeader: false }).sort({ code: 1 }).lean();
  const totals = new Map((await accountTotals({})).map((r) => [r.accountId, r]));
  const used = new Set((await JournalEntry.distinct('lines.accountId')).map(String));
  return accounts.map((a) => ({ ...a, balance: totals.get(a._id.toString())?.balance ?? 0, used: used.has(a._id.toString()), debitNormal: isDebitNormal(a.type) }));
}
