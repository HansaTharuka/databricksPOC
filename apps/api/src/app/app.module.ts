import { Controller, Get, Module } from '@nestjs/common';
import { ChatModule } from './chat/chat.module';
import { GenieAppModule } from './genie-app/genie-app.module';

@Controller()
class HealthController {
  @Get('health')
  health() {
    return { status: 'ok' };
  }
}

@Module({
  imports: [ChatModule, GenieAppModule],
  controllers: [HealthController],
})
export class AppModule {}
