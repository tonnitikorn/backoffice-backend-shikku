import { ClientSession, Types } from 'mongoose';
import { Account, AccountType, IAccount, isDebitNormal } from '../models/Account';
import { JournalEntry, IJournalEntry, JournalSource } from '../models/JournalEntry';
import { DocumentSequence } from '../models/DocumentSequence';
import { SETTING_KEYS } from '../models/Setting';
import { getSetting } from './settingsService';
import { ApiError } from '../utils/ApiError';

/** Bangkok calendar day of an instant. */
export function bangkokDateKey(instant: Date = new Date()): string {
  return new Date(instant.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

export function assertDateKey(dateKey: string, name = 'date'): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || Number.isNaN(Date.parse(`${dateKey}T00:00:00Z`))) {
    throw ApiError.badRequest(`${name} must be YYYY-MM-DD`);
  }
  return dateKey;
}

// --- Chart of accounts ---

type SeedAccount = [code: string, name: string, type: AccountType, systemKey?: string, isHeader?: boolean];

/** Thai SME chart. systemKey = accounts the ledger posts to automatically. */
export const DEFAULT_ACCOUNTS: SeedAccount[] = [
  ['100000', 'สินทรัพย์', 'asset', undefined, true],
  ['111100', 'เงินสด', 'asset', 'cash'],
  ['111200', 'เงินสดย่อย', 'asset', 'petty_cash'],
  ['112100', 'เงินฝากธนาคาร', 'asset', 'bank'],
  ['113100', 'ลูกหนี้การค้า', 'asset', 'receivable'],
  ['114100', 'สินค้าคงเหลือ', 'asset', 'inventory'],
  ['115100', 'ภาษีซื้อ', 'asset', 'input_vat'],
  ['115200', 'ภาษีซื้อยังไม่ถึงกำหนด', 'asset', 'input_vat_pending'],
  ['115300', 'ภาษีเงินได้ถูกหัก ณ ที่จ่าย', 'asset', 'wht_receivable'],
  ['116100', 'เงินเบิกล่วงหน้าพนักงาน', 'asset', 'employee_advance'],
  ['116200', 'เงินมัดจำและเงินประกัน', 'asset'],
  ['121100', 'อุปกรณ์และเครื่องตกแต่งร้าน', 'asset'],
  ['121900', 'ค่าเสื่อมราคาสะสม', 'asset'],
  ['200000', 'หนี้สิน', 'liability', undefined, true],
  ['211100', 'เจ้าหนี้การค้า', 'liability', 'payable'],
  ['212100', 'ค่าใช้จ่ายค้างจ่าย', 'liability', 'accrued_expense'],
  ['212200', 'เงินเดือนค้างจ่าย', 'liability', 'salary_payable'],
  ['213100', 'ภาษีขาย', 'liability', 'output_vat'],
  ['213200', 'ภาษีมูลค่าเพิ่มค้างจ่าย', 'liability', 'vat_payable'],
  ['214100', 'ภาษีหัก ณ ที่จ่ายค้างจ่าย ภ.ง.ด.1', 'liability', 'wht_pnd1'],
  ['214200', 'ภาษีหัก ณ ที่จ่ายค้างจ่าย ภ.ง.ด.3', 'liability', 'wht_pnd3'],
  ['214300', 'ภาษีหัก ณ ที่จ่ายค้างจ่าย ภ.ง.ด.53', 'liability', 'wht_pnd53'],
  ['215100', 'เงินประกันสังคมค้างจ่าย', 'liability', 'sso_payable'],
  ['216100', 'เงินกู้ยืมจากหุ้นส่วน', 'liability'],
  ['300000', 'ส่วนของผู้เป็นหุ้นส่วน', 'equity', undefined, true],
  ['311100', 'ทุนหุ้นส่วน', 'equity', 'capital'],
  ['321100', 'กำไร (ขาดทุน) สะสม', 'equity', 'retained_earnings'],
  ['331100', 'ยอดยกมา (ปรับปรุงเปิดระบบ)', 'equity', 'opening_balance'],
  ['400000', 'รายได้', 'income', undefined, true],
  ['411100', 'รายได้จากการขายสินค้า', 'income', 'sales'],
  ['411200', 'รับคืนสินค้าและส่วนลดจ่าย', 'income', 'sales_returns'],
  ['412100', 'รายได้อื่น', 'income', 'other_income'],
  ['412200', 'เงินเกินจากการปิดกะ', 'income', 'cash_over'],
  ['500000', 'ค่าใช้จ่าย', 'expense', undefined, true],
  ['511100', 'ต้นทุนขาย', 'expense', 'cogs'],
  ['511200', 'ซื้อสินค้า', 'expense', 'purchases'],
  ['521100', 'เงินเดือนและค่าจ้าง', 'expense', 'salary_expense'],
  ['521200', 'ค่าล่วงเวลา', 'expense', 'ot_expense'],
  ['521300', 'ค่าคอมมิชชั่น', 'expense', 'commission_expense'],
  ['521400', 'เงินสมทบประกันสังคม', 'expense', 'sso_expense'],
  ['521500', 'สวัสดิการพนักงาน', 'expense'],
  ['522100', 'ค่าเช่า', 'expense', 'rent_expense'],
  ['522200', 'ค่าไฟฟ้า', 'expense', 'electricity_expense'],
  ['522300', 'ค่าน้ำประปา', 'expense', 'water_expense'],
  ['522400', 'ค่าโทรศัพท์และอินเทอร์เน็ต', 'expense'],
  ['522500', 'ค่าขนส่ง', 'expense', 'shipping_expense'],
  ['522600', 'ค่าบรรจุภัณฑ์', 'expense', 'packaging_expense'],
  ['522700', 'ค่าโฆษณาและส่งเสริมการขาย', 'expense', 'advertising_expense'],
  ['522800', 'ค่าธรรมเนียมธนาคารและแพลตฟอร์ม', 'expense'],
  ['522900', 'ค่าซ่อมแซมและบำรุงรักษา', 'expense'],
  ['523100', 'ค่าวัสดุสิ้นเปลือง', 'expense'],
  ['523200', 'ค่าบริการวิชาชีพ', 'expense'],
  ['523300', 'ค่าเสื่อมราคา', 'expense'],
  ['523400', 'เงินขาดจากการปิดกะ', 'expense', 'cash_short'],
  ['523500', 'ภาษีซื้อต้องห้าม', 'expense'],
  ['529900', 'ค่าใช้จ่ายเบ็ดเตล็ด', 'expense', 'misc_expense'],
];

/** Insert any default account that is missing (by code or systemKey). Safe to call repeatedly. */
export async function ensureChartOfAccounts(): Promise<number> {
  const existing = await Account.find({}, { code: 1, systemKey: 1 }).lean();
  const codes = new Set(existing.map((a) => a.code));
  const keys = new Set(existing.map((a) => a.systemKey).filter(Boolean));
  const missing = DEFAULT_ACCOUNTS.filter(([code, , , key]) => !codes.has(code) && !(key && keys.has(key)));
  if (missing.length === 0) return 0;
  await Account.insertMany(
    missing.map(([code, name, type, systemKey, isHeader]) => ({ code, name, type, systemKey, isHeader: Boolean(isHeader) })),
    { ordered: false },
  );
  return missing.length;
}

export async function accountBySystemKey(key: string, session?: ClientSession): Promise<IAccount> {
  let acc = await Account.findOne({ systemKey: key }).session(session ?? null);
  if (!acc) {
    await ensureChartOfAccounts();
    acc = await Account.findOne({ systemKey: key }).session(session ?? null);
  }
  if (!acc) throw ApiError.badRequest(`ไม่พบบัญชีระบบ ${key}`);
  return acc;
}

// --- Document numbers ---

/** Next number for a prefix in the month of dateKey: PREFIX-YYYYMM#####. Inside a transaction a rollback also undoes the increment. */
export async function nextDocNo(prefix: string, dateKey: string, session?: ClientSession): Promise<string> {
  const ym = dateKey.slice(0, 4) + dateKey.slice(5, 7);
  const key = `${prefix}-${ym}`;
  const doc = await DocumentSequence.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { upsert: true, new: true, session });
  return `${key}${String(doc!.seq).padStart(5, '0')}`;
}

// --- Period lock ---

export async function getLockDate(): Promise<string> {
  return (await getSetting<string>(SETTING_KEYS.accountingLockDate)) || '';
}

export async function assertPeriodOpen(dateKey: string) {
  const lock = await getLockDate();
  if (lock && dateKey <= lock) throw ApiError.badRequest(`งวดบัญชีถึงวันที่ ${lock} ปิดแล้ว ลงรายการวันที่ ${dateKey} ไม่ได้`);
}

// --- Posting ---

export interface PostLine {
  accountId: Types.ObjectId | string;
  branchId?: Types.ObjectId | string;
  contactId?: Types.ObjectId | string;
  description?: string;
  debit?: number;
  credit?: number;
}

/** Drop zero lines, merge nothing, and check every line is whole satang and one-sided. */
function cleanLines(lines: PostLine[]) {
  const out = lines
    .map((l) => ({ ...l, debit: l.debit ?? 0, credit: l.credit ?? 0 }))
    .filter((l) => l.debit !== 0 || l.credit !== 0);
  for (const l of out) {
    if (!Number.isInteger(l.debit) || !Number.isInteger(l.credit)) throw ApiError.badRequest('จำนวนเงินต้องเป็นสตางค์เต็ม');
    if (l.debit < 0 || l.credit < 0) throw ApiError.badRequest('จำนวนเงินติดลบไม่ได้');
    if (l.debit > 0 && l.credit > 0) throw ApiError.badRequest('บรรทัดเดียวมีทั้งเดบิตและเครดิตไม่ได้');
  }
  return out;
}

export async function postJournal(
  input: {
    dateKey: string;
    memo?: string;
    sourceType: JournalSource;
    sourceId?: Types.ObjectId | string;
    sourceDocNo?: string;
    docNo?: string; // defaults to a new JV number
    lines: PostLine[];
    createdBy: Types.ObjectId | string;
  },
  session?: ClientSession,
) {
  assertDateKey(input.dateKey);
  await assertPeriodOpen(input.dateKey);
  const lines = cleanLines(input.lines);
  if (lines.length < 2) throw ApiError.badRequest('รายการบัญชีต้องมีอย่างน้อย 2 บรรทัด');
  const debit = lines.reduce((s, l) => s + l.debit, 0);
  const credit = lines.reduce((s, l) => s + l.credit, 0);
  if (debit !== credit) throw ApiError.badRequest(`เดบิต (${debit / 100}) ไม่เท่ากับเครดิต (${credit / 100})`);

  const accountIds = [...new Set(lines.map((l) => l.accountId.toString()))];
  const accounts = await Account.find({ _id: { $in: accountIds } }).session(session ?? null);
  if (accounts.length !== accountIds.length) throw ApiError.badRequest('ไม่พบบัญชีบางรายการ');
  const bad = accounts.find((a) => a.isHeader || !a.active);
  if (bad) throw ApiError.badRequest(`บัญชี ${bad.code} ${bad.name} ลงรายการไม่ได้ (เป็นบัญชีคุมหรือปิดใช้งาน)`);

  const docNo = input.docNo ?? (await nextDocNo('JV', input.dateKey, session));
  const [entry] = await JournalEntry.create(
    [
      {
        docNo,
        dateKey: input.dateKey,
        memo: input.memo,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        sourceDocNo: input.sourceDocNo,
        lines,
        total: debit,
        createdBy: input.createdBy,
      },
    ],
    { session },
  );
  return entry;
}

/** Undo a posted entry with a mirror entry on `dateKey` (default: the original date). */
export async function reverseJournal(
  entryId: Types.ObjectId | string,
  input: { dateKey?: string; memo?: string; createdBy: Types.ObjectId | string },
  session?: ClientSession,
) {
  const original = await JournalEntry.findById(entryId).session(session ?? null);
  if (!original) throw ApiError.notFound('ไม่พบรายการบัญชี');
  if (original.status === 'reversed') throw ApiError.badRequest('รายการนี้กลับรายการไปแล้ว');
  if (original.reversalOfId) throw ApiError.badRequest('รายการกลับรายการ กลับซ้ำไม่ได้');
  const dateKey = input.dateKey ?? original.dateKey;
  const reversal = await postJournal(
    {
      dateKey,
      memo: input.memo ?? `กลับรายการ ${original.docNo}`,
      sourceType: original.sourceType,
      sourceId: original.sourceId,
      sourceDocNo: original.sourceDocNo,
      lines: original.lines.map((l) => ({ accountId: l.accountId, branchId: l.branchId, contactId: l.contactId, description: l.description, debit: l.credit, credit: l.debit })),
      createdBy: input.createdBy,
    },
    session,
  );
  await JournalEntry.updateOne({ _id: reversal._id }, { $set: { reversalOfId: original._id } }, { session });
  await JournalEntry.updateOne({ _id: original._id }, { $set: { status: 'reversed', reversedById: reversal._id } }, { session });
  return reversal;
}

// --- Balances ---

export interface AccountBalance {
  accountId: string;
  code: string;
  name: string;
  type: AccountType;
  debit: number;
  credit: number;
  /** Positive in the account's normal direction. */
  balance: number;
}

/**
 * Debit/credit totals per account over [fromKey, toKey] (either may be open).
 * Reversed entries and their reversals both stay in, so they cancel out.
 */
export async function accountTotals(params: { fromKey?: string; toKey?: string; branchId?: string }): Promise<AccountBalance[]> {
  const match: Record<string, unknown> = {};
  if (params.fromKey || params.toKey) {
    match.dateKey = {};
    if (params.fromKey) (match.dateKey as Record<string, string>).$gte = params.fromKey;
    if (params.toKey) (match.dateKey as Record<string, string>).$lte = params.toKey;
  }
  const pipeline: Record<string, unknown>[] = [{ $match: match }, { $unwind: '$lines' }];
  if (params.branchId) pipeline.push({ $match: { 'lines.branchId': new Types.ObjectId(params.branchId) } });
  pipeline.push({ $group: { _id: '$lines.accountId', debit: { $sum: '$lines.debit' }, credit: { $sum: '$lines.credit' } } });
  const rows = await JournalEntry.aggregate<{ _id: Types.ObjectId; debit: number; credit: number }>(pipeline as never);
  const accounts = await Account.find({ _id: { $in: rows.map((r) => r._id) } }).lean();
  const byId = new Map(accounts.map((a) => [a._id.toString(), a]));
  return rows
    .map((r) => {
      const a = byId.get(r._id.toString())!;
      const net = r.debit - r.credit;
      return { accountId: r._id.toString(), code: a.code, name: a.name, type: a.type, debit: r.debit, credit: r.credit, balance: isDebitNormal(a.type) ? net : -net };
    })
    .sort((x, y) => x.code.localeCompare(y.code));
}

export type { IJournalEntry };

/** Plain running counter (no month), e.g. contact codes C00001. */
export async function nextCounter(key: string, prefix: string, width = 5, session?: ClientSession): Promise<string> {
  const doc = await DocumentSequence.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { upsert: true, new: true, session });
  return `${prefix}${String(doc!.seq).padStart(width, '0')}`;
}
