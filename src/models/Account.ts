import { Schema, model, Types } from 'mongoose';

export const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'income', 'expense'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

/**
 * Chart of accounts. `systemKey` marks accounts the ledger posts to on its own
 * (cash, VAT, payroll liabilities ...): those cannot be deleted, deactivated or
 * change type. Header accounts group others and take no postings.
 */
export interface IAccount {
  _id: Types.ObjectId;
  code: string;
  name: string;
  type: AccountType;
  isHeader: boolean;
  systemKey?: string;
  /** Bank accounts: details printed on documents and used for transfer files. */
  bank?: { bankName?: string; accountNo?: string; accountName?: string };
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const accountSchema = new Schema<IAccount>(
  {
    code: { type: String, required: true, unique: true, trim: true },
    name: { type: String, required: true, trim: true },
    type: { type: String, enum: ACCOUNT_TYPES, required: true },
    isHeader: { type: Boolean, default: false },
    systemKey: { type: String },
    bank: {
      bankName: { type: String, trim: true },
      accountNo: { type: String, trim: true },
      accountName: { type: String, trim: true },
    },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);

accountSchema.index({ systemKey: 1 }, { unique: true, partialFilterExpression: { systemKey: { $type: 'string' } } });

export const Account = model<IAccount>('Account', accountSchema);

/** Debit-normal types: a positive balance is debit minus credit. */
export function isDebitNormal(type: AccountType) {
  return type === 'asset' || type === 'expense';
}
