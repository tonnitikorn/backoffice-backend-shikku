import request from 'supertest';
import { createApp } from '../app';
import { makeBranch, makeUser } from './fixtures';
import * as shiftService from '../services/shiftService';

describe('Opening a shift', () => {
  test('staff can open a shift without a schedule or approval; it is only flagged', async () => {
    const branchId = (await makeBranch())._id.toString();
    const { token } = await makeUser('staff', [branchId]);
    const api = request(createApp());
    const auth = { Authorization: `Bearer ${token}` };

    const preview = await api.get('/api/shifts/sessions/open-preview').query({ branchId }).set(auth);
    expect(preview.body).toEqual({ openingFloatExpected: 0 });

    const res = await api.post('/api/shifts/sessions/open').set(auth).send({ branchId, openingFloat: 0 });
    expect(res.status).toBe(201);
    expect(res.body.item).toMatchObject({ status: 'open', openedOutsideSchedule: true });
    expect(res.body.item.openApprovedBy).toBeUndefined();
  });

  test('staff still cannot open a shift at a branch they do not belong to', async () => {
    const [own, other] = [(await makeBranch())._id.toString(), (await makeBranch())._id.toString()];
    const { token } = await makeUser('staff', [own]);
    const res = await request(createApp()).post('/api/shifts/sessions/open').set('Authorization', `Bearer ${token}`).send({ branchId: other, openingFloat: 0 });
    expect(res.status).toBe(403);
  });

  test('staff hold one branch at a time: no second shift elsewhere until the first is closed', async () => {
    const [a, b] = [(await makeBranch())._id.toString(), (await makeBranch())._id.toString()];
    const { user: staff, token } = await makeUser('staff', [a, b]);
    const { user: admin } = await makeUser('admin');
    const open = (branchId: string, userId: string) => shiftService.openShift({ branchId, userId, openingFloat: 0 });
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
