import { Types, ClientSession, HydratedDocument } from 'mongoose';
import { Order, IOrder } from '../models/Order';
import { OrderItem } from '../models/OrderItem';
import { Payment } from '../models/Payment';
import { ProductSku, IProductSku } from '../models/ProductSku';
import { Coupon } from '../models/Coupon';
import { Refund } from '../models/Refund';
import { Customer } from '../models/Customer';
import { ShiftSession } from '../models/ShiftSession';
import { InventoryTransaction } from '../models/InventoryTransaction';
import { withTransactionRetry } from '../config/db';
import { moveStock, reverseStockMove } from './inventoryService';
import { evaluateCart, applyPriceOverrides, CartLineInput } from './promotionService';
import { recordAudit } from './auditService';
import { notify } from './notificationService';
import { ApiError } from '../utils/ApiError';
import { OrderStatus, PaymentMethod, SaleChannel } from '../config/constants';

export interface CreateOrderInput {
  branchId: string;
  customerId?: string;
  channel: Exclude<SaleChannel, 'store'>;
  items: OrderItemInput[];
  shippingMethod?: string;
  shippingAddress?: string;
  couponCode?: string;
  promotionIds?: string[]; // promotions picked when logging the order; none apply otherwise
  idempotencyKey: string;
  createdBy: string;
  payments?: { method: PaymentMethod; amount: number; referenceNo?: string }[];
}

export interface OrderItemInput {
  skuId: string;
  qty: number;
  /** Hand-typed unit price in satang (0 = giveaway). Requires a reason. Only offered when editing. */
  unitPriceOverride?: number;
  overrideReason?: string;
}

type PreparedOrder = {
  cart: ReturnType<typeof applyPriceOverrides>;
  skuMap: Map<string, IProductSku>;
  overrides: Map<string, number>;
  overrideReasons: Map<string, string>;
  paymentSum: number;
};

async function prepareOrder(input: {
  branchId: string;
  channel: SaleChannel;
  customerId?: string;
  items: OrderItemInput[];
  promotionIds?: string[];
  couponCode?: string;
  payments?: { amount: number }[];
}): Promise<PreparedOrder> {
  if (input.items.length === 0) throw ApiError.badRequest('ออเดอร์ต้องมีสินค้าอย่างน้อย 1 รายการ');
  for (const item of input.items) {
    if (item.unitPriceOverride !== undefined && !item.overrideReason?.trim()) {
      throw ApiError.badRequest('กรุณาระบุเหตุผลที่แก้ราคา');
    }
  }

  const skuIds = input.items.map((i) => i.skuId);
  const skus = await ProductSku.find({ _id: { $in: skuIds } });
  if (skus.length !== new Set(skuIds).size) throw ApiError.badRequest('ไม่พบสินค้าบางรายการในระบบ');
  const skuMap = new Map(skus.map((s) => [s._id.toString(), s]));

  const cartLines: CartLineInput[] = input.items.map((i) => ({ sku: skuMap.get(i.skuId)!, qty: i.qty }));
  const overrides = new Map(input.items.filter((i) => i.unitPriceOverride !== undefined).map((i) => [i.skuId, i.unitPriceOverride!]));
  const overrideReasons = new Map(input.items.filter((i) => i.overrideReason).map((i) => [i.skuId, i.overrideReason!.trim()]));
  const cart = applyPriceOverrides(
    await evaluateCart({
      branchId: input.branchId,
      channel: input.channel,
      customerId: input.customerId,
      lines: cartLines,
      promotionIds: input.promotionIds,
      couponCode: input.couponCode,
    }),
    overrides,
  );
  const paymentSum = (input.payments ?? []).reduce((sum, p) => sum + p.amount, 0);
  return { cart, skuMap, overrides, overrideReasons, paymentSum };
}

/** Writes a prepared order inside the caller's transaction: stock out, Order/OrderItem/Payment, coupon, customer spend, audit. */
async function writeOrder(
  session: ClientSession,
  prepared: PreparedOrder,
  meta: {
    branchId: string;
    channel: SaleChannel;
    shiftSessionId?: Types.ObjectId;
    customerId?: string;
    shippingMethod?: string;
    shippingAddress?: string;
    payments?: { method: PaymentMethod; amount: number; referenceNo?: string }[];
    createdBy: string;
    performedBy: string;
    idempotencyKey: string;
    orderStatus: OrderStatus;
    statusHistory: { status: OrderStatus; at: Date; by: Types.ObjectId | string; note?: string }[];
    createdAt?: Date;
    replacesOrderId?: Types.ObjectId;
    auditAction: string;
    auditExtra?: Record<string, unknown>;
  },
) {
  const { cart, skuMap, overrides, overrideReasons, paymentSum } = prepared;
  const orderId = new Types.ObjectId();

  for (const line of cart.lines) {
    await moveStock({
      branchId: meta.branchId,
      skuId: line.skuId,
      type: 'sale_out',
      qty: line.qty,
      refType: 'Order',
      refId: orderId,
      performedBy: meta.performedBy,
      saleChannel: 'online',
      session,
    });
  }

  const [orderDoc] = await Order.create(
    [
      {
        _id: orderId,
        branchId: meta.branchId,
        shiftSessionId: meta.shiftSessionId,
        customerId: meta.customerId,
        channel: meta.channel,
        subtotal: cart.subtotal,
        discountTotal: cart.discountTotal,
        netTotal: cart.netTotal,
        shippingMethod: meta.shippingMethod,
        shippingAddress: meta.shippingAddress,
        paymentStatus: paymentSum >= cart.netTotal ? 'paid' : paymentSum > 0 ? 'partial' : 'unpaid',
        orderStatus: meta.orderStatus,
        statusHistory: meta.statusHistory,
        cartPromotionId: cart.cartPromotionId,
        couponId: cart.couponId,
        createdBy: meta.createdBy,
        idempotencyKey: meta.idempotencyKey,
        replacesOrderId: meta.replacesOrderId,
        ...(meta.createdAt && { createdAt: meta.createdAt }),
      },
    ],
    { session },
  );

  await OrderItem.create(
    cart.lines.map((line) => ({
      orderId: orderDoc._id,
      skuId: line.skuId,
      qty: line.qty,
      unitPriceAtSale: line.unitPriceFinal,
      unitCostAtSale: skuMap.get(line.skuId)!.cost,
      promotionId: line.promotionId,
      discountApplied: (line.unitPriceTiered - line.unitPriceFinal) * line.qty,
      priceOverrideReason: overrides.has(line.skuId) && !line.isGift ? overrideReasons.get(line.skuId) : undefined,
      lineTotal: line.lineTotal,
    })),
    { session, ordered: true },
  );

  if (meta.payments && meta.payments.length > 0) {
    await Payment.create(
      meta.payments.map((p) => ({
        parentType: 'Order',
        parentId: orderDoc._id,
        method: p.method,
        amount: p.amount,
        referenceNo: p.referenceNo,
        createdBy: meta.performedBy,
      })),
      { session, ordered: true },
    );
  }

  if (cart.couponId) await Coupon.findByIdAndUpdate(cart.couponId, { $inc: { usedCount: 1 } }, { session });
  if (meta.customerId) {
    await Customer.findByIdAndUpdate(meta.customerId, { $inc: { totalSpend: cart.netTotal } }, { session });
  }

  await recordAudit(
    {
      userId: meta.performedBy,
      branchId: meta.branchId,
      action: meta.auditAction,
      entityType: 'Order',
      entityId: orderDoc._id.toString(),
      after: { netTotal: cart.netTotal, channel: meta.channel, priceOverrides: Object.fromEntries(overrides), ...meta.auditExtra },
    },
    session,
  );

  return orderDoc;
}

/**
 * Creates an online order (spec item 7 / flow item 24): the shop owner logs
 * a chat sale, stock is cut immediately from the chosen source branch using
 * the same atomic guard as in-store sales (channel='online' for the split
 * stock-mode check). It does not need a shift, but if the branch has one
 * open the order is linked to it so it appears in that shift's summary
 * (as "online", apart from walk-in and Grab money).
 */
export async function createOrder(input: CreateOrderInput): Promise<IOrder> {
  const existing = await Order.findOne({ idempotencyKey: input.idempotencyKey });
  if (existing) return existing;

  const prepared = await prepareOrder(input);
  const openShift = await ShiftSession.findOne({ branchId: input.branchId, status: 'open' }, { _id: 1 });

  try {
    return await withTransactionRetry((session) =>
      writeOrder(session, prepared, {
        branchId: input.branchId,
        channel: input.channel,
        shiftSessionId: openShift?._id,
        customerId: input.customerId,
        shippingMethod: input.shippingMethod,
        shippingAddress: input.shippingAddress,
        payments: input.payments,
        createdBy: input.createdBy,
        performedBy: input.createdBy,
        idempotencyKey: input.idempotencyKey,
        orderStatus: 'confirmed',
        statusHistory: [{ status: 'confirmed', at: new Date(), by: input.createdBy }],
        auditAction: 'order.create',
      }),
    );
  } catch (err) {
    const raced = await Order.findOne({ idempotencyKey: input.idempotencyKey });
    if (raced) return raced;
    throw err;
  }
}

/** Cancels an order inside the caller's transaction: its stock moves are reversed and coupon/customer totals undone. */
async function cancelOrderInSession(session: ClientSession, order: HydratedDocument<IOrder>, userId: string, note?: string) {
  const movements = await InventoryTransaction.find({ refType: 'Order', refId: order._id, type: 'sale_out' }).session(session);
  for (const m of movements) {
    await reverseStockMove(m._id, userId, note ? `Order cancelled: ${note}` : 'Order cancelled', session);
  }
  if (order.couponId) await Coupon.findByIdAndUpdate(order.couponId, { $inc: { usedCount: -1 } }, { session });
  if (order.customerId) await Customer.findByIdAndUpdate(order.customerId, { $inc: { totalSpend: -order.netTotal } }, { session });
  order.orderStatus = 'cancelled';
  order.statusHistory.push({ status: 'cancelled', at: new Date(), by: new Types.ObjectId(userId), note });
  await order.save({ session });
}

/** Orders can be edited until they ship; after that the goods are gone and a refund is the right tool. */
const EDITABLE_ORDER_STATUSES: OrderStatus[] = ['pending', 'confirmed', 'packed'];

export interface EditOrderInput {
  orderId: string;
  userId: string;
  reason: string;
  channel: Exclude<SaleChannel, 'store'>;
  items: OrderItemInput[];
  promotionIds?: string[];
  payments?: { method: PaymentMethod; amount: number; referenceNo?: string }[];
  shippingMethod?: string;
  shippingAddress?: string;
}

/**
 * Edits an order by cancelling it and issuing a replacement in one
 * transaction. The replacement keeps the original shift link, creator,
 * customer, time and fulfilment status, so lists and shift summaries treat
 * it as the same order.
 */
export async function editOrder(input: EditOrderInput): Promise<IOrder> {
  const reason = input.reason.trim();
  if (!reason) throw ApiError.badRequest('กรุณาระบุเหตุผล');
  const order = await Order.findById(input.orderId);
  if (!order) throw ApiError.notFound('ไม่พบออเดอร์');
  if (!EDITABLE_ORDER_STATUSES.includes(order.orderStatus)) {
    throw ApiError.conflict('แก้ไขได้เฉพาะออเดอร์ที่ยังไม่จัดส่ง — ออเดอร์ที่จัดส่งแล้วให้ใช้การคืนสินค้า');
  }
  if (await Refund.exists({ originalType: 'Order', originalId: order._id, status: { $in: ['pending', 'approved'] } })) {
    throw ApiError.conflict('ออเดอร์นี้มีรายการคืนสินค้าอยู่ — แก้ไขไม่ได้');
  }

  const prepared = await prepareOrder({
    branchId: order.branchId.toString(),
    channel: input.channel,
    customerId: order.customerId?.toString(),
    items: input.items,
    promotionIds: input.promotionIds,
    payments: input.payments,
  });
  if (prepared.paymentSum > prepared.cart.netTotal) throw ApiError.badRequest('ยอดรับชำระเกินยอดสุทธิ');

  const idempotencyKey = `edit-${order._id.toString()}`;
  try {
    return await withTransactionRetry(async (session) => {
      const fresh = await Order.findById(order._id).session(session);
      if (!fresh || !EDITABLE_ORDER_STATUSES.includes(fresh.orderStatus)) throw ApiError.conflict('ออเดอร์นี้เปลี่ยนสถานะไปแล้ว');
      const keptStatus = fresh.orderStatus;
      const keptHistory = fresh.statusHistory.map((h) => ({ status: h.status, at: h.at, by: h.by, note: h.note }));
      await cancelOrderInSession(session, fresh, input.userId, `แก้ไขออเดอร์: ${reason}`);

      const doc = await writeOrder(session, prepared, {
        branchId: order.branchId.toString(),
        channel: input.channel,
        shiftSessionId: order.shiftSessionId,
        customerId: order.customerId?.toString(),
        shippingMethod: input.shippingMethod ?? order.shippingMethod,
        shippingAddress: input.shippingAddress ?? order.shippingAddress,
        payments: input.payments,
        createdBy: order.createdBy.toString(),
        performedBy: input.userId,
        idempotencyKey,
        orderStatus: keptStatus,
        statusHistory: [...keptHistory, { status: keptStatus, at: new Date(), by: input.userId, note: `แก้ไขออเดอร์: ${reason}` }],
        createdAt: order.createdAt,
        replacesOrderId: order._id,
        auditAction: 'order.edit',
        auditExtra: { replacesOrderId: order._id.toString(), reason, before: { netTotal: order.netTotal, channel: order.channel } },
      });
      fresh.replacedByOrderId = doc._id;
      await fresh.save({ session });
      return doc;
    });
  } catch (err) {
    const raced = await Order.findOne({ idempotencyKey });
    if (raced) return raced;
    throw err;
  }
}

const TERMINAL_STATUSES: OrderStatus[] = ['delivered', 'cancelled', 'refunded'];

export async function updateOrderStatus(orderId: string, newStatus: OrderStatus, userId: string, note?: string) {
  const order = await Order.findById(orderId);
  if (!order) throw ApiError.notFound('ไม่พบออเดอร์');
  if (TERMINAL_STATUSES.includes(order.orderStatus)) {
    throw ApiError.conflict('ออเดอร์นี้สิ้นสุดแล้ว เปลี่ยนสถานะไม่ได้');
  }

  if (newStatus === 'cancelled') {
    await withTransactionRetry(async (session) => {
      const fresh = await Order.findById(order._id).session(session);
      if (!fresh || TERMINAL_STATUSES.includes(fresh.orderStatus)) throw ApiError.conflict('สถานะออเดอร์เปลี่ยนไปแล้ว กรุณารีเฟรชหน้า');
      await cancelOrderInSession(session, fresh, userId, note);
      order.orderStatus = fresh.orderStatus;
    });
  } else {
    order.orderStatus = newStatus;
    order.statusHistory.push({ status: newStatus, at: new Date(), by: new Types.ObjectId(userId), note });
    await order.save();
  }

  await recordAudit({
    userId,
    branchId: order.branchId,
    action: 'order.status_change',
    entityType: 'Order',
    entityId: order._id.toString(),
    after: { status: newStatus },
  });

  await notify({ type: 'sale_completed', branchId: order.branchId.toString(), payload: { orderId: order._id.toString(), status: newStatus } });

  return order;
}

export async function getOrder(orderId: string) {
  const order = await Order.findById(orderId).populate('branchId customerId createdBy');
  if (!order) throw ApiError.notFound('ไม่พบออเดอร์');
  const items = await OrderItem.find({ orderId }).populate({
    path: 'skuId',
    populate: [
      { path: 'productId', select: 'name' },
      { path: 'variantId', select: 'colorName' },
    ],
  });
  const payments = await Payment.find({ parentType: 'Order', parentId: orderId });
  return { order, items, payments };
}

export async function listOrders(params: { branchId?: string; orderStatus?: string; channel?: string }) {
  const filter: Record<string, unknown> = {};
  if (params.branchId) filter.branchId = params.branchId;
  if (params.orderStatus) filter.orderStatus = params.orderStatus;
  if (params.channel) filter.channel = params.channel;
  filter.replacedByOrderId = { $exists: false }; // an edited order is shown as its replacement
  return Order.find(filter).sort({ createdAt: -1 }).limit(500).populate('customerId createdBy');
}
