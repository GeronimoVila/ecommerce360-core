import { Router } from 'express';
import {
  getSellerScheduleSettings,
  updateSellerScheduleSettings,
} from './settings.controller';
import { requireAuth } from '../common/guards/auth.guard';

const router = Router();

router.get( '/seller-schedule', requireAuth(['ADMIN', 'SELLER']), getSellerScheduleSettings );

router.put( '/seller-schedule', requireAuth(['ADMIN']), updateSellerScheduleSettings );

export default router;