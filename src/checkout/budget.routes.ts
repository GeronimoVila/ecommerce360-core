import { Router } from 'express';
import { createBudget, payBudget, getBudgetById, mercadopagoWebhookHandler } from './budget.controller';
import { requireAuth } from '../common/guards/auth.guard';
import { requireSellerActiveSchedule } from '../common/guards/sellerSchedule.guard';

const router = Router();

router.post('/create', requireAuth(['SELLER', 'ADMIN']), requireSellerActiveSchedule, createBudget);
router.get('/:id', getBudgetById); 
router.post('/:id/pay', requireAuth(['CUSTOMER']), payBudget);
router.post('/webhook/mp', mercadopagoWebhookHandler);

export default router;