import { Controller, Get, Module } from '@nestjs/common';
import { ChatModule } from './chat/chat.module';

@Controller()
class HealthController {
  @Get('health')
  health() {
    return { status: 'ok' };
  }
}

@Module({
  imports: [ChatModule],
  controllers: [HealthController],
})
export class AppModule {}
