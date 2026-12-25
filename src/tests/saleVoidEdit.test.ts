import { makeBranch, makeUser, makeSkuWithStock } from './fixtures';
import * as shiftService from '../services/shiftService';
import * as saleService from '../services/saleService';
import { getQtyOnHand } from '../services/inventoryService';
import { Sale } from '../models/Sale';
import { ShiftSession } from '../models/ShiftSession';
import { AuditLog } from '../models/AuditLog';

const actorOf = (u: { _id: unknown; role: string; branchIds: unknown[] }) => ({
  id: String(u._id),
  role: u.role as 'admin' | 'branch_manager' | 'staff',
  branchIds: u.branchIds.map(String),
});

async function setup() {
  const branch = await makeBranch();
  const branchId = branch._id.toString();
  const { user: staff } = await makeUser('staff', [branchId]);
  const { user: manager } = await makeUser('branch_manager', [branchId]);
  const { sku } = await makeSkuWithStock(branchId, { qty: 10, price: 10000 });
  const { sku: sku2 } = await makeSkuWithStock(branchId, { qty: 10, price: 5000 });
  const shift = await shiftService.openShift({ branchId, userId: manager._id.toString(), openingFloat: 0 });
  const shiftId = shift._id.toString();
  const sale = await saleService.createSale({
    branchId,
    shiftSessionId: shiftId,
    items: [{ skuId: sku._id.toString(), qty: 2 }],
    payments: [{ method: 'cash', amount: 20000 }],
    idempotencyKey: `s-${branchId}`,
    soldBy: staff._id.toString(),
  });
  return { branchId, staff, manager, sku, sku2, shiftId, sale };
}

describe('Void / edit a bill', () => {
  test('void puts stock back, drops the bill from shift totals, and cannot run twice', async () => {
    const { branchId, staff, sku, shiftId, sale } = await setup();
    expect(await getQtyOnHand(branchId, sku._id)).toBe(8);

    await saleService.voidSale({ saleId: sale._id.toString(), actor: actorOf(staff), reason: 'กดผิด' });
    expect(await getQtyOnHand(branchId, sku._id)).toBe(10);
    const voided = await Sale.findById(sale._id);
    expect(voided).toMatchObject({ status: 'voided', voidReason: 'กดผิด' });
    expect((await shiftService.computeShiftExpectedTotals(shiftId)).cashSales).toBe(0);
    expect((await shiftService.getShiftSoldItems(shiftId)).totals.saleCount).toBe(0);
    expect(await AuditLog.exists({ action: 'sale.void', entityId: sale._id.toString() })).toBeTruthy();

    await expect(saleService.voidSale({ saleId: sale._id.toString(), actor: actorOf(staff), reason: 'again' })).rejects.toMatchObject({ status: 409 });
  });

  test('reason is required; staff of another branch is refused', async () => {
    const { sale } = await setup();
    const other = await makeBranch();
    const { user: outsider } = await makeUser('staff', [other._id.toString()]);
    const { user: admin } = await makeUser('admin');
    await expect(saleService.voidSale({ saleId: sale._id.toString(), actor: actorOf(admin), reason: '  ' })).rejects.toMatchObject({ status: 400 });
    await expect(saleService.voidSale({ saleId: sale._id.toString(), actor: actorOf(outsider), reason: 'x' })).rejects.toMatchObject({ status: 403 });
  });

  test('edit issues a replacement with the same shift/seller/time and correct stock', async () => {
    const { branchId, staff, sku, sku2, shiftId, sale } = await setup();
    const replacement = await saleService.editSale({
      saleId: sale._id.toString(),
      actor: actorOf(staff),
      reason: 'ลูกค้าเปลี่ยนสินค้า',
      channel: 'grab',
      items: [
        { skuId: sku._id.toString(), qty: 1 },
        { skuId: sku2._id.toString(), qty: 3 },
      ],
      payments: [{ method: 'platform', amount: 25000 }],
    });

    expect(replacement.netTotal).toBe(25000);
    expect(replacement.shiftSessionId.toString()).toBe(shiftId);
    expect(replacement.soldBy.toString()).toBe(staff._id.toString());
    expect(replacement.createdAt.getTime()).toBe(sale.createdAt.getTime());
    expect(replacement.replacesSaleId?.toString()).toBe(sale._id.toString());
    expect(await Sale.findById(sale._id)).toMatchObject({ status: 'voided', replacedBySaleId: replacement._id });
    expect(await getQtyOnHand(branchId, sku._id)).toBe(9);
    expect(await getQtyOnHand(branchId, sku2._id)).toBe(7);

    const sold = await shiftService.getShiftSoldItems(shiftId);
    expect(sold.totals).toMatchObject({ saleCount: 1, byBucket: { store: 0, grab: 25000, online: 0 } });
    expect(sold.bills[0]).toMatchObject({ saleId: replacement._id.toString(), edited: true });
  });

  test('edit rejects payments that do not match the new total and leaves the bill untouched', async () => {
    const { branchId, staff, sku, sale } = await setup();
    await expect(
      saleService.editSale({
        saleId: sale._id.toString(),
        actor: actorOf(staff),
        reason: 'x',
        channel: 'store',
        items: [{ skuId: sku._id.toString(), qty: 3 }],
        payments: [{ method: 'cash', amount: 20000 }],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect((await Sale.findById(sale._id))!.status).toBe('completed');
    expect(await getQtyOnHand(branchId, sku._id)).toBe(8);
  });

  test('closed shift: staff refused, manager allowed and the cash variance is recomputed', async () => {
    const { staff, manager, shiftId, sale } = await setup();
    await shiftService.closeShift({
      shiftSessionId: shiftId,
      userId: manager._id.toString(),
      closingCashCounted: 20000,
      closingTransferCounted: 0,
      carryForwardFloat: 0,
      cashHandedIn: 20000,
    });
    expect((await ShiftSession.findById(shiftId))!.cashVariance).toBe(0);

    await expect(saleService.voidSale({ saleId: sale._id.toString(), actor: actorOf(staff), reason: 'x' })).rejects.toMatchObject({ status: 403 });

    await saleService.voidSale({ saleId: sale._id.toString(), actor: actorOf(manager), reason: 'บิลซ้ำ' });
    const shift = (await ShiftSession.findById(shiftId))!;
    expect(shift.systemCashExpected).toBe(0);
    expect(shift.cashVariance).toBe(20000);
    expect(shift.billsEditedAfterCloseAt).toBeInstanceOf(Date);
  });
});
