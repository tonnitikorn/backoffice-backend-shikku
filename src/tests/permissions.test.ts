import request from 'supertest';
import { createApp } from '../app';
import { Expense } from '../models/Expense';
import { ShiftSession } from '../models/ShiftSession';
import { EXPENSE_CATEGORIES } from '../config/constants';
import { makeBranch, makeUser, makeSkuWithStock } from './fixtures';

const app = createApp();

describe('RBAC enforcement (spec B3)', () => {
  test('staff never receives the cost field for a SKU', async () => {
    const branch = await makeBranch();
    const { token } = await makeUser('staff', [branch._id.toString()]);
    const { sku } = await makeSkuWithStock(branch._id.toString());

    const res = await request(app)
      .get('/api/products/skus/search')
      .query({ branchId: branch._id.toString(), q: sku.skuCode })
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).not.toHaveProperty('cost');
  });

  test('admin does receive the cost field', async () => {
    const branch = await makeBranch();
    const { token } = await makeUser('admin');
    const { product } = await makeSkuWithStock(branch._id.toString());

    const res = await request(app).get(`/api/products/${product._id}`).set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.skus[0]).toHaveProperty('cost');
  });

  test('staff cannot act on a branch they are not assigned to', async () => {
    const ownBranch = await makeBranch();
    const otherBranch = await makeBranch();
    const { token } = await makeUser('staff', [ownBranch._id.toString()]);
    const { sku } = await makeSkuWithStock(otherBranch._id.toString());

    const res = await request(app)
      .post('/api/stock/write-off')
      .set('Authorization', `Bearer ${token}`)
      .send({ branchId: otherBranch._id.toString(), skuId: sku._id.toString(), qty: 1, type: 'damage_out', reason: 'test' });

    expect(res.status).toBe(403);
  });

  test('staff are limited to the POS, shift, refund and customer APIs', async () => {
    const branch = await makeBranch();
    const branchId = branch._id.toString();
    const { token } = await makeUser('staff', [branchId]);
    const get = (path: string) => request(app).get(`/api${path}`).query({ branchId }).set('Authorization', `Bearer ${token}`);

    for (const path of ['/auth/me', '/branches', '/products/pos/catalog', '/shifts/sessions/current', '/shifts/sessions/open-preview', '/refunds', '/customers', '/member-levels']) {
      expect([path, (await get(path)).status]).toEqual([path, 200]);
    }
    for (const path of ['/dashboard', '/reports/sales', '/purchases', '/Purchases/', '/suppliers', '/expenses', '/products', '/stock/current', '/stock/ledger', '/settings', '/users', '/orders', '/transfers', '/audit-logs', '/accounting/settings']) {
      expect([path, (await get(path)).status]).toEqual([path, 403]);
    }
  });

  test('non-admins cannot read another branch, by query or by document id', async () => {
    const own = await makeBranch();
    const other = await makeBranch();
    const { user: admin } = await makeUser('admin');
    const { token: manager } = await makeUser('branch_manager', [own._id.toString()]);
    const { token: staff } = await makeUser('staff', [own._id.toString()]);
    const get = (token: string, path: string) => request(app).get(`/api${path}`).set('Authorization', `Bearer ${token}`);
    const otherId = other._id.toString();

    expect((await get(staff, `/products/pos/catalog?branchId=${otherId}`)).status).toBe(403);
    expect((await get(staff, `/shifts/sessions/current?branchId=${otherId}`)).status).toBe(403);
    for (const path of ['/purchases', '/expenses', '/reports/sales', '/dashboard', '/stock/current', '/refunds']) {
      expect([path, (await get(manager, `${path}?branchId=${otherId}`)).status]).toEqual([path, 403]);
      expect([path, (await get(manager, `${path}?branchId=${own._id}`)).status]).toEqual([path, 200]);
    }
    expect((await get(manager, '/purchases')).status).toBe(400);
    expect((await get(manager, '/purchases?branchId[$ne]=x')).status).toBe(403);

    const expense = await Expense.create({ branchId: other._id, date: new Date(), category: EXPENSE_CATEGORIES[0], description: 'x', amount: 100, recordedBy: admin._id });
    expect((await get(manager, `/expenses/${expense._id}`)).status).toBe(403);

    const shift = await ShiftSession.create({ branchId: other._id, userId: admin._id, openingFloat: 0, openingFloatExpected: 0, openedAt: new Date(), status: 'open' });
    expect((await get(staff, `/shifts/sessions/${shift._id}/expected-totals`)).status).toBe(403);
    const close = await request(app)
      .post(`/api/shifts/sessions/${shift._id}/close`)
      .set('Authorization', `Bearer ${staff}`)
      .send({ closingCashCounted: 0, closingTransferCounted: 0, carryForwardFloat: 0, cashHandedIn: 0 });
    expect(close.status).toBe(403);
  });

  test('staff cannot view the profit report at all', async () => {
    const branch = await makeBranch();
    const { token } = await makeUser('staff', [branch._id.toString()]);

    const res = await request(app).get('/api/reports/profit').query({ branchId: branch._id.toString() }).set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
  });
});
