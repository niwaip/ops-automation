import { ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { BrowserExecutionBackend, MCPCommand } from '../adapters/browser-execution.adapter';
import { BrowserExecutionBackendDto } from '../../../dto/worker.dto';
import { BrowserCommandService } from './browser-command.service';
import { BrowserSessionService } from './browser-session.service';
import { CodegenScriptParserService } from './codegen-script-parser.service';
import { BrowserSessionRegistry } from '../infrastructure/browser-session.registry';
import {
  TakeoverLockConflictError,
  TakeoverStateStore,
  TakeoverStateStoreProvider,
} from '../infrastructure/takeover-state.store';
import {
  ObservationSnapshot,
  ResumeAfterTakeoverRequest,
  ResumeAfterTakeoverResponse,
  StartTakeoverRequest,
  StartTakeoverResponse,
  StopTakeoverRequest,
  StopTakeoverResponse,
  TakeoverGateVerification,
  TakeoverSessionState,
} from '../domain/takeover.types';
import { RecorderService } from '../../recorder/recorder.service';
import { WorkerService } from '../../worker/worker.service';

@Injectable()
export class TakeoverOrchestratorService {
  private readonly logger = new Logger(TakeoverOrchestratorService.name);
  private readonly stateStore: TakeoverStateStore;

  constructor(
    private readonly browserSessionService: BrowserSessionService,
    private readonly browserCommandService: BrowserCommandService,
    private readonly recorderService: RecorderService,
    private readonly parser: CodegenScriptParserService,
    private readonly registry: BrowserSessionRegistry,
    private readonly workerService: WorkerService,
    @Optional() stateStoreProvider?: TakeoverStateStoreProvider
  ) {
    this.stateStore = (stateStoreProvider ?? new TakeoverStateStoreProvider()).store;
  }

  private async saveTakeoverSession(
    runtimeSessionId: string,
    state: TakeoverSessionState
  ): Promise<void> {
    await this.stateStore.set(runtimeSessionId, state);
  }

  async startTakeover(input: StartTakeoverRequest): Promise<StartTakeoverResponse> {
    const runtime = this.registry.get(input.runtimeSessionId);
    const worker = await this.workerService.getWorkerByRuntimeSessionId(input.runtimeSessionId);
    if (!runtime && !worker) {
      throw new NotFoundException('Runtime session not found');
    }

    await this.browserSessionService.freeze({
      runtimeSessionId: input.runtimeSessionId,
      backend: this.toBackendDto(input.backend),
      reason: input.reason ?? 'Takeover requested after failure',
    });

    const startUrl = runtime?.currentUrl || 'about:blank';
    const recording = await this.recorderService.startTakeoverRecording(input.runtimeSessionId, {
      startUrl,
      reuseExistingPage: true,
    });

    const sessionState: TakeoverSessionState = {
      takeoverSessionId: recording.sessionId,
      runtimeSessionId: input.runtimeSessionId,
      sessionId: input.sessionId,
      backend: input.backend,
      status: 'recording',
      startedAt: new Date().toISOString(),
      failedStepId: input.failedStepId,
      failedCommand: input.failedCommand,
      reason: input.reason,
    };
    await this.saveTakeoverSession(input.runtimeSessionId, sessionState);

    this.registry.patch(input.runtimeSessionId, {
      controlMode: 'HUMAN_CONTROL',
      takeoverStatus: 'recording',
      activeTakeoverSessionId: recording.sessionId,
      lastFailedStepId: input.failedStepId,
      lastFailureReason: input.failedCommand?.errorMessage ?? input.reason,
    });

    return {
      success: true,
      runtimeSessionId: input.runtimeSessionId,
      takeoverSessionId: recording.sessionId,
      status: 'recording',
      controlMode: 'HUMAN_CONTROL',
      endpoints: worker?.endpoints
        ? {
            novnc: worker.endpoints.novnc,
            cdp: worker.endpoints.cdp,
          }
        : runtime?.endpoints,
      startedAt: sessionState.startedAt,
    };
  }

  async stopTakeover(input: StopTakeoverRequest): Promise<StopTakeoverResponse> {
    const takeoverSession = await this.getRequiredTakeoverSession(
      input.runtimeSessionId,
      input.takeoverSessionId
    );
    const stopped = await this.recorderService.stopTakeoverRecording(input.runtimeSessionId);
    const patchSteps = this.parser.parse(stopped.rawScript, {
      backend: takeoverSession.backend,
      source: 'manual_takeover',
      runtimeSessionId: input.runtimeSessionId,
    });
    const observation = await this.captureObservation(
      input.runtimeSessionId,
      takeoverSession.backend as BrowserExecutionBackend
    );
    const patchScript = {
      rawScript: stopped.rawScript,
      lineCount: stopped.rawScript ? stopped.rawScript.split('\n').length : 0,
      parserVersion: 'v1',
      recordedAt: stopped.recordedAt,
    };

    const nextState: TakeoverSessionState = {
      ...takeoverSession,
      status: 'ready_to_resume',
      stoppedAt: new Date().toISOString(),
      patchScript,
      patchSteps,
      observation,
    };
    await this.saveTakeoverSession(input.runtimeSessionId, nextState);

    this.registry.patch(input.runtimeSessionId, {
      takeoverStatus: 'ready_to_resume',
      lastObservationAt: observation.timestamp,
    });

    return {
      success: true,
      runtimeSessionId: input.runtimeSessionId,
      takeoverSessionId: input.takeoverSessionId,
      status: 'ready_to_resume',
      patchScript,
      patchSteps,
      observation,
    };
  }

  async resumeTakeover(input: ResumeAfterTakeoverRequest): Promise<ResumeAfterTakeoverResponse> {
    try {
      return await this.stateStore.withLock(input.runtimeSessionId, 30_000, async () => {
        const takeoverSession = input.takeoverSessionId
          ? await this.getRequiredTakeoverSession(input.runtimeSessionId, input.takeoverSessionId)
          : await this.stateStore.get(input.runtimeSessionId);

        if (takeoverSession?.status === 'completed') {
          return {
            success: true,
            runtimeSessionId: input.runtimeSessionId,
            status: 'completed',
            results: [],
          };
        }

        if (input.verifyCleared && !input.verifyCleared.force) {
          const gateCheck = await this.checkGateCleared(
            input.runtimeSessionId,
            input.backend as BrowserExecutionBackend,
            input.verifyCleared
          );
          if (!gateCheck.cleared) {
            this.registry.patch(input.runtimeSessionId, {
              controlMode: 'HUMAN_CONTROL',
              takeoverStatus: 'ready_to_resume',
            });
            return {
              success: false,
              runtimeSessionId: input.runtimeSessionId,
              status: 'gate_still_active',
              results: [],
              gateActive: true,
              gateMessage: gateCheck.message,
            };
          }
        }

        this.registry.patch(input.runtimeSessionId, {
          controlMode: 'AGENT_RUNNING',
          takeoverStatus: 'resuming',
        });

        await this.browserSessionService.resume({
          runtimeSessionId: input.runtimeSessionId,
          backend: this.toBackendDto(input.backend),
        });

        const execution = await this.browserCommandService.executeCommands(input.resumeCommands, {
          runtimeSessionId: input.runtimeSessionId,
          backend: input.backend,
          includeSteps: true,
        });

        const status = execution.success ? 'completed' : 'error';
        this.registry.patch(input.runtimeSessionId, {
          takeoverStatus: status,
        });

        if (takeoverSession) {
          await this.saveTakeoverSession(input.runtimeSessionId, {
            ...takeoverSession,
            status,
            strategy: input.strategy,
            resumeCommands: input.resumeCommands,
          });
        }

        return {
          success: execution.success,
          runtimeSessionId: input.runtimeSessionId,
          status,
          results: execution.results as Array<Record<string, unknown>>,
          generatedSteps: execution.steps,
        };
      });
    } catch (error) {
      if (error instanceof TakeoverLockConflictError) {
        throw new ConflictException(error.message);
      }
      throw error;
    }
  }

  private async checkGateCleared(
    runtimeSessionId: string,
    backend: BrowserExecutionBackend,
    verify: TakeoverGateVerification
  ): Promise<{ cleared: boolean; message: string }> {
    const selector = verify.selector?.trim();
    const method = verify.method || (selector ? 'textContent' : 'innerText');
    const expectedValue = (verify.expectedValue || '').trim().toLowerCase();

    try {
      if (selector) {
        const readResult = await this.browserCommandService.executeCommands(
          [
            {
              tool: 'read_page',
              params: {
                selector,
                method,
                ...(verify.attribute ? { attribute: verify.attribute } : {}),
                max_length: method === 'attribute' || method === 'visible' ? 128 : 4000,
              },
              description: 'Verify manual intervention gate is cleared before resume',
            },
          ] satisfies MCPCommand[],
          { runtimeSessionId, backend, includeSteps: false }
        );
        const signalText = this.extractReadTextFromResult(readResult.results[0]).trim().toLowerCase();
        if (signalText) {
          if (expectedValue && signalText === expectedValue) {
            return {
              cleared: false,
              message: `检测到人工介入信号仍未解除（${selector}=${signalText}），请完成处理后再继续或选择强制继续`,
            };
          }
          if (!expectedValue && method === 'visible' && signalText === 'true') {
            return {
              cleared: false,
              message: `检测到人工介入元素仍处于可见状态（${selector}），请完成处理后再继续或选择强制继续`,
            };
          }
          return { cleared: true, message: '' };
        }
      }

      if (verify.pattern?.trim()) {
        const bodyResult = await this.browserCommandService.executeCommands(
          [
            {
              tool: 'get_text',
              params: { max_length: 4000 },
              description: 'Check fallback text for active manual intervention gate',
            },
          ] satisfies MCPCommand[],
          { runtimeSessionId, backend, includeSteps: false }
        );
        const bodyText = this.extractReadTextFromResult(bodyResult.results[0]);
        let regex: RegExp;
        try {
          regex = new RegExp(verify.pattern.trim(), 'i');
        } catch {
          regex = new RegExp(verify.pattern.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        }
        if (bodyText && regex.test(bodyText)) {
          return {
            cleared: false,
            message: '检测到页面仍存在人工介入/验证提示，请完成操作后再继续或选择强制继续',
          };
        }
      }

      return { cleared: true, message: '' };
    } catch (error) {
      this.logger.warn(
        `verifyCleared check failed, proceeding cautiously: ${error instanceof Error ? error.message : 'unknown error'}`
      );
      return { cleared: true, message: '' };
    }
  }

  private extractReadTextFromResult(result: unknown): string {
    if (!result || typeof result !== 'object') {
      return '';
    }
    const rec = result as { data?: { text?: unknown }; text?: unknown; stdout?: unknown };
    if (typeof rec.data?.text === 'string') {
      return rec.data.text;
    }
    if (typeof rec.text === 'string') {
      return rec.text;
    }
    if (typeof rec.stdout === 'string') {
      return rec.stdout;
    }
    return '';
  }

  async getTakeoverState(runtimeSessionId: string): Promise<{
    runtimeSessionId: string;
    runtime?: ReturnType<BrowserSessionRegistry['get']>;
    takeover?: TakeoverSessionState;
  }> {
    return {
      runtimeSessionId,
      runtime: this.registry.get(runtimeSessionId),
      takeover: await this.stateStore.get(runtimeSessionId),
    };
  }

  private async getRequiredTakeoverSession(
    runtimeSessionId: string,
    takeoverSessionId: string
  ): Promise<TakeoverSessionState> {
    const session = await this.stateStore.get(runtimeSessionId);
    if (!session || session.takeoverSessionId !== takeoverSessionId) {
      throw new NotFoundException('Takeover session not found');
    }
    return session;
  }

  private async captureObservation(
    runtimeSessionId: string,
    backend: BrowserExecutionBackend
  ): Promise<ObservationSnapshot> {
    const pageState = await this.browserCommandService.inspectState({
      runtimeSessionId,
      backend: this.toBackendDto(backend),
    });
    const execution = await this.browserCommandService.executeCommands(
      [
        { tool: 'snapshot', params: {}, description: 'Capture page snapshot after takeover' },
        {
          tool: 'get_text',
          params: { max_length: 4000 },
          description: 'Read visible page text after takeover',
        },
      ] satisfies MCPCommand[],
      {
        runtimeSessionId,
        backend,
        includeArtifacts: true,
        includeSteps: false,
      }
    );

    const snapshotResult = execution.results.find((item) => item?.command === 'snapshot') as
      | { snapshot?: { path?: string }; data?: { path?: string } }
      | undefined;
    const textResult = execution.results.find(
      (item) => item?.command === 'get_text' || item?.command === 'read_page'
    ) as { data?: { text?: string }; text?: string } | undefined;

    return {
      currentPageUrl: pageState.pageUrl,
      title: pageState.pageTitle,
      text: textResult?.data?.text || textResult?.text,
      snapshotPath: snapshotResult?.snapshot?.path || snapshotResult?.data?.path,
      timestamp: new Date().toISOString(),
    };
  }

  private toBackendDto(
    backend: BrowserExecutionBackend | 'cli' | 'chrome-devtools' | 'playwright-sdk'
  ): BrowserExecutionBackendDto {
    if (backend === 'chrome-devtools') {
      return BrowserExecutionBackendDto.CHROME_DEVTOOLS;
    }
    if (backend === 'playwright-sdk') {
      return BrowserExecutionBackendDto.PLAYWRIGHT_SDK;
    }
    return BrowserExecutionBackendDto.CLI;
  }
}
