import { Schema, model, Types } from 'mongoose';

export const PRICE_TYPES = ['include', 'exclude', 'none'] as const;
export type PriceType = (typeof PRICE_TYPES)[number];
export const PAY_METHODS = ['cash', 'bank', 'unpaid'] as const;
export type PayMethod = (typeof PAY_METHODS)[number];

export interface IExpenseLine {
  accountId: Types.ObjectId;
  description: string;
  qty: number;
  unitPrice: number; // satang, as typed (incl. VAT when priceType = include)
  vatRate: number; // 0 or 7
  whtType?: string; // key of WHT_TYPES
  whtRate: number; // %
  // computed
  amount: number; // qty × unitPrice
  base: number; // before VAT
  vat: number;
  wht: number;
}

/**
 * Purchase invoice / expense (บันทึกค่าใช้จ่าย). Draft → approved (posted to the
 * ledger, numbered EXP-) → paid (payment voucher PV-, 50 ทวิ when tax is
 * withheld). Voiding reverses every posting; the number is kept.
 */
export interface IExpenseDoc {
  _id: Types.ObjectId;
  docNo?: string;
  status: 'draft' | 'approved' | 'voided';
  dateKey: string;
  branchId: Types.ObjectId;
  contactId?: Types.ObjectId;
  vendor: { name: string; taxId?: string; branchCode?: string; address?: string; entityType: 'individual' | 'juristic' };
  taxInvoiceNo?: string;
  taxInvoiceDateKey?: string;
  priceType: PriceType;
  lines: IExpenseLine[];
  base: number;
  vat: number;
  total: number; // base + vat
  wht: number;
  netPay: number; // total − wht
  notes?: string;
  attachments: string[];
  /** How it was (or will be) paid. */
  payment: { method: PayMethod; accountId?: Types.ObjectId; dateKey?: string };
  paid: boolean;
  pvNo?: string;
  source?: { type: 'shop_expense' | 'purchase'; id: Types.ObjectId };
  /** The source of a voided doc moves here so the item can be booked again. */
  voidedSource?: { type: 'shop_expense' | 'purchase'; id: Types.ObjectId };
  journalEntryId?: Types.ObjectId;
  paymentJournalId?: Types.ObjectId;
  whtCertificateId?: Types.ObjectId;
  createdBy: Types.ObjectId;
  approvedBy?: Types.ObjectId;
  approvedAt?: Date;
  voidedBy?: Types.ObjectId;
  voidedAt?: Date;
  voidReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const lineSchema = new Schema<IExpenseLine>(
  {
    accountId: { type: Schema.Types.ObjectId, ref: 'Account', required: true },
    description: { type: String, required: true, trim: true },
    qty: { type: Number, required: true, min: 0 },
    unitPrice: { type: Number, required: true, min: 0 },
    vatRate: { type: Number, default: 0 },
    whtType: { type: String },
    whtRate: { type: Number, default: 0 },
    amount: { type: Number, required: true },
    base: { type: Number, required: true },
    vat: { type: Number, required: true },
    wht: { type: Number, required: true },
  },
  { _id: false },
);

const expenseDocSchema = new Schema<IExpenseDoc>(
  {
    docNo: { type: String },
    status: { type: String, enum: ['draft', 'approved', 'voided'], default: 'draft' },
    dateKey: { type: String, required: true },
    branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
    contactId: { type: Schema.Types.ObjectId, ref: 'Contact' },
    vendor: {
      name: { type: String, required: true },
      taxId: { type: String },
      branchCode: { type: String },
      address: { type: String },
      entityType: { type: String, enum: ['individual', 'juristic'], default: 'juristic' },
    },
    taxInvoiceNo: { type: String, trim: true },
    taxInvoiceDateKey: { type: String },
    priceType: { type: String, enum: PRICE_TYPES, default: 'include' },
    lines: { type: [lineSchema], required: true },
    base: { type: Number, required: true },
    vat: { type: Number, required: true },
    total: { type: Number, required: true },
    wht: { type: Number, required: true },
    netPay: { type: Number, required: true },
    notes: { type: String },
    attachments: [{ type: String }],
    payment: {
      method: { type: String, enum: PAY_METHODS, default: 'unpaid' },
      accountId: { type: Schema.Types.ObjectId, ref: 'Account' },
      dateKey: { type: String },
    },
    paid: { type: Boolean, default: false },
    pvNo: { type: String },
    source: { type: { type: String, enum: ['shop_expense', 'purchase'] }, id: { type: Schema.Types.ObjectId } },
    voidedSource: { type: { type: String, enum: ['shop_expense', 'purchase'] }, id: { type: Schema.Types.ObjectId } },
    journalEntryId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
    paymentJournalId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
    whtCertificateId: { type: Schema.Types.ObjectId, ref: 'WhtCertificate' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: { type: Date },
    voidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    voidedAt: { type: Date },
    voidReason: { type: String },
  },
  { timestamps: true },
);

expenseDocSchema.index({ docNo: 1 }, { unique: true, partialFilterExpression: { docNo: { $type: 'string' } } });
expenseDocSchema.index({ dateKey: -1 });
expenseDocSchema.index({ 'source.type': 1, 'source.id': 1 }, { unique: true, partialFilterExpression: { 'source.id': { $type: 'objectId' } } });

export const ExpenseDoc = model<IExpenseDoc>('ExpenseDoc', expenseDocSchema);
