import { Request, Response } from 'express';
import { CommissionStatus, NotificationType, OrderStatus, Prisma, Role } from '@prisma/client';
import { prismaGlobal } from '../config/prisma';
import { NotificationsService } from '../notifications/notifications.service';

const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const VALID_ORDER_STATUSES: OrderStatus[] = ['PENDING', 'BUDGET', 'PAID', 'SHIPPED', 'DELIVERED', 'CANCELED'];
const CONFIRMED_SALES_STATUSES: OrderStatus[] = ['PAID', 'SHIPPED', 'DELIVERED'];
const SELLER_VISIBLE_STATUSES: OrderStatus[] = ['PENDING', 'PAID', 'SHIPPED', 'DELIVERED'];

export type ShipmentLogisticsStatus = 'PENDING_SCHEDULE' | 'SCHEDULED' | 'IN_TRANSIT' | 'DELIVERED';

interface DeliveryScheduleData {
    status: ShipmentLogisticsStatus;
    scheduled_date: string | null;
    time_slot: string | null;
    driver_name: string | null;
    internal_note: string | null;
    coordinated_at: string | null;
    coordinated_by: string | null;
    delivered_at?: string | null;
}

function resolveShipmentLogisticsStatus(
    orderStatus: OrderStatus,
    shippingObj: Record<string, any>
): ShipmentLogisticsStatus {
    const scheduleStatus = shippingObj?.delivery_schedule?.status;
    if (orderStatus === 'DELIVERED' || scheduleStatus === 'DELIVERED') {
        return 'DELIVERED';
    }
    if (orderStatus === 'SHIPPED' || scheduleStatus === 'IN_TRANSIT') {
        return 'IN_TRANSIT';
    }
    if (
        scheduleStatus === 'SCHEDULED' ||
        (shippingObj?.delivery_schedule?.scheduled_date && shippingObj?.delivery_schedule?.time_slot)
    ) {
        return 'SCHEDULED';
    }
    return 'PENDING_SCHEDULE';
}

function formatCustomerCreditPlan(creditPlan: any) {
    if (!creditPlan) return null;

    let paidTotal = 0;
    let pendingTotal = 0;
    let paidCount = 0;
    let overdueCount = 0;

    const installments = (creditPlan.installments || []).map((inst: any) => {
        const amount = Number(inst.amount);
        const paidAmount = inst.paid_amount != null ? Number(inst.paid_amount) : null;

        if (inst.status === 'PAID') {
            paidTotal += paidAmount ?? amount;
            paidCount += 1;
        } else if (inst.status === 'PENDING' || inst.status === 'OVERDUE') {
            pendingTotal += amount;
            if (inst.status === 'OVERDUE') overdueCount += 1;
        }

        return {
            id: inst.id,
            installment_number: inst.installment_number,
            amount,
            due_date: inst.due_date,
            status: inst.status,
            paid_at: inst.paid_at,
            paid_amount: paidAmount,
            collection_method: inst.collection_method,
            transaction_ref: inst.transaction_ref,
            receipt_url: inst.receipt_url,
        };
    });

    return {
        id: creditPlan.id,
        status: creditPlan.status,
        base_order_amount: Number(creditPlan.base_order_amount),
        down_payment: Number(creditPlan.down_payment),
        down_payment_method: creditPlan.down_payment_method,
        financed_principal: Number(creditPlan.financed_principal),
        applied_coefficient: Number(creditPlan.applied_coefficient),
        total_financed: Number(creditPlan.total_financed),
        paid_total: Math.round(paidTotal * 100) / 100,
        pending_total: Math.round(pendingTotal * 100) / 100,
        installments_count: creditPlan.installments_count,
        paid_count: paidCount,
        overdue_count: overdueCount,
        notes: creditPlan.notes,
        created_at: creditPlan.created_at,
        installments,
    };
}

const SELLER_ALLOWED_TRANSITIONS: Partial<Record<OrderStatus, OrderStatus[]>> = {
    PAID: ['SHIPPED', 'DELIVERED'],
    SHIPPED: ['DELIVERED']
};

const ADMIN_ALLOWED_TRANSITIONS: Partial<Record<OrderStatus, OrderStatus[]>> = {
    PENDING: ['PAID', 'CANCELED'],
    BUDGET: ['CANCELED'],
    PAID: ['SHIPPED', 'DELIVERED', 'CANCELED'],
    SHIPPED: ['PAID', 'DELIVERED', 'CANCELED'],
    DELIVERED: ['SHIPPED']
};

export const getMySales = async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user?.sub;

        if (!userId) {
            console.warn('[OrdersController.getMySales] Intento de acceso sin token o sin claim "sub".');
            res.status(401).json({ error: 'No autorizado. Vendedor no identificado.' });
            return;
        }

        const sellerProfile = await prismaGlobal.sellerProfile.findFirst({
            where: {
                OR: [
                    { id: userId },
                    { user_id: userId }
                ]
            },
            select: { id: true, user_id: true }
        });

        if (!sellerProfile) {
            console.warn(`[OrdersController.getMySales] El usuario ${userId} no tiene un perfil de vendedor (SellerProfile) vinculado.`);
            res.status(200).json({
                success: true,
                data: [],
                meta: { total: 0, page: 1, limit: 20, totalPages: 0 }
            });
            return;
        }

        const sellerProfileId = sellerProfile.id;

        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 20;
        const skip = (page - 1) * limit;

        const [sales, totalCount] = await Promise.all([
            prismaGlobal.order.findMany({
                where: {
                    seller_id: sellerProfileId,
                    status: { in: CONFIRMED_SALES_STATUSES }
                },
                select: {
                    id: true,
                    total_amount: true,
                    status: true,
                    created_at: true,
                    customer_id: true,
                },
                orderBy: { created_at: 'desc' },
                skip,
                take: limit,
            }),
            prismaGlobal.order.count({
                where: {
                    seller_id: sellerProfileId,
                    status: { in: CONFIRMED_SALES_STATUSES }
                }
            })
        ]);

        res.status(200).json({
            success: true,
            data: sales,
            meta: {
                total: totalCount,
                page,
                limit,
                totalPages: Math.ceil(totalCount / limit)
            }
        });
    } catch (error: any) {
        console.error('[OrdersController.getMySales] Error crítico:', error.message);
        res.status(500).json({ error: 'Fallo interno al consultar las ventas.' });
    }
};

export const getManageableOrders = async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user?.sub;
        const userRole = req.user?.role;

        if (!userId || (userRole !== 'ADMIN' && userRole !== 'SELLER')) {
            res.status(403).json({ error: 'Permisos insuficientes para consultar ventas.' });
            return;
        }

        const page = Math.max(1, parseInt(req.query.page as string) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
        const skip = (page - 1) * limit;

        const statusParam = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : '';
        const attributionParam = typeof req.query.attribution === 'string' ? req.query.attribution.toUpperCase() : 'ALL';
        const sellerFilterParam = typeof req.query.seller_id === 'string' ? req.query.seller_id.trim() : '';
        const searchParam = typeof req.query.search === 'string' ? req.query.search.trim() : '';

        const whereClause: Prisma.OrderWhereInput = {};

        if (userRole === 'SELLER') {
            const sellerProfile = await prismaGlobal.sellerProfile.findUnique({
                where: { user_id: userId },
                select: { id: true }
            });

            if (!sellerProfile) {
                res.status(200).json({
                    success: true,
                    data: [],
                    meta: { total: 0, page, limit, totalPages: 0 }
                });
                return;
            }

            whereClause.seller_id = sellerProfile.id;
        } else if (userRole === 'ADMIN') {
            if (attributionParam === 'SELLER') {
                whereClause.seller_id = { not: null };
            } else if (attributionParam === 'DIRECT') {
                whereClause.seller_id = null;
            }

            if (sellerFilterParam && UUID_REGEX.test(sellerFilterParam)) {
                whereClause.seller_id = sellerFilterParam;
            }
        }

        if (VALID_ORDER_STATUSES.includes(statusParam as OrderStatus)) {
            if (userRole === 'SELLER' && !SELLER_VISIBLE_STATUSES.includes(statusParam as OrderStatus)) {
                whereClause.status = { in: SELLER_VISIBLE_STATUSES };
            } else {
                whereClause.status = statusParam as OrderStatus;
            }
        } else if (userRole === 'SELLER') {
            whereClause.status = { in: SELLER_VISIBLE_STATUSES };
        }

        if (searchParam.length > 0) {
            whereClause.OR = [
                {
                    customer: {
                        OR: [
                            { first_name: { contains: searchParam, mode: 'insensitive' } },
                            { last_name: { contains: searchParam, mode: 'insensitive' } },
                            { user: { email: { contains: searchParam, mode: 'insensitive' } } }
                        ]
                    }
                },
                {
                    seller: {
                        OR: [
                            { first_name: { contains: searchParam, mode: 'insensitive' } },
                            { last_name: { contains: searchParam, mode: 'insensitive' } },
                            { ref_code: { contains: searchParam, mode: 'insensitive' } }
                        ]
                    }
                },
                {
                    items: {
                        some: {
                            product: {
                                OR: [
                                    { name: { contains: searchParam, mode: 'insensitive' } },
                                    { sku: { contains: searchParam, mode: 'insensitive' } }
                                ]
                            }
                        }
                    }
                }
            ];
        }

        const [orders, totalCount] = await Promise.all([
            prismaGlobal.order.findMany({
                where: whereClause,
                select: {
                    id: true,
                    status: true,
                    total_amount: true,
                    discount_amount: true,
                    coupon_code: true,
                    payment_method: true,
                    shipping_cp: true,
                    shipping_address: true,
                    created_at: true,
                    updated_at: true,
                    seller_id: true,
                    customer: {
                        select: {
                            id: true,
                            first_name: true,
                            last_name: true,
                            phone: true,
                            user: {
                                select: { email: true }
                            }
                        }
                    },
                    seller: {
                        select: {
                            id: true,
                            first_name: true,
                            last_name: true,
                            ref_code: true,
                            user: {
                                select: { email: true }
                            }
                        }
                    },
                    items: {
                        select: {
                            id: true,
                            quantity: true,
                            unit_price: true,
                            product: {
                                select: {
                                    id: true,
                                    sku: true,
                                    name: true,
                                    is_combo: true,
                                    images: {
                                        where: { is_primary: true },
                                        take: 1,
                                        select: { url: true }
                                    }
                                }
                            }
                        }
                    },
                    commissions: {
                        select: {
                            id: true,
                            amount: true,
                            status: true
                        }
                    }
                },
                orderBy: { created_at: 'desc' },
                skip,
                take: limit
            }),
            prismaGlobal.order.count({ where: whereClause })
        ]);

        const transitionMap = userRole === 'ADMIN' ? ADMIN_ALLOWED_TRANSITIONS : SELLER_ALLOWED_TRANSITIONS;

        const formattedOrders = orders.map((order) => {
            const customerFullName = order.customer
                ? `${order.customer.first_name || ''} ${order.customer.last_name || ''}`.trim()
                : '';

            return {
                id: order.id,
                order_number: order.id.slice(0, 8).toUpperCase(),
                status: order.status,
                allowed_next_statuses: transitionMap[order.status] || [],
                total_amount: Number(order.total_amount),
                discount_amount: Number(order.discount_amount),
                coupon_code: order.coupon_code,
                payment_method: order.payment_method,
                shipping_cp: order.shipping_cp,
                shipping_address: order.shipping_address,
                created_at: order.created_at,
                updated_at: order.updated_at,
                attribution_type: order.seller_id ? 'SELLER' : 'DIRECT',
                seller: order.seller
                    ? {
                        id: order.seller.id,
                        name: `${order.seller.first_name} ${order.seller.last_name}`.trim(),
                        ref_code: order.seller.ref_code,
                        email: order.seller.user?.email || null
                    }
                    : null,
                customer: order.customer
                    ? {
                        id: order.customer.id,
                        name: customerFullName || order.customer.user?.email || 'Cliente registrado',
                        email: order.customer.user?.email || null,
                        phone: order.customer.phone || null
                    }
                    : {
                        id: null,
                        name: 'Cliente Invitado',
                        email: null,
                        phone: null
                    },
                commission: order.commissions[0]
                    ? {
                        id: order.commissions[0].id,
                        amount: Number(order.commissions[0].amount),
                        status: order.commissions[0].status
                    }
                    : null,
                items: order.items.map((item) => ({
                    id: item.id,
                    product_id: item.product?.id || null,
                    sku: item.product?.sku || 'N/A',
                    name: item.product?.name || 'Producto discontinuado',
                    is_combo: item.product?.is_combo || false,
                    image_url: item.product?.images?.[0]?.url || null,
                    quantity: item.quantity,
                    unit_price: Number(item.unit_price),
                    subtotal: Number(item.unit_price) * item.quantity
                }))
            };
        });

        res.status(200).json({
            success: true,
            data: formattedOrders,
            meta: {
                total: totalCount,
                page,
                limit,
                totalPages: Math.ceil(totalCount / limit)
            }
        });
    } catch (error: any) {
        console.error('[OrdersController.getManageableOrders] Error crítico:', error.message);
        res.status(500).json({ error: 'Fallo interno al obtener el listado de ventas.' });
    }
};

export const getHomeDeliveryShipments = async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user?.sub;
        const userRole = req.user?.role;

        if (!userId || (userRole !== 'ADMIN' && userRole !== 'LOGISTICS')) {
            res.status(403).json({ error: 'Permisos insuficientes para acceder a logística.' });
            return;
        }

        const logisticsStatusFilter =
            typeof req.query.logistics_status === 'string'
                ? req.query.logistics_status.toUpperCase()
                : 'ALL';
        const zoneFilter = typeof req.query.zone === 'string' ? req.query.zone.trim().toLowerCase() : '';
        const scheduledDateFilter =
            typeof req.query.scheduled_date === 'string' ? req.query.scheduled_date.trim() : '';
        const searchFilter = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
        const includeUnpaid = req.query.include_unpaid === 'true';

        const allowedOrderStatuses: OrderStatus[] = includeUnpaid
            ? ['PENDING', 'PAID', 'SHIPPED', 'DELIVERED']
            : ['PAID', 'SHIPPED', 'DELIVERED'];

        const orders = await prismaGlobal.order.findMany({
            where: {
                status: { in: allowedOrderStatuses },
                shipping_address: {
                    path: ['deliveryType'],
                    equals: 'SHIPPING',
                },
            },
            select: {
                id: true,
                status: true,
                total_amount: true,
                payment_method: true,
                shipping_cp: true,
                shipping_address: true,
                created_at: true,
                updated_at: true,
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
                seller: {
                    select: {
                        id: true,
                        first_name: true,
                        last_name: true,
                        ref_code: true,
                    },
                },
                items: {
                    select: {
                        id: true,
                        quantity: true,
                        unit_price: true,
                        product: {
                            select: {
                                id: true,
                                sku: true,
                                name: true,
                                is_combo: true,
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
            orderBy: { created_at: 'desc' },
        });

        const zonesSet = new Set<string>();
        const kpis = {
            pending_schedule: 0,
            scheduled: 0,
            in_transit: 0,
            delivered: 0,
            total: 0,
        };

        const enriched = orders.map((order) => {
            const rawShipping =
                order.shipping_address &&
                typeof order.shipping_address === 'object' &&
                !Array.isArray(order.shipping_address)
                    ? (order.shipping_address as Record<string, any>)
                    : {};

            const addr = rawShipping.address || {};
            const contact = rawShipping.contact || {};
            const schedule: DeliveryScheduleData = {
                status: resolveShipmentLogisticsStatus(order.status, rawShipping),
                scheduled_date: rawShipping.delivery_schedule?.scheduled_date || null,
                time_slot: rawShipping.delivery_schedule?.time_slot || null,
                driver_name: rawShipping.delivery_schedule?.driver_name || null,
                internal_note: rawShipping.delivery_schedule?.internal_note || null,
                coordinated_at: rawShipping.delivery_schedule?.coordinated_at || null,
                coordinated_by: rawShipping.delivery_schedule?.coordinated_by || null,
                delivered_at: rawShipping.delivery_schedule?.delivered_at || null,
            };

            const city = String(addr.city || '').trim();
            if (city) {
                zonesSet.add(city);
            }

            kpis.total += 1;
            if (schedule.status === 'PENDING_SCHEDULE') kpis.pending_schedule += 1;
            else if (schedule.status === 'SCHEDULED') kpis.scheduled += 1;
            else if (schedule.status === 'IN_TRANSIT') kpis.in_transit += 1;
            else if (schedule.status === 'DELIVERED') kpis.delivered += 1;

            const customerName =
                `${contact.firstName || order.customer?.first_name || ''} ${
                    contact.lastName || order.customer?.last_name || ''
                }`.trim() ||
                order.customer?.user?.email ||
                'Cliente';

            const customerPhone = String(contact.phone || order.customer?.phone || '').trim();
            const customerEmail = String(contact.email || order.customer?.user?.email || '').trim();
            const customerDni = String(contact.dni || order.customer?.dni || '').trim();

            return {
                id: order.id,
                order_number: order.id.slice(0, 8).toUpperCase(),
                order_status: order.status,
                payment_method: order.payment_method,
                total_amount: Number(order.total_amount),
                created_at: order.created_at,
                updated_at: order.updated_at,
                logistics_status: schedule.status,
                delivery_schedule: schedule,
                recipient: {
                    name: customerName,
                    phone: customerPhone || null,
                    email: customerEmail || null,
                    dni: customerDni || null,
                },
                address: {
                    street: addr.street || '',
                    streetNumber: addr.streetNumber || '',
                    floorApartment: addr.floorApartment || null,
                    city,
                    province: addr.province || '',
                    postalCode: addr.postalCode || order.shipping_cp || '',
                    preferredTimeSlot: addr.preferredTimeSlot || 'INDISTINTO',
                    notes: addr.notes || null,
                },
                advisor: order.seller
                    ? {
                          name: `${order.seller.first_name} ${order.seller.last_name}`.trim(),
                          ref_code: order.seller.ref_code,
                      }
                    : null,
                items: order.items.map((item) => ({
                    id: item.id,
                    sku: item.product?.sku || 'N/A',
                    name: item.product?.name || 'Producto',
                    is_combo: item.product?.is_combo || false,
                    image_url: item.product?.images?.[0]?.url || null,
                    quantity: item.quantity,
                    unit_price: Number(item.unit_price),
                })),
            };
        });

        const filtered = enriched.filter((item) => {
            if (logisticsStatusFilter !== 'ALL' && item.logistics_status !== logisticsStatusFilter) {
                return false;
            }
            if (zoneFilter && item.address.city.toLowerCase() !== zoneFilter) {
                return false;
            }
            if (scheduledDateFilter && item.delivery_schedule.scheduled_date !== scheduledDateFilter) {
                return false;
            }
            if (searchFilter) {
                const haystack = [
                    item.order_number,
                    item.recipient.name,
                    item.recipient.phone || '',
                    item.recipient.dni || '',
                    item.address.street,
                    item.address.city,
                    item.address.postalCode,
                    ...item.items.map((i) => `${i.name} ${i.sku}`),
                ]
                    .join(' ')
                    .toLowerCase();

                if (!haystack.includes(searchFilter)) {
                    return false;
                }
            }
            return true;
        });

        res.status(200).json({
            success: true,
            kpis,
            zones: Array.from(zonesSet).sort((a, b) => a.localeCompare(b, 'es')),
            data: filtered,
        });
    } catch (error: any) {
        console.error('[OrdersController.getHomeDeliveryShipments] Error crítico:', error.message);
        res.status(500).json({ error: 'Error interno al consultar los envíos a domicilio.' });
    }
};

export const updateShipmentSchedule = async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user?.sub;
        const userRole = req.user?.role;
        const orderId = req.params.id as string;

        if (!userId || (userRole !== 'ADMIN' && userRole !== 'LOGISTICS')) {
            res.status(403).json({ error: 'Permisos insuficientes para coordinar envíos.' });
            return;
        }

        if (!UUID_REGEX.test(orderId)) {
            res.status(400).json({ error: 'Identificador de orden inválido.' });
            return;
        }

        const {
            scheduled_date,
            time_slot,
            driver_name,
            internal_note,
            logistics_status,
            notify_customer = true,
        } = req.body as {
            scheduled_date?: string | null;
            time_slot?: string | null;
            driver_name?: string | null;
            internal_note?: string | null;
            logistics_status?: ShipmentLogisticsStatus;
            notify_customer?: boolean;
        };

        const order = await prismaGlobal.order.findUnique({
            where: { id: orderId },
            select: {
                id: true,
                status: true,
                shipping_address: true,
                customer: { select: { user_id: true } },
            },
        });

        if (!order) {
            res.status(404).json({ error: 'Orden no encontrada.' });
            return;
        }

        if (order.status === 'CANCELED' || order.status === 'BUDGET') {
            res.status(400).json({ error: 'No se puede programar envío para una orden cancelada o presupuestada.' });
            return;
        }

        const rawShipping =
            order.shipping_address &&
            typeof order.shipping_address === 'object' &&
            !Array.isArray(order.shipping_address)
                ? (order.shipping_address as Record<string, any>)
                : {};

        if (rawShipping.deliveryType !== 'SHIPPING') {
            res.status(400).json({ error: 'Esta orden no corresponde a envío a domicilio.' });
            return;
        }

        const prevSchedule = rawShipping.delivery_schedule || {};
        const nextDate =
            scheduled_date !== undefined
                ? scheduled_date
                    ? String(scheduled_date).trim()
                    : null
                : prevSchedule.scheduled_date || null;

        const nextSlot =
            time_slot !== undefined
                ? time_slot
                    ? String(time_slot).trim()
                    : null
                : prevSchedule.time_slot || null;

        const validLogisticsStatuses: ShipmentLogisticsStatus[] = [
            'PENDING_SCHEDULE',
            'SCHEDULED',
            'IN_TRANSIT',
            'DELIVERED',
        ];

        let resolvedLogisticsStatus: ShipmentLogisticsStatus = resolveShipmentLogisticsStatus(
            order.status,
            rawShipping
        );

        if (logistics_status && validLogisticsStatuses.includes(logistics_status)) {
            resolvedLogisticsStatus = logistics_status;
        } else if (nextDate && nextSlot && resolvedLogisticsStatus === 'PENDING_SCHEDULE') {
            resolvedLogisticsStatus = 'SCHEDULED';
        }

        if (resolvedLogisticsStatus === 'SCHEDULED' && (!nextDate || !nextSlot)) {
            res.status(400).json({
                error: 'Para programar el envío debes indicar fecha de entrega y franja horaria.',
            });
            return;
        }

        const nextSchedule: DeliveryScheduleData = {
            status: resolvedLogisticsStatus,
            scheduled_date: nextDate,
            time_slot: nextSlot,
            driver_name:
                driver_name !== undefined
                    ? driver_name
                        ? String(driver_name).trim().slice(0, 100)
                        : null
                    : prevSchedule.driver_name || null,
            internal_note:
                internal_note !== undefined
                    ? internal_note
                        ? String(internal_note).trim().slice(0, 400)
                        : null
                    : prevSchedule.internal_note || null,
            coordinated_at: new Date().toISOString(),
            coordinated_by: userId,
            delivered_at:
                resolvedLogisticsStatus === 'DELIVERED'
                    ? prevSchedule.delivered_at || new Date().toISOString()
                    : null,
        };

        let nextOrderStatus: OrderStatus = order.status;
        if (resolvedLogisticsStatus === 'IN_TRANSIT' && order.status === 'PAID') {
            nextOrderStatus = 'SHIPPED';
        } else if (
            resolvedLogisticsStatus === 'DELIVERED' &&
            (order.status === 'PAID' || order.status === 'SHIPPED')
        ) {
            nextOrderStatus = 'DELIVERED';
        } else if (
            (resolvedLogisticsStatus === 'SCHEDULED' || resolvedLogisticsStatus === 'PENDING_SCHEDULE') &&
            order.status === 'SHIPPED'
        ) {
            nextOrderStatus = 'PAID';
        }

        await prismaGlobal.order.update({
            where: { id: orderId },
            data: {
                status: nextOrderStatus,
                shipping_address: {
                    ...rawShipping,
                    delivery_schedule: nextSchedule,
                },
            },
        });

        const shortOrderId = order.id.slice(0, 8).toUpperCase();

        if (notify_customer && order.customer?.user_id) {
            const formattedDate = nextDate
                ? nextDate.split('-').reverse().join('/')
                : '';

            if (resolvedLogisticsStatus === 'SCHEDULED' && nextDate && nextSlot) {
                await NotificationsService.notify({
                    userId: order.customer.user_id,
                    role: Role.CUSTOMER,
                    type: NotificationType.ORDER_OUT_FOR_DELIVERY,
                    title: `Envío programado para tu pedido #${shortOrderId}`,
                    message: `Coordinamos la entrega de tu pedido para el ${formattedDate} en la franja de ${nextSlot} hs.`,
                    actionUrl: `/mis-compras?orderId=${order.id}`,
                    metadata: {
                        order_id: order.id,
                        scheduled_date: nextDate,
                        time_slot: nextSlot,
                    },
                    dedupKey: `shipment_scheduled:${order.id}:${nextDate}:${nextSlot}`,
                });
            } else if (resolvedLogisticsStatus === 'IN_TRANSIT') {
                await NotificationsService.notify({
                    userId: order.customer.user_id,
                    role: Role.CUSTOMER,
                    type: NotificationType.ORDER_OUT_FOR_DELIVERY,
                    title: '¡Tu pedido está en camino!',
                    message: `Nuestro transporte salió con tu pedido #${shortOrderId}${
                        nextSlot ? ` (franja estimada ${nextSlot} hs)` : ''
                    }.`,
                    actionUrl: `/mis-compras?orderId=${order.id}`,
                    metadata: { order_id: order.id },
                    dedupKey: `order_shipped:${order.id}`,
                });
            } else if (resolvedLogisticsStatus === 'DELIVERED') {
                await NotificationsService.notify({
                    userId: order.customer.user_id,
                    role: Role.CUSTOMER,
                    type: NotificationType.ORDER_DELIVERED,
                    title: '¡Pedido entregado!',
                    message: `Tu pedido #${shortOrderId} fue entregado con éxito. ¡Gracias por tu compra!`,
                    actionUrl: `/mis-compras?orderId=${order.id}`,
                    metadata: { order_id: order.id },
                    dedupKey: `order_delivered:${order.id}`,
                });
            }
        }

        res.status(200).json({
            success: true,
            message: 'Programación de envío actualizada con éxito.',
            data: {
                id: orderId,
                order_status: nextOrderStatus,
                logistics_status: resolvedLogisticsStatus,
                delivery_schedule: nextSchedule,
            },
        });
    } catch (error: any) {
        console.error('[OrdersController.updateShipmentSchedule] Error crítico:', error.message);
        res.status(500).json({ error: 'Error interno al programar el envío.' });
    }
};

export const updateOrderStatus = async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user?.sub;
        const userRole = req.user?.role;
        const orderId = req.params.id as string;
        const nextStatusRaw = typeof req.body?.status === 'string' ? req.body.status.toUpperCase() : '';

        if (!userId || (userRole !== 'ADMIN' && userRole !== 'SELLER')) {
            res.status(403).json({ error: 'Permisos insuficientes para actualizar estados.' });
            return;
        }

        if (!UUID_REGEX.test(orderId)) {
            res.status(400).json({ error: 'Identificador de orden inválido.' });
            return;
        }

        if (!VALID_ORDER_STATUSES.includes(nextStatusRaw as OrderStatus)) {
            res.status(400).json({ error: 'Estado de orden no válido.' });
            return;
        }

        const nextStatus = nextStatusRaw as OrderStatus;

        const order = await prismaGlobal.order.findUnique({
            where: { id: orderId },
            select: {
                id: true,
                status: true,
                total_amount: true,
                payment_method: true,
                coupon_id: true,
                seller_id: true,
                seller: {
                    select: { user_id: true }
                },
                customer: {
                    select: { user_id: true }
                },
                items: {
                    select: {
                        product_id: true,
                        quantity: true,
                        unit_price: true,
                        applied_commission_rate: true,
                        product: {
                            select: {
                                name: true,
                                is_combo: true,
                                commission_rate: true,
                                combo_parts: {
                                    select: {
                                        product_id: true,
                                        quantity: true
                                    }
                                }
                            }
                        }
                    }
                }
            }
        });

        if (!order) {
            res.status(404).json({ error: 'Orden no encontrada.' });
            return;
        }

        if (userRole === 'SELLER') {
            const sellerProfile = await prismaGlobal.sellerProfile.findUnique({
                where: { user_id: userId },
                select: { id: true }
            });

            if (!sellerProfile || order.seller_id !== sellerProfile.id) {
                res.status(403).json({ error: 'No tienes permiso para modificar órdenes que no pertenecen a tus ventas.' });
                return;
            }
        }

        if (order.status === nextStatus) {
            res.status(200).json({
                success: true,
                message: 'La orden ya se encuentra en el estado indicado.',
                data: { id: order.id, status: order.status }
            });
            return;
        }

        const transitionMap = userRole === 'ADMIN' ? ADMIN_ALLOWED_TRANSITIONS : SELLER_ALLOWED_TRANSITIONS;
        const allowedTargets = transitionMap[order.status] || [];

        if (!allowedTargets.includes(nextStatus)) {
            res.status(400).json({
                error: `Transición no permitida de "${order.status}" a "${nextStatus}" para el rol ${userRole}.`
            });
            return;
        }

        const wasPaidOrShipped = order.status === 'PAID' || order.status === 'SHIPPED';
        const hadReservedTransferStock = order.status === 'PENDING' && order.payment_method === 'TRANSFERENCIA';
        const shouldRestoreStockOnCancel = wasPaidOrShipped || hadReservedTransferStock;

        let canceledCommissionsCount = 0;
        let createdCommissionAmount = 0;
        const touchedProductIds: string[] = [];

        let updatedCount = 0;
        try {
            updatedCount = await prismaGlobal.$transaction(async (tx) => {
                const updateResult = await tx.order.updateMany({
                    where: {
                        id: orderId,
                        status: order.status
                    },
                    data: {
                        status: nextStatus
                    }
                });

                if (updateResult.count === 0) {
                    return 0;
                }

                if (order.status === 'PENDING' && nextStatus === 'PAID') {
                    if (order.coupon_id && order.payment_method !== 'TRANSFERENCIA') {
                        await tx.coupon.update({
                            where: { id: order.coupon_id },
                            data: { used_count: { increment: 1 } }
                        });
                    }

                    if (order.payment_method !== 'TRANSFERENCIA') {
                        for (const item of order.items) {
                            if (!item.product_id || !item.product) continue;

                            if (item.product.is_combo && item.product.combo_parts.length > 0) {
                                for (const part of item.product.combo_parts) {
                                    const requiredQty = part.quantity * item.quantity;
                                    const decResult = await tx.product.updateMany({
                                        where: {
                                            id: part.product_id,
                                            physical_stock: { gte: requiredQty }
                                        },
                                        data: {
                                            physical_stock: { decrement: requiredQty },
                                            version: { increment: 1 }
                                        }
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
                                        physical_stock: { gte: item.quantity }
                                    },
                                    data: {
                                        physical_stock: { decrement: item.quantity },
                                        version: { increment: 1 }
                                    }
                                });

                                if (decResult.count === 0) {
                                    throw new Error(`STOCK_SHORTAGE:${item.product.name}`);
                                }
                                touchedProductIds.push(item.product_id);
                            }
                        }
                    }

                    if (order.seller_id) {
                        const existingCommission = await tx.commissionLedger.findFirst({
                            where: { order_id: orderId }
                        });

                        if (!existingCommission) {
                            const isSelfPurchase =
                                order.seller?.user_id &&
                                order.customer?.user_id &&
                                order.seller.user_id === order.customer.user_id;

                            if (!isSelfPurchase) {
                                let totalCommissionAmount = 0;
                                for (const item of order.items) {
                                    if (!item.product) continue;
                                    const rate =
                                        Number(item.applied_commission_rate) > 0
                                            ? Number(item.applied_commission_rate)
                                            : Number(item.product.commission_rate || 0);
                                    totalCommissionAmount += Number(item.unit_price) * item.quantity * (rate / 100);
                                }

                                if (totalCommissionAmount > 0) {
                                    const sanitizedCommission = Math.round(totalCommissionAmount * 100) / 100;
                                    const clearingDate = new Date();
                                    clearingDate.setDate(clearingDate.getDate() + 15);

                                    await tx.commissionLedger.create({
                                        data: {
                                            order_id: orderId,
                                            seller_id: order.seller_id,
                                            amount: sanitizedCommission,
                                            status: CommissionStatus.PENDING_CLEARANCE,
                                            clearing_date: clearingDate
                                        }
                                    });

                                    createdCommissionAmount = sanitizedCommission;
                                }
                            }
                        }
                    }
                }

                if (nextStatus === 'CANCELED') {
                    const couponWasConsumed = hadReservedTransferStock || wasPaidOrShipped;
                    if (order.coupon_id && couponWasConsumed) {
                        await tx.coupon.updateMany({
                            where: {
                                id: order.coupon_id,
                                used_count: { gt: 0 }
                            },
                            data: {
                                used_count: { decrement: 1 }
                            }
                        });
                    }

                    if (shouldRestoreStockOnCancel) {
                        for (const item of order.items) {
                            if (!item.product_id || !item.product) continue;

                            if (item.product.is_combo && item.product.combo_parts.length > 0) {
                                for (const part of item.product.combo_parts) {
                                    await tx.product.update({
                                        where: { id: part.product_id },
                                        data: {
                                            physical_stock: { increment: part.quantity * item.quantity },
                                            version: { increment: 1 }
                                        }
                                    });
                                }
                            } else {
                                await tx.product.update({
                                    where: { id: item.product_id },
                                    data: {
                                        physical_stock: { increment: item.quantity },
                                        version: { increment: 1 }
                                    }
                                });
                            }
                        }
                    }

                    if (wasPaidOrShipped) {
                        const canceledCommissions = await tx.commissionLedger.updateMany({
                            where: {
                                order_id: orderId,
                                status: { in: [CommissionStatus.PENDING_CLEARANCE, CommissionStatus.AVAILABLE] }
                            },
                            data: { status: CommissionStatus.CANCELED }
                        });
                        canceledCommissionsCount = canceledCommissions.count;
                    }

                    if (order.payment_method === 'CREDITO_CASA') {
                        const creditPlan = await tx.creditPlan.findUnique({
                            where: { order_id: orderId },
                            select: { id: true }
                        });

                        if (creditPlan) {
                            await tx.creditPlan.update({
                                where: { id: creditPlan.id },
                                data: { status: 'CANCELED' }
                            });

                            await tx.creditInstallment.updateMany({
                                where: {
                                    credit_plan_id: creditPlan.id,
                                    status: { in: ['PENDING', 'OVERDUE'] }
                                },
                                data: { status: 'CANCELED' }
                            });
                        }
                    }
                }

                return updateResult.count;
            });
        } catch (txError: any) {
            if (typeof txError?.message === 'string' && txError.message.startsWith('STOCK_SHORTAGE:')) {
                const productName = txError.message.replace('STOCK_SHORTAGE:', '');
                res.status(409).json({
                    error: `Stock insuficiente para "${productName}". No se puede aprobar la orden.`
                });
                return;
            }
            throw txError;
        }

        if (updatedCount === 0) {
            res.status(409).json({
                error: 'El estado de la orden cambió concurrentemente. Refresca el listado e intenta nuevamente.'
            });
            return;
        }

        if (touchedProductIds.length > 0) {
            await NotificationsService.checkAndNotifyLowStock(touchedProductIds);
        }

        const shortOrderId = order.id.slice(0, 8).toUpperCase();

        if (order.status === 'PENDING' && nextStatus === 'PAID') {
            if (order.seller_id && createdCommissionAmount > 0 && order.seller?.user_id) {
                await NotificationsService.notify({
                    userId: order.seller.user_id,
                    role: Role.SELLER,
                    type: NotificationType.COMMISSION_EARNED,
                    title: `Nueva comisión atribuida: +$${createdCommissionAmount.toFixed(2)}`,
                    message: `Pedido #${shortOrderId} confirmado. La comisión entra en período de garantía.`,
                    actionUrl: '/commissions',
                    metadata: {
                        order_id: order.id,
                        amount: createdCommissionAmount,
                        gateway: order.payment_method
                    },
                    dedupKey: `commission_earned:${order.id}`
                });
            }

            if (order.customer?.user_id) {
                await NotificationsService.notify({
                    userId: order.customer.user_id,
                    role: Role.CUSTOMER,
                    type: NotificationType.ORDER_PAID,
                    title: '¡Pago aprobado!',
                    message: `Confirmamos el pago de tu pedido #${shortOrderId} por $${Number(order.total_amount).toFixed(2)}. Ya estamos preparando tu compra.`,
                    actionUrl: `/mis-compras?orderId=${order.id}`,
                    metadata: {
                        order_id: order.id,
                        amount: Number(order.total_amount),
                        gateway: order.payment_method
                    },
                    dedupKey: `order_paid:${order.id}`
                });
            }
        }

        if (nextStatus === 'CANCELED' && canceledCommissionsCount > 0 && order.seller?.user_id) {
            await NotificationsService.notify({
                userId: order.seller.user_id,
                role: Role.SELLER,
                type: NotificationType.COMMISSION_REVERSED,
                title: 'Comisión revertida por cancelación',
                message: `La comisión del pedido #${shortOrderId} fue cancelada debido a la anulación de la orden.`,
                actionUrl: '/commissions',
                metadata: {
                    order_id: order.id,
                    previous_status: order.status
                },
                dedupKey: `commission_reversed_cancel:${order.id}`
            });
        }

        if (order.customer?.user_id) {
            if (nextStatus === 'SHIPPED') {
                await NotificationsService.notify({
                    userId: order.customer.user_id,
                    role: Role.CUSTOMER,
                    type: NotificationType.ORDER_OUT_FOR_DELIVERY,
                    title: '¡Tu pedido está en camino!',
                    message: `Tu pedido #${shortOrderId} ya fue despachado y está en reparto.`,
                    actionUrl: `/mis-compras?orderId=${order.id}`,
                    metadata: { order_id: order.id },
                    dedupKey: `order_shipped:${order.id}`
                });
            } else if (nextStatus === 'DELIVERED') {
                await NotificationsService.notify({
                    userId: order.customer.user_id,
                    role: Role.CUSTOMER,
                    type: NotificationType.ORDER_DELIVERED,
                    title: '¡Pedido entregado!',
                    message: `Tu pedido #${shortOrderId} fue entregado con éxito. ¡Gracias por tu compra!`,
                    actionUrl: `/mis-compras?orderId=${order.id}`,
                    metadata: { order_id: order.id },
                    dedupKey: `order_delivered:${order.id}`
                });
            } else if (nextStatus === 'CANCELED') {
                await NotificationsService.notify({
                    userId: order.customer.user_id,
                    role: Role.CUSTOMER,
                    type: NotificationType.ORDER_CANCELLED,
                    title: `Pedido #${shortOrderId} cancelado`,
                    message: wasPaidOrShipped
                        ? `Tu pedido #${shortOrderId} fue cancelado. Si corresponde un reembolso, nuestro equipo gestionará la devolución.`
                        : `Tu pedido #${shortOrderId} fue cancelado por falta de acreditación o disponibilidad.`,
                    actionUrl: `/mis-compras?orderId=${order.id}`,
                    metadata: {
                        order_id: order.id,
                        previous_status: order.status
                    },
                    dedupKey: `order_canceled:${order.id}`
                });
            }
        }

        res.status(200).json({
            success: true,
            message: `Estado actualizado a ${nextStatus}.`,
            data: {
                id: orderId,
                status: nextStatus,
                allowed_next_statuses: transitionMap[nextStatus] || []
            }
        });
    } catch (error: any) {
        console.error('[OrdersController.updateOrderStatus] Error crítico:', error.message);
        res.status(500).json({ error: 'Error interno al actualizar el estado de la orden.' });
    }
};

export const reportShippingIssue = async (req: Request, res: Response): Promise<void> => {
    try {
        const reportedBy = req.user?.sub;
        const orderId = req.params.id as string;
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

        if (!reportedBy) {
            res.status(401).json({ error: 'No autorizado.' });
            return;
        }

        if (!UUID_REGEX.test(orderId) || !reason) {
            res.status(400).json({ error: 'Debes indicar un ID de orden válido y el motivo de la incidencia.' });
            return;
        }

        const order = await prismaGlobal.order.findUnique({
            where: { id: orderId },
            select: {
                id: true,
                gateway_metadata: true,
                customer: {
                    select: { user_id: true }
                }
            }
        });

        if (!order) {
            res.status(404).json({ error: 'Orden no encontrada.' });
            return;
        }

        const existingMetadata =
            order.gateway_metadata && typeof order.gateway_metadata === 'object' && !Array.isArray(order.gateway_metadata)
                ? (order.gateway_metadata as Record<string, any>)
                : {};

        const previousIssues = Array.isArray(existingMetadata.shipping_issues)
            ? existingMetadata.shipping_issues
            : [];

        const newIssueEntry = {
            reason,
            reported_by: reportedBy,
            reported_at: new Date().toISOString()
        };

        await prismaGlobal.order.update({
            where: { id: orderId },
            data: {
                gateway_metadata: {
                    ...existingMetadata,
                    shipping_issues: [...previousIssues, newIssueEntry]
                }
            }
        });

        if (order.customer?.user_id) {
            await NotificationsService.notify({
                userId: order.customer.user_id,
                role: Role.CUSTOMER,
                type: NotificationType.SHIPPING_ISSUE,
                title: 'Incidencia en la entrega de tu pedido',
                message: `Pedido #${order.id.slice(0, 8).toUpperCase()}: ${reason}`,
                actionUrl: `/mis-compras?orderId=${order.id}`,
                metadata: {
                    order_id: order.id,
                    reason
                }
            });
        }

        res.status(200).json({
            success: true,
            message: 'Incidencia logística registrada y cliente notificado.'
        });
    } catch (error: any) {
        console.error('[OrdersController.reportShippingIssue] Error crítico:', error.message);
        res.status(500).json({ error: 'Error interno al registrar la incidencia logística.' });
    }
};

export const getMyOrders = async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user?.sub;
        if (!userId) {
            res.status(401).json({ error: 'No autorizado.' });
            return;
        }

        const customerProfile = await prismaGlobal.customerProfile.findUnique({
            where: { user_id: userId },
            select: { id: true }
        });

        if (!customerProfile) {
            res.status(200).json({
                success: true,
                data: [],
                meta: { total: 0, page: 1, limit: 10, totalPages: 0 }
            });
            return;
        }

        const page = Math.max(1, parseInt(req.query.page as string) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string) || 10));
        const skip = (page - 1) * limit;

        const statusQuery = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : '';
        const statusFilter = VALID_ORDER_STATUSES.includes(statusQuery as OrderStatus)
            ? (statusQuery as OrderStatus)
            : undefined;

        const whereClause = {
            customer_id: customerProfile.id,
            ...(statusFilter ? { status: statusFilter } : { status: { not: 'BUDGET' as OrderStatus } })
        };

        const [orders, totalCount] = await Promise.all([
            prismaGlobal.order.findMany({
                where: whereClause,
                select: {
                    id: true,
                    status: true,
                    total_amount: true,
                    discount_amount: true,
                    coupon_code: true,
                    payment_method: true,
                    shipping_cp: true,
                    shipping_address: true,
                    created_at: true,
                    updated_at: true,
                    seller: {
                        select: {
                            first_name: true,
                            last_name: true,
                            ref_code: true
                        }
                    },
                    credit_plan: {
                        include: {
                            installments: {
                                orderBy: { installment_number: 'asc' }
                            }
                        }
                    },
                    items: {
                        select: {
                            id: true,
                            quantity: true,
                            unit_price: true,
                            product: {
                                select: {
                                    id: true,
                                    sku: true,
                                    name: true,
                                    is_combo: true,
                                    images: {
                                        where: { is_primary: true },
                                        take: 1,
                                        select: { url: true, alt_text: true }
                                    }
                                }
                            }
                        }
                    }
                },
                orderBy: { created_at: 'desc' },
                skip,
                take: limit
            }),
            prismaGlobal.order.count({ where: whereClause })
        ]);

        const formattedOrders = orders.map((order) => ({
            id: order.id,
            order_number: order.id.slice(0, 8).toUpperCase(),
            status: order.status,
            total_amount: Number(order.total_amount),
            discount_amount: Number(order.discount_amount),
            coupon_code: order.coupon_code,
            payment_method: order.payment_method,
            shipping_cp: order.shipping_cp,
            shipping_address: order.shipping_address,
            created_at: order.created_at,
            updated_at: order.updated_at,
            advisor: order.seller
                ? {
                    name: `${order.seller.first_name} ${order.seller.last_name}`.trim(),
                    ref_code: order.seller.ref_code
                }
                : null,
            credit_plan: formatCustomerCreditPlan(order.credit_plan),
            items: order.items.map((item) => ({
                id: item.id,
                product_id: item.product?.id || null,
                sku: item.product?.sku || 'N/A',
                name: item.product?.name || 'Producto discontinuado',
                is_combo: item.product?.is_combo || false,
                image_url: item.product?.images?.[0]?.url || null,
                quantity: item.quantity,
                unit_price: Number(item.unit_price),
                subtotal: Number(item.unit_price) * item.quantity
            }))
        }));

        res.status(200).json({
            success: true,
            data: formattedOrders,
            meta: {
                total: totalCount,
                page,
                limit,
                totalPages: Math.ceil(totalCount / limit)
            }
        });
    } catch (error: any) {
        console.error('[OrdersController.getMyOrders] Error crítico:', error.message);
        res.status(500).json({ error: 'Fallo interno al obtener el historial de compras.' });
    }
};

export const getMyOrderDetail = async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user?.sub;
        const orderId = req.params.id as string;

        if (!userId) {
            res.status(401).json({ error: 'No autorizado.' });
            return;
        }

        if (!UUID_REGEX.test(orderId)) {
            res.status(400).json({ error: 'Identificador de pedido inválido.' });
            return;
        }

        const customerProfile = await prismaGlobal.customerProfile.findUnique({
            where: { user_id: userId },
            select: { id: true }
        });

        if (!customerProfile) {
            res.status(404).json({ error: 'Pedido no encontrado.' });
            return;
        }

        const order = await prismaGlobal.order.findFirst({
            where: {
                id: orderId,
                customer_id: customerProfile.id
            },
            include: {
                seller: {
                    select: {
                        first_name: true,
                        last_name: true,
                        ref_code: true
                    }
                },
                credit_plan: {
                    include: {
                        installments: {
                            orderBy: { installment_number: 'asc' }
                        }
                    }
                },
                items: {
                    include: {
                        product: {
                            select: {
                                id: true,
                                sku: true,
                                name: true,
                                is_combo: true,
                                images: {
                                    where: { is_primary: true },
                                    take: 1,
                                    select: { url: true, alt_text: true }
                                }
                            }
                        }
                    }
                }
            }
        });

        if (!order) {
            res.status(404).json({ error: 'Pedido no encontrado.' });
            return;
        }

        res.status(200).json({
            success: true,
            data: {
                id: order.id,
                order_number: order.id.slice(0, 8).toUpperCase(),
                status: order.status,
                total_amount: Number(order.total_amount),
                discount_amount: Number(order.discount_amount),
                coupon_code: order.coupon_code,
                payment_method: order.payment_method,
                shipping_cp: order.shipping_cp,
                shipping_address: order.shipping_address,
                created_at: order.created_at,
                updated_at: order.updated_at,
                advisor: order.seller
                    ? {
                        name: `${order.seller.first_name} ${order.seller.last_name}`.trim(),
                        ref_code: order.seller.ref_code
                    }
                    : null,
                credit_plan: formatCustomerCreditPlan(order.credit_plan),
                items: order.items.map((item) => ({
                    id: item.id,
                    product_id: item.product?.id || null,
                    sku: item.product?.sku || 'N/A',
                    name: item.product?.name || 'Producto discontinuado',
                    is_combo: item.product?.is_combo || false,
                    image_url: item.product?.images?.[0]?.url || null,
                    quantity: item.quantity,
                    unit_price: Number(item.unit_price),
                    subtotal: Number(item.unit_price) * item.quantity
                }))
            }
        });
    } catch (error: any) {
        console.error('[OrdersController.getMyOrderDetail] Error:', error.message);
        res.status(500).json({ error: 'Error interno al consultar el detalle del pedido.' });
    }
};

export const getOrderPublicStatus = async (req: Request, res: Response): Promise<void> => {
    try {
        const id = req.params.id as string;

        if (!UUID_REGEX.test(id)) {
            res.status(400).json({ error: 'Identificador de orden inválido.' });
            return;
        }

        const order = await prismaGlobal.order.findUnique({
            where: { id },
            select: {
                id: true,
                status: true,
                payment_method: true,
                total_amount: true,
                created_at: true,
                _count: {
                    select: { items: true }
                }
            }
        });

        if (!order) {
            res.status(404).json({ error: 'Orden no encontrada.' });
            return;
        }

        res.status(200).json({
            id: order.id,
            status: order.status,
            payment_method: order.payment_method,
            total_amount: Number(order.total_amount),
            items_count: order._count.items,
            created_at: order.created_at
        });
    } catch (error: any) {
        console.error('[OrdersController.getOrderPublicStatus] Error:', error.message);
        res.status(500).json({ error: 'Error interno al verificar el estado de la orden.' });
    }
};