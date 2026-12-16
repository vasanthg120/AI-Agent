import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';
import { RedactingLogger } from './common/security/redacting.logger';
import { CustomDomainService } from './branding/domains/custom-domain.service';
import { corsOriginCallback } from './branding/domains/cors-origin';
import { productionConfigProblems } from './common/security/startup-checks';
import { securityHeaders } from './common/security/security-headers';
import { queryOperatorGuard } from './common/security/query-operator-guard';

async function bootstrap() {
  // Before anything connects: production never starts with a forgeable token
  // secret or a wildcard CORS origin (messages name the setting, never its value).
  const { fatal, warnings } = productionConfigProblems(process.env);
  for (const warning of warnings) console.warn(`[security] ${warning}`); // eslint-disable-line no-console
  if (fatal.length > 0) {
    for (const problem of fatal) console.error(`[security] ${problem}`); // eslint-disable-line no-console
    throw new Error('Refusing to start in production with an insecure configuration (see the [security] lines above).');
  }

  // rawBody: true exposes req.rawBody (the exact pre-parsed bytes) on every
  // request without changing existing routes' req.body JSON parsing at
  // all — needed only by billing-webhook.controller.ts, which must verify
  // Razorpay's HMAC signature against the literal bytes Razorpay signed,
  // not a re-serialized JSON.stringify(req.body) that could differ in
  // whitespace/key order.
  // The logger removes credentials from every message and stack trace.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    cors: false,
    rawBody: true,
    logger: new RedactingLogger(),
  });
  const config = app.get(ConfigService);

  // In production the backend sits behind Nginx (and Docker's network): without this, req.ip is the
  // proxy's address for everyone — every user would share one rate limit (ThrottlerGuard) and every
  // session/audit entry would show the proxy. Only a proxy on this machine or a private network
  // (loopback, Docker's 172.16/12, 10/8, 192.168/16) is believed about the client's real address.
  app.set('trust proxy', 'loopback, uniquelocal');

  // Baseline response headers on every answer, whatever proxy is (or isn't) in front.
  app.disable('x-powered-by');
  app.use(securityHeaders);
  // No `?field[$ne]=…` operator injection through any named query parameter.
  app.use(queryOperatorGuard);

  // CORS_ORIGIN as before, plus organizations' verified custom domains (HTTPS,
  // still in their plan) — the app served on a custom domain calls this API.
  app.enableCors({
    origin: corsOriginCallback(config.get<string>('corsOrigin'), app.get(CustomDomainService)),
    credentials: true,
  });
  // Only routes declared with a version get a /v1 prefix (the branding APIs);
  // every existing unversioned route keeps its path.
  app.enableVersioning({ type: VersioningType.URI });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  // Runs each module's shutdown hook (closing the Redis cache connection) on
  // SIGTERM and SIGINT; Nest then re-sends the signal, so the process still ends.
  app.enableShutdownHooks();

  const port = config.get<number>('port') ?? 3000;
  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(`Backend listening on :${port}`);
}

bootstrap();
