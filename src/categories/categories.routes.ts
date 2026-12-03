import { Router } from 'express';
import {
  createCategory,
  getCategoryTree,
  getCategoryAttributes,
  syncCategoryAttributes,
  updateCategory,
  deleteCategory
} from './categories.controller';
import { requireAuth } from '../common/guards/auth.guard';

const router = Router();

router.get('/tree', getCategoryTree);
router.get('/:idOrSlug/attributes', getCategoryAttributes);
router.post('/', requireAuth(['ADMIN']), createCategory);
router.put('/:id/attributes', requireAuth(['ADMIN']), syncCategoryAttributes);
router.patch('/:id', requireAuth(['ADMIN']), updateCategory);
router.delete('/:id', requireAuth(['ADMIN']), deleteCategory);

export default router;