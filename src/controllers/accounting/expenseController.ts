import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/asyncHandler';
import { validateBody } from '../../utils/validate';
import { ApiError } from '../../utils/ApiError';
import { ExpenseDoc, PAY_METHODS, PRICE_TYPES } from '../../models/ExpenseDoc';
import { WhtCertificate, WHT_TYPES } from '../../models/WhtCertificate';
import * as expenses from '../../services/expenseDocService';
import { objectId, queryString, zDateKey, zObjectId, zSatang } from './helpers';

const router = Router();

const lineSchema = z.object({
  accountId: zObjectId,
  description: z.string().min(1).max(300),
  qty: z.number().positive().max(1e6),
  unitPrice: zSatang,
  vatRate: z.union([z.literal(0), z.literal(7)]),
  whtType: z.string().optional(),
  whtRate: z.number().min(0).max(15).optional(),
});

const expenseSchema = z.object({
  dateKey: zDateKey,
  branchId: zObjectId,
  contactId: zObjectId.optional().or(z.literal('')),
  vendorName: z.string().max(300).optional(),
  taxInvoiceNo: z.string().max(100).optional(),
  taxInvoiceDateKey: zDateKey.optional().or(z.literal('')),
  priceType: z.enum(PRICE_TYPES),
  lines: z.array(lineSchema).min(1).max(100),
  notes: z.string().max(2000).optional(),
  attachments: z.array(z.string().max(1000)).max(20).optional(),
  payment: z.object({ method: z.enum(PAY_METHODS), accountId: zObjectId.optional().or(z.literal('')), dateKey: zDateKey.optional().or(z.literal('')) }),
});

router.get('/wht-types', (_req, res) => {
  res.json({ items: Object.entries(WHT_TYPES).map(([key, v]) => ({ key, ...v })) });
});

router.get(
  '/expenses',
  asyncHandler(async (req, res) => {
    const filter: Record<string, unknown> = {};
    const from = queryString(req.query.from, 'from', false);
    const to = queryString(req.query.to, 'to', false);
    if (from || to) filter.dateKey = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
    const status = queryString(req.query.status, 'status', false);
    if (status) filter.status = status;
    const branchId = queryString(req.query.branchId, 'branchId', false);
    if (branchId) filter.branchId = objectId(branchId, 'branchId');
    const paid = queryString(req.query.paid, 'paid', false);
    if (paid !== undefined) filter.paid = paid === 'true';
    const q = queryString(req.query.q, 'q', false);
    if (q) {
      const rx = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
      filter.$or = [{ docNo: rx }, { 'vendor.name': rx }, { taxInvoiceNo: rx }, { 'lines.description': rx }];
    }
    const items = await ExpenseDoc.find(filter, { lines: 0 }).sort({ dateKey: -1, createdAt: -1 }).limit(500).populate('branchId', 'name').lean();
    res.json({ items });
  }),
);

router.get(
  '/expenses/inbox',
  asyncHandler(async (_req, res) => {
    res.json(await expenses.getInbox());
  }),
);

router.post(
  '/expenses/from-source',
  validateBody(z.object({ type: z.enum(['shop_expense', 'purchase']), id: zObjectId })),
  asyncHandler(async (req, res) => {
    const item = await expenses.draftFromSource(req.body.type, req.body.id, req.authUser!.id);
    res.status(201).json({ item });
  }),
);

router.get(
  '/expenses/:id',
  asyncHandler(async (req, res) => {
    const item = await ExpenseDoc.findById(objectId(req.params.id, 'id'))
      .populate('branchId', 'name code')
      .populate('lines.accountId', 'code name')
      .populate('payment.accountId', 'code name bank')
      .populate('createdBy approvedBy voidedBy', 'name')
      .lean();
    if (!item) throw ApiError.notFound();
    const wht = item.whtCertificateId ? await WhtCertificate.findById(item.whtCertificateId).lean() : null;
    res.json({ item, wht });
  }),
);

router.post(
  '/expenses',
  validateBody(expenseSchema),
  asyncHandler(async (req, res) => {
    res.status(201).json({ item: await expenses.createDraft(req.body, req.authUser!.id) });
  }),
);

router.put(
  '/expenses/:id',
  validateBody(expenseSchema),
  asyncHandler(async (req, res) => {
    res.json({ item: await expenses.updateDraft(objectId(req.params.id, 'id'), req.body, req.authUser!.id) });
  }),
);

router.post(
  '/expenses/:id/approve',
  asyncHandler(async (req, res) => {
    res.json({ item: await expenses.approve(objectId(req.params.id, 'id'), req.authUser!.id) });
  }),
);

router.post(
  '/expenses/:id/pay',
  validateBody(z.object({ dateKey: zDateKey, accountId: zObjectId })),
  asyncHandler(async (req, res) => {
    res.json({ item: await expenses.pay(objectId(req.params.id, 'id'), req.body, req.authUser!.id) });
  }),
);

router.post(
  '/expenses/:id/void',
  validateBody(z.object({ reason: z.string().min(1).max(500) })),
  asyncHandler(async (req, res) => {
    res.json({ item: await expenses.voidDoc(objectId(req.params.id, 'id'), req.body.reason, req.authUser!.id) });
  }),
);

// --- 50 ทวิ ---

router.get(
  '/wht-certificates',
  asyncHandler(async (req, res) => {
    const filter: Record<string, unknown> = {};
    const from = queryString(req.query.from, 'from', false);
    const to = queryString(req.query.to, 'to', false);
    if (from || to) filter.dateKey = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
    const form = queryString(req.query.form, 'form', false);
    if (form) filter.form = form;
    res.json({ items: await WhtCertificate.find(filter).sort({ dateKey: -1, docNo: -1 }).limit(1000).lean() });
  }),
);

router.get(
  '/wht-certificates/:id',
  asyncHandler(async (req, res) => {
    const item = await WhtCertificate.findById(objectId(req.params.id, 'id')).lean();
    if (!item) throw ApiError.notFound();
    res.json({ item });
  }),
);

export default router;
