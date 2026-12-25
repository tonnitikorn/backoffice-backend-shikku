import request from 'supertest';
import { createApp } from '../app';
import { makeBranch, makeUser } from './fixtures';
import { Account } from '../models/Account';
import { Expense } from '../models/Expense';
import { JournalEntry } from '../models/JournalEntry';
import { WhtCertificate } from '../models/WhtCertificate';
import { computeExpense } from '../services/expenseDocService';
import { ensureChartOfAccounts } from '../services/ledgerService';

const app = createApp();

describe('computeExpense', () => {
  test('VAT-inclusive: 1,070 → base 1,000, VAT 70; 3% WHT on the base', () => {
    const r = computeExpense('include', [{ accountId: 'a', description: 'x', qty: 1, unitPrice: 107000, vatRate: 7, whtRate: 3 }]);
    expect([r.base, r.vat, r.total, r.wht, r.netPay]).toEqual([100000, 7000, 107000, 3000, 104000]);
  });

  test('VAT-exclusive, VAT worked out once on the group total', () => {
    const r = computeExpense('exclude', [
      { accountId: 'a', description: 'x', qty: 3, unitPrice: 3333, vatRate: 7 },
      { accountId: 'a', description: 'y', qty: 1, unitPrice: 1, vatRate: 7 },
    ]);
    expect(r.base).toBe(10000);
    expect(r.vat).toBe(700);
    expect(r.lines.reduce((s, l) => s + l.vat, 0)).toBe(700);
  });

  test('no VAT ignores line rates', () => {
    const r = computeExpense('none', [{ accountId: 'a', description: 'x', qty: 2, unitPrice: 5000, vatRate: 7 }]);
    expect([r.base, r.vat, r.total]).toEqual([10000, 0, 10000]);
  });
});

describe('Expense documents API', () => {
  let token = '';
  let userId = '';
  let branchId = '';
  let vendorId = '';
  const acc: Record<string, string> = {};

  beforeAll(async () => {
    const u = await makeUser('accountant');
    token = u.token;
    userId = u.user._id.toString();
    branchId = (await makeBranch())._id.toString();
    await ensureChartOfAccounts();
    for (const a of await Account.find({ systemKey: { $exists: true } })) acc[a.systemKey!] = a._id.toString();
    const v = await request(app)
      .post('/api/accounting/contacts')
      .send({ name: 'บริษัท รับทำความสะอาด จำกัด', role: 'vendor', entityType: 'juristic', taxId: '0105555555555', branchCode: '00000' })
      .set('Authorization', `Bearer ${token}`);
    vendorId = v.body.item._id;
  });

  const call = (method: 'get' | 'post' | 'put', path: string, body?: object) =>
    request(app)[method](`/api/accounting${path}`).send(body).set('Authorization', `Bearer ${token}`);

  const serviceExpense = (payment: object, extra: object = {}) => ({
    dateKey: '2026-11-10',
    branchId,
    contactId: vendorId,
    taxInvoiceNo: 'INV-001',
    taxInvoiceDateKey: '2026-11-10',
    priceType: 'exclude',
    lines: [{ accountId: acc.misc_expense, description: 'ค่าทำความสะอาด', qty: 1, unitPrice: 1000000, vatRate: 7, whtType: 'service' }],
    payment,
    ...extra,
  });

  const balanced = async (id: string) => {
    const e = await JournalEntry.findById(id).lean();
    const d = e!.lines.reduce((s, l) => s + l.debit, 0);
    const c = e!.lines.reduce((s, l) => s + l.credit, 0);
    expect(d).toBe(c);
    return e!;
  };

  test('paid from the bank at approval: posts, numbers PV and issues 50 ทวิ (ภ.ง.ด.53)', async () => {
    const draft = await call('post', '/expenses', serviceExpense({ method: 'bank', accountId: acc.bank }));
    expect(draft.status).toBe(201);
    expect(draft.body.item).toMatchObject({ base: 1000000, vat: 70000, wht: 30000, netPay: 1040000, status: 'draft' });

    const ok = await call('post', `/expenses/${draft.body.item._id}/approve`);
    expect(ok.status).toBe(200);
    expect(ok.body.item.docNo).toMatch(/^EXP-202611\d{5}$/);
    expect(ok.body.item.pvNo).toMatch(/^PV-202611\d{5}$/);
    expect(ok.body.item.paid).toBe(true);

    const entry = await balanced(ok.body.item.journalEntryId);
    const amount = (key: string, side: 'debit' | 'credit') => entry.lines.filter((l) => l.accountId.toString() === acc[key]).reduce((s, l) => s + l[side], 0);
    expect(amount('misc_expense', 'debit')).toBe(1000000);
    expect(amount('input_vat', 'debit')).toBe(70000);
    expect(amount('bank', 'credit')).toBe(1040000);
    expect(amount('wht_pnd53', 'credit')).toBe(30000);

    const cert = await WhtCertificate.findById(ok.body.item.whtCertificateId).lean();
    expect(cert).toMatchObject({ form: 'pnd53', totalAmount: 1000000, totalTax: 30000 });
    expect(cert!.items[0]).toMatchObject({ row: 5, incomeType: 'service', tax: 30000 });

    const twice = await call('post', `/expenses/${draft.body.item._id}/approve`);
    expect(twice.status).toBe(400);
  });

  test('VAT without the vendor tax invoice number cannot be approved', async () => {
    const draft = await call('post', '/expenses', serviceExpense({ method: 'unpaid' }, { taxInvoiceNo: '' }));
    const res = await call('post', `/expenses/${draft.body.item._id}/approve`);
    expect(res.status).toBe(400);
  });

  test('unpaid → payable, then pay; void reverses both postings and the 50 ทวิ', async () => {
    const draft = await call('post', '/expenses', serviceExpense({ method: 'unpaid' }));
    const approved = await call('post', `/expenses/${draft.body.item._id}/approve`);
    expect(approved.body.item.paid).toBe(false);
    const e1 = await balanced(approved.body.item.journalEntryId);
    expect(e1.lines.find((l) => l.accountId.toString() === acc.payable)!.credit).toBe(1070000);

    const paid = await call('post', `/expenses/${draft.body.item._id}/pay`, { dateKey: '2026-11-25', accountId: acc.bank });
    expect(paid.status).toBe(200);
    await balanced(paid.body.item.paymentJournalId);
    const cert = await WhtCertificate.findById(paid.body.item.whtCertificateId).lean();
    expect(cert!.dateKey).toBe('2026-11-25');

    const voided = await call('post', `/expenses/${draft.body.item._id}/void`, { reason: 'ลงซ้ำ' });
    expect(voided.status).toBe(200);
    const entries = await JournalEntry.find({ sourceId: draft.body.item._id }).lean();
    const net = new Map<string, number>();
    for (const e of entries) for (const l of e.lines) net.set(l.accountId.toString(), (net.get(l.accountId.toString()) ?? 0) + l.debit - l.credit);
    expect([...net.values()].every((v) => v === 0)).toBe(true);
    expect((await WhtCertificate.findById(cert!._id).lean())!.status).toBe('voided');
  });

  test('shop expense from the cash drawer shows in the inbox and drafts once', async () => {
    const shop = await Expense.create({ branchId, date: new Date('2026-11-12T05:00:00Z'), category: 'packaging', description: 'ถุงใส่สินค้า', amount: 25000, recordedBy: userId });
    let inbox = await call('get', '/expenses/inbox');
    expect(inbox.body.shopExpenses.some((e: { id: string }) => e.id === shop._id.toString())).toBe(true);

    const draft = await call('post', '/expenses/from-source', { type: 'shop_expense', id: shop._id.toString() });
    expect(draft.status).toBe(201);
    expect(draft.body.item.lines[0].accountId).toBe(acc.packaging_expense);
    const again = await call('post', '/expenses/from-source', { type: 'shop_expense', id: shop._id.toString() });
    expect(again.status).toBe(409);

    inbox = await call('get', '/expenses/inbox');
    expect(inbox.body.shopExpenses.some((e: { id: string }) => e.id === shop._id.toString())).toBe(false);
  });
});
