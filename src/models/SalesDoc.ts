import { Schema, model, Types } from 'mongoose';

export const SALES_DOC_TYPES = ['quotation', 'invoice', 'receipt', 'credit_note'] as const;
export type SalesDocType = (typeof SALES_DOC_TYPES)[number];

/** Number prefixes: QT ใบเสนอราคา, IV ใบแจ้งหนี้/ใบกำกับภาษี, RT ใบเสร็จรับเงิน/ใบกำกับภาษี, CN ใบลดหนี้, RE ใบเสร็จรับชำระใบแจ้งหนี้. */
export const SALES_DOC_PREFIX: Record<SalesDocType, string> = { quotation: 'QT', invoice: 'IV', receipt: 'RT', credit_note: 'CN' };

export interface ISalesLine {
  description: string;
  code?: string; // e.g. P-code
  qty: number;
  unit?: string;
  unitPrice: number; // satang, as typed
  discount: number; // satang per line (total, not per unit)
  vatRate: number; // 0 or 7
  amount: number; // qty × unitPrice − discount
  base: number;
  vat: number;
}

export interface ISalesPayment {
  receiptNo: string; // RE- for invoice payments; RT docs use their own number
  dateKey: string;
  accountId: Types.ObjectId;
  amount: number; // cash received
  whtAmount: number; // tax the customer withheld from us
  journalEntryId: Types.ObjectId;
  voided?: boolean;
}

/**
 * Customer documents. A receipt (RT) is a cash sale and a full tax invoice in one;
 * an invoice (IV) is a credit sale settled later by payments; a credit note (CN)
 * reduces an earlier RT/IV; a quotation (QT) posts nothing. Daily POS takings
 * become one RT per branch-day (`source.type = 'daily_sales'`).
 */
export interface ISalesDoc {
  _id: Types.ObjectId;
  docType: SalesDocType;
  docNo?: string;
  status: 'draft' | 'issued' | 'voided';
  dateKey: string;
  dueDateKey?: string;
  branchId: Types.ObjectId;
  contactId?: Types.ObjectId;
  customer: { name: string; taxId?: string; branchCode?: string; address?: string };
  priceType: 'include' | 'exclude' | 'none';
  lines: ISalesLine[];
  base: number;
  vat: number;
  total: number;
  notes?: string;
  refDocId?: Types.ObjectId; // CN → original; IV/RT made from a QT → the QT
  reason?: string; // credit note reason
  /** RT: where the money went. CN: where the refund came from (unset = reduces the receivable). */
  paymentAccountId?: Types.ObjectId;
  /** Daily POS receipt: cash/bank split. */
  paymentSplit?: { accountId: Types.ObjectId; amount: number; label: string }[];
  payments: ISalesPayment[];
  paidTotal: number;
  source?: { type: 'daily_sales'; branchId: Types.ObjectId; dateKey: string };
  voidedSource?: { type: 'daily_sales'; branchId: Types.ObjectId; dateKey: string };
  journalEntryId?: Types.ObjectId;
  createdBy: Types.ObjectId;
  issuedBy?: Types.ObjectId;
  issuedAt?: Date;
  voidedBy?: Types.ObjectId;
  voidedAt?: Date;
  voidReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const lineSchema = new Schema<ISalesLine>(
  {
    description: { type: String, required: true, trim: true },
    code: { type: String, trim: true },
    qty: { type: Number, required: true, min: 0 },
    unit: { type: String, trim: true },
    unitPrice: { type: Number, required: true, min: 0 },
    discount: { type: Number, default: 0, min: 0 },
    vatRate: { type: Number, default: 7 },
    amount: { type: Number, required: true },
    base: { type: Number, required: true },
    vat: { type: Number, required: true },
  },
  { _id: false },
);

const salesDocSchema = new Schema<ISalesDoc>(
  {
    docType: { type: String, enum: SALES_DOC_TYPES, required: true },
    docNo: { type: String },
    status: { type: String, enum: ['draft', 'issued', 'voided'], default: 'draft' },
    dateKey: { type: String, required: true },
    dueDateKey: { type: String },
    branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
    contactId: { type: Schema.Types.ObjectId, ref: 'Contact' },
    customer: {
      name: { type: String, required: true },
      taxId: { type: String },
      branchCode: { type: String },
      address: { type: String },
    },
    priceType: { type: String, enum: ['include', 'exclude', 'none'], default: 'include' },
    lines: { type: [lineSchema], required: true },
    base: { type: Number, required: true },
    vat: { type: Number, required: true },
    total: { type: Number, required: true },
    notes: { type: String },
    refDocId: { type: Schema.Types.ObjectId, ref: 'SalesDoc' },
    reason: { type: String },
    paymentAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
    paymentSplit: [{ _id: false, accountId: { type: Schema.Types.ObjectId, ref: 'Account' }, amount: Number, label: String }],
    payments: [
      {
        _id: false,
        receiptNo: { type: String, required: true },
        dateKey: { type: String, required: true },
        accountId: { type: Schema.Types.ObjectId, ref: 'Account', required: true },
        amount: { type: Number, required: true },
        whtAmount: { type: Number, default: 0 },
        journalEntryId: { type: Schema.Types.ObjectId, ref: 'JournalEntry', required: true },
        voided: { type: Boolean },
      },
    ],
    paidTotal: { type: Number, default: 0 },
    source: {
      type: { type: String, enum: ['daily_sales'] },
      branchId: { type: Schema.Types.ObjectId, ref: 'Branch' },
      dateKey: { type: String },
    },
    voidedSource: {
      type: { type: String, enum: ['daily_sales'] },
      branchId: { type: Schema.Types.ObjectId, ref: 'Branch' },
      dateKey: { type: String },
    },
    journalEntryId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    issuedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    issuedAt: { type: Date },
    voidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    voidedAt: { type: Date },
    voidReason: { type: String },
  },
  { timestamps: true },
);

salesDocSchema.index({ docNo: 1 }, { unique: true, partialFilterExpression: { docNo: { $type: 'string' } } });
salesDocSchema.index({ docType: 1, dateKey: -1 });
salesDocSchema.index(
  { 'source.type': 1, 'source.branchId': 1, 'source.dateKey': 1 },
  { unique: true, partialFilterExpression: { 'source.type': 'daily_sales' } }, // voiding moves source to voidedSource
);

export const SalesDoc = model<ISalesDoc>('SalesDoc', salesDocSchema);
