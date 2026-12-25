import request from 'supertest';
import { createApp } from '../app';
import { makeUser } from './fixtures';
import { Account } from '../models/Account';
import { Setting, SETTING_KEYS } from '../models/Setting';
import { ensureChartOfAccounts, nextDocNo } from '../services/ledgerService';

const app = createApp();

describe('Ledger (accounting phase A)', () => {
  let token = '';
  let staffToken = '';
  const acc: Record<string, string> = {};

  beforeAll(async () => {
    token = (await makeUser('accountant')).token;
    staffToken = (await makeUser('staff')).token;
    await ensureChartOfAccounts();
    for (const a of await Account.find({ systemKey: { $in: ['cash', 'bank', 'capital', 'rent_expense'] } })) acc[a.systemKey!] = a._id.toString();
    acc.header = (await Account.findOne({ code: '100000' }))!._id.toString();
  });

  const post = (path: string, body: unknown, t = token) => request(app).post(`/api/accounting${path}`).send(body as object).set('Authorization', `Bearer ${t}`);
  const get = (path: string, query: Record<string, string> = {}, t = token) => request(app).get(`/api/accounting${path}`).query(query).set('Authorization', `Bearer ${t}`);

  test('seeding the chart twice adds nothing the second time', async () => {
    expect(await ensureChartOfAccounts()).toBe(0);
  });

  test('document numbers run per prefix and month', async () => {
    expect(await nextDocNo('TST', '2026-11-30')).toBe('TST-20261100001');
    expect(await nextDocNo('TST', '2026-11-01')).toBe('TST-20261100002');
    expect(await nextDocNo('TST', '2026-12-01')).toBe('TST-20261200001');
  });

  test('posts a balanced entry, rejects unbalanced, header and half-satang lines', async () => {
    const ok = await post('/journal', {
      date: '2026-11-01',
      memo: 'ทุนเริ่มต้น',
      opening: true,
      lines: [
        { accountId: acc.bank, debit: 10000000 },
        { accountId: acc.cash, debit: 500000 },
        { accountId: acc.capital, credit: 10500000 },
      ],
    });
    expect(ok.status).toBe(201);
    expect(ok.body.item.docNo).toMatch(/^JV-202611\d{5}$/);
    expect(ok.body.item.total).toBe(10500000);

    const unbalanced = await post('/journal', { date: '2026-11-02', lines: [{ accountId: acc.cash, debit: 100 }, { accountId: acc.capital, credit: 99 }] });
    expect(unbalanced.status).toBe(400);

    const header = await post('/journal', { date: '2026-11-02', lines: [{ accountId: acc.header, debit: 100 }, { accountId: acc.capital, credit: 100 }] });
    expect(header.status).toBe(400);

    const fraction = await post('/journal', { date: '2026-11-02', lines: [{ accountId: acc.cash, debit: 10.5 }, { accountId: acc.capital, credit: 10.5 }] });
    expect(fraction.status).toBe(400);
  });

  test('trial balance balances and reversal cancels the entry', async () => {
    const rent = await post('/journal', { date: '2026-11-05', memo: 'ค่าเช่า', lines: [{ accountId: acc.rent_expense, debit: 1500000 }, { accountId: acc.bank, credit: 1500000 }] });
    expect(rent.status).toBe(201);

    let tb = await get('/reports/trial-balance', { from: '2026-11-01', to: '2026-11-30' });
    expect(tb.status).toBe(200);
    expect(tb.body.totals.debit).toBe(tb.body.totals.credit);
    const bank = () => tb.body.items.find((r: { accountId: string }) => r.accountId === acc.bank);
    expect(bank().balance).toBe(10000000 - 1500000);

    const rev = await post(`/journal/${rent.body.item._id}/reverse`, {});
    expect(rev.status).toBe(200);
    const again = await post(`/journal/${rent.body.item._id}/reverse`, {});
    expect(again.status).toBe(400);

    tb = await get('/reports/trial-balance', { from: '2026-11-01', to: '2026-11-30' });
    expect(bank().balance).toBe(10000000);

    const gl = await get('/reports/general-ledger', { accountId: acc.bank, from: '2026-11-03', to: '2026-11-30' });
    expect(gl.body.opening).toBe(10000000);
    expect(gl.body.closing).toBe(10000000);
    expect(gl.body.lines).toHaveLength(2);
  });

  test('closed period refuses postings; only admin can reopen', async () => {
    let res = await request(app).put('/api/accounting/settings/lock-date').send({ lockDate: '2026-10-31' }).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const blocked = await post('/journal', { date: '2026-10-15', lines: [{ accountId: acc.cash, debit: 100 }, { accountId: acc.capital, credit: 100 }] });
    expect(blocked.status).toBe(400);
    res = await request(app).put('/api/accounting/settings/lock-date').send({ lockDate: '' }).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
    await Setting.deleteOne({ key: SETTING_KEYS.accountingLockDate });
  });

  test('system accounts cannot be deleted or deactivated; staff cannot reach the ledger', async () => {
    const del = await request(app).delete(`/api/accounting/accounts/${acc.cash}`).set('Authorization', `Bearer ${token}`);
    expect(del.status).toBe(400);
    const off = await request(app).put(`/api/accounting/accounts/${acc.cash}`).send({ active: false }).set('Authorization', `Bearer ${token}`);
    expect(off.status).toBe(400);
    expect((await get('/accounts', {}, staffToken)).status).toBe(403);
  });

  test('contacts: create with validation and running code', async () => {
    const bad = await post('/contacts', { name: 'X', role: 'vendor', entityType: 'juristic', taxId: '123' });
    expect(bad.status).toBe(400);
    const ok = await post('/contacts', { name: 'การไฟฟ้าส่วนภูมิภาค', role: 'vendor', entityType: 'juristic', taxId: '0994000165684', branchCode: '00000' });
    expect(ok.status).toBe(201);
    expect(ok.body.item.code).toMatch(/^C\d{5}$/);
  });
});
