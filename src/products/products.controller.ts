import { Request, Response } from 'express';
import { prismaGlobal } from '../config/prisma';
import { Prisma } from '@prisma/client';
import { RedisService } from '../redis/redis.service';
import { PricingEngine } from './pricing.engine';
import { triggerB2CRevalidation } from '../utils/revalidate.util';
import { getEffectiveAttributesForCategory } from '../categories/categories.controller';

const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const CATEGORY_SELECT = {
  id: true,
  name: true,
  slug: true,
  path: true,
  depth: true
};

const PRODUCT_IMAGES_SELECT = {
  id: true,
  url: true,
  alt_text: true,
  position: true,
  is_primary: true
};

export interface TechnicalSpecItem {
  key: string;
  attr_key?: string;
  value: string;
}

interface ComboPartStockInfo {
  product_id?: string;
  quantity: number;
  product: {
    id?: string;
    physical_stock: number;
    is_active?: boolean;
  };
}

function normalizeComparable(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function sanitizeDescription(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeTechnicalSpecs(raw: unknown): TechnicalSpecItem[] {
  if (!Array.isArray(raw)) return [];
  const cleaned: TechnicalSpecItem[] = [];

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const key = String((item as any).key ?? '').trim();
    const attrKey = String((item as any).attr_key ?? '').trim();
    const value = String((item as any).value ?? '').trim();
    if (key && value) {
      cleaned.push({
        key,
        ...(attrKey ? { attr_key: attrKey } : {}),
        value
      });
    }
  }

  return cleaned;
}

async function validateCategoryAttributesForProduct(
  prismaClient: any,
  categoryId: string,
  specs: TechnicalSpecItem[]
): Promise<{ valid: boolean; error?: string }> {
  const effectiveAttrs = await getEffectiveAttributesForCategory(prismaClient, categoryId);
  if (effectiveAttrs.length === 0) return { valid: true };

  for (const attr of effectiveAttrs) {
    const matchedSpec = specs.find(
      (s) =>
        (s.attr_key && normalizeComparable(s.attr_key) === normalizeComparable(attr.key)) ||
        normalizeComparable(s.key) === normalizeComparable(attr.name) ||
        normalizeComparable(s.key) === normalizeComparable(attr.key)
    );

    if (attr.is_required && (!matchedSpec || !matchedSpec.value.trim())) {
      return {
        valid: false,
        error: `El atributo "${attr.name}" es obligatorio para esta categoría.`
      };
    }

    if (matchedSpec && matchedSpec.value.trim()) {
      if (attr.data_type === 'NUMBER') {
        const numericVal = Number(matchedSpec.value.replace(',', '.'));
        if (!Number.isFinite(numericVal)) {
          return {
            valid: false,
            error: `El atributo "${attr.name}" debe ser un valor numérico.`
          };
        }
      }

      if (attr.data_type === 'SELECT' && Array.isArray(attr.options) && attr.options.length > 0) {
        const isAllowedOption = attr.options.some(
          (opt: string) => normalizeComparable(opt) === normalizeComparable(matchedSpec.value)
        );
        if (!isAllowedOption) {
          return {
            valid: false,
            error: `El valor "${matchedSpec.value}" no es válido para "${attr.name}". Opciones permitidas: ${attr.options.join(', ')}.`
          };
        }
      }
    }
  }

  return { valid: true };
}

function computeVirtualStockFromParts(parts?: ComboPartStockInfo[]): number {
  if (!parts || parts.length === 0) return 0;

  let minVirtualStock = Infinity;
  for (const part of parts) {
    if (part.product.is_active === false) return 0;
    const qty = Number(part.quantity) || 0;
    if (qty <= 0) continue;
    const partStock = Number(part.product.physical_stock) || 0;
    const available = Math.floor(partStock / qty);
    if (available < minVirtualStock) {
      minVirtualStock = available;
    }
  }

  return minVirtualStock === Infinity ? 0 : minVirtualStock;
}

async function resolveAndSyncComboStock(
  comboId: string,
  parts: ComboPartStockInfo[] | undefined,
  cachedRedisStock: number | null | undefined
): Promise<number> {
  const computedStock = computeVirtualStockFromParts(parts);

  if (cachedRedisStock === null || cachedRedisStock === undefined || cachedRedisStock !== computedStock) {
    await RedisService.setComboStock(comboId, computedStock);
    const partIds = (parts || [])
      .map((p) => p.product_id || p.product?.id)
      .filter((pid): pid is string => Boolean(pid));
    if (partIds.length > 0) {
      await RedisService.registerComboDependencies(comboId, partIds);
    }
  }

  return computedStock;
}

async function validateUniqueProductFields(
  prismaClient: any,
  params: { sku?: string; name?: string; excludeId?: string }
): Promise<{ valid: boolean; field?: 'sku' | 'name'; error?: string }> {
  const { sku, name, excludeId } = params;

  if (sku !== undefined) {
    const normalizedSku = sku.trim().toUpperCase();
    if (!normalizedSku) {
      return { valid: false, field: 'sku', error: 'El SKU es obligatorio.' };
    }

    const duplicateSku = await prismaClient.product.findFirst({
      where: {
        sku: { equals: normalizedSku, mode: 'insensitive' },
        ...(excludeId ? { id: { not: excludeId } } : {})
      },
      select: { id: true }
    });

    if (duplicateSku) {
      return {
        valid: false,
        field: 'sku',
        error: `El SKU "${normalizedSku}" ya está asignado a otro producto o combo.`
      };
    }
  }

  if (name !== undefined) {
    const normalizedName = name.trim();
    if (!normalizedName) {
      return { valid: false, field: 'name', error: 'El nombre del producto es obligatorio.' };
    }

    const duplicateName = await prismaClient.product.findFirst({
      where: {
        name: { equals: normalizedName, mode: 'insensitive' },
        ...(excludeId ? { id: { not: excludeId } } : {})
      },
      select: { id: true }
    });

    if (duplicateName) {
      return {
        valid: false,
        field: 'name',
        error: `Ya existe un producto o combo registrado con el nombre "${normalizedName}".`
      };
    }
  }

  return { valid: true };
}

function handlePrismaUniqueError(error: any, res: Response): boolean {
  if (error?.code !== 'P2002') return false;

  const target = Array.isArray(error.meta?.target)
    ? error.meta.target.join(',').toLowerCase()
    : String(error.meta?.target || error.message || '').toLowerCase();

  if (target.includes('name')) {
    res.status(409).json({
      field: 'name',
      error: 'Ya existe otro producto o combo con ese nombre en el catálogo.'
    });
    return true;
  }

  res.status(409).json({
    field: 'sku',
    error: 'El SKU ingresado ya existe en el catálogo.'
  });
  return true;
}

async function validateLeafCategory(
  prismaClient: any,
  categoryId?: string
): Promise<{ valid: boolean; error?: string }> {
  if (!categoryId || typeof categoryId !== 'string') {
    return { valid: false, error: 'El campo category_id es obligatorio para todos los productos y combos.' };
  }

  if (!UUID_REGEX.test(categoryId)) {
    return { valid: false, error: 'El formato de category_id no es un UUID válido.' };
  }

  const category = await prismaClient.category.findUnique({
    where: { id: categoryId },
    include: { _count: { select: { children: true } } }
  });

  if (!category || !category.is_active) {
    return { valid: false, error: 'La categoría seleccionada no existe o se encuentra inactiva.' };
  }

  if (category._count.children > 0) {
    return {
      valid: false,
      error: `La categoría "${category.name}" contiene subcategorías. Debes asignar el producto a una subcategoría final.`
    };
  }

  return { valid: true };
}

async function resolveTargetCategory(
  prismaClient: any,
  categoryId?: string,
  categorySlug?: string
) {
  if (!categoryId && !categorySlug) return null;

  if (categoryId) {
    if (!UUID_REGEX.test(categoryId)) return undefined;
    const cat = await prismaClient.category.findUnique({
      where: { id: categoryId },
      select: { id: true, name: true, slug: true, path: true, is_active: true }
    });
    return cat || undefined;
  }

  if (categorySlug) {
    const cat = await prismaClient.category.findUnique({
      where: { slug: categorySlug },
      select: { id: true, name: true, slug: true, path: true, is_active: true }
    });
    return cat || undefined;
  }

  return null;
}

async function buildCategoryWhereFilter(
  prismaClient: any,
  categoryId?: string,
  categorySlug?: string
): Promise<Prisma.ProductWhereInput | null> {
  const targetCategory = await resolveTargetCategory(prismaClient, categoryId, categorySlug);
  if (targetCategory === null) return null;
  if (targetCategory === undefined) {
    return { id: '00000000-0000-0000-0000-000000000000' };
  }

  return {
    category: {
      path: { startsWith: targetCategory.path }
    }
  };
}

function parseAttributeQueryFilters(query: Record<string, any>): Record<string, string[]> {
  const filters: Record<string, string[]> = {};

  for (const [paramKey, rawVal] of Object.entries(query)) {
    if (!paramKey.startsWith('attr_')) continue;
    const attrKey = normalizeComparable(paramKey.slice(5));
    if (!attrKey || rawVal === undefined || rawVal === null) continue;

    const values = (Array.isArray(rawVal) ? rawVal.join(',') : String(rawVal))
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);

    if (values.length > 0) {
      filters[attrKey] = values;
    }
  }

  return filters;
}

function productMatchesAttributeFilters(
  productSpecs: unknown,
  activeFilters: Record<string, string[]>,
  attrNameToKeyMap: Map<string, string>
): boolean {
  const filterEntries = Object.entries(activeFilters);
  if (filterEntries.length === 0) return true;

  const specsArray = Array.isArray(productSpecs) ? productSpecs : [];
  if (specsArray.length === 0) return false;

  const normalizedProductSpecs = specsArray.map((item: any) => {
    const rawKey = normalizeComparable(item?.attr_key || item?.key);
    const resolvedKey = attrNameToKeyMap.get(rawKey) || rawKey;
    return {
      key: resolvedKey,
      rawKey: normalizeComparable(item?.key),
      value: normalizeComparable(item?.value),
    };
  });

  for (const [filterKey, allowedValues] of filterEntries) {
    const normalizedAllowed = allowedValues.map(normalizeComparable);
    const matchesThisFilter = normalizedProductSpecs.some(
      (spec) =>
        (spec.key === filterKey || spec.rawKey === filterKey) &&
        normalizedAllowed.includes(spec.value)
    );
    if (!matchesThisFilter) return false;
  }

  return true;
}

export const createProduct = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      sku,
      name,
      description,
      technical_specs,
      purchase_cost,
      vat_rate,
      profit_margin,
      physical_stock,
      commission_rate,
      category_id
    } = req.body;

    const normalizedSku = String(sku || '').trim().toUpperCase();
    const normalizedName = String(name || '').trim();

    const uniqueCheck = await validateUniqueProductFields(req.prisma, {
      sku: normalizedSku,
      name: normalizedName
    });
    if (!uniqueCheck.valid) {
      res.status(409).json({ error: uniqueCheck.error, field: uniqueCheck.field });
      return;
    }

    const categoryCheck = await validateLeafCategory(req.prisma, category_id);
    if (!categoryCheck.valid) {
      res.status(400).json({ error: categoryCheck.error });
      return;
    }

    const cleanSpecs = sanitizeTechnicalSpecs(technical_specs);
    const attrCheck = await validateCategoryAttributesForProduct(req.prisma, category_id, cleanSpecs);
    if (!attrCheck.valid) {
      res.status(400).json({ error: attrCheck.error });
      return;
    }

    const cost = parseFloat(purchase_cost) || 0;
    const tax = (parseFloat(vat_rate) || 0) / 100;
    const margin = (parseFloat(profit_margin) || 0) / 100;
    const commission = (parseFloat(commission_rate) || 0) / 100;

    const priceBeforeCommission = cost * (1 + tax) * (1 + margin);
    const calculatedBasePrice = priceBeforeCommission * (1 + commission);

    const newProduct = await req.prisma.product.create({
      data: {
        sku: normalizedSku,
        name: normalizedName,
        description: sanitizeDescription(description),
        technical_specs:
          cleanSpecs.length > 0 ? (cleanSpecs as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
        purchase_cost: new Prisma.Decimal(cost),
        vat_rate: new Prisma.Decimal(vat_rate ?? 0),
        profit_margin: new Prisma.Decimal(profit_margin ?? 0),
        base_price: new Prisma.Decimal(calculatedBasePrice.toFixed(2)),
        physical_stock: parseInt(physical_stock, 10) || 0,
        commission_rate: new Prisma.Decimal(commission_rate ?? 0),
        category_id
      },
      include: {
        category: { select: CATEGORY_SELECT },
        images: {
          orderBy: { position: 'asc' },
          select: PRODUCT_IMAGES_SELECT
        }
      }
    });

    triggerB2CRevalidation('products');

    res.status(201).json({
      message: 'Producto creado exitosamente',
      product: newProduct
    });
  } catch (error: any) {
    if (handlePrismaUniqueError(error, res)) return;
    console.error('[ProductsController] Error en createProduct:', error);
    res.status(500).json({ error: 'Error interno al crear el producto' });
  }
};

export const updateProduct = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const {
      sku,
      name,
      description,
      technical_specs,
      purchase_cost,
      vat_rate,
      profit_margin,
      physical_stock,
      commission_rate,
      category_id,
      is_active
    } = req.body;

    const existingProduct = await req.prisma.product.findUnique({ where: { id } });
    if (!existingProduct) {
      res.status(404).json({ error: 'Producto no encontrado' });
      return;
    }

    const normalizedSku = sku !== undefined ? String(sku).trim().toUpperCase() : undefined;
    const normalizedName = name !== undefined ? String(name).trim() : undefined;

    const uniqueCheck = await validateUniqueProductFields(req.prisma, {
      sku: normalizedSku,
      name: normalizedName,
      excludeId: id
    });
    if (!uniqueCheck.valid) {
      res.status(409).json({ error: uniqueCheck.error, field: uniqueCheck.field });
      return;
    }

    const targetCategoryId = category_id ?? existingProduct.category_id;

    if (category_id !== undefined) {
      const categoryCheck = await validateLeafCategory(req.prisma, category_id);
      if (!categoryCheck.valid) {
        res.status(400).json({ error: categoryCheck.error });
        return;
      }
    }

    const effectiveSpecs =
      technical_specs !== undefined
        ? sanitizeTechnicalSpecs(technical_specs)
        : sanitizeTechnicalSpecs(existingProduct.technical_specs);

    if (technical_specs !== undefined || category_id !== undefined) {
      const attrCheck = await validateCategoryAttributesForProduct(
        req.prisma,
        targetCategoryId,
        effectiveSpecs
      );
      if (!attrCheck.valid) {
        res.status(400).json({ error: attrCheck.error });
        return;
      }
    }

    const dataToUpdate: Prisma.ProductUpdateInput = {};

    if (normalizedSku !== undefined) dataToUpdate.sku = normalizedSku;
    if (normalizedName !== undefined) dataToUpdate.name = normalizedName;
    if (description !== undefined) dataToUpdate.description = sanitizeDescription(description);
    if (technical_specs !== undefined) {
      dataToUpdate.technical_specs =
        effectiveSpecs.length > 0 ? (effectiveSpecs as unknown as Prisma.InputJsonValue) : Prisma.JsonNull;
    }
    if (is_active !== undefined) dataToUpdate.is_active = Boolean(is_active);
    if (category_id !== undefined) {
      dataToUpdate.category = { connect: { id: category_id } };
    }

    if (
      purchase_cost !== undefined ||
      vat_rate !== undefined ||
      profit_margin !== undefined ||
      commission_rate !== undefined
    ) {
      const cost = parseFloat(purchase_cost ?? existingProduct.purchase_cost.toString()) || 0;
      const tax = (parseFloat(vat_rate ?? existingProduct.vat_rate.toString()) || 0) / 100;
      const margin = (parseFloat(profit_margin ?? existingProduct.profit_margin.toString()) || 0) / 100;
      const commission = (parseFloat(commission_rate ?? existingProduct.commission_rate.toString()) || 0) / 100;

      const calculatedBasePrice = cost * (1 + tax) * (1 + margin) * (1 + commission);
      dataToUpdate.base_price = new Prisma.Decimal(calculatedBasePrice.toFixed(2));
    }

    if (purchase_cost !== undefined) dataToUpdate.purchase_cost = new Prisma.Decimal(purchase_cost);
    if (vat_rate !== undefined) dataToUpdate.vat_rate = new Prisma.Decimal(vat_rate);
    if (profit_margin !== undefined) dataToUpdate.profit_margin = new Prisma.Decimal(profit_margin);
    if (commission_rate !== undefined) dataToUpdate.commission_rate = new Prisma.Decimal(commission_rate);
    if (physical_stock !== undefined) dataToUpdate.physical_stock = parseInt(physical_stock, 10);

    const updatedProduct = await req.prisma.product.update({
      where: { id },
      data: dataToUpdate,
      include: {
        category: { select: CATEGORY_SELECT },
        images: {
          orderBy: { position: 'asc' },
          select: PRODUCT_IMAGES_SELECT
        }
      }
    });

    triggerB2CRevalidation('products');
    triggerB2CRevalidation(`product-${id}`);

    res.status(200).json({
      message: 'Producto actualizado exitosamente',
      product: updatedProduct
    });
  } catch (error: any) {
    if (handlePrismaUniqueError(error, res)) return;
    console.error('[ProductsController] Error en updateProduct:', error);
    res.status(500).json({ error: 'Error interno al actualizar el producto' });
  }
};

export const deactivateProduct = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;

    const deactivatedProduct = await req.prisma.product.update({
      where: { id },
      data: { is_active: false }
    });

    triggerB2CRevalidation('products');
    triggerB2CRevalidation(`product-${id}`);

    res.status(200).json({
      message: 'Producto dado de baja lógicamente. Ya no será visible en el Storefront.',
      product: deactivatedProduct
    });
  } catch (error: any) {
    if (error.code === 'P2025') {
      res.status(404).json({ error: 'Producto no encontrado' });
      return;
    }
    res.status(500).json({ error: 'Error al desactivar el producto' });
  }
};

export const getProducts = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;
    const skip = (page - 1) * limit;
    const userRole = (req as any).user?.role;

    const whereClause: Prisma.ProductWhereInput = userRole === 'ADMIN' ? {} : { is_active: true };

    const categoryFilter = await buildCategoryWhereFilter(
      req.prisma,
      req.query.category_id as string | undefined,
      req.query.category_slug as string | undefined
    );
    if (categoryFilter) {
      Object.assign(whereClause, categoryFilter);
    }

    const products = await req.prisma.product.findMany({
      where: whereClause,
      skip,
      take: limit,
      select: {
        id: true,
        sku: true,
        name: true,
        description: true,
        technical_specs: true,
        base_price: true,
        physical_stock: true,
        is_combo: true,
        category_id: true,
        category: { select: CATEGORY_SELECT },
        is_active: true,
        purchase_cost: true,
        commission_rate: true,
        images: {
          orderBy: { position: 'asc' },
          select: PRODUCT_IMAGES_SELECT
        },
        combo_parts: {
          include: {
            product: {
              select: { id: true, sku: true, name: true, physical_stock: true, is_active: true }
            }
          }
        }
      }
    });

    const comboIds = products.filter(p => p.is_combo).map(p => p.id);
    const comboStocks = comboIds.length > 0
      ? await RedisService.getMultipleComboStocks(comboIds)
      : {};

    const hydratedProducts = await Promise.all(
      products.map(async (product) => {
        if (product.is_combo) {
          const virtualStock = await resolveAndSyncComboStock(
            product.id,
            product.combo_parts,
            comboStocks[product.id]
          );
          return {
            ...product,
            physical_stock: virtualStock
          };
        }
        const { combo_parts, ...simpleProduct } = product;
        return simpleProduct;
      })
    );

    const activeRules = await RedisService.getActivePaymentRules();
    const finalProducts = PricingEngine.applyDynamicPricing(hydratedProducts, activeRules);

    const total = await req.prisma.product.count({ where: whereClause });

    res.status(200).json({
      data: finalProducts,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) }
    });
  } catch (error) {
    console.error('[ProductsController] Error en getProducts:', error);
    res.status(500).json({ error: 'Error al obtener el catálogo' });
  }
};

export const getProductById = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;

    if (!UUID_REGEX.test(id)) {
      res.status(400).json({ error: 'Formato de ID inválido' });
      return;
    }

    const userRole = req.user?.role;
    const db = req.prisma || prismaGlobal;

    const whereClause: Prisma.ProductWhereInput = { id };
    if (userRole !== 'ADMIN' && userRole !== 'SELLER') {
      whereClause.is_active = true;
    }

    const product = await db.product.findFirst({
      where: whereClause,
      include: {
        category: { select: CATEGORY_SELECT },
        images: {
          orderBy: { position: 'asc' },
          select: PRODUCT_IMAGES_SELECT
        },
        combo_parts: {
          include: {
            product: {
              select: { id: true, sku: true, name: true, physical_stock: true, purchase_cost: true, is_active: true }
            }
          }
        }
      }
    });

    if (!product) {
      res.status(404).json({ error: 'Producto no encontrado o inactivo' });
      return;
    }

    if (userRole === 'ADMIN' || userRole === 'SELLER') {
      if (product.is_combo) {
        const cachedStock = await RedisService.getComboStock(product.id);
        const virtualStock = await resolveAndSyncComboStock(product.id, product.combo_parts, cachedStock);
        res.status(200).json({ ...product, physical_stock: virtualStock });
        return;
      }
      res.status(200).json(product);
      return;
    }

    let stockToReport = product.physical_stock;
    if (product.is_combo) {
      const cachedStock = await RedisService.getComboStock(product.id);
      stockToReport = await resolveAndSyncComboStock(product.id, product.combo_parts, cachedStock);
    }

    const responsePayload = {
      ...product,
      physical_stock: stockToReport
    };

    const activeRules = await RedisService.getActivePaymentRules();
    const [finalProduct] = PricingEngine.applyDynamicPricing([responsePayload], activeRules);

    res.status(200).json(finalProduct);
  } catch (error) {
    console.error('[ProductsController] Error en getProductById:', error);
    res.status(500).json({ error: 'Error al obtener el producto' });
  }
};

export const reactivateProduct = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;

    const reactivatedProduct = await req.prisma.product.update({
      where: { id },
      data: { is_active: true }
    });

    triggerB2CRevalidation('products');
    triggerB2CRevalidation(`product-${id}`);

    res.status(200).json({
      message: 'Producto reactivado exitosamente. Vuelve a ser visible en el Storefront.',
      product: reactivatedProduct
    });
  } catch (error: any) {
    if (error.code === 'P2025') {
      res.status(404).json({ error: 'Producto no encontrado' });
      return;
    }
    res.status(500).json({ error: 'Error al reactivar el producto' });
  }
};

export const createCombo = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      sku,
      name,
      description,
      technical_specs,
      base_price,
      commission_rate,
      category_id,
      parts
    } = req.body;

    const normalizedSku = String(sku || '').trim().toUpperCase();
    const normalizedName = String(name || '').trim();

    const uniqueCheck = await validateUniqueProductFields(req.prisma, {
      sku: normalizedSku,
      name: normalizedName
    });
    if (!uniqueCheck.valid) {
      res.status(409).json({ error: uniqueCheck.error, field: uniqueCheck.field });
      return;
    }

    const categoryCheck = await validateLeafCategory(req.prisma, category_id);
    if (!categoryCheck.valid) {
      res.status(400).json({ error: categoryCheck.error });
      return;
    }

    const cleanSpecs = sanitizeTechnicalSpecs(technical_specs);
    const attrCheck = await validateCategoryAttributesForProduct(req.prisma, category_id, cleanSpecs);
    if (!attrCheck.valid) {
      res.status(400).json({ error: attrCheck.error });
      return;
    }

    if (!parts || !Array.isArray(parts) || parts.length === 0) {
      res.status(400).json({ error: 'Un combo debe contener al menos un componente.' });
      return;
    }

    const partSkus = parts.map((p: { sku: string; quantity: number }) => p.sku);

    const dbParts = await req.prisma.product.findMany({
      where: {
        sku: { in: partSkus },
        is_active: true
      }
    });

    if (dbParts.length !== parts.length) {
      res.status(404).json({ error: 'Uno o más componentes del combo no existen o están inactivos.' });
      return;
    }

    const hasSubCombo = dbParts.some(part => part.is_combo);
    if (hasSubCombo) {
      res.status(400).json({ error: 'Regla de negocio violada: No se permite incluir un combo dentro de otro combo.' });
      return;
    }

    let minVirtualStock = Infinity;
    const comboItemsToInsert: { product_id: string; quantity: number }[] = [];
    const partIdsToRegister: string[] = [];

    for (const item of parts) {
      const dbPart = dbParts.find(p => p.sku === item.sku)!;
      const requiredQty = parseInt(item.quantity, 10);

      if (isNaN(requiredQty) || requiredQty <= 0) {
        res.status(400).json({ error: `La cantidad para el componente ${item.sku} debe ser un entero positivo.` });
        return;
      }

      const availableCombosFromPart = Math.floor(dbPart.physical_stock / requiredQty);
      if (availableCombosFromPart < minVirtualStock) {
        minVirtualStock = availableCombosFromPart;
      }

      comboItemsToInsert.push({
        product_id: dbPart.id,
        quantity: requiredQty
      });

      partIdsToRegister.push(dbPart.id);
    }

    const calculatedInitialStock = minVirtualStock === Infinity ? 0 : minVirtualStock;

    const newCombo = await req.prisma.$transaction(async (tx) => {
      return await tx.product.create({
        data: {
          sku: normalizedSku,
          name: normalizedName,
          description: sanitizeDescription(description),
          technical_specs:
            cleanSpecs.length > 0 ? (cleanSpecs as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
          base_price: new Prisma.Decimal(base_price),
          purchase_cost: new Prisma.Decimal(0),
          vat_rate: new Prisma.Decimal(0),
          profit_margin: new Prisma.Decimal(0),
          physical_stock: 0,
          is_combo: true,
          commission_rate: new Prisma.Decimal(commission_rate),
          category_id,
          combo_parts: {
            create: comboItemsToInsert
          }
        },
        include: {
          category: { select: CATEGORY_SELECT },
          images: {
            orderBy: { position: 'asc' },
            select: PRODUCT_IMAGES_SELECT
          },
          combo_parts: {
            include: {
              product: {
                select: { sku: true, name: true, physical_stock: true }
              }
            }
          }
        }
      });
    });

    await RedisService.setComboStock(newCombo.id, calculatedInitialStock);
    await RedisService.registerComboDependencies(newCombo.id, partIdsToRegister);
    triggerB2CRevalidation('products');

    res.status(201).json({
      message: 'Combo creado exitosamente y sincronizado con Redis',
      combo: {
        id: newCombo.id,
        sku: newCombo.sku,
        name: newCombo.name,
        description: newCombo.description,
        technical_specs: newCombo.technical_specs,
        base_price: newCombo.base_price,
        category_id: newCombo.category_id,
        category: newCombo.category,
        images: newCombo.images,
        virtual_stock: calculatedInitialStock,
        parts: newCombo.combo_parts.map(cp => ({
          sku: cp.product.sku,
          name: cp.product.name,
          quantity_required: cp.quantity,
          current_physical_stock: cp.product.physical_stock
        }))
      }
    });
  } catch (error: any) {
    if (handlePrismaUniqueError(error, res)) return;
    console.error('[ProductsController] Error en createCombo:', error);
    res.status(500).json({ error: 'Error interno al crear el combo' });
  }
};

export const updateCombo = async (req: Request, res: Response): Promise<void> => {
  try {
    const comboId = req.params.id as string;
    const {
      sku,
      name,
      description,
      technical_specs,
      base_price,
      commission_rate,
      category_id,
      parts
    } = req.body;

    if (!parts || !Array.isArray(parts) || parts.length === 0) {
      res.status(400).json({ error: 'Un combo debe contener al menos un componente.' });
      return;
    }

    const existingCombo = await req.prisma.product.findUnique({
      where: { id: comboId },
      include: { combo_parts: true }
    });

    if (!existingCombo || !existingCombo.is_combo) {
      res.status(404).json({ error: 'Combo no encontrado o el ID pertenece a un producto simple.' });
      return;
    }

    const normalizedSku = sku !== undefined ? String(sku).trim().toUpperCase() : undefined;
    const normalizedName = name !== undefined ? String(name).trim() : undefined;

    const uniqueCheck = await validateUniqueProductFields(req.prisma, {
      sku: normalizedSku,
      name: normalizedName,
      excludeId: comboId
    });
    if (!uniqueCheck.valid) {
      res.status(409).json({ error: uniqueCheck.error, field: uniqueCheck.field });
      return;
    }

    const targetCategoryId = category_id ?? existingCombo.category_id;

    if (category_id !== undefined) {
      const categoryCheck = await validateLeafCategory(req.prisma, category_id);
      if (!categoryCheck.valid) {
        res.status(400).json({ error: categoryCheck.error });
        return;
      }
    }

    const effectiveSpecs =
      technical_specs !== undefined
        ? sanitizeTechnicalSpecs(technical_specs)
        : sanitizeTechnicalSpecs(existingCombo.technical_specs);

    if (technical_specs !== undefined || category_id !== undefined) {
      const attrCheck = await validateCategoryAttributesForProduct(
        req.prisma,
        targetCategoryId,
        effectiveSpecs
      );
      if (!attrCheck.valid) {
        res.status(400).json({ error: attrCheck.error });
        return;
      }
    }

    const partSkus = parts.map((p: { sku: string; quantity: number }) => p.sku);
    const dbParts = await req.prisma.product.findMany({
      where: {
        sku: { in: partSkus },
        is_active: true
      }
    });

    if (dbParts.length !== parts.length) {
      res.status(404).json({ error: 'Uno o más componentes del combo no existen o están inactivos.' });
      return;
    }

    if (dbParts.some(part => part.is_combo)) {
      res.status(400).json({ error: 'Regla de negocio violada: No se permiten sub-combos.' });
      return;
    }

    let minVirtualStock = Infinity;
    const comboItemsToInsert: { product_id: string; quantity: number }[] = [];
    const partIdsToRegister: string[] = [];

    for (const item of parts) {
      const dbPart = dbParts.find(p => p.sku === item.sku)!;
      const requiredQty = parseInt(item.quantity, 10);

      if (isNaN(requiredQty) || requiredQty <= 0) {
        res.status(400).json({ error: `La cantidad para el componente ${item.sku} debe ser un entero positivo.` });
        return;
      }

      const availableCombosFromPart = Math.floor(dbPart.physical_stock / requiredQty);
      if (availableCombosFromPart < minVirtualStock) minVirtualStock = availableCombosFromPart;

      comboItemsToInsert.push({ product_id: dbPart.id, quantity: requiredQty });
      partIdsToRegister.push(dbPart.id);
    }

    const calculatedVirtualStock = minVirtualStock === Infinity ? 0 : minVirtualStock;

    const updatedCombo = await req.prisma.$transaction(async (tx) => {
      await tx.comboItem.deleteMany({
        where: { combo_id: comboId }
      });

      return await tx.product.update({
        where: { id: comboId },
        data: {
          ...(normalizedSku !== undefined && { sku: normalizedSku }),
          ...(normalizedName !== undefined && { name: normalizedName }),
          ...(description !== undefined && { description: sanitizeDescription(description) }),
          ...(technical_specs !== undefined && {
            technical_specs:
              effectiveSpecs.length > 0 ? (effectiveSpecs as unknown as Prisma.InputJsonValue) : Prisma.JsonNull
          }),
          ...(base_price !== undefined && { base_price: new Prisma.Decimal(base_price) }),
          ...(commission_rate !== undefined && { commission_rate: new Prisma.Decimal(commission_rate) }),
          ...(category_id !== undefined && { category_id }),
          combo_parts: {
            create: comboItemsToInsert
          }
        },
        include: {
          category: { select: CATEGORY_SELECT },
          images: {
            orderBy: { position: 'asc' },
            select: PRODUCT_IMAGES_SELECT
          },
          combo_parts: {
            include: { product: { select: { sku: true, name: true } } }
          }
        }
      });
    });

    await RedisService.setComboStock(comboId, calculatedVirtualStock);

    const oldPartIds = existingCombo.combo_parts.map((cp: any) => cp.product_id);
    if (oldPartIds.length > 0) {
      await RedisService.removeComboDependencies(comboId, oldPartIds);
    }

    await RedisService.registerComboDependencies(comboId, partIdsToRegister);
    triggerB2CRevalidation('products');
    triggerB2CRevalidation(`product-${comboId}`);

    res.status(200).json({
      message: 'Combo actualizado exitosamente.',
      combo: {
        id: updatedCombo.id,
        sku: updatedCombo.sku,
        name: updatedCombo.name,
        description: updatedCombo.description,
        technical_specs: updatedCombo.technical_specs,
        base_price: updatedCombo.base_price,
        category_id: updatedCombo.category_id,
        category: updatedCombo.category,
        images: updatedCombo.images,
        virtual_stock: calculatedVirtualStock
      }
    });
  } catch (error: any) {
    if (handlePrismaUniqueError(error, res)) return;
    console.error('[ProductsController] Error en updateCombo:', error);
    res.status(500).json({ error: 'Error interno al actualizar el combo' });
  }
};

export const getAdminCatalog = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 50;
    const skip = (page - 1) * limit;

    const type = req.query.type as string;

    const whereClause: Prisma.ProductWhereInput = {};
    if (type === 'simple') whereClause.is_combo = false;
    if (type === 'combo') whereClause.is_combo = true;

    const categoryFilter = await buildCategoryWhereFilter(
      req.prisma,
      req.query.category_id as string | undefined,
      req.query.category_slug as string | undefined
    );
    if (categoryFilter) {
      Object.assign(whereClause, categoryFilter);
    }

    const products = await req.prisma.product.findMany({
      skip,
      take: limit,
      where: whereClause,
      select: {
        id: true,
        sku: true,
        name: true,
        description: true,
        technical_specs: true,
        base_price: true,
        physical_stock: true,
        is_combo: true,
        category_id: true,
        category: { select: CATEGORY_SELECT },
        is_active: true,
        purchase_cost: true,
        commission_rate: true,
        images: {
          orderBy: { position: 'asc' },
          select: PRODUCT_IMAGES_SELECT
        },
        combo_parts: {
          include: {
            product: {
              select: { id: true, sku: true, name: true, purchase_cost: true, physical_stock: true, is_active: true }
            }
          }
        }
      },
      orderBy: { created_at: 'desc' }
    });

    const comboIds = products.filter(p => p.is_combo).map(p => p.id);
    const comboStocks = comboIds.length > 0
      ? await RedisService.getMultipleComboStocks(comboIds)
      : {};

    const hydratedProducts = await Promise.all(
      products.map(async (product) => {
        if (product.is_combo) {
          const dynamicCost = product.combo_parts.reduce((acc, part) => {
            return acc + (Number(part.product.purchase_cost) * part.quantity);
          }, 0);

          const virtualStock = await resolveAndSyncComboStock(
            product.id,
            product.combo_parts,
            comboStocks[product.id]
          );

          return {
            ...product,
            physical_stock: virtualStock,
            purchase_cost: new Prisma.Decimal(dynamicCost)
          };
        }

        const { combo_parts, ...simpleProduct } = product;
        return simpleProduct;
      })
    );

    const total = await req.prisma.product.count({ where: whereClause });

    res.status(200).json({
      data: hydratedProducts,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) }
    });
  } catch (error) {
    console.error('[ProductsController] Error en getAdminCatalog:', error);
    res.status(500).json({ error: 'Error al obtener el catálogo B2B' });
  }
};

async function queryFilteredStorefrontProducts(query: Record<string, any>) {
  const whereClause: Prisma.ProductWhereInput = { is_active: true };

  const searchQuery = typeof query.search === 'string' ? query.search.trim() : '';
  if (searchQuery) {
    whereClause.OR = [
      { name: { contains: searchQuery, mode: 'insensitive' } },
      { sku: { contains: searchQuery, mode: 'insensitive' } },
      { description: { contains: searchQuery, mode: 'insensitive' } },
    ];
  }

  if (query.is_combo === 'true') {
    whereClause.is_combo = true;
  }

  const minPrice = query.min_price !== undefined ? Number(query.min_price) : NaN;
  const maxPrice = query.max_price !== undefined ? Number(query.max_price) : NaN;
  if (Number.isFinite(minPrice) || Number.isFinite(maxPrice)) {
    whereClause.base_price = {
      ...(Number.isFinite(minPrice) ? { gte: new Prisma.Decimal(minPrice) } : {}),
      ...(Number.isFinite(maxPrice) ? { lte: new Prisma.Decimal(maxPrice) } : {}),
    };
  }

  const targetCategory = await resolveTargetCategory(
    prismaGlobal,
    query.category_id as string | undefined,
    query.category_slug as string | undefined
  );

  if (targetCategory === undefined) {
    return {
      targetCategory: null,
      effectiveAttributes: [],
      products: [] as any[],
    };
  }

  if (targetCategory) {
    whereClause.category = {
      path: { startsWith: targetCategory.path }
    };
  }

  const effectiveAttributes = targetCategory
    ? await getEffectiveAttributesForCategory(prismaGlobal, targetCategory.id)
    : [];

  const attrNameToKeyMap = new Map<string, string>();
  for (const attr of effectiveAttributes) {
    attrNameToKeyMap.set(normalizeComparable(attr.name), attr.key);
    attrNameToKeyMap.set(normalizeComparable(attr.key), attr.key);
  }

  const sort = typeof query.sort === 'string' ? query.sort : 'newest';
  const orderBy: Prisma.ProductOrderByWithRelationInput =
    sort === 'price_asc'
      ? { base_price: 'asc' }
      : sort === 'price_desc'
      ? { base_price: 'desc' }
      : { created_at: 'desc' };

  const rawProducts = await prismaGlobal.product.findMany({
    where: whereClause,
    orderBy,
    select: {
      id: true,
      sku: true,
      name: true,
      technical_specs: true,
      base_price: true,
      physical_stock: true,
      is_combo: true,
      category_id: true,
      category: { select: CATEGORY_SELECT },
      images: {
        orderBy: { position: 'asc' },
        select: PRODUCT_IMAGES_SELECT
      },
      combo_parts: {
        include: {
          product: {
            select: {
              id: true,
              sku: true,
              name: true,
              physical_stock: true,
              is_active: true
            }
          }
        }
      }
    }
  });

  const comboIds = rawProducts.filter((p) => p.is_combo).map((p) => p.id);
  const comboStocks =
    comboIds.length > 0 ? await RedisService.getMultipleComboStocks(comboIds) : {};

  const hydratedProducts = await Promise.all(
    rawProducts.map(async (product) => {
      const parts = product.combo_parts || [];
      if (product.is_combo) {
        const virtualStock = await resolveAndSyncComboStock(
          product.id,
          parts,
          comboStocks[product.id]
        );
        return {
          ...product,
          combo_parts: parts,
          physical_stock: virtualStock
        };
      }
      return product;
    })
  );

  const availableProducts = hydratedProducts.filter((p) => p.physical_stock > 0);
  const activeAttrFilters = parseAttributeQueryFilters(query);

  const filteredProducts = availableProducts.filter((product) =>
    productMatchesAttributeFilters(product.technical_specs, activeAttrFilters, attrNameToKeyMap)
  );

  return {
    targetCategory,
    effectiveAttributes,
    baseAvailableProducts: availableProducts,
    products: filteredProducts,
  };
}

export const getStorefrontCatalog = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.max(1, parseInt(req.query.limit as string) || 20);
    const skip = (page - 1) * limit;

    const { products } = await queryFilteredStorefrontProducts(req.query);

    const total = products.length;
    const paginated = products.slice(skip, skip + limit);

    const activeRules = await RedisService.getActivePaymentRules();
    const finalProducts = PricingEngine.applyDynamicPricing(paginated, activeRules);

    res.status(200).json({
      data: finalProducts,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      }
    });
  } catch (error) {
    console.error('[ProductsController] Error en getStorefrontCatalog:', error);
    res.status(500).json({ error: 'Error al cargar la vitrina pública' });
  }
};

export const getStorefrontFacets = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      targetCategory,
      effectiveAttributes,
      baseAvailableProducts = [],
      products: currentlyMatchedProducts,
    } = await queryFilteredStorefrontProducts(req.query);

    const activeAttrFilters = parseAttributeQueryFilters(req.query);

    const attrNameToKeyMap = new Map<string, string>();
    for (const attr of effectiveAttributes) {
      attrNameToKeyMap.set(normalizeComparable(attr.name), attr.key);
      attrNameToKeyMap.set(normalizeComparable(attr.key), attr.key);
    }

    const filterableAttributes = effectiveAttributes.filter((attr: any) => attr.is_filterable);

    const facets = filterableAttributes
      .map((attr: any) => {
        const otherFilters: Record<string, string[]> = {};
        for (const [k, vals] of Object.entries(activeAttrFilters)) {
          if (k !== attr.key) {
            otherFilters[k] = vals;
          }
        }

        const candidateProducts = baseAvailableProducts.filter((p) =>
          productMatchesAttributeFilters(p.technical_specs, otherFilters, attrNameToKeyMap)
        );

        const valueCounts = new Map<string, { value: string; count: number }>();

        for (const product of candidateProducts) {
          const specsArray = Array.isArray(product.technical_specs)
            ? (product.technical_specs as Array<{ key?: unknown; attr_key?: unknown; value?: unknown }>)
            : [];
          const matched = specsArray.find((s) => {
            if (!s || typeof s !== 'object') return false;
            const rawKey = normalizeComparable(s.attr_key || s.key);
            const resolvedKey = attrNameToKeyMap.get(rawKey) || rawKey;
            return resolvedKey === attr.key || rawKey === attr.key;
          });

          if (!matched || matched.value === undefined || matched.value === null) continue;
          const displayVal = String(matched.value).trim();
          const normVal = normalizeComparable(displayVal);
          if (!normVal) continue;

          const existing = valueCounts.get(normVal);
          if (existing) {
            existing.count += 1;
          } else {
            valueCounts.set(normVal, { value: displayVal, count: 1 });
          }
        }

        const options = Array.from(valueCounts.values()).sort((a, b) => {
          if (attr.data_type === 'NUMBER') {
            const numA = Number(a.value.replace(',', '.'));
            const numB = Number(b.value.replace(',', '.'));
            if (Number.isFinite(numA) && Number.isFinite(numB)) return numA - numB;
          }
          return a.value.localeCompare(b.value, 'es');
        });

        return {
          id: attr.id,
          key: attr.key,
          name: attr.name,
          data_type: attr.data_type,
          unit: attr.unit,
          options,
        };
      })
      .filter((facet: any) => facet.options.length > 0);

    let minPrice = Infinity;
    let maxPrice = 0;
    for (const product of currentlyMatchedProducts) {
      const price = Number(product.base_price) || 0;
      if (price < minPrice) minPrice = price;
      if (price > maxPrice) maxPrice = price;
    }

    res.status(200).json({
      category: targetCategory
        ? { id: targetCategory.id, name: targetCategory.name, slug: targetCategory.slug }
        : null,
      total_products: currentlyMatchedProducts.length,
      price_range: {
        min: minPrice === Infinity ? 0 : minPrice,
        max: maxPrice,
      },
      attributes: facets,
      facets,
    });
  } catch (error) {
    console.error('[ProductsController] Error en getStorefrontFacets:', error);
    res.status(500).json({ error: 'Error al calcular los filtros disponibles' });
  }
};

export const getStorefrontProductById = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;

    if (!UUID_REGEX.test(id)) {
      res.status(400).json({ error: 'Formato de ID inválido en la URL' });
      return;
    }

    const product = await prismaGlobal.product.findFirst({
      where: { id, is_active: true },
      select: {
        id: true,
        sku: true,
        name: true,
        description: true,
        technical_specs: true,
        base_price: true,
        physical_stock: true,
        is_combo: true,
        category_id: true,
        category: { select: CATEGORY_SELECT },
        images: {
          orderBy: { position: 'asc' },
          select: PRODUCT_IMAGES_SELECT
        },
        combo_parts: {
          include: {
            product: {
              select: { id: true, sku: true, name: true, physical_stock: true, is_active: true }
            }
          }
        }
      }
    });

    if (!product) {
      res.status(404).json({ error: 'Producto no encontrado o inactivo' });
      return;
    }

    let stockToReport = product.physical_stock;
    if (product.is_combo) {
      const cachedStock = await RedisService.getComboStock(product.id);
      stockToReport = await resolveAndSyncComboStock(product.id, product.combo_parts, cachedStock);
    }

    const responsePayload = { ...product, physical_stock: stockToReport };

    const activeRules = await RedisService.getActivePaymentRules();
    const [finalProduct] = PricingEngine.applyDynamicPricing([responsePayload], activeRules);

    res.status(200).json(finalProduct);
  } catch (error) {
    console.error('[ProductsController] Error en getStorefrontProductById:', error);
    res.status(500).json({ error: 'Error al obtener el detalle del producto' });
  }
};