import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/ApiError';
import * as reports from '../../services/taxReportService';
import { objectId, queryString } from './helpers';

const router = Router();
const period = (q: unknown) => queryString(q, 'period')!;
const branch = (q: unknown) => {
  const b = queryString(q, 'branchId', false);
  return b ? objectId(b, 'branchId') : undefined;
};

router.get('/reports/output-vat', asyncHandler(async (req, res) => res.json(await reports.outputVatReport(period(req.query.period)))));
router.get('/reports/input-vat', asyncHandler(async (req, res) => res.json(await reports.inputVatReport(period(req.query.period)))));
router.get('/reports/pp30', asyncHandler(async (req, res) => res.json(await reports.pp30(period(req.query.period)))));
router.get(
  '/reports/wht',
  asyncHandler(async (req, res) => {
    const form = queryString(req.query.form, 'form');
    if (form !== 'pnd3' && form !== 'pnd53') throw ApiError.badRequest('form must be pnd3 or pnd53');
    res.json(await reports.whtReturn(form, period(req.query.period)));
  }),
);
router.get(
  '/reports/profit-loss',
  asyncHandler(async (req, res) => res.json(await reports.profitAndLoss({ from: queryString(req.query.from, 'from')!, to: queryString(req.query.to, 'to')!, branchId: branch(req.query.branchId) }))),
);
router.get(
  '/reports/balance-sheet',
  asyncHandler(async (req, res) => res.json(await reports.balanceSheet({ asOf: queryString(req.query.asOf, 'asOf')!, branchId: branch(req.query.branchId) }))),
);
router.get(
  '/reports/aging',
  asyncHandler(async (req, res) => {
    const kind = queryString(req.query.kind, 'kind');
    if (kind !== 'receivable' && kind !== 'payable') throw ApiError.badRequest('kind must be receivable or payable');
    res.json(await reports.aging(kind, queryString(req.query.asOf, 'asOf')!));
  }),
);
router.get('/reports/accounts-summary', asyncHandler(async (_req, res) => res.json({ items: await reports.accountsSummary() })));

export default router;
