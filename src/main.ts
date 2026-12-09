import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import 'dotenv/config';
import { AppModule } from './app.module';
import { ConfigError, loadConfig } from './config/config';

async function bootstrap() {
  const logger = new Logger('Bootstrap');
  try {
    const config = loadConfig();
    // Log only non-secret values.
    logger.log(
      `config ok: iamUrl=${config.iamUrl} iamClientId=${config.iamClientId} iamHttpTimeoutMs=${config.iamHttpTimeoutMs} lifecycleMaxAttempts=${config.lifecycleMaxAttempts} lifecycleRetireMaxAttempts=${config.lifecycleRetireMaxAttempts} agentNodes=${config.agent ? `enabled agentInstance=${config.agent.instance} agentImage=${config.agent.image}` : 'disabled'}`,
    );
  } catch (err) {
    if (err instanceof ConfigError) {
      logger.error(err.message);
      process.exit(1);
    }
    throw err;
  }
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  const port = process.env.PORT ? Number(process.env.PORT) : 4000;
  logger.log(`NODE_ENV=${process.env.NODE_ENV ?? '(unset)'}`);
  await app.listen(port);
}
void bootstrap();
