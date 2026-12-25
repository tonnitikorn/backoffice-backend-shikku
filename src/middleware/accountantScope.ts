import { NextFunction, Request, Response } from 'express';
import { verifyAccessToken } from '../services/authService';
import { ApiError } from '../utils/ApiError';

/** The only API areas the accounting team may call. Everything else, including routes added later, is closed to them. */
const ACCOUNTANT_ALLOWED_PREFIXES = ['/auth', '/accounting'];

/**
 * Default-deny for the `accountant` role, mounted once in front of every router.
 *
 * Many existing routes only check that the caller is logged in, not their role, so
 * hiding menus would not stop an accountant from reading sales, stock or customers.
 * Controllers apply requireAuth themselves, so req.authUser is not set yet here:
 * read the bearer token directly. A missing or invalid token is left for the
 * route's own requireAuth to reject.
 */
export function accountantScope(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return next();

  let role: string | undefined;
  try {
    role = verifyAccessToken(header.slice('Bearer '.length)).role;
  } catch {
    return next();
  }
  if (role !== 'accountant') return next();

  const allowed = ACCOUNTANT_ALLOWED_PREFIXES.some((prefix) => req.path === prefix || req.path.startsWith(`${prefix}/`));
  if (allowed) return next();
  return next(ApiError.forbidden('บัญชีฝ่ายบัญชีเข้าถึงได้เฉพาะเมนูบัญชี'));
}
