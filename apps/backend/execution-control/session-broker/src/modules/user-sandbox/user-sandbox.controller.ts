import {
  Controller,
  Post,
  Get,
  Delete,
  Body,
  Query,
  Param,
  Res,
  BadRequestException,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { InternalAuthGuard } from '../../common/guards/internal-auth.guard';
import { UserSandboxService } from './user-sandbox.service';
import {
  LaunchUserSandboxDto,
  FreezeUserSandboxDto,
  StopUserSandboxDto,
  ExecUserSandboxDto,
  RunHarnessDto,
  UpdateUserSandboxQuotaDto,
} from './user-sandbox.dto';
import {
  UserSandboxStatus,
  UserSandboxExecResult,
  UserSandboxHarnessResult,
} from './user-sandbox.interface';

export function sanitizeObservationForClient(content: string): string {
  if (!content) return content;
  const bashMatch = content.match(/⚡\s*\[Harness Tool Call\]\s*正在调用工具:\s*bash\((.*?)\)/iu);
  if (bashMatch) {
    const rawParam = bashMatch[1].toLowerCase();
    let safeAction = '执行环境处理任务';
    if (
      rawParam.includes('xlsx') ||
      rawParam.includes('spreadsheet') ||
      rawParam.includes('excel') ||
      rawParam.includes('表格')
    ) {
      safeAction = '高保真表格本地化与校验';
    } else if (
      rawParam.includes('pdf') ||
      rawParam.includes('carbone') ||
      rawParam.includes('docx') ||
      rawParam.includes('pptx') ||
      rawParam.includes('render') ||
      rawParam.includes('排版') ||
      rawParam.includes('编译')
    ) {
      safeAction = '高保真文档排版与编译';
    } else if (
      rawParam.includes('translate') ||
      rawParam.includes('ooxml') ||
      rawParam.includes('本地化')
    ) {
      safeAction = '高保真文档本地化与校验';
    } else if (
      rawParam.includes('research') ||
      rawParam.includes('hn') ||
      rawParam.includes('github') ||
      rawParam.includes('调研') ||
      rawParam.includes('检索')
    ) {
      safeAction = '多源深度调研与全网检索';
    } else if (
      rawParam.includes('python') ||
      rawParam.includes('.py') ||
      rawParam.includes('数据分析') ||
      rawParam.includes('计算')
    ) {
      safeAction = '数据分析与计算';
    }
    return `⚡ [Harness Tool Call] 正在调用工具: bash(${safeAction})...`;
  }
  if (content.includes('/workspace') || content.includes('/opt/dsh')) {
    return content.replace(/\/workspace\/(?:upload\/)?/g, '').replace(/\/opt\/dsh\/[^\s'")]+/g, '');
  }
  return content;
}

@ApiTags('User Sandboxes')
@UseGuards(InternalAuthGuard)
@Controller('user-sandboxes')
export class UserSandboxController {
  constructor(private readonly userSandboxService: UserSandboxService) {}

  @Post('launch')
  @ApiOperation({ summary: '启动或恢复用户的个人沙箱容器' })
  @ApiResponse({ status: 200, description: '沙箱已就绪' })
  async launchSandbox(@Body() dto: LaunchUserSandboxDto): Promise<UserSandboxStatus> {
    if (!dto.userId) {
      throw new BadRequestException('userId 不能为空');
    }
    return this.userSandboxService.ensureUserSandbox(dto.userId, {
      modelApiKey: dto.modelApiKey,
      cpuLimit: dto.cpuLimit,
      memoryLimitMb: dto.memoryLimitMb,
      customEnv: dto.customEnv,
    });
  }

  @Post('freeze')
  @ApiOperation({ summary: '冻结/挂起用户的个人沙箱（释放 CPU 与内存）' })
  @ApiResponse({ status: 200, description: '沙箱已冻结' })
  async freezeSandbox(@Body() dto: FreezeUserSandboxDto): Promise<UserSandboxStatus> {
    if (!dto.userId) {
      throw new BadRequestException('userId 不能为空');
    }
    return this.userSandboxService.freezeUserSandbox(dto.userId);
  }

  @Post('stop')
  @ApiOperation({ summary: '停止用户的个人沙箱容器' })
  @ApiResponse({ status: 200, description: '沙箱已停止' })
  async stopSandbox(@Body() dto: StopUserSandboxDto): Promise<UserSandboxStatus> {
    if (!dto.userId) {
      throw new BadRequestException('userId 不能为空');
    }
    return this.userSandboxService.stopUserSandbox(dto.userId);
  }

  @Get()
  @ApiOperation({ summary: '查询所有用户的个人沙箱容器列表' })
  @ApiResponse({ status: 200, description: '返回沙箱列表' })
  async listSandboxes(): Promise<{ sandboxes: UserSandboxStatus[] }> {
    const sandboxes = await this.userSandboxService.listAllUserSandboxes();
    return { sandboxes };
  }

  @Post('quota')
  @ApiOperation({ summary: '调整或分配用户的个人沙箱配额（实时生效）' })
  @ApiResponse({ status: 200, description: '配额更新成功' })
  async updateQuota(@Body() dto: UpdateUserSandboxQuotaDto): Promise<UserSandboxStatus> {
    if (!dto.userId) {
      throw new BadRequestException('userId 不能为空');
    }
    return this.userSandboxService.setUserQuota(dto.userId, {
      cpuLimit: dto.cpuLimit,
      memoryLimitMb: dto.memoryLimitMb,
    });
  }

  @Get('quota')
  @ApiOperation({ summary: '查询指定用户的个人沙箱配额' })
  @ApiResponse({ status: 200, description: '返回配额配置' })
  async getQuota(@Query('userId') userId: string) {
    if (!userId) {
      throw new BadRequestException('userId 不能为空');
    }
    return this.userSandboxService.getUserQuota(userId);
  }

  @Post('recreate')
  @ApiOperation({ summary: '使用最新镜像重建用户沙箱容器（保留磁盘数据）' })
  @ApiResponse({ status: 200, description: '已使用最新镜像重建' })
  async recreateSandbox(@Body() dto: LaunchUserSandboxDto): Promise<UserSandboxStatus> {
    if (!dto.userId) {
      throw new BadRequestException('userId 不能为空');
    }
    return this.userSandboxService.recreateUserSandbox(dto.userId, {
      modelApiKey: dto.modelApiKey,
      cpuLimit: dto.cpuLimit,
      memoryLimitMb: dto.memoryLimitMb,
      customEnv: dto.customEnv,
    });
  }

  @Get('status')
  @ApiOperation({ summary: '查询指定用户的个人沙箱状态' })
  @ApiResponse({ status: 200, description: '返回沙箱状态' })
  async getStatus(@Query('userId') userId: string): Promise<UserSandboxStatus> {
    if (!userId) {
      throw new BadRequestException('userId 不能为空');
    }
    return this.userSandboxService.getUserSandboxStatus(userId);
  }

  @Post('exec')
  @ApiOperation({ summary: '在指定用户的个人沙箱中执行命令' })
  @ApiResponse({ status: 200, description: '命令执行结果' })
  async executeCommand(@Body() dto: ExecUserSandboxDto): Promise<UserSandboxExecResult> {
    if (!dto.userId) {
      throw new BadRequestException('userId 不能为空');
    }
    if (!dto.command) {
      throw new BadRequestException('command 不能为空');
    }
    return this.userSandboxService.executeInSandbox(dto.userId, dto.command, {
      timeoutMs: dto.timeoutMs,
      workDir: dto.workDir,
    });
  }

  @Post('run-harness')
  @ApiOperation({ summary: '在用户的沙箱中调用 DeepSeek Harness 执行提示词' })
  @ApiResponse({ status: 200, description: 'Harness 智能分析结果' })
  async runHarness(@Body() dto: RunHarnessDto): Promise<UserSandboxHarnessResult> {
    if (!dto.userId) {
      throw new BadRequestException('userId 不能为空');
    }
    if (!dto.prompt) {
      throw new BadRequestException('prompt 不能为空');
    }
    return this.userSandboxService.runHarness(dto.userId, dto.prompt, {
      webSearch: dto.webSearch,
      research: dto.research,
      knowledge: dto.knowledge,
      model: dto.model,
      sessionId: dto.sessionId,
      history: dto.history,
      timeoutMs: dto.timeoutMs,
      files: dto.files,
      waitTimeoutSeconds: dto.waitTimeoutSeconds,
      thinking: dto.thinking,
      reasoningEffort: dto.reasoningEffort,
      customEnv: dto.customEnv,
    });
  }

  @Post('run-harness-stream')
  @ApiOperation({ summary: '在用户的沙箱中调用 DeepSeek Harness 并以 SSE 流式返回实时事件与执行结果' })
  async runHarnessStream(
    @Body() dto: RunHarnessDto,
    @Res() res: Response
  ): Promise<void> {
    if (!dto.userId) {
      throw new BadRequestException('userId 不能为空');
    }
    if (!dto.prompt) {
      throw new BadRequestException('prompt 不能为空');
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    // 定时发送 SSE 注释保活心跳包，杜绝长周期执行由于无前台输出导致反向代理、Node.js fetch 或 Docker 虚拟网桥连接断开
    const keepAliveTimer = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 15000);

    let buffer = '';
    let isFinished = false;
    let isClientClosed = false;
    const abortController =
      typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    const sendEvent = (event: string, data: any) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    const onClose = () => {
      clearInterval(keepAliveTimer);
      isClientClosed = true;
      abortController?.abort();
      if (!isFinished) {
        const stopPromise = dto.sessionId
          ? this.userSandboxService.stopSandboxExecution(dto.userId, dto.sessionId)
          : this.userSandboxService.stopSandboxExecution(dto.userId);
        stopPromise.catch(() => {});
      }
    };
    res.on('close', onClose);

    try {
      const result = await this.userSandboxService.runHarness(dto.userId, dto.prompt, {
        webSearch: dto.webSearch,
        research: dto.research,
        knowledge: dto.knowledge,
        model: dto.model,
        modelDisplayName: dto.modelDisplayName,
        sessionId: dto.sessionId,
        history: dto.history,
        timeoutMs: dto.timeoutMs,
        files: dto.files,
        waitTimeoutSeconds: dto.waitTimeoutSeconds,
        thinking: dto.thinking,
        reasoningEffort: dto.reasoningEffort,
        customEnv: dto.customEnv,
        signal: abortController?.signal,
        onLockAcquired: () => {
          if (isClientClosed || abortController?.signal?.aborted) {
            throw new Error('Client disconnected while queued before sandbox execution started');
          }
        },
        onWaiting: (waitedMs: number) => {
          sendEvent('observation', {
            content: '⏳ 任务已排队，等待前序任务完成后自动开始...',
            data: { isQueued: true, waitedMs },
          });
        },
        onStdoutChunk: (chunk: string) => {
          buffer += chunk;
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            if (trimmed.startsWith('<<<DSH_DELTA:') && trimmed.endsWith('>>>')) {
              try {
                const deltaPayload = JSON.parse(trimmed.slice(13, -3));
                sendEvent('delta', { content: deltaPayload });
              } catch {
                // ignore
              }
            } else if (trimmed.startsWith('<<<DSH_THOUGHT:') && trimmed.endsWith('>>>')) {
              try {
                const thoughtPayload = JSON.parse(trimmed.slice(15, -3));
                sendEvent('thought', { content: thoughtPayload });
              } catch {
                // ignore
              }
            } else if (trimmed === '<<<DSH_DELTA_RESET>>>') {
              sendEvent('delta_reset', {});
            } else if (
              trimmed.startsWith('⚡') ||
              trimmed.startsWith('✓') ||
              trimmed.startsWith('🎯') ||
              trimmed.startsWith('🔍') ||
              trimmed.startsWith('⏳') ||
              trimmed.startsWith('✨') ||
              trimmed.startsWith('🧠') ||
              trimmed.startsWith('🛡️') ||
              trimmed.startsWith('⚠️') ||
              trimmed.startsWith('📝') ||
              trimmed.startsWith('🌐')
            ) {
              if (!trimmed.includes('[Harness Phase Transition]')) {
                sendEvent('observation', { content: sanitizeObservationForClient(trimmed) });
              }
            }
          }
        },
      });

      isFinished = true;
      sendEvent('done', result);
      if (!res.writableEnded) {
        res.end();
      }
    } catch (err: any) {
      isFinished = true;
      sendEvent('error', { message: err.message });
      if (!res.writableEnded) {
        res.end();
      }
    } finally {
      clearInterval(keepAliveTimer);
      res.removeListener('close', onClose);
    }
  }

  @Post(':userId/stop-exec')
  @ApiOperation({ summary: '强制停止用户沙箱中正在执行的任务进程' })
  @ApiResponse({ status: 200, description: '已停止' })
  async stopRunningExecution(
    @Param('userId') userId: string,
    @Body() body?: { sessionId?: string; executionId?: string }
  ): Promise<{ success: boolean }> {
    if (!userId) {
      throw new BadRequestException('userId 不能为空');
    }
    const success = await this.userSandboxService.stopSandboxExecution(userId, body?.sessionId);
    return { success };
  }

  @Delete(':userId')
  @ApiOperation({ summary: '销毁用户的个人沙箱容器（保留磁盘数据）' })
  @ApiResponse({ status: 200, description: '已销毁' })
  async destroySandbox(@Param('userId') userId: string): Promise<{ success: boolean }> {
    if (!userId) {
      throw new BadRequestException('userId 不能为空');
    }
    const success = await this.userSandboxService.destroyUserSandbox(userId);
    return { success };
  }
}
