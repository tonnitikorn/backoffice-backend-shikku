import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/asyncHandler';
import { validateBody } from '../../utils/validate';
import { ApiError } from '../../utils/ApiError';
import { recordAudit } from '../../services/auditService';
import { Employee, PAY_TYPES } from '../../models/Employee';
import { Payslip, PayrollRun } from '../../models/Payroll';
import { User } from '../../models/User';
import { nextCounter } from '../../services/ledgerService';
import * as payroll from '../../services/payrollService';
import { objectId, queryString, zDateKey, zObjectId, zSatang } from './helpers';

const router = Router();

// --- Employees ---

const employeeSchema = z.object({
  title: z.string().max(30).optional(),
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  nickname: z.string().max(50).optional(),
  nationalId: z.string().regex(/^\d{13}$/, 'เลขบัตรประชาชน 13 หลัก').optional().or(z.literal('')),
  birthDateKey: zDateKey.optional().or(z.literal('')),
  address: z.string().max(500).optional(),
  phone: z.string().max(50).optional(),
  email: z.string().max(200).optional(),
  branchId: zObjectId.optional().or(z.literal('')),
  position: z.string().max(100).optional(),
  startDateKey: zDateKey,
  endDateKey: zDateKey.optional().or(z.literal('')),
  payType: z.enum(PAY_TYPES),
  rate: zSatang,
  hoursPerDay: z.number().min(1).max(24).optional(),
  bank: z.object({ bankName: z.string().max(100).optional(), accountNo: z.string().max(30).optional(), accountName: z.string().max(200).optional() }).optional(),
  sso: z.object({ enrolled: z.boolean(), hospital: z.string().max(200).optional() }).optional(),
  taxDeductions: zSatang.optional(),
  commission: z.object({ type: z.enum(['none', 'percent']), rate: z.number().min(0).max(100) }).optional(),
  fixedAllowances: z.array(z.object({ label: z.string().min(1).max(100), amount: zSatang })).max(20).optional(),
  userId: zObjectId.optional().or(z.literal('')),
  active: z.boolean().optional(),
  notes: z.string().max(2000).optional(),
});

function clean(body: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  const unset: Record<string, 1> = {};
  for (const [k, v] of Object.entries(body)) {
    if (v === '') unset[k] = 1;
    else out[k] = v;
  }
  return { out, unset };
}

router.get(
  '/employees',
  asyncHandler(async (req, res) => {
    const filter: Record<string, unknown> = {};
    const active = queryString(req.query.active, 'active', false);
    if (active !== undefined) filter.active = active === 'true';
    res.json({ items: await Employee.find(filter).sort({ code: 1 }).populate('branchId', 'name').populate('userId', 'name email').lean() });
  }),
);

/** Shop logins that can be linked to an employee (names only). */
router.get(
  '/employees/linkable-users',
  asyncHandler(async (_req, res) => {
    const linked = new Set((await Employee.find({ userId: { $exists: true } }, { userId: 1 }).lean()).map((e) => e.userId!.toString()));
    const users = await User.find({ role: { $in: ['staff', 'branch_manager', 'admin'] } }, { name: 1, role: 1, active: 1 }).sort({ name: 1 }).lean();
    res.json({ items: users.map((u) => ({ ...u, linked: linked.has(u._id.toString()) })) });
  }),
);

router.get(
  '/employees/:id',
  asyncHandler(async (req, res) => {
    const item = await Employee.findById(objectId(req.params.id, 'id')).populate('branchId', 'name').populate('userId', 'name').lean();
    if (!item) throw ApiError.notFound();
    res.json({ item });
  }),
);

router.post(
  '/employees',
  validateBody(employeeSchema),
  asyncHandler(async (req, res) => {
    const { out } = clean(req.body);
    if (out.userId && (await Employee.exists({ userId: out.userId }))) throw ApiError.conflict('บัญชีผู้ใช้นี้ผูกกับพนักงานคนอื่นแล้ว');
    const item = await Employee.create({ ...out, code: await nextCounter('EMPLOYEE', 'E', 4) });
    await recordAudit({ userId: req.authUser!.id, action: 'employee.create', entityType: 'Employee', entityId: item._id.toString(), after: { code: item.code, name: `${item.firstName} ${item.lastName}` } });
    res.status(201).json({ item });
  }),
);

router.put(
  '/employees/:id',
  validateBody(employeeSchema.partial()),
  asyncHandler(async (req, res) => {
    const id = objectId(req.params.id, 'id');
    const before = await Employee.findById(id).lean();
    if (!before) throw ApiError.notFound();
    const { out, unset } = clean(req.body);
    if (out.userId && (await Employee.exists({ userId: out.userId, _id: { $ne: id } }))) throw ApiError.conflict('บัญชีผู้ใช้นี้ผูกกับพนักงานคนอื่นแล้ว');
    const after = await Employee.findByIdAndUpdate(id, { $set: out, ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { new: true, runValidators: true });
    // Personal data is not copied into the audit log; only which fields changed.
    await recordAudit({ userId: req.authUser!.id, action: 'employee.update', entityType: 'Employee', entityId: id, after: { fields: Object.keys(req.body) } });
    res.json({ item: after });
  }),
);

// --- Payroll runs ---

router.get(
  '/payroll',
  asyncHandler(async (_req, res) => {
    res.json({ items: await PayrollRun.find().sort({ period: -1, createdAt: -1 }).limit(120).lean() });
  }),
);

router.post(
  '/payroll',
  validateBody(z.object({ period: z.string().regex(/^\d{4}-\d{2}$/), payDateKey: zDateKey })),
  asyncHandler(async (req, res) => {
    res.status(201).json({ item: await payroll.createRun(req.body.period, req.body.payDateKey, req.authUser!.id) });
  }),
);

router.get(
  '/payroll/:id',
  asyncHandler(async (req, res) => {
    const id = objectId(req.params.id, 'id');
    const item = await PayrollRun.findById(id).populate('createdBy approvedBy', 'name').populate('payAccountId', 'code name').lean();
    if (!item) throw ApiError.notFound();
    res.json({ item, slips: await Payslip.find({ runId: id }).sort({ 'employee.code': 1 }).lean() });
  }),
);

router.post(
  '/payroll/:id/recalculate',
  asyncHandler(async (req, res) => {
    await payroll.recalculate(objectId(req.params.id, 'id'), req.authUser!.id);
    res.json({ ok: true });
  }),
);

const itemSchema = z.object({ key: z.string().min(1).max(40), label: z.string().min(1).max(200), amount: zSatang, system: z.boolean(), note: z.string().max(300).optional() });

router.put(
  '/payslips/:id',
  validateBody(
    z.object({
      earnings: z.array(itemSchema).max(50),
      deductions: z.array(itemSchema).max(50),
      cashShortageInclude: z.record(z.string(), z.boolean()).optional(),
      whtOverride: z.object({ amount: zSatang, note: z.string().max(300) }).nullable().optional(),
    }),
  ),
  asyncHandler(async (req, res) => {
    res.json({ item: await payroll.editPayslip(objectId(req.params.id, 'id'), req.body, req.authUser!.id) });
  }),
);

router.get(
  '/payslips/:id',
  asyncHandler(async (req, res) => {
    const item = await Payslip.findById(objectId(req.params.id, 'id')).lean();
    if (!item) throw ApiError.notFound();
    res.json({ item, run: await PayrollRun.findById(item.runId).lean() });
  }),
);

router.post(
  '/payroll/:id/approve',
  asyncHandler(async (req, res) => {
    res.json({ item: await payroll.approveRun(objectId(req.params.id, 'id'), req.authUser!.id) });
  }),
);

router.post(
  '/payroll/:id/pay',
  validateBody(z.object({ accountId: zObjectId, dateKey: zDateKey.optional() })),
  asyncHandler(async (req, res) => {
    res.json({ item: await payroll.payRun(objectId(req.params.id, 'id'), req.body, req.authUser!.id) });
  }),
);

router.post(
  '/payroll/:id/void',
  validateBody(z.object({ reason: z.string().min(1).max(500) })),
  asyncHandler(async (req, res) => {
    res.json({ item: await payroll.voidRun(objectId(req.params.id, 'id'), req.body.reason, req.authUser!.id) });
  }),
);

router.get(
  '/payroll/:id/transfer-list',
  asyncHandler(async (req, res) => {
    res.json({ items: await payroll.transferList(objectId(req.params.id, 'id')) });
  }),
);

// --- Filing ---

router.get(
  '/reports/pnd1',
  asyncHandler(async (req, res) => {
    res.json(await payroll.pnd1(queryString(req.query.period, 'period')!));
  }),
);

router.get(
  '/reports/sso',
  asyncHandler(async (req, res) => {
    res.json(await payroll.sso110(queryString(req.query.period, 'period')!));
  }),
);

router.post(
  '/payroll/annual-certificates',
  validateBody(z.object({ year: z.string().regex(/^\d{4}$/) })),
  asyncHandler(async (req, res) => {
    res.json({ items: await payroll.issueAnnualCertificates(req.body.year, req.authUser!.id) });
  }),
);

export default router;
