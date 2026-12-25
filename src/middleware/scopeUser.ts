import { Request } from 'express';
import { verifyAccessToken } from '../services/authService';
import { Role } from '../config/constants';

export interface AccessScopeUser {
  role: Role;
  branchIds: string[];
}

/** Who the bearer token belongs to, for checks that run before a controller's own requireAuth. */
export function readScopeUser(req: Request): AccessScopeUser | null {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  try {
    const { role, branchIds } = verifyAccessToken(header.slice('Bearer '.length));
    return { role, branchIds };
  } catch {
    return null;
  }
}
