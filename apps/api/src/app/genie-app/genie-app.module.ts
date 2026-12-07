import { Module } from '@nestjs/common';
import { GenieAppController } from './genie-app.controller';

@Module({
  controllers: [GenieAppController],
})
export class GenieAppModule {}
