import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/asyncHandler';
import { validateBody } from '../../utils/validate';
import { ApiError } from '../../utils/ApiError';
import { recordAudit } from '../../services/auditService';
import { DEFAULT_HR_TEMPLATES, HrDocument, HrTemplate } from '../../models/HrDocument';
import { Employee } from '../../models/Employee';
import { bangkokDateKey, nextDocNo } from '../../services/ledgerService';
import { objectId, queryString, zObjectId } from './helpers';

const router = Router();

router.get(
  '/hr-templates',
  asyncHandler(async (_req, res) => {
    const existing = new Set((await HrTemplate.find({}, { key: 1 }).lean()).map((t) => t.key));
    const missing = DEFAULT_HR_TEMPLATES.filter((t) => !existing.has(t.key));
    if (missing.length) await HrTemplate.insertMany(missing);
    res.json({ items: await HrTemplate.find().sort({ name: 1 }).lean() });
  }),
);

const templateSchema = z.object({ name: z.string().min(1).max(200), body: z.string().min(1).max(20000), active: z.boolean().optional() });

router.post(
  '/hr-templates',
  validateBody(templateSchema),
  asyncHandler(async (req, res) => {
    const item = await HrTemplate.create({ ...req.body, key: `custom_${Date.now()}` });
    await recordAudit({ userId: req.authUser!.id, action: 'hrTemplate.create', entityType: 'HrTemplate', entityId: item._id.toString() });
    res.status(201).json({ item });
  }),
);

router.put(
  '/hr-templates/:id',
  validateBody(templateSchema.partial()),
  asyncHandler(async (req, res) => {
    const id = objectId(req.params.id, 'id');
    const before = await HrTemplate.findById(id).lean();
    if (!before) throw ApiError.notFound();
    const item = await HrTemplate.findByIdAndUpdate(id, { $set: req.body }, { new: true, runValidators: true });
    await recordAudit({ userId: req.authUser!.id, action: 'hrTemplate.update', entityType: 'HrTemplate', entityId: id, before, after: item?.toObject() });
    res.json({ item });
  }),
);

router.get(
  '/hr-documents',
  asyncHandler(async (req, res) => {
    const filter: Record<string, unknown> = {};
    const employeeId = queryString(req.query.employeeId, 'employeeId', false);
    if (employeeId) filter.employeeId = objectId(employeeId, 'employeeId');
    res.json({ items: await HrDocument.find(filter, { body: 0 }).sort({ createdAt: -1 }).limit(500).lean() });
  }),
);

router.get(
  '/hr-documents/:id',
  asyncHandler(async (req, res) => {
    const item = await HrDocument.findById(objectId(req.params.id, 'id')).lean();
    if (!item) throw ApiError.notFound();
    res.json({ item });
  }),
);

/** Number and keep the letter exactly as it will be printed (the client fills the placeholders). */
router.post(
  '/hr-documents',
  validateBody(z.object({ templateId: zObjectId, employeeId: zObjectId, body: z.string().min(1).max(30000) })),
  asyncHandler(async (req, res) => {
    const [template, employee] = await Promise.all([HrTemplate.findById(req.body.templateId).lean(), Employee.findById(req.body.employeeId).lean()]);
    if (!template || !employee) throw ApiError.notFound();
    const dateKey = bangkokDateKey();
    const item = await HrDocument.create({
      docNo: await nextDocNo('HR', dateKey),
      templateId: template._id,
      templateName: template.name,
      employeeId: employee._id,
      employeeName: `${employee.title ?? ''}${employee.firstName} ${employee.lastName}`.trim(),
      dateKey,
      body: req.body.body,
      createdBy: req.authUser!.id,
    });
    await recordAudit({ userId: req.authUser!.id, action: 'hrDocument.issue', entityType: 'HrDocument', entityId: item._id.toString(), after: { docNo: item.docNo, template: template.name } });
    res.status(201).json({ item });
  }),
);

export default router;
