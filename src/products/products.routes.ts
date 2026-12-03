import { Router } from 'express';
import { 
  createProduct, 
  updateProduct, 
  deactivateProduct,
  getProducts,
  getProductById,
  reactivateProduct,
  createCombo,
  updateCombo,
  getAdminCatalog,
  getStorefrontCatalog,
  getStorefrontFacets,
  getStorefrontProductById
} from './products.controller';
import {
  processRestock,
  getSupplierPurchases,
  updateSupplierPurchaseMetadata,
  confirmSupplierPurchaseDelivery,
  markSupplierPurchasePaid,
  requestPurchaseDocumentUpload,
  attachPurchaseDocument,
} from './inventory.controller';
import { requireAuth } from '../common/guards/auth.guard';

const router = Router();

router.get('/storefront/facets', getStorefrontFacets);
router.get('/storefront/:id', getStorefrontProductById);
router.get('/storefront', getStorefrontCatalog);
router.get('/', requireAuth(['ADMIN', 'SELLER']), getProducts);
router.get('/admin', requireAuth(['ADMIN']), getAdminCatalog);
router.post('/restock', requireAuth(['ADMIN']), processRestock);
router.get('/restock/all', requireAuth(['ADMIN']), getSupplierPurchases);
router.post('/combos', requireAuth(['ADMIN']), createCombo);
router.patch('/combos/:id', requireAuth(['ADMIN']), updateCombo);
router.post('/', requireAuth(['ADMIN']), createProduct);
router.get('/:id', requireAuth(['ADMIN', 'SELLER']), getProductById);
router.patch('/:id', requireAuth(['ADMIN']), updateProduct);
router.delete('/:id', requireAuth(['ADMIN']), deactivateProduct);
router.patch('/:id/restore', requireAuth(['ADMIN']), reactivateProduct);
router.patch('/restock/:id', requireAuth(['ADMIN']), updateSupplierPurchaseMetadata);
router.patch('/restock/:id/receive', requireAuth(['ADMIN']), confirmSupplierPurchaseDelivery);
router.patch('/restock/:id/pay', requireAuth(['ADMIN']), markSupplierPurchasePaid);
router.post('/restock/:id/document/presign', requireAuth(['ADMIN']), requestPurchaseDocumentUpload);
router.patch('/restock/:id/document', requireAuth(['ADMIN']), attachPurchaseDocument);

export default router;