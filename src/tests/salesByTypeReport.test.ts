import { makeBranch, makeUser, makeSkuWithStock } from './fixtures';
import * as shiftService from '../services/shiftService';
import * as saleService from '../services/saleService';
import { getSalesByTypeReport } from '../services/reportService';
import { Product } from '../models/Product';
import { ProductSku } from '../models/ProductSku';
import { Promotion } from '../models/Promotion';
import { Sale } from '../models/Sale';
import { StockCountGroup } from '../models/StockCountGroup';

describe('Daily sales by product type', () => {
  test('splits each day by stock-sheet group, keeps gifts apart, and adds up to the net total', async () => {
    const branchId = (await makeBranch())._id.toString();
    const { user: admin } = await makeUser('admin');
    const userId = admin._id.toString();
    const plano = await makeSkuWithStock(branchId, { qty: 20, price: 9900 });
    const minus = await makeSkuWithStock(branchId, { qty: 20, price: 10900 });
    const sheet = await makeSkuWithStock(branchId, { qty: 20, price: 10900 });
    const drops = await makeSkuWithStock(branchId, { qty: 20, price: 5900 });
    const loose = await makeSkuWithStock(branchId, { qty: 20, price: 2000 });
    await ProductSku.updateOne({ _id: plano.sku._id }, { power: 0 });
    await ProductSku.updateOne({ _id: minus.sku._id }, { power: -1 });
    await ProductSku.updateOne({ _id: sheet.sku._id }, { power: -1 });
    await Product.updateOne({ _id: sheet.product._id }, { name: '[ชีท] คอนแทคเลนส์' });
    await Product.updateMany({ _id: { $in: [drops.product._id, loose.product._id] } }, { type: 'other' });
    const lensIds = [plano.product._id, minus.product._id];
    const [gPlano, gMinus, gDrops] = await StockCountGroup.create([
      { name: 'สายตาปกติ', sortOrder: 10, productIds: lensIds, powerFilter: 'plano', unitLabel: 'คู่' },
      { name: 'สายตาสั้น', sortOrder: 20, productIds: lensIds, powerFilter: 'non_plano', unitLabel: 'คู่' },
      { name: 'Dreameye 40 ml', sortOrder: 5, productIds: [drops.product._id], unitLabel: 'ขวด' },
    ]);
    const [gift, billOff] = await Promotion.create([
      { name: 'gift', type: 'buy_x_get_gift', startAt: new Date(0), config: { buyQty: 3, getQty: 1, buyScope: 'lens', giftProductIds: [drops.product._id] } },
      { name: 'bill', type: 'spend_x_get_y', startAt: new Date(0), config: { spendThreshold: 1000, spendDiscountAmount: 1000 } },
    ]);

    const shiftSessionId = (await shiftService.openShift({ branchId, userId, openingFloat: 0 }))._id.toString();
    const sell = (key: string, items: [{ _id: unknown }, number][], amount: number, promotionIds: string[] = []) =>
      saleService.createSale({
        branchId,
        shiftSessionId,
        items: items.map(([s, qty]) => ({ skuId: String(s._id), qty })),
        payments: [{ method: 'cash', amount }],
        promotionIds,
        idempotencyKey: `type-report-${key}`,
        soldBy: userId,
      });
    const first = await sell('1', [[plano.sku, 2], [minus.sku, 1], [drops.sku, 1]], 30700, [gift._id.toString()]);
    const second = await sell('2', [[sheet.sku, 1], [drops.sku, 1], [loose.sku, 1]], 17800, [billOff._id.toString()]);
    // 18:30 UTC is already the next day in Bangkok.
    await Sale.collection.updateOne({ _id: first._id }, { $set: { createdAt: new Date('2026-11-01T05:00:00Z') } });
    await Sale.collection.updateOne({ _id: second._id }, { $set: { createdAt: new Date('2026-11-01T18:30:00Z') } });

    const report = await getSalesByTypeReport({ branchId, from: new Date('2026-10-31T17:00:00Z'), to: new Date('2026-11-02T16:59:59Z') });
    const [p, m, d, l] = [gPlano._id, gMinus._id, gDrops._id, loose.product._id].map(String);
    expect(report.days.map((x) => x.date)).toEqual(['2026-11-01', '2026-11-02']);
    expect(report.days[0]).toMatchObject({
      billCount: 1,
      netTotal: 30700,
      billDiscount: 0,
      types: { [p]: { qty: 2, amount: 19800 }, [m]: { qty: 1, amount: 10900 }, [d]: { qty: 0, freeQty: 1, amount: 0 } },
    });
    expect(report.days[1]).toMatchObject({ lineAmount: 18800, billDiscount: 1000, netTotal: 17800, types: { [m]: { qty: 1 }, [d]: { qty: 1 }, [l]: { qty: 1, amount: 2000 } } });
    expect(report.types.map((t) => [t.key, t.isLens, t.qty, t.freeQty])).toEqual([[p, true, 2, 0], [m, true, 2, 0], [d, false, 1, 1], [l, false, 1, 0]]);
    expect(report.summary).toEqual({ billCount: 2, lineAmount: 49500, billDiscount: 1000, refundTotal: 0, netTotal: 48500 });
  }, 90_000);
});
