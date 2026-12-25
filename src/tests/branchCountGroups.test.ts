import { makeBranch, makeUser } from './fixtures';
import * as shiftService from '../services/shiftService';
import * as stockCountService from '../services/stockCountService';
import { StockCountGroup } from '../models/StockCountGroup';
import { ShiftStockCount } from '../models/ShiftStockCount';

test('a group set up for one branch is counted there only, and adding it mid-shift keeps the first count time', async () => {
  const [a, b] = [await makeBranch(), await makeBranch()];
  const { user } = await makeUser('staff', [a._id.toString(), b._id.toString()]);
  const userId = user._id.toString();
  const shared = await StockCountGroup.create({ name: 'ตลับ 39฿', sortOrder: 10 });
  const count = (shiftSessionId: string, phase: 'open' | 'close', groups: { _id: unknown }[], qty = 5) =>
    stockCountService.recordShiftStockCount({ shiftSessionId, phase, userId, lines: groups.map((g) => ({ groupId: String(g._id), countedQty: qty })) });

  const open = (branchId: string) => shiftService.openShift({ branchId, userId, openingFloat: 0 });
  const shiftB = (await open(b._id.toString()))._id.toString();
  const { doc: first } = await count(shiftB, 'open', [shared]);

  const oyou = await StockCountGroup.create({ name: 'Oyou Lens', unitLabel: 'คู่', sortOrder: 20, branchIds: [b._id] });
  await expect(count(shiftB, 'close', [shared])).rejects.toThrow(/Oyou Lens/);

  await count(shiftB, 'open', [shared, oyou]);
  const saved = await ShiftStockCount.findOne({ shiftSessionId: shiftB, phase: 'open' });
  expect(saved!.lines).toHaveLength(2);
  expect(saved!.countedAt).toEqual(first!.countedAt);
  await count(shiftB, 'open', [shared, oyou], 6); // a real recount is a new moment
  expect((await ShiftStockCount.findOne({ shiftSessionId: shiftB, phase: 'open' }))!.countedAt.getTime()).toBeGreaterThan(first!.countedAt.getTime());

  expect((await stockCountService.getCountReference(shiftB)).lines).toHaveLength(2);
  await count(shiftB, 'close', [shared, oyou], 6);
  expect((await stockCountService.getShiftSummary(shiftB)).stock.map((s) => s.name)).toEqual(['ตลับ 39฿', 'Oyou Lens']);

  await shiftService.closeShift({ shiftSessionId: shiftB, userId, closingCashCounted: 0, closingTransferCounted: 0, carryForwardFloat: 0, cashHandedIn: 0 });
  const shiftA = (await open(a._id.toString()))._id.toString();
  await count(shiftA, 'open', [shared]); // not asked for Oyou here
  expect((await stockCountService.getCountReference(shiftA)).lines).toHaveLength(1);
});
