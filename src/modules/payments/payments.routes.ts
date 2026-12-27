import { Router } from 'express';
import * as paymentsController from './payments.controller.js';

export const paymentsRouter = Router();

paymentsRouter.post('/webhook', paymentsController.handleWebhook);
