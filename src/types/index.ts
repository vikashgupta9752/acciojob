import { Request } from 'express';

export type UserRole = 'CUSTOMER' | 'RESTAURANT' | 'RIDER' | 'ADMIN';

export interface AuthUser {
  userId: string;
  email: string;
  role: UserRole;
  actorId?: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthUser;
  rawBody?: Buffer;
}
