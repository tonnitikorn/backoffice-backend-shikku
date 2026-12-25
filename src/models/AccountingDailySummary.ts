import { Schema, model, Types } from 'mongoose';

export interface IAccountingLine {
  peakCode: string;
  peakName: string;
  unit: string;
  qty: number;
  unitPrice: number; // satang, VAT included
  amount: number; // satang = qty * unitPrice
}

/**
 * Snapshot of a branch-day receipt at the moment the accounting team keyed it
 * into PEAK. Kept so later bill edits/refunds show up as "changed after it went
 * to PEAK" instead of silently altering what was filed. Payment is always one
 * cash line for the full total (spec 2.1), so no channel split is stored.
 */
export interface IAccountingDailySummary {
  _id: Types.ObjectId;
  branchId: Types.ObjectId;
  dateKey: string; // YYYY-MM-DD, Bangkok calendar day
  lines: IAccountingLine[];
  total: number; // satang
  vatBase: number; // satang
  vat: number; // satang
  peakDocNo?: string;
  exportedAt: Date;
  exportedBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const lineSchema = new Schema<IAccountingLine>(
  {
    peakCode: { type: String, required: true },
    peakName: { type: String, required: true },
    unit: { type: String, required: true },
    qty: { type: Number, required: true },
    unitPrice: { type: Number, required: true },
    amount: { type: Number, required: true },
  },
  { _id: false },
);

const accountingDailySummarySchema = new Schema<IAccountingDailySummary>(
  {
    branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
    dateKey: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    lines: { type: [lineSchema], default: [] },
    total: { type: Number, required: true },
    vatBase: { type: Number, required: true },
    vat: { type: Number, required: true },
    peakDocNo: { type: String, trim: true },
    exportedAt: { type: Date, required: true },
    exportedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
);

accountingDailySummarySchema.index({ branchId: 1, dateKey: 1 }, { unique: true });

export const AccountingDailySummary = model<IAccountingDailySummary>('AccountingDailySummary', accountingDailySummarySchema);
