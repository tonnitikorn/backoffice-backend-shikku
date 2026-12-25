import { Schema, model, Types } from 'mongoose';
import { SHIFT_SESSION_STATUSES, ShiftSessionStatus } from '../config/constants';

export interface IShiftSession {
  _id: Types.ObjectId;
  branchId: Types.ObjectId;
  userId: Types.ObjectId; // opener; owns the cash variance (spec B9)
  scheduleId?: Types.ObjectId;
  shiftDefinitionId?: Types.ObjectId;
  openedAt: Date;
  openingFloat: number; // satang, counted at open
  openingFloatExpected: number;
  openingFloatVarianceReason?: string;
  openedOutsideSchedule: boolean;
  openApprovedBy?: Types.ObjectId; // only on shifts opened while off-schedule opens still needed approval

  /** Opened at the wrong branch: waiting for a manager/owner to approve the move. Nothing is sold meanwhile. */
  branchChange?: { toBranchId: Types.ObjectId; reason?: string; requestedBy: Types.ObjectId; requestedAt: Date };

  closedAt?: Date;
  status: ShiftSessionStatus;

  systemCashExpected?: number;
  systemTransferExpected?: number;
  closingCashCounted?: number;
  closingTransferCounted?: number;
  cashVariance?: number;
  varianceReason?: string;
  carryForwardFloat?: number;
  cashHandedIn?: number;

  approvedBy?: Types.ObjectId;
  approvedAt?: Date;
  rejectedReason?: string;

  reopenedBy?: Types.ObjectId;
  reopenedAt?: Date;

  /** Last time a bill was voided/edited after the shift closed; expected totals and variance were recomputed then. */
  billsEditedAfterCloseAt?: Date;

  createdAt: Date;
  updatedAt: Date;
}

const shiftSessionSchema = new Schema<IShiftSession>(
  {
    branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    scheduleId: { type: Schema.Types.ObjectId, ref: 'ShiftSchedule' },
    shiftDefinitionId: { type: Schema.Types.ObjectId, ref: 'ShiftDefinition' },
    openedAt: { type: Date, required: true },
    openingFloat: { type: Number, required: true },
    openingFloatExpected: { type: Number, required: true },
    openingFloatVarianceReason: { type: String },
    openedOutsideSchedule: { type: Boolean, default: false },
    openApprovedBy: { type: Schema.Types.ObjectId, ref: 'User' },

    branchChange: {
      type: new Schema(
        {
          toBranchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
          reason: { type: String },
          requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          requestedAt: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: undefined,
    },

    closedAt: { type: Date },
    status: { type: String, enum: SHIFT_SESSION_STATUSES, default: 'open' },

    systemCashExpected: { type: Number },
    systemTransferExpected: { type: Number },
    closingCashCounted: { type: Number },
    closingTransferCounted: { type: Number },
    cashVariance: { type: Number },
    varianceReason: { type: String },
    carryForwardFloat: { type: Number },
    cashHandedIn: { type: Number },

    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: { type: Date },
    rejectedReason: { type: String },

    reopenedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reopenedAt: { type: Date },
    billsEditedAfterCloseAt: { type: Date },
  },
  { timestamps: true },
);

shiftSessionSchema.index({ branchId: 1, status: 1 });
shiftSessionSchema.index({ userId: 1, status: 1 });

export const ShiftSession = model<IShiftSession>('ShiftSession', shiftSessionSchema);
