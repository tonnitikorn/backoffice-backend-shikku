import { makeBranch, makeUser, makeSkuWithStock } from './fixtures';
import * as shiftService from '../services/shiftService';
import * as orderService from '../services/orderService';
import { getQtyOnHand } from '../services/inventoryService';
import { Order } from '../models/Order';
import { OrderItem } from '../models/OrderItem';

async function setup() {
  const branch = await makeBranch();
  const branchId = branch._id.toString();
  const { user: admin } = await makeUser('admin');
  const { sku } = await makeSkuWithStock(branchId, { qty: 10, price: 10000 });
  const { sku: sku2 } = await makeSkuWithStock(branchId, { qty: 10, price: 5000 });
  const shift = await shiftService.openShift({ branchId, userId: admin._id.toString(), openingFloat: 0 });
  const order = await orderService.createOrder({
    branchId,
    channel: 'online',
    items: [{ skuId: sku._id.toString(), qty: 2 }],
    payments: [{ method: 'transfer', amount: 20000 }],
    idempotencyKey: `o-${branchId}`,
    createdBy: admin._id.toString(),
  });
  return { branchId, admin, sku, sku2, shiftId: shift._id.toString(), order };
}

describe('Edit an online order', () => {
  test('replacement keeps shift/creator/time/status, stock follows, original hidden from list', async () => {
    const { branchId, admin, sku, sku2, shiftId, order } = await setup();
    await orderService.updateOrderStatus(order._id.toString(), 'packed', admin._id.toString());

    const replacement = await orderService.editOrder({
      orderId: order._id.toString(),
      userId: admin._id.toString(),
      reason: 'ลูกค้าเปลี่ยนสี',
      channel: 'grab',
      items: [
        { skuId: sku._id.toString(), qty: 1 },
        { skuId: sku2._id.toString(), qty: 1, unitPriceOverride: 0, overrideReason: 'แถม' },
      ],
      payments: [{ method: 'platform', amount: 10000 }],
    });

    expect(replacement).toMatchObject({ netTotal: 10000, channel: 'grab', orderStatus: 'packed', paymentStatus: 'paid' });
    expect(replacement.shiftSessionId?.toString()).toBe(shiftId);
    expect(replacement.createdAt.getTime()).toBe(order.createdAt.getTime());
    expect(await Order.findById(order._id)).toMatchObject({ orderStatus: 'cancelled', replacedByOrderId: replacement._id });
    expect(await getQtyOnHand(branchId, sku._id)).toBe(9);
    expect(await getQtyOnHand(branchId, sku2._id)).toBe(9);
    expect(await OrderItem.findOne({ orderId: replacement._id, skuId: sku2._id })).toMatchObject({ unitPriceAtSale: 0, priceOverrideReason: 'แถม' });

    const listed = await orderService.listOrders({ branchId });
    expect(listed.map((o) => o._id.toString())).toEqual([replacement._id.toString()]);

    const sold = await shiftService.getShiftSoldItems(shiftId);
    expect(sold.totals.byBucket).toEqual({ store: 0, grab: 10000, online: 0 });
  });

  test('shipped orders cannot be edited; overpayment and missing reason are rejected', async () => {
    const { admin, sku, order } = await setup();
    const base = { orderId: order._id.toString(), userId: admin._id.toString(), channel: 'online' as const, items: [{ skuId: sku._id.toString(), qty: 1 }] };
    await expect(orderService.editOrder({ ...base, reason: ' ' })).rejects.toMatchObject({ status: 400 });
    await expect(orderService.editOrder({ ...base, reason: 'x', payments: [{ method: 'transfer', amount: 99999 }] })).rejects.toMatchObject({ status: 400 });

    await orderService.updateOrderStatus(order._id.toString(), 'packed', admin._id.toString());
    await orderService.updateOrderStatus(order._id.toString(), 'shipped', admin._id.toString());
    await expect(orderService.editOrder({ ...base, reason: 'x' })).rejects.toMatchObject({ status: 409 });
  });
});
