import { BadRequestException, Body, Controller, Get, Inject, Logger, NotFoundException, Param, Post, Res, UseGuards } from '@nestjs/common';
import { pipeUIMessageStreamToResponse } from 'ai';
import type { Response } from 'express';
import { StubAuthGuard } from '../common/stub-auth.guard';
import { ChatRequest, ChatService } from './chat.service';

@Controller('chat')
@UseGuards(StubAuthGuard)
export class ChatController {
  private readonly logger = new Logger(ChatController.name);

  // Explicit @Inject because tsx (esbuild) does not emit decorator metadata.
  constructor(@Inject(ChatService) private readonly chatService: ChatService) {}

  @Post()
  async chat(@Body() body: ChatRequest, @Res() res: Response) {
    if (!Array.isArray(body?.messages) || body.messages.length === 0) {
      throw new BadRequestException('messages must be a non-empty array');
    }
    this.logger.log(`POST /chat threadId=${body.threadId ?? '(new)'}`);

    // Aborts the agents (and the running Genie turn) when the browser stops or disconnects.
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });

    const { threadId, stream } = await this.chatService.chatHandler(body, abort.signal);

    // Write the SSE stream straight to the Express response (bypasses Nest serialisation).
    pipeUIMessageStreamToResponse({
      response: res,
      stream,
      headers: { 'x-thread-id': threadId },
    });
  }

  @Get('threads/:id')
  getThread(@Param('id') id: string) {
    const messages = this.chatService.getThread(id);
    if (!messages) throw new NotFoundException(`Thread ${id} not found`);
    return { threadId: id, messages };
  }
}
