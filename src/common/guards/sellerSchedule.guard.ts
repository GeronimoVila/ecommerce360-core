import { Request, Response, NextFunction } from 'express';
import { SellerScheduleService } from '../../settings/sellerSchedule.service';

export const requireSellerActiveSchedule = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    if (!req.user || req.user.role !== 'SELLER') {
      next();
      return;
    }

    const config = await SellerScheduleService.getOrCreateSettings(req.prisma);
    const evaluation = SellerScheduleService.evaluate(config);

    if (!evaluation.is_allowed_now) {
      res.status(403).json({
        error:
          evaluation.reason ||
          'La creación de nuevos pedidos está deshabilitada fuera del horario operativo.',
        code: 'SELLER_OUT_OF_SCHEDULE',
        schedule: evaluation.config,
      });
      return;
    }

    next();
  } catch (error) {
    console.error('[SellerScheduleGuard] Error validando horario de vendedor:', error);
    res.status(500).json({ error: 'Error interno al validar el horario operativo.' });
  }
};