import { Request } from 'express';

export interface SellerScheduleConfig {
  enabled: boolean;
  timezone: string;
  days: number[];
  start_time: string;
  end_time: string;
}

export interface SellerScheduleEvaluation {
  config: SellerScheduleConfig;
  is_allowed_now: boolean;
  current_day: number;
  current_time: string;
  reason?: string;
}

const DEFAULT_ID = 'DEFAULT_STORE';
const DAY_NAMES_ES: Record<number, string> = {
  0: 'Domingo',
  1: 'Lunes',
  2: 'Martes',
  3: 'Miércoles',
  4: 'Jueves',
  5: 'Viernes',
  6: 'Sábado',
};

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function parseTimeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function getZonedDayAndTime(
  date: Date,
  timeZone: string
): { day: number; hhmm: string; minutes: number } {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });

    const parts = formatter.formatToParts(date);
    const weekdayStr = parts.find((p) => p.type === 'weekday')?.value || 'Mon';
    let hour = Number(parts.find((p) => p.type === 'hour')?.value || '0');
    const minute = Number(parts.find((p) => p.type === 'minute')?.value || '0');

    if (hour === 24) hour = 0;

    const day = WEEKDAY_MAP[weekdayStr] ?? 1;
    const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    return { day, hhmm, minutes: hour * 60 + minute };
  } catch {
    const arDate = new Date(date.getTime() - 3 * 60 * 60 * 1000);
    const day = arDate.getUTCDay();
    const hour = arDate.getUTCHours();
    const minute = arDate.getUTCMinutes();
    const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    return { day, hhmm, minutes: hour * 60 + minute };
  }
}

export class SellerScheduleService {
  static async getOrCreateSettings(
    prisma: Request['prisma']
  ): Promise<SellerScheduleConfig> {
    const row = await prisma.storeSettings.upsert({
      where: { id: DEFAULT_ID },
      update: {},
      create: {
        id: DEFAULT_ID,
        seller_schedule_enabled: false,
        seller_schedule_timezone: 'America/Argentina/Buenos_Aires',
        seller_schedule_days: [1, 2, 3, 4, 5, 6],
        seller_schedule_start: '08:30',
        seller_schedule_end: '20:30',
      },
    });

    return {
      enabled: row.seller_schedule_enabled,
      timezone: row.seller_schedule_timezone,
      days: row.seller_schedule_days,
      start_time: row.seller_schedule_start,
      end_time: row.seller_schedule_end,
    };
  }

  static async updateSettings(
    prisma: Request['prisma'],
    input: Partial<SellerScheduleConfig>
  ): Promise<SellerScheduleConfig> {
    const current = await this.getOrCreateSettings(prisma);

    const updated = await prisma.storeSettings.update({
      where: { id: DEFAULT_ID },
      data: {
        ...(input.enabled !== undefined && { seller_schedule_enabled: input.enabled }),
        ...(input.timezone !== undefined && { seller_schedule_timezone: input.timezone }),
        ...(input.days !== undefined && { seller_schedule_days: input.days }),
        ...(input.start_time !== undefined && { seller_schedule_start: input.start_time }),
        ...(input.end_time !== undefined && { seller_schedule_end: input.end_time }),
      },
    });

    return {
      enabled: updated.seller_schedule_enabled ?? current.enabled,
      timezone: updated.seller_schedule_timezone,
      days: updated.seller_schedule_days,
      start_time: updated.seller_schedule_start,
      end_time: updated.seller_schedule_end,
    };
  }

  static evaluate(
    config: SellerScheduleConfig,
    now: Date = new Date()
  ): SellerScheduleEvaluation {
    const { day, hhmm, minutes } = getZonedDayAndTime(now, config.timezone);

    if (!config.enabled) {
      return {
        config,
        is_allowed_now: true,
        current_day: day,
        current_time: hhmm,
      };
    }

    const activeDaysLabel =
      config.days.length > 0
        ? config.days
            .slice()
            .sort((a, b) => a - b)
            .map((d) => DAY_NAMES_ES[d])
            .join(', ')
        : 'Ningún día';

    const scheduleSummary = `Días habilitados: ${activeDaysLabel} de ${config.start_time} a ${config.end_time} hs.`;

    if (!config.days.includes(day)) {
      return {
        config,
        is_allowed_now: false,
        current_day: day,
        current_time: hhmm,
        reason: `Hoy (${DAY_NAMES_ES[day]}) no está habilitada la carga de pedidos para vendedores. ${scheduleSummary}`,
      };
    }

    const startMin = parseTimeToMinutes(config.start_time);
    const endMin = parseTimeToMinutes(config.end_time);

    const isWithinHours =
      startMin <= endMin
        ? minutes >= startMin && minutes < endMin
        : minutes >= startMin || minutes < endMin;

    if (!isWithinHours) {
      return {
        config,
        is_allowed_now: false,
        current_day: day,
        current_time: hhmm,
        reason: `Fuera de horario operativo para vendedores (hora actual: ${hhmm} hs). ${scheduleSummary}`,
      };
    }

    return {
      config,
      is_allowed_now: true,
      current_day: day,
      current_time: hhmm,
    };
  }
}