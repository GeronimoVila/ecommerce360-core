import { Router } from 'express';
import {
  getSuppliers,
  createSupplier,
  updateSupplier,
  createSupplierFolder,
  updateSupplierFolder,
  deleteSupplierFolder,
} from './suppliers.controller';
import { requireAuth } from '../common/guards/auth.guard';

const router = Router();

router.get('/', requireAuth(['ADMIN']), getSuppliers);
router.post('/', requireAuth(['ADMIN']), createSupplier);
router.patch('/:id', requireAuth(['ADMIN']), updateSupplier);
router.post('/:id/folders', requireAuth(['ADMIN']), createSupplierFolder);
router.patch('/folders/:folderId', requireAuth(['ADMIN']), updateSupplierFolder);
router.delete('/folders/:folderId', requireAuth(['ADMIN']), deleteSupplierFolder);

export default router;