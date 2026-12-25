import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/asyncHandler';
import { validateBody } from '../../utils/validate';
import { ApiError } from '../../utils/ApiError';
import { SalesDoc, SALES_DOC_TYPES } from '../../models/SalesDoc';
import * as sales from '../../services/salesDocService';
import { objectId, queryString, zDateKey, zObjectId, zSatang } from './helpers';

const router = Router();

const lineSchema = z.object({
  description: z.string().min(1).max(500),
  code: z.string().max(50).optional(),
  qty: z.number().positive().max(1e6),
  unit: z.string().max(30).optional(),
  unitPrice: zSatang,
  discount: zSatang.optional(),
  vatRate: z.union([z.literal(0), z.literal(7)]),
});

const docSchema = z.object({
  docType: z.enum(SALES_DOC_TYPES),
  dateKey: zDateKey,
  dueDateKey: zDateKey.optional().or(z.literal('')),
  branchId: zObjectId,
  contactId: zObjectId.optional().or(z.literal('')),
  customerName: z.string().max(300).optional(),
  priceType: z.enum(['include', 'exclude', 'none']),
  lines: z.array(lineSchema).min(1).max(200),
  notes: z.string().max(2000).optional(),
  refDocId: zObjectId.optional().or(z.literal('')),
  reason: z.string().max(500).optional(),
  paymentAccountId: zObjectId.optional().or(z.literal('')),
});

router.get(
  '/sales-docs',
  asyncHandler(async (req, res) => {
    const filter: Record<string, unknown> = {};
    const docType = queryString(req.query.docType, 'docType', false);
    if (docType) filter.docType = docType;
    const status = queryString(req.query.status, 'status', false);
    if (status) filter.status = status;
    const from = queryString(req.query.from, 'from', false);
    const to = queryString(req.query.to, 'to', false);
    if (from || to) filter.dateKey = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
    const branchId = queryString(req.query.branchId, 'branchId', false);
    if (branchId) filter.branchId = objectId(branchId, 'branchId');
    if (req.query.daily === 'false') filter['source.type'] = { $exists: false };
    const q = queryString(req.query.q, 'q', false);
    if (q) {
      const rx = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
      filter.$or = [{ docNo: rx }, { 'customer.name': rx }];
    }
    res.json({ items: await SalesDoc.find(filter, { lines: 0 }).sort({ dateKey: -1, createdAt: -1 }).limit(1000).populate('branchId', 'name').lean() });
  }),
);

router.get(
  '/sales-docs/:id',
  asyncHandler(async (req, res) => {
    const item = await SalesDoc.findById(objectId(req.params.id, 'id'))
      .populate('branchId', 'name code')
      .populate('paymentAccountId paymentSplit.accountId payments.accountId', 'code name bank')
      .populate('refDocId', 'docNo docType dateKey total')
      .populate('createdBy issuedBy voidedBy', 'name')
      .lean();
    if (!item) throw ApiError.notFound();
    const credits = await SalesDoc.find({ docType: 'credit_note', refDocId: item._id }, { docNo: 1, status: 1, total: 1, dateKey: 1 }).lean();
    res.json({ item, credits });
  }),
);

router.post(
  '/sales-docs',
  validateBody(docSchema),
  asyncHandler(async (req, res) => {
    res.status(201).json({ item: await sales.createDraft(req.body, req.authUser!.id) });
  }),
);

router.put(
  '/sales-docs/:id',
  validateBody(docSchema),
  asyncHandler(async (req, res) => {
    res.json({ item: await sales.updateDraft(objectId(req.params.id, 'id'), req.body, req.authUser!.id) });
  }),
);

router.post(
  '/sales-docs/:id/issue',
  asyncHandler(async (req, res) => {
    res.json({ item: await sales.issue(objectId(req.params.id, 'id'), req.authUser!.id) });
  }),
);

router.post(
  '/sales-docs/:id/payments',
  validateBody(z.object({ dateKey: zDateKey, accountId: zObjectId, amount: zSatang, whtAmount: zSatang.optional() })),
  asyncHandler(async (req, res) => {
    res.json({ item: await sales.receivePayment(objectId(req.params.id, 'id'), req.body, req.authUser!.id) });
  }),
);

router.post(
  '/sales-docs/:id/void',
  validateBody(z.object({ reason: z.string().min(1).max(500) })),
  asyncHandler(async (req, res) => {
    res.json({ item: await sales.voidDoc(objectId(req.params.id, 'id'), req.body.reason, req.authUser!.id) });
  }),
);

router.post(
  '/sales-docs/:id/convert',
  validateBody(z.object({ docType: z.enum(['invoice', 'receipt']) })),
  asyncHandler(async (req, res) => {
    res.status(201).json({ item: await sales.convertQuotation(objectId(req.params.id, 'id'), req.body.docType, req.authUser!.id) });
  }),
);

router.post(
  '/daily-summary/post',
  validateBody(z.object({ branchId: zObjectId, date: zDateKey })),
  asyncHandler(async (req, res) => {
    res.status(201).json({ item: await sales.postDailyReceipt(req.body.branchId, req.body.date, req.authUser!.id) });
  }),
);

router.post(
  '/daily-summary/post-range',
  validateBody(z.object({ from: zDateKey, to: zDateKey, branchId: zObjectId.optional() })),
  asyncHandler(async (req, res) => {
    if (req.body.from > req.body.to) throw ApiError.badRequest('from must be on or before to');
    res.json(await sales.postDailyRange({ fromKey: req.body.from, toKey: req.body.to, branchId: req.body.branchId }, req.authUser!.id));
  }),
);

export default router;
