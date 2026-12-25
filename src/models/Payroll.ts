import { Schema, model, Types } from 'mongoose';

/** Payslip line kinds. `system` = worked out by payroll; `manual` = typed by accounting. */
export const EARNING_KEYS = ['base', 'ot', 'commission', 'allowance', 'bonus', 'other_earning'] as const;
export const DEDUCTION_KEYS = ['absence', 'late', 'cash_short', 'advance', 'other_deduction'] as const;

export interface IPayslipItem {
  key: string;
  label: string;
  amount: number; // satang, always positive
  system: boolean;
  /** The figure payroll worked out, kept when someone overrides it. */
  systemAmount?: number;
  note?: string;
}

export interface IWorkData {
  scheduledDays: number;
  workedDays: number;
  absentDays: number;
  workedHours: number;
  otHours: number;
  lateMinutes: number;
  salesTotal: number;
  cashShortages: { shiftSessionId: Types.ObjectId; dateKey: string; amount: number; include: boolean }[];
}

export interface IPayslip {
  _id: Types.ObjectId;
  runId: Types.ObjectId;
  employeeId: Types.ObjectId;
  employee: { code: string; name: string; position?: string; branchName?: string; nationalId?: string; bank?: { bankName?: string; accountNo?: string; accountName?: string } };
  earnings: IPayslipItem[];
  deductions: IPayslipItem[];
  work: IWorkData;
  gross: number; // earnings − absence/late (wage for SSO and tax)
  ssoWage: number;
  ssoEmployee: number;
  ssoEmployer: number;
  wht: number;
  whtSystem: number;
  whtOverrideNote?: string;
  totalDeductions: number;
  netPay: number;
  /** Year-to-date before this slip, used for the annualised tax method. */
  ytd: { income: number; wht: number; sso: number };
  createdAt: Date;
  updatedAt: Date;
}

const itemSchema = new Schema<IPayslipItem>(
  { key: { type: String, required: true }, label: { type: String, required: true }, amount: { type: Number, required: true, min: 0 }, system: { type: Boolean, default: false }, systemAmount: Number, note: String },
  { _id: false },
);

const payslipSchema = new Schema<IPayslip>(
  {
    runId: { type: Schema.Types.ObjectId, ref: 'PayrollRun', required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
    employee: {
      code: String,
      name: String,
      position: String,
      branchName: String,
      nationalId: String,
      bank: { bankName: String, accountNo: String, accountName: String },
    },
    earnings: [itemSchema],
    deductions: [itemSchema],
    work: {
      scheduledDays: Number,
      workedDays: Number,
      absentDays: Number,
      workedHours: Number,
      otHours: Number,
      lateMinutes: Number,
      salesTotal: Number,
      cashShortages: [{ _id: false, shiftSessionId: Schema.Types.ObjectId, dateKey: String, amount: Number, include: Boolean }],
    },
    gross: { type: Number, required: true },
    ssoWage: { type: Number, required: true },
    ssoEmployee: { type: Number, required: true },
    ssoEmployer: { type: Number, required: true },
    wht: { type: Number, required: true },
    whtSystem: { type: Number, required: true },
    whtOverrideNote: String,
    totalDeductions: { type: Number, required: true },
    netPay: { type: Number, required: true },
    ytd: { income: Number, wht: Number, sso: Number },
  },
  { timestamps: true },
);

payslipSchema.index({ runId: 1, employeeId: 1 }, { unique: true });
payslipSchema.index({ employeeId: 1 });

export const Payslip = model<IPayslip>('Payslip', payslipSchema);

/** One monthly payroll. Approve posts the accruals; pay posts the bank transfer. */
export interface IPayrollRun {
  _id: Types.ObjectId;
  docNo?: string;
  period: string; // YYYY-MM
  payDateKey: string;
  status: 'draft' | 'approved' | 'paid' | 'voided';
  totals: { gross: number; ssoEmployee: number; ssoEmployer: number; wht: number; deductions: number; netPay: number; headcount: number };
  payAccountId?: Types.ObjectId;
  journalEntryId?: Types.ObjectId;
  paymentJournalId?: Types.ObjectId;
  createdBy: Types.ObjectId;
  approvedBy?: Types.ObjectId;
  approvedAt?: Date;
  paidAt?: Date;
  voidReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const payrollRunSchema = new Schema<IPayrollRun>(
  {
    docNo: { type: String },
    period: { type: String, required: true, match: /^\d{4}-\d{2}$/ },
    payDateKey: { type: String, required: true },
    status: { type: String, enum: ['draft', 'approved', 'paid', 'voided'], default: 'draft' },
    totals: { gross: Number, ssoEmployee: Number, ssoEmployer: Number, wht: Number, deductions: Number, netPay: Number, headcount: Number },
    payAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
    journalEntryId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
    paymentJournalId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: Date,
    paidAt: Date,
    voidReason: String,
  },
  { timestamps: true },
);

payrollRunSchema.index({ period: 1 });
payrollRunSchema.index({ docNo: 1 }, { unique: true, partialFilterExpression: { docNo: { $type: 'string' } } });

export const PayrollRun = model<IPayrollRun>('PayrollRun', payrollRunSchema);
