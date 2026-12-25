import { NextFunction, Request, Response } from 'express';
import { AccessScopeUser, readScopeUser } from './scopeUser';
import { ApiError } from '../utils/ApiError';

/**
 * The only API calls shop staff may make: what the POS, shift, refund and customer screens need.
 * Everything else, including routes added later, is closed to them.
 */
const STAFF_ALLOWED: [method: string, path: RegExp][] = [
  ['*', /^\/auth\/.+$/],
  ['GET', /^\/branches$/],
  ['GET', /^\/products\/pos\/catalog$/],
  ['GET', /^\/products\/skus\/search$/],
  ['GET', /^\/products\/[^/]+\/pos-options$/],
  ['POST', /^\/sales$/],
  ['POST', /^\/sales\/quote$/],
  ['GET', /^\/sales\/[^/]+$/],
  ['POST', /^\/sales\/[^/]+\/(void|edit)$/],
  ['GET', /^\/shifts\/schedule\/mine$/],
  ['GET', /^\/shifts\/sessions\/(open-preview|current|mine)$/],
  ['POST', /^\/shifts\/sessions\/open$/],
  ['GET', /^\/shifts\/sessions\/[^/]+\/(expected-totals|stock-count|summary|sold-items)$/],
  ['POST', /^\/shifts\/sessions\/[^/]+\/(close|stock-count)$/],
  ['GET', /^\/shifts\/sessions\/[^/]+\/branch-change$/],
  ['POST', /^\/shifts\/sessions\/[^/]+\/branch-change$/],
  ['DELETE', /^\/shifts\/sessions\/[^/]+\/branch-change$/],
  ['POST', /^\/shifts\/cash-movements$/],
  ['GET', /^\/refunds(\/[^/]+)?$/],
  ['POST', /^\/refunds$/],
  ['GET', /^\/customers(\/[^/]+)?$/],
  ['POST', /^\/customers$/],
  ['PATCH', /^\/customers\/[^/]+$/],
  ['GET', /^\/member-levels$/],
];

/** Lists that would return every branch when branchId is left out, so non-admins must name one. */
const BRANCH_REQUIRED = [/^\/reports\/.+$/, /^\/stock\/(current|ledger|channel-settings)$/, /^\/(purchases|expenses)$/, /^\/shifts\/(sessions|schedule\/calendar)$/];

/** Express matches paths case-insensitively and ignores a trailing slash; compare the same way. */
function normalisedPath(req: Request) {
  return req.path.toLowerCase().replace(/\/+$/, '') || '/';
}

function assertBranch(user: AccessScopeUser, value: unknown) {
  // A non-string (e.g. ?branchId[$ne]=x) is never a legitimate branch id.
  if (typeof value !== 'string' || !user.branchIds.includes(value)) throw ApiError.forbidden('คุณไม่มีสิทธิ์เข้าถึงสาขานี้');
}

/**
 * Mounted once in front of every router. Like accountantScope it reads the bearer token itself,
 * and leaves a missing or invalid token for the route's own requireAuth to reject.
 */
export function staffScope(req: Request, _res: Response, next: NextFunction) {
  const user = readScopeUser(req);
  if (user?.role !== 'staff') return next();
  const path = normalisedPath(req);
  if (STAFF_ALLOWED.some(([method, re]) => (method === '*' || method === req.method) && re.test(path))) return next();
  return next(ApiError.forbidden('บัญชีพนักงานใช้ได้เฉพาะเมนูขายหน้าร้าน กะ คืนสินค้า และลูกค้า'));
}

/** Non-admins may only name their own branches. Documents fetched by id are checked in their controllers. */
export function branchScope(req: Request, _res: Response, next: NextFunction) {
  const user = readScopeUser(req);
  if (!user || user.role === 'admin' || user.role === 'accountant') return next();
  const path = normalisedPath(req);
  // Managers look up the other branch's stock when they prepare a transfer.
  if (user.role === 'branch_manager' && path.startsWith('/products/')) return next();
  try {
    if (req.query.branchId) assertBranch(user, req.query.branchId);
    else if (req.method === 'GET' && BRANCH_REQUIRED.some((re) => re.test(path))) throw ApiError.badRequest('กรุณาเลือกสาขา');
    if (req.body?.branchId) assertBranch(user, req.body.branchId);
    next();
  } catch (err) {
    next(err);
  }
}
