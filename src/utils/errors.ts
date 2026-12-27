export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details: unknown;

  constructor(statusCode: number, code: string, message: string, details: unknown = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

export const Errors = {
  unauthorized: (message = 'Authentication required', details: unknown = null) =>
    new AppError(401, 'UNAUTHORIZED', message, details),
  forbidden: (message = 'You do not have permission to perform this action', details: unknown = null) =>
    new AppError(403, 'FORBIDDEN', message, details),
  notFound: (message = 'Resource not found', details: unknown = null) =>
    new AppError(404, 'NOT_FOUND', message, details),
  badRequest: (code: string, message: string, details: unknown = null) =>
    new AppError(400, code, message, details),
  conflict: (code: string, message: string, details: unknown = null) =>
    new AppError(409, code, message, details),
  validation: (message = 'Validation failed', details: unknown = null) =>
    new AppError(400, 'VALIDATION_ERROR', message, details),
};
