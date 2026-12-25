import { Schema, model, Types } from 'mongoose';

export const PEAK_POWER_RULES = ['zero', 'nonzero'] as const;
export type PeakPowerRule = (typeof PEAK_POWER_RULES)[number];

/**
 * Maps ShikkuLens SKUs onto a PEAK product code (P-code) for the daily sales
 * receipt. A SKU matches when its product is listed in productIds or its
 * product's category is in categoryIds, and it passes the power rule (contact
 * lenses: "ปกติ" = no power, "สายตา" = has power). When several mappings
 * match, the highest priority wins; on a tie, a product match beats a
 * category match.
 */
export interface IPeakItemMapping {
  _id: Types.ObjectId;
  peakCode: string;
  peakName: string;
  unit: string;
  productIds: Types.ObjectId[];
  categoryIds: Types.ObjectId[];
  power?: PeakPowerRule;
  priority: number;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const peakItemMappingSchema = new Schema<IPeakItemMapping>(
  {
    peakCode: { type: String, required: true, unique: true, trim: true, uppercase: true },
    peakName: { type: String, required: true, trim: true },
    unit: { type: String, required: true, trim: true },
    productIds: [{ type: Schema.Types.ObjectId, ref: 'Product' }],
    categoryIds: [{ type: Schema.Types.ObjectId, ref: 'Category' }],
    power: { type: String, enum: PEAK_POWER_RULES },
    priority: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);

export const PeakItemMapping = model<IPeakItemMapping>('PeakItemMapping', peakItemMappingSchema);

/** P-codes seen on the shop's real PEAK receipts (spec 2.5). Seeded without match rules: an admin attaches products/categories. */
export const DEFAULT_PEAK_ITEMS: { peakCode: string; peakName: string; unit: string; power?: PeakPowerRule }[] = [
  { peakCode: 'P00002', peakName: 'เลนส์ใส', unit: 'คู่' },
  { peakCode: 'P00003', peakName: 'Blister', unit: 'ชิ้น' },
  { peakCode: 'P00004', peakName: 'Fresh Loc', unit: 'ชิ้น' },
  { peakCode: 'P00005', peakName: 'Dreameye', unit: 'ชิ้น' },
  { peakCode: 'P00006', peakName: 'Fresh Tear', unit: 'ชิ้น' },
  { peakCode: 'P00007', peakName: 'ที่คีบ', unit: 'ชิ้น' },
  { peakCode: 'P00008', peakName: 'คอนแทคเลนส์ ปกติ', unit: 'คู่', power: 'zero' },
  { peakCode: 'P00009', peakName: 'คอนแทคเลนส์ สายตา', unit: 'คู่', power: 'nonzero' },
  { peakCode: 'P00012', peakName: 'มูเตลู', unit: 'คู่' },
  { peakCode: 'P00015', peakName: 'Pro 120', unit: 'คู่' },
  { peakCode: 'P00016', peakName: 'Nongchat', unit: 'คู่' },
  { peakCode: 'P00017', peakName: 'เครื่องล้าง', unit: 'เครื่อง' },
  { peakCode: 'P00018', peakName: 'ตลับ', unit: 'ชิ้น' },
  { peakCode: 'P00020', peakName: 'Oneday', unit: 'คู่' },
];
