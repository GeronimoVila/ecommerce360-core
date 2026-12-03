import { Request, Response } from 'express';
import {
  SupplierDeliveryStatus,
  SupplierPaymentStatus,
  SupplierPaymentTerm,
} from '@prisma/client';
import { RedisService } from '../redis/redis.service';
import { triggerB2CRevalidation } from '../utils/revalidate.util';
import { randomUUID } from 'crypto';
import { R2Service } from '../media/r2.service';

interface RestockItem {
  sku: string;
  quantity: number;
  unit_cost?: number;
}

async function recalculateAffectedCombos(prisma: Request['prisma'], productIds: string[]) {
  const affectedComboIds = new Set<string>();

  for (const prodId of productIds) {
    const combos = await RedisService.getCombosByPart(prodId);
    combos.forEach((comboId) => affectedComboIds.add(comboId));
  }

  for (const comboId of affectedComboIds) {
    const comboRecipe = await prisma.product.findUnique({
      where: { id: comboId },
      select: {
        combo_parts: {
          select: {
            quantity: true,
            product: { select: { physical_stock: true } },
          },
        },
      },
    });

    if (comboRecipe) {
      let minVirtualStock = Infinity;
      for (const part of comboRecipe.combo_parts) {
        const possibleCombos = Math.floor(part.product.physical_stock / part.quantity);
        if (possibleCombos < minVirtualStock) minVirtualStock = possibleCombos;
      }
      await RedisService.setComboStock(comboId, minVirtualStock);
    }
  }

  return affectedComboIds.size;
}

export const processRestock = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      supplier_id,
      provider_name,
      folder_id,
      reference_document,
      invoice_number,
      purchase_date,
      delivery_date,
      delivery_status,
      payment_term,
      payment_due_date,
      payment_date,
      payment_status,
      notes,
      items,
    } = req.body as {
      supplier_id?: string;
      provider_name?: string;
      folder_id?: string;
      reference_document?: string;
      invoice_number?: string;
      purchase_date?: string;
      delivery_date?: string;
      delivery_status?: SupplierDeliveryStatus;
      payment_term?: SupplierPaymentTerm;
      payment_due_date?: string;
      payment_date?: string;
      payment_status?: SupplierPaymentStatus;
      notes?: string;
      items: RestockItem[];
    };

    if (!items || !Array.isArray(items) || items.length === 0) {
      res.status(400).json({ error: 'La compra debe contener al menos un producto (items).' });
      return;
    }

    const invalidItems = items.filter(
      (item) => typeof item.quantity !== 'number' || !Number.isInteger(item.quantity) || item.quantity <= 0
    );

    if (invalidItems.length > 0) {
      res.status(400).json({
        error: 'Todas las cantidades deben ser números enteros mayores a cero (> 0).',
        invalid_items: invalidItems,
      });
      return;
    }

    const skus = items.map((item) => item.sku.toUpperCase());
    const existingProducts = await req.prisma.product.findMany({
      where: { sku: { in: skus } },
      select: { id: true, sku: true, is_combo: true, physical_stock: true, purchase_cost: true },
    });

    if (existingProducts.length !== skus.length) {
      const existingSkus = existingProducts.map((p) => p.sku);
      const missingSkus = skus.filter((s) => !existingSkus.includes(s));
      res.status(404).json({
        error: 'Algunos SKUs no existen en el catálogo.',
        missing_skus: missingSkus,
      });
      return;
    }

    const comboAttempt = existingProducts.find((p) => p.is_combo);
    if (comboAttempt) {
      res.status(400).json({
        error: `El SKU ${comboAttempt.sku} es un Combo. El stock de los combos depende de sus piezas individuales.`,
      });
      return;
    }

    const effectiveDeliveryStatus: SupplierDeliveryStatus =
      delivery_status === 'PENDING' ? 'PENDING' : 'DELIVERED';

    const effectivePaymentTerm: SupplierPaymentTerm = payment_term || 'DAYS_30';
    const effectivePaymentStatus: SupplierPaymentStatus =
      payment_status || (effectivePaymentTerm === 'ADVANCE' ? 'PAID' : 'PENDING');

    const parsedPurchaseDate = purchase_date ? new Date(purchase_date) : new Date();
    const parsedDeliveryDate = delivery_date
      ? new Date(delivery_date)
      : effectiveDeliveryStatus === 'DELIVERED'
      ? parsedPurchaseDate
      : null;

    const parsedPaymentDueDate = payment_due_date ? new Date(payment_due_date) : null;
    const parsedPaymentDate =
      payment_date
        ? new Date(payment_date)
        : effectivePaymentStatus === 'PAID'
        ? parsedPurchaseDate
        : null;

    const { purchase, updatedParts, resolvedProviderName } = await req.prisma.$transaction(
      async (tx) => {
        let resolvedSupplierId: string | null = supplier_id || null;
        let finalProviderName: string | null = provider_name || null;

        if (resolvedSupplierId) {
          const sup = await tx.supplier.findUnique({ where: { id: resolvedSupplierId } });
          if (sup) finalProviderName = sup.name;
        } else if (finalProviderName) {
          const sup = await tx.supplier.findUnique({ where: { name: finalProviderName } });
          if (sup) resolvedSupplierId = sup.id;
        }

        const totalAmount = items.reduce((sum, item) => {
          const prod = existingProducts.find((p) => p.sku === item.sku.toUpperCase())!;
          const cost =
            item.unit_cost !== undefined ? Number(item.unit_cost) : Number(prod.purchase_cost || 0);
          return sum + cost * item.quantity;
        }, 0);

        const createdPurchase = await tx.supplierPurchase.create({
          data: {
            provider_name: finalProviderName,
            supplier_id: resolvedSupplierId,
            folder_id: folder_id || null,
            reference_document: reference_document || invoice_number || null,
            invoice_number: invoice_number || reference_document || null,
            purchase_date: parsedPurchaseDate,
            delivery_date: parsedDeliveryDate,
            delivery_status: effectiveDeliveryStatus,
            payment_term: effectivePaymentTerm,
            payment_due_date: parsedPaymentDueDate,
            payment_date: parsedPaymentDate,
            payment_status: effectivePaymentStatus,
            total_amount: totalAmount,
            notes: notes?.trim() || null,
            stock_applied: effectiveDeliveryStatus === 'DELIVERED',
          },
        });

        const results: Array<{ id: string; sku: string; physical_stock: number }> = [];

        for (const item of items) {
          const dbProduct = existingProducts.find((p) => p.sku === item.sku.toUpperCase())!;
          const unitCost =
            item.unit_cost !== undefined
              ? Number(item.unit_cost)
              : Number(dbProduct.purchase_cost || 0);

          if (effectiveDeliveryStatus === 'DELIVERED') {
            const updatedProduct = await tx.product.update({
              where: { id: dbProduct.id },
              data: {
                physical_stock: { increment: item.quantity },
                ...(item.unit_cost !== undefined && item.unit_cost > 0 && {
                  purchase_cost: item.unit_cost,
                }),
              },
              select: {
                id: true,
                sku: true,
                physical_stock: true,
                low_stock_threshold: true,
                low_stock_alerted: true,
              },
            });

            if (
              updatedProduct.low_stock_alerted &&
              updatedProduct.physical_stock > updatedProduct.low_stock_threshold
            ) {
              await tx.product.update({
                where: { id: dbProduct.id },
                data: { low_stock_alerted: false },
              });
            }

            const stockAfter = updatedProduct.physical_stock;
            const stockBefore = stockAfter - item.quantity;

            await tx.supplierPurchaseItem.create({
              data: {
                purchase_id: createdPurchase.id,
                product_id: dbProduct.id,
                quantity_added: item.quantity,
                unit_cost: unitCost,
                stock_before: stockBefore,
                stock_after: stockAfter,
              },
            });

            results.push({
              id: updatedProduct.id,
              sku: updatedProduct.sku,
              physical_stock: updatedProduct.physical_stock,
            });
          } else {
            await tx.supplierPurchaseItem.create({
              data: {
                purchase_id: createdPurchase.id,
                product_id: dbProduct.id,
                quantity_added: item.quantity,
                unit_cost: unitCost,
                stock_before: dbProduct.physical_stock,
                stock_after: dbProduct.physical_stock,
              },
            });
          }
        }

        return {
          purchase: createdPurchase,
          updatedParts: results,
          resolvedProviderName: finalProviderName,
        };
      }
    );

    let combosRecalculated = 0;
    if (effectiveDeliveryStatus === 'DELIVERED' && updatedParts.length > 0) {
      combosRecalculated = await recalculateAffectedCombos(
        req.prisma,
        updatedParts.map((p) => p.id)
      );
      triggerB2CRevalidation('products');
    }

    res.status(200).json({
      message:
        effectiveDeliveryStatus === 'DELIVERED'
          ? 'Compra registrada y stock actualizado correctamente.'
          : 'Compra registrada como pendiente de entrega (el stock se sumará al confirmar recepción).',
      purchase_id: purchase.id,
      provider: resolvedProviderName || 'No especificado',
      document: invoice_number || reference_document || 'N/A',
      updated_items: updatedParts,
      combos_recalculated: combosRecalculated,
    });
  } catch (error) {
    console.error('[InventoryController] Error en restock:', error);
    res.status(500).json({ error: 'Error interno al procesar la compra a proveedor.' });
  }
};

export const confirmSupplierPurchaseDelivery = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { delivery_date } = req.body as { delivery_date?: string };

    const existing = await req.prisma.supplierPurchase.findUnique({
      where: { id },
      include: { items: true },
    });

    if (!existing) {
      res.status(404).json({ error: 'La compra no existe.' });
      return;
    }

    if (existing.stock_applied || existing.delivery_status === 'DELIVERED') {
      res.status(400).json({ error: 'Esta compra ya fue recibida y aplicada al stock.' });
      return;
    }

    const updatedProductIds = await req.prisma.$transaction(async (tx) => {
      const prodIds: string[] = [];

      for (const item of existing.items) {
        const updatedProduct = await tx.product.update({
          where: { id: item.product_id },
          data: {
            physical_stock: { increment: item.quantity_added },
            ...(Number(item.unit_cost) > 0 && { purchase_cost: item.unit_cost }),
          },
          select: {
            id: true,
            physical_stock: true,
            low_stock_threshold: true,
            low_stock_alerted: true,
          },
        });

        if (
          updatedProduct.low_stock_alerted &&
          updatedProduct.physical_stock > updatedProduct.low_stock_threshold
        ) {
          await tx.product.update({
            where: { id: item.product_id },
            data: { low_stock_alerted: false },
          });
        }

        const stockAfter = updatedProduct.physical_stock;
        const stockBefore = stockAfter - item.quantity_added;

        await tx.supplierPurchaseItem.update({
          where: { id: item.id },
          data: {
            stock_before: stockBefore,
            stock_after: stockAfter,
          },
        });

        prodIds.push(item.product_id);
      }

      await tx.supplierPurchase.update({
        where: { id },
        data: {
          delivery_status: 'DELIVERED',
          delivery_date: delivery_date ? new Date(delivery_date) : new Date(),
          stock_applied: true,
        },
      });

      return prodIds;
    });

    await recalculateAffectedCombos(req.prisma, updatedProductIds);
    triggerB2CRevalidation('products');

    res.status(200).json({
      message: 'Recepción de mercadería confirmada y stock actualizado correctamente.',
    });
  } catch (error) {
    console.error('[InventoryController] Error confirmando entrega:', error);
    res.status(500).json({ error: 'Error interno al confirmar recepción de mercadería.' });
  }
};

export const markSupplierPurchasePaid = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { payment_date, notes } = req.body as { payment_date?: string; notes?: string };

    const updated = await req.prisma.supplierPurchase.update({
      where: { id },
      data: {
        payment_status: 'PAID',
        payment_date: payment_date ? new Date(payment_date) : new Date(),
        ...(notes !== undefined && { notes }),
      },
    });

    res.status(200).json({
      message: 'Pago registrado correctamente.',
      data: updated,
    });
  } catch (error: any) {
    if (error.code === 'P2025') {
      res.status(404).json({ error: 'La compra no existe.' });
      return;
    }
    console.error('[InventoryController] Error registrando pago:', error);
    res.status(500).json({ error: 'Error interno al registrar el pago.' });
  }
};

export const getSupplierPurchases = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 30;
    const skip = (page - 1) * limit;

    const supplierId = req.query.supplier_id as string | undefined;
    const folderId = req.query.folder_id as string | undefined;
    const paymentStatus = req.query.payment_status as SupplierPaymentStatus | undefined;
    const deliveryStatus = req.query.delivery_status as SupplierDeliveryStatus | undefined;
    const search = (req.query.search as string | undefined)?.trim();

    const where: any = {
      ...(supplierId && { supplier_id: supplierId }),
      ...(folderId && { folder_id: folderId }),
      ...(paymentStatus && { payment_status: paymentStatus }),
      ...(deliveryStatus && { delivery_status: deliveryStatus }),
      ...(search && {
        OR: [
          { invoice_number: { contains: search, mode: 'insensitive' } },
          { reference_document: { contains: search, mode: 'insensitive' } },
          { provider_name: { contains: search, mode: 'insensitive' } },
          { supplier: { name: { contains: search, mode: 'insensitive' } } },
          { folder: { name: { contains: search, mode: 'insensitive' } } },
        ],
      }),
    };

    const [purchases, total, allForKpis] = await Promise.all([
      req.prisma.supplierPurchase.findMany({
        where,
        orderBy: [{ purchase_date: 'desc' }, { created_at: 'desc' }],
        skip,
        take: limit,
        include: {
          supplier: { select: { id: true, name: true, tax_id: true, phone: true } },
          folder: { select: { id: true, name: true, brands: true, color: true } },
          items: {
            include: {
              product: {
                select: { id: true, sku: true, name: true },
              },
            },
          },
        },
      }),
      req.prisma.supplierPurchase.count({ where }),
      req.prisma.supplierPurchase.findMany({
        select: {
          total_amount: true,
          payment_status: true,
          payment_due_date: true,
          delivery_status: true,
          purchase_date: true,
        },
      }),
    ]);

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    let monthTotal = 0;
    let pendingPayableAmount = 0;
    let overdueCount = 0;
    let pendingDeliveriesCount = 0;

    for (const p of allForKpis) {
      const amount = Number(p.total_amount || 0);
      if (new Date(p.purchase_date) >= startOfMonth) {
        monthTotal += amount;
      }
      if (p.payment_status !== 'PAID') {
        pendingPayableAmount += amount;
        if (p.payment_due_date && new Date(p.payment_due_date) < now) {
          overdueCount++;
        }
      }
      if (p.delivery_status === 'PENDING') {
        pendingDeliveriesCount++;
      }
    }

    const formattedPurchases = purchases.map((purchase) => {
      const isOverdue =
        purchase.payment_status !== 'PAID' &&
        purchase.payment_due_date !== null &&
        new Date(purchase.payment_due_date) < now;

      return {
        id: purchase.id,
        supplier_id: purchase.supplier_id,
        provider: purchase.supplier?.name || purchase.provider_name || 'Desconocido',
        folder: purchase.folder
          ? {
              id: purchase.folder.id,
              name: purchase.folder.name,
              brands: purchase.folder.brands,
              color: purchase.folder.color,
            }
          : null,
        invoice_number: purchase.invoice_number || purchase.reference_document || 'S/D',
        document: purchase.reference_document || purchase.invoice_number || 'S/D',
        document_url: purchase.document_url,
        purchase_date: purchase.purchase_date,
        delivery_date: purchase.delivery_date,
        delivery_status: purchase.delivery_status,
        payment_term: purchase.payment_term,
        payment_due_date: purchase.payment_due_date,
        payment_date: purchase.payment_date,
        payment_status: isOverdue ? 'OVERDUE' : purchase.payment_status,
        total_amount: Number(purchase.total_amount),
        notes: purchase.notes,
        stock_applied: purchase.stock_applied,
        date: purchase.purchase_date,
        total_items_types: purchase.items.length,
        total_units: purchase.items.reduce((acc, i) => acc + i.quantity_added, 0),
        details: purchase.items.map((item) => ({
          product_id: item.product_id,
          sku: item.product.sku,
          name: item.product.name,
          quantity_added: item.quantity_added,
          unit_cost: Number(item.unit_cost),
          subtotal: Number(item.unit_cost) * item.quantity_added,
          stock_transition: purchase.stock_applied
            ? `${item.stock_before} -> ${item.stock_after}`
            : 'Pendiente de recepción',
        })),
      };
    });

    res.status(200).json({
      data: formattedPurchases,
      kpis: {
        month_total: monthTotal,
        pending_payable_amount: pendingPayableAmount,
        overdue_count: overdueCount,
        pending_deliveries_count: pendingDeliveriesCount,
      },
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('[InventoryController] Error al obtener el historial de compras:', error);
    res.status(500).json({ error: 'Error al obtener el historial de compras a proveedores.' });
  }
};

export const updateSupplierPurchaseMetadata = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const id = req.params.id as string;
    const {
      provider_name,
      reference_document,
      invoice_number,
      folder_id,
      delivery_date,
      payment_term,
      payment_due_date,
      notes,
      items,
      quantity,
    } = req.body;

    if (items !== undefined || quantity !== undefined) {
      res.status(403).json({
        error:
          'No se pueden modificar las cantidades o productos de una compra ya procesada. Para corregir stock, realizá un Ajuste de Inventario.',
      });
      return;
    }

    const updatedPurchase = await req.prisma.supplierPurchase.update({
      where: { id },
      data: {
        ...(provider_name !== undefined && { provider_name }),
        ...(reference_document !== undefined && { reference_document }),
        ...(invoice_number !== undefined && { invoice_number }),
        ...(folder_id !== undefined && { folder_id: folder_id || null }),
        ...(delivery_date !== undefined && {
          delivery_date: delivery_date ? new Date(delivery_date) : null,
        }),
        ...(payment_term !== undefined && { payment_term }),
        ...(payment_due_date !== undefined && {
          payment_due_date: payment_due_date ? new Date(payment_due_date) : null,
        }),
        ...(notes !== undefined && { notes }),
      },
    });

    res.status(200).json({
      message: 'Metadatos de la compra actualizados correctamente.',
      data: updatedPurchase,
    });
  } catch (error: any) {
    if (error.code === 'P2025') {
      res.status(404).json({ error: 'La compra de proveedor no existe.' });
      return;
    }
    console.error('[InventoryController] Error al actualizar compra:', error);
    res.status(500).json({ error: 'Error interno al actualizar los metadatos de la compra.' });
  }
};

const MAX_PDF_SIZE_BYTES = 10 * 1024 * 1024;

export const requestPurchaseDocumentUpload = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    if (!R2Service.isConfigured()) {
      res.status(503).json({
        error: 'El almacenamiento Cloudflare R2 no está configurado en el servidor.',
      });
      return;
    }

    const id = req.params.id as string;
    const { contentType, fileSize } = req.body as {
      contentType?: string;
      fileSize?: number;
    };

    if (contentType !== 'application/pdf') {
      res.status(400).json({
        error: 'Solo se permiten archivos en formato PDF (application/pdf).',
      });
      return;
    }

    const parsedSize = Number(fileSize);
    if (!Number.isFinite(parsedSize) || parsedSize <= 0 || parsedSize > MAX_PDF_SIZE_BYTES) {
      res.status(400).json({
        error: 'El tamaño del PDF debe ser mayor a 0 bytes y no superar los 10 MB.',
      });
      return;
    }

    const purchase = await req.prisma.supplierPurchase.findUnique({
      where: { id },
      select: { id: true },
    });

    if (!purchase) {
      res.status(404).json({ error: 'La compra de proveedor no existe.' });
      return;
    }

    const now = new Date();
    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    const storageKey = `supplier-invoices/${year}/${month}/${randomUUID()}.pdf`;

    const { uploadUrl, publicUrl } = await R2Service.createPresignedUploadUrl({
      storageKey,
      contentType: 'application/pdf',
      contentLength: parsedSize,
    });

    res.status(201).json({
      uploadUrl,
      publicUrl,
      storageKey,
    });
  } catch (error) {
    console.error('[InventoryController.requestPurchaseDocumentUpload] Error:', error);
    res.status(500).json({ error: 'No se pudo generar la URL de subida del PDF.' });
  }
};

export const attachPurchaseDocument = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { document_url } = req.body as { document_url?: string };

    if (!document_url || typeof document_url !== 'string') {
      res.status(400).json({ error: 'La URL del documento PDF es obligatoria.' });
      return;
    }

    const updated = await req.prisma.supplierPurchase.update({
      where: { id },
      data: { document_url: document_url.trim() },
    });

    res.status(200).json({
      message: 'Comprobante PDF adjuntado correctamente.',
      document_url: updated.document_url,
    });
  } catch (error: any) {
    if (error.code === 'P2025') {
      res.status(404).json({ error: 'La compra no existe.' });
      return;
    }
    console.error('[InventoryController.attachPurchaseDocument] Error:', error);
    res.status(500).json({ error: 'Error interno al vincular el PDF.' });
  }
};