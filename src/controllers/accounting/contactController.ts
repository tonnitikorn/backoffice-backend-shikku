import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/asyncHandler';
import { validateBody } from '../../utils/validate';
import { ApiError } from '../../utils/ApiError';
import { recordAudit } from '../../services/auditService';
import { Contact, CONTACT_ROLES } from '../../models/Contact';
import { Supplier } from '../../models/Supplier';
import { nextCounter } from '../../services/ledgerService';
import { objectId, queryString } from './helpers';

const router = Router();

const contactSchema = z.object({
  name: z.string().min(1).max(300),
  role: z.enum(CONTACT_ROLES),
  entityType: z.enum(['individual', 'juristic']),
  taxId: z.string().regex(/^\d{13}$/, 'เลขผู้เสียภาษีต้องเป็นตัวเลข 13 หลัก').optional().or(z.literal('')),
  branchCode: z.string().regex(/^\d{5}$/, 'รหัสสาขาเป็นตัวเลข 5 หลัก (00000 = สำนักงานใหญ่)').optional().or(z.literal('')),
  address: z.string().max(500).optional(),
  phone: z.string().max(50).optional(),
  email: z.string().max(200).optional(),
  contactPerson: z.string().max(200).optional(),
  notes: z.string().max(2000).optional(),
  active: z.boolean().optional(),
});

router.get(
  '/contacts',
  asyncHandler(async (req, res) => {
    const filter: Record<string, unknown> = {};
    const role = queryString(req.query.role, 'role', false);
    if (role === 'customer') filter.role = { $in: ['customer', 'both'] };
    else if (role === 'vendor') filter.role = { $in: ['vendor', 'both'] };
    const active = queryString(req.query.active, 'active', false);
    if (active !== undefined) filter.active = active === 'true';
    const q = queryString(req.query.q, 'q', false);
    if (q) {
      const rx = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
      filter.$or = [{ name: rx }, { code: rx }, { taxId: rx }];
    }
    res.json({ items: await Contact.find(filter).sort({ name: 1 }).limit(1000).lean() });
  }),
);

router.get(
  '/contacts/:id',
  asyncHandler(async (req, res) => {
    const item = await Contact.findById(objectId(req.params.id, 'id')).lean();
    if (!item) throw ApiError.notFound();
    res.json({ item });
  }),
);

router.post(
  '/contacts',
  validateBody(contactSchema),
  asyncHandler(async (req, res) => {
    const code = await nextCounter('CONTACT', 'C');
    const item = await Contact.create({ ...req.body, code });
    await recordAudit({ userId: req.authUser!.id, action: 'contact.create', entityType: 'Contact', entityId: item._id.toString(), after: item.toObject() });
    res.status(201).json({ item });
  }),
);

router.put(
  '/contacts/:id',
  validateBody(contactSchema.partial()),
  asyncHandler(async (req, res) => {
    const id = objectId(req.params.id, 'id');
    const before = await Contact.findById(id).lean();
    if (!before) throw ApiError.notFound();
    const after = await Contact.findByIdAndUpdate(id, { $set: req.body }, { new: true, runValidators: true });
    await recordAudit({ userId: req.authUser!.id, action: 'contact.update', entityType: 'Contact', entityId: id, before, after: after?.toObject() });
    res.json({ item: after });
  }),
);

/** Copy the shop's supplier list in as vendors; suppliers already imported are skipped. */
router.post(
  '/contacts/import-suppliers',
  asyncHandler(async (req, res) => {
    const imported = new Set((await Contact.find({ supplierId: { $exists: true } }, { supplierId: 1 }).lean()).map((c) => c.supplierId!.toString()));
    const suppliers = (await Supplier.find().lean()).filter((s) => !imported.has(s._id.toString()));
    for (const s of suppliers) {
      const taxId = s.taxId?.replace(/\D/g, '');
      await Contact.create({
        code: await nextCounter('CONTACT', 'C'),
        name: s.name,
        role: 'vendor',
        entityType: 'juristic',
        taxId: taxId && taxId.length === 13 ? taxId : undefined,
        address: s.address,
        phone: s.phone,
        email: s.email,
        contactPerson: s.contactName,
        notes: s.notes,
        supplierId: s._id,
        active: s.active,
      });
    }
    await recordAudit({ userId: req.authUser!.id, action: 'contact.importSuppliers', entityType: 'Contact', after: { added: suppliers.length } });
    res.json({ added: suppliers.length });
  }),
);

export default router;
