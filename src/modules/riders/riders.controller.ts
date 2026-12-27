import { NextFunction, Response } from 'express';
import { AuthenticatedRequest } from '../../types/index.js';
import { sendSuccess } from '../../utils/response.js';
import * as dispatchService from '../dispatch/dispatch.service.js';
import * as ridersService from './riders.service.js';

export async function updateLocation(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await ridersService.updateRiderLocation(
      String(req.params.id),
      req.user!,
      req.body.lat,
      req.body.lng
    );
    sendSuccess(res, result, 200);
  } catch (err) {
    next(err);
  }
}

export async function getOffers(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await ridersService.getRiderOffers(String(req.params.id), req.user!);
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
}

export async function acceptOffer(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await dispatchService.acceptDispatchOffer(
      String(req.params.id),
      String(req.params.offerId),
      req.user!
    );
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
}

export async function rejectOffer(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await dispatchService.rejectDispatchOffer(
      String(req.params.id),
      String(req.params.offerId),
      req.user!
    );
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
}
