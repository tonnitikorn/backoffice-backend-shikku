import request from 'supertest';
import { createApp } from '../app';
import * as shiftService from '../services/shiftService';
import * as saleService from '../services/saleService';
import { makeBranch, makeUser, makeSkuWithStock } from './fixtures';

const app = createApp();

describe('Approved shift report (owner only)', () => {
  test('shows approved shifts with takings and cash variance to admins, and to nobody else', async () => {
    const branch = await makeBranch();
    const branchId = branch._id.toString();
    const { user: admin, token: adminToken } = await makeUser('admin');
    const { token: managerToken } = await makeUser('branch_manager', [branchId]);
    const { token: staffToken } = await makeUser('staff', [branchId]);
    const { sku } = await makeSkuWithStock(branchId, { qty: 10, price: 10000 });
    const adminId = admin._id.toString();

    const shift = await shiftService.openShift({ branchId, userId: adminId, openingFloat: 0 });
    const shiftId = shift._id.toString();
    const sell = (channel: 'store' | 'online', method: 'cash' | 'online') =>
      saleService.createSale({
        branchId,
        shiftSessionId: shiftId,
        channel,
        items: [{ skuId: sku._id.toString(), qty: 1 }],
        payments: [{ method, amount: 10000 }],
        idempotencyKey: `approved-report-${channel}`,
        soldBy: adminId,
      });
    await sell('store', 'cash');
    await sell('online', 'online');

    const get = (token: string, path: string, query: Record<string, string> = {}) =>
      request(app).get(`/api/shifts/sessions${path}`).query(query).set('Authorization', `Bearer ${token}`);
    const range = { branchId, from: new Date(Date.now() - 3600_000).toISOString(), to: new Date(Date.now() + 3600_000).toISOString() };

    await shiftService.closeShift({ shiftSessionId: shiftId, userId: adminId, closingCashCounted: 9000, closingTransferCounted: 0, varianceReason: 'ขาด 10 บาท', carryForwardFloat: 0, cashHandedIn: 9000 });
    expect((await get(adminToken, '/approved', range)).body.rows).toHaveLength(0); // not approved yet
    expect((await get(staffToken, `/${shiftId}/summary`)).status).toBe(200);

    await shiftService.approveShiftClose(shiftId, adminId);
    const res = await get(adminToken, '/approved', range);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ shiftCount: 1, billCount: 2, netTotal: 20000, cashShort: -1000, cashOver: 0, varianceCount: 1 });
    expect(res.body.rows[0]).toMatchObject({ store: 10000, grab: 0, online: 10000, cashExpected: 10000, cashCounted: 9000, cashVariance: -1000, approvedByName: admin.name });

    expect((await get(managerToken, '/approved', range)).status).toBe(403);
    expect((await get(staffToken, '/approved', range)).status).toBe(403);
    expect((await get(managerToken, '', { branchId, status: 'approved' })).status).toBe(403);
    expect((await get(managerToken, '', { branchId })).body.items).toHaveLength(0);
    expect((await get(staffToken, `/${shiftId}/summary`)).status).toBe(403);
    expect((await get(staffToken, `/${shiftId}/sold-items`)).status).toBe(403);
  }, 90_000);
});
