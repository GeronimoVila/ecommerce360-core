import Redis from 'ioredis';
import prisma from '../config/prisma';

const redisClient = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');

const CACHE_KEYS = {
  PAYMENT_RULES: 'catalog:payment_rules',
  CATEGORIES_TREE: 'catalog:categories_tree',
  SHIPPING_SCHEDULE_CONFIG: 'storefront:shipping_schedule_config',
};

export interface ShippingScheduleConfig {
  working_days: string;
  start_hour: string;
  end_hour: string;
  time_slots: string[];
  operational_note: string;
  updated_at?: string;
}

export const DEFAULT_SHIPPING_SCHEDULE_CONFIG: ShippingScheduleConfig = {
  working_days: 'Lunes a Viernes',
  start_hour: '08:00',
  end_hour: '18:00',
  time_slots: ['08:00 a 13:00', '13:00 a 18:00', '08:00 a 18:00'],
  operational_note:
    'Los envíos a domicilio se realizan de Lunes a Viernes de 08:00 a 18:00 hs. Una vez acreditado el pago, coordinaremos la franja exacta de entrega.',
};

export const RedisService = {
  async get(key: string): Promise<string | null> {
    return await redisClient.get(key);
  },

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (ttlSeconds) {
      await redisClient.set(key, value, 'EX', ttlSeconds);
    } else {
      await redisClient.set(key, value);
    }
  },

  async acquireLock(key: string, ttlSeconds: number): Promise<boolean> {
    const result = await redisClient.set(key, 'LOCKED', 'EX', ttlSeconds, 'NX');
    return result === 'OK';
  },

  async releaseLock(key: string): Promise<void> {
    await redisClient.del(key);
  },

  async banToken(jti: string, expTimestamp: number): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const ttl = expTimestamp - now;

    if (ttl > 0) {
      await redisClient.setex(`banned_jwt:${jti}`, ttl, 'revoked');
    }
  },

  async isTokenBanned(jti: string): Promise<boolean> {
    const result = await redisClient.get(`banned_jwt:${jti}`);
    return result !== null;
  },

  async banUserId(userId: string, ttlSeconds: number): Promise<void> {
    if (ttlSeconds > 0) {
      await redisClient.setex(`banned_user:${userId}`, ttlSeconds, 'true');
    }
  },

  async isUserBanned(userId: string): Promise<boolean> {
    const result = await redisClient.get(`banned_user:${userId}`);
    return result !== null;
  },

  async unbanUserId(userId: string): Promise<void> {
    try {
      await redisClient.del(`banned_user:${userId}`);
    } catch (error) {
      console.error(`[RedisService] Error eliminando baneo del usuario ${userId}:`, error);
    }
  },

  async setComboStock(comboId: string, stock: number): Promise<void> {
    await redisClient.setex(`combo:stock:${comboId}`, 86400, stock.toString());
  },

  async getComboStock(comboId: string): Promise<number | null> {
    const stock = await redisClient.get(`combo:stock:${comboId}`);
    return stock !== null ? parseInt(stock, 10) : null;
  },

  async registerComboDependencies(comboId: string, partIds: string[]): Promise<void> {
    const pipeline = redisClient.pipeline();
    for (const partId of partIds) {
      pipeline.sadd(`part:combos:${partId}`, comboId);
    }
    await pipeline.exec();
  },

  async removeComboDependencies(comboId: string, oldPartIds: string[]): Promise<void> {
    if (oldPartIds.length === 0) return;

    const pipeline = redisClient.pipeline();
    for (const partId of oldPartIds) {
      pipeline.srem(`part:combos:${partId}`, comboId);
    }
    await pipeline.exec();
  },

  async getCombosByPart(partId: string): Promise<string[]> {
    return await redisClient.smembers(`part:combos:${partId}`);
  },

  async getMultipleComboStocks(comboIds: string[]): Promise<Record<string, number>> {
    if (comboIds.length === 0) return {};

    const keys = comboIds.map((id) => `combo:stock:${id}`);
    const values = await redisClient.mget(keys);

    const result: Record<string, number> = {};
    comboIds.forEach((id, index) => {
      const val = values[index];
      result[id] = val !== null ? parseInt(val, 10) : 0;
    });

    return result;
  },

  async getActivePaymentRules(): Promise<any[]> {
    try {
      const cachedRules = await redisClient.get(CACHE_KEYS.PAYMENT_RULES);
      if (cachedRules) {
        return JSON.parse(cachedRules);
      }

      const rules = await prisma.paymentRule.findMany({
        where: { is_active: true },
      });

      await redisClient.set(CACHE_KEYS.PAYMENT_RULES, JSON.stringify(rules));

      return rules;
    } catch (error) {
      console.error('[RedisService] Error en caché de Payment Rules, fallback a DB:', error);
      return await prisma.paymentRule.findMany({ where: { is_active: true } });
    }
  },

  async invalidatePaymentRules(): Promise<void> {
    try {
      await redisClient.del(CACHE_KEYS.PAYMENT_RULES);
      console.log('[RedisService] Caché de Payment Rules invalidada.');
    } catch (error) {
      console.error('[RedisService] Error al invalidar caché:', error);
    }
  },

  async setSellerValidation(sellerId: string, payload: any, ttlSeconds: number = 3600): Promise<void> {
    const key = `seller_validation:${sellerId}`;
    await redisClient.setex(key, ttlSeconds, JSON.stringify(payload));
  },

  async getSellerValidation(sellerId: string): Promise<any | null> {
    const key = `seller_validation:${sellerId}`;
    const data = await redisClient.get(key);
    return data ? JSON.parse(data) : null;
  },

  async getCategoriesTree(): Promise<any[] | null> {
    try {
      const cached = await redisClient.get(CACHE_KEYS.CATEGORIES_TREE);
      return cached ? JSON.parse(cached) : null;
    } catch (error) {
      console.error('[RedisService] Error leyendo árbol de categorías:', error);
      return null;
    }
  },

  async setCategoriesTree(tree: any[], ttlSeconds: number = 3600): Promise<void> {
    try {
      await redisClient.setex(CACHE_KEYS.CATEGORIES_TREE, ttlSeconds, JSON.stringify(tree));
    } catch (error) {
      console.error('[RedisService] Error guardando árbol de categorías:', error);
    }
  },

  async invalidateCategoriesTree(): Promise<void> {
    try {
      await redisClient.del(CACHE_KEYS.CATEGORIES_TREE);
    } catch (error) {
      console.error('[RedisService] Error invalidando árbol de categorías:', error);
    }
  },

  async getShippingScheduleConfig(): Promise<ShippingScheduleConfig> {
    try {
      const raw = await redisClient.get(CACHE_KEYS.SHIPPING_SCHEDULE_CONFIG);
      if (!raw) return DEFAULT_SHIPPING_SCHEDULE_CONFIG;
      const parsed = JSON.parse(raw);
      return {
        ...DEFAULT_SHIPPING_SCHEDULE_CONFIG,
        ...parsed,
        time_slots:
          Array.isArray(parsed.time_slots) && parsed.time_slots.length > 0
            ? parsed.time_slots
            : DEFAULT_SHIPPING_SCHEDULE_CONFIG.time_slots,
      };
    } catch (error) {
      console.error('[RedisService] Error leyendo configuración de horarios de envío:', error);
      return DEFAULT_SHIPPING_SCHEDULE_CONFIG;
    }
  },

  async setShippingScheduleConfig(config: ShippingScheduleConfig): Promise<ShippingScheduleConfig> {
    const normalized: ShippingScheduleConfig = {
      working_days: String(config.working_days || DEFAULT_SHIPPING_SCHEDULE_CONFIG.working_days).trim(),
      start_hour: String(config.start_hour || DEFAULT_SHIPPING_SCHEDULE_CONFIG.start_hour).trim(),
      end_hour: String(config.end_hour || DEFAULT_SHIPPING_SCHEDULE_CONFIG.end_hour).trim(),
      time_slots:
        Array.isArray(config.time_slots) && config.time_slots.length > 0
          ? config.time_slots.map((s) => String(s).trim()).filter(Boolean)
          : DEFAULT_SHIPPING_SCHEDULE_CONFIG.time_slots,
      operational_note: String(config.operational_note || '').trim(),
      updated_at: new Date().toISOString(),
    };

    await redisClient.set(CACHE_KEYS.SHIPPING_SCHEDULE_CONFIG, JSON.stringify(normalized));
    return normalized;
  },
};