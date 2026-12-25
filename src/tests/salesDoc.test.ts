import request from 'supertest';
import { Types } from 'mongoose';
import { createApp } from '../app';
import { makeBranch, makeSkuWithStock, makeUser } from './fixtures';
import * as shiftService from '../services/shiftService';
import * as saleService from '../services/saleService';
import { Account } from '../models/Account';
import { JournalEntry } from '../models/JournalEntry';
import { PeakItemMapping } from '../models/PeakItemMapping';
import { DailySales } from '../models/DailySales';
import { computeSales } from '../services/salesDocService';
import { ensureChartOfAccounts } from '../services/ledgerService';
import { parseDateKey, toDateKey } from '../services/accountingService';

const app = createApp();

test('computeSales: 3,618 VAT-inclusive → base 3,381.31, VAT 236.69 (PEAK RT-20261100062)', () => {
  const rows: [string, number, number][] = [
    ['P00008', 15, 9900],
    ['P00009', 16, 10900],
    ['P00017', 1, 5900],
    ['P00018', 1, 3900],
    ['P00005', 3, 5900],
    ['P00006', 1, 6900],
    ['P00007', 3, 1500],
    ['P00008', 1, 0],
    ['P00018', 5, 0],
  ];
  const r = computeSales('include', rows.map(([description, qty, unitPrice]) => ({ description, qty, unitPrice, vatRate: 7 })));
  expect(r.total).toBe(361800);
  expect(r.base).toBe(338131);
  expect(r.vat).toBe(23669);
});

describe('Sales documents API', () => {
  let token = '';
  let branchId = '';
  let customerId = '';
  const acc: Record<string, string> = {};

  beforeAll(async () => {
    token = (await makeUser('accountant')).token;
    branchId = (await makeBranch())._id.toString();
    await ensureChartOfAccounts();
    for (const a of await Account.find({ systemKey: { $exists: true } })) acc[a.systemKey!] = a._id.toString();
    const c = await request(app)
      .post('/api/accounting/contacts')
      .send({ name: 'บริษัท ลูกค้า จำกัด', role: 'customer', entityType: 'juristic', taxId: '0105566666666', branchCode: '00000', address: 'ขอนแก่น' })
      .set('Authorization', `Bearer ${token}`);
    customerId = c.body.item._id;
  });

  const call = (method: 'get' | 'post', path: string, body?: object) =>
    request(app)[method](`/api/accounting${path}`).send(body).set('Authorization', `Bearer ${token}`);
  const net = async (sourceId: string) => {
    const m = new Map<string, number>();
    for (const e of await JournalEntry.find({ sourceId }).lean()) for (const l of e.lines) m.set(l.accountId.toString(), (m.get(l.accountId.toString()) ?? 0) + l.debit - l.credit);
    return (key: string) => m.get(acc[key]) ?? 0;
  };
  const doc = (docType: string, extra: object = {}) => ({
    docType,
    dateKey: '2026-11-15',
    branchId,
    contactId: customerId,
    priceType: 'exclude',
    lines: [{ description: 'คอนแทคเลนส์ 20 กล่อง', qty: 20, unit: 'กล่อง', unitPrice: 50000, vatRate: 7 }],
    ...extra,
  });

  test('quotation posts nothing; converts to an invoice; invoice paid in two parts with WHT', async () => {
    const qt = await call('post', '/sales-docs', doc('quotation'));
    const qtIssued = await call('post', `/sales-docs/${qt.body.item._id}/issue`);
    expect(qtIssued.body.item.docNo).toMatch(/^QT-/);
    expect(await JournalEntry.countDocuments({ sourceId: qt.body.item._id })).toBe(0);

    const iv = await call('post', `/sales-docs/${qt.body.item._id}/convert`, { docType: 'invoice' });
    expect(iv.status).toBe(201);
    const issued = await call('post', `/sales-docs/${iv.body.item._id}/issue`);
    expect(issued.body.item).toMatchObject({ total: 1070000, base: 1000000, vat: 70000 });
    let bal = await net(iv.body.item._id);
    expect(bal('receivable')).toBe(1070000);
    expect(bal('sales')).toBe(-1000000);
    expect(bal('output_vat')).toBe(-70000);

    const p1 = await call('post', `/sales-docs/${iv.body.item._id}/payments`, { dateKey: '2026-11-20', accountId: acc.bank, amount: 500000 });
    expect(p1.body.item.payments[0].receiptNo).toMatch(/^RE-/);
    const over = await call('post', `/sales-docs/${iv.body.item._id}/payments`, { dateKey: '2026-11-21', accountId: acc.bank, amount: 600000 });
    expect(over.status).toBe(400);
    const p2 = await call('post', `/sales-docs/${iv.body.item._id}/payments`, { dateKey: '2026-11-21', accountId: acc.bank, amount: 540000, whtAmount: 30000 });
    expect(p2.body.item.paidTotal).toBe(1070000);
    bal = await net(iv.body.item._id);
    expect(bal('receivable')).toBe(0);
    expect(bal('wht_receivable')).toBe(30000);
    expect(bal('bank')).toBe(1040000);
  });

  test('cash receipt then a credit note that refunds part of it; credit note cannot exceed the original', async () => {
    const rt = await call('post', '/sales-docs', doc('receipt', { priceType: 'include', paymentAccountId: acc.cash, lines: [{ description: 'เลนส์', qty: 2, unitPrice: 10700, vatRate: 7 }] }));
    const issued = await call('post', `/sales-docs/${rt.body.item._id}/issue`);
    expect(issued.body.item.docNo).toMatch(/^RT-/);
    const cnBody = doc('credit_note', { priceType: 'include', refDocId: rt.body.item._id, reason: 'ลูกค้าคืนสินค้า 1 คู่', paymentAccountId: acc.cash, lines: [{ description: 'เลนส์', qty: 1, unitPrice: 10700, vatRate: 7 }] });
    const cn = await call('post', '/sales-docs', cnBody);
    expect((await call('post', `/sales-docs/${cn.body.item._id}/issue`)).body.item.docNo).toMatch(/^CN-/);
    const bal = await net(cn.body.item._id);
    expect(bal('sales_returns')).toBe(10000);
    expect(bal('output_vat')).toBe(700);
    expect(bal('cash')).toBe(-10700);

    const tooMuch = await call('post', '/sales-docs', { ...cnBody, lines: [{ description: 'เลนส์', qty: 2, unitPrice: 10700, vatRate: 7 }] });
    expect((await call('post', `/sales-docs/${tooMuch.body.item._id}/issue`)).status).toBe(400);

    expect((await call('post', `/sales-docs/${rt.body.item._id}/void`, { reason: 'x' })).status).toBe(400);
  });

  test('daily POS takings post as one RT split cash/bank; posting twice is refused', async () => {
    const { user: admin } = await makeUser('admin');
    const { user: staff } = await makeUser('staff', [branchId]);
    const sku = await makeSkuWithStock(branchId, { qty: 20, price: 9900 });
    await PeakItemMapping.create({ peakCode: `S${Date.now() % 1e8}`, peakName: 'คอนแทคเลนส์ ปกติ', unit: 'คู่', productIds: [sku.product._id] });
    const shift = await shiftService.openShift({ branchId, userId: staff._id.toString(), openingFloat: 0, approverId: admin._id.toString() });
    const sell = (qty: number, method: 'cash' | 'transfer', n: number) =>
      saleService.createSale({
        branchId,
        shiftSessionId: shift._id.toString(),
        items: [{ skuId: (sku.sku._id as Types.ObjectId).toString(), qty }],
        payments: [{ method, amount: 9900 * qty }],
        idempotencyKey: `daily-${branchId}-${n}`,
        soldBy: staff._id.toString(),
      });
    await sell(2, 'cash', 1);
    await sell(1, 'transfer', 2);
    const today = toDateKey(new Date());
    await DailySales.create({ branchId, date: parseDateKey(today), closedStatus: 'closed' });

    const res = await call('post', '/daily-summary/post', { branchId, date: today });
    expect(res.status).toBe(201);
    expect(res.body.item).toMatchObject({ docType: 'receipt', total: 29700 });
    const bal = await net(res.body.item._id);
    expect(bal('cash')).toBe(19800);
    expect(bal('bank')).toBe(9900);
    expect(bal('sales') + bal('output_vat')).toBe(-29700);

    const again = await call('post', '/daily-summary/post', { branchId, date: today });
    expect(again.status).toBe(409);
    const daily = await request(app).get('/api/accounting/daily-summary').query({ branchId, date: today }).set('Authorization', `Bearer ${token}`);
    expect(daily.body.item.status).toBe('exported');
  });
});
