import { Request, Response } from 'express';
import { SupplierPaymentTerm } from '@prisma/client';

const VALID_PAYMENT_TERMS: SupplierPaymentTerm[] = [
  'ADVANCE',
  'CASH_ON_DELIVERY',
  'DAYS_15',
  'DAYS_30',
  'DAYS_60',
  'CUSTOM',
];

export const getSuppliers = async (req: Request, res: Response): Promise<void> => {
  try {
    const suppliers = await req.prisma.supplier.findMany({
      orderBy: { name: 'asc' },
      include: {
        folders: {
          orderBy: { created_at: 'asc' },
          include: {
            products: {
              orderBy: { added_at: 'desc' },
              include: {
                product: {
                  select: {
                    id: true,
                    sku: true,
                    name: true,
                    purchase_cost: true,
                    base_price: true,
                    physical_stock: true,
                    is_active: true,
                    images: {
                      where: { is_primary: true },
                      take: 1,
                      select: { url: true },
                    },
                  },
                },
              },
            },
          },
        },
        purchases: {
          select: {
            id: true,
            total_amount: true,
            payment_status: true,
            delivery_status: true,
            purchase_date: true,
            created_at: true,
          },
          orderBy: { created_at: 'desc' },
        },
      },
    });

    const formatted = suppliers.map((s) => {
      const pendingDebt = s.purchases
        .filter((p) => p.payment_status !== 'PAID')
        .reduce((acc, p) => acc + Number(p.total_amount || 0), 0);

      const pendingDeliveries = s.purchases.filter(
        (p) => p.delivery_status === 'PENDING'
      ).length;

      return {
        id: s.id,
        name: s.name,
        tax_id: s.tax_id,
        contact_name: s.contact_name,
        email: s.email,
        phone: s.phone,
        default_payment_term: s.default_payment_term,
        default_credit_days: s.default_credit_days,
        notes: s.notes,
        is_active: s.is_active,
        created_at: s.created_at,
        stats: {
          folders_count: s.folders.length,
          purchases_count: s.purchases.length,
          pending_debt: pendingDebt,
          pending_deliveries: pendingDeliveries,
          last_purchase_date: s.purchases[0]?.purchase_date || s.purchases[0]?.created_at || null,
        },
        folders: s.folders.map((f) => ({
          id: f.id,
          supplier_id: f.supplier_id,
          name: f.name,
          brands: f.brands,
          description: f.description,
          color: f.color,
          products_count: f.products.length,
          products: f.products.map((fp) => ({
            product_id: fp.product_id,
            notes: fp.notes,
            sku: fp.product.sku,
            name: fp.product.name,
            purchase_cost: Number(fp.product.purchase_cost),
            base_price: Number(fp.product.base_price),
            physical_stock: fp.product.physical_stock,
            is_active: fp.product.is_active,
            image_url: fp.product.images[0]?.url || null,
          })),
        })),
      };
    });

    res.status(200).json(formatted);
  } catch (error) {
    console.error('[SupplierController] Error obteniendo proveedores:', error);
    res.status(500).json({ error: 'Error interno al obtener proveedores' });
  }
};

export const createSupplier = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      name,
      tax_id,
      contact_name,
      email,
      phone,
      default_payment_term,
      default_credit_days,
      notes,
    } = req.body;

    if (!name || !name.trim()) {
      res.status(400).json({ error: 'El nombre / razón social es obligatorio' });
      return;
    }

    const paymentTerm: SupplierPaymentTerm = VALID_PAYMENT_TERMS.includes(default_payment_term)
      ? default_payment_term
      : 'DAYS_30';

    const newSupplier = await req.prisma.supplier.create({
      data: {
        name: name.trim(),
        tax_id: tax_id?.trim() || null,
        contact_name: contact_name?.trim() || null,
        email: email?.trim() || null,
        phone: phone?.trim() || null,
        default_payment_term: paymentTerm,
        default_credit_days:
          default_credit_days !== undefined && default_credit_days !== null
            ? Number(default_credit_days)
            : 30,
        notes: notes?.trim() || null,
      },
    });

    res.status(201).json(newSupplier);
  } catch (error: any) {
    if (error.code === 'P2002') {
      res.status(409).json({ error: 'Ya existe un proveedor con ese nombre' });
      return;
    }
    console.error('[SupplierController] Error creando proveedor:', error);
    res.status(500).json({ error: 'Error interno al crear el proveedor' });
  }
};

export const updateSupplier = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const {
      name,
      tax_id,
      contact_name,
      email,
      phone,
      default_payment_term,
      default_credit_days,
      notes,
      is_active,
    } = req.body;

    const updated = await req.prisma.supplier.update({
      where: { id },
      data: {
        ...(name !== undefined && { name: name.trim() }),
        ...(tax_id !== undefined && { tax_id: tax_id?.trim() || null }),
        ...(contact_name !== undefined && { contact_name: contact_name?.trim() || null }),
        ...(email !== undefined && { email: email?.trim() || null }),
        ...(phone !== undefined && { phone: phone?.trim() || null }),
        ...(default_payment_term !== undefined &&
          VALID_PAYMENT_TERMS.includes(default_payment_term) && {
            default_payment_term,
          }),
        ...(default_credit_days !== undefined && {
          default_credit_days: Number(default_credit_days),
        }),
        ...(notes !== undefined && { notes: notes?.trim() || null }),
        ...(is_active !== undefined && { is_active: Boolean(is_active) }),
      },
    });

    res.status(200).json(updated);
  } catch (error: any) {
    if (error.code === 'P2025') {
      res.status(404).json({ error: 'Proveedor no encontrado' });
      return;
    }
    if (error.code === 'P2002') {
      res.status(409).json({ error: 'Ya existe otro proveedor con ese nombre' });
      return;
    }
    console.error('[SupplierController] Error actualizando proveedor:', error);
    res.status(500).json({ error: 'Error interno al actualizar proveedor' });
  }
};

export const createSupplierFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const supplierId = req.params.id as string;
    const { name, brands, description, color, product_ids } = req.body as {
      name: string;
      brands?: string;
      description?: string;
      color?: string;
      product_ids?: string[];
    };

    if (!name || !name.trim()) {
      res.status(400).json({ error: 'El nombre de la carpeta es obligatorio' });
      return;
    }

    const folder = await req.prisma.supplierFolder.create({
      data: {
        supplier_id: supplierId,
        name: name.trim(),
        brands: brands?.trim() || null,
        description: description?.trim() || null,
        color: color || 'indigo',
        ...(Array.isArray(product_ids) &&
          product_ids.length > 0 && {
            products: {
              create: product_ids.map((productId) => ({
                product_id: productId,
              })),
            },
          }),
      },
      include: {
        products: {
          include: {
            product: {
              select: { id: true, sku: true, name: true, physical_stock: true, purchase_cost: true },
            },
          },
        },
      },
    });

    res.status(201).json(folder);
  } catch (error: any) {
    if (error.code === 'P2002') {
      res.status(409).json({ error: 'Este proveedor ya tiene una carpeta con ese nombre' });
      return;
    }
    if (error.code === 'P2003') {
      res.status(404).json({ error: 'Proveedor o producto no encontrado' });
      return;
    }
    console.error('[SupplierController] Error creando carpeta:', error);
    res.status(500).json({ error: 'Error interno al crear la carpeta del proveedor' });
  }
};

export const updateSupplierFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const folderId = req.params.folderId as string;
    const { name, brands, description, color, product_ids } = req.body as {
      name?: string;
      brands?: string;
      description?: string;
      color?: string;
      product_ids?: string[];
    };

    const updated = await req.prisma.$transaction(async (tx) => {
      if (Array.isArray(product_ids)) {
        await tx.supplierFolderProduct.deleteMany({
          where: { folder_id: folderId },
        });
        if (product_ids.length > 0) {
          await tx.supplierFolderProduct.createMany({
            data: product_ids.map((productId) => ({
              folder_id: folderId,
              product_id: productId,
            })),
            skipDuplicates: true,
          });
        }
      }

      return tx.supplierFolder.update({
        where: { id: folderId },
        data: {
          ...(name !== undefined && name.trim() && { name: name.trim() }),
          ...(brands !== undefined && { brands: brands?.trim() || null }),
          ...(description !== undefined && { description: description?.trim() || null }),
          ...(color !== undefined && { color }),
        },
      });
    });

    res.status(200).json(updated);
  } catch (error: any) {
    if (error.code === 'P2025') {
      res.status(404).json({ error: 'Carpeta no encontrada' });
      return;
    }
    if (error.code === 'P2002') {
      res.status(409).json({ error: 'Ya existe otra carpeta con ese nombre en este proveedor' });
      return;
    }
    console.error('[SupplierController] Error actualizando carpeta:', error);
    res.status(500).json({ error: 'Error interno al actualizar la carpeta' });
  }
};

export const deleteSupplierFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const folderId = req.params.folderId as string;
    await req.prisma.supplierFolder.delete({ where: { id: folderId } });
    res.status(200).json({ message: 'Carpeta eliminada correctamente' });
  } catch (error: any) {
    if (error.code === 'P2025') {
      res.status(404).json({ error: 'Carpeta no encontrada' });
      return;
    }
    console.error('[SupplierController] Error eliminando carpeta:', error);
    res.status(500).json({ error: 'Error interno al eliminar la carpeta' });
  }
};