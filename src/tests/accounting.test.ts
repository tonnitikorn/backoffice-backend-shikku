import request from 'supertest';
import { Types } from 'mongoose';
import { createApp } from '../app';
import { makeBranch, makeUser, makeSkuWithStock } from './fixtures';
import * as shiftService from '../services/shiftService';
import * as saleService from '../services/saleService';
import { PeakItemMapping } from '../models/PeakItemMapping';
import {
  allocateBillDiscount,
  mergeLines,
  parseDateKey,
  pickMapping,
  splitToUnitPrices,
  toDateKey,
  vatBaseOf,
  vatTotals,
} from '../services/accountingService';

const app = createApp();

/** Lines exactly as they appear on real PEAK receipts (unit prices in satang). */
function receipt(rows: [string, number, number][]) {
  return rows.map(([peakCode, qty, unitPrice]) => ({ peakCode, peakName: peakCode, unit: 'x', qty, unitPrice, amount: qty * unitPrice }));
}

describe('Accounting calculations match PEAK', () => {
  test('RT-20261100062: 3,618.00 total, 3,381.31 VAT base, 236.69 VAT, PEAK line bases', () => {
    const lines = receipt([
      ['P00008', 15, 9900],
      ['P00009', 16, 10900],
      ['P00017', 1, 5900],
      ['P00018', 1, 3900],
      ['P00005', 3, 5900],
      ['P00006', 1, 6900],
      ['P00007', 3, 1500],
      ['P00008', 1, 0],
      ['P00018', 5, 0],
    ]);
    const total = lines.reduce((s, l) => s + l.amount, 0);
    expect(vatTotals(total)).toEqual({ total: 361800, vatBase: 338131, vat: 23669 });
    // Sum of the line bases is 3,381.32: PEAK takes the base from the total instead.
    expect(lines.filter((l) => l.amount > 0).map((l) => vatBaseOf(l.amount))).toEqual([138785, 162991, 5514, 3645, 16542, 6449, 4206]);
  });

  test('RT-20261100052: 3,006.00 / 2,809.35 / 196.65', () => {
    const lines = receipt([
      ['P00008', 8, 9900],
      ['P00009', 10, 10900],
      ['P00002', 3, 17900],
      ['P00016', 1, 16900],
      ['P00005', 1, 5900],
      ['P00020', 1, 25900],
      ['P00009', 1, 10000],
      ['P00018', 7, 0],
    ]);
    expect(vatTotals(lines.reduce((s, l) => s + l.amount, 0))).toEqual({ total: 300600, vatBase: 280935, vat: 19665 });
  });

  test('lines merge by P-code and price; giveaways go last', () => {
    const merged = mergeLines(receipt([['P00018', 5, 0], ['P00009', 2, 10900], ['P00008', 1, 9900], ['P00009', 3, 10900], ['P00009', 1, 10000]]));
    expect(merged.map((l) => [l.peakCode, l.qty, l.unitPrice])).toEqual([
      ['P00008', 1, 9900],
      ['P00009', 5, 10900],
      ['P00009', 1, 10000],
      ['P00018', 5, 0],
    ]);
  });

  test('bill discount is spread so lines sum exactly to the net total; giveaways stay 0', () => {
    expect(allocateBillDiscount([9900, 10900, 0], 18000)).toEqual([8567, 9433, 0]);
    expect(allocateBillDiscount([9900, 10900, 0], 18000).reduce((a, b) => a + b, 0)).toBe(18000);
    expect(allocateBillDiscount([10000, 10000, 10000], 10000)).toEqual([3334, 3333, 3333]);
    expect(allocateBillDiscount([9900, 5900], 15800)).toEqual([9900, 5900]); // no bill discount
    expect(allocateBillDiscount([9900], 0)).toEqual([0]);
  });

  test('an amount that does not divide by qty splits into whole-satang unit prices', () => {
    expect(splitToUnitPrices(29700, 3)).toEqual([{ unitPrice: 9900, qty: 3 }]);
    expect(splitToUnitPrices(29701, 3)).toEqual([
      { unitPrice: 9901, qty: 1 },
      { unitPrice: 9900, qty: 2 },
    ]);
    const parts = splitToUnitPrices(8567, 2);
    expect(parts.reduce((s, p) => s + p.unitPrice * p.qty, 0)).toBe(8567);
  });

  test('mapping: power rule splits ปกติ/สายตา; priority then product-over-category decides', () => {
    const product = new Types.ObjectId();
    const category = new Types.ObjectId();
    const base = { productIds: [] as Types.ObjectId[], categoryIds: [] as Types.ObjectId[], priority: 0, peakName: '', unit: '' };
    const mappings = [
      { ...base, peakCode: 'P00008', categoryIds: [category], power: 'zero' as const },
      { ...base, peakCode: 'P00009', categoryIds: [category], power: 'nonzero' as const },
      { ...base, peakCode: 'P00020', productIds: [product] },
    ];
    const lens = (id: Types.ObjectId, power?: number | null) => ({ productId: id.toString(), categoryId: category.toString(), power });
    const other = new Types.ObjectId();
    expect(pickMapping(mappings, lens(other, 0))?.peakCode).toBe('P00008');
    expect(pickMapping(mappings, lens(other, null))?.peakCode).toBe('P00008');
    expect(pickMapping(mappings, lens(other, -1.25))?.peakCode).toBe('P00009');
    expect(pickMapping(mappings, lens(product, -1.25))?.peakCode).toBe('P00020'); // product match beats category
    expect(pickMapping([...mappings, { ...base, peakCode: 'P00099', categoryIds: [category], priority: 5 }], lens(product, 0))?.peakCode).toBe('P00099');
    expect(pickMapping(mappings, { productId: other.toString(), categoryId: null, power: 0 })).toBeNull();
  });

  test('days are Bangkok calendar days', () => {
    expect(parseDateKey('2026-11-30').toISOString()).toBe('2026-11-29T17:00:00.000Z');
    expect(toDateKey(new Date('2026-11-29T16:59:59Z'))).toBe('2026-11-29');
    expect(toDateKey(new Date('2026-11-29T17:00:00Z'))).toBe('2026-11-30');
    expect(() => parseDateKey('2026-02-30')).toThrow();
  });
});

describe('Accounting API and access', () => {
  async function setup() {
    const branch = await makeBranch();
    const branchId = branch._id.toString();
    const { token: accountantToken } = await makeUser('accountant');
    const { user: admin, token: adminToken } = await makeUser('admin');
    const { user: staff, token: staffToken } = await makeUser('staff', [branchId]);
    const mapped = await makeSkuWithStock(branchId, { qty: 20, price: 9900 });
    const unmapped = await makeSkuWithStock(branchId, { qty: 20, price: 5900 });
    const peakCode = `T${Date.now() % 1e8}`;
    await PeakItemMapping.create({ peakCode, peakName: 'คอนแทคเลนส์ ปกติ', unit: 'คู่', productIds: [mapped.product._id] });
    const shift = await shiftService.openShift({ branchId, userId: staff._id.toString(), openingFloat: 0, approverId: admin._id.toString() });
    let n = 0;
    const sell = (sku: { _id: Types.ObjectId; priceRegular: number }, qty: number, method: 'cash' | 'transfer' = 'cash') =>
      saleService.createSale({
        branchId,
        shiftSessionId: shift._id.toString(),
        items: [{ skuId: sku._id.toString(), qty }],
        payments: [{ method, amount: sku.priceRegular * qty }],
        idempotencyKey: `acc-${peakCode}-${(n += 1)}`,
        soldBy: staff._id.toString(),
      });
    return { branchId, accountantToken, adminToken, staffToken, mapped, unmapped, peakCode, sell, today: toDateKey(new Date()) };
  }

  test('accountant is shut out of everything outside /auth and /accounting', async () => {
    const { branchId, accountantToken, staffToken } = await setup();
    for (const path of ['/api/sales', '/api/stock', `/api/products/pos/catalog?branchId=${branchId}`, '/api/customers', '/api/branches', '/api/reports/daily', '/api/dashboard']) {
      const res = await request(app).get(path).set('Authorization', `Bearer ${accountantToken}`);
      expect({ path, status: res.status }).toEqual({ path, status: 403 });
    }
    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${accountantToken}`);
    expect(me.status).toBe(200);

    const staffDenied = await request(app).get('/api/accounting/branches').set('Authorization', `Bearer ${staffToken}`);
    expect(staffDenied.status).toBe(403);
  });

  test('daily receipt: totals from POS, all channels paid as cash, unmapped items block marking as keyed', async () => {
    const { branchId, accountantToken, adminToken, mapped, unmapped, peakCode, sell, today } = await setup();
    await sell(mapped.sku, 3);
    await sell(mapped.sku, 2, 'transfer');
    await sell(unmapped.sku, 1);

    const get = () => request(app).get('/api/accounting/daily-summary').query({ branchId, date: today }).set('Authorization', `Bearer ${accountantToken}`);
    let res = await get();
    expect(res.status).toBe(200);
    expect(res.body.item.status).toBe('unmapped');
    expect(res.body.item.unmapped).toEqual([expect.objectContaining({ skuCode: unmapped.sku.skuCode, qty: 1, amount: 5900 })]);
    expect(res.body.item.lines).toEqual([expect.objectContaining({ peakCode, qty: 5, unitPrice: 9900, amount: 49500 })]);
    expect(JSON.stringify(res.body)).not.toMatch(/cost|customer|soldBy/i);

    const blocked = await request(app).post('/api/accounting/daily-summary/mark-exported').send({ branchId, date: today }).set('Authorization', `Bearer ${accountantToken}`);
    expect(blocked.status).toBe(400);

    await PeakItemMapping.create({ peakCode: `${peakCode}B`, peakName: 'ตลับ', unit: 'ชิ้น', productIds: [unmapped.product._id] });
    res = await get();
    expect(res.body.item.status).toBe('ready');
    expect(res.body.item.total).toBe(55400);
    expect(res.body.item.expectedTotal).toBe(55400);
    expect(res.body.item.vatBase).toBe(vatBaseOf(55400));

    const marked = await request(app)
      .post('/api/accounting/daily-summary/mark-exported')
      .send({ branchId, date: today, peakDocNo: 'RT-TEST-1' })
      .set('Authorization', `Bearer ${accountantToken}`);
    expect(marked.status).toBe(200);
    expect(marked.body.item.status).toBe('exported');
    expect(marked.body.item.exported.peakDocNo).toBe('RT-TEST-1');

    // A sale after it went to PEAK flags the day instead of changing what was filed.
    await sell(mapped.sku, 1);
    res = await get();
    expect(res.body.item.status).toBe('changed');
    expect(res.body.item.exported.totalDifference).toBe(9900);

    const range = await request(app).get('/api/accounting/daily-summary/range').query({ from: today, to: today, branchId }).set('Authorization', `Bearer ${accountantToken}`);
    expect(range.status).toBe(200);
    expect(range.body.items).toEqual([expect.objectContaining({ dateKey: today, status: 'changed', saleCount: 4 })]);
    expect(range.body.items[0]).not.toHaveProperty('lines');

    // Only admin can undo the "keyed into PEAK" mark.
    const undoDenied = await request(app).delete('/api/accounting/daily-summary/mark-exported').query({ branchId, date: today }).set('Authorization', `Bearer ${accountantToken}`);
    expect(undoDenied.status).toBe(403);
    const undo = await request(app).delete('/api/accounting/daily-summary/mark-exported').query({ branchId, date: today }).set('Authorization', `Bearer ${adminToken}`);
    expect(undo.status).toBe(200);
    expect(undo.body.item.status).toBe('ready');
  });

  test('P-code mappings: accountant reads, only admin writes; seeding adds the 14 real codes once', async () => {
    const { accountantToken, adminToken } = await setup();
    const list = await request(app).get('/api/accounting/peak-mappings').set('Authorization', `Bearer ${accountantToken}`);
    expect(list.status).toBe(200);
    const denied = await request(app).post('/api/accounting/peak-mappings').send({ peakCode: 'P99999', peakName: 'x', unit: 'ชิ้น' }).set('Authorization', `Bearer ${accountantToken}`);
    expect(denied.status).toBe(403);

    const seed = await request(app).post('/api/accounting/peak-mappings/seed-defaults').set('Authorization', `Bearer ${adminToken}`);
    expect(seed.status).toBe(200);
    const again = await request(app).post('/api/accounting/peak-mappings/seed-defaults').set('Authorization', `Bearer ${adminToken}`);
    expect(again.body.added).toBe(0);
    const codes = again.body.items.map((m: { peakCode: string }) => m.peakCode);
    expect(codes).toEqual(expect.arrayContaining(['P00002', 'P00008', 'P00009', 'P00020']));

    const p8 = again.body.items.find((m: { peakCode: string }) => m.peakCode === 'P00008');
    expect(p8.power).toBe('zero');
    const cleared = await request(app).patch(`/api/accounting/peak-mappings/${p8._id}`).send({ power: null, priority: 3 }).set('Authorization', `Bearer ${adminToken}`);
    expect(cleared.status).toBe(200);
    expect(cleared.body.item.power).toBeUndefined();
    expect(cleared.body.item.priority).toBe(3);
    const set = await request(app).patch(`/api/accounting/peak-mappings/${p8._id}`).send({ power: 'zero' }).set('Authorization', `Bearer ${adminToken}`);
    expect(set.body.item.power).toBe('zero');
  });
});
