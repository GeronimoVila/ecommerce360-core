import { Request, Response } from 'express';
import { NotificationType, Role } from '@prisma/client';
import { prismaGlobal } from '../config/prisma';
import { createMpPreference, getMpPaymentById } from './mercadopago.service';
import { generateMobbexSessionForOrder } from '../mobbex/mobbex.controller';
import { RedisService } from '../redis/redis.service';
import { PricingEngine } from '../products/pricing.engine';
import { NotificationsService } from '../notifications/notifications.service';

const BUDGET_EXPIRATION_HOURS = 48;
const TX_OPTIONS = {
  maxWait: 10000,
  timeout: 20000,
};

function getAvailableStockForProduct(product: {
  is_combo: boolean;
  physical_stock: number;
  combo_parts?: Array<{
    quantity: number;
    product: { physical_stock: number };
  }>;
}): number {
  if (!product.is_combo) {
    return product.physical_stock;
  }

  if (!product.combo_parts || product.combo_parts.length === 0) {
    return 0;
  }

  const maxAssemblies = product.combo_parts.map((part) =>
    part.quantity > 0 ? Math.floor(part.product.physical_stock / part.quantity) : 0
  );

  return Math.min(...maxAssemblies);
}

export const createBudget = async (req: Request, res: Response): Promise<Response | void> => {
  try {
    const userId = req.user?.sub;

    if (!userId) {
      return res.status(401).json({ error: 'Token inválido o malformado: No se encontró el claim sub.' });
    }

    const {
      items,
      customerId,
      paymentMethod,
      installments = 1,
      downPayment = 0,
      downPaymentMethod = 'EFECTIVO',
      creditNotes,
    } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'El presupuesto debe contener al menos un producto.' });
    }

    const sellerProfile = await req.prisma.sellerProfile.findUnique({
      where: { user_id: userId },
    });

    if (!sellerProfile) {
      return res.status(403).json({ error: 'Perfil de vendedor no encontrado o inactivo.' });
    }

    const activePaymentMethod = paymentMethod || 'MP';
    const isHouseCredit = activePaymentMethod === 'CREDITO_CASA';
    const effectiveInstallments = Math.max(1, Number(installments) || 1);

    if (isHouseCredit && (!customerId || typeof customerId !== 'string' || customerId.trim() === '')) {
      return res.status(400).json({
        error: 'Para habilitar Crédito de la Casa debes asociar el pedido a un cliente registrado.',
      });
    }

    let validCustomerId: string | null = null;
    let validCustomerUserId: string | null = null;
    let customerDisplayName = 'Cliente';

    if (customerId && typeof customerId === 'string' && customerId.trim() !== '') {
      const cleanCustomerId = customerId.trim();

      const customerProfile = await req.prisma.customerProfile.findFirst({
        where: {
          OR: [{ id: cleanCustomerId }, { user_id: cleanCustomerId }],
        },
        select: {
          id: true,
          user_id: true,
          first_name: true,
          last_name: true,
          user: { select: { email: true } },
        },
      });

      if (!customerProfile) {
        return res.status(400).json({
          error: 'Cliente no válido.',
          details: `No se encontró un CustomerProfile con el ID enviado: ${cleanCustomerId}`,
        });
      }

      validCustomerId = customerProfile.id;
      validCustomerUserId = customerProfile.user_id;
      customerDisplayName =
        `${customerProfile.first_name || ''} ${customerProfile.last_name || ''}`.trim() ||
        customerProfile.user?.email ||
        'Cliente';
    }

    if (isHouseCredit && validCustomerId) {
      const overdueCount = await prismaGlobal.creditInstallment.count({
        where: {
          status: 'OVERDUE',
          credit_plan: {
            customer_id: validCustomerId,
            status: { in: ['ACTIVE', 'DEFAULTED'] },
          },
        },
      });

      if (overdueCount > 0) {
        return res.status(409).json({
          error: `El cliente ${customerDisplayName} posee ${overdueCount} ${
            overdueCount === 1 ? 'cuota vencida impaga' : 'cuotas vencidas impagas'
          }. Debe regularizar su deuda antes de otorgar un nuevo Crédito de la Casa.`,
        });
      }
    }

    const productIds = items.map((i: { productId: string }) => i.productId);
    const dbProducts = await prismaGlobal.product.findMany({
      where: {
        id: { in: productIds },
        is_active: true,
      },
      include: {
        category: {
          select: { id: true, path: true },
        },
        combo_parts: {
          include: {
            product: {
              select: { physical_stock: true },
            },
          },
        },
      },
    });

    if (dbProducts.length !== items.length) {
      return res.status(400).json({ error: 'Discrepancia en catálogo: Productos inactivos o inexistentes.' });
    }

    for (const frontendItem of items) {
      const dbProduct = dbProducts.find((p) => p.id === frontendItem.productId)!;
      const available = getAvailableStockForProduct(dbProduct);
      const requestedQty = Number(frontendItem.quantity);

      if (available < requestedQty) {
        return res.status(409).json({
          error: 'Quiebre de stock.',
          details: `Stock insuficiente para "${dbProduct.name}" (disponible: ${available}, solicitado: ${requestedQty}).`,
        });
      }
    }

    const activeRules = await RedisService.getActivePaymentRules();

    if (isHouseCredit) {
      const hasHouseCreditRule = activeRules.some(
        (r) =>
          r.is_active &&
          r.payment_method === 'CREDITO_CASA' &&
          Number(r.installments) === effectiveInstallments
      );

      if (!hasHouseCreditRule) {
        return res.status(400).json({
          error: `No existe un plan de Crédito de la Casa habilitado por Administración para ${effectiveInstallments} ${
            effectiveInstallments === 1 ? 'cuota' : 'cuotas'
          }.`,
        });
      }

      let baseOrderTotal = 0;
      let baseCommissionTotal = 0;

      const rawItems = items.map((frontendItem: any) => {
        const dbProduct = dbProducts.find((p) => p.id === frontendItem.productId)!;
        const pureBasePrice = Number(dbProduct.base_price);
        const quantity = Number(frontendItem.quantity);
        const rate = Number(dbProduct.commission_rate || 0);

        baseOrderTotal += pureBasePrice * quantity;
        baseCommissionTotal += pureBasePrice * quantity * (rate / 100);

        return {
          product: dbProduct,
          product_id: dbProduct.id,
          quantity,
          pure_base_price: pureBasePrice,
          applied_commission_rate: rate,
        };
      });

      baseOrderTotal = Math.round(baseOrderTotal * 100) / 100;

      const parsedDownPayment = Math.max(0, Math.round((Number(downPayment) || 0) * 100) / 100);
      if (parsedDownPayment >= baseOrderTotal) {
        return res.status(400).json({
          error:
            'La entrega inicial no puede ser igual o mayor al total de la compra. Para pago contado usa otro medio de pago.',
        });
      }

      const financedPrincipal = Math.round((baseOrderTotal - parsedDownPayment) * 100) / 100;

      const houseRule =
        activeRules.find(
          (r) =>
            r.is_active &&
            r.payment_method === 'CREDITO_CASA' &&
            Number(r.installments) === effectiveInstallments &&
            r.is_global
        ) ||
        activeRules.find(
          (r) =>
            r.is_active &&
            r.payment_method === 'CREDITO_CASA' &&
            Number(r.installments) === effectiveInstallments
        )!;

      const appliedCoefficient = Number(houseRule.coefficient);
      const totalFinanced = Math.round(financedPrincipal * appliedCoefficient * 100) / 100;
      const finalOrderTotal = Math.round((parsedDownPayment + totalFinanced) * 100) / 100;

      const baseInstallmentAmount = Math.floor((totalFinanced / effectiveInstallments) * 100) / 100;
      const remainderCents =
        Math.round((totalFinanced - baseInstallmentAmount * effectiveInstallments) * 100) / 100;

      const now = new Date();
      const installmentsToCreate = Array.from({ length: effectiveInstallments }, (_, idx) => {
        const dueDate = new Date(now);
        dueDate.setDate(dueDate.getDate() + 30 * (idx + 1));
        const amount =
          idx === effectiveInstallments - 1
            ? Math.round((baseInstallmentAmount + remainderCents) * 100) / 100
            : baseInstallmentAmount;

        return {
          installment_number: idx + 1,
          amount,
          due_date: dueDate,
          status: 'PENDING' as const,
        };
      });

      const priceMultiplier = baseOrderTotal > 0 ? finalOrderTotal / baseOrderTotal : 1;
      const orderItemsToCreate = rawItems.map((ri) => ({
        product_id: ri.product_id,
        quantity: ri.quantity,
        unit_price: Math.round(ri.pure_base_price * priceMultiplier * 100) / 100,
        pure_base_price: ri.pure_base_price,
        applied_commission_rate: ri.applied_commission_rate,
      }));

      const touchedProductIds: string[] = [];
      let createdCommissionAmount = 0;

      const createdResult = await prismaGlobal.$transaction(
        async (tx) => {
          for (const ri of rawItems) {
            if (ri.product.is_combo && ri.product.combo_parts.length > 0) {
              for (const part of ri.product.combo_parts) {
                const requiredQty = part.quantity * ri.quantity;
                const dec = await tx.product.updateMany({
                  where: { id: part.product_id, physical_stock: { gte: requiredQty } },
                  data: { physical_stock: { decrement: requiredQty }, version: { increment: 1 } },
                });
                if (dec.count === 0) throw new Error(`STOCK_SHORTAGE:${ri.product.name}`);
                touchedProductIds.push(part.product_id);
              }
            } else {
              const dec = await tx.product.updateMany({
                where: { id: ri.product_id, physical_stock: { gte: ri.quantity } },
                data: { physical_stock: { decrement: ri.quantity }, version: { increment: 1 } },
              });
              if (dec.count === 0) throw new Error(`STOCK_SHORTAGE:${ri.product.name}`);
              touchedProductIds.push(ri.product_id);
            }
          }

          const order = await tx.order.create({
            data: {
              seller_id: sellerProfile.id,
              customer_id: validCustomerId!,
              status: 'PAID',
              total_amount: finalOrderTotal,
              payment_method: 'CREDITO_CASA',
              gateway_metadata: {
                credit_authorized_by_seller_id: sellerProfile.id,
                credit_authorized_by_user_id: userId,
                installments: effectiveInstallments,
                coefficient: appliedCoefficient,
                down_payment: parsedDownPayment,
                down_payment_method: downPaymentMethod,
              },
              items: { create: orderItemsToCreate },
            },
          });

          const creditPlan = await tx.creditPlan.create({
            data: {
              order_id: order.id,
              customer_id: validCustomerId!,
              authorized_by_seller_id: sellerProfile.id,
              authorized_by_user_id: userId,
              base_order_amount: baseOrderTotal,
              down_payment: parsedDownPayment,
              down_payment_method: parsedDownPayment > 0 ? String(downPaymentMethod) : null,
              financed_principal: financedPrincipal,
              applied_coefficient: appliedCoefficient,
              total_financed: totalFinanced,
              installments_count: effectiveInstallments,
              notes: typeof creditNotes === 'string' && creditNotes.trim() ? creditNotes.trim() : null,
              installments: {
                createMany: {
                  data: installmentsToCreate,
                },
              },
            },
            include: {
              installments: { orderBy: { installment_number: 'asc' } },
            },
          });

          const isSelfPurchase =
            sellerProfile.user_id && validCustomerUserId && sellerProfile.user_id === validCustomerUserId;

          if (!isSelfPurchase && baseCommissionTotal > 0) {
            const sanitizedCommission = Math.round(baseCommissionTotal * 100) / 100;
            const clearingDate = new Date();
            clearingDate.setDate(clearingDate.getDate() + 15);

            await tx.commissionLedger.create({
              data: {
                order_id: order.id,
                seller_id: sellerProfile.id,
                amount: sanitizedCommission,
                status: 'PENDING_CLEARANCE',
                clearing_date: clearingDate,
              },
            });

            createdCommissionAmount = sanitizedCommission;
          }

          return { order, creditPlan };
        },
        TX_OPTIONS
      );

      if (touchedProductIds.length > 0) {
        await NotificationsService.checkAndNotifyLowStock(touchedProductIds);
      }

      const sellerName = `${sellerProfile.first_name} ${sellerProfile.last_name}`.trim();
      const shortOrderId = createdResult.order.id.slice(0, 8).toUpperCase();

      await NotificationsService.notifyAdmins({
        type: NotificationType.ORDER_PAID,
        title: `Nueva venta con Crédito de la Casa (#${shortOrderId})`,
        message: `${sellerName} otorgó Crédito de la Casa a ${customerDisplayName} por $${finalOrderTotal.toFixed(2)} (${effectiveInstallments} cuotas).`,
        actionUrl: `/credits`,
        metadata: {
          order_id: createdResult.order.id,
          credit_plan_id: createdResult.creditPlan.id,
          seller_id: sellerProfile.id,
          customer_id: validCustomerId,
          total_amount: finalOrderTotal,
          installments: effectiveInstallments,
        },
        baseDedupKey: `house_credit_created:${createdResult.order.id}`,
      });

      if (validCustomerUserId) {
        await NotificationsService.notify({
          userId: validCustomerUserId,
          role: Role.CUSTOMER,
          type: NotificationType.ORDER_PAID,
          title: `Compra registrada con Crédito de la Casa (#${shortOrderId})`,
          message: `Tu compra por $${finalOrderTotal.toFixed(2)} fue financiada en ${effectiveInstallments} cuotas con asistencia de ${sellerName}.`,
          actionUrl: `/mis-compras?orderId=${createdResult.order.id}`,
          metadata: {
            order_id: createdResult.order.id,
            credit_plan_id: createdResult.creditPlan.id,
            total_amount: finalOrderTotal,
            installments: effectiveInstallments,
          },
          dedupKey: `customer_house_credit:${createdResult.order.id}`,
        });
      }

      if (createdCommissionAmount > 0) {
        await NotificationsService.notify({
          userId: sellerProfile.user_id,
          role: Role.SELLER,
          type: NotificationType.COMMISSION_EARNED,
          title: `Nueva comisión atribuida: +$${createdCommissionAmount.toFixed(2)}`,
          message: `Venta con Crédito de la Casa #${shortOrderId} registrada. La comisión entra en período de garantía.`,
          actionUrl: '/commissions',
          metadata: {
            order_id: createdResult.order.id,
            amount: createdCommissionAmount,
            gateway: 'CREDITO_CASA',
          },
          dedupKey: `commission_earned:${createdResult.order.id}`,
        });
      }

      return res.status(201).json({
        success: true,
        message: 'Venta con Crédito de la Casa registrada con éxito.',
        order: createdResult.order,
        credit_plan: createdResult.creditPlan,
      });
    }

    let totalAmount = 0;
    const orderItemsToCreate = items.map((frontendItem: any) => {
      const dbProduct = dbProducts.find((p) => p.id === frontendItem.productId)!;
      const pureBasePrice = Number(dbProduct.base_price);
      const pricing = PricingEngine.calculateEffectiveUnitPrice(
        dbProduct,
        activeRules,
        activePaymentMethod,
        effectiveInstallments
      );
      const unitPrice = pricing.unitPrice;
      const quantity = Number(frontendItem.quantity);

      totalAmount += unitPrice * quantity;

      return {
        product_id: dbProduct.id,
        quantity,
        unit_price: unitPrice,
        pure_base_price: pureBasePrice,
        applied_commission_rate: Number(dbProduct.commission_rate || 0),
      };
    });

    totalAmount = Math.round(totalAmount * 100) / 100;

    const budgetOrder = await req.prisma.order.create({
      data: {
        seller_id: sellerProfile.id,
        customer_id: validCustomerId,
        status: 'BUDGET',
        total_amount: totalAmount,
        payment_method: activePaymentMethod,
        items: { create: orderItemsToCreate },
      },
    });

    if (validCustomerUserId) {
      const sellerName = `${sellerProfile.first_name} ${sellerProfile.last_name}`.trim();
      const shortBudgetId = budgetOrder.id.slice(0, 8).toUpperCase();

      await NotificationsService.notify({
        userId: validCustomerUserId,
        role: Role.CUSTOMER,
        type: NotificationType.ASSISTED_BUDGET_READY,
        title: `Tenés una cotización lista (#${shortBudgetId})`,
        message: `${sellerName} armó un carrito asistido por $${Number(budgetOrder.total_amount).toFixed(2)}. Revisalo y completá el pago antes de las 48 hs.`,
        actionUrl: `/checkout/budget/${budgetOrder.id}`,
        metadata: {
          order_id: budgetOrder.id,
          seller_id: sellerProfile.id,
          seller_name: sellerName,
          total_amount: Number(budgetOrder.total_amount),
        },
        dedupKey: `assisted_budget:${budgetOrder.id}`,
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Presupuesto creado con éxito.',
      budget: {
        id: budgetOrder.id,
        total_amount: budgetOrder.total_amount,
        expires_at: new Date(Date.now() + BUDGET_EXPIRATION_HOURS * 3600 * 1000),
      },
    });
  } catch (error: any) {
    if (typeof error?.message === 'string' && error.message.startsWith('STOCK_SHORTAGE:')) {
      const productName = error.message.replace('STOCK_SHORTAGE:', '');
      return res.status(409).json({
        error: 'Quiebre de stock.',
        details: `Stock insuficiente para "${productName}".`,
      });
    }
    console.error('[BudgetController.createBudget] Error:', error);
    return res.status(500).json({ error: 'Fallo al generar el presupuesto o venta financiada.' });
  }
};

export const payBudget = async (req: Request<{ id: string }>, res: Response): Promise<Response | void> => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      return res.status(401).json({ error: 'Debes iniciar sesión como cliente para abonar este presupuesto.' });
    }

    const customerProfile = await prismaGlobal.customerProfile.findUnique({
      where: { user_id: userId },
      select: { id: true, user_id: true },
    });

    if (!customerProfile) {
      return res.status(403).json({
        error: 'Perfil de cliente no encontrado.',
        details: 'Solo las cuentas con rol de cliente pueden abonar presupuestos.',
      });
    }

    const id = req.params.id as string;
    const requestedMethod = req.body?.paymentMethod as 'MP' | 'MOBBEX' | 'TRANSFERENCIA' | undefined;
    const requestedInstallments = Number(req.body?.installments) || 1;

    if ((requestedMethod as string) === 'CREDITO_CASA') {
      return res.status(403).json({
        error: 'El Crédito de la Casa solo puede gestionarse de forma asistida a través de un vendedor.',
      });
    }

    const order = await prismaGlobal.order.findUnique({
      where: { id },
      include: {
        seller: { select: { user_id: true } },
        items: {
          include: {
            product: {
              include: {
                category: { select: { id: true, path: true } },
                combo_parts: {
                  include: {
                    product: {
                      select: { physical_stock: true, name: true },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!order || (order.status !== 'BUDGET' && order.status !== 'PENDING')) {
      return res.status(404).json({ error: 'Presupuesto no encontrado o ya pagado.' });
    }

    if (order.payment_method === 'CREDITO_CASA') {
      return res.status(403).json({
        error: 'El Crédito de la Casa solo puede gestionarse de forma asistida a través de un vendedor.',
      });
    }

    if (order.seller?.user_id && order.seller.user_id === userId) {
      return res.status(403).json({
        error: 'Operación no permitida.',
        details: 'No puedes abonar un presupuesto generado desde tu propia cuenta de vendedor.',
      });
    }

    if (order.customer_id && order.customer_id !== customerProfile.id) {
      return res.status(403).json({
        error: 'Acceso denegado.',
        details: 'Este presupuesto fue emitido para otro cliente registrado.',
      });
    }

    const hoursSinceCreation = Math.abs(Date.now() - new Date(order.created_at).getTime()) / 36e5;
    if (hoursSinceCreation > BUDGET_EXPIRATION_HOURS) {
      return res.status(410).json({ error: 'El presupuesto ha expirado (48h). Solicite uno nuevo.' });
    }

    const stockAlreadyReserved = order.status === 'PENDING' && order.payment_method === 'TRANSFERENCIA';

    if (!stockAlreadyReserved) {
      for (const item of order.items) {
        if (!item.product) continue;
        const availableStock = getAvailableStockForProduct(item.product);

        if (availableStock < item.quantity) {
          return res.status(409).json({
            error: 'Quiebre de stock.',
            details: `Stock insuficiente para "${item.product.name}" (disponible: ${availableStock}, requerido: ${item.quantity}).`,
          });
        }
      }
    }

    const activePaymentMethod = requestedMethod || order.payment_method;
    const activeRules = await RedisService.getActivePaymentRules();

    let recalculatedTotal = 0;
    const updatedItemPrices = order.items.map((item) => {
      if (!item.product) {
        const fallbackUnit = Number(item.unit_price);
        recalculatedTotal += fallbackUnit * item.quantity;
        return { id: item.id, unit_price: fallbackUnit };
      }
      const pricing = PricingEngine.calculateEffectiveUnitPrice(
        item.product,
        activeRules,
        activePaymentMethod,
        requestedInstallments
      );
      recalculatedTotal += pricing.unitPrice * item.quantity;
      return { id: item.id, unit_price: pricing.unitPrice };
    });

    recalculatedTotal = Math.round(recalculatedTotal * 100) / 100;
    const touchedProductIds: string[] = [];

    try {
      await prismaGlobal.$transaction(
        async (tx) => {
          for (const itemUpdate of updatedItemPrices) {
            await tx.orderItem.update({
              where: { id: itemUpdate.id },
              data: { unit_price: itemUpdate.unit_price },
            });
          }

          if (activePaymentMethod === 'TRANSFERENCIA' && !stockAlreadyReserved) {
            for (const item of order.items) {
              if (!item.product_id || !item.product) continue;

              if (item.product.is_combo && item.product.combo_parts.length > 0) {
                for (const part of item.product.combo_parts) {
                  const requiredQty = part.quantity * item.quantity;
                  const decResult = await tx.product.updateMany({
                    where: {
                      id: part.product_id,
                      physical_stock: { gte: requiredQty },
                    },
                    data: {
                      physical_stock: { decrement: requiredQty },
                      version: { increment: 1 },
                    },
                  });

                  if (decResult.count === 0) {
                    throw new Error(`STOCK_SHORTAGE:${item.product.name}`);
                  }
                  touchedProductIds.push(part.product_id);
                }
              } else {
                const decResult = await tx.product.updateMany({
                  where: {
                    id: item.product_id,
                    physical_stock: { gte: item.quantity },
                  },
                  data: {
                    physical_stock: { decrement: item.quantity },
                    version: { increment: 1 },
                  },
                });

                if (decResult.count === 0) {
                  throw new Error(`STOCK_SHORTAGE:${item.product.name}`);
                }
                touchedProductIds.push(item.product_id);
              }
            }
          }

          await tx.order.update({
            where: { id: order.id },
            data: {
              customer_id: customerProfile.id,
              payment_method: activePaymentMethod,
              total_amount: recalculatedTotal,
              ...(activePaymentMethod === 'TRANSFERENCIA' ? { status: 'PENDING' } : {}),
            },
          });
        },
        TX_OPTIONS
      );
    } catch (txError: any) {
      if (typeof txError?.message === 'string' && txError.message.startsWith('STOCK_SHORTAGE:')) {
        const productName = txError.message.replace('STOCK_SHORTAGE:', '');
        return res.status(409).json({
          error: 'Quiebre de stock.',
          details: `Stock insuficiente para "${productName}" al reservar el presupuesto.`,
        });
      }
      throw txError;
    }

    if (touchedProductIds.length > 0) {
      await NotificationsService.checkAndNotifyLowStock(touchedProductIds);
    }

    if (activePaymentMethod === 'TRANSFERENCIA') {
      const shortOrderId = order.id.slice(0, 8).toUpperCase();
      await NotificationsService.notify({
        userId: customerProfile.user_id,
        role: Role.CUSTOMER,
        type: NotificationType.ORDER_CREATED,
        title: `Pedido #${shortOrderId} confirmado por transferencia (Stock reservado por 7 días)`,
        message: `Tu orden por $${recalculatedTotal.toFixed(2)} fue registrada y el stock quedó reservado por 7 días.`,
        actionUrl: `/mis-compras?orderId=${order.id}`,
        metadata: {
          order_id: order.id,
          total_amount: recalculatedTotal,
          payment_method: 'TRANSFERENCIA',
        },
        dedupKey: `order_created:${order.id}`,
      });

      return res.status(200).json({
        success: true,
        gateway: 'TRANSFERENCIA',
        orderId: order.id,
      });
    }

    let checkoutUrl = '';
    let gatewayTxnId = '';

    if (activePaymentMethod === 'MP') {
      const mpItems = order.items.map((i: any) => {
        const updatedItem = updatedItemPrices.find((u) => u.id === i.id);
        return {
          id: i.product_id || 'N/A',
          title: i.product?.name || 'Producto Presupuestado',
          quantity: i.quantity,
          unit_price: updatedItem ? updatedItem.unit_price : Number(i.unit_price),
        };
      });

      const mpResponse = await createMpPreference(
        order.id,
        mpItems,
        undefined,
        requestedInstallments
      );
      checkoutUrl = mpResponse.sandboxInitPoint || mpResponse.initPoint || '';
      gatewayTxnId = mpResponse.preferenceId || '';

      await prismaGlobal.order.update({
        where: { id: order.id },
        data: {
          status: 'PENDING',
          gateway_txn_id: gatewayTxnId,
        },
      });
    } else if (activePaymentMethod === 'MOBBEX') {
      const mobbexSession = await generateMobbexSessionForOrder(order.id, requestedInstallments);
      checkoutUrl = mobbexSession.checkoutUrl;
      gatewayTxnId = mobbexSession.checkoutId;

      await prismaGlobal.order.update({
        where: { id: order.id },
        data: {
          status: 'PENDING',
          gateway_txn_id: gatewayTxnId,
        },
      });
    } else {
      return res.status(400).json({
        error: `El método de pago ${activePaymentMethod} no soporta checkout automático online.`,
      });
    }

    return res.status(200).json({
      success: true,
      gateway: activePaymentMethod,
      checkoutUrl,
    });
  } catch (error: any) {
    console.error('[BudgetController.payBudget] Error:', error);
    return res.status(500).json({
      error: 'Fallo al procesar el pago del presupuesto.',
      details: process.env.NODE_ENV !== 'production' ? error?.message : undefined,
    });
  }
};

export const getBudgetById = async (req: Request<{ id: string }>, res: Response): Promise<Response | void> => {
  try {
    const id = req.params.id;

    const order = await prismaGlobal.order.findUnique({
      where: { id: id },
      include: {
        items: {
          include: { product: { select: { name: true, sku: true } } },
        },
      },
    });

    if (!order || (order.status !== 'BUDGET' && order.status !== 'PENDING')) {
      return res.status(404).json({ error: 'Presupuesto no encontrado, expirado o ya procesado.' });
    }

    const expiresAt = new Date(new Date(order.created_at).getTime() + BUDGET_EXPIRATION_HOURS * 3600 * 1000);

    return res.status(200).json({
      success: true,
      budget: {
        id: order.id,
        total_amount: order.total_amount,
        payment_method: order.payment_method,
        expires_at: expiresAt,
        items: order.items,
      },
    });
  } catch (error) {
    console.error('[BudgetController.getBudgetById] Error:', error);
    return res.status(500).json({ error: 'Fallo al consultar el detalle del presupuesto.' });
  }
};

export const mercadopagoWebhookHandler = async (req: Request, res: Response): Promise<Response | void> => {
  const type = req.query.topic || req.body.type || req.body.action;
  const paymentId = req.query.id || req.body.data?.id;

  if (!paymentId || (type !== 'payment' && type !== 'payment.created' && type !== 'payment.updated')) {
    return res.status(200).send('Evento ignorado');
  }

  const txId = String(paymentId);
  const lockKey = `lock:mp:budget:tx:${txId}`;
  const processedKey = `idempotency:mp:budget:tx:${txId}`;

  const alreadyProcessed = await RedisService.get(processedKey);
  if (alreadyProcessed) {
    return res.status(200).send('Webhook ya procesado');
  }

  const acquired = await RedisService.acquireLock(lockKey, 60);
  if (!acquired) {
    return res.status(200).send('Procesamiento concurrente en curso');
  }

  try {
    const paymentData = await getMpPaymentById(txId);

    if (paymentData.status === 'rejected' || paymentData.status === 'cancelled') {
      const failedOrderId = paymentData.external_reference;
      if (failedOrderId) {
        const failedOrder = await prismaGlobal.order.findUnique({
          where: { id: failedOrderId },
          select: {
            id: true,
            customer: { select: { user_id: true } },
          },
        });

        if (failedOrder?.customer?.user_id) {
          await NotificationsService.notify({
            userId: failedOrder.customer.user_id,
            role: Role.CUSTOMER,
            type: NotificationType.PAYMENT_ACTION_REQUIRED,
            title: 'Tu pago no pudo procesarse',
            message: `El pago de tu pedido #${failedOrder.id.slice(0, 8).toUpperCase()} fue rechazado. Reintenta con otro medio de pago.`,
            actionUrl: `/mis-compras?orderId=${failedOrder.id}`,
            metadata: {
              order_id: failedOrder.id,
              gateway: 'MP',
              payment_id: txId,
              status: paymentData.status,
            },
            dedupKey: `mp_payment_failed:${txId}`,
          });
        }
      }
      await RedisService.set(processedKey, '1', 86400);
      return res.status(200).send('Pago rechazado notificado');
    }

    if (paymentData.status === 'approved') {
      const orderId = paymentData.external_reference;
      if (!orderId) {
        return res.status(200).send('Pago aprobado pero sin external_reference. Ignorando.');
      }

      let didTransition = false;
      let createdCommissionAmount = 0;
      const touchedProductIds: string[] = [];

      await prismaGlobal.$transaction(
        async (tx) => {
          const transitioned = await tx.order.updateMany({
            where: {
              id: orderId,
              status: { in: ['PENDING', 'BUDGET'] },
            },
            data: {
              status: 'PAID',
              gateway_txn_id: txId,
            },
          });

          if (transitioned.count === 0) return;
          didTransition = true;

          const order = await tx.order.findUnique({
            where: { id: orderId },
            include: {
              items: {
                include: {
                  product: {
                    include: { combo_parts: true },
                  },
                },
              },
              seller: { select: { user_id: true } },
              customer: { select: { user_id: true } },
            },
          });

          if (!order) return;

          if (order.coupon_id) {
            await tx.coupon.update({
              where: { id: order.coupon_id },
              data: { used_count: { increment: 1 } },
            });
          }

          let totalCommission = 0;

          for (const item of order.items) {
            if (!item.product_id || !item.product) continue;

            if (item.product.is_combo && item.product.combo_parts.length > 0) {
              for (const part of item.product.combo_parts) {
                const requiredQty = part.quantity * item.quantity;
                const decResult = await tx.product.updateMany({
                  where: {
                    id: part.product_id,
                    physical_stock: { gte: requiredQty },
                  },
                  data: {
                    physical_stock: { decrement: requiredQty },
                    version: { increment: 1 },
                  },
                });

                if (decResult.count === 0) {
                  throw new Error(`Stock insuficiente para componente de combo (${part.product_id}).`);
                }
                touchedProductIds.push(part.product_id);
              }
            } else {
              const decResult = await tx.product.updateMany({
                where: {
                  id: item.product_id,
                  physical_stock: { gte: item.quantity },
                },
                data: {
                  physical_stock: { decrement: item.quantity },
                  version: { increment: 1 },
                },
              });

              if (decResult.count === 0) {
                throw new Error(`Stock insuficiente para ${item.product.name}. Sobreventa abortada.`);
              }
              touchedProductIds.push(item.product_id);
            }

            const rate =
              Number(item.applied_commission_rate) > 0
                ? Number(item.applied_commission_rate)
                : Number(item.product.commission_rate || 0);

            if (rate > 0) {
              totalCommission += Number(item.unit_price) * item.quantity * (rate / 100);
            }
          }

          if (order.seller_id && totalCommission > 0) {
            const isSelfPurchase =
              order.seller?.user_id && order.customer?.user_id && order.seller.user_id === order.customer.user_id;

            if (!isSelfPurchase) {
              const sanitizedCommission = Math.round(totalCommission * 100) / 100;
              const clearingDate = new Date();
              clearingDate.setDate(clearingDate.getDate() + 15);

              await tx.commissionLedger.create({
                data: {
                  order_id: order.id,
                  seller_id: order.seller_id,
                  amount: sanitizedCommission,
                  status: 'PENDING_CLEARANCE',
                  clearing_date: clearingDate,
                },
              });

              createdCommissionAmount = sanitizedCommission;
            } else {
              console.warn(`[FRAUD PREVENTED] Auto-compra detectada. Orden: ${order.id}. No se liquidó comisión.`);
            }
          }
        },
        TX_OPTIONS
      );

      await RedisService.set(processedKey, '1', 86400);

      if (didTransition) {
        const approvedOrder = await prismaGlobal.order.findUnique({
          where: { id: orderId },
          select: {
            id: true,
            total_amount: true,
            seller_id: true,
            seller: { select: { user_id: true } },
            customer: { select: { user_id: true } },
          },
        });

        if (approvedOrder?.seller_id && createdCommissionAmount > 0 && approvedOrder.seller?.user_id) {
          await NotificationsService.notify({
            userId: approvedOrder.seller.user_id,
            role: Role.SELLER,
            type: NotificationType.COMMISSION_EARNED,
            title: `Nueva comisión atribuida: +$${createdCommissionAmount.toFixed(2)}`,
            message: `Pedido #${approvedOrder.id.slice(0, 8).toUpperCase()} confirmado. La comisión entra en período de garantía.`,
            actionUrl: '/commissions',
            metadata: {
              order_id: approvedOrder.id,
              amount: createdCommissionAmount,
              gateway: 'MP',
            },
            dedupKey: `commission_earned:${approvedOrder.id}`,
          });
        }

        if (approvedOrder?.customer?.user_id) {
          await NotificationsService.notify({
            userId: approvedOrder.customer.user_id,
            role: Role.CUSTOMER,
            type: NotificationType.ORDER_PAID,
            title: '¡Pago aprobado!',
            message: `Confirmamos el pago de tu pedido #${approvedOrder.id.slice(0, 8).toUpperCase()} por $${Number(approvedOrder.total_amount).toFixed(2)}. Ya estamos preparando tu compra.`,
            actionUrl: `/mis-compras?orderId=${approvedOrder.id}`,
            metadata: {
              order_id: approvedOrder.id,
              amount: Number(approvedOrder.total_amount),
              gateway: 'MP',
              payment_id: String(paymentId),
            },
            dedupKey: `order_paid:${approvedOrder.id}`,
          });
        }

        await NotificationsService.checkAndNotifyLowStock(touchedProductIds);
      }
    }

    return res.status(200).send('Webhook procesado con éxito');
  } catch (error) {
    console.error('[Webhook Controller] Error crítico procesando Webhook:', error);
    return res.status(500).json({ error: 'Internal Server Error' });
  } finally {
    await RedisService.releaseLock(lockKey);
  }
};