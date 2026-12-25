import { Types } from 'mongoose';
import { Branch } from '../models/Branch';
import { CashMovement } from '../models/CashMovement';
import { Order } from '../models/Order';
import { Refund } from '../models/Refund';
import { Sale } from '../models/Sale';
import { IShiftSession, ShiftSession } from '../models/ShiftSession';
import { ShiftStockCount } from '../models/ShiftStockCount';
import { withTransactionRetry } from '../config/db';
import { ApiError } from '../utils/ApiError';
import { recordAudit } from './auditService';
import { notify } from './notificationService';
import { expectedOpeningFloat, findTodaysSchedule } from './shiftService';
import { getActiveGroups, getSystemQtyByGroup } from './stockCountService';

/**
 * A shift opened at the wrong branch. Staff ask, a manager/owner approves, and the shift moves.
 * Only an empty shift can move: bills have already cut the wrong branch's stock, so they must be voided first.
 */

async function loadOpenShift(shiftSessionId: string) {
  const shift = await ShiftSession.findById(shiftSessionId);
  if (!shift) throw ApiError.notFound('ไม่พบกะ');
  if (shift.status !== 'open') throw ApiError.conflict('เปลี่ยนสาขาได้เฉพาะกะที่เปิดอยู่');
  return shift;
}

async function assertCanMove(shift: IShiftSession, toBranchId: string) {
  if (shift.branchId.toString() === toBranchId) throw ApiError.badRequest('กะนี้อยู่สาขานี้อยู่แล้ว');
  const inShift = { shiftSessionId: shift._id };
  const [branch, taken, sale, order, refund, cash] = await Promise.all([
    Branch.findOne({ _id: toBranchId, active: true }, { name: 1 }),
    ShiftSession.exists({ branchId: toBranchId, status: 'open' }),
    Sale.exists({ ...inShift, status: 'completed' }),
    Order.exists({ ...inShift, orderStatus: { $ne: 'cancelled' } }),
    Refund.exists(inShift),
    CashMovement.exists(inShift),
  ]);
  if (!branch) throw ApiError.badRequest('ไม่พบสาขาที่เลือก');
  if (taken) throw ApiError.conflict(`${branch.name} มีกะที่เปิดอยู่แล้ว`);
  if (sale || order) throw ApiError.conflict('กะนี้มีบิลขายแล้ว ต้องยกเลิกบิลในกะนี้ก่อนจึงจะเปลี่ยนสาขาได้');
  if (refund || cash) throw ApiError.conflict('กะนี้มีรายการคืนสินค้าหรือเงินเข้า/ออกแล้ว เปลี่ยนสาขาไม่ได้ ให้ปิดกะนี้แล้วเปิดใหม่ที่สาขาที่ถูกต้อง');
  return branch;
}

async function moveShift(shift: IShiftSession, toBranchId: string, userId: string) {
  await assertCanMove(shift, toBranchId);
  const from = shift.branchId.toString();
  const [fromBranch, expected, schedule, groups] = await Promise.all([
    Branch.findById(from, { name: 1 }),
    expectedOpeningFloat(toBranchId),
    findTodaysSchedule(toBranchId, shift.userId.toString()),
    getActiveGroups(),
  ]);
  const systemQty = await getSystemQtyByGroup(toBranchId, groups);

  return withTransactionRetry(async (session) => {
    const moved = await ShiftSession.findOneAndUpdate(
      { _id: shift._id, status: 'open', branchId: from },
      {
        $set: {
          branchId: toBranchId,
          openingFloatExpected: expected,
          openedOutsideSchedule: !schedule,
          ...(schedule ? { scheduleId: schedule._id, shiftDefinitionId: schedule.shiftDefinitionId } : {}),
          // The counted money is the same; only what it is compared with changed.
          ...(shift.openingFloat !== expected && !shift.openingFloatVarianceReason ? { openingFloatVarianceReason: `ย้ายกะมาจาก${fromBranch?.name ?? 'สาขาอื่น'}` } : {}),
        },
        $unset: { branchChange: 1, ...(schedule ? {} : { scheduleId: 1, shiftDefinitionId: 1 }) },
      },
      { new: true, session },
    );
    if (!moved) throw ApiError.conflict('กะนี้เปลี่ยนไปแล้ว กรุณารีเฟรช');

    // A count already made was of the shelves the staff stood in front of: keep it, compare it with the right branch.
    for (const count of await ShiftStockCount.find({ shiftSessionId: shift._id }).session(session)) {
      count.branchId = new Types.ObjectId(toBranchId);
      for (const line of count.lines) line.systemQty = systemQty.get(line.groupId.toString()) ?? 0;
      await count.save({ session });
    }
    await recordAudit(
      { userId, branchId: toBranchId, action: 'shift.branch_change', entityType: 'ShiftSession', entityId: shift._id.toString(), before: { branchId: from, request: shift.branchChange }, after: { branchId: toBranchId } },
      session,
    );
    return moved;
  });
}

/** `canApprove` (manager/owner): the shift moves at once. Otherwise the request waits for one of them. */
export async function requestBranchChange(input: { shiftSessionId: string; toBranchId: string; reason?: string; userId: string; canApprove: boolean }) {
  const shift = await loadOpenShift(input.shiftSessionId);
  if (input.canApprove) return { applied: true, item: await moveShift(shift, input.toBranchId, input.userId) };

  if (shift.userId.toString() !== input.userId) throw ApiError.forbidden('เฉพาะคนที่เปิดกะนี้ที่ขอเปลี่ยนสาขาได้');
  const branch = await assertCanMove(shift, input.toBranchId);
  shift.branchChange = { toBranchId: branch._id, reason: input.reason, requestedBy: new Types.ObjectId(input.userId), requestedAt: new Date() };
  await shift.save();
  await recordAudit({ userId: input.userId, branchId: shift.branchId, action: 'shift.branch_change_request', entityType: 'ShiftSession', entityId: shift._id.toString(), after: shift.branchChange });
  await notify({
    type: 'shift_branch_change_requested',
    role: 'admin',
    payload: { shiftSessionId: shift._id.toString(), fromBranchId: shift.branchId.toString(), toBranchId: input.toBranchId },
    lineText: `มีคำขอเปลี่ยนสาขาของกะ ไปที่ ${branch.name} รออนุมัติ`,
  });
  return { applied: false, item: shift };
}

export async function approveBranchChange(shiftSessionId: string, userId: string) {
  const shift = await loadOpenShift(shiftSessionId);
  if (!shift.branchChange) throw ApiError.conflict('ไม่มีคำขอเปลี่ยนสาขาของกะนี้แล้ว');
  return moveShift(shift, shift.branchChange.toBranchId.toString(), userId);
}

/** Withdrawn by the staff member or turned down by a manager: the shift stays where it is and can sell again. */
export async function clearBranchChange(shiftSessionId: string, userId: string) {
  const shift = await loadOpenShift(shiftSessionId);
  if (!shift.branchChange) return shift;
  const before = shift.branchChange;
  shift.branchChange = undefined;
  await shift.save();
  await recordAudit({ userId, branchId: shift.branchId, action: 'shift.branch_change_clear', entityType: 'ShiftSession', entityId: shiftSessionId, before });
  return shift;
}

/** Requests waiting for a decision. `branchIds` limits a manager to moves between their own branches. */
export async function listBranchChanges(branchIds?: string[]) {
  return ShiftSession.find({
    status: 'open',
    branchChange: { $exists: true },
    ...(branchIds ? { branchId: { $in: branchIds }, 'branchChange.toBranchId': { $in: branchIds } } : {}),
  })
    .sort({ 'branchChange.requestedAt': 1 })
    .populate('userId', 'name')
    .populate('branchId', 'name')
    .populate('branchChange.toBranchId', 'name');
}
