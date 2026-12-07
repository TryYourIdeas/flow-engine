"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const common_1 = require("@nestjs/common");
const core_1 = require("@nestjs/core");
require("dotenv/config");
const app_module_1 = require("./app.module");
const config_1 = require("./config/config");
async function bootstrap() {
    const logger = new common_1.Logger('Bootstrap');
    try {
        const config = (0, config_1.loadConfig)();
        logger.log(`config ok: iamUrl=${config.iamUrl} iamClientId=${config.iamClientId} iamHttpTimeoutMs=${config.iamHttpTimeoutMs} lifecycleMaxAttempts=${config.lifecycleMaxAttempts} lifecycleRetireMaxAttempts=${config.lifecycleRetireMaxAttempts}`);
    }
    catch (err) {
        if (err instanceof config_1.ConfigError) {
            logger.error(err.message);
            process.exit(1);
        }
        throw err;
    }
    const app = await core_1.NestFactory.create(app_module_1.AppModule);
    app.enableShutdownHooks();
    const port = process.env.PORT ? Number(process.env.PORT) : 4000;
    logger.log(`NODE_ENV=${process.env.NODE_ENV ?? '(unset)'}`);
    await app.listen(port);
}
void bootstrap();
//# sourceMappingURL=main.js.map