import { Request, Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../utils/asyncHandler';
import { validateBody } from '../utils/validate';
import { requireAuth, requireActiveUser, requireRole, assertBranchAccess, visibleBranches } from '../middleware/auth';
import { ApiError } from '../utils/ApiError';
import { Refund } from '../models/Refund';
import { Sale } from '../models/Sale';
import { Order } from '../models/Order';
import * as refundService from '../services/refundService';
import { REFUND_TYPES, ITEM_CONDITIONS, STOCK_DESTINATIONS, PAYMENT_METHODS } from '../config/constants';

const router = Router();
router.use(requireAuth, requireActiveUser);

async function assertRefundScope(req: Request) {
  const refund = await Refund.findById(req.params.id, { branchId: 1 });
  if (!refund) throw ApiError.notFound('ไม่พบรายการคืนสินค้า');
  assertBranchAccess(req, refund.branchId);
}

const createSchema = z.object({
  originalType: z.enum(['Sale', 'Order']),
  originalId: z.string(),
  type: z.enum(REFUND_TYPES),
  items: z.array(
    z.object({
      originalItemId: z.string(),
      qty: z.number().positive(),
      condition: z.enum(ITEM_CONDITIONS),
      stockDestinationOverride: z.enum(STOCK_DESTINATIONS).optional(),
    }),
  ).min(1),
  reason: z.string().min(1),
});

router.post(
  '/',
  validateBody(createSchema),
  asyncHandler(async (req, res) => {
    const { originalType, originalId } = req.body;
    const original = originalType === 'Sale' ? await Sale.findById(originalId, { branchId: 1 }) : await Order.findById(originalId, { branchId: 1 });
    if (!original) throw ApiError.notFound(`ไม่พบ${originalType === 'Sale' ? 'บิล' : 'ออเดอร์'}เดิม`);
    assertBranchAccess(req, original.branchId);
    const refund = await refundService.createRefundRequest({ ...req.body, requestedBy: req.authUser!.id });
    res.status(201).json({ item: refund });
  }),
);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { status } = req.query as Record<string, string>;
    res.json({ items: await refundService.listRefunds({ branchId: visibleBranches(req), status }) });
  }),
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    await assertRefundScope(req);
    res.json(await refundService.getRefund(req.params.id));
  }),
);

const approveSchema = z.object({
  refundChannelLines: z.array(z.object({ method: z.enum(PAYMENT_METHODS), amount: z.number().int().positive() })).min(1),
});
router.post(
  '/:id/approve',
  requireRole('admin', 'branch_manager'),
  validateBody(approveSchema),
  asyncHandler(async (req, res) => {
    await assertRefundScope(req);
    const refund = await refundService.approveRefund(req.params.id, req.authUser!.id, req.body.refundChannelLines);
    res.json({ item: refund });
  }),
);

const rejectSchema = z.object({ reason: z.string().min(1) });
router.post(
  '/:id/reject',
  requireRole('admin', 'branch_manager'),
  validateBody(rejectSchema),
  asyncHandler(async (req, res) => {
    await assertRefundScope(req);
    res.json({ item: await refundService.rejectRefund(req.params.id, req.authUser!.id, req.body.reason) });
  }),
);

export default router;
