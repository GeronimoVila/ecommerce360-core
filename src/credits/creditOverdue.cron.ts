import cron from 'node-cron';
import { prismaGlobal } from '../config/prisma';
import { RedisService } from '../redis/redis.service';

const LOCK_KEY = 'cron:credits:overdue:lock';

export const startCreditOverdueCron = () => {
  cron.schedule('30 2 * * *', async () => {
    const acquired = await RedisService.acquireLock(LOCK_KEY, 600);
    if (!acquired) return;

    try {
      const now = new Date();

      const overdueInstallments = await prismaGlobal.creditInstallment.findMany({
        where: {
          status: 'PENDING',
          due_date: { lt: now },
        },
        select: {
          id: true,
          credit_plan_id: true,
        },
      });

      if (overdueInstallments.length === 0) return;

      const ids = overdueInstallments.map((i) => i.id);
      const planIds = Array.from(new Set(overdueInstallments.map((i) => i.credit_plan_id)));

      await prismaGlobal.$transaction([
        prismaGlobal.creditInstallment.updateMany({
          where: { id: { in: ids }, status: 'PENDING' },
          data: { status: 'OVERDUE' },
        }),
        prismaGlobal.creditPlan.updateMany({
          where: { id: { in: planIds }, status: 'ACTIVE' },
          data: { status: 'DEFAULTED' },
        }),
      ]);

      console.log(`[CRON Créditos] ${ids.length} cuotas marcadas como vencidas (OVERDUE).`);
    } catch (error) {
      console.error('[CRON Créditos] Error marcando cuotas vencidas:', error);
    } finally {
      await RedisService.releaseLock(LOCK_KEY);
    }
  });
};