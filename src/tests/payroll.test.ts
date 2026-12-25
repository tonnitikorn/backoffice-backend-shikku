import request from 'supertest';
import { createApp } from '../app';
import { makeBranch, makeUser } from './fixtures';
import { Account } from '../models/Account';
import { JournalEntry } from '../models/JournalEntry';
import { ShiftSession } from '../models/ShiftSession';
import { SETTING_DEFAULTS, SETTING_KEYS } from '../models/Setting';
import { ensureChartOfAccounts } from '../services/ledgerService';
import { monthlyWithholding, progressiveTax, proratedMonthly, ssoContribution, TaxRules } from '../services/payrollService';

const app = createApp();
const rules = SETTING_DEFAULTS[SETTING_KEYS.accountingTaxRules] as TaxRules;

describe('payroll calculations (2026 rules)', () => {
  test('social security: 5%, wage base 1,650–17,500, whole baht', () => {
    expect(ssoContribution(2000000, rules.sso)).toEqual({ wage: 1750000, amount: 87500 });
    expect(ssoContribution(1000000, rules.sso)).toEqual({ wage: 1000000, amount: 50000 });
    expect(ssoContribution(100000, rules.sso)).toEqual({ wage: 165000, amount: 8300 });
    expect(ssoContribution(0, rules.sso).amount).toBe(0);
  });

  test('progressive tax brackets', () => {
    expect(progressiveTax(15000000, rules.pit.brackets)).toBe(0);
    expect(progressiveTax(30000000, rules.pit.brackets)).toBe(750000);
    expect(progressiveTax(60000000, rules.pit.brackets)).toBe(750000 + 2000000 + 1500000);
  });

  test('30,000/month all year: 1,975 tax for the year → 164.58 in January', () => {
    const jan = monthlyWithholding({ month: 1, income: 3000000, sso: 87500, ytdIncome: 0, ytdWht: 0, ytdSso: 0, extraDeductions: 0, rules: rules.pit });
    expect(jan).toBe(16458);
    // December settles the remainder exactly.
    const dec = monthlyWithholding({ month: 12, income: 3000000, sso: 87500, ytdIncome: 3000000 * 11, ytdWht: 16458 * 11, ytdSso: 87500 * 11, extraDeductions: 0, rules: rules.pit });
    expect(16458 * 11 + dec).toBe(197500);
  });

  test('15,000/month owes no tax', () => {
    expect(monthlyWithholding({ month: 6, income: 1500000, sso: 75000, ytdIncome: 7500000, ytdWht: 0, ytdSso: 375000, extraDeductions: 0, rules: rules.pit })).toBe(0);
  });

  test('joining mid-month prorates the salary by calendar days', () => {
    expect(proratedMonthly({ rate: 3000000, startDateKey: '2026-11-16' }, '2026-11')).toBe(1500000);
    expect(proratedMonthly({ rate: 3000000, startDateKey: '2026-01-01' }, '2026-11')).toBe(3000000);
  });
});

describe('payroll run API', () => {
  let token = '';
  let branchId = '';
  const acc: Record<string, string> = {};

  beforeAll(async () => {
    token = (await makeUser('accountant')).token;
    branchId = (await makeBranch())._id.toString();
    await ensureChartOfAccounts();
    for (const a of await Account.find({ systemKey: { $exists: true } })) acc[a.systemKey!] = a._id.toString();
  });

  const call = (method: 'get' | 'post' | 'put', path: string, body?: object) =>
    request(app)[method](`/api/accounting${path}`).send(body).set('Authorization', `Bearer ${token}`);

  test('create → edit slip → approve (balanced accrual) → pay → filings', async () => {
    const { user: staff } = await makeUser('staff', [branchId]);
    const linked = await call('post', '/employees', {
      title: 'นางสาว', firstName: 'สมใจ', lastName: 'ใจดี', nationalId: '1409900000001', branchId, startDateKey: '2026-01-01',
      payType: 'monthly', rate: 1800000, commission: { type: 'percent', rate: 2 }, userId: staff._id.toString(),
      bank: { bankName: 'กสิกรไทย', accountNo: '1234567890' },
    });
    expect(linked.status).toBe(201);
    expect(linked.body.item.code).toMatch(/^E\d{4}$/);
    await call('post', '/employees', { firstName: 'สมชาย', lastName: 'ขยัน', nationalId: '1409900000002', branchId, startDateKey: '2026-01-01', payType: 'monthly', rate: 3000000 });

    // Two 10-hour days in Dec 2026 (2 OT hours) and a 150-baht drawer shortage.
    const day = (d: number, h: number, m = 0) => new Date(Date.UTC(2026, 11, d, h - 7, m));
    await ShiftSession.create([
      { branchId, userId: staff._id, openedAt: day(1, 10), closedAt: day(1, 20), openingFloat: 0, openingFloatExpected: 0, status: 'approved', cashVariance: -15000 },
      { branchId, userId: staff._id, openedAt: day(2, 10), closedAt: day(2, 20), openingFloat: 0, openingFloatExpected: 0, status: 'approved', cashVariance: 0 },
    ]);

    const run = await call('post', '/payroll', { period: '2026-12', payDateKey: '2026-12-31' });
    expect(run.status).toBe(201);
    expect((await call('post', '/payroll', { period: '2026-12', payDateKey: '2026-12-31' })).status).toBe(409);

    const detail = await call('get', `/payroll/${run.body.item._id}`);
    const slip = detail.body.slips.find((s: { employee: { name: string } }) => s.employee.name.includes('สมใจ'));
    expect(slip.work).toMatchObject({ workedDays: 2, workedHours: 20, otHours: 4 });
    const ot = slip.earnings.find((e: { key: string }) => e.key === 'ot');
    expect(ot.amount).toBe(Math.round(4 * (1800000 / 30 / 8) * 1.5)); // 4 h × 75 × 1.5 = 450 baht
    expect(slip.deductions.find((d: { key: string }) => d.key === 'cash_short').amount).toBe(15000);
    expect(slip.ssoEmployee).toBe(87500);

    // Add a bonus, drop the shortage, override the base with a reason.
    const base = slip.earnings.find((e: { key: string }) => e.key === 'base');
    const noReason = await call('put', `/payslips/${slip._id}`, { earnings: [{ ...base, amount: 1700000 }], deductions: [] });
    expect(noReason.status).toBe(400);
    const edited = await call('put', `/payslips/${slip._id}`, {
      earnings: [...slip.earnings, { key: 'bonus', label: 'โบนัสปลายปี', amount: 500000, system: false }],
      deductions: slip.deductions.filter((d: { key: string }) => d.key !== 'cash_short'),
      cashShortageInclude: { [slip.work.cashShortages[0].shiftSessionId]: false },
    });
    expect(edited.status).toBe(200);
    expect(edited.body.item.deductions.some((d: { key: string }) => d.key === 'cash_short')).toBe(false);
    expect(edited.body.item.netPay).toBe(edited.body.item.gross - edited.body.item.ssoEmployee - edited.body.item.wht);

    const approved = await call('post', `/payroll/${run.body.item._id}/approve`);
    expect(approved.status).toBe(200);
    expect(approved.body.item.docNo).toMatch(/^PR-202612\d{5}$/);
    const entry = await JournalEntry.findById(approved.body.item.journalEntryId).lean();
    expect(entry!.dateKey).toBe('2026-12-31');
    const sum = (key: string, side: 'debit' | 'credit') => entry!.lines.filter((l) => l.accountId.toString() === acc[key]).reduce((s, l) => s + l[side], 0);
    expect(sum('salary_payable', 'credit')).toBe(approved.body.item.totals.netPay);
    expect(sum('sso_payable', 'credit')).toBe(approved.body.item.totals.ssoEmployee * 2);
    expect(sum('wht_pnd1', 'credit')).toBe(approved.body.item.totals.wht);
    expect((await call('put', `/payslips/${slip._id}`, { earnings: slip.earnings, deductions: [] })).status).toBe(400);

    const paid = await call('post', `/payroll/${run.body.item._id}/pay`, { accountId: acc.bank });
    expect(paid.body.item.status).toBe('paid');

    const pnd1 = await call('get', '/reports/pnd1?period=2026-12');
    expect(pnd1.body.totals.count).toBe(2);
    const sso = await call('get', '/reports/sso?period=2026-12');
    expect(sso.body.totals.total).toBe(sso.body.totals.employee * 2);
    const transfer = await call('get', `/payroll/${run.body.item._id}/transfer-list`);
    expect(transfer.body.items.find((t: { accountNo: string }) => t.accountNo === '1234567890').amount).toBe(edited.body.item.netPay);

    const certs = await call('post', '/payroll/annual-certificates', { year: '2026' });
    expect(certs.body.items).toHaveLength(2);
    expect(certs.body.items[0].form).toBe('pnd1');
  });
});
