import { Schema, model, Types } from 'mongoose';

/** Which return the tax is filed on. */
export const WHT_FORMS = ['pnd1', 'pnd3', 'pnd53'] as const;
export type WhtForm = (typeof WHT_FORMS)[number];

/**
 * Withholding presets for payments to vendors. `row` is the income line on the
 * 50 ทวิ form: 1 = 40(1) salary, 2 = 40(2), 5 = payments under section 3 เตรส
 * (rent, services, transport, advertising ...), 6 = other.
 */
export const WHT_TYPES: Record<string, { label: string; rate: number; row: number }> = {
  service: { label: 'ค่าบริการ', rate: 3, row: 5 },
  hire_of_work: { label: 'ค่าจ้างทำของ', rate: 3, row: 5 },
  professional: { label: 'ค่าวิชาชีพอิสระ', rate: 3, row: 5 },
  rent: { label: 'ค่าเช่า', rate: 5, row: 5 },
  transport: { label: 'ค่าขนส่ง', rate: 1, row: 5 },
  advertising: { label: 'ค่าโฆษณา', rate: 2, row: 5 },
  insurance: { label: 'เบี้ยประกันวินาศภัย', rate: 1, row: 5 },
  prize: { label: 'รางวัล ส่วนลด หรือประโยชน์ใดๆ เนื่องจากการส่งเสริมการขาย', rate: 3, row: 5 },
  other: { label: 'อื่นๆ', rate: 3, row: 6 },
};

export interface IWhtItem {
  row: number;
  incomeType: string;
  description: string;
  dateKey: string; // payment date
  amount: number; // satang, income paid before tax
  tax: number; // satang
}

/** หนังสือรับรองการหักภาษี ณ ที่จ่าย (50 ทวิ). Issued when a payment with withholding is made. */
export interface IWhtCertificate {
  _id: Types.ObjectId;
  docNo: string;
  form: WhtForm;
  dateKey: string;
  payee: { contactId?: Types.ObjectId; employeeId?: Types.ObjectId; name: string; taxId?: string; address?: string; entityType: 'individual' | 'juristic' };
  items: IWhtItem[];
  totalAmount: number;
  totalTax: number;
  /** 1 = หัก ณ ที่จ่าย, 2 = ออกให้ตลอดไป, 3 = ออกให้ครั้งเดียว */
  payerCondition: 1 | 2 | 3;
  sourceType: 'expense' | 'payroll' | 'payroll_annual';
  sourceId: Types.ObjectId;
  status: 'issued' | 'voided';
  voidReason?: string;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const whtCertificateSchema = new Schema<IWhtCertificate>(
  {
    docNo: { type: String, required: true, unique: true },
    form: { type: String, enum: WHT_FORMS, required: true },
    dateKey: { type: String, required: true },
    payee: {
      contactId: { type: Schema.Types.ObjectId, ref: 'Contact' },
      employeeId: { type: Schema.Types.ObjectId, ref: 'Employee' },
      name: { type: String, required: true },
      taxId: { type: String },
      address: { type: String },
      entityType: { type: String, enum: ['individual', 'juristic'], required: true },
    },
    items: [
      {
        _id: false,
        row: { type: Number, required: true },
        incomeType: { type: String, required: true },
        description: { type: String, required: true },
        dateKey: { type: String, required: true },
        amount: { type: Number, required: true },
        tax: { type: Number, required: true },
      },
    ],
    totalAmount: { type: Number, required: true },
    totalTax: { type: Number, required: true },
    payerCondition: { type: Number, enum: [1, 2, 3], default: 1 },
    sourceType: { type: String, enum: ['expense', 'payroll', 'payroll_annual'], required: true },
    sourceId: { type: Schema.Types.ObjectId, required: true },
    status: { type: String, enum: ['issued', 'voided'], default: 'issued' },
    voidReason: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
);

whtCertificateSchema.index({ form: 1, dateKey: 1 });
whtCertificateSchema.index({ sourceType: 1, sourceId: 1 });

export const WhtCertificate = model<IWhtCertificate>('WhtCertificate', whtCertificateSchema);
