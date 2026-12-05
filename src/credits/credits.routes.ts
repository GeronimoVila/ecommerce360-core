import { Router } from 'express';
import {
  getCreditPlans,
  payCreditInstallment,
  requestInstallmentReceiptUpload,
  checkCustomerCreditStatus,
} from './credits.controller';
import { requireAuth } from '../common/guards/auth.guard';

const router = Router();

router.get('/', requireAuth(['ADMIN', 'SELLER']), getCreditPlans);
router.get('/customer/:customerId/status', requireAuth(['ADMIN', 'SELLER']), checkCustomerCreditStatus);
router.post('/installments/:installmentId/pay', requireAuth(['ADMIN', 'SELLER']), payCreditInstallment);
router.post('/installments/:installmentId/receipt/presign', requireAuth(['ADMIN', 'SELLER']), requestInstallmentReceiptUpload);

export default router;