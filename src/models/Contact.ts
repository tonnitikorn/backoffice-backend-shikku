import { Schema, model, Types } from 'mongoose';

export const CONTACT_ROLES = ['customer', 'vendor', 'both'] as const;
export type ContactRole = (typeof CONTACT_ROLES)[number];

/**
 * Accounting counterparty (customer or vendor). `entityType` decides which
 * withholding form applies: individual → ภ.ง.ด.3, juristic → ภ.ง.ด.53.
 * `branchCode` follows the Revenue Department: '00000' = head office.
 */
export interface IContact {
  _id: Types.ObjectId;
  code: string;
  name: string;
  role: ContactRole;
  entityType: 'individual' | 'juristic';
  taxId?: string;
  branchCode?: string;
  address?: string;
  phone?: string;
  email?: string;
  contactPerson?: string;
  notes?: string;
  supplierId?: Types.ObjectId; // imported from the shop's Supplier list
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const contactSchema = new Schema<IContact>(
  {
    code: { type: String, required: true, unique: true, trim: true },
    name: { type: String, required: true, trim: true },
    role: { type: String, enum: CONTACT_ROLES, required: true },
    entityType: { type: String, enum: ['individual', 'juristic'], default: 'juristic' },
    taxId: { type: String, trim: true },
    branchCode: { type: String, trim: true },
    address: { type: String, trim: true },
    phone: { type: String, trim: true },
    email: { type: String, trim: true },
    contactPerson: { type: String, trim: true },
    notes: { type: String },
    supplierId: { type: Schema.Types.ObjectId, ref: 'Supplier' },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);

contactSchema.index({ name: 'text', taxId: 'text' });
contactSchema.index({ supplierId: 1 }, { unique: true, partialFilterExpression: { supplierId: { $type: 'objectId' } } });

export const Contact = model<IContact>('Contact', contactSchema);
