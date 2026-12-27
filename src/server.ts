import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { disconnectPrisma } from './database/prisma.js';
import { closeRedisConnections } from './database/redis.js';
import { trackingGateway } from './gateways/tracking.gateway.js';
import { closeQueues } from './queues/index.js';

async function bootstrap() {
  const app = createApp();
  await trackingGateway.init();

  const server = app.listen(env.PORT, () => {
    logger.info(
      { port: env.PORT, evalEnabled: env.ENABLE_EVAL_ENDPOINTS },
      `Tomato Live API listening on port ${env.PORT}`
    );
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Graceful shutdown initiated');
    server.close(async () => {
      await trackingGateway.shutdown();
      await closeQueues();
      await closeRedisConnections();
      await disconnectPrisma();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.error({ err }, 'Failed to start Tomato Live API');
  process.exit(1);
});
