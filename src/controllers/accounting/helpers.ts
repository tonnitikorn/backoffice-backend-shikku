import { Types } from 'mongoose';
import { z } from 'zod';
import { ApiError } from '../../utils/ApiError';
import { requireRole } from '../../middleware/auth';

/** Admin and the accounting team; every accounting router sits behind this. */
export const accountingRoles = requireRole('admin', 'accountant');
export const adminOnly = requireRole('admin');

export function queryString(value: unknown, name: string, required = true): string | undefined {
  if (value === undefined || value === '') {
    if (required) throw ApiError.badRequest(`${name} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw ApiError.badRequest(`${name} must be a string`);
  return value;
}

export function objectId(value: string | undefined, name: string): string {
  if (!value || !Types.ObjectId.isValid(value)) throw ApiError.badRequest(`Invalid ${name}`);
  return value;
}

export const zObjectId = z.string().refine((v) => Types.ObjectId.isValid(v), 'Invalid id');
export const zDateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD');
/** Money in satang. */
export const zSatang = z.number().int().min(0);
