import { Router } from 'express';
import { z } from 'zod';
import { Types } from 'mongoose';
import { requireAuth, requireActiveUser, requireRole } from '../middleware/auth';
import { asyncHandler } from '../utils/asyncHandler';
import { validateBody } from '../utils/validate';
import { ApiError } from '../utils/ApiError';
import { PeakItemMapping, PEAK_POWER_RULES, DEFAULT_PEAK_ITEMS } from '../models/PeakItemMapping';
import { Product } from '../models/Product';
import { Category } from '../models/Category';
import { Branch } from '../models/Branch';
import { SETTING_KEYS } from '../models/Setting';
import { setSetting } from '../services/settingsService';
import { recordAudit } from '../services/auditService';
import * as accounting from '../services/accountingService';
import ledgerRouter from './accounting/ledgerController';
import contactRouter from './accounting/contactController';
import accountingSettingsRouter from './accounting/settingsController';
import expenseDocRouter from './accounting/expenseController';
import salesDocRouter from './accounting/salesDocController';
import payrollRouter from './accounting/payrollController';
import taxReportRouter from './accounting/taxReportController';
import hrDocumentRouter from './accounting/hrDocumentController';

/**
 * Accounting area: daily sales receipts for PEAK. Only admin and accountant reach
 * it; responses carry branch-day totals per PEAK product group, never single
 * bills, customers, costs or stock.
 */
const router = Router();
router.use(requireAuth, requireActiveUser, requireRole('admin', 'accountant'));

const adminOnly = requireRole('admin');

router.use(ledgerRouter);
router.use(contactRouter);
router.use(accountingSettingsRouter);
router.use(expenseDocRouter);
router.use(salesDocRouter);
router.use(payrollRouter);
router.use(taxReportRouter);
router.use(hrDocumentRouter);

function queryString(value: unknown, name: string, required = true): string | undefined {
  if (value === undefined || value === '') {
    if (required) throw ApiError.badRequest(`${name} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw ApiError.badRequest(`${name} must be a string`);
  return value;
}

function objectId(value: string, name: string) {
  if (!Types.ObjectId.isValid(value)) throw ApiError.badRequest(`Invalid ${name}`);
  return value;
}

// --- Branches and how each appears on PEAK documents ---

router.get(
  '/branches',
  asyncHandler(async (_req, res) => {
    res.json({ items: await accounting.getBranchesWithPeakLabels() });
  }),
);

const branchLabelsSchema = z.object({ labels: z.record(z.string(), z.string().max(100)) });

router.put(
  '/branch-labels',
  adminOnly,
  validateBody(branchLabelsSchema),
  asyncHandler(async (req, res) => {
    const labels = req.body.labels as Record<string, string>;
    const ids = Object.keys(labels);
    if (ids.some((id) => !Types.ObjectId.isValid(id))) throw ApiError.badRequest('รหัสสาขาไม่ถูกต้อง');
    if ((await Branch.countDocuments({ _id: { $in: ids } })) !== ids.length) throw ApiError.badRequest('ไม่พบสาขา');
    const cleaned = Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, v.trim()]));
    await setSetting(SETTING_KEYS.peakBranchLabels, cleaned, req.authUser!.id);
    res.json({ items: await accounting.getBranchesWithPeakLabels() });
  }),
);

// --- Daily receipts ---

router.get(
  '/daily-summary',
  asyncHandler(async (req, res) => {
    const branchId = objectId(queryString(req.query.branchId, 'branchId')!, 'branchId');
    const date = queryString(req.query.date, 'date')!;
    res.json({ item: await accounting.getDailyReceipt(branchId, date) });
  }),
);

router.get(
  '/daily-summary/range',
  asyncHandler(async (req, res) => {
    const fromKey = queryString(req.query.from, 'from')!;
    const toKey = queryString(req.query.to, 'to')!;
    const branchId = queryString(req.query.branchId, 'branchId', false);
    const receipts = await accounting.buildDailyReceipts({ fromKey, toKey, branchId: branchId ? objectId(branchId, 'branchId') : undefined });
    // The list only needs headline figures; the detail endpoint carries the lines.
    res.json({
      items: receipts.map(({ lines: _lines, unmapped, ...rest }) => ({ ...rest, lineCount: _lines.length, unmappedCount: unmapped.length })),
    });
  }),
);

const markSchema = z.object({
  branchId: z.string(),
  date: z.string(),
  peakDocNo: z.string().max(50).optional(),
});

router.post(
  '/daily-summary/mark-exported',
  validateBody(markSchema),
  asyncHandler(async (req, res) => {
    const { branchId, date, peakDocNo } = req.body as z.infer<typeof markSchema>;
    await accounting.markExported({ branchId: objectId(branchId, 'branchId'), dateKey: date, peakDocNo, userId: req.authUser!.id });
    res.json({ item: await accounting.getDailyReceipt(branchId, date) });
  }),
);

router.delete(
  '/daily-summary/mark-exported',
  adminOnly,
  asyncHandler(async (req, res) => {
    const branchId = objectId(queryString(req.query.branchId, 'branchId')!, 'branchId');
    const date = queryString(req.query.date, 'date')!;
    accounting.parseDateKey(date);
    await accounting.unmarkExported({ branchId, dateKey: date, userId: req.authUser!.id });
    res.json({ item: await accounting.getDailyReceipt(branchId, date) });
  }),
);

// --- P-code mappings (read: admin + accountant; write: admin, spec 8.6) ---

async function listMappings() {
  const mappings = await PeakItemMapping.find().sort({ peakCode: 1 }).lean();
  const productIds = [...new Set(mappings.flatMap((m) => m.productIds.map(String)))];
  const categoryIds = [...new Set(mappings.flatMap((m) => m.categoryIds.map(String)))];
  const [products, categories] = await Promise.all([
    Product.find({ _id: { $in: productIds } }, { name: 1 }).lean(),
    Category.find({ _id: { $in: categoryIds } }, { name: 1 }).lean(),
  ]);
  const productName = new Map(products.map((p) => [p._id.toString(), p.name]));
  const categoryName = new Map(categories.map((c) => [c._id.toString(), c.name]));
  return mappings.map((m) => ({
    ...m,
    products: m.productIds.map((id) => ({ _id: id.toString(), name: productName.get(id.toString()) ?? '(ลบแล้ว)' })),
    categories: m.categoryIds.map((id) => ({ _id: id.toString(), name: categoryName.get(id.toString()) ?? '(ลบแล้ว)' })),
  }));
}

router.get(
  '/peak-mappings',
  asyncHandler(async (_req, res) => {
    res.json({ items: await listMappings() });
  }),
);

/** Product and category names for building match rules. Names only: no prices, costs or stock. */
router.get(
  '/peak-mappings/options',
  adminOnly,
  asyncHandler(async (_req, res) => {
    const [products, categories] = await Promise.all([
      Product.find({ active: true }, { name: 1, categoryId: 1, type: 1 }).sort({ name: 1 }).lean(),
      Category.find({ active: true }, { name: 1 }).sort({ name: 1 }).lean(),
    ]);
    res.json({ products, categories });
  }),
);

const mappingSchema = z.object({
  peakCode: z
    .string()
    .trim()
    .min(1)
    .max(20)
    .transform((s) => s.toUpperCase()),
  peakName: z.string().trim().min(1).max(100),
  unit: z.string().trim().min(1).max(20),
  productIds: z.array(z.string()).default([]),
  categoryIds: z.array(z.string()).default([]),
  power: z.enum(PEAK_POWER_RULES).nullable().optional(),
  priority: z.number().int().min(-100).max(100).default(0),
  active: z.boolean().default(true),
});

function toMappingFields(body: Partial<z.infer<typeof mappingSchema>>) {
  for (const id of [...(body.productIds ?? []), ...(body.categoryIds ?? [])]) objectId(id, 'product/category id');
  const { power, ...rest } = body;
  // power: 'zero' | 'nonzero' sets the rule, null clears it, undefined leaves it as is.
  return { set: power ? { ...rest, power } : rest, unsetPower: power === null };
}

router.post(
  '/peak-mappings',
  adminOnly,
  validateBody(mappingSchema),
  asyncHandler(async (req, res) => {
    const { set } = toMappingFields(req.body);
    if (await PeakItemMapping.exists({ peakCode: set.peakCode })) throw ApiError.conflict('มี P-code นี้แล้ว');
    const doc = await PeakItemMapping.create(set);
    await recordAudit({ userId: req.authUser!.id, action: 'peakMapping.create', entityType: 'PeakItemMapping', entityId: doc._id.toString(), after: doc.toObject() });
    res.status(201).json({ item: doc });
  }),
);

router.patch(
  '/peak-mappings/:id',
  adminOnly,
  validateBody(mappingSchema.partial()),
  asyncHandler(async (req, res) => {
    const id = objectId(req.params.id, 'id');
    const before = await PeakItemMapping.findById(id).lean();
    if (!before) throw ApiError.notFound();
    const { set, unsetPower } = toMappingFields(req.body);
    if (set.peakCode && set.peakCode !== before.peakCode && (await PeakItemMapping.exists({ peakCode: set.peakCode }))) {
      throw ApiError.conflict('มี P-code นี้แล้ว');
    }
    const update: Record<string, unknown> = { $set: set };
    if (unsetPower) update.$unset = { power: 1 };
    const after = await PeakItemMapping.findByIdAndUpdate(id, update, { new: true, runValidators: true });
    await recordAudit({ userId: req.authUser!.id, action: 'peakMapping.update', entityType: 'PeakItemMapping', entityId: id, before, after: after?.toObject() });
    res.json({ item: after });
  }),
);

/** Adds the P-codes seen on the shop's real PEAK receipts; existing codes are left untouched. */
router.post(
  '/peak-mappings/seed-defaults',
  adminOnly,
  asyncHandler(async (req, res) => {
    const existing = new Set((await PeakItemMapping.find({}, { peakCode: 1 }).lean()).map((m) => m.peakCode));
    const missing = DEFAULT_PEAK_ITEMS.filter((d) => !existing.has(d.peakCode));
    if (missing.length > 0) await PeakItemMapping.insertMany(missing);
    await recordAudit({ userId: req.authUser!.id, action: 'peakMapping.seedDefaults', entityType: 'PeakItemMapping', after: { added: missing.map((m) => m.peakCode) } });
    res.json({ added: missing.length, items: await listMappings() });
  }),
);

export default router;
