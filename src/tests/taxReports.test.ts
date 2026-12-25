import request from 'supertest';
import { createApp } from '../app';
import { makeBranch, makeUser } from './fixtures';
import { Account } from '../models/Account';
import { ensureChartOfAccounts } from '../services/ledgerService';

const app = createApp();

describe('Tax and financial reports', () => {
  let token = '';
  let branchId = '';
  const acc: Record<string, string> = {};

  beforeAll(async () => {
    token = (await makeUser('accountant')).token;
    branchId = (await makeBranch())._id.toString();
    await ensureChartOfAccounts();
    for (const a of await Account.find({ systemKey: { $exists: true } })) acc[a.systemKey!] = a._id.toString();
  });

  const call = (method: 'get' | 'post', path: string, body?: object) =>
    request(app)[method](`/api/accounting${path}`).send(body).set('Authorization', `Bearer ${token}`);
  const issue = async (path: string, body: object, action: string) => {
    const d = await call('post', path, body);
    expect(d.status).toBe(201);
    const r = await call('post', `${path}/${d.body.item._id}/${action}`);
    expect(r.status).toBe(200);
    return r.body.item;
  };

  test('a month of activity gives consistent VAT, WHT, P&L and balance sheet', async () => {
    await call('post', '/journal', { date: '2027-03-01', opening: true, lines: [{ accountId: acc.bank, debit: 5000000 }, { accountId: acc.capital, credit: 5000000 }] });

    // Cash sale 10,700 incl. VAT; credit sale 21,400 incl. VAT (unpaid).
    await issue('/sales-docs', { docType: 'receipt', dateKey: '2027-03-05', branchId, priceType: 'include', paymentAccountId: acc.cash, lines: [{ description: 'เลนส์', qty: 1, unitPrice: 1070000, vatRate: 7 }] }, 'issue');
    await issue('/sales-docs', { docType: 'invoice', dateKey: '2027-03-06', dueDateKey: '2027-03-06', branchId, customerName: 'ร้านแว่น', priceType: 'include', lines: [{ description: 'เลนส์', qty: 2, unitPrice: 1070000, vatRate: 7 }] }, 'issue');

    // Rent 5,000 + 5% WHT to an individual landlord (ภ.ง.ด.3), and electricity 1,070 incl. VAT.
    const landlord = await call('post', '/contacts', { name: 'นายเจ้าของ ตึก', role: 'vendor', entityType: 'individual', taxId: '3409900000001' });
    await issue('/expenses', { dateKey: '2027-03-01', branchId, contactId: landlord.body.item._id, priceType: 'none', lines: [{ accountId: acc.rent_expense, description: 'ค่าเช่า มี.ค.', qty: 1, unitPrice: 500000, vatRate: 0, whtType: 'rent' }], payment: { method: 'bank', accountId: acc.bank } }, 'approve');
    await issue('/expenses', { dateKey: '2027-03-10', branchId, vendorName: 'การไฟฟ้า', taxInvoiceNo: 'E-1', taxInvoiceDateKey: '2027-03-10', priceType: 'include', lines: [{ accountId: acc.electricity_expense, description: 'ค่าไฟ', qty: 1, unitPrice: 107000, vatRate: 7 }], payment: { method: 'cash', accountId: acc.cash } }, 'approve');

    const pp30 = (await call('get', '/reports/pp30?period=2027-03')).body;
    expect(pp30).toMatchObject({ salesBase: 3000000, outputVat: 210000, purchaseBase: 100000, inputVat: 7000, net: 203000, payable: 203000 });

    const pnd3 = (await call('get', '/reports/wht?form=pnd3&period=2027-03')).body;
    expect(pnd3.totals).toEqual({ count: 1, amount: 500000, tax: 25000 });
    expect(pnd3.rows[0]).toMatchObject({ rate: 5, taxId: '3409900000001' });

    const pl = (await call('get', '/reports/profit-loss?from=2027-03-01&to=2027-03-31')).body;
    expect(pl.totalIncome).toBe(3000000);
    expect(pl.totalExpense).toBe(500000 + 100000);
    expect(pl.netProfit).toBe(2400000);

    const bs = (await call('get', '/reports/balance-sheet?asOf=2027-03-31')).body;
    expect(bs.balanced).toBe(true);
    expect(bs.currentProfit).toBe(2400000);

    const ar = (await call('get', '/reports/aging?kind=receivable&asOf=2027-05-10')).body;
    expect(ar.total).toBe(2140000);
    expect(ar.rows[0].bucket).toBe('61-90');
  });
});
