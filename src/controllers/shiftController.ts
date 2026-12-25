import { Router } from 'express';
import { z } from 'zod';
import { ShiftDefinition } from '../models/ShiftDefinition';
import { ShiftSession } from '../models/ShiftSession';
import { ShiftStockCount } from '../models/ShiftStockCount';
import { asyncHandler } from '../utils/asyncHandler';
import { validateBody } from '../utils/validate';
import { requireAuth, requireActiveUser, requireRole, requireBranchScope, assertBranchAccess } from '../middleware/auth';
import { ApiError } from '../utils/ApiError';
import * as shiftService from '../services/shiftService';
import * as shiftBranchService from '../services/shiftBranchService';
import * as scheduleService from '../services/scheduleService';
import * as cashMovementService from '../services/cashMovementService';
import { getApprovedShiftReport } from '../services/reportService';
import * as stockCountService from '../services/stockCountService';
import { CASH_MOVEMENT_TYPES } from '../config/constants';
import { buildCrudRouter } from '../utils/crudFactory';
import { ShiftSchedule } from '../models/ShiftSchedule';
import { findBlockingReference } from '../services/referenceGuard';

const router = Router();
router.use(requireAuth, requireActiveUser);

// --- Shift definitions (templates, admin only) ---
const defCreateSchema = z.object({
  branchId: z.string(),
  name: z.string().min(1),
  startTime: z.string().regex(/^\d{2}:\d{2}$/),
  endTime: z.string().regex(/^\d{2}:\d{2}$/),
  active: z.boolean().optional(),
});
router.use(
  '/definitions',
  buildCrudRouter({
    model: ShiftDefinition,
    createSchema: defCreateSchema,
    updateSchema: defCreateSchema.omit({ branchId: true }).partial(),
    writeRoles: ['admin'],
    filterFields: ['branchId'],
    sort: { startTime: 1 },
    deleteGuard: (def) =>
      findBlockingReference('รูปแบบกะ', [
        [ShiftSchedule, { shiftDefinitionId: def._id }, 'ตารางกะ'],
        [ShiftSession, { shiftDefinitionId: def._id }, 'กะการขาย'],
      ]),
  }),
);

// --- Schedule (calendar) ---
const monthSchema = z.object({ year: z.coerce.number(), month: z.coerce.number().min(1).max(12) });

router.get(
  '/schedule/calendar',
  asyncHandler(async (req, res) => {
    const { branchId } = req.query as { branchId: string };
    const month = monthSchema.parse(req.query);
    const entries = await scheduleService.getCalendar(branchId, month);
    res.json({ items: entries });
  }),
);

router.get(
  '/schedule/mine',
  asyncHandler(async (req, res) => {
    const month = monthSchema.parse(req.query);
    const entries = await scheduleService.getMySchedule(req.authUser!.id, month);
    res.json({ items: entries });
  }),
);

router.get(
  '/schedule/conflicts',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const month = monthSchema.parse(req.query);
    res.json(await scheduleService.detectScheduleConflicts(month));
  }),
);

const upsertScheduleSchema = z.object({
  branchId: z.string(),
  entries: z.array(z.object({ userId: z.string(), shiftDefinitionId: z.string(), date: z.string() })).min(1),
});
router.post(
  '/schedule',
  requireRole('admin'),
  validateBody(upsertScheduleSchema),
  asyncHandler(async (req, res) => {
    const entries = await scheduleService.upsertScheduleEntries(req.body.branchId, req.body.entries);
    res.status(201).json({ items: entries });
  }),
);

router.delete(
  '/schedule/:id',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    await scheduleService.removeScheduleEntry(req.params.id);
    res.status(204).send();
  }),
);

const publishSchema = z.object({ branchId: z.string(), year: z.number(), month: z.number().min(1).max(12) });
router.post(
  '/schedule/publish',
  requireRole('admin'),
  validateBody(publishSchema),
  asyncHandler(async (req, res) => {
    const result = await scheduleService.publishSchedule(req.body.branchId, { year: req.body.year, month: req.body.month }, req.authUser!.id);
    res.json(result);
  }),
);

// --- Shift sessions (open/close/approve) ---
const openSchema = z.object({
  branchId: z.string(),
  openingFloat: z.number().min(0),
  openingFloatVarianceReason: z.string().optional(),
});
router.get(
  '/sessions/open-preview',
  requireBranchScope(),
  asyncHandler(async (req, res) => {
    const { branchId } = req.query as { branchId: string };
    res.json(await shiftService.getOpenShiftPreview(branchId));
  }),
);

router.post(
  '/sessions/open',
  requireBranchScope(),
  validateBody(openSchema),
  asyncHandler(async (req, res) => {
    const { branchId, openingFloat, openingFloatVarianceReason } = req.body;
    const session = await shiftService.openShift({ branchId, openingFloat, openingFloatVarianceReason, userId: req.authUser!.id });
    res.status(201).json({ item: session });
  }),
);

router.get(
  '/sessions/mine',
  asyncHandler(async (req, res) => {
    const session = await shiftService.getOwnOpenShift(req.authUser!.id);
    res.json({ item: session && { _id: session._id, branchId: session.branchId } });
  }),
);

router.get(
  '/sessions/current',
  asyncHandler(async (req, res) => {
    const { branchId } = req.query as { branchId?: string };
    if (!branchId) throw ApiError.badRequest('กรุณาเลือกสาขา');
    const session = await shiftService.getOpenShiftForBranch(branchId);
    res.json({ item: session });
  }),
);

// --- Opened at the wrong branch: ask to move the shift, a manager/owner approves ---
router.get(
  '/sessions/branch-changes',
  requireRole('admin', 'branch_manager'),
  asyncHandler(async (req, res) => {
    res.json({ items: await shiftBranchService.listBranchChanges(req.authUser!.role === 'admin' ? undefined : req.authUser!.branchIds) });
  }),
);

/** Polled by the POS while a request waits: where the shift is now and whether the request is still there. */
router.get(
  '/sessions/:id/branch-change',
  asyncHandler(async (req, res) => {
    await assertCanAccessShift(req, req.params.id);
    const shift = await ShiftSession.findById(req.params.id, { branchId: 1, branchChange: 1 });
    res.json({ branchId: shift!.branchId, pending: Boolean(shift!.branchChange) });
  }),
);

const branchChangeSchema = z.object({ toBranchId: z.string().regex(/^[0-9a-f]{24}$/i), reason: z.string().trim().max(300).optional() });
router.post(
  '/sessions/:id/branch-change',
  validateBody(branchChangeSchema),
  asyncHandler(async (req, res) => {
    await assertCanAccessShift(req, req.params.id);
    assertBranchAccess(req, req.body.toBranchId);
    const result = await shiftBranchService.requestBranchChange({
      shiftSessionId: req.params.id,
      ...req.body,
      userId: req.authUser!.id,
      canApprove: req.authUser!.role !== 'staff',
    });
    res.json(result);
  }),
);

router.post(
  '/sessions/:id/branch-change/approve',
  requireRole('admin', 'branch_manager'),
  asyncHandler(async (req, res) => {
    await assertCanAccessShift(req, req.params.id);
    const shift = await ShiftSession.findById(req.params.id, { branchChange: 1 });
    if (shift?.branchChange) assertBranchAccess(req, shift.branchChange.toBranchId);
    res.json({ item: await shiftBranchService.approveBranchChange(req.params.id, req.authUser!.id) });
  }),
);

router.delete(
  '/sessions/:id/branch-change',
  asyncHandler(async (req, res) => {
    await assertCanAccessShift(req, req.params.id);
    res.json({ item: await shiftBranchService.clearBranchChange(req.params.id, req.authUser!.id) });
  }),
);

router.get(
  '/sessions/:id/expected-totals',
  asyncHandler(async (req, res) => {
    await assertCanAccessShift(req, req.params.id);
    res.json(await shiftService.computeShiftExpectedTotals(req.params.id));
  }),
);

const closeSchema = z.object({
  closingCashCounted: z.number().min(0),
  closingTransferCounted: z.number().min(0),
  varianceReason: z.string().optional(),
  carryForwardFloat: z.number().min(0),
  cashHandedIn: z.number().min(0),
});
router.post(
  '/sessions/:id/close',
  validateBody(closeSchema),
  asyncHandler(async (req, res) => {
    await assertCanAccessShift(req, req.params.id);
    const session = await shiftService.closeShift({ shiftSessionId: req.params.id, userId: req.authUser!.id, ...req.body });
    res.json({ item: session });
  }),
);

router.post(
  '/sessions/:id/approve',
  requireRole('admin', 'branch_manager'),
  asyncHandler(async (req, res) => {
    await assertCanAccessShift(req, req.params.id);
    res.json({ item: await shiftService.approveShiftClose(req.params.id, req.authUser!.id) });
  }),
);

const rejectSchema = z.object({ reason: z.string().min(1) });
router.post(
  '/sessions/:id/reject',
  requireRole('admin', 'branch_manager'),
  validateBody(rejectSchema),
  asyncHandler(async (req, res) => {
    await assertCanAccessShift(req, req.params.id);
    res.json({ item: await shiftService.rejectShiftClose(req.params.id, req.authUser!.id, req.body.reason) });
  }),
);

router.post(
  '/sessions/:id/reopen',
  requireRole('admin'),
  validateBody(rejectSchema),
  asyncHandler(async (req, res) => {
    res.json({ item: await shiftService.reopenShift(req.params.id, req.authUser!.id, req.body.reason) });
  }),
);

/** Approved shifts are the owner's report: admins only. */
router.get(
  '/sessions/approved',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const { branchId, from, to } = req.query as Record<string, string>;
    const range = { from: new Date(from), to: new Date(to) };
    if (Number.isNaN(range.from.getTime()) || Number.isNaN(range.to.getTime()) || range.from > range.to) throw ApiError.badRequest('ช่วงวันที่ไม่ถูกต้อง');
    res.json(await getApprovedShiftReport({ branchId: branchId || undefined, ...range }));
  }),
);

router.get(
  '/sessions',
  asyncHandler(async (req, res) => {
    const { branchId, status } = req.query as Record<string, string>;
    const filter: Record<string, unknown> = {};
    if (branchId) filter.branchId = branchId;
    if (status) filter.status = status;
    if (req.authUser!.role !== 'admin') {
      if (status === 'approved') throw ApiError.forbidden('เฉพาะเจ้าของร้านที่ดูกะที่อนุมัติแล้วได้');
      if (!status) filter.status = { $ne: 'approved' };
    }
    const items = await ShiftSession.find(filter).sort({ createdAt: -1 }).limit(200).populate('userId branchId');
    res.json({ items });
  }),
);

const stockCountSchema = z.object({
  phase: z.enum(['open', 'close']),
  lines: z.array(z.object({ groupId: z.string(), countedQty: z.number().int().min(0) })).min(1),
  note: z.string().max(500).optional(),
});
router.post(
  '/sessions/:id/stock-count',
  validateBody(stockCountSchema),
  asyncHandler(async (req, res) => {
    await assertCanAccessShift(req, req.params.id);
    const { doc, handover } = await stockCountService.recordShiftStockCount({ shiftSessionId: req.params.id, ...req.body, userId: req.authUser!.id });
    res.status(201).json({ item: doc, handover });
  }),
);

/**
 * Groups to count, counts already saved, and the reference numbers from the previous count
 * (previous shift's "after" / this shift's "before"). Ledger quantities stay manager-only.
 */
router.get(
  '/sessions/:id/stock-count',
  asyncHandler(async (req, res) => {
    await assertCanAccessShift(req, req.params.id);
    const [allGroups, counts, handover, reference, shift] = await Promise.all([
      stockCountService.getActiveGroups(),
      ShiftStockCount.find({ shiftSessionId: req.params.id }),
      stockCountService.getHandover(req.params.id),
      stockCountService.getCountReference(req.params.id),
      // Header of the paper sheet: who, which shift, when, opening float.
      ShiftSession.findById(req.params.id, { branchId: 1, openedAt: 1, openingFloat: 1, status: 1, userId: 1, shiftDefinitionId: 1 })
        .populate('userId', 'name')
        .populate('shiftDefinitionId', 'name startTime endTime'),
    ]);
    const groups = shift ? stockCountService.groupsAtBranch(allGroups, shift.branchId) : [];
    const canSeeSystem = req.authUser!.role !== 'staff';
    const shape = (phase: 'open' | 'close') => {
      const c = counts.find((x) => x.phase === phase);
      if (!c) return null;
      return {
        countedAt: c.countedAt,
        note: c.note ?? null,
        lines: c.lines.map((l) => ({ groupId: l.groupId, countedQty: l.countedQty, systemQty: canSeeSystem ? l.systemQty : undefined })),
      };
    };
    res.json({ shift, groups: groups.map((g) => ({ _id: g._id, name: g.name, unitLabel: g.unitLabel })), open: shape('open'), close: shape('close'), handover, reference: groups.length > 0 ? reference : null });
  }),
);

router.get(
  '/sessions/:id/summary',
  asyncHandler(async (req, res) => {
    await assertCanAccessShift(req, req.params.id, { staffUntilApproved: true });
    res.json(await stockCountService.getShiftSummary(req.params.id));
  }),
);

router.get(
  '/sessions/:id/sold-items',
  asyncHandler(async (req, res) => {
    await assertCanAccessShift(req, req.params.id, { staffUntilApproved: true });
    res.json(await shiftService.getShiftSoldItems(req.params.id));
  }),
);

/** `staffUntilApproved`: staff lose sight of the figures once the shift is approved. */
async function assertCanAccessShift(req: import('express').Request, shiftSessionId: string, opts: { staffUntilApproved?: boolean } = {}) {
  const shift = await ShiftSession.findById(shiftSessionId, { branchId: 1, status: 1 });
  if (!shift) throw ApiError.notFound('ไม่พบกะ');
  if (req.authUser!.role !== 'admin' && !req.authUser!.branchIds.includes(shift.branchId.toString())) {
    throw ApiError.forbidden('คุณไม่มีสิทธิ์เข้าถึงสาขานี้');
  }
  if (opts.staffUntilApproved && req.authUser!.role === 'staff' && shift.status === 'approved') {
    throw ApiError.forbidden('กะนี้อนุมัติแล้ว เฉพาะเจ้าของร้านที่ดูรายงานได้');
  }
}

// --- Cash movements ---
const cashMovementSchema = z.object({
  shiftSessionId: z.string(),
  type: z.enum(CASH_MOVEMENT_TYPES),
  amount: z.number().positive(),
  reason: z.string().min(1),
  receiptImage: z.string().optional(),
  createExpenseCategory: z.string().optional(),
});
router.post(
  '/cash-movements',
  validateBody(cashMovementSchema),
  asyncHandler(async (req, res) => {
    await assertCanAccessShift(req, req.body.shiftSessionId);
    const movement = await cashMovementService.createCashMovement({ ...req.body, performedBy: req.authUser!.id });
    res.status(201).json({ item: movement });
  }),
);

const reverseSchema = z.object({ reason: z.string().min(1) });
router.post(
  '/cash-movements/:id/reverse',
  requireRole('admin', 'branch_manager'),
  validateBody(reverseSchema),
  asyncHandler(async (req, res) => {
    const movement = await cashMovementService.reverseCashMovement(req.params.id, req.authUser!.id, req.body.reason);
    res.status(201).json({ item: movement });
  }),
);

export default router;
