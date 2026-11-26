import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app/app.module';

// Values come from the root .env file (loaded with --env-file in package.json scripts).
const PORT = Number(process.env.API_PORT ?? 8080);
const UI_ORIGIN = process.env.UI_ORIGIN ?? 'http://localhost:3000';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableCors({
    origin: UI_ORIGIN,
    exposedHeaders: ['x-thread-id'],
  });
  await app.listen(PORT);
  Logger.log(`API listening on http://localhost:${PORT}`, 'Bootstrap');
}

bootstrap();
