import { Schema, model, Types } from 'mongoose';

export const JOURNAL_SOURCES = ['manual', 'opening', 'expense', 'expense_payment', 'sales_receipt', 'sales_doc', 'payment_received', 'payroll', 'payroll_payment', 'tax_payment'] as const;
export type JournalSource = (typeof JOURNAL_SOURCES)[number];

export interface IJournalLine {
  accountId: Types.ObjectId;
  branchId?: Types.ObjectId;
  contactId?: Types.ObjectId;
  description?: string;
  debit: number; // satang
  credit: number; // satang
}

/**
 * One double-entry posting. Posted entries are never edited: a mistake is
 * undone with a reversing entry (`reversalOfId`), so the trail stays intact.
 */
export interface IJournalEntry {
  _id: Types.ObjectId;
  docNo: string;
  dateKey: string; // YYYY-MM-DD, Bangkok
  memo?: string;
  sourceType: JournalSource;
  sourceId?: Types.ObjectId;
  sourceDocNo?: string;
  lines: IJournalLine[];
  total: number; // sum of debits (= sum of credits)
  status: 'posted' | 'reversed';
  reversalOfId?: Types.ObjectId;
  reversedById?: Types.ObjectId;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const lineSchema = new Schema<IJournalLine>(
  {
    accountId: { type: Schema.Types.ObjectId, ref: 'Account', required: true },
    branchId: { type: Schema.Types.ObjectId, ref: 'Branch' },
    contactId: { type: Schema.Types.ObjectId, ref: 'Contact' },
    description: { type: String, trim: true },
    debit: { type: Number, default: 0, min: 0 },
    credit: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

const journalEntrySchema = new Schema<IJournalEntry>(
  {
    docNo: { type: String, required: true, unique: true },
    dateKey: { type: String, required: true },
    memo: { type: String, trim: true },
    sourceType: { type: String, enum: JOURNAL_SOURCES, required: true },
    sourceId: { type: Schema.Types.ObjectId },
    sourceDocNo: { type: String },
    lines: { type: [lineSchema], required: true },
    total: { type: Number, required: true },
    status: { type: String, enum: ['posted', 'reversed'], default: 'posted' },
    reversalOfId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
    reversedById: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
);

journalEntrySchema.index({ dateKey: 1 });
journalEntrySchema.index({ sourceType: 1, sourceId: 1 });
journalEntrySchema.index({ 'lines.accountId': 1, dateKey: 1 });

export const JournalEntry = model<IJournalEntry>('JournalEntry', journalEntrySchema);
