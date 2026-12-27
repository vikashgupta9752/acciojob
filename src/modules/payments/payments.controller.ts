import { NextFunction, Response } from 'express';
import { AuthenticatedRequest } from '../../types/index.js';
import { Errors } from '../../utils/errors.js';
import * as paymentsService from './payments.service.js';

export async function handleWebhook(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');
    if (!rawBody || rawBody.length === 0) {
      throw Errors.badRequest('EMPTY_BODY', 'Webhook request body is empty');
    }

    const signatureHeader = req.header('X-Signature');
    const result = await paymentsService.processPaymentWebhook(rawBody, signatureHeader);
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
}
