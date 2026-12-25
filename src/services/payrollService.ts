import { ClientSession, Types } from 'mongoose';
import { withTransaction } from '../config/db';
import { Branch } from '../models/Branch';
import { Employee, IEmployee } from '../models/Employee';
import { IPayslip, IPayslipItem, IWorkData, Payslip, PayrollRun } from '../models/Payroll';
import { Sale } from '../models/Sale';
import { SETTING_KEYS } from '../models/Setting';
import { ShiftDefinition } from '../models/ShiftDefinition';
import { ShiftSchedule } from '../models/ShiftSchedule';
import { ShiftSession } from '../models/ShiftSession';
import { WhtCertificate } from '../models/WhtCertificate';
import { ApiError } from '../utils/ApiError';
import { recordAudit } from './auditService';
import { getSetting } from './settingsService';
import { accountBySystemKey, assertDateKey, bangkokDateKey, nextDocNo, postJournal, PostLine, reverseJournal } from './ledgerService';

export interface TaxRules {
  vatRate: number;
  sso: { rate: number; minWage: number; maxWage: number };
  pit: { expenseRate: number; expenseCap: number; personalAllowance: number; brackets: [number | null, number][] };
  otMultiplier: number;
  lateGraceMinutes: number;
}

export const getTaxRules = () => getSetting<TaxRules>(SETTING_KEYS.accountingTaxRules);

// --- Pure calculations (satang) ---

/** Social security: 5% of the wage clamped to the floor/ceiling, rounded to whole baht. */
export function ssoContribution(wage: number, rules: TaxRules['sso']): { wage: number; amount: number } {
  if (wage <= 0) return { wage: 0, amount: 0 };
  const base = Math.min(Math.max(wage, rules.minWage), rules.maxWage);
  return { wage: base, amount: Math.round((base * rules.rate) / 100 / 100) * 100 };
}

/** Progressive personal income tax on net taxable income. */
export function progressiveTax(netIncome: number, brackets: TaxRules['pit']['brackets']): number {
  let tax = 0;
  let lower = 0;
  for (const [upper, rate] of brackets) {
    const top = upper ?? Infinity;
    if (netIncome > lower) tax += ((Math.min(netIncome, top) - lower) * rate) / 100;
    if (netIncome <= top) break;
    lower = top;
  }
  return Math.round(tax);
}

/**
 * Monthly withholding by the Revenue Department's annualised method: project the
 * year from what was paid so far plus this month for the months left, work out
 * the year's tax, and spread what is still owed over the remaining months.
 */
export function monthlyWithholding(p: {
  month: number; // 1–12
  income: number;
  sso: number;
  ytdIncome: number;
  ytdWht: number;
  ytdSso: number;
  extraDeductions: number;
  rules: TaxRules['pit'];
}): number {
  const remaining = 13 - p.month;
  const income = p.ytdIncome + p.income * remaining;
  const expense = Math.min(Math.round((income * p.rules.expenseRate) / 100), p.rules.expenseCap);
  const sso = p.ytdSso + p.sso * remaining;
  const taxable = Math.max(0, income - expense - p.rules.personalAllowance - sso - p.extraDeductions);
  const yearTax = progressiveTax(taxable, p.rules.brackets);
  return Math.max(0, Math.round((yearTax - p.ytdWht) / remaining));
}

export function hourlyRate(e: Pick<IEmployee, 'payType' | 'rate' | 'hoursPerDay'>): number {
  if (e.payType === 'hourly') return e.rate;
  if (e.payType === 'daily') return e.rate / e.hoursPerDay;
  return e.rate / 30 / e.hoursPerDay;
}

function daysInPeriod(period: string) {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Monthly salary for the part of the month the person was employed. */
export function proratedMonthly(e: Pick<IEmployee, 'rate' | 'startDateKey' | 'endDateKey'>, period: string): number {
  const days = daysInPeriod(period);
  const first = `${period}-01`;
  const last = `${period}-${String(days).padStart(2, '0')}`;
  const from = e.startDateKey > first ? e.startDateKey : first;
  const to = e.endDateKey && e.endDateKey < last ? e.endDateKey : last;
  if (from > to) return 0;
  const employed = Number(to.slice(8)) - Number(from.slice(8)) + 1;
  return employed === days ? e.rate : Math.round((e.rate * employed) / days);
}

export interface ManualItems {
  earnings?: IPayslipItem[];
  deductions?: IPayslipItem[];
}

/** Build a payslip's money from the employee, worked data and year-to-date. Overrides keep the system figure next to the typed one. */
export function computePayslip(p: {
  employee: Pick<IEmployee, 'payType' | 'rate' | 'hoursPerDay' | 'startDateKey' | 'endDateKey' | 'sso' | 'taxDeductions' | 'commission' | 'fixedAllowances'>;
  period: string;
  work: IWorkData;
  ytd: { income: number; wht: number; sso: number };
  rules: TaxRules;
  previous?: Pick<IPayslip, 'earnings' | 'deductions' | 'wht' | 'whtSystem' | 'whtOverrideNote'>;
}) {
  const e = p.employee;
  const hr = hourlyRate(e);
  const sys: { earnings: IPayslipItem[]; deductions: IPayslipItem[] } = { earnings: [], deductions: [] };
  const add = (list: IPayslipItem[], key: string, label: string, amount: number) => {
    if (amount > 0) list.push({ key, label, amount: Math.round(amount), system: true });
  };
  const base = e.payType === 'monthly' ? proratedMonthly(e, p.period) : e.payType === 'daily' ? e.rate * p.work.workedDays : e.rate * p.work.workedHours;
  add(sys.earnings, 'base', e.payType === 'monthly' ? 'เงินเดือน' : 'ค่าจ้าง', base);
  add(sys.earnings, 'ot', `ค่าล่วงเวลา ${p.work.otHours} ชม.`, p.work.otHours * hr * p.rules.otMultiplier);
  if (e.commission.type === 'percent') add(sys.earnings, 'commission', `คอมมิชชั่น ${e.commission.rate}%`, (p.work.salesTotal * e.commission.rate) / 100);
  for (const a of e.fixedAllowances) add(sys.earnings, 'allowance', a.label, a.amount);
  if (e.payType === 'monthly') add(sys.deductions, 'absence', `ขาดงาน ${p.work.absentDays} วัน`, (p.work.absentDays * e.rate) / 30);
  if (e.payType !== 'hourly') add(sys.deductions, 'late', `มาสาย ${p.work.lateMinutes} นาที`, (p.work.lateMinutes * hr) / 60);
  add(sys.deductions, 'cash_short', 'เงินขาดลิ้นชัก', p.work.cashShortages.filter((c) => c.include).reduce((s, c) => s + c.amount, 0));

  // Keep overrides and manual lines from the previous calculation.
  const merge = (fresh: IPayslipItem[], prev: IPayslipItem[] = []) => {
    const out = fresh.map((item) => {
      const old = prev.find((x) => x.system && x.key === item.key && x.label.split(' ')[0] === item.label.split(' ')[0]);
      return old && old.systemAmount !== undefined ? { ...item, systemAmount: item.amount, amount: old.amount, note: old.note } : item;
    });
    return [...out, ...prev.filter((x) => !x.system)];
  };
  const earnings = merge(sys.earnings, p.previous?.earnings);
  const deductions = merge(sys.deductions, p.previous?.deductions);

  const sum = (list: IPayslipItem[], keys?: string[]) => list.filter((x) => !keys || keys.includes(x.key)).reduce((s, x) => s + x.amount, 0);
  const earned = sum(earnings);
  const gross = earned - sum(deductions, ['absence', 'late']);
  const sso = e.sso.enrolled ? ssoContribution(gross, p.rules.sso) : { wage: 0, amount: 0 };
  const month = Number(p.period.slice(5, 7));
  const whtSystem = monthlyWithholding({ month, income: gross, sso: sso.amount, ytdIncome: p.ytd.income, ytdWht: p.ytd.wht, ytdSso: p.ytd.sso, extraDeductions: e.taxDeductions, rules: p.rules.pit });
  const whtOverridden = p.previous && p.previous.whtOverrideNote !== undefined && p.previous.whtOverrideNote !== '';
  const wht = whtOverridden ? p.previous!.wht : whtSystem;
  const totalDeductions = sum(deductions) + sso.amount + wht;
  return {
    earnings,
    deductions,
    gross,
    ssoWage: sso.wage,
    ssoEmployee: sso.amount,
    ssoEmployer: sso.amount,
    wht,
    whtSystem,
    whtOverrideNote: whtOverridden ? p.previous!.whtOverrideNote : undefined,
    totalDeductions,
    netPay: earned - totalDeductions,
  };
}

// --- Data from the shop ---

const BKK_MS = 7 * 3600 * 1000;
function periodRange(period: string) {
  const [y, m] = period.split('-').map(Number);
  return { start: new Date(Date.UTC(y, m - 1, 1) - BKK_MS), end: new Date(Date.UTC(y, m, 1) - BKK_MS) };
}

/** Shifts, schedule and POS sales of the employee's shop login during the month. */
export async function gatherWork(e: IEmployee, period: string, rules: TaxRules): Promise<IWorkData> {
  const empty: IWorkData = { scheduledDays: 0, workedDays: 0, absentDays: 0, workedHours: 0, otHours: 0, lateMinutes: 0, salesTotal: 0, cashShortages: [] };
  if (!e.userId) return empty;
  const { start, end } = periodRange(period);
  const [sessions, schedules, sales] = await Promise.all([
    ShiftSession.find({ userId: e.userId, openedAt: { $gte: start, $lt: end } }).sort({ openedAt: 1 }).lean(),
    ShiftSchedule.find({ userId: e.userId, status: 'published', date: { $gte: new Date(start.getTime() - 86400000), $lt: end } }).lean(),
    Sale.aggregate<{ total: number }>([{ $match: { soldBy: e.userId, status: 'completed', createdAt: { $gte: start, $lt: end } } }, { $group: { _id: null, total: { $sum: '$netTotal' } } }]),
  ]);
  const defs = new Map((await ShiftDefinition.find({ _id: { $in: schedules.map((s) => s.shiftDefinitionId) } }).lean()).map((d) => [d._id.toString(), d]));

  const hoursByDay = new Map<string, number>();
  const firstOpen = new Map<string, Date>();
  for (const s of sessions) {
    const day = bangkokDateKey(s.openedAt);
    if (!firstOpen.has(day)) firstOpen.set(day, s.openedAt);
    const closed = s.closedAt ?? null;
    if (closed) hoursByDay.set(day, (hoursByDay.get(day) ?? 0) + (closed.getTime() - s.openedAt.getTime()) / 3600000);
    else hoursByDay.set(day, hoursByDay.get(day) ?? 0);
  }
  const today = bangkokDateKey();
  const scheduled = new Map<string, string>(); // day → start time
  for (const s of schedules) {
    const day = bangkokDateKey(s.date);
    if (!day.startsWith(period)) continue;
    const def = defs.get(s.shiftDefinitionId.toString());
    const prev = scheduled.get(day);
    if (def && (!prev || def.startTime < prev)) scheduled.set(day, def.startTime);
  }
  let lateMinutes = 0;
  let absentDays = 0;
  for (const [day, startTime] of scheduled) {
    const opened = firstOpen.get(day);
    if (!opened) {
      if (day < today) absentDays += 1;
      continue;
    }
    const [hh, mm] = startTime.split(':').map(Number);
    const due = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8)), hh, mm) - BKK_MS);
    const late = Math.floor((opened.getTime() - due.getTime()) / 60000);
    if (late > rules.lateGraceMinutes) lateMinutes += late;
  }
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const workedHours = round2([...hoursByDay.values()].reduce((s, h) => s + h, 0));
  const otHours = round2([...hoursByDay.values()].reduce((s, h) => s + Math.max(0, h - e.hoursPerDay), 0));
  return {
    scheduledDays: scheduled.size,
    workedDays: hoursByDay.size,
    absentDays,
    workedHours,
    otHours,
    lateMinutes,
    salesTotal: sales[0]?.total ?? 0,
    cashShortages: sessions
      .filter((s) => s.status === 'approved' && (s.cashVariance ?? 0) < 0)
      .map((s) => ({ shiftSessionId: s._id, dateKey: bangkokDateKey(s.openedAt), amount: -(s.cashVariance ?? 0), include: true })),
  };
}

/** Income, tax and SSO already paid this calendar year before `period` (approved or paid runs). */
async function yearToDate(employeeId: Types.ObjectId, period: string) {
  const runs = await PayrollRun.find({ status: { $in: ['approved', 'paid'] }, period: { $gte: `${period.slice(0, 4)}-01`, $lt: period } }, { _id: 1 }).lean();
  const slips = await Payslip.find({ runId: { $in: runs.map((r) => r._id) }, employeeId }, { gross: 1, wht: 1, ssoEmployee: 1 }).lean();
  return slips.reduce((t, s) => ({ income: t.income + s.gross, wht: t.wht + s.wht, sso: t.sso + s.ssoEmployee }), { income: 0, wht: 0, sso: 0 });
}

function employedDuring(e: IEmployee, period: string) {
  const first = `${period}-01`;
  const last = `${period}-${String(daysInPeriod(period)).padStart(2, '0')}`;
  return e.startDateKey <= last && (!e.endDateKey || e.endDateKey >= first);
}

async function snapshot(e: IEmployee) {
  const branch = e.branchId ? await Branch.findById(e.branchId, { name: 1 }).lean() : null;
  return { code: e.code, name: `${e.title ?? ''}${e.firstName} ${e.lastName}`.trim(), position: e.position, branchName: branch?.name, nationalId: e.nationalId, bank: e.bank };
}

async function buildSlip(runId: Types.ObjectId, period: string, e: IEmployee, rules: TaxRules, previous?: IPayslip) {
  const work = await gatherWork(e, period, rules);
  if (previous) {
    const keep = new Map(previous.work.cashShortages.map((c) => [c.shiftSessionId.toString(), c.include]));
    for (const c of work.cashShortages) if (keep.has(c.shiftSessionId.toString())) c.include = keep.get(c.shiftSessionId.toString())!;
  }
  const ytd = await yearToDate(e._id, period);
  const money = computePayslip({ employee: e, period, work, ytd, rules, previous });
  return { runId, employeeId: e._id, employee: await snapshot(e), work, ytd, ...money };
}

async function refreshTotals(runId: Types.ObjectId | string, session?: ClientSession) {
  const slips = await Payslip.find({ runId }).session(session ?? null).lean();
  const totals = slips.reduce(
    (t, s) => ({
      gross: t.gross + s.gross,
      ssoEmployee: t.ssoEmployee + s.ssoEmployee,
      ssoEmployer: t.ssoEmployer + s.ssoEmployer,
      wht: t.wht + s.wht,
      deductions: t.deductions + s.totalDeductions,
      netPay: t.netPay + s.netPay,
      headcount: t.headcount + 1,
    }),
    { gross: 0, ssoEmployee: 0, ssoEmployer: 0, wht: 0, deductions: 0, netPay: 0, headcount: 0 },
  );
  await PayrollRun.updateOne({ _id: runId }, { $set: { totals } }, { session });
  return totals;
}

export async function createRun(period: string, payDateKey: string, userId: string) {
  if (!/^\d{4}-\d{2}$/.test(period)) throw ApiError.badRequest('period must be YYYY-MM');
  assertDateKey(payDateKey, 'payDate');
  if (await PayrollRun.exists({ period, status: { $ne: 'voided' } })) throw ApiError.conflict(`มีรอบเงินเดือน ${period} แล้ว`);
  const rules = await getTaxRules();
  const employees = (await Employee.find({ active: true }).lean()).filter((e) => employedDuring(e as IEmployee, period));
  if (employees.length === 0) throw ApiError.badRequest('ไม่มีพนักงานที่ทำงานในเดือนนี้');
  const run = await PayrollRun.create({ period, payDateKey, createdBy: userId, totals: { gross: 0, ssoEmployee: 0, ssoEmployer: 0, wht: 0, deductions: 0, netPay: 0, headcount: 0 } });
  for (const e of employees) await Payslip.create(await buildSlip(run._id, period, e as IEmployee, rules));
  await refreshTotals(run._id);
  await recordAudit({ userId, action: 'payroll.create', entityType: 'PayrollRun', entityId: run._id.toString(), after: { period } });
  return PayrollRun.findById(run._id);
}

/** Re-read shifts and sales for a draft run, keeping overrides, manual lines and shortage choices. */
export async function recalculate(runId: string, userId: string) {
  const run = await PayrollRun.findById(runId);
  if (!run) throw ApiError.notFound();
  if (run.status !== 'draft') throw ApiError.badRequest('คำนวณใหม่ได้เฉพาะรอบที่ยังเป็นร่าง');
  const rules = await getTaxRules();
  const slips = await Payslip.find({ runId: run._id }).lean();
  for (const slip of slips) {
    const e = await Employee.findById(slip.employeeId).lean();
    if (!e) continue;
    await Payslip.updateOne({ _id: slip._id }, { $set: await buildSlip(run._id, run.period, e as IEmployee, rules, slip as IPayslip) });
  }
  await refreshTotals(run._id);
  await recordAudit({ userId, action: 'payroll.recalculate', entityType: 'PayrollRun', entityId: runId });
  return run;
}

export interface PayslipEdit {
  earnings: { key: string; label: string; amount: number; system: boolean; note?: string }[];
  deductions: { key: string; label: string; amount: number; system: boolean; note?: string }[];
  cashShortageInclude?: Record<string, boolean>;
  whtOverride?: { amount: number; note: string } | null;
}

/** Accounting edits a draft slip: change system figures (with a note), add/remove manual lines, include/exclude shortages, override tax. */
export async function editPayslip(slipId: string, edit: PayslipEdit, userId: string) {
  const slip = await Payslip.findById(slipId);
  if (!slip) throw ApiError.notFound();
  const run = await PayrollRun.findById(slip.runId);
  if (!run || run.status !== 'draft') throw ApiError.badRequest('แก้ไขได้เฉพาะรอบที่ยังเป็นร่าง');
  const before = slip.toObject();
  const withSystem = (incoming: PayslipEdit['earnings'], current: IPayslipItem[]): IPayslipItem[] =>
    incoming.map((i): IPayslipItem => {
      if (!i.system) return { key: i.key, label: i.label, amount: i.amount, system: false, note: i.note };
      const cur = current.find((c) => c.system && c.key === i.key && c.label === i.label);
      if (!cur) throw ApiError.badRequest(`ไม่พบรายการระบบ ${i.label}`);
      const sysAmount = cur.systemAmount ?? cur.amount;
      if (i.amount !== sysAmount && !i.note?.trim()) throw ApiError.badRequest(`แก้ยอด "${i.label}" ต้องใส่เหตุผล`);
      return i.amount === sysAmount ? { ...cur, amount: sysAmount, systemAmount: undefined, note: undefined } : { ...cur, amount: i.amount, systemAmount: sysAmount, note: i.note };
    });
  const previous = {
    earnings: withSystem(edit.earnings, slip.earnings),
    deductions: withSystem(edit.deductions, slip.deductions),
    wht: edit.whtOverride ? edit.whtOverride.amount : slip.whtSystem,
    whtSystem: slip.whtSystem,
    whtOverrideNote: edit.whtOverride ? edit.whtOverride.note : '',
  };
  if (edit.whtOverride && !edit.whtOverride.note.trim()) throw ApiError.badRequest('แก้ภาษีหัก ณ ที่จ่าย ต้องใส่เหตุผล');
  const work = slip.toObject().work;
  for (const c of work.cashShortages) {
    const v = edit.cashShortageInclude?.[c.shiftSessionId.toString()];
    if (v !== undefined) c.include = v;
  }
  // Shortage total follows the include flags unless the line was overridden by hand.
  const shortage = work.cashShortages.filter((c) => c.include).reduce((s, c) => s + c.amount, 0);
  const cs = previous.deductions.find((d) => d.system && d.key === 'cash_short');
  if (cs && cs.systemAmount === undefined) cs.amount = shortage;
  if (!cs && shortage > 0) previous.deductions.push({ key: 'cash_short', label: 'เงินขาดลิ้นชัก', amount: shortage, system: true });

  const e = await Employee.findById(slip.employeeId).lean();
  if (!e) throw ApiError.notFound('ไม่พบพนักงาน');
  const money = computePayslip({ employee: e as IEmployee, period: run.period, work, ytd: slip.ytd, rules: await getTaxRules(), previous: previous as never });
  await Payslip.updateOne({ _id: slip._id }, { $set: { ...money, work } });
  await refreshTotals(run._id);
  const after = await Payslip.findById(slipId).lean();
  await recordAudit({ userId, action: 'payroll.editSlip', entityType: 'Payslip', entityId: slipId, before, after });
  return after!;
}

const EARNING_ACCOUNT: Record<string, string> = { ot: 'ot_expense', commission: 'commission_expense' };
const DEDUCTION_ACCOUNT: Record<string, string> = { cash_short: 'cash_short', advance: 'employee_advance', other_deduction: 'employee_advance' };

/** Accrue the month: expenses and employer SSO in, net pay / tax / SSO owed out. */
export async function approveRun(runId: string, userId: string) {
  const result = await withTransaction(async (session) => {
    const run = await PayrollRun.findById(runId).session(session);
    if (!run) throw ApiError.notFound();
    if (run.status !== 'draft') throw ApiError.badRequest('อนุมัติได้เฉพาะรอบที่เป็นร่าง');
    const slips = await Payslip.find({ runId: run._id }).session(session).lean();
    if (slips.some((s) => s.netPay < 0)) throw ApiError.badRequest('มีสลิปที่ยอดสุทธิติดลบ');
    const employees = new Map((await Employee.find({ _id: { $in: slips.map((s) => s.employeeId) } }).session(session).lean()).map((e) => [e._id.toString(), e]));
    const acc = async (key: string) => (await accountBySystemKey(key, session))._id.toString();
    const bucket = new Map<string, { accountId: string; branchId?: string; debit: number; credit: number }>();
    const put = (accountId: string, branchId: string | undefined, debit: number, credit: number) => {
      const k = `${accountId}|${branchId ?? ''}`;
      const cur = bucket.get(k) ?? { accountId, branchId, debit: 0, credit: 0 };
      cur.debit += debit;
      cur.credit += credit;
      bucket.set(k, cur);
    };
    for (const s of slips) {
      const branchId = employees.get(s.employeeId.toString())?.branchId?.toString();
      for (const item of s.earnings) put(await acc(EARNING_ACCOUNT[item.key] ?? 'salary_expense'), branchId, item.amount, 0);
      for (const item of s.deductions) {
        if (item.key === 'absence' || item.key === 'late') put(await acc('salary_expense'), branchId, 0, item.amount);
        else put(await acc(DEDUCTION_ACCOUNT[item.key] ?? 'employee_advance'), branchId, 0, item.amount);
      }
      put(await acc('sso_expense'), branchId, s.ssoEmployer, 0);
      put(await acc('sso_payable'), branchId, 0, s.ssoEmployee + s.ssoEmployer);
      put(await acc('wht_pnd1'), branchId, 0, s.wht);
      put(await acc('salary_payable'), branchId, 0, s.netPay);
    }
    // Net each account-branch to one side.
    const lines: PostLine[] = [...bucket.values()].map((b) => (b.debit >= b.credit ? { accountId: b.accountId, branchId: b.branchId, debit: b.debit - b.credit } : { accountId: b.accountId, branchId: b.branchId, credit: b.credit - b.debit }));
    const [y, m] = run.period.split('-').map(Number);
    const accrualDate = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    const docNo = await nextDocNo('PR', accrualDate, session);
    const entry = await postJournal({ dateKey: accrualDate, memo: `${docNo} เงินเดือน ${run.period}`, sourceType: 'payroll', sourceId: run._id, sourceDocNo: docNo, lines, createdBy: userId }, session);
    await PayrollRun.updateOne({ _id: run._id }, { $set: { status: 'approved', docNo, journalEntryId: entry._id, approvedBy: userId, approvedAt: new Date() } }, { session });
    return PayrollRun.findById(runId).session(session);
  });
  await recordAudit({ userId, action: 'payroll.approve', entityType: 'PayrollRun', entityId: runId, after: { docNo: result?.docNo } });
  return result!;
}

export async function payRun(runId: string, input: { accountId: string; dateKey?: string }, userId: string) {
  const result = await withTransaction(async (session) => {
    const run = await PayrollRun.findById(runId).session(session);
    if (!run) throw ApiError.notFound();
    if (run.status !== 'approved') throw ApiError.badRequest('จ่ายได้เฉพาะรอบที่อนุมัติแล้ว');
    const dateKey = input.dateKey ?? run.payDateKey;
    const payable = await accountBySystemKey('salary_payable', session);
    const entry = await postJournal(
      {
        dateKey,
        memo: `จ่ายเงินเดือน ${run.period} (${run.docNo})`,
        sourceType: 'payroll_payment',
        sourceId: run._id,
        sourceDocNo: run.docNo,
        lines: [
          { accountId: payable._id, debit: run.totals.netPay },
          { accountId: input.accountId, credit: run.totals.netPay },
        ],
        createdBy: userId,
      },
      session,
    );
    await PayrollRun.updateOne({ _id: run._id }, { $set: { status: 'paid', payAccountId: input.accountId, paymentJournalId: entry._id, paidAt: new Date() } }, { session });
    return PayrollRun.findById(runId).session(session);
  });
  await recordAudit({ userId, action: 'payroll.pay', entityType: 'PayrollRun', entityId: runId });
  return result!;
}

export async function voidRun(runId: string, reason: string, userId: string) {
  const result = await withTransaction(async (session) => {
    const run = await PayrollRun.findById(runId).session(session);
    if (!run) throw ApiError.notFound();
    if (run.status === 'voided') throw ApiError.badRequest('รอบนี้ยกเลิกแล้ว');
    for (const jid of [run.paymentJournalId, run.journalEntryId].filter(Boolean)) await reverseJournal(jid!, { memo: `ยกเลิกเงินเดือน ${run.period}: ${reason}`, createdBy: userId }, session);
    await PayrollRun.updateOne({ _id: run._id }, { $set: { status: 'voided', voidReason: reason } }, { session });
    return PayrollRun.findById(runId).session(session);
  });
  await recordAudit({ userId, action: 'payroll.void', entityType: 'PayrollRun', entityId: runId, after: { reason } });
  return result!;
}

// --- Filing ---

async function slipsForPeriod(period: string) {
  const run = await PayrollRun.findOne({ period, status: { $in: ['approved', 'paid'] } }).lean();
  if (!run) return { run: null, slips: [] };
  return { run, slips: await Payslip.find({ runId: run._id }).sort({ 'employee.code': 1 }).lean() };
}

/** ภ.ง.ด.1 attachment: every employee paid in the month, income 40(1) and tax withheld. */
export async function pnd1(period: string) {
  const { run, slips } = await slipsForPeriod(period);
  const rows = slips.map((s, i) => ({ no: i + 1, nationalId: s.employee.nationalId ?? '', name: s.employee.name, payDateKey: run!.payDateKey, income: s.gross, tax: s.wht, condition: 1 }));
  return { period, run, rows, totals: { count: rows.length, income: rows.reduce((t, r) => t + r.income, 0), tax: rows.reduce((t, r) => t + r.tax, 0) } };
}

/** สปส.1-10 attachment: insured employees, wage base and contributions. */
export async function sso110(period: string) {
  const { run, slips } = await slipsForPeriod(period);
  const rows = slips.filter((s) => s.ssoEmployee > 0).map((s, i) => ({ no: i + 1, nationalId: s.employee.nationalId ?? '', name: s.employee.name, wage: s.ssoWage, contribution: s.ssoEmployee }));
  const employee = rows.reduce((t, r) => t + r.contribution, 0);
  return { period, run, rows, totals: { count: rows.length, wage: rows.reduce((t, r) => t + r.wage, 0), employee, employer: employee, total: employee * 2 } };
}

/** Bank transfer list for a run. */
export async function transferList(runId: string) {
  const slips = await Payslip.find({ runId }).sort({ 'employee.code': 1 }).lean();
  return slips.map((s) => ({ code: s.employee.code, name: s.employee.name, bankName: s.employee.bank?.bankName ?? '', accountNo: s.employee.bank?.accountNo ?? '', accountName: s.employee.bank?.accountName ?? s.employee.name, amount: s.netPay }));
}

/** Year-end 50 ทวิ (row 1, 40(1)) per employee from approved/paid runs. Re-issuing voids the earlier one. */
export async function issueAnnualCertificates(year: string, userId: string) {
  if (!/^\d{4}$/.test(year)) throw ApiError.badRequest('year must be YYYY');
  const runs = await PayrollRun.find({ status: { $in: ['approved', 'paid'] }, period: { $gte: `${year}-01`, $lte: `${year}-12` } }).lean();
  const slips = await Payslip.find({ runId: { $in: runs.map((r) => r._id) } }).lean();
  const byEmployee = new Map<string, { income: number; tax: number; sso: number; slip: (typeof slips)[number] }>();
  for (const s of slips) {
    const cur = byEmployee.get(s.employeeId.toString()) ?? { income: 0, tax: 0, sso: 0, slip: s };
    cur.income += s.gross;
    cur.tax += s.wht;
    cur.sso += s.ssoEmployee;
    cur.slip = s;
    byEmployee.set(s.employeeId.toString(), cur);
  }
  const dateKey = `${year}-12-31`;
  const issued = [];
  for (const [employeeId, v] of byEmployee) {
    const e = await Employee.findById(employeeId).lean();
    await WhtCertificate.updateMany({ sourceType: 'payroll_annual', sourceId: employeeId, dateKey, status: 'issued' }, { $set: { status: 'voided', voidReason: 'ออกใหม่' } });
    const cert = await WhtCertificate.create({
      docNo: await nextDocNo('WT', dateKey),
      form: 'pnd1',
      dateKey,
      payee: { employeeId, name: v.slip.employee.name, taxId: e?.nationalId, address: e?.address, entityType: 'individual' },
      items: [{ row: 1, incomeType: '40(1)', description: 'เงินเดือน ค่าจ้าง เบี้ยเลี้ยง โบนัส ฯลฯ ตามมาตรา 40 (1)', dateKey, amount: v.income, tax: v.tax }],
      totalAmount: v.income,
      totalTax: v.tax,
      sourceType: 'payroll_annual',
      sourceId: employeeId,
      createdBy: userId,
    });
    issued.push({ ...cert.toObject(), sso: v.sso });
  }
  await recordAudit({ userId, action: 'payroll.annualCertificates', entityType: 'WhtCertificate', after: { year, count: issued.length } });
  return issued;
}

export { bangkokDateKey };
