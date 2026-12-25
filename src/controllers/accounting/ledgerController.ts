import { Router } from 'express';
import { z } from 'zod';
import { Types } from 'mongoose';
import { asyncHandler } from '../../utils/asyncHandler';
import { validateBody } from '../../utils/validate';
import { ApiError } from '../../utils/ApiError';
import { recordAudit } from '../../services/auditService';
import { withTransaction } from '../../config/db';
import { Account, ACCOUNT_TYPES, isDebitNormal } from '../../models/Account';
import { JournalEntry, JOURNAL_SOURCES } from '../../models/JournalEntry';
import * as ledger from '../../services/ledgerService';
import { objectId, queryString, zDateKey, zObjectId, zSatang } from './helpers';

const router = Router();

// --- Chart of accounts ---

router.get(
  '/accounts',
  asyncHandler(async (_req, res) => {
    if ((await Account.estimatedDocumentCount()) === 0) await ledger.ensureChartOfAccounts();
    res.json({ items: await Account.find().sort({ code: 1 }).lean() });
  }),
);

router.post(
  '/accounts/seed-defaults',
  asyncHandler(async (req, res) => {
    const added = await ledger.ensureChartOfAccounts();
    await recordAudit({ userId: req.authUser!.id, action: 'account.seedDefaults', entityType: 'Account', after: { added } });
    res.json({ added, items: await Account.find().sort({ code: 1 }).lean() });
  }),
);

const bankSchema = z.object({ bankName: z.string().max(100).optional(), accountNo: z.string().max(50).optional(), accountName: z.string().max(200).optional() });
const accountSchema = z.object({
  code: z.string().regex(/^\d{4,8}$/, 'รหัสบัญชีเป็นตัวเลข 4–8 หลัก'),
  name: z.string().min(1).max(200),
  type: z.enum(ACCOUNT_TYPES),
  isHeader: z.boolean().optional(),
  bank: bankSchema.optional(),
  active: z.boolean().optional(),
});

router.post(
  '/accounts',
  validateBody(accountSchema),
  asyncHandler(async (req, res) => {
    if (await Account.exists({ code: req.body.code })) throw ApiError.conflict('มีรหัสบัญชีนี้แล้ว');
    const item = await Account.create(req.body);
    await recordAudit({ userId: req.authUser!.id, action: 'account.create', entityType: 'Account', entityId: item._id.toString(), after: item.toObject() });
    res.status(201).json({ item });
  }),
);

router.put(
  '/accounts/:id',
  validateBody(accountSchema.partial()),
  asyncHandler(async (req, res) => {
    const id = objectId(req.params.id, 'id');
    const before = await Account.findById(id);
    if (!before) throw ApiError.notFound();
    const body = req.body as Partial<z.infer<typeof accountSchema>>;
    const used = await JournalEntry.exists({ 'lines.accountId': before._id });
    if (before.systemKey && (body.type && body.type !== before.type || body.active === false || body.isHeader)) {
      throw ApiError.badRequest('บัญชีระบบ เปลี่ยนประเภทหรือปิดใช้งานไม่ได้');
    }
    if (used && body.type && body.type !== before.type) throw ApiError.badRequest('บัญชีที่มีรายการแล้ว เปลี่ยนประเภทไม่ได้');
    if (used && body.isHeader) throw ApiError.badRequest('บัญชีที่มีรายการแล้ว เปลี่ยนเป็นบัญชีคุมไม่ได้');
    if (body.code && body.code !== before.code && (await Account.exists({ code: body.code }))) throw ApiError.conflict('มีรหัสบัญชีนี้แล้ว');
    const after = await Account.findByIdAndUpdate(id, { $set: body }, { new: true, runValidators: true });
    await recordAudit({ userId: req.authUser!.id, action: 'account.update', entityType: 'Account', entityId: id, before: before.toObject(), after: after?.toObject() });
    res.json({ item: after });
  }),
);

router.delete(
  '/accounts/:id',
  asyncHandler(async (req, res) => {
    const id = objectId(req.params.id, 'id');
    const acc = await Account.findById(id);
    if (!acc) throw ApiError.notFound();
    if (acc.systemKey) throw ApiError.badRequest('บัญชีระบบ ลบไม่ได้');
    if (await JournalEntry.exists({ 'lines.accountId': acc._id })) throw ApiError.badRequest('บัญชีนี้มีรายการแล้ว ลบไม่ได้ — ปิดใช้งานแทน');
    await acc.deleteOne();
    await recordAudit({ userId: req.authUser!.id, action: 'account.delete', entityType: 'Account', entityId: id, before: acc.toObject() });
    res.json({ ok: true });
  }),
);

// --- Journal ---

router.get(
  '/journal',
  asyncHandler(async (req, res) => {
    const filter: Record<string, unknown> = {};
    const from = queryString(req.query.from, 'from', false);
    const to = queryString(req.query.to, 'to', false);
    if (from || to) filter.dateKey = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
    const sourceType = queryString(req.query.sourceType, 'sourceType', false);
    if (sourceType) filter.sourceType = sourceType;
    const accountId = queryString(req.query.accountId, 'accountId', false);
    if (accountId) filter['lines.accountId'] = new Types.ObjectId(objectId(accountId, 'accountId'));
    const q = queryString(req.query.q, 'q', false);
    if (q) {
      const rx = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
      filter.$or = [{ docNo: rx }, { memo: rx }, { sourceDocNo: rx }];
    }
    const items = await JournalEntry.find(filter).sort({ dateKey: -1, createdAt: -1 }).limit(500).lean();
    res.json({ items });
  }),
);

router.get(
  '/journal/:id',
  asyncHandler(async (req, res) => {
    const item = await JournalEntry.findById(objectId(req.params.id, 'id')).populate('lines.accountId', 'code name type').populate('createdBy', 'name').lean();
    if (!item) throw ApiError.notFound();
    res.json({ item });
  }),
);

const manualSchema = z.object({
  date: zDateKey,
  memo: z.string().max(500).optional(),
  opening: z.boolean().optional(),
  lines: z
    .array(
      z.object({
        accountId: zObjectId,
        branchId: zObjectId.optional(),
        contactId: zObjectId.optional(),
        description: z.string().max(300).optional(),
        debit: zSatang.optional(),
        credit: zSatang.optional(),
      }),
    )
    .min(2)
    .max(200),
});

router.post(
  '/journal',
  validateBody(manualSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof manualSchema>;
    const item = await withTransaction((session) =>
      ledger.postJournal({ dateKey: body.date, memo: body.memo, sourceType: body.opening ? 'opening' : 'manual', lines: body.lines, createdBy: req.authUser!.id }, session),
    );
    await recordAudit({ userId: req.authUser!.id, action: 'journal.create', entityType: 'JournalEntry', entityId: item._id.toString(), after: item.toObject() });
    res.status(201).json({ item });
  }),
);

const reverseSchema = z.object({ date: zDateKey.optional(), memo: z.string().max(500).optional() });

router.post(
  '/journal/:id/reverse',
  validateBody(reverseSchema),
  asyncHandler(async (req, res) => {
    const id = objectId(req.params.id, 'id');
    const original = await JournalEntry.findById(id);
    if (!original) throw ApiError.notFound();
    if (!['manual', 'opening'].includes(original.sourceType)) {
      throw ApiError.badRequest('รายการนี้มาจากเอกสาร ให้ยกเลิกที่เอกสารต้นทางแทน');
    }
    const body = req.body as z.infer<typeof reverseSchema>;
    const item = await withTransaction((session) => ledger.reverseJournal(id, { dateKey: body.date, memo: body.memo, createdBy: req.authUser!.id }, session));
    await recordAudit({ userId: req.authUser!.id, action: 'journal.reverse', entityType: 'JournalEntry', entityId: id, after: { reversalId: item._id.toString() } });
    res.json({ item });
  }),
);

// --- Ledger reports ---

router.get(
  '/reports/trial-balance',
  asyncHandler(async (req, res) => {
    const from = queryString(req.query.from, 'from', false);
    const to = queryString(req.query.to, 'to', false);
    const branchId = queryString(req.query.branchId, 'branchId', false);
    const rows = await ledger.accountTotals({ fromKey: from, toKey: to, branchId: branchId ? objectId(branchId, 'branchId') : undefined });
    const totals = rows.reduce((t, r) => ({ debit: t.debit + r.debit, credit: t.credit + r.credit }), { debit: 0, credit: 0 });
    res.json({ items: rows, totals });
  }),
);

/** General ledger for one account: opening balance before `from`, then every line with a running balance. */
router.get(
  '/reports/general-ledger',
  asyncHandler(async (req, res) => {
    const accountId = objectId(queryString(req.query.accountId, 'accountId'), 'accountId');
    const from = ledger.assertDateKey(queryString(req.query.from, 'from')!, 'from');
    const to = ledger.assertDateKey(queryString(req.query.to, 'to')!, 'to');
    const account = await Account.findById(accountId).lean();
    if (!account) throw ApiError.notFound();
    const sign = isDebitNormal(account.type) ? 1 : -1;
    const prior = await ledger.accountTotals({ toKey: prevDay(from) });
    const openingRow = prior.find((r) => r.accountId === accountId);
    let balance = openingRow?.balance ?? 0;
    const opening = balance;
    const entries = await JournalEntry.find({ dateKey: { $gte: from, $lte: to }, 'lines.accountId': account._id }).sort({ dateKey: 1, createdAt: 1 }).lean();
    const lines = entries.flatMap((e) =>
      e.lines
        .filter((l) => l.accountId.toString() === accountId)
        .map((l) => {
          balance += sign * (l.debit - l.credit);
          return { entryId: e._id, docNo: e.docNo, dateKey: e.dateKey, memo: l.description || e.memo, sourceType: e.sourceType, sourceDocNo: e.sourceDocNo, debit: l.debit, credit: l.credit, balance };
        }),
    );
    res.json({ account, opening, closing: balance, lines });
  }),
);

function prevDay(dateKey: string) {
  const d = new Date(`${dateKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export { JOURNAL_SOURCES };
export default router;
