import { Request, Response } from 'express';
import { SellerScheduleService } from './sellerSchedule.service';

const TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const getSellerScheduleSettings = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const config = await SellerScheduleService.getOrCreateSettings(req.prisma);
    const evaluation = SellerScheduleService.evaluate(config);

    res.status(200).json(evaluation);
  } catch (error) {
    console.error('[SettingsController.getSellerScheduleSettings] Error:', error);
    res.status(500).json({ error: 'Error al obtener la configuración horaria.' });
  }
};

export const updateSellerScheduleSettings = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { enabled, timezone, days, start_time, end_time } = req.body as {
      enabled?: boolean;
      timezone?: string;
      days?: number[];
      start_time?: string;
      end_time?: string;
    };

    if (enabled !== undefined && typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'El campo "enabled" debe ser booleano.' });
      return;
    }

    if (days !== undefined) {
      if (
        !Array.isArray(days) ||
        days.some((d) => typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > 6)
      ) {
        res.status(400).json({
          error: 'Los días deben ser un arreglo de números enteros entre 0 (Dom) y 6 (Sáb).',
        });
        return;
      }
    }

    if (start_time !== undefined && !TIME_REGEX.test(start_time)) {
      res.status(400).json({ error: 'La hora de inicio debe tener formato HH:mm (ej. 08:30).' });
      return;
    }

    if (end_time !== undefined && !TIME_REGEX.test(end_time)) {
      res.status(400).json({ error: 'La hora de cierre debe tener formato HH:mm (ej. 20:30).' });
      return;
    }

    const uniqueSortedDays =
      days !== undefined ? Array.from(new Set(days)).sort((a, b) => a - b) : undefined;

    const updatedConfig = await SellerScheduleService.updateSettings(req.prisma, {
      enabled,
      timezone: timezone?.trim() || undefined,
      days: uniqueSortedDays,
      start_time,
      end_time,
    });

    const evaluation = SellerScheduleService.evaluate(updatedConfig);

    res.status(200).json({
      message: 'Horario operativo de vendedores actualizado correctamente.',
      ...evaluation,
    });
  } catch (error) {
    console.error('[SettingsController.updateSellerScheduleSettings] Error:', error);
    res.status(500).json({ error: 'Error al actualizar la configuración horaria.' });
  }
};