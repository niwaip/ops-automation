import { ChatController } from './chat.controller';
import { StreamEventType } from '../react-engine/interfaces';
import * as authGuard from '../../common/guards/ai-auth.guard';

describe('ChatController - slash commands persistence', () => {
  let controller: ChatController;
  let chatConversationService: any;
  let chatMediaService: any;
  let chatOrchestratorService: any;
  let chatFeedbackService: any;
  let userSandboxDispatcherService: any;
  let workspaceArtifactService: any;

  beforeEach(() => {
    chatConversationService = {
      listSessions: jest.fn(),
      getChatHistory: jest.fn(),
      deleteSession: jest.fn(),
      clearAllSessions: jest.fn(),
      persistConversation: jest.fn().mockResolvedValue({
        id: 'session-123',
        title: '快捷指令帮助',
        status: 'active',
        updatedAt: '2026-10-15T15:00:00.000Z',
      }),
      buildSessionPatchEvent: jest.fn().mockImplementation((sessionId, session) => ({
        type: StreamEventType.SESSION_PATCH,
        sessionId,
        content: '',
        data: {
          title: session?.title,
          status: session?.status || 'active',
          updatedAt: session?.updatedAt,
        },
      })),
      streamChat: jest.fn(),
      chat: jest.fn(),
    };
    chatMediaService = {
      resolveUploadedFiles: jest.fn().mockResolvedValue([]),
    };
    chatOrchestratorService = {
      resolveAuthenticatedUser: jest.fn().mockResolvedValue({
        userId: 'law01',
        organizationId: 'org-test',
        userRoles: ['member'],
      }),
      chatStream: jest.fn(),
    };
    chatFeedbackService = {};
    userSandboxDispatcherService = {
      dispatchPersonalSandbox: jest.fn(),
    };
    workspaceArtifactService = {};

    controller = new ChatController(
      chatConversationService,
      chatMediaService,
      chatOrchestratorService,
      chatFeedbackService,
      userSandboxDispatcherService,
      workspaceArtifactService
    );
  });

  it('returns and persists /pdf help over SSE without generating or leaving a heartbeat', async () => {
    jest.useFakeTimers();
    try {
      const chunks: string[] = [];
      const res: any = {
        setHeader: jest.fn(),
        write: jest.fn((chunk: string) => chunks.push(chunk)),
        end: jest.fn(),
      };
      await controller.chatStream(
        { message: '/pdf', sessionId: 'pdf-help', config: { mode: 'chat' } },
        { headers: { authorization: 'Bearer test-token' } } as any,
        res
      );
      const events = chunks.map((chunk) => JSON.parse(chunk.slice(6).trim()));
      expect(events.map((event) => event.type)).toEqual(['session_patch', 'observation', 'done']);
      expect(events[1].content).toContain('handout.pdf');
      expect(chatConversationService.persistConversation).toHaveBeenCalledWith(
        expect.objectContaining({ userContent: '/pdf', assistantContent: events[1].content })
      );
      expect(userSandboxDispatcherService.dispatchPersonalSandbox).not.toHaveBeenCalled();
      expect(chatConversationService.streamChat).not.toHaveBeenCalled();
      expect(chatMediaService.resolveUploadedFiles).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('returns /pdf help in non-streaming chat without model generation', async () => {
    const result = await controller.chat(
      { message: ' /pdf ', config: { mode: 'chat' } },
      { headers: { authorization: 'Bearer test-token' } } as any
    );
    expect(result.response).toContain('PDF 生成与排版帮助');
    expect(chatConversationService.persistConversation).toHaveBeenCalledTimes(1);
    expect(chatConversationService.chat).not.toHaveBeenCalled();
    expect(userSandboxDispatcherService.dispatchPersonalSandbox).not.toHaveBeenCalled();
  });

  it('bypasses personal sandbox for workbench-summary sessions in streaming mode', async () => {
    const res: any = {
      setHeader: jest.fn(),
      write: jest.fn(),
      end: jest.fn(),
    };
    const req: any = {
      headers: { authorization: 'Bearer test-token' },
      on: jest.fn(),
    };
    await controller.chatStream(
      {
        message: '请生成今日工作总结',
        sessionId: 'workbench-summary-daily-12345678',
        config: { mode: 'chat', thinking: false },
      },
      req,
      res
    );
    expect(userSandboxDispatcherService.dispatchPersonalSandbox).not.toHaveBeenCalled();
    expect(chatConversationService.streamChat).toHaveBeenCalledTimes(1);
  });

  it('bypasses personal sandbox when bypassSandbox is explicitly true in non-streaming mode', async () => {
    chatConversationService.chat.mockResolvedValueOnce({ events: [], response: 'ok' });
    const req: any = {
      headers: { authorization: 'Bearer test-token' },
      on: jest.fn(),
    };
    await controller.chat(
      {
        message: '请生成周总结',
        sessionId: 'custom-summary-001',
        config: { mode: 'chat', bypassSandbox: true },
      },
      req
    );
    expect(userSandboxDispatcherService.dispatchPersonalSandbox).not.toHaveBeenCalled();
    expect(chatConversationService.chat).toHaveBeenCalledTimes(1);
  });

  it('also returns /pdf help for an authenticated internal chat request', async () => {
    const verifySecret = jest.spyOn(authGuard, 'verifyInternalSecret').mockReturnValue(true);
    try {
      const result = await controller.internalChat(
        { message: '/pdf', config: { mode: 'chat' } },
        { headers: { 'x-internal-auth': 'test-secret', 'x-user-id': 'law01' } } as any
      );
      expect(result.response).toContain('handout.pdf');
      expect(chatConversationService.persistConversation).toHaveBeenCalledTimes(1);
      expect(chatConversationService.chat).not.toHaveBeenCalled();
      expect(userSandboxDispatcherService.dispatchPersonalSandbox).not.toHaveBeenCalled();
    } finally {
      verifySecret.mockRestore();
    }
  });

  it('returns sandbox ERROR directly in internalChat without falling back to bare chat', async () => {
    const verifySecret = jest.spyOn(authGuard, 'verifyInternalSecret').mockReturnValue(true);
    const lockMsg = '⏳ 个人专属安全沙箱当前正在执行前序任务，排队等待超时。请稍候片刻再试。';
    userSandboxDispatcherService.dispatchPersonalSandbox.mockImplementationOnce(
      async (_body: any, emit: (evt: any) => void) => {
        emit({ type: StreamEventType.ERROR, content: lockMsg, data: { code: 'SANDBOX_BUSY' } });
        return true;
      }
    );
    try {
      const result = await controller.internalChat(
        { message: '上海明天的天气', sessionId: 'wechat:u1:s1', config: { mode: 'chat' } },
        { headers: { 'x-internal-auth': 'test-secret', 'x-user-id': 'law01' } } as any
      );
      expect(result.response).toBe(lockMsg);
      expect(result.events).toHaveLength(1);
      expect(chatConversationService.chat).not.toHaveBeenCalled();
    } finally {
      verifySecret.mockRestore();
    }
  });

  it('returns sandbox RESULT and outboundFiles in internalChat when handled', async () => {
    const verifySecret = jest.spyOn(authGuard, 'verifyInternalSecret').mockReturnValue(true);
    const files = [{ fileName: 'report.pdf', filePath: '/workspace/report.pdf' }];
    userSandboxDispatcherService.dispatchPersonalSandbox.mockImplementationOnce(
      async (_body: any, emit: (evt: any) => void) => {
        emit({ type: StreamEventType.RESULT, content: '上海明天晴 12~19°C', data: { outboundFiles: files } });
        return true;
      }
    );
    try {
      const result = await controller.internalChat(
        { message: '上海明天的天气', sessionId: 'wechat:u1:s1', config: { mode: 'chat' } },
        { headers: { 'x-internal-auth': 'test-secret', 'x-user-id': 'law01' } } as any
      );
      expect(result.response).toBe('上海明天晴 12~19°C');
      expect((result as any).outboundFiles).toEqual(files);
      expect(chatConversationService.chat).not.toHaveBeenCalled();
    } finally {
      verifySecret.mockRestore();
    }
  });

  it('falls back to chatConversationService.chat in internalChat only when sandbox returns false', async () => {
    const verifySecret = jest.spyOn(authGuard, 'verifyInternalSecret').mockReturnValue(true);
    userSandboxDispatcherService.dispatchPersonalSandbox.mockResolvedValueOnce(false);
    chatConversationService.chat.mockResolvedValueOnce({ response: 'fallback ok', events: [] });
    try {
      const result = await controller.internalChat(
        { message: '你好', sessionId: 'wechat:u1:s1', config: { mode: 'chat' } },
        { headers: { 'x-internal-auth': 'test-secret', 'x-user-id': 'law01' } } as any
      );
      expect(result.response).toBe('fallback ok');
      expect(chatConversationService.chat).toHaveBeenCalledTimes(1);
    } finally {
      verifySecret.mockRestore();
    }
  });

  it('persists conversation and emits session patch when /help command is received in chatStream', async () => {
    const writtenData: string[] = [];
    const mockRes: any = {
      setHeader: jest.fn(),
      write: jest.fn((chunk: string) => writtenData.push(chunk)),
      end: jest.fn(),
    };
    const mockReq: any = {
      headers: { authorization: 'Bearer test-token' },
      on: jest.fn(),
    };
    const body: any = {
      message: '/help',
      sessionId: 'chat-session-1792047040333-vmsjb00s',
      clientMessageId: 'user-msg-001',
      clientAssistantMessageId: 'asst-msg-001',
      config: { mode: 'task' },
    };

    await controller.chatStream(body, mockReq, mockRes);

    expect(chatConversationService.persistConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'chat-session-1792047040333-vmsjb00s',
        userContent: '/help',
        assistantContent: expect.stringContaining('企业工作能力（当前已就绪）'),
        ownerUserId: 'law01',
        clientMessageId: 'user-msg-001',
        clientAssistantMessageId: 'asst-msg-001',
      })
    );

    expect(mockRes.end).toHaveBeenCalled();
    const joined = writtenData.join('');
    expect(joined).toContain('session_patch');
    expect(joined).toContain('快捷指令帮助');
    expect(joined).toContain('observation');
    expect(joined).toContain('Stream completed');
  });

  it('persists conversation when /help command is received in non-streaming chat', async () => {
    const mockReq: any = {
      headers: { authorization: 'Bearer test-token' },
    };
    const body: any = {
      message: '/help',
      sessionId: 'chat-session-sync-001',
      clientMessageId: 'user-msg-sync',
      clientAssistantMessageId: 'asst-msg-sync',
      config: { mode: 'task' },
    };

    const res = await controller.chat(body, mockReq);

    expect(chatConversationService.persistConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'chat-session-sync-001',
        userContent: '/help',
        assistantContent: expect.stringContaining('企业工作能力（当前已就绪）'),
        ownerUserId: 'law01',
        clientMessageId: 'user-msg-sync',
        clientAssistantMessageId: 'asst-msg-sync',
      })
    );
    expect(res.response).toContain('快捷指令帮助');
  });

  it('resets and clears session without polluting history when /clear command is received in chatStream', async () => {
    const writtenData: string[] = [];
    const mockRes: any = {
      setHeader: jest.fn(),
      write: jest.fn((chunk: string) => writtenData.push(chunk)),
      end: jest.fn(),
      writableEnded: false,
    };
    const mockReq: any = {
      socket: { setTimeout: jest.fn() },
      headers: { authorization: 'Bearer test-token' },
    };
    const body: any = {
      message: '/clear',
      sessionId: 'chat-session-to-clear',
      clientMessageId: 'user-msg-clear',
      clientAssistantMessageId: 'asst-msg-clear',
      config: { mode: 'chat' },
    };

    await controller.chatStream(body, mockReq, mockRes);

    expect(chatConversationService.deleteSession).toHaveBeenCalledWith(
      'chat-session-to-clear',
      'law01'
    );
    expect(chatConversationService.persistConversation).not.toHaveBeenCalled();
    expect(mockRes.end).toHaveBeenCalled();
    const joined = writtenData.join('');
    expect(joined).toContain('已为你开启全新会话');
    expect(joined).toContain('Stream completed');
  });

  it('resets and clears session when /clear command is received in non-streaming chat', async () => {
    const mockReq: any = {
      headers: { authorization: 'Bearer test-token' },
    };
    const body: any = {
      message: '/clear',
      sessionId: 'chat-session-sync-clear',
      clientMessageId: 'user-msg-sync-clear',
      clientAssistantMessageId: 'asst-msg-sync-clear',
      config: { mode: 'chat' },
    };

    const res = await controller.chat(body, mockReq);

    expect(chatConversationService.deleteSession).toHaveBeenCalledWith(
      'chat-session-sync-clear',
      'law01'
    );
    expect(chatConversationService.persistConversation).not.toHaveBeenCalled();
    expect(res.response).toContain('已为你开启全新会话');
  });

  it('serves uploaded .html files with sandbox CSP and attachment disposition to prevent stored XSS', async () => {
    const htmlBuf = Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>', 'utf-8');
    chatMediaService.getUploadedFile = jest.fn().mockResolvedValue({
      buffer: htmlBuf,
      mimeType: 'text/html',
      fileName: 'deck.html',
      size: htmlBuf.length,
    });
    const res: any = {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      end: jest.fn(),
    };

    await controller.serveUploadedFile(
      'file-html-1',
      { headers: { authorization: 'Bearer test-token' }, query: {} } as any,
      res
    );

    expect(res.setHeader).toHaveBeenCalledWith('Content-Security-Policy', "default-src 'none'; sandbox");
    expect(res.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
    expect(res.setHeader).toHaveBeenCalledWith(
      'Content-Disposition',
      expect.stringContaining('attachment; filename="deck.html"')
    );
    expect(res.end).toHaveBeenCalledWith(htmlBuf);
  });
});
