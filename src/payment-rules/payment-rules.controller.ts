import { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prismaGlobal } from '../config/prisma';
import { RedisService } from '../redis/redis.service';
import { triggerB2CRevalidation } from '../utils/revalidate.util';

const VALID_PAYMENT_METHODS = ['MP', 'MOBBEX', 'TRANSFERENCIA', 'CREDITO_CASA'];

export const createPaymentRule = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      payment_method,
      installments,
      coefficient,
      is_global,
      category_id,
      product_id,
    } = req.body;

    if (!VALID_PAYMENT_METHODS.includes(payment_method)) {
      res.status(400).json({ error: 'Método de pago no válido.' });
      return;
    }

    const parsedInstallments = parseInt(installments, 10) || 1;
    if (parsedInstallments < 1 || parsedInstallments > 36) {
      res.status(400).json({ error: 'La cantidad de cuotas debe estar entre 1 y 36.' });
      return;
    }

    const coeffNum = parseFloat(coefficient);
    if (isNaN(coeffNum) || coeffNum < 0.1 || coeffNum > 3.0) {
      res.status(400).json({ error: 'El coeficiente debe ser un decimal entre 0.1000 y 3.0000' });
      return;
    }

    const targets = [is_global === true, !!category_id, !!product_id];
    const activeTargets = targets.filter(Boolean).length;

    if (activeTargets !== 1) {
      res.status(400).json({
        error:
          'Incoherencia jerárquica: La regla debe ser global, O asignarse a una categoría, O asignarse a un producto. Solo una opción a la vez.',
      });
      return;
    }

    const newRule = await req.prisma.paymentRule.create({
      data: {
        payment_method,
        installments: parsedInstallments,
        coefficient: new Prisma.Decimal(coeffNum.toFixed(4)),
        is_global: is_global || false,
        category_id: category_id || null,
        product_id: product_id || null,
        is_active: true,
      },
    });

    await RedisService.invalidatePaymentRules();
    triggerB2CRevalidation('products');

    res.status(201).json({
      message: 'Regla financiera creada exitosamente.',
      data: newRule,
    });
  } catch (error: any) {
    if (error.code === 'P2002') {
      res.status(409).json({
        error: 'Ya existe una regla para este método de pago, cantidad de cuotas y alcance.',
      });
      return;
    }
    console.error('[PaymentRules] Error al crear:', error);
    res.status(500).json({ error: 'Error interno del servidor al crear la regla.' });
  }
};

export const getPaymentRules = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = req.prisma || prismaGlobal;
    const rules = await db.paymentRule.findMany({
      orderBy: { created_at: 'desc' },
      include: {
        category: { select: { name: true, path: true } },
        product: { select: { sku: true, name: true } },
      },
    });

    res.status(200).json({ data: rules });
  } catch (error) {
    console.error('[PaymentRules] Error al obtener:', error);
    res.status(500).json({ error: 'Error al obtener las reglas de pago.' });
  }
};

export const updatePaymentRule = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { coefficient, is_active } = req.body;

    const dataToUpdate: any = {};

    if (coefficient !== undefined) {
      const coeffNum = parseFloat(coefficient);
      if (coeffNum < 0.1 || coeffNum > 3.0) {
        res.status(400).json({ error: 'Coeficiente fuera de rango (0.1 a 3.0)' });
        return;
      }
      dataToUpdate.coefficient = new Prisma.Decimal(coeffNum.toFixed(4));
    }

    if (is_active !== undefined) {
      dataToUpdate.is_active = is_active;
    }

    const updatedRule = await req.prisma.paymentRule.update({
      where: { id },
      data: dataToUpdate,
    });

    await RedisService.invalidatePaymentRules();
    triggerB2CRevalidation('products');

    res.status(200).json({
      message: 'Regla actualizada exitosamente.',
      data: updatedRule,
    });
  } catch (error: any) {
    if (error.code === 'P2025') {
      res.status(404).json({ error: 'La regla no existe.' });
      return;
    }
    res.status(500).json({ error: 'Error al actualizar la regla.' });
  }
};

export const softDeletePaymentRule = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;

    const deletedRule = await req.prisma.paymentRule.update({
      where: { id },
      data: { is_active: false },
    });

    await RedisService.invalidatePaymentRules();
    triggerB2CRevalidation('products');

    res.status(200).json({
      message: 'Regla desactivada correctamente. Se mantendrá en el historial pero el motor la ignorará.',
      data: deletedRule,
    });
  } catch (error: any) {
    if (error.code === 'P2025') res.status(404).json({ error: 'La regla no existe.' });
    else res.status(500).json({ error: 'Error al desactivar la regla.' });
  }
};