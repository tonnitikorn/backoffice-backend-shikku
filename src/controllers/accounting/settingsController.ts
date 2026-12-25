import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/asyncHandler';
import { validateBody } from '../../utils/validate';
import { ApiError } from '../../utils/ApiError';
import { SETTING_KEYS } from '../../models/Setting';
import { Branch } from '../../models/Branch';
import { getSetting, setSetting } from '../../services/settingsService';
import { JournalEntry } from '../../models/JournalEntry';
import { zDateKey } from './helpers';

const router = Router();

const companySchema = z.object({
  name: z.string().min(1).max(300),
  nameEn: z.string().max(300).optional(),
  taxId: z.string().regex(/^\d{13}$/),
  address: z.string().min(1).max(500),
  phone: z.string().max(100).optional(),
  email: z.string().max(200).optional(),
  ssoEmployerNo: z.string().max(20).optional(),
  ssoBranchNo: z.string().max(10).optional(),
});

const sat = z.number().int().min(0);
const taxRulesSchema = z.object({
  vatRate: z.number().min(0).max(100),
  sso: z.object({ rate: z.number().min(0).max(100), minWage: sat, maxWage: sat }),
  pit: z.object({
    expenseRate: z.number().min(0).max(100),
    expenseCap: sat,
    personalAllowance: sat,
    brackets: z.array(z.tuple([sat.nullable(), z.number().min(0).max(100)])).min(1),
  }),
  otMultiplier: z.number().min(1).max(5),
  lateGraceMinutes: z.number().int().min(0).max(120),
});

router.get(
  '/settings',
  asyncHandler(async (_req, res) => {
    const [company, branchCodes, taxRules, lockDate, branches] = await Promise.all([
      getSetting(SETTING_KEYS.accountingCompany),
      getSetting<Record<string, string>>(SETTING_KEYS.accountingBranchCodes),
      getSetting(SETTING_KEYS.accountingTaxRules),
      getSetting<string>(SETTING_KEYS.accountingLockDate),
      Branch.find({}, { code: 1, name: 1, address: 1, active: 1 }).sort({ code: 1 }).lean(),
    ]);
    res.json({ company, branchCodes, taxRules, lockDate, branches });
  }),
);

router.put(
  '/settings/company',
  validateBody(companySchema),
  asyncHandler(async (req, res) => {
    await setSetting(SETTING_KEYS.accountingCompany, req.body, req.authUser!.id);
    res.json({ company: req.body });
  }),
);

router.put(
  '/settings/branch-codes',
  validateBody(z.object({ codes: z.record(z.string(), z.string().regex(/^\d{5}$/, 'รหัสสาขา 5 หลัก')) })),
  asyncHandler(async (req, res) => {
    const codes = req.body.codes as Record<string, string>;
    if ((await Branch.countDocuments({ _id: { $in: Object.keys(codes) } })) !== Object.keys(codes).length) throw ApiError.badRequest('ไม่พบสาขา');
    const values = Object.values(codes);
    if (new Set(values).size !== values.length) throw ApiError.badRequest('รหัสสาขาซ้ำกัน');
    await setSetting(SETTING_KEYS.accountingBranchCodes, codes, req.authUser!.id);
    res.json({ branchCodes: codes });
  }),
);

router.put(
  '/settings/tax-rules',
  validateBody(taxRulesSchema),
  asyncHandler(async (req, res) => {
    const brackets = req.body.pit.brackets as [number | null, number][];
    if (brackets[brackets.length - 1][0] !== null) throw ApiError.badRequest('ขั้นภาษีขั้นสุดท้ายต้องไม่มีเพดาน');
    for (let i = 1; i < brackets.length - 1; i += 1) {
      if ((brackets[i][0] ?? 0) <= (brackets[i - 1][0] ?? 0)) throw ApiError.badRequest('ขั้นภาษีต้องเรียงจากน้อยไปมาก');
    }
    await setSetting(SETTING_KEYS.accountingTaxRules, req.body, req.authUser!.id);
    res.json({ taxRules: req.body });
  }),
);

/** Close the books up to a day. Re-opening (moving the date back) is admin-only. */
router.put(
  '/settings/lock-date',
  validateBody(z.object({ lockDate: zDateKey.or(z.literal('')) })),
  asyncHandler(async (req, res) => {
    const current = (await getSetting<string>(SETTING_KEYS.accountingLockDate)) || '';
    const next = req.body.lockDate as string;
    if ((next === '' || next < current) && req.authUser!.role !== 'admin') throw ApiError.forbidden('เปิดงวดที่ปิดแล้วได้เฉพาะผู้ดูแลระบบ');
    await setSetting(SETTING_KEYS.accountingLockDate, next, req.authUser!.id);
    res.json({ lockDate: next, entriesInClosedPeriod: next ? await JournalEntry.countDocuments({ dateKey: { $lte: next } }) : 0 });
  }),
);

export default router;
