import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { StreamEventType } from '../react-engine/interfaces';
import type { StreamEvent } from '../react-engine/interfaces';
import type { ChatRequestDTO, ChatUploadedFileDTO } from './chat.dto';
import { ChatConversationService } from './chat-conversation.service';
import { ChatMediaService } from './chat-media.service';
import { ModelService } from '../model/model.service';
import { isWorkSlashCommand } from './chat-slash-command.util';
import { getInternalServiceHeaders } from '../../config/internal-service-auth';
import { getAuthServiceUrl } from '../../config/service-endpoints';
import { PersonalReminderBridgeService, extractDshMarkers, stripDshMarkers } from './personal-reminder-bridge.service';
import {
  stripToolCallArtifacts,
  unwrapOuterMarkdownFence,
  embedWorkspaceDeliverablesAndImagesInAnswer,
  formatReminderDisplayTime,
} from './user-sandbox-presentation.util';
import {
  isArtifactGenerationRequest,
  isArtifactRegenerationRequest,
  classifyPersonalSandboxError,
} from './user-sandbox-error.util';
import { handleSavePersonalSkillChat } from '../personal-skill/personal-skill-chat.handler';
import { PersonalSkillCaptureService } from '../personal-skill/personal-skill-capture.service';

import { createSandboxAnswerEmitter } from './sandbox-answer-delivery';

const SANDBOX_HISTORY_TURNS_LIMIT = Number(process.env.SANDBOX_HISTORY_TURNS_LIMIT || 16);
const SANDBOX_HISTORY_ITEM_CHAR_LIMIT = Number(process.env.SANDBOX_HISTORY_ITEM_CHAR_LIMIT || 12000);
const SANDBOX_ATTACHMENT_TEXT_LIMIT = Number(process.env.SANDBOX_ATTACHMENT_TEXT_LIMIT || 16000);

@Injectable()
export class UserSandboxDispatcherService {
  private readonly logger = new Logger(UserSandboxDispatcherService.name);
  private readonly sessionBrokerUrl: string;

  constructor(
    private readonly chatConversationService: ChatConversationService,
    private readonly chatMediaService: ChatMediaService,
    private readonly modelService: ModelService,
    @Optional() private readonly reminderBridge?: PersonalReminderBridgeService,
    @Optional() private readonly personalSkillCaptureService?: PersonalSkillCaptureService
  ) {
    const host =
      process.env.SESSION_BROKER_HOST ||
      (process.env.DOCKER_ENV ? 'ops-session-broker' : 'localhost');
    const port = process.env.SESSION_BROKER_PORT || '3002';
    this.sessionBrokerUrl =
      process.env.SESSION_BROKER_URL || `http://${host}:${port}`;
  }

  private sanitizeUserId(userId: string): string {
    const trimmed = String(userId || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(trimmed)) {
      throw new BadRequestException('Invalid userId');
    }
    return trimmed;
  }

  private getWorkspaceDir(userId: string): string {
    const safeUserId = this.sanitizeUserId(userId);
    const candidateRoots = [
      path.join('/workspace/data/users', safeUserId, 'workspace'),
      path.join(process.cwd(), 'data/users', safeUserId, 'workspace'),
      path.resolve(__dirname, '../../../../../../../data/users', safeUserId, 'workspace'),
    ];
    for (const dir of candidateRoots) {
      if (fs.existsSync(dir)) return dir;
    }
    const target = candidateRoots[0] || path.join(process.cwd(), 'data/users', safeUserId, 'workspace');
    try {
      fs.mkdirSync(target, { recursive: true });
    } catch {
      // ignore
    }
    return target;
  }

  syncFilesToSandboxWorkspace(
    userId: string,
    files?: ChatUploadedFileDTO[],
    sessionId?: string,
    sessionFiles?: string[]
  ): void {
    const userWorkspaceDir = this.getWorkspaceDir(userId);
    const cleanSid = sessionId ? sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') : 'default';
    const sessionDir = path.join(userWorkspaceDir, '.sessions', cleanSid);
    try {
      if (!fs.existsSync(sessionDir)) {
        fs.mkdirSync(sessionDir, { recursive: true });
        try { fs.chmodSync(sessionDir, 0o777); } catch { /* best-effort */ }
      }
    } catch { /* best-effort */ }

    if (files && files.length > 0) {
      try {
        for (const file of files as any[]) {
          const rawFileName = typeof file === 'string' ? file : file?.fileName;
          const fileName = typeof rawFileName === 'string' ? path.basename(rawFileName.trim()) : '';
          if (!fileName || fileName === '.' || fileName === '..') continue;
          const resolvedSessionDir = path.resolve(sessionDir);
          const resolvedWorkspaceDir = path.resolve(userWorkspaceDir);
          const sessionDestPath = path.resolve(resolvedSessionDir, fileName);
          const rootDestPath = path.resolve(resolvedWorkspaceDir, fileName);
          if (
            !sessionDestPath.startsWith(`${resolvedSessionDir}${path.sep}`) ||
            !rootDestPath.startsWith(`${resolvedWorkspaceDir}${path.sep}`)
          ) {
            this.logger.warn(`Rejected unsafe sandbox fileName: [${rawFileName}]`);
            continue;
          }
          const filePath = typeof file === 'string' ? file : file?.filePath;

          let fileWritten = false;

          // 1. 优先直接从解析出的物理文件路径复制
          if (filePath && fs.existsSync(filePath)) {
            try {
              fs.copyFileSync(filePath, sessionDestPath);
              fs.copyFileSync(filePath, rootDestPath);
              try { fs.chmodSync(sessionDestPath, 0o666); } catch { /* best-effort */ }
              try { fs.chmodSync(rootDestPath, 0o666); } catch { /* best-effort */ }
              fileWritten = true;

              // 如果存在提取的文本文件，也一并同步为 .txt 与 .extracted.txt
              const extractedSrc = `${filePath}.extracted.txt`;
              if (fs.existsSync(extractedSrc)) {
                const sessionTxt = path.join(sessionDir, `${fileName}.txt`);
                const rootTxt = path.join(userWorkspaceDir, `${fileName}.txt`);
                fs.copyFileSync(extractedSrc, sessionTxt);
                fs.copyFileSync(extractedSrc, rootTxt);
                try { fs.chmodSync(sessionTxt, 0o666); } catch { /* best-effort */ }
                try { fs.chmodSync(rootTxt, 0o666); } catch { /* best-effort */ }
              }
            } catch (copyErr: any) {
              this.logger.warn(`Failed copying file from filePath [${filePath}]: ${copyErr.message}`);
            }
          }

          // 2. 尝试从 Base64 content 写入
          if (!fileWritten && file?.content) {
            try {
              const buf = Buffer.from(file.content, 'base64');
              fs.writeFileSync(sessionDestPath, buf);
              fs.writeFileSync(rootDestPath, buf);
              try { fs.chmodSync(sessionDestPath, 0o666); } catch { /* best-effort */ }
              try { fs.chmodSync(rootDestPath, 0o666); } catch { /* best-effort */ }
              fileWritten = true;
            } catch (writeErr: any) {
              this.logger.warn(`Failed writing file from base64 content: ${writeErr.message}`);
            }
          }

          // 3. 兜底策略 1：检查沙箱用户工作区根目录是否已有该同名文件（避免因路径漂移导致会话内丢失实体）
          if (!fileWritten && fs.existsSync(rootDestPath) && !fs.existsSync(sessionDestPath)) {
            try {
              fs.copyFileSync(rootDestPath, sessionDestPath);
              try { fs.chmodSync(sessionDestPath, 0o666); } catch { /* best-effort */ }
              fileWritten = true;
              this.logger.log(`Self-healed session attached file [${fileName}] from workspace root into session [${cleanSid}]`);
            } catch { /* best-effort */ }
          }

          // 4. 兜底策略 2：尝试在上传目录候选根中按 fileId 或 fileName 匹配物理文件
          if (!fileWritten) {
            const candUploadDirs = [
              path.join(process.cwd(), 'apps/backend/intelligence/ai-orchestrator/data/storage/uploads'),
              '/workspace/apps/backend/intelligence/ai-orchestrator/data/storage/uploads',
              path.resolve(__dirname, '../../data/storage/uploads'),
              path.resolve(__dirname, '../../../../data/storage/uploads'),
              path.resolve(__dirname, '../../../../../../../data/storage/uploads'),
              path.join(process.cwd(), 'data/storage/uploads'),
              '/workspace/data/storage/uploads',
              '/app/data/storage/uploads',
            ];
            for (const uDir of candUploadDirs) {
              try {
                if (!fs.existsSync(uDir)) continue;
                const entries = fs.readdirSync(uDir);
                const matched = entries.find((e) => {
                  if (file?.fileId && e.startsWith(file.fileId) && !e.endsWith('.meta.json')) return true;
                  if (e.endsWith(`-${fileName}`) || e === fileName) return true;
                  return false;
                });
                if (matched) {
                  const src = path.join(uDir, matched);
                  fs.copyFileSync(src, sessionDestPath);
                  fs.copyFileSync(src, rootDestPath);
                  try { fs.chmodSync(sessionDestPath, 0o666); } catch { /* best-effort */ }
                  try { fs.chmodSync(rootDestPath, 0o666); } catch { /* best-effort */ }
                  fileWritten = true;
                  this.logger.log(`Self-healed session attached file [${fileName}] from upload dir [${src}] into session [${cleanSid}]`);
                  break;
                }
              } catch { /* best-effort */ }
            }
          }

          if (file?.extractedText) {
            const sessionTxt = path.join(sessionDir, `${fileName}.txt`);
            const rootTxt = path.join(userWorkspaceDir, `${fileName}.txt`);
            try {
              fs.writeFileSync(sessionTxt, file.extractedText, 'utf-8');
              fs.writeFileSync(rootTxt, file.extractedText, 'utf-8');
              try { fs.chmodSync(sessionTxt, 0o666); } catch { /* best-effort */ }
              try { fs.chmodSync(rootTxt, 0o666); } catch { /* best-effort */ }
            } catch { /* best-effort */ }
          }

          if (fileWritten) {
            this.logger.log(`Synced attached file [${fileName}] to session [${cleanSid}] and workspace: ${sessionDestPath}`);
          } else {
            this.logger.warn(`⚠️ Attached file [${fileName}] entity could not be located or written to session [${cleanSid}]`);
          }
        }
      } catch (e: any) {
        this.logger.warn(`Failed to sync attached files to sandbox workspace: ${e.message}`);
      }
    }

    // 将会话关联的有效附件清单持久化到 .sessions/<cleanSid>/ 与 .dsh/sessions/ 目录
    if (sessionId && sessionFiles && sessionFiles.length > 0) {
      try {
        const attPayload = JSON.stringify(sessionFiles, null, 2);
        const sessionAttFile = path.join(sessionDir, 'attachments.json');
        fs.writeFileSync(sessionAttFile, attPayload, 'utf-8');
        try { fs.chmodSync(sessionAttFile, 0o666); } catch { /* best-effort */ }

        const sessionsDir = path.join(userWorkspaceDir, '.dsh', 'sessions');
        if (!fs.existsSync(sessionsDir)) {
          fs.mkdirSync(sessionsDir, { recursive: true });
          try { fs.chmodSync(sessionsDir, 0o777); } catch { /* best-effort */ }
        }
        const attFile = path.join(sessionsDir, `${cleanSid}.attachments.json`);
        fs.writeFileSync(attFile, attPayload, 'utf-8');
        try { fs.chmodSync(attFile, 0o666); } catch { /* best-effort */ }
      } catch (e: any) {
        this.logger.warn(`Failed to persist session attachments index: ${e.message}`);
      }
    }
  }

  private readonly activeUserExecutions = new Map<
    string,
    { sessionId: string; executionId?: string; startedAt: number; abortController?: AbortController }
  >();

  /**
   * 显式停止用户个人沙箱中正在执行的 Harness 任务
   */
  async stopPersonalSandbox(
    userId?: string,
    sessionId?: string,
    executionId?: string
  ): Promise<boolean> {
    const effectiveUserId = (userId || '').trim();
    if (!effectiveUserId) {
      throw new BadRequestException('userId 不能为空');
    }
    const execKey = sessionId ? `${effectiveUserId}:${sessionId}` : effectiveUserId;
    if (sessionId) {
      const activeExec = this.activeUserExecutions.get(execKey);
      if (!activeExec || activeExec.sessionId !== sessionId) {
        this.logger.log(
          `Skip stopping sandbox for user [${effectiveUserId}]: no active execution for session [${sessionId}]`
        );
        return false;
      }
      const targetStartedAt = activeExec.startedAt;
      try {
        this.logger.log(`Stopping personal sandbox execution for user [${effectiveUserId}] session [${sessionId}]...`);
        if (activeExec.abortController) {
          activeExec.abortController.abort();
        }
        const res = await fetch(`${this.sessionBrokerUrl}/user-sandboxes/${encodeURIComponent(effectiveUserId)}/stop-exec`, {
          method: 'POST',
          headers: getInternalServiceHeaders(),
          body: JSON.stringify({ sessionId, executionId }),
        });
        return res.ok;
      } catch (err: any) {
        this.logger.warn(`Failed to stop sandbox for user [${effectiveUserId}]: ${err.message}`);
        return false;
      } finally {
        const current = this.activeUserExecutions.get(execKey);
        if (current && current.startedAt === targetStartedAt) {
          this.activeUserExecutions.delete(execKey);
        }
      }
    }

    const userExecKeys = Array.from(this.activeUserExecutions.keys()).filter((k) =>
      k === effectiveUserId || k.startsWith(`${effectiveUserId}:`)
    );
    if (userExecKeys.length === 0) {
      this.logger.log(`Skip stopping sandbox for user [${effectiveUserId}]: no active execution recorded`);
      return false;
    }
    for (const k of userExecKeys) {
      const exec = this.activeUserExecutions.get(k);
      exec?.abortController?.abort();
      this.activeUserExecutions.delete(k);
    }
    try {
      this.logger.log(`Stopping personal sandbox execution for user [${effectiveUserId}]...`);
      const res = await fetch(`${this.sessionBrokerUrl}/user-sandboxes/${encodeURIComponent(effectiveUserId)}/stop-exec`, {
        method: 'POST',
        headers: getInternalServiceHeaders(),
      });
      return res.ok;
    } catch (err: any) {
      this.logger.warn(`Failed to stop sandbox for user [${effectiveUserId}]: ${err.message}`);
      return false;
    }
  }

  /**
   * 调度个人专属沙箱执行 DeepSeek Harness 智能分析或命令
   */
  async dispatchPersonalSandbox(
    body: ChatRequestDTO,
    emit: (event: StreamEvent | Record<string, unknown>) => void,
    userId: string,
    abortSignal?: AbortSignal
  ): Promise<boolean> {
    emit = createSandboxAnswerEmitter(emit);
    const effectiveUserId = (userId || '').trim();
    if (!effectiveUserId) {
      throw new BadRequestException('userId 不能为空');
    }
    if (body.userId && body.userId.trim() && body.userId.trim() !== effectiveUserId) {
      this.logger.warn(
        `Ignored mismatched body.userId [${body.userId}] for authenticated user [${effectiveUserId}]`
      );
    }
    this.sanitizeUserId(effectiveUserId);
    const sessionId = body.sessionId || 'default';

    // 纵深防御：个人模式下禁止调用工作模式专属的 Slash 技能
    if (isWorkSlashCommand(body.message)) {
      emit({
        type: StreamEventType.OBSERVATION,
        content:
          '⚠️ 个人模式下不能调用工作能力（如工作空间文档探索 `/doc`、工作邮件助手 `/email`、文档内容提取 `/extract` 等企业技能）。\n\n' +
          '💡 如需使用企业技能与自动化工作流，请在界面左下方切换至【工作模式】。',
      });
      return true;
    }

    if (await handleSavePersonalSkillChat({
      body, userId: effectiveUserId, emit,
      conversation: this.chatConversationService,
      capture: this.personalSkillCaptureService,
    })) return true;

    this.logger.log(
      `Dispatching personal request to sandbox harness for user [${effectiveUserId}]`
    );

    let recentHistory: Array<{ role: string; content: string }> = [];
    const sessionAttachedFiles: string[] = [];
    const currentTurnFiles: string[] = [];
    let turnStartTime: number | undefined;
    let isTimedOut = false;
    let controller: AbortController | undefined;
    let onAbort: (() => void) | undefined;
    let deltaAccumulator = '';
    let thoughtAccumulator = '';
    let isThinkingRequested: boolean | undefined = undefined;
    let effectiveModel = body.modelId;

    const handleUserAborted = async (): Promise<boolean> => {
      this.logger.log(
        `Personal sandbox task aborted by user for session [${sessionId}]. Persisting stopped turn to session history.`
      );
      const stoppedContent = deltaAccumulator.trim()
        ? `${deltaAccumulator.trim()}\n\n*(任务已由用户手动停止)*`
        : '任务已由用户手动停止。';
      try {
        const stoppedSession = await this.chatConversationService.persistConversation({
          sessionId,
          userContent: body.message,
          assistantContent: stoppedContent,
          rawAssistantContent: stoppedContent,
          modelId: effectiveModel || body.modelId || 'default',
          thinkingEnabled: Boolean(body.config?.thinking || isThinkingRequested || thoughtAccumulator),
          ownerUserId: effectiveUserId,
          clientMessageId: body.clientMessageId,
          clientAssistantMessageId: body.clientAssistantMessageId,
          files: body.files,
          executionTrace: {
            executed: false,
            cancelled: true,
            abortedByUser: true,
            thoughtLogsSnapshot: thoughtAccumulator ? [thoughtAccumulator] : undefined,
          },
        });
        if (stoppedSession) {
          emit(this.chatConversationService.buildSessionPatchEvent(sessionId, stoppedSession));
        }
      } catch (persistErr: any) {
        this.logger.warn(`Failed to persist user-aborted conversation: ${persistErr?.message}`);
      }
      return true;
    };

    try {
      // 1. 获取当前会话上下文历史并收集属于当前会话的全部有效附件（会话作用域隔离）
      const addSessionFile = (name?: string) => {
        if (!name) return;
        const clean = path.basename(name).trim();
        if (clean && !sessionAttachedFiles.includes(clean)) {
          sessionAttachedFiles.push(clean);
        }
      };

      if (body.files && Array.isArray(body.files)) {
        for (const f of body.files as any[]) {
          const fn = typeof f === 'string' ? f : (f?.fileName || f?.filePath);
          if (fn) {
            const clean = path.basename(fn).trim();
            if (clean && !currentTurnFiles.includes(clean)) {
              currentTurnFiles.push(clean);
            }
          }
          addSessionFile(fn);
        }
      }

      try {
        const historyItems = await this.chatConversationService.getChatHistory(
          sessionId,
          effectiveUserId
        );
        if (historyItems && Array.isArray(historyItems)) {
          for (const item of historyItems) {
            const metaFiles = (item as any).metadata?.files;
            if (Array.isArray(metaFiles)) {
              for (const mf of metaFiles) {
                const fn = typeof mf === 'string' ? mf : (mf as any)?.fileName;
                addSessionFile(fn);
              }
            }
          }

          recentHistory = historyItems
            .slice(-SANDBOX_HISTORY_TURNS_LIMIT)
            .filter((item) => item.role === 'user' || item.role === 'assistant')
            .map((item) => {
              let contentStr = typeof item.content === 'string' ? item.content : JSON.stringify(item.content);
              if (contentStr.length > SANDBOX_HISTORY_ITEM_CHAR_LIMIT) {
                contentStr = contentStr.slice(0, SANDBOX_HISTORY_ITEM_CHAR_LIMIT) + '...[⚠️ 历史单条内容较长已截断]';
              }
              return {
                role: item.role,
                content: contentStr,
              };
            });
        }
      } catch (histErr: any) {
        this.logger.warn(`Failed to retrieve chat history for session [${sessionId}]: ${histErr.message}`);
      }

      // 2. 同步本轮附加文件到沙箱工作区并写入当前会话附件索引
      this.syncFilesToSandboxWorkspace(effectiveUserId, body.files, sessionId, sessionAttachedFiles);

      // 3. 构造面向沙箱的高保真 Prompt（明确区分本轮上传附件与历史参考附件，避免越界联想）
      let promptForSandbox = body.message;
      if (currentTurnFiles.length > 0) {
        let prefix = `【当前轮次用户上传附件】: ${currentTurnFiles.join(', ')}（这是用户本轮刚上传的新文件，为本次指令的主要处理对象）\n`;
        const historicalFiles = sessionAttachedFiles.filter((f) => !currentTurnFiles.includes(f));
        if (historicalFiles.length > 0) {
          prefix += `【历史会话参考附件】: ${historicalFiles.join(', ')}（仅作为历史背景，除非用户指令明确要求对比或关联历史文件，否则默认只处理本轮上传附件）\n`;
        }
        if (body.files && body.files.length > 0) {
          for (const f of body.files) {
            if (f.extractedText) {
              const textLimit = SANDBOX_ATTACHMENT_TEXT_LIMIT;
              let preview = f.extractedText.slice(0, textLimit);
              if (f.extractedText.length > textLimit) {
                preview += `\n...[⚠️ 附件文本预览已截取前 ${textLimit} 字符，完整内容请直接读取工作区 /workspace/${f.fileName} 文件]`;
              }
              prefix += `【本轮附件 ${f.fileName} 提取文本预览】:\n${preview}\n\n`;
            }
          }
        }
        promptForSandbox = `${prefix}用户指令：${body.message}`;
      } else if (sessionAttachedFiles.length > 0) {
        // 多附件会话且本轮无新上传时：智能识别用户是否显式要求“多文件合并/综合”
        const isMultiFileCombineIntent = /(?:全部|所有|综合|汇总所有|全部附件|合并|综合分析|对照|比对)/.test(body.message);
        if (isMultiFileCombineIntent || sessionAttachedFiles.length === 1) {
          const prefix = `【当前会话有效附件清单】: ${sessionAttachedFiles.join(', ')}\n`;
          promptForSandbox = `${prefix}用户指令：${body.message}`;
        } else {
          // 渐进式焦点锚定：从最近历史消息中逆向寻找最近正在讨论的文件
          let activeFile: string | undefined;
          for (let i = recentHistory.length - 1; i >= 0; i--) {
            const hText = recentHistory[i]?.content || '';
            for (const sf of sessionAttachedFiles) {
              const stem = sf.replace(/\.[^/.]+$/, '');
              if (hText.includes(sf) || (stem.length >= 3 && hText.includes(stem))) {
                activeFile = sf;
                break;
              }
            }
            if (activeFile) break;
          }
          // 若历史未明确提及，则按时间最近原则锚定最后一次上传的附件
          if (!activeFile) {
            activeFile = sessionAttachedFiles[sessionAttachedFiles.length - 1];
          }
          const otherFiles = sessionAttachedFiles.filter((f) => f !== activeFile);
          let prefix = `【当前上下文聚焦文档】: ${activeFile}（当前正在讨论的核心文件，为本次指令的主要处理对象）\n`;
          if (otherFiles.length > 0) {
            prefix += `【早期历史参考附件】: ${otherFiles.join(', ')}（属于早期对话的历史背景，除非用户显式要求，否则不要把早期无关文件混淆合并进本轮交付物）\n`;
          }
          promptForSandbox = `${prefix}用户指令：${body.message}`;
        }
      }

      // 若用户指令（或上一轮待补全上下文）涉及提醒/日程/闹钟，注入数据库中真实的提醒规则列表，防止模型幻觉或无法回答当前列表
      const reminderKeywordRe = /(?:提醒|日程|闹钟|待办|通知)/;
      const recentReminderTurn = (recentHistory || [])
        .slice(-2)
        .some((item: any) => reminderKeywordRe.test(String(item?.content || '')));
      if (this.reminderBridge && (reminderKeywordRe.test(body.message) || recentReminderTurn)) {
        try {
          const list = await this.reminderBridge.listReminders(effectiveUserId);
          if (list && list.length > 0) {
            const lines = list.slice(0, 10).map((r: any, idx: number) => {
              const timeDesc = r.runAt || r.cronExpression || '未指定时间';
              const ch = r.sendWechat ? '微信+站内' : '站内';
              const st = r.isActive ? '运行中' : '已停用';
              return `${idx + 1}. 【${r.title}】内容: ${r.message} | 时间: ${timeDesc} | 推送渠道: ${ch} | 状态: ${st}`;
            });
            promptForSandbox = `【系统真实提醒日程列表 (来自数据库已生效数据，请直接据此回答)】:\n${lines.join('\n')}\n\n` + promptForSandbox;
          } else {
            promptForSandbox = `【系统真实提醒日程列表 (来自数据库)】: 当前系统内暂无任何已生效的提醒日程。\n\n` + promptForSandbox;
          }
        } catch {
          // 降级容错
        }
      }

      // 立即向前端发送沙箱连接状态，消除白屏与挂起感
      emit({
        type: StreamEventType.OBSERVATION,
        content: `⚡ 正在连接个人安全沙箱 [${effectiveUserId}]，启动智能分析与执行引擎...`,
      });

      controller = new AbortController();
      onAbort = () => {
        controller?.abort();
        void this.stopPersonalSandbox(effectiveUserId, sessionId, (body as any).executionId);
      };

      if (abortSignal?.aborted) {
        onAbort();
        return await handleUserAborted();
      }
      if (abortSignal) {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      // 记录当前轮次任务启动时间戳，用于准确区分新产物与历史遗留文件
      turnStartTime = Date.now();
      const execKey = sessionId ? `${effectiveUserId}:${sessionId}` : effectiveUserId;
      this.activeUserExecutions.set(execKey, {
        sessionId,
        executionId: (body as any).executionId,
        startedAt: turnStartTime,
        abortController: controller,
      });

      // 尝试向 Session Broker 发起 run-harness 请求
      const timeoutMs =
        typeof (body.config as any)?.timeoutMs === 'number' && (body.config as any).timeoutMs > 0
          ? (body.config as any).timeoutMs
          : typeof (body as any).timeoutMs === 'number' && (body as any).timeoutMs > 0
            ? (body as any).timeoutMs
            : undefined;
      let timeoutId: NodeJS.Timeout | undefined = undefined;
      let harnessResult: {
        success: boolean;
        output: string;
        containerName: string;
        durationMs: number;
        exitCode: number;
        metrics?: Record<string, unknown>;
      } | null = null;
      thoughtAccumulator = '';
      deltaAccumulator = '';
      isThinkingRequested = undefined;

      const isExplicitModel = Boolean(
        body.modelId &&
        body.modelId !== 'default' &&
        !(body.modelId === 'deepseek-chat' && !this.modelService.getClient('deepseek-chat'))
      );
      effectiveModel = body.modelId;
      let targetModelId = effectiveModel;
      if (!isExplicitModel) {
        const preferred =
          this.modelService.getPreferredDefaultModel({ mode: 'chat' }) ||
          this.modelService.getDefaultModel();
        targetModelId = preferred?.id || 'default';
        effectiveModel = 'default';
      }

      try {
        if (timeoutMs) timeoutId = setTimeout(async () => {
          isTimedOut = true;
          this.logger.warn(`Execution timeout (${timeoutMs / 1000}s) reached for user [${effectiveUserId}], stopping sandbox processes...`);
          controller?.abort();
          try {
            await this.stopPersonalSandbox(effectiveUserId, sessionId, (body as any).executionId);
          } catch (e: any) {
            this.logger.warn(`Failed to stop personal sandbox on timeout: ${e.message}`);
          }
        }, timeoutMs);

        const modelEntity = await this.modelService.getModel(targetModelId || 'default');
        const modelDisplayName = modelEntity?.name || (targetModelId && targetModelId !== 'default' ? targetModelId : undefined);
        const modelConfig = (modelEntity as any)?.config || {};
        const isArtifactExecution =
          isArtifactGenerationRequest(body.message) ||
          isArtifactRegenerationRequest(body.message, recentHistory);
        const userThinkingConfig = (body.config as any)?.thinking;
        isThinkingRequested =
          userThinkingConfig !== undefined
            ? Boolean(userThinkingConfig)
            : isArtifactExecution
              ? false
              : (modelConfig.supports_reasoning ? (modelConfig.reasoning?.enabled ?? true) : undefined);
        const configuredReasoningEffort =
          (body.config as any)?.reasoningEffort ||
          (body.config as any)?.reasoning_effort ||
          modelConfig.reasoning_effort ||
          modelConfig.reasoning?.effort;
        const reasoningEffortRequested =
          isThinkingRequested === false ? undefined : configuredReasoningEffort;

        let customEnv: Record<string, string> | undefined;
        try {
          const authUrl = getAuthServiceUrl();
          const envRes = await fetch(`${authUrl}/internal/credentials/user-env/${encodeURIComponent(effectiveUserId)}`, {
            headers: getInternalServiceHeaders(),
            signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? (AbortSignal as any).timeout(2000) : undefined,
          });
          if (envRes.ok) {
            customEnv = await envRes.json();
          }
        } catch (err: any) {
          this.logger.warn(`Failed to fetch user-env credentials for [${effectiveUserId}]: ${err?.message || err}`);
        }

        const payload = {
          userId: effectiveUserId,
          prompt: promptForSandbox,
          sessionId,
          files: currentTurnFiles.length > 0 ? currentTurnFiles : sessionAttachedFiles,
          history: recentHistory,
          webSearch: body.config?.webSearch !== undefined ? Boolean(body.config.webSearch) : true,
          knowledge: Boolean(body.config?.workspaceSearch ?? (body.config as any)?.knowledge ?? false),
          research: Boolean((body.config as any)?.research),
          thinking: isThinkingRequested,
          reasoningEffort: reasoningEffortRequested,
          model: effectiveModel,
          modelDisplayName,
          timeoutMs,
          waitTimeoutSeconds: 35,
          customEnv: customEnv && Object.keys(customEnv).length > 0 ? customEnv : undefined,
        };

        let res = await fetch(`${this.sessionBrokerUrl}/user-sandboxes/run-harness-stream`, {
          method: 'POST',
          headers: getInternalServiceHeaders(),
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        if (res.status === 404) {
          this.logger.log('Streaming endpoint not available, falling back to standard run-harness');
          res = await fetch(`${this.sessionBrokerUrl}/user-sandboxes/run-harness`, {
            method: 'POST',
            headers: getInternalServiceHeaders(),
            body: JSON.stringify(payload),
            signal: controller.signal,
          });
        }

        if (!res.ok) {
          const errorText = await res.text();
          this.logger.warn(
            `Session broker user sandbox returned ${res.status}: ${errorText}`
          );
          if (res.status === 409) {
            emit({
              type: StreamEventType.ERROR,
              content: '⏳ 当前沙箱正在执行前序任务，排队等待超时。请稍候再试，或在前一会话中点击“停止”后再试。',
            });
            return true;
          }
          emit({
            type: StreamEventType.OBSERVATION,
            content: `⚠️ 沙箱执行返回异常 (${res.status})，正在自动切换到云端模型直连模式...`,
          });
          return false;
        }

        if (res.headers.get('content-type')?.includes('text/event-stream') && res.body) {
          const reader = (res.body as any).getReader();
          const decoder = new TextDecoder('utf-8');
          let sseBuffer = '';
          deltaAccumulator = '';
          thoughtAccumulator = '';

          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            sseBuffer += decoder.decode(value, { stream: true });
            const sseEvents = sseBuffer.split('\n\n');
            sseBuffer = sseEvents.pop() || '';

            for (const evt of sseEvents) {
              const lines = evt.split('\n');
              let eventType = 'message';
              let eventData = '';
              for (const l of lines) {
                if (l.startsWith('event:')) {
                  eventType = l.slice(6).trim();
                } else if (l.startsWith('data:')) {
                  eventData += l.slice(5).trim();
                }
              }
              if (!eventData) continue;

              let parsed: any;
              try {
                parsed = JSON.parse(eventData);
              } catch {
                // ignore malformed JSON chunk
                continue;
              }

              if (eventType === 'thought' && parsed?.content) {
                thoughtAccumulator += parsed.content;
                emit({
                  type: StreamEventType.THOUGHT,
                  content: parsed.content,
                  data: {
                    mode: 'chat',
                    thought: thoughtAccumulator,
                    thoughtLogsSnapshot: [thoughtAccumulator],
                    isThinking: true,
                  },
                });
              } else if (eventType === 'observation' && parsed?.content) {
                const contentStr = String(parsed.content);
                if (
                  contentStr.includes('⚡') ||
                  contentStr.includes('🎯') ||
                  contentStr.includes('🔍') ||
                  contentStr.includes('⏳') ||
                  contentStr.includes('🧠') ||
                  contentStr.includes('✓') ||
                  contentStr.includes('📝') ||
                  contentStr.includes('🌐')
                ) {
                  deltaAccumulator = '';
                }
                emit({
                  type: StreamEventType.OBSERVATION,
                  content: parsed.content,
                  data: parsed.data,
                });
              } else if (eventType === 'delta_reset') {
                deltaAccumulator = '';
              } else if (eventType === 'delta' && parsed?.content) {
                deltaAccumulator += parsed.content;
                emit({
                  type: StreamEventType.OBSERVATION,
                  content: deltaAccumulator,
                  data: { mode: 'chat', isDelta: true },
                });
              } else if (eventType === 'done') {
                harnessResult = parsed;
              } else if (eventType === 'error') {
                throw new Error(parsed?.message || parsed?.error || 'Sandbox execution error');
              }
            }
          }
        } else {
          harnessResult = await res.json();
        }

        if (!harnessResult) {
          throw new Error('Sandbox stream ended unexpectedly without completion event');
        }

        if (harnessResult.success === false) {
          throw new Error(
            harnessResult.output || `Sandbox process failed with exit code ${harnessResult.exitCode}`
          );
        }
      } catch (fetchErr: any) {
        if (abortSignal?.aborted || (controller?.signal?.aborted && !isTimedOut)) {
          return await handleUserAborted();
        }
        if (String(fetchErr?.message || '').includes('连续 360 秒无有效执行进展')) {
          const message = '任务连续 360 秒没有有效执行进展，已停止后台执行。本轮未完成验收，未发布新的交付文件。';
          emit({type: StreamEventType.ERROR, content: message});
          await this.persistFriendlyErrorToSession(sessionId, body, effectiveUserId, message,
            'Execution inactivity watchdog expired', emit, {executed: false, timeout: true});
          return true;
        }
        if (isTimedOut) {
          this.logger.warn(`Run harness timed out for user [${effectiveUserId}]`);
          const timeoutFriendlyMsg = `已达到本轮指定的总执行时限（${timeoutMs / 1000} 秒），已停止后台任务。本轮未完成验收，未发布新的交付文件。`;
          emit({
            type: StreamEventType.ERROR,
            content: timeoutFriendlyMsg,
          });
          await this.persistFriendlyErrorToSession(
            sessionId,
            body,
            effectiveUserId,
            timeoutFriendlyMsg,
            'Execution timeout reached',
            emit,
            { executed: false, timeout: true }
          );
          return true;
        }
        throw fetchErr;
      } finally {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        if (abortSignal) {
          abortSignal.removeEventListener('abort', onAbort);
        }
      }

      // 解析并严格区分执行过程遥测与最终回答内容，杜绝任何工具脚本或执行日志泄露
      const rawOutput = harnessResult.output || '处理完成';
      let telemetrySummary = '';
      let cleanAnswer = '';

      // 优先从长度前缀帧 <<<DSH_FINAL_OUTPUT:len={LEN}:{PAYLOAD}>>> 解析最终回复正文
      const finalOutputMarkers = extractDshMarkers(rawOutput, 'FINAL_OUTPUT');
      const firstFinal = finalOutputMarkers[0];
      if (firstFinal && firstFinal.payload) {
        telemetrySummary = rawOutput.slice(0, firstFinal.startIndex).trim();
        cleanAnswer = firstFinal.payload.replace(/^len=\d+:\s*/, '').trim();
      } else if (rawOutput.includes('<<<DSH_FINAL_OUTPUT>>>')) {
        const parts = rawOutput.split('<<<DSH_FINAL_OUTPUT>>>');
        telemetrySummary = (parts[0] || '').trim();
        cleanAnswer = parts.slice(1).join('<<<DSH_FINAL_OUTPUT>>>').trim();
      } else {
        const lines = rawOutput.split('\n');
        const telemetryLines: string[] = [];
        const answerLines: string[] = [];
        let isAnswer = false;

        for (const line of lines) {
          if (!isAnswer && (line.startsWith('⚡') || line.startsWith('🔍') || line.startsWith('✓') || line.startsWith('---') || !line.trim())) {
            if (line.trim()) {
              telemetryLines.push(line.trim());
            }
          } else {
            isAnswer = true;
            answerLines.push(line);
          }
        }
        telemetrySummary = telemetryLines.join('\n').trim();
        cleanAnswer = answerLines.join('\n').trim() || rawOutput;
      }

      // 解析并提取沙箱外发文件标记（支持长度前缀与内容中包含 >>> 的容错）
      const outboundFiles: Array<{ filePath: string; fileName: string; comment?: string }> = [];
      const extractedOutbounds = extractDshMarkers(rawOutput, 'OUTBOUND_FILE');
      for (const item of extractedOutbounds) {
        const markerContent = item.payload;
        if (!markerContent) continue;
        try {
          const parsed = JSON.parse(markerContent.trim());
          if (parsed && typeof parsed.filePath === 'string') {
            outboundFiles.push({
              filePath: parsed.filePath,
              fileName: parsed.fileName || parsed.filePath.split('/').pop() || 'file',
              comment: parsed.comment,
            });
          }
        } catch {
          // 忽略非法 JSON 标记
        }
      }

      // 解析并提取结构化性能遥测指标（支持长度前缀与内容容错）
      let executionMetrics: Record<string, unknown> | undefined = harnessResult.metrics;
      const extractedMetrics = extractDshMarkers(rawOutput, 'METRICS');
      const firstMetric = extractedMetrics[0];
      if (firstMetric && firstMetric.payload) {
        try {
          executionMetrics = { ...executionMetrics, ...JSON.parse(firstMetric.payload.trim()) };
        } catch {
          // 忽略非法格式指标
        }
      }

      // 解析并处理沙箱创建的个人提醒（<<<DSH_REMINDER_CREATE:...>>>）
      let createdReminders: any[] = [];
      let updatedReminders: any[] = [];
      let deletedReminders: any[] = [];
      let reminderError: string | undefined;
      let reminderRequestedCount = 0;
      const reminderFailureItems: Array<{ target?: string; error: string }> = [];

      if (this.reminderBridge && (
        rawOutput.includes('<<<DSH_REMINDER_CREATE:') || rawOutput.includes('<<<DSH_REMINDER_CREATE') ||
        rawOutput.includes('<<<DSH_REMINDER_UPDATE:') || rawOutput.includes('<<<DSH_REMINDER_UPDATE') ||
        rawOutput.includes('<<<DSH_REMINDER_DELETE:') || rawOutput.includes('<<<DSH_REMINDER_DELETE')
      )) {
        try {
          const reminderRes = await this.reminderBridge.processSandboxReminders(
            effectiveUserId,
            rawOutput
          );
          createdReminders = reminderRes.created;
          updatedReminders = reminderRes.updated || [];
          deletedReminders = reminderRes.deleted || [];
          reminderError = reminderRes.error;
          reminderRequestedCount = reminderRes.requestedCount || 0;
          if (reminderRes.createdErrors) reminderFailureItems.push(...reminderRes.createdErrors);
          if (reminderRes.updatedErrors) reminderFailureItems.push(...reminderRes.updatedErrors);
          if (reminderRes.deletedErrors) reminderFailureItems.push(...reminderRes.deletedErrors);
        } catch (rErr: any) {
          this.logger.warn(`Failed to process sandbox reminders: ${rErr.message}`);
          reminderError = rErr.message;
        }
      }

      // 二次防御：彻底剔除可能意外残留在正文中的工具调用裸 JSON 与 XML 标签及协议标记
      cleanAnswer = this.stripToolCallArtifacts(cleanAnswer);
      const tagsToStrip = [
        'DELTA', 'DELTA_RESET', 'OUTBOUND_FILE',
        'REMINDER_CREATE', 'REMINDER_UPDATE', 'REMINDER_DELETE',
        'METRICS', 'FINAL_OUTPUT'
      ];
      cleanAnswer = stripDshMarkers(cleanAnswer, tagsToStrip).trim();
      telemetrySummary = stripDshMarkers(telemetrySummary, tagsToStrip).trim();
      cleanAnswer = cleanAnswer.replace(/^len=\d+:\s*/, '').trim();
      cleanAnswer = this.unwrapOuterMarkdownFence(cleanAnswer);

      // 纠正虚假提醒成功文案：严格根据控制面确认落库结果校验
      if (reminderRequestedCount > 0) {
        if (createdReminders.length === 0 && updatedReminders.length === 0 && deletedReminders.length === 0) {
          // 控制面未确认落库/修改/删除！
          const isCreateRequest = rawOutput.includes('<<<DSH_REMINDER_CREATE:') || rawOutput.includes('<<<DSH_REMINDER_CREATE');
          const failureNotice = isCreateRequest
            ? `⚠️ 【提醒创建失败】后台调度系统未确认落库（原因: ${reminderError || '提醒时间未指定或已过期，调度服务拒绝落库'}）。该提醒并未实际生效，请提供明确的未来具体时间（如 2026-09-26T10:00:00）或 Cron 表达式后重试。`
            : `⚠️ 【提醒操作未生效】后台调度系统未确认变更（原因: ${reminderError || '参数未通过校验或未找到对应日程，调度服务拒绝处理'}）。`;
          if (/(?:已成功为您创建|已为您创建|已成功创建|已创建|提醒已成功同步|✓ 已成功|已准备提交)/.test(cleanAnswer)) {
            cleanAnswer = failureNotice;
          } else {
            cleanAnswer = `${failureNotice}\n\n${cleanAnswer}`.trim();
          }
        } else {
          if (createdReminders.length > 0) {
            const confirmationBanner = `✓ [控制面已确认] ${createdReminders.length} 条提醒日程已成功落库并挂载后台调度系统：\n${createdReminders.map((r, i) => `${i + 1}. 【${r.title}】下次执行: ${formatReminderDisplayTime(r.nextRunAt, r.timezone || 'Asia/Shanghai')} (渠道: ${r.sendWechat ? '微信+站内' : '站内'})`).join('\n')}`;
            if (!cleanAnswer.includes('控制面已确认')) {
              cleanAnswer = `${cleanAnswer}\n\n${confirmationBanner}`.trim();
            }
          }
          if (updatedReminders.length > 0) {
            const updateBanner = `✓ [控制面已确认] 成功更新 ${updatedReminders.length} 条提醒日程：\n${updatedReminders.map((r, i) => `${i + 1}. 【${r.title || r.id}】新时间: ${formatReminderDisplayTime(r.runAt, r.timezone || 'Asia/Shanghai') || r.cronExpression || '已生效'}`).join('\n')}`;
            if (!cleanAnswer.includes('成功更新')) {
              cleanAnswer = `${cleanAnswer}\n\n${updateBanner}`.trim();
            }
          }
          if (deletedReminders.length > 0) {
            const deleteBanner = `✓ [控制面已确认] 成功删除 ${deletedReminders.length} 条提醒日程。`;
            if (!cleanAnswer.includes('成功删除')) {
              cleanAnswer = `${cleanAnswer}\n\n${deleteBanner}`.trim();
            }
          }
          if (reminderFailureItems.length > 0) {
            const failureLines = reminderFailureItems.map((f, i) => `${i + 1}. ${f.target ? `【${f.target}】: ` : ''}${f.error}`);
            const partialFailureBanner = `⚠️ 【另有 ${reminderFailureItems.length} 条提醒操作未能生效】：\n${failureLines.join('\n')}`;
            cleanAnswer = `${cleanAnswer}\n\n${partialFailureBanner}`.trim();
          }
        }
      }

      // 自动解析沙箱生成/外发的图片与各类交付物文件（Word/Excel/PPT/PDF等），转换为内联 Markdown 或专属下载卡片
      const deliveryArtifacts: Array<{ type: string; name: string; downloadUrl: string }> = [];
      cleanAnswer = this.embedWorkspaceDeliverablesAndImagesInAnswer(
        effectiveUserId,
        cleanAnswer,
        outboundFiles,
        sessionAttachedFiles,
        turnStartTime,
        (artifact) => deliveryArtifacts.push(artifact),
        executionMetrics
      );

      if (!cleanAnswer) {
        cleanAnswer =
          '⚠️ 沙箱已完成执行，但未能生成有效的回复文本（可能上游推理模型网络超时或服务异常中断）。建议重新发送或切换更稳定的模型重试。';
      }

      if (!telemetrySummary) {
        telemetrySummary = `⚡ 个人安全沙箱已就绪: ${harnessResult.containerName}\n运行引擎: DeepSeek Harness v1.3 (耗时: ${(harnessResult.durationMs / 1000).toFixed(1)}s)`;
      }

      // 发送背景执行进度与工具调用信息
      emit({
        type: StreamEventType.OBSERVATION,
        content: telemetrySummary,
      });

      // 过滤用户上传的原始输入附件，严防将其作为 AI 生成外发交付物
      const inputFileNameSet = new Set(
        sessionAttachedFiles.map((f) => path.basename(f).toLowerCase().trim())
      );
      const filteredOutboundFiles = outboundFiles.filter(
        (f) => !inputFileNameSet.has(path.basename(f.fileName || f.filePath).toLowerCase().trim())
      );

      const thoughtLogsSnapshot = thoughtAccumulator ? [thoughtAccumulator.trim()] : undefined;
      const rawWithThoughts = thoughtAccumulator
        ? `<think>${thoughtAccumulator.trim()}</think>\n\n${rawOutput}`
        : rawOutput;

      emit({
        type: StreamEventType.RESULT,
        content: cleanAnswer,
        data: {
          mode: 'chat',
          thoughtLogsSnapshot,
          usage: executionMetrics?.tokens,
          sandbox: {
            containerName: harnessResult.containerName,
            harness: 'deepseek-harness',
            executed: true,
            durationMs: harnessResult.durationMs,
            exitCode: harnessResult.exitCode,
            metrics: executionMetrics,
          },
          artifacts: deliveryArtifacts.length > 0 ? deliveryArtifacts : undefined,
          answerStatus: 'committed',
          outboundFiles: filteredOutboundFiles.length > 0 ? filteredOutboundFiles : undefined,
          reminders: createdReminders.length > 0 ? createdReminders : undefined,
        },
      });

      // 持久化到会话历史（保持原始清晰的用户提问文本，严禁保存序列化的 JSON 数组）
      const session = await this.chatConversationService.persistConversation({
        sessionId,
        userContent: body.message,
        assistantContent: cleanAnswer,
        rawAssistantContent: rawWithThoughts,
        modelId: effectiveModel || body.modelId || 'default',
        thinkingEnabled: Boolean(body.config?.thinking || isThinkingRequested || thoughtAccumulator),
        usage: executionMetrics?.tokens,
        ownerUserId: effectiveUserId,
        clientMessageId: body.clientMessageId,
        clientAssistantMessageId: body.clientAssistantMessageId,
        files: body.files,
        executionTrace: {
          containerName: harnessResult.containerName,
          harness: 'deepseek-harness',
          executed: true,
          durationMs: harnessResult.durationMs,
          exitCode: harnessResult.exitCode,
          metrics: executionMetrics,
          artifacts: deliveryArtifacts,
          outboundFiles: filteredOutboundFiles.length > 0 ? filteredOutboundFiles : undefined,
        },
      });

      emit(this.chatConversationService.buildSessionPatchEvent(sessionId, session));
      return true;
    } catch (err: any) {
      const errMsg = String(err?.message || '');
      this.logger.warn(
        `Failed to dispatch to user sandbox (${errMsg}).`
      );

      const isAbortedByUser = Boolean(abortSignal?.aborted || (controller?.signal?.aborted && !isTimedOut));
      if (isAbortedByUser) {
        return await handleUserAborted();
      }

      const classifiedError = classifyPersonalSandboxError({
        message: body.message,
        errMsg,
        errStatus: err?.status,
        recentHistory,
        sessionAttachedFiles,
      });

      if (classifiedError) {
        emit({
          type: StreamEventType.ERROR,
          content: classifiedError.friendlyError,
          data: classifiedError.eventData,
        });
        await this.persistFriendlyErrorToSession(
          sessionId,
          body,
          effectiveUserId,
          classifiedError.friendlyError,
          errMsg,
          emit,
          classifiedError.executionTrace
        );
        return true;
      }

      // 防御门禁：若当前属于文件生成/文档本地化任务，或执行已经开始并产生了过程状态，
      // 绝对不能降级到无沙箱文件系统的普通问答（标准问答无法落盘文件），应输出友好错误并保留状态供重试
      const hasStartedExecution = Boolean(turnStartTime && (thoughtAccumulator || deltaAccumulator || (errMsg && errMsg !== 'Sandbox not ready')));
      const isFileTask = sessionAttachedFiles.length > 0 || isArtifactGenerationRequest(body.message);

      if (hasStartedExecution || isFileTask) {
        const errorDetail = errMsg.includes('terminated')
          ? '底层连接中断（长时间任务处理中网络流重置）'
          : errMsg;
        const friendlyMsg = `⚠️ 个人沙箱在处理任务时连接异常中断（${errorDetail}）。工作区中的临时进度与断点已妥善保留，建议点击“重试”继续执行断点处理。`;
        emit({
          type: StreamEventType.ERROR,
          content: friendlyMsg,
          data: { code: 'SANDBOX_EXECUTION_INTERRUPTED', retryable: true },
        });
        await this.persistFriendlyErrorToSession(
          sessionId,
          body,
          effectiveUserId,
          friendlyMsg,
          errMsg,
          emit,
          { executed: true, error: errMsg }
        );
        return true;
      }

      // 仅当沙箱基础设施完全无法连接（容器未启动/Broker宕机），且尚未进入任何任务执行时，才降级到标准问答直连模式
      emit({
        type: StreamEventType.OBSERVATION,
        content: `⚠️ 沙箱连接遇到异常 (${errMsg})，正在自动无缝切换到云端模型直连模式...`,
      });
      return false;
    } finally {
      const execKey = sessionId ? `${effectiveUserId}:${sessionId}` : effectiveUserId;
      if (
        turnStartTime &&
        this.activeUserExecutions.get(execKey)?.startedAt === turnStartTime
      ) {
        this.activeUserExecutions.delete(execKey);
      }
    }
  }

  private async persistFriendlyErrorToSession(
    sessionId: string,
    body: ChatRequestDTO,
    effectiveUserId: string,
    friendlyError: string,
    rawError: string,
    emit: (event: StreamEvent) => void,
    executionTrace?: Record<string, unknown>
  ): Promise<void> {
    try {
      const failedSession = await this.chatConversationService.persistConversation({
        sessionId,
        userContent: body.message,
        assistantContent: friendlyError,
        rawAssistantContent: rawError,
        modelId: body.modelId || 'default',
        thinkingEnabled: Boolean(body.config?.thinking),
        ownerUserId: effectiveUserId,
        clientMessageId: body.clientMessageId,
        clientAssistantMessageId: body.clientAssistantMessageId,
        files: body.files,
        executionTrace: executionTrace || {
          executed: false,
          rawError,
        },
      });
      if (failedSession) {
        emit(this.chatConversationService.buildSessionPatchEvent(sessionId, failedSession));
      }
    } catch (persistError: any) {
      this.logger.warn(`Failed to persist friendly sandbox error: ${persistError?.message}`);
    }
  }

  private stripToolCallArtifacts(raw: string): string {
    return stripToolCallArtifacts(raw);
  }

  /**
   * 获取用户沙箱工作区中的文件物理路径
   */
  getWorkspaceFilePath(userId: string, fileName: string): string | null {
    const cleanName = path.basename(fileName);
    const userWorkspaceDir = this.getWorkspaceDir(userId);
    const primaryPath = path.join(userWorkspaceDir, cleanName);
    if (fs.existsSync(primaryPath)) {
      return primaryPath;
    }

    // 检查是否在用户知识库目录下
    const knowledgeCandidates = [
      path.join(userWorkspaceDir, '..', 'knowledge', cleanName),
      path.join(process.cwd(), 'data/users', userId, 'knowledge', cleanName),
      path.join('/workspace/data/users', userId, 'knowledge', cleanName),
    ];
    for (const cand of knowledgeCandidates) {
      if (fs.existsSync(cand)) return cand;
    }

    return null;
  }

  /**
   * 将沙箱工作区生成或提及的交付物（图片、Office 文档、PDF、压缩包等）转换为 Markdown 内联呈现或专属下载卡片
   */
  private embedWorkspaceDeliverablesAndImagesInAnswer(
    userId: string,
    text: string,
    outboundFiles: Array<{ filePath: string; fileName: string; comment?: string }>,
    sessionFiles: string[] = [],
    turnStartTime?: number,
    onArtifact?: (artifact: { type: string; name: string; downloadUrl: string; url?: string }) => void,
    metrics?: Record<string, unknown>
  ): string {
    return embedWorkspaceDeliverablesAndImagesInAnswer({
      userId,
      text,
      outboundFiles,
      sessionFiles,
      turnStartTime,
      embedDownloadCards: !onArtifact,
      onArtifact,
      metrics,
      getWorkspaceFilePath: (uid, fname) => this.getWorkspaceFilePath(uid, fname),
      onImageResolveError: (fname, err) => {
        this.logger.warn(`Failed to resolve workspace image ${fname}: ${err?.message || err}`);
      },
    });
  }

  private unwrapOuterMarkdownFence(content: string): string {
    return unwrapOuterMarkdownFence(content);
  }
}
