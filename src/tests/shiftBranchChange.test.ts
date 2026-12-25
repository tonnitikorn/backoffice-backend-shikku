import request from 'supertest';
import { createApp } from '../app';
import { ShiftSession } from '../models/ShiftSession';
import { ShiftStockCount } from '../models/ShiftStockCount';
import { makeBranch, makeSkuWithStock, makeUser } from './fixtures';

const app = createApp();

async function setup() {
  const [a, b] = [(await makeBranch())._id.toString(), (await makeBranch())._id.toString()];
  const staff = await makeUser('staff', [a, b]);
  const admin = await makeUser('admin');
  const call = (who: { token: string }, method: 'get' | 'post' | 'delete', path: string, body?: object) =>
    request(app)[method](`/api${path}`).set('Authorization', `Bearer ${who.token}`).send(body);
  const id = (await call(staff, 'post', '/shifts/sessions/open', { branchId: a, openingFloat: 0 })).body.item._id as string;
  const sell = async (branchId: string) => {
    const { sku } = await makeSkuWithStock(branchId, { price: 9900 });
    return call(staff, 'post', '/sales', {
      branchId,
      shiftSessionId: id,
      channel: 'store',
      items: [{ skuId: sku._id.toString(), qty: 1 }],
      payments: [{ method: 'cash', amount: 9900 }],
      idempotencyKey: `${id}-${branchId}-${Math.random()}`,
    });
  };
  return { a, b, staff, admin, call, id, sell, path: `/shifts/sessions/${id}/branch-change` };
}

describe('Shift opened at the wrong branch', () => {
  test('staff ask, selling stops, the owner approves and the shift moves with its stock count', async () => {
    const { a, b, staff, admin, call, id, sell, path } = await setup();
    await ShiftStockCount.create({ shiftSessionId: id, branchId: a, phase: 'open', lines: [], countedBy: staff.user._id, countedAt: new Date() });

    const asked = await call(staff, 'post', path, { toBranchId: b, reason: 'กดผิด' });
    expect(asked.status).toBe(200);
    expect(asked.body.applied).toBe(false);
    expect((await call(staff, 'get', path)).body).toEqual({ branchId: a, pending: true });
    expect((await sell(a)).status).toBe(409);

    expect((await call(staff, 'post', `${path}/approve`)).status).toBe(403);
    expect((await call(staff, 'get', '/shifts/sessions/branch-changes')).status).toBe(403);
    const list = (await call(admin, 'get', '/shifts/sessions/branch-changes')).body.items.filter((s: { _id: string }) => s._id === id);
    expect(list).toHaveLength(1);
    expect(list[0].branchChange.toBranchId._id).toBe(b);

    expect((await call(admin, 'post', `${path}/approve`)).status).toBe(200);
    expect((await call(staff, 'get', path)).body).toEqual({ branchId: b, pending: false });
    expect((await call(staff, 'get', '/shifts/sessions/mine')).body.item.branchId).toBe(b);
    expect((await ShiftStockCount.findOne({ shiftSessionId: id }))!.branchId.toString()).toBe(b);
    expect((await sell(b)).status).toBe(201);
  });

  test('a withdrawn or refused request leaves the shift where it was, able to sell', async () => {
    const { a, b, staff, admin, call, sell, path } = await setup();
    await call(staff, 'post', path, { toBranchId: b });
    expect((await call(admin, 'delete', path)).status).toBe(200);
    expect((await call(staff, 'get', path)).body).toEqual({ branchId: a, pending: false });
    expect((await call(admin, 'post', `${path}/approve`)).status).toBe(409);
    expect((await sell(a)).status).toBe(201);
  });

  test('refused when the shift has bills, the target is busy, or the branch is not the caller\'s', async () => {
    const { b, staff, call, sell, a, path } = await setup();
    const elsewhere = (await makeBranch())._id.toString();
    expect((await call(staff, 'post', path, { toBranchId: elsewhere })).status).toBe(403);
    expect((await call(staff, 'post', path, { toBranchId: a })).status).toBe(400);

    const colleague = await makeUser('staff', [a, b]);
    expect((await call(colleague, 'post', path, { toBranchId: b })).status).toBe(403);
    const other = await call(colleague, 'post', '/shifts/sessions/open', { branchId: b, openingFloat: 0 });
    expect((await call(staff, 'post', path, { toBranchId: b })).status).toBe(409);
    await ShiftSession.updateOne({ _id: other.body.item._id }, { status: 'pending_review' });

    expect((await sell(a)).status).toBe(201);
    expect((await call(staff, 'post', path, { toBranchId: b })).status).toBe(409);
  });

  test('the owner moves a shift at once', async () => {
    const { b, admin, call, path } = await setup();
    const res = await call(admin, 'post', path, { toBranchId: b });
    expect(res.body.applied).toBe(true);
    expect(res.body.item.branchId).toBe(b);
  });
});
