import { makeBranch, makeUser, makeSkuWithStock } from './fixtures';
import * as shiftService from '../services/shiftService';
import * as saleService from '../services/saleService';
import * as reportService from '../services/reportService';
import { SaleItem } from '../models/SaleItem';
import { Sale } from '../models/Sale';
import { InventoryTransaction } from '../models/InventoryTransaction';

const range = () => ({ from: new Date(Date.now() - 86400000), to: new Date(Date.now() + 86400000) });

async function sellTwo() {
  const branch = await makeBranch();
  const branchId = branch._id.toString();
  const { user: admin } = await makeUser('admin');
  const { sku } = await makeSkuWithStock(branchId, { qty: 20, price: 10000 });
  const shift = await shiftService.openShift({ branchId, userId: admin._id.toString(), openingFloat: 100000, openingFloatVarianceReason: 'test', approverId: admin._id.toString() });
  await saleService.createSale({
    branchId,
    shiftSessionId: shift._id.toString(),
    items: [{ skuId: sku._id.toString(), qty: 2 }],
    payments: [{ method: 'cash', amount: 20000 }],
    idempotencyKey: `report-${branchId}`,
    soldBy: admin._id.toString(),
  });
  return { branchId, sku };
}

describe('Report figures', () => {
  test('profit subtracts a line discount once', async () => {
    const { branchId } = await sellTwo();
    // Same shape as a price override: 200.00 worth of goods sold for 150.00.
    const sale = await Sale.findOneAndUpdate({ branchId }, { discountTotal: 5000, netTotal: 15000 });
    await SaleItem.updateOne({ saleId: sale!._id }, { lineTotal: 15000, unitCostAtSale: 3000 });

    const profit = await reportService.getProfitReport({ branchId, ...range() });
    expect(profit).toMatchObject({ revenue: 20000, discountTotal: 5000, cogs: 6000, grossProfit: 9000, netProfit: 9000 });
  });

  test('dead stock skips recently sold items and returns product names', async () => {
    const { branchId, sku } = await sellTwo();
    const { sku: unsold } = await makeSkuWithStock(branchId, { qty: 5, price: 10000 });

    const items = await reportService.getDeadStockReport(branchId);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ qtyOnHand: 5, daysSinceLastSale: null });
    const reported = items[0].sku as unknown as { _id: unknown; productId: { name: string } };
    expect(String(reported._id)).toBe(unsold._id.toString());
    expect(reported.productId.name).toBeTruthy();

    const old = new Date(Date.now() - 400 * 86400000);
    await InventoryTransaction.collection.updateMany({ skuId: sku._id, type: 'sale_out' }, { $set: { createdAt: old } });
    const later = await reportService.getDeadStockReport(branchId);
    expect(later.find((i) => i.daysSinceLastSale !== null)?.daysSinceLastSale).toBe(400);
  });

  test('sales by hour uses Thai time', async () => {
    const { branchId } = await sellTwo();
    const at = new Date('2026-11-10T08:30:00Z'); // 15:30 in Bangkok
    await Sale.collection.updateMany({}, { $set: { createdAt: at } });
    const rows = await reportService.getSalesByTimeReport({ branchId, from: new Date('2026-11-10'), to: new Date('2026-11-11'), granularity: 'hour' });
    expect(rows.map((r) => r._id.bucket)).toEqual([15]);
  });
});
