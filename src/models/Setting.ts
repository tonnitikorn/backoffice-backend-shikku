import { Schema, model, Types } from 'mongoose';

/**
 * Generic key/value store for admin-tunable business-rule defaults (spec
 * Part C). Every write should go through settingsService.set() so it is
 * captured in audit_logs (per B13, item 20).
 */
export interface ISetting {
  _id: Types.ObjectId;
  key: string;
  value: unknown;
  description?: string;
  updatedBy?: Types.ObjectId;
  updatedAt: Date;
  createdAt: Date;
}

const settingSchema = new Schema<ISetting>(
  {
    key: { type: String, required: true, unique: true },
    value: { type: Schema.Types.Mixed, required: true },
    description: { type: String },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

export const Setting = model<ISetting>('Setting', settingSchema);

export const SETTING_KEYS = {
  refundPolicy: 'refund_policy',
  stockChannelDefaultMode: 'stock_channel_default_mode',
  lowStockDefaultThreshold: 'low_stock_default_threshold',
  expiryWarningDays: 'expiry_warning_days',
  deadStockDays: 'dead_stock_days',
  transferOverdueDays: 'transfer_overdue_days',
  skuGenerationCap: 'sku_generation_cap',
  skuCodeFormat: 'sku_code_format',
  promotionStackingMode: 'promotion_stacking_mode',
  purchaseAllocationMethod: 'purchase_allocation_method',
  openingFloatStandardByBranch: 'opening_float_standard_by_branch',
  permissionOverridesByRole: 'permission_overrides_by_role',
  peakBranchLabels: 'peak_branch_labels',
  accountingCompany: 'accounting_company',
  accountingBranchCodes: 'accounting_branch_codes',
  accountingTaxRules: 'accounting_tax_rules',
  accountingLockDate: 'accounting_lock_date',
} as const;

export const SETTING_DEFAULTS: Record<string, unknown> = {
  [SETTING_KEYS.refundPolicy]: {
    returnWindowDays: 7,
    allowOpenedReturn: false,
  },
  [SETTING_KEYS.stockChannelDefaultMode]: 'shared',
  [SETTING_KEYS.lowStockDefaultThreshold]: 5,
  [SETTING_KEYS.expiryWarningDays]: 90,
  [SETTING_KEYS.deadStockDays]: 90,
  [SETTING_KEYS.transferOverdueDays]: 3,
  [SETTING_KEYS.skuGenerationCap]: 500,
  [SETTING_KEYS.skuCodeFormat]: '{modelCode}-{power}',
  [SETTING_KEYS.promotionStackingMode]: 'lowest_price_no_stack',
  [SETTING_KEYS.purchaseAllocationMethod]: 'proportional_value',
  [SETTING_KEYS.openingFloatStandardByBranch]: {},
  [SETTING_KEYS.permissionOverridesByRole]: {},
  // branchId -> how the branch appears on PEAK documents, e.g. "สำนักงานใหญ่" or "สาขา"
  [SETTING_KEYS.peakBranchLabels]: {},
  // Company details printed on every accounting document.
  [SETTING_KEYS.accountingCompany]: {
    name: 'ห้างหุ้นส่วนจำกัด ชิคคุ เลนส์',
    nameEn: '',
    taxId: '0403569002515',
    address: '57/38 หมู่ที่ 14 ตำบลในเมือง อำเภอเมืองขอนแก่น จังหวัดขอนแก่น',
    phone: '',
    email: '',
    ssoEmployerNo: '',
    ssoBranchNo: '000000',
  },
  // branchId -> Revenue Department branch code ('00000' = head office).
  [SETTING_KEYS.accountingBranchCodes]: {},
  // Payroll and tax figures. Defaults follow Thai rules for 2026 (พ.ศ. 2569); the accountant must confirm them.
  [SETTING_KEYS.accountingTaxRules]: {
    vatRate: 7,
    sso: { rate: 5, minWage: 165000, maxWage: 1750000 }, // satang: wage base 1,650–17,500 → max 875/month
    pit: {
      expenseRate: 50,
      expenseCap: 10000000,
      personalAllowance: 6000000,
      // [upper bound of net income in satang (null = no limit), rate %]
      brackets: [
        [15000000, 0],
        [30000000, 5],
        [50000000, 10],
        [75000000, 15],
        [100000000, 20],
        [200000000, 25],
        [500000000, 30],
        [null, 35],
      ],
    },
    otMultiplier: 1.5,
    lateGraceMinutes: 5,
  },
  // Entries dated on or before this day (YYYY-MM-DD) are closed: nothing can be posted or reversed into them.
  [SETTING_KEYS.accountingLockDate]: '',
};
