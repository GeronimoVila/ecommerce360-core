import { Request, Response } from 'express';
import { NotificationType, Role } from '@prisma/client';
import { randomUUID } from 'crypto';
import { prismaGlobal } from '../config/prisma';
import { NotificationsService } from '../notifications/notifications.service';
import { R2Service } from '../media/r2.service';

const MAX_PDF_SIZE_BYTES = 10 * 1024 * 1024;

export const getCreditPlans = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user?.sub;
    const userRole = req.user?.role;

    if (!userId || (userRole !== 'ADMIN' && userRole !== 'SELLER')) {
      res.status(403).json({ error: 'Permisos insuficientes.' });
      return;
    }

    const statusParam = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : 'ALL';
    const searchParam = typeof req.query.search === 'string' ? req.query.search.trim() : '';

    const whereClause: any = {};

    if (userRole === 'SELLER') {
      const sellerProfile = await prismaGlobal.sellerProfile.findUnique({
        where: { user_id: userId },
        select: { id: true },
      });
      if (!sellerProfile) {
        res.status(200).json({ success: true, data: [] });
        return;
      }
      whereClause.authorized_by_seller_id = sellerProfile.id;
    }

    if (['ACTIVE', 'COMPLETED', 'DEFAULTED', 'CANCELED'].includes(statusParam)) {
      whereClause.status = statusParam;
    }

    if (searchParam) {
      whereClause.OR = [
        {
          customer: {
            OR: [
              { first_name: { contains: searchParam, mode: 'insensitive' } },
              { last_name: { contains: searchParam, mode: 'insensitive' } },
              { dni: { contains: searchParam, mode: 'insensitive' } },
              { user: { email: { contains: searchParam, mode: 'insensitive' } } },
            ],
          },
        },
        {
          authorized_seller: {
            OR: [
              { first_name: { contains: searchParam, mode: 'insensitive' } },
              { last_name: { contains: searchParam, mode: 'insensitive' } },
            ],
          },
        },
      ];
    }

    const plans = await prismaGlobal.creditPlan.findMany({
      where: whereClause,
      orderBy: { created_at: 'desc' },
      include: {
        customer: {
          select: {
            id: true,
            dni: true,
            first_name: true,
            last_name: true,
            phone: true,
            user: { select: { email: true } },
          },
        },
        authorized_seller: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            ref_code: true,
          },
        },
        order: {
          select: {
            id: true,
            created_at: true,
            items: {
              select: {
                quantity: true,
                unit_price: true,
                product: { select: { name: true, sku: true } },
              },
            },
          },
        },
        installments: {
          orderBy: { installment_number: 'asc' },
        },
      },
    });

    const formatted = plans.map((plan) => {
      const paidInstallments = plan.installments.filter((i) => i.status === 'PAID');
      const paidTotal = paidInstallments.reduce((acc, i) => acc + Number(i.paid_amount ?? i.amount), 0);
      const pendingTotal = Math.max(0, Math.round((Number(plan.total_financed) - paidTotal) * 100) / 100);
      const overdueCount = plan.installments.filter((i) => i.status === 'OVERDUE').length;

      return {
        id: plan.id,
        order_id: plan.order_id,
        order_number: plan.order_id.slice(0, 8).toUpperCase(),
        status: plan.status,
        base_order_amount: Number(plan.base_order_amount),
        down_payment: Number(plan.down_payment),
        down_payment_method: plan.down_payment_method,
        financed_principal: Number(plan.financed_principal),
        applied_coefficient: Number(plan.applied_coefficient),
        total_financed: Number(plan.total_financed),
        paid_total: Math.round(paidTotal * 100) / 100,
        pending_total: pendingTotal,
        installments_count: plan.installments_count,
        paid_count: paidInstallments.length,
        overdue_count: overdueCount,
        notes: plan.notes,
        created_at: plan.created_at,
        customer: {
          id: plan.customer.id,
          dni: plan.customer.dni,
          name:
            `${plan.customer.first_name || ''} ${plan.customer.last_name || ''}`.trim() ||
            plan.customer.user?.email ||
            'Cliente',
          email: plan.customer.user?.email || null,
          phone: plan.customer.phone || null,
        },
        authorized_seller: {
          id: plan.authorized_seller.id,
          name: `${plan.authorized_seller.first_name} ${plan.authorized_seller.last_name}`.trim(),
          ref_code: plan.authorized_seller.ref_code,
        },
        items: plan.order.items.map((item) => ({
          name: item.product?.name || 'Producto',
          sku: item.product?.sku || 'N/A',
          quantity: item.quantity,
          unit_price: Number(item.unit_price),
        })),
        installments: plan.installments.map((inst) => ({
          id: inst.id,
          installment_number: inst.installment_number,
          amount: Number(inst.amount),
          due_date: inst.due_date,
          status: inst.status,
          paid_at: inst.paid_at,
          paid_amount: inst.paid_amount ? Number(inst.paid_amount) : null,
          collection_method: inst.collection_method,
          transaction_ref: inst.transaction_ref,
          receipt_url: inst.receipt_url,
          collected_by_user_id: inst.collected_by_user_id,
          notes: inst.notes,
        })),
      };
    });

    res.status(200).json({ success: true, data: formatted });
  } catch (error) {
    console.error('[CreditsController.getCreditPlans] Error:', error);
    res.status(500).json({ error: 'Error interno al consultar los créditos de la casa.' });
  }
};

export const payCreditInstallment = async (req: Request, res: Response): Promise<void> => {
  try {
    const collectorUserId = req.user?.sub;
    const collectorRole = req.user?.role;
    const installmentId = req.params.installmentId as string;

    if (!collectorUserId || (collectorRole !== 'ADMIN' && collectorRole !== 'SELLER')) {
      res.status(403).json({ error: 'Permisos insuficientes para registrar cobros.' });
      return;
    }

    const {
      collection_method = 'EFECTIVO',
      transaction_ref,
      receipt_url,
      notes,
    } = req.body as {
      collection_method?: string;
      transaction_ref?: string;
      receipt_url?: string;
      notes?: string;
    };

    const VALID_COLLECTION_METHODS = ['EFECTIVO', 'TRANSFERENCIA', 'MP', 'OTRO'];
    const normalizedMethod = String(collection_method || 'EFECTIVO').toUpperCase();
    if (!VALID_COLLECTION_METHODS.includes(normalizedMethod)) {
      res.status(400).json({ error: 'Medio de cobro no válido.' });
      return;
    }

    const installment = await prismaGlobal.creditInstallment.findUnique({
      where: { id: installmentId },
      include: {
        credit_plan: {
          include: {
            customer: { select: { user_id: true, first_name: true, last_name: true } },
            authorized_seller: { select: { id: true, user_id: true } },
            installments: true,
          },
        },
      },
    });

    if (!installment) {
      res.status(404).json({ error: 'Cuota no encontrada.' });
      return;
    }

    if (collectorRole === 'SELLER') {
      const sellerProfile = await prismaGlobal.sellerProfile.findUnique({
        where: { user_id: collectorUserId },
        select: { id: true },
      });

      if (!sellerProfile || installment.credit_plan.authorized_by_seller_id !== sellerProfile.id) {
        res.status(403).json({
          error: 'Solo puedes cobrar cuotas de créditos otorgados por tu cuenta o a través de Administración.',
        });
        return;
      }
    }

    if (installment.status === 'PAID') {
      res.status(409).json({ error: 'Esta cuota ya fue cobrada previamente.' });
      return;
    }

    if (installment.status === 'CANCELED') {
      res.status(400).json({ error: 'No se puede cobrar una cuota cancelada.' });
      return;
    }

    const paidAt = new Date();

    const updatedPlanStatus = await prismaGlobal.$transaction(async (tx) => {
      await tx.creditInstallment.update({
        where: { id: installment.id },
        data: {
          status: 'PAID',
          paid_at: paidAt,
          paid_amount: installment.amount,
          collection_method: normalizedMethod,
          transaction_ref: transaction_ref?.trim() || null,
          receipt_url: receipt_url?.trim() || null,
          collected_by_user_id: collectorUserId,
          notes: notes?.trim() || null,
        },
      });

      const remaining = await tx.creditInstallment.findMany({
        where: {
          credit_plan_id: installment.credit_plan_id,
          id: { not: installment.id },
        },
        select: { status: true },
      });

      const hasUnpaid = remaining.some((r) => r.status === 'PENDING' || r.status === 'OVERDUE');
      const hasOverdue = remaining.some((r) => r.status === 'OVERDUE');

      const nextStatus = !hasUnpaid ? 'COMPLETED' : hasOverdue ? 'DEFAULTED' : 'ACTIVE';

      await tx.creditPlan.update({
        where: { id: installment.credit_plan_id },
        data: { status: nextStatus },
      });

      return nextStatus;
    });

    const shortOrderId = installment.credit_plan.order_id.slice(0, 8).toUpperCase();

    if (installment.credit_plan.customer?.user_id) {
      await NotificationsService.notify({
        userId: installment.credit_plan.customer.user_id,
        role: Role.CUSTOMER,
        type: NotificationType.ORDER_PAID,
        title: `Cuota ${installment.installment_number}/${installment.credit_plan.installments_count} registrada (#${shortOrderId})`,
        message: `Registramos el pago de $${Number(installment.amount).toFixed(2)} (${normalizedMethod}).`,
        actionUrl: `/mis-compras?orderId=${installment.credit_plan.order_id}`,
        metadata: {
          credit_plan_id: installment.credit_plan_id,
          installment_id: installment.id,
          installment_number: installment.installment_number,
          amount: Number(installment.amount),
        },
        dedupKey: `credit_installment_paid:${installment.id}`,
      });
    }

    res.status(200).json({
      success: true,
      message: `Cuota ${installment.installment_number}/${installment.credit_plan.installments_count} cobrada con éxito.`,
      plan_status: updatedPlanStatus,
    });
  } catch (error) {
    console.error('[CreditsController.payCreditInstallment] Error:', error);
    res.status(500).json({ error: 'Error interno al registrar el pago de la cuota.' });
  }
};

export const requestInstallmentReceiptUpload = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!R2Service.isConfigured()) {
      res.status(503).json({ error: 'Cloudflare R2 no está configurado en el servidor.' });
      return;
    }

    const installmentId = req.params.installmentId as string;
    const { contentType, fileSize } = req.body as { contentType?: string; fileSize?: number };

    if (contentType !== 'application/pdf') {
      res.status(400).json({ error: 'Solo se permiten comprobantes en formato PDF.' });
      return;
    }

    const parsedSize = Number(fileSize);
    if (!Number.isFinite(parsedSize) || parsedSize <= 0 || parsedSize > MAX_PDF_SIZE_BYTES) {
      res.status(400).json({ error: 'El PDF debe pesar entre 1 byte y 10 MB.' });
      return;
    }

    const exists = await prismaGlobal.creditInstallment.findUnique({
      where: { id: installmentId },
      select: { id: true },
    });

    if (!exists) {
      res.status(404).json({ error: 'Cuota no encontrada.' });
      return;
    }

    const now = new Date();
    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    const storageKey = `credit-receipts/${year}/${month}/${randomUUID()}.pdf`;

    const { uploadUrl, publicUrl } = await R2Service.createPresignedUploadUrl({
      storageKey,
      contentType: 'application/pdf',
      contentLength: parsedSize,
    });

    res.status(201).json({ uploadUrl, publicUrl, storageKey });
  } catch (error) {
    console.error('[CreditsController.requestInstallmentReceiptUpload] Error:', error);
    res.status(500).json({ error: 'No se pudo generar la URL de subida del comprobante.' });
  }
};

export const checkCustomerCreditStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const customerId = req.params.customerId as string;

    const customer = await prismaGlobal.customerProfile.findFirst({
      where: { OR: [{ id: customerId }, { user_id: customerId }] },
      select: { id: true, dni: true, first_name: true, last_name: true },
    });

    if (!customer) {
      res.status(404).json({ error: 'Cliente no encontrado.' });
      return;
    }

    const activePlans = await prismaGlobal.creditPlan.findMany({
      where: {
        customer_id: customer.id,
        status: { in: ['ACTIVE', 'DEFAULTED'] },
      },
      include: {
        installments: true,
      },
    });

    let totalDebt = 0;
    let overdueCount = 0;

    for (const plan of activePlans) {
      for (const inst of plan.installments) {
        if (inst.status === 'PENDING' || inst.status === 'OVERDUE') {
          totalDebt += Number(inst.amount);
        }
        if (inst.status === 'OVERDUE') {
          overdueCount += 1;
        }
      }
    }

    res.status(200).json({
      success: true,
      customer_id: customer.id,
      eligible: overdueCount === 0,
      active_plans_count: activePlans.length,
      overdue_installments_count: overdueCount,
      pending_debt: Math.round(totalDebt * 100) / 100,
    });
  } catch (error) {
    console.error('[CreditsController.checkCustomerCreditStatus] Error:', error);
    res.status(500).json({ error: 'Error al consultar el historial crediticio del cliente.' });
  }
};