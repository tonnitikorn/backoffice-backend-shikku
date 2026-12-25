import request from 'supertest';
import { createApp } from '../app';
import { evaluateCart, listPromotionOptions } from '../services/promotionService';
import * as saleService from '../services/saleService';
import * as shiftService from '../services/shiftService';
import * as stockCountService from '../services/stockCountService';
import { getQtyOnHand } from '../services/inventoryService';
import { Promotion } from '../models/Promotion';
import { Product } from '../models/Product';
import { SaleItem } from '../models/SaleItem';
import { makeBranch, makeUser, makeSkuWithStock } from './fixtures';

const app = createApp();
const window = { startAt: new Date(Date.now() - 86400000), endAt: new Date(Date.now() + 86400000) };

async function setup() {
  const branchId = (await makeBranch())._id.toString();
  const { sku: lens } = await makeSkuWithStock(branchId, { qty: 20, price: 10000 });
  const { sku: drops, product: dropsProduct } = await makeSkuWithStock(branchId, { qty: 20, price: 5900 });
  await Product.updateOne({ _id: dropsProduct._id }, { type: 'other' });
  const promo = await Promotion.create({
    name: '3 คู่ ฟรี Dreameye',
    type: 'buy_x_get_gift',
    ...window,
    scopeBranchIds: [branchId],
    config: { buyQty: 3, getQty: 1, buyScope: 'lens', giftProductIds: [dropsProduct._id] },
  });
  const price = (lensQty: number, dropsQty: number) =>
    evaluateCart({
      branchId,
      channel: 'store',
      promotionIds: [promo._id.toString()],
      lines: [{ sku: lens, qty: lensQty }, ...(dropsQty ? [{ sku: drops, qty: dropsQty }] : [])],
    });
  return { branchId, lens, drops, dropsProduct, promo, price };
}

describe('Buy X get a chosen gift', () => {
  test('gives the gift only once enough lenses are bought, once per full set, and charges extra units', async () => {
    const { branchId, lens, promo, price, dropsProduct } = await setup();
    expect(await price(2, 1)).toMatchObject({ netTotal: 25900 });
    expect(await price(3, 1)).toMatchObject({ subtotal: 35900, discountTotal: 5900, netTotal: 30000 });
    expect(await price(6, 2)).toMatchObject({ netTotal: 60000 });
    const extra = await price(3, 2); // one free, one paid
    expect(extra.netTotal).toBe(35900);
    expect(extra.lines.filter((l) => l.isGift)).toMatchObject([{ qty: 1, unitPriceFinal: 0, lineTotal: 0 }]);

    const [option] = await listPromotionOptions({ branchId, channel: 'store', lines: [{ sku: lens, qty: 3 }] });
    expect(option).toMatchObject({ _id: promo._id.toString(), saving: 0, giftRemaining: 1, giftProducts: [{ _id: dropsProduct._id.toString() }] });
  }, 60_000);

  test('a gift that is also a qualifying product does not earn itself', async () => {
    const { branchId, lens } = await setup();
    const same = await Promotion.create({
      name: 'ซื้อ 3 แถม 1',
      type: 'buy_x_get_gift',
      ...window,
      scopeBranchIds: [branchId],
      config: { buyQty: 3, getQty: 1, buyScope: 'products', buyProductIds: [lens.productId], giftProductIds: [lens.productId] },
    });
    const price = (qty: number) => evaluateCart({ branchId, channel: 'store', promotionIds: [same._id.toString()], lines: [{ sku: lens, qty }] });
    expect((await price(3)).netTotal).toBe(30000);
    expect((await price(4)).netTotal).toBe(30000);
    expect((await price(8)).netTotal).toBe(60000);
  }, 60_000);

  test('the bill takes the gift out of stock, lists it as a giveaway, and can be edited and voided', async () => {
    const { branchId, lens, drops, promo } = await setup();
    const { user: admin } = await makeUser('admin');
    const userId = admin._id.toString();
    const shiftId = (await shiftService.openShift({ branchId, userId, openingFloat: 0 }))._id.toString();
    const dropsId = drops._id.toString();
    const bill = (dropsQty: number, amount: number) => ({
      items: [{ skuId: lens._id.toString(), qty: 3 }, { skuId: dropsId, qty: dropsQty }],
      payments: [{ method: 'cash' as const, amount }],
      promotionIds: [promo._id.toString()],
    });
    const sale = await saleService.createSale({ branchId, shiftSessionId: shiftId, ...bill(2, 35900), idempotencyKey: 'gift-bill', soldBy: userId });
    const rows = await SaleItem.find({ saleId: sale._id, skuId: drops._id }).sort({ lineTotal: 1 });
    expect(rows.map((r) => [r.qty, r.unitPriceAtSale, r.promotionId?.toString()])).toEqual([[1, 0, promo._id.toString()], [1, 5900, undefined]]);
    expect(await getQtyOnHand(branchId, dropsId)).toBe(18);
    const summary = await stockCountService.getShiftSummary(shiftId);
    expect(summary.giveaways).toMatchObject([{ qty: 1, reason: 'โปรโมชั่น' }]);
    expect(summary.totals.netTotal).toBe(35900);

    const actor = { id: userId, role: 'admin' as const, branchIds: [] };
    const edited = await saleService.editSale({ saleId: sale._id.toString(), actor, reason: 'test', channel: 'store', ...bill(1, 30000) });
    expect(edited.netTotal).toBe(30000);
    expect(await getQtyOnHand(branchId, dropsId)).toBe(19);
    await saleService.voidSale({ saleId: edited._id.toString(), actor, reason: 'test' });
    expect(await getQtyOnHand(branchId, dropsId)).toBe(20);
  }, 90_000);

  test('a promotion without an end date can be saved and stays usable; an expired one does not', async () => {
    const { branchId, lens, dropsProduct } = await setup();
    const { token } = await makeUser('admin');
    const body = { name: 'no end', type: 'buy_x_get_gift', startAt: window.startAt.toISOString(), endAt: null as string | null, scopeBranchIds: [branchId], config: { buyQty: 3, getQty: 1, buyScope: 'lens', giftProductIds: [dropsProduct._id.toString()] } };
    const post = (b: typeof body) => request(app).post('/api/promotions').set('Authorization', `Bearer ${token}`).send(b);
    const open = await post(body);
    expect(open.status).toBe(201);
    const expired = await post({ ...body, name: 'expired', endAt: new Date(Date.now() - 3600000).toISOString() });
    const ids = async () => (await listPromotionOptions({ branchId, channel: 'store', lines: [{ sku: lens, qty: 3 }] })).map((o) => o._id);
    expect(await ids()).toContain(open.body.item._id);
    expect(await ids()).not.toContain(expired.body.item._id);

    const patch = (endAt: string | null) => request(app).patch(`/api/promotions/${expired.body.item._id}`).set('Authorization', `Bearer ${token}`).send({ endAt });
    expect((await patch(null)).status).toBe(200);
    expect(await ids()).toContain(expired.body.item._id);
  }, 60_000);

  test('cannot be saved without a gift', async () => {
    const { token } = await makeUser('admin');
    const body = { name: 'x', type: 'buy_x_get_gift', startAt: window.startAt.toISOString(), endAt: window.endAt.toISOString(), config: { buyQty: 3, getQty: 1, buyScope: 'lens', giftProductIds: [] } };
    const res = await request(app).post('/api/promotions').set('Authorization', `Bearer ${token}`).send(body);
    expect(res.status).toBe(400);
  });
});
