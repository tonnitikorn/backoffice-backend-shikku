import { Schema, model, Types } from 'mongoose';

export const PAY_TYPES = ['monthly', 'daily', 'hourly'] as const;
export type PayType = (typeof PAY_TYPES)[number];

/**
 * Employee record for payroll. Linking `userId` to the shop login lets payroll
 * read shifts (hours, lateness, absence, drawer shortages) and POS sales
 * (commission). Personal data is visible to admin and accounting only.
 */
export interface IEmployee {
  _id: Types.ObjectId;
  code: string;
  title?: string;
  firstName: string;
  lastName: string;
  nickname?: string;
  nationalId?: string;
  birthDateKey?: string;
  address?: string;
  phone?: string;
  email?: string;
  branchId?: Types.ObjectId;
  position?: string;
  startDateKey: string;
  endDateKey?: string;
  payType: PayType;
  rate: number; // satang per month / day / hour
  hoursPerDay: number;
  bank?: { bankName?: string; accountNo?: string; accountName?: string };
  sso: { enrolled: boolean; hospital?: string };
  /** Yearly tax deductions beyond the personal allowance and social security (spouse, children, insurance ...), satang. */
  taxDeductions: number;
  commission: { type: 'none' | 'percent'; rate: number };
  /** Fixed monthly extras added to every payslip, e.g. position allowance. */
  fixedAllowances: { label: string; amount: number }[];
  userId?: Types.ObjectId;
  active: boolean;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const employeeSchema = new Schema<IEmployee>(
  {
    code: { type: String, required: true, unique: true, trim: true },
    title: { type: String, trim: true },
    firstName: { type: String, required: true, trim: true },
    lastName: { type: String, required: true, trim: true },
    nickname: { type: String, trim: true },
    nationalId: { type: String, trim: true },
    birthDateKey: { type: String },
    address: { type: String, trim: true },
    phone: { type: String, trim: true },
    email: { type: String, trim: true },
    branchId: { type: Schema.Types.ObjectId, ref: 'Branch' },
    position: { type: String, trim: true },
    startDateKey: { type: String, required: true },
    endDateKey: { type: String },
    payType: { type: String, enum: PAY_TYPES, required: true },
    rate: { type: Number, required: true, min: 0 },
    hoursPerDay: { type: Number, default: 8 },
    bank: { bankName: String, accountNo: String, accountName: String },
    sso: { enrolled: { type: Boolean, default: true }, hospital: String },
    taxDeductions: { type: Number, default: 0 },
    commission: { type: { type: String, enum: ['none', 'percent'], default: 'none' }, rate: { type: Number, default: 0 } },
    fixedAllowances: [{ _id: false, label: { type: String, required: true }, amount: { type: Number, required: true } }],
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    active: { type: Boolean, default: true },
    notes: { type: String },
  },
  { timestamps: true },
);

employeeSchema.index({ userId: 1 }, { unique: true, partialFilterExpression: { userId: { $type: 'objectId' } } });

export const Employee = model<IEmployee>('Employee', employeeSchema);
