import request from 'supertest';
import { createApp } from '../app';
import { makeBranch, makeUser } from './fixtures';
import * as shiftService from '../services/shiftService';

describe('Opening a shift off-schedule (spec B9)', () => {
  test('staff without a schedule needs an approver; preview says so', async () => {
    const branch = await makeBranch();
    const branchId = branch._id.toString();
    const { user: staff } = await makeUser('staff', [branchId]);

    const preview = await shiftService.getOpenShiftPreview(branchId, staff._id.toString());
    expect(preview).toEqual({ openingFloatExpected: 0, hasSchedule: false, needsApproval: true });

    await expect(shiftService.openShift({ branchId, userId: staff._id.toString(), openingFloat: 0 })).rejects.toMatchObject({ status: 403 });
  });

  test('a staff member cannot act as approver', async () => {
    const branch = await makeBranch();
    const branchId = branch._id.toString();
    const { user: staff } = await makeUser('staff', [branchId]);
    const { user: other } = await makeUser('staff', [branchId]);
    await expect(
      shiftService.openShift({ branchId, userId: staff._id.toString(), openingFloat: 0, approverId: other._id.toString() }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(shiftService.verifyApproverCredentials(other.email, 'Password123!', branchId)).rejects.toMatchObject({ status: 403 });
  });

  test('manager of the branch verified by password can approve; wrong password rejected', async () => {
    const branch = await makeBranch();
    const branchId = branch._id.toString();
    const { user: staff } = await makeUser('staff', [branchId]);
    const { user: manager } = await makeUser('branch_manager', [branchId]);

    await expect(shiftService.verifyApproverCredentials(manager.email, 'wrong', branchId)).rejects.toMatchObject({ status: 403 });
    const approverId = await shiftService.verifyApproverCredentials(manager.email, 'Password123!', branchId);
    const shift = await shiftService.openShift({ branchId, userId: staff._id.toString(), openingFloat: 0, approverId });
    expect(shift.openedOutsideSchedule).toBe(true);
    expect(shift.openApprovedBy?.toString()).toBe(manager._id.toString());
  });

  test('a manager of another branch cannot approve', async () => {
    const branch = await makeBranch();
    const otherBranch = await makeBranch();
    const { user: manager } = await makeUser('branch_manager', [otherBranch._id.toString()]);
    await expect(shiftService.verifyApproverCredentials(manager.email, 'Password123!', branch._id.toString())).rejects.toMatchObject({
      status: 403,
    });
  });

  test('admin / branch manager self-approve without a schedule', async () => {
    const branch = await makeBranch();
    const branchId = branch._id.toString();
    const { user: manager } = await makeUser('branch_manager', [branchId]);
    expect((await shiftService.getOpenShiftPreview(branchId, manager._id.toString())).needsApproval).toBe(false);
    const shift = await shiftService.openShift({ branchId, userId: manager._id.toString(), openingFloat: 0 });
    expect(shift.openApprovedBy?.toString()).toBe(manager._id.toString());
  });

  test('staff hold one branch at a time: no second shift elsewhere until the first is closed', async () => {
    const [a, b] = [(await makeBranch())._id.toString(), (await makeBranch())._id.toString()];
    const { user: staff, token } = await makeUser('staff', [a, b]);
    const { user: admin } = await makeUser('admin');
    const open = (branchId: string, userId: string) => shiftService.openShift({ branchId, userId, openingFloat: 0, approverId: admin._id.toString() });
    const mine = () => request(createApp()).get('/api/shifts/sessions/mine').set('Authorization', `Bearer ${token}`);

    expect((await mine()).body.item).toBeNull();
    const shift = await open(a, staff._id.toString());
    expect((await mine()).body.item).toEqual({ _id: shift._id.toString(), branchId: a });
    await expect(open(b, staff._id.toString())).rejects.toMatchObject({ status: 409 });

    shift.status = 'pending_review';
    await shift.save();
    expect((await mine()).body.item).toBeNull();
    await open(b, staff._id.toString());

    // The owner may have drawers open at several branches.
    const [c, d] = [(await makeBranch())._id.toString(), (await makeBranch())._id.toString()];
    await open(c, admin._id.toString());
    await open(d, admin._id.toString());
  });

  test('float different from expected requires a non-blank reason', async () => {
    const branch = await makeBranch();
    const branchId = branch._id.toString();
    const { user: admin } = await makeUser('admin');
    await expect(
      shiftService.openShift({ branchId, userId: admin._id.toString(), openingFloat: 5000, openingFloatVarianceReason: '  ' }),
    ).rejects.toMatchObject({ status: 400 });
    const shift = await shiftService.openShift({ branchId, userId: admin._id.toString(), openingFloat: 5000, openingFloatVarianceReason: 'นับได้ 50' });
    expect(shift.openingFloatVarianceReason).toBe('นับได้ 50');
  });
});
