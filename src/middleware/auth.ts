import { NextFunction, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { AuthenticatedRequest, AuthUser, UserRole } from '../types/index.js';
import { Errors } from '../utils/errors.js';

export function signJwt(payload: AuthUser): string {
  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
  });
}

export function verifyJwt(token: string): AuthUser {
  const decoded = jwt.verify(token, env.JWT_SECRET);
  if (typeof decoded === 'string' || !decoded || !('userId' in decoded) || !('role' in decoded)) {
    throw Errors.unauthorized('Invalid token payload');
  }
  return {
    userId: String(decoded.userId),
    email: String(decoded.email ?? ''),
    role: decoded.role as UserRole,
    actorId: decoded.actorId ? String(decoded.actorId) : undefined,
  };
}

export function authenticate(req: AuthenticatedRequest, _res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  let token: string | undefined;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (typeof req.query.token === 'string' && req.query.token.length > 0) {
    // Allow token query param for SSE EventSource clients that cannot set Authorization header
    token = req.query.token;
  }

  if (!token) {
    return next(Errors.unauthorized('Missing authentication token'));
  }

  try {
    req.user = verifyJwt(token);
    next();
  } catch {
    next(Errors.unauthorized('Invalid or expired authentication token'));
  }
}

export function authorize(...allowedRoles: UserRole[]) {
  return (req: AuthenticatedRequest, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      return next(Errors.unauthorized('Authentication required'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(Errors.forbidden(`Role ${req.user.role} is not permitted for this action`));
    }
    next();
  };
}
