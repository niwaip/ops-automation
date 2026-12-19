import {
  Controller,
  Post,
  Get,
  Req,
  Res,
  Headers,
  Body,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import axios from 'axios';
import { ModelService } from './model.service';
import { SandboxFallbackPolicy, isPermanentFallbackError } from './sandbox-fallback.policy';
import { guardedSandboxStream, SandboxStreamGuardError } from './sandbox-stream-guard';
import { bindProxyCancellation } from './model-proxy-cancellation';
import { sandboxCompletion } from './sandbox-completion-response';
import { parseAndVerifySandboxToken } from '../../common/guards/ai-auth.guard';

const DEFAULT_DEEPSEEK_ENDPOINT = 'https://api.deepseek.com';

/** 默认仅重试 1 次，避免慢模型超时形成长尾等待 */
const DEFAULT_MAX_RETRIES = 1;
/** 硬上限（绝不允许无限重试） */
const ABSOLUTE_MAX_RETRIES = 3;
const FAST_INTERNAL_SYNTHESIS_TIMEOUT_MS = 15_000;
const DEFAULT_SANDBOX_ATTEMPT_TIMEOUT_MS = 20_000;
const GENERATION_SANDBOX_ATTEMPT_TIMEOUT_MS = 90_000;
const DOCUMENT_GENERATION_ATTEMPT_TIMEOUT_MS = 120_000;
const LARGE_TOOL_SURFACE_THRESHOLD = 8;
const MAX_FALLBACK_CANDIDATES = 10;
const MAX_TRANSIENT_FALLBACK_ATTEMPTS = 2;

@ApiTags('AI-Proxy')
@Controller('ai/proxy/v1')
export class ModelProxyController {
  private readonly logger = new Logger(ModelProxyController.name);
  private readonly fallbackPolicy = new SandboxFallbackPolicy();

  constructor(private readonly modelService: ModelService) {}

  /**
   * 代理 OpenAI/DeepSeek 兼容的 Chat Completions 请求
   * 拦截来自沙箱的虚拟 Token，替换为管理员集中配置的真实 API 密钥，并将请求透明转发到官方端点
   */
  @Post('chat/completions')
  @ApiOperation({ summary: 'OpenAI/DeepSeek Compatible Chat Completions Proxy for Sandboxes' })
  async chatCompletions(
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: Record<string, any>,
    @Req() req: Request,
    @Res() res: Response
  ): Promise<void> {
    // 1. 鉴权：校验虚拟 Token
    const userToken = this.extractBearerToken(authHeader);
    const userId = userToken ? parseAndVerifySandboxToken(userToken) : null;
    if (!userId) {
      this.logger.warn('Unauthorized sandbox model call attempt');
      throw new HttpException('Invalid or missing sandbox user token', HttpStatus.UNAUTHORIZED);
    }

    this.logger.log(`Proxying model completion for user [${userId}], model: ${body.model || 'default'}`);

    // 2. 解析管理员配置的真实 API 密钥与端点，优先支持内部 ModelService 统一模型底座
    const { apiKey, baseUrl } = await this.resolveUpstreamCredentials();
    const isStream = Boolean(body.stream);

    // 检查是否包含多模态图片或显式请求视觉能力
    const hasImageContent =
      Array.isArray(body.messages) &&
      body.messages.some((msg: any) =>
        Array.isArray(msg?.content) &&
        msg.content.some(
          (b: any) =>
            b?.type === 'image_url' ||
            (typeof b?.image_url === 'object' && Boolean(b.image_url?.url))
        )
      );
    const isVisionRequested =
      body.model === 'vision' ||
      body.model === 'ocr' ||
      hasImageContent;

    const defaultChat =
      this.modelService.getPreferredDefaultModel({ mode: 'chat' }) ||
      this.modelService.getDefaultModel();
    const defaultModel = this.modelService.getDefaultModel();

    const isGenericOrPlaceholder =
      !body.model ||
      body.model === 'default' ||
      (body.model === 'deepseek-chat' && !this.modelService.getClient('deepseek-chat')) ||
      (defaultChat && body.model === defaultChat.id) ||
      (defaultModel && body.model === defaultModel.id);

    let client = null;
    // 1. 若用户显式选定了具体模型（非 'vision'/'ocr' 虚拟标识，非 generic），优先使用用户选定模型的客户端
    // 若请求携带多模态图片但用户显式选定的模型不支持视觉，则自动交由平台首选视觉模型处理
    if (body.model && body.model !== 'vision' && body.model !== 'ocr' && !isGenericOrPlaceholder) {
      const selectedEntity = (this.modelService as any).resolveModelEntity?.(body.model);
      const selectedSupportsVision =
        !hasImageContent ||
        !selectedEntity ||
        (typeof (this.modelService as any).isVisionCapableModel === 'function'
          ? this.modelService.isVisionCapableModel(selectedEntity)
          : true);
      if (selectedSupportsVision) {
        client = this.modelService.getClient(body.model);
        if (!client && !apiKey) {
          this.logger.error(`Explicitly requested model [${body.model}] not found and no upstream API key configured`);
          throw new HttpException(
            `Requested model [${body.model}] is not configured or unavailable on the platform`,
            HttpStatus.BAD_REQUEST
          );
        }
      } else {
        this.logger.warn(
          `Explicitly requested model [${body.model}] does not support vision; routing image request to preferred vision model.`
        );
      }
    }

    // 2. 若未绑定用户模型或显式请求了平台视觉模型（model: 'vision'/'ocr' 或缺省多模态），解析首选视觉模型
    if (!client && isVisionRequested) {
      const visionModel = this.modelService.getPreferredVisionModel();
      if (visionModel) {
        client = this.modelService.getClient(visionModel.id);
      }
    }
    if (!client && isVisionRequested) {
      throw new HttpException('No configured vision-capable model is available', HttpStatus.SERVICE_UNAVAILABLE);
    }
    if (!client && isGenericOrPlaceholder) {
      if (defaultChat) {
        client = this.modelService.getClient(defaultChat.id);
      }
      if (!client) {
        const activeCandidates = this.modelService.listActiveModelsForRouting();
        for (const candidate of activeCandidates) {
          const candidateClient = this.modelService.getClient(candidate.id);
          if (candidateClient) {
            client = candidateClient;
            break;
          }
        }
      }
      if (!client) {
        client = this.modelService.getClient('default');
      }
    }

    if (client) {
      const cancellation = bindProxyCancellation(req, res);
      const resolvedModelName =
        (client as any)?.model ||
        (client as any)?.modelConfig?.name ||
        (client as any)?.modelConfig?.id ||
        body.model ||
        'default';
      this.logger.log(`Using platform-managed model client for sandbox proxy (${resolvedModelName})`);
      // An explicit off switch is authoritative. In particular, artifact execution
      // may inherit a model-level reasoning effort while deliberately disabling
      // thinking; the effort must never turn reasoning back on.
      const resolvedReasoning =
        body.thinking === false
          ? { enabled: false }
          : body.reasoning ||
            (body.reasoning_effort
              ? { enabled: true, effort: body.reasoning_effort }
              : body.thinking !== undefined
                ? { enabled: Boolean(body.thinking), effort: body.reasoning_effort }
                : undefined);
      let chunksSent = 0;
      let visibleOutputChunksSent = 0;
      let heartbeatTimer: NodeJS.Timeout | undefined;
      try {
        if (isStream) {
          res.setHeader('Content-Type', 'text/event-stream');
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Connection', 'keep-alive');

          let streamSuccess = false;
          const bufferInternalStream = body.stream_visibility === 'internal';
          let bufferedSseFrames: string[] = [];

          if (bufferInternalStream) {
            // 在内部全量缓冲期间，每 10 秒向客户端 Socket 发送一次 SSE 注释心跳，
            // 确保下游沙箱的 Socket 读超时得到持续续约，避免长时间生成或重试时发生假死超时
            heartbeatTimer = setInterval(() => {
              if (!this.isClientDisconnected(res)) {
                try {
                  res.write(': heartbeat\n\n');
                } catch {
                  /* ignore */
                }
              }
            }, 10_000);
          }
          const writeChunk = (chunk: string, modelName: string, meta?: any) => {
            chunksSent++;
            const deltaPayload: any = {};
            if (chunk) {
              deltaPayload.content = chunk;
            }
            const reasoningChunk =
              meta?.reasoning_content ||
              meta?.delta?.reasoning_content ||
              meta?.delta?.reasoning ||
              meta?.delta?.thought;
            if (reasoningChunk) {
              deltaPayload.reasoning_content = reasoningChunk;
            }
            if (meta?.delta?.tool_calls) {
              deltaPayload.tool_calls = meta.delta.tool_calls;
            }
            // Some OpenAI-compatible servers emit leading whitespace/empty
            // template tokens before inference starts. Those are not committed
            // user-visible output and must not suppress a safe transient retry.
            if ((typeof chunk === 'string' && chunk.trim().length > 0) || meta?.delta?.tool_calls) {
              visibleOutputChunksSent++;
            }
            const ssePayload: any = {
              id: `chatcmpl-${Date.now()}`,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: modelName,
              choices: [
                {
                  index: 0,
                  delta: deltaPayload,
                  finish_reason: meta?.finish_reason || null,
                },
              ],
            };
            if (meta?.usage) {
              ssePayload.usage = meta.usage;
            }
            const frame = `data: ${JSON.stringify(ssePayload)}\n\n`;
            if (bufferInternalStream) {
              bufferedSseFrames.push(frame);
            } else {
              res.write(frame);
            }
          };

          // Internal tool-selection output is buffered and therefore safe to replay.
          // Respect the configured retry bound for both visible and buffered streams.
          const maxStreamRetries = this.resolveMaxRetries();
          let primaryStreamErr: any;
          for (let attempt = 0; attempt <= maxStreamRetries; attempt++) {
            cancellation.signal.throwIfAborted();
            if (attempt > 0 && this.isClientDisconnected(res)) {
              this.logger.warn(`Client connection closed before stream retry ${attempt}, aborting retries.`);
              break;
            }
            try {
              await guardedSandboxStream(client,
                {
                  messages: body.messages || [{ role: 'user', content: body.prompt || '' }],
                  temperature: body.temperature,
                  max_tokens: body.max_tokens,
                  tools: body.tools,
                  tool_choice: body.tool_choice,
                  reasoning: resolvedReasoning,
                  timeoutMs: this.resolveAttemptTimeoutMs(body),
                  streamIdleTimeoutMs: this.resolveStreamIdleTimeoutMs(body),
                  signal: cancellation.signal,
                },
                (chunk: string, meta?: any) => writeChunk(chunk, resolvedModelName, meta),
                resolvedReasoning,
                { buffered: bufferInternalStream, mcpSelection: body.request_context === 'mcp_tool_selection' }
              );
              streamSuccess = true;
              break;
            } catch (err: any) {
              if (err instanceof SandboxStreamGuardError) throw err;
              if (cancellation.signal.aborted) throw err;
              primaryStreamErr = err;
              const errMsg = String(err?.message || err);
              const isTransient = this.isTransientError(err);

              // Once visible answer text or a tool call was sent, replaying would
              // duplicate user-visible output. Reasoning-only chunks are safe to
              // retry: they are progress telemetry, not an executed action or final
              // answer, and treating them as committed output caused short upstream
              // disconnects to fail otherwise recoverable generation tasks.
              if (visibleOutputChunksSent > 0 && !bufferInternalStream) {
                this.logger.warn(
                  `Primary model [${resolvedModelName}] stream failed after sending ${chunksSent} chunks (${visibleOutputChunksSent} visible): ${errMsg}. Not retrying in-stream to prevent duplication.`
                );
                break;
              }

              if (isTransient && attempt < maxStreamRetries && !this.isClientDisconnected(res)) {
                const backoffMs = 1000 * (attempt + 1);
                this.logger.warn(
                  `Primary model [${resolvedModelName}] stream hit transient error (attempt ${attempt + 1}/${maxStreamRetries + 1}): ${errMsg}. Retrying in ${backoffMs}ms...`
                );
                if (bufferInternalStream) {
                  bufferedSseFrames = [];
                  chunksSent = 0;
                  visibleOutputChunksSent = 0;
                }
                await this.delay(backoffMs);
                continue;
              }
              break;
            }
          }

          if (!streamSuccess) {
            const finalStreamErr =
              primaryStreamErr ||
              new Error(`Primary model [${resolvedModelName}] stream failed to return a response`);
            // 当显式指定了具体模型时，严禁静默 fallback 到其他模型，避免模型欺骗
            if (body.model && !isGenericOrPlaceholder && !['vision', 'ocr'].includes(body.model)) {
              this.logger.error(
                `Primary model [${body.model}] stream failed (${finalStreamErr.message}). Explicit model requested; fallback is strictly disabled.`
              );
              throw finalStreamErr;
            }

            // 鉴权失败/密钥错误绝不静默 fallback，直接抛出真实鉴权错误
            if (this.isAuthError(finalStreamErr)) {
              this.logger.error(
                `Primary model [${resolvedModelName}] authentication failed (${finalStreamErr.message}). Fallback is strictly disabled for auth errors.`
              );
              throw finalStreamErr;
            }

            this.logger.warn(
              `Default model stream failed (${finalStreamErr.message}). Attempting fallback to platform resilient model...`
            );
            streamSuccess = await this.tryFallbackCandidates(
              isVisionRequested,
              client,
              cancellation.signal,
              'Fallback client stream',
              async (fbKey, fbClient) => {
                if (bufferInternalStream) {
                  bufferedSseFrames = [];
                  chunksSent = 0;
                  visibleOutputChunksSent = 0;
                }
                this.logger.log(`Trying fallback model client stream [${fbKey}]...`);
                await guardedSandboxStream(
                  fbClient,
                  {
                    messages: body.messages || [{ role: 'user', content: body.prompt || '' }],
                    temperature: body.temperature,
                    max_tokens: body.max_tokens,
                    reasoning: resolvedReasoning,
                    tools: body.tools,
                    tool_choice: body.tool_choice,
                    signal: cancellation.signal,
                    timeoutMs: this.resolveAttemptTimeoutMs(body),
                    streamIdleTimeoutMs: this.resolveStreamIdleTimeoutMs(body),
                  },
                  (chunk: string, meta?: any) => writeChunk(chunk, fbKey, meta),
                  resolvedReasoning,
                  { buffered: bufferInternalStream, mcpSelection: body.request_context === 'mcp_tool_selection' }
                );
              },
              {
                // 已有数据写入客户端时，不能中途切换模型拼接输出
                shouldStop: () => chunksSent > 0 && !bufferInternalStream,
                shouldRethrow: (fbErr) => fbErr instanceof SandboxStreamGuardError,
              }
            );
            if (!streamSuccess) {
              throw finalStreamErr;
            }
          }

          if (bufferInternalStream) {
            for (const frame of bufferedSseFrames) {
              res.write(frame);
            }
          }
          res.write(`data: [DONE]\n\n`);
          res.end();
          return;
        } else {
          let responseContent = '';
          let responseReasoningContent: string | undefined;
          let responseFinishReason = 'stop';
          let responseToolCalls: any;
          let responseModel = resolvedModelName;
          let responseUsage: any = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
          let nonStreamSuccess = false;
          let primaryNonStreamErr: any;

          const maxNonStreamRetries = this.resolveMaxRetries();
          for (let attempt = 0; attempt <= maxNonStreamRetries; attempt++) {
            cancellation.signal.throwIfAborted();
            if (attempt > 0 && this.isClientDisconnected(res)) {
              this.logger.warn(`Client connection closed before retry ${attempt}, aborting retries.`);
              break;
            }
            try {
              const response = await client.chatCompletion({
                messages: body.messages || [{ role: 'user', content: body.prompt || '' }],
                temperature: body.temperature,
                max_tokens: body.max_tokens,
                tools: body.tools,
                tool_choice: body.tool_choice,
                reasoning: resolvedReasoning,
                timeoutMs: this.resolveAttemptTimeoutMs(body),
                signal: cancellation.signal,
              });
              const completion = sandboxCompletion(response, resolvedModelName, isVisionRequested);
              responseContent = completion.content;
              responseReasoningContent = completion.reasoning;
              responseFinishReason = completion.finishReason;
              responseToolCalls = completion.tools;
              responseUsage = completion.usage || responseUsage;
              nonStreamSuccess = true;
              break;
            } catch (err: any) {
              if (cancellation.signal.aborted) throw err;
              primaryNonStreamErr = err;
              const errMsg = String(err?.message || err);
              const isTransient = this.isTransientError(err);
              if (isTransient && attempt < maxNonStreamRetries && !this.isClientDisconnected(res)) {
                const backoffMs = 1000 * (attempt + 1);
                this.logger.warn(
                  `Primary model [${resolvedModelName}] hit transient error (attempt ${attempt + 1}/${maxNonStreamRetries + 1}): ${errMsg}. Retrying in ${backoffMs}ms...`
                );
                await this.delay(backoffMs);
                continue;
              }
              break;
            }
          }

          if (!nonStreamSuccess) {
            const finalNonStreamErr =
              primaryNonStreamErr ||
              new Error(`Primary model [${resolvedModelName}] failed to return a response`);
            // 当显式指定了具体模型时，严禁静默 fallback 到其他模型，避免模型欺骗
            if (body.model && !isGenericOrPlaceholder && !['vision', 'ocr'].includes(body.model)) {
              this.logger.error(
                `Primary model [${body.model}] failed (${finalNonStreamErr.message}). Explicit model requested; fallback is strictly disabled.`
              );
              throw finalNonStreamErr;
            }

            // 鉴权失败/密钥错误绝不静默 fallback，直接抛出真实鉴权错误
            if (this.isAuthError(finalNonStreamErr)) {
              this.logger.error(
                `Primary model [${resolvedModelName}] authentication failed (${finalNonStreamErr.message}). Fallback is strictly disabled for auth errors.`
              );
              throw finalNonStreamErr;
            }

            this.logger.warn(
              `Default model failed (${finalNonStreamErr.message}). Attempting fallback to platform resilient model...`
            );
            const fallbackSucceeded = await this.tryFallbackCandidates(
              isVisionRequested,
              client,
              cancellation.signal,
              'Fallback client',
              async (fbKey, fbClient) => {
                this.logger.log(`Trying fallback model client [${fbKey}]...`);
                const fbRes = await fbClient.chatCompletion({
                  messages: body.messages || [{ role: 'user', content: body.prompt || '' }],
                  temperature: body.temperature,
                  max_tokens: body.max_tokens,
                  reasoning: resolvedReasoning,
                  tools: body.tools,
                  tool_choice: body.tool_choice,
                  signal: cancellation.signal,
                  timeoutMs: this.resolveAttemptTimeoutMs(body),
                });
                const completion = sandboxCompletion(fbRes, fbKey, isVisionRequested);
                responseContent = completion.content;
                responseReasoningContent = completion.reasoning;
                responseFinishReason = completion.finishReason;
                responseToolCalls = completion.tools;
                responseUsage = completion.usage || responseUsage;
                responseModel = fbKey;
              }
            );
            if (!fallbackSucceeded) {
              throw finalNonStreamErr;
            }
          }

          const respMessage: any = {
            role: 'assistant',
            content: responseContent,
          };
          if (responseReasoningContent) {
            respMessage.reasoning_content = responseReasoningContent;
          }
          if (responseToolCalls) respMessage.tool_calls = responseToolCalls;

          res.status(HttpStatus.OK).json({
            id: `chatcmpl-${Date.now()}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: responseModel,
            choices: [
              {
                index: 0,
                message: respMessage,
                finish_reason: responseFinishReason,
              },
            ],
            usage: responseUsage,
          });
          return;
        }
      } catch (err: any) {
        if (err instanceof SandboxStreamGuardError) {
          this.logger.warn(`Sandbox stream stopped: ${err.code} ${JSON.stringify(err.details)}`);
          if (!res.writableEnded && !res.destroyed) {
            res.write(`data: ${JSON.stringify({ error: { code: err.code, message: err.code, details: err.details } })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          }
          return;
        }
        if (cancellation.signal.aborted) {
          this.logger.log('Sandbox client disconnected; cancelled upstream model request.');
          return;
        }
        const errMsg = err?.message || String(err || 'Unknown model execution error');
        this.logger.error(`ModelService execution failed: ${errMsg}`, err?.stack);
        if (res.headersSent || chunksSent > 0) {
          const errPayload = {
            error: {
              message: `Sandbox model execution error: ${errMsg}`,
              type: 'server_error',
              code: 500,
            },
          };
          if (!res.writableEnded) {
            try {
              res.write(`data: ${JSON.stringify(errPayload)}\n\n`);
              res.write(`data: [DONE]\n\n`);
              res.end();
            } catch {
              // ignore socket errors on already closed connection
            }
          }
          return;
        }
        throw new HttpException(`Sandbox model execution error: ${errMsg}`, HttpStatus.INTERNAL_SERVER_ERROR);
      } finally {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        cancellation.dispose();
      }
    }

    if (!apiKey) {
      this.logger.error('No upstream DeepSeek API key or active model client configured by administrator');
      throw new HttpException(
        'Platform administrator has not configured a valid DeepSeek API key or model',
        HttpStatus.SERVICE_UNAVAILABLE
      );
    }

    const targetUrl = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const maxAxiosRetries = this.resolveMaxRetries();

    try {
      if (isStream) {
        // 流式传输响应
        let upstreamResponse: any;
        for (let attempt = 0; attempt <= maxAxiosRetries; attempt++) {
          if (attempt > 0 && this.isClientDisconnected(res)) return;
          try {
            upstreamResponse = await axios.post(targetUrl, body, {
              headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
              },
              responseType: 'stream',
              timeout: 120000,
            });
            break;
          } catch (err: any) {
            const isTransient = this.isTransientError(err);
            if (isTransient && attempt < maxAxiosRetries && !this.isClientDisconnected(res)) {
              const backoffMs = 1000 * (attempt + 1);
              this.logger.warn(
                `Direct upstream stream hit transient error (attempt ${attempt + 1}/${maxAxiosRetries + 1}): ${err.message}. Retrying in ${backoffMs}ms...`
              );
              await this.delay(backoffMs);
              continue;
            }
            throw err;
          }
        }

        res.status(upstreamResponse.status);
        try {
          const req = upstreamResponse.request as any;
          if (req?.setTimeout) req.setTimeout(0);
          if (req?.removeAllListeners) req.removeAllListeners('timeout');
          if (req?.socket?.setTimeout) req.socket.setTimeout(0);
          if (req?.socket?.removeAllListeners) req.socket.removeAllListeners('timeout');
        } catch { /* ignore */ }
        for (const [key, value] of Object.entries(upstreamResponse.headers)) {
          if (value !== undefined) {
            res.setHeader(key, value as string);
          }
        }

        const dataStream = upstreamResponse.data as any;
        if (dataStream && typeof dataStream.pipe === 'function') {
          const cleanupStream = () => {
            if (!dataStream.destroyed && typeof dataStream.destroy === 'function') {
              dataStream.destroy();
            }
          };
          res.once('close', cleanupStream);
          dataStream.once('error', (streamErr: any) => {
            this.logger.warn(`Upstream model stream error: ${streamErr?.message || streamErr}`);
            cleanupStream();
            if (!res.writableEnded) {
              res.end();
            }
          });
          dataStream.pipe(res);
        } else {
          res.send(upstreamResponse.data);
        }
      } else {
        // 普通 JSON 响应
        let upstreamResponse: any;
        for (let attempt = 0; attempt <= maxAxiosRetries; attempt++) {
          if (attempt > 0 && this.isClientDisconnected(res)) return;
          try {
            upstreamResponse = await axios.post(targetUrl, body, {
              headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
              },
              timeout: 30000,
            });
            break;
          } catch (err: any) {
            const isTransient = this.isTransientError(err);
            if (isTransient && attempt < maxAxiosRetries && !this.isClientDisconnected(res)) {
              const backoffMs = 1000 * (attempt + 1);
              this.logger.warn(
                `Direct upstream hit transient error (attempt ${attempt + 1}/${maxAxiosRetries + 1}): ${err.message}. Retrying in ${backoffMs}ms...`
              );
              await this.delay(backoffMs);
              continue;
            }
            throw err;
          }
        }

        res.status(upstreamResponse.status).json(upstreamResponse.data);
      }
    } catch (err: any) {
      this.logger.error(`Upstream model proxy call failed: ${err.message}`);
      if (res.headersSent) {
        if (!res.writableEnded) {
          try {
            res.write(`data: ${JSON.stringify({ error: { message: err.message || 'Model execution error' } })}\n\n`);
            res.end();
          } catch {
            // ignore socket errors on already closed connection
          }
        }
        return;
      }
      const status = err.response?.status || HttpStatus.INTERNAL_SERVER_ERROR;
      const errorData = err.response?.data || { message: err.message };
      res.status(status).json(errorData);
    }
  }

  /**
   * 代理可用的模型列表
   */
  @Get('models')
  @ApiOperation({ summary: 'List models via Proxy' })
  async listModels(@Headers('authorization') authHeader: string | undefined): Promise<Record<string, any>> {
    const userToken = this.extractBearerToken(authHeader);
    if (!userToken || !parseAndVerifySandboxToken(userToken)) {
      throw new HttpException('Invalid or missing sandbox user token', HttpStatus.UNAUTHORIZED);
    }

    const models = await this.modelService.listModels();
    const data: Array<{ id: string; name?: string; object: string; owned_by: string }> = models.map((m) => ({
      id: m.id,
      name: m.name,
      object: 'model',
      owned_by: m.provider || 'custom',
    }));

    const preferredDefault =
      this.modelService.getPreferredDefaultModel({ mode: 'chat' }) ||
      this.modelService.getDefaultModel();
    data.unshift({
      id: 'default',
      name: preferredDefault ? `${preferredDefault.name} (Platform Default)` : 'Platform Default',
      object: 'model',
      owned_by: preferredDefault?.provider || 'platform',
    });

    return {
      object: 'list',
      data,
    };
  }

  /**
   * 代理图像生成 (Images Generations) 请求
   * 默认优先选用系统配置了【文生图】(image_generation) 角色的模型
   */
  @Post('images/generations')
  @ApiOperation({ summary: 'Image Generations Proxy for Sandboxes' })
  async imageGenerations(
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: Record<string, any>,
    @Req() req: Request,
    @Res() res: Response
  ): Promise<void> {
    // 1. 鉴权：校验虚拟 Token
    const userToken = this.extractBearerToken(authHeader);
    const userId = userToken ? parseAndVerifySandboxToken(userToken) : null;
    if (!userId) {
      this.logger.warn('Unauthorized sandbox image-generation call attempt');
      throw new HttpException('Invalid or missing sandbox user token', HttpStatus.UNAUTHORIZED);
    }

    this.logger.log(`Proxying image generation for user [${userId}]`);

    // 2. 解析系统配置的【文生图】角色模型
    const imageModel =
      this.modelService.selectScopedDefaultModel('image_generation') ||
      this.modelService.getPreferredImageGenerationModel();

    if (!imageModel) {
      this.logger.warn('No active image generation model configured with [image_generation] scope');
      res.status(HttpStatus.NOT_FOUND).json({
        error: {
          message: '当前系统尚未配置活跃的【文生图】模型角色。请在平台「模型配置」中添加生图模型，并将其勾选为【文生图】默认角色。',
          type: 'model_not_configured',
          code: 'IMAGE_GENERATION_MODEL_UNCONFIGURED',
        },
      });
      return;
    }

    // 3. 解析该模型的 API Key 与 Endpoint
    const apiKey = this.modelService.getResolvedApiKeyForModel(imageModel.id);
    const baseUrl = imageModel.api_endpoint;

    if (!apiKey) {
      this.logger.error(`No API key found for configured image generation model [${imageModel.name}]`);
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json({
        error: {
          message: `文生图模型 [${imageModel.name}] 未配置有效 API Key。`,
          type: 'authentication_error',
          code: 'IMAGE_GENERATION_KEY_MISSING',
        },
      });
      return;
    }

    const cleanBase = baseUrl.replace(/\/+$/, '');
    const targetUrl = cleanBase.endsWith('/images/generations')
      ? cleanBase
      : `${cleanBase}/images/generations`;

    try {
      this.logger.log(
        `Forwarding image generation request to: ${targetUrl}, upstream model: ${body.model || imageModel.name}`
      );
      const payload = {
        ...body,
        model: body.model || imageModel.name,
      };

      const upstreamResponse = await axios.post(targetUrl, payload, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: 120000,
      });

      res.status(upstreamResponse.status).json(upstreamResponse.data);
    } catch (err: any) {
      const status = err.response?.status || HttpStatus.INTERNAL_SERVER_ERROR;
      const errorData = err.response?.data || { message: err.message };
      this.logger.error(`Upstream image generation call failed (${status}): ${JSON.stringify(errorData)}`);
      res.status(status).json(errorData);
    }
  }

  private extractBearerToken(authHeader?: string): string | null {
    if (!authHeader) return null;
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    return match && match[1] ? match[1].trim() : null;
  }

  private getResilientFallbackClients(
    isVisionRequested: boolean,
    currentClient: any,
    limit = MAX_FALLBACK_CANDIDATES
  ): Array<{ id: string; client: any }> {
    return this.fallbackPolicy.select(this.modelService, isVisionRequested, currentClient, limit);
  }

  private async tryFallbackCandidates(
    isVisionRequested: boolean,
    currentClient: any,
    signal: AbortSignal,
    logLabel: string,
    attempt: (fbKey: string, fbClient: any) => Promise<void>,
    options?: { shouldStop?: () => boolean; shouldRethrow?: (err: any) => boolean }
  ): Promise<boolean> {
    const fallbackCandidates = this.getResilientFallbackClients(isVisionRequested, currentClient);
    let transientFailures = 0;
    for (const { id: fbKey, client: fbClient } of fallbackCandidates) {
      signal.throwIfAborted();
      if (options?.shouldStop?.()) {
        break;
      }
      try {
        await attempt(fbKey, fbClient);
        return true;
      } catch (fbErr: any) {
        if (options?.shouldRethrow?.(fbErr)) {
          throw fbErr;
        }
        this.fallbackPolicy.failed(fbClient, fbErr);
        this.logger.warn(`${logLabel} [${fbKey}] also failed: ${fbErr.message}`);
        if (!isPermanentFallbackError(fbErr)) {
          transientFailures += 1;
          if (transientFailures >= MAX_TRANSIENT_FALLBACK_ATTEMPTS) {
            break;
          }
        }
      }
    }
    return false;
  }

  /**
   * 严格受限的最大重试次数（杜绝无限重试，硬顶上限 3 次，默认 1 次）
   */
  resolveMaxRetries(): number {
    const envVal = process.env.MODEL_PROXY_MAX_RETRIES;
    if (envVal !== undefined && !Number.isNaN(Number(envVal))) {
      return Math.min(ABSOLUTE_MAX_RETRIES, Math.max(0, parseInt(envVal, 10)));
    }
    return DEFAULT_MAX_RETRIES;
  }

  private hasMultimodalImageContent(body?: Record<string, any>): boolean {
    if (!body) return false;
    if (body.model === 'vision' || body.model === 'ocr') return true;
    return (
      Array.isArray(body.messages) &&
      body.messages.some(
        (msg: any) =>
          Array.isArray(msg?.content) &&
          msg.content.some(
            (b: any) =>
              b?.type === 'image_url' ||
              (typeof b?.image_url === 'object' && Boolean(b.image_url?.url))
          )
      )
    );
  }

  /**
   * 判断请求是否涉及重交付物生成（Word、PDF、PPT、复杂报表等）
   */
  hasDocumentOrArtifactGeneration(body?: Record<string, any>): boolean {
    if (!body) return false;
    if (
      body.request_context === 'document_translation' ||
      body.request_context === 'spreadsheet_translation' ||
      body.request_context === 'artifact_generation'
    ) {
      return true;
    }
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const toolChoiceName = String(
      body.tool_choice?.function?.name ||
      (typeof body.tool_choice === 'string' ? body.tool_choice : '')
    ).toLowerCase();
    const docKeywords = ['render_docx', 'render_pdf', 'render_spreadsheet', 'generate_report', 'docx', 'pptx'];
    if (docKeywords.some(kw => toolChoiceName.includes(kw))) {
      return true;
    }
    return tools.some((t: any) => {
      const name = String(t?.function?.name || t?.name || '').toLowerCase();
      return docKeywords.some(kw => name.includes(kw));
    });
  }

  resolveAttemptTimeoutMs(body?: Record<string, any>): number {
    const parsed = Number(process.env.SANDBOX_MODEL_ATTEMPT_TIMEOUT_MS);
    if (Number.isFinite(parsed)) {
      return Math.min(180_000, Math.max(5_000, Math.trunc(parsed)));
    }
    if (this.hasDocumentOrArtifactGeneration(body)) {
      return DOCUMENT_GENERATION_ATTEMPT_TIMEOUT_MS;
    }
    // Large capability surfaces, multimodal vision inputs, or deep/long-context prompts need more prefill/decoding time.
    // Small read-only/tool turns keep the short bound so weather/search failures cannot
    // recreate the former 90-second tail.
    const totalPromptChars = Array.isArray(body?.messages)
      ? body.messages.reduce(
          (sum: number, m: any) =>
            sum + (typeof m?.content === 'string' ? m.content.length : 0),
          0
        )
      : (typeof body?.prompt === 'string' ? body.prompt.length : 0);
    const hasLargeGenerationBudget = Number(body?.max_tokens) >= 2400;
    const isDeepContextOrMultiTurn =
      totalPromptChars > 20_000 ||
      hasLargeGenerationBudget ||
      (Array.isArray(body?.messages) && body.messages.length >= 8);

    if (
      this.hasMultimodalImageContent(body) ||
      body?.request_context === 'web_search_synthesis' ||
      isDeepContextOrMultiTurn ||
      (Array.isArray(body?.tools) && body.tools.length >= LARGE_TOOL_SURFACE_THRESHOLD)
    ) {
      return GENERATION_SANDBOX_ATTEMPT_TIMEOUT_MS;
    }
    if (
      body?.thinking === false &&
      body?.stream_visibility === 'internal' &&
      (!Array.isArray(body?.tools) || body.tools.length === 0)
    ) {
      return FAST_INTERNAL_SYNTHESIS_TIMEOUT_MS;
    }
    return DEFAULT_SANDBOX_ATTEMPT_TIMEOUT_MS;
  }

  resolveStreamIdleTimeoutMs(body?: Record<string, any>): number {
    const parsed = Number(process.env.SANDBOX_MODEL_STREAM_IDLE_TIMEOUT_MS);
    if (Number.isFinite(parsed)) {
      return Math.min(180_000, Math.max(5_000, Math.trunc(parsed)));
    }
    if (this.hasDocumentOrArtifactGeneration(body)) {
      return 90_000;
    }
    if (
      this.hasMultimodalImageContent(body) ||
      body?.request_context === 'web_search_synthesis' ||
      Number(body?.max_tokens) >= 2400 ||
      (Array.isArray(body?.tools) && body.tools.length >= LARGE_TOOL_SURFACE_THRESHOLD)
    ) {
      return 90_000;
    }
    if (
      body?.thinking === false &&
      body?.stream_visibility === 'internal' &&
      (!Array.isArray(body?.tools) || body.tools.length === 0)
    ) {
      return FAST_INTERNAL_SYNTHESIS_TIMEOUT_MS;
    }
    return 30_000;
  }

  /**
   * 判断模型调用错误是否为凭据/鉴权失败（401/403/Invalid Token/API Key错误等）
   */
  isAuthError(err: any): boolean {
    if (!err) return false;
    const status = Number(err?.status || err?.statusCode || err?.response?.status);
    if (status === 401 || status === 403) {
      return true;
    }
    const msg = String(err?.message || err || '').toLowerCase();
    return /invalid token|check your api key|api key|unauthorized|forbidden|authentication|bad api key|invalid_api_key/i.test(
      msg
    );
  }

  /**
   * 判断模型调用错误是否为可重试的临时网络/通道故障
   */
  isTransientError(err: any): boolean {
    if (!err) return false;

    // 鉴权错误与客户端错误绝不重试，直接抛出
    if (this.isAuthError(err)) {
      return false;
    }

    const status = Number(err?.status || err?.statusCode || err?.response?.status);
    if ([400, 401, 403, 404, 422].includes(status)) {
      return false;
    }
    if ([408, 429, 500, 502, 503, 504].includes(status)) {
      return true;
    }

    const code = String(err?.code || err?.cause?.code || '').toUpperCase();
    const transientCodes = [
      'ECONNRESET',
      'ECONNABORTED',
      'ETIMEDOUT',
      'ECONNREFUSED',
      'EPIPE',
      'ENOTFOUND',
      'EAI_AGAIN',
      'ERR_STREAM_PREMATURE_CLOSE',
      'ERR_HTTP2_STREAM_ERROR',
      'ERR_HTTP2_SESSION_ERROR',
    ];
    if (transientCodes.includes(code)) {
      return true;
    }

    if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
      return true;
    }

    const errMsg = String(err?.message || err || '');
    return /socket|network|tls|econnreset|econnaborted|timeout|timed out|超时|hang up|disconnected|fetch failed|premature close|\baborted?\b|pipeline ended|overloaded|connection reset|reset by peer|bad gateway|service unavailable|rate limit|too many requests/i.test(
      errMsg
    );
  }

  isClientDisconnected(res?: Response): boolean {
    if (!res) return false;
    return Boolean(
      res.destroyed ||
      res.writableEnded ||
      (res.socket && (res.socket.destroyed || !res.socket.writable))
    );
  }

  private async delay(ms: number): Promise<void> {
    const effectiveMs = process.env.NODE_ENV === 'test' ? Math.min(ms, 10) : ms;
    await new Promise((resolve) => setTimeout(resolve, effectiveMs));
  }

  private async resolveUpstreamCredentials(): Promise<{ apiKey?: string; baseUrl: string }> {
    // 1. 优先从管理员环境变量获取
    const envKey = process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY;
    const envBase =
      process.env.DEEPSEEK_BASE_URL ||
      process.env.OPENAI_BASE_URL ||
      process.env.MODEL_PROXY_DEFAULT_ENDPOINT;
    let apiKey: string | undefined = envKey ? envKey.trim() : undefined;
    let baseUrl: string = envBase && envBase.trim() ? envBase.trim() : DEFAULT_DEEPSEEK_ENDPOINT;

    // 2. 其次通过 ModelService 注册模型查找
    if (!apiKey) {
      try {
        const models = await this.modelService.listModels();
        const preferred =
          models.find((m) => m.provider?.toLowerCase() === 'deepseek') ||
          this.modelService.getDefaultModel() ||
          models[0];
        if (preferred) {
          const cred =
            (this.modelService as any).resolveCredentialForModel?.(preferred) ||
            (this.modelService as any).getResolvedApiKeyForModel?.(preferred.id);
          if (cred) {
            apiKey = cred;
          }
          if (preferred.api_endpoint) {
            baseUrl = preferred.api_endpoint;
          }
        }
      } catch (err: any) {
        this.logger.warn(`Failed to query model service for upstream credential: ${err.message}`);
      }
    }

    return { apiKey, baseUrl };
  }
}
