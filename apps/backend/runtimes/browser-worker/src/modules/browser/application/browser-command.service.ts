import { Injectable } from '@nestjs/common';
import {
  AssertBrowserStateDto,
  BrowserPageAssertionResultDto,
  BrowserPageStateDto,
  BrowserControlStateDto,
  ExecuteStepDto,
  ExecuteStepResultDto,
  FreezeBrowserSessionDto,
  InspectBrowserStateDto,
  ResumeBrowserSessionDto,
} from '../../../dto/worker.dto';
import {
  BrowserExecutionAdapter,
  BrowserExecutionBackend,
  MCPCommand,
  resolveDefaultBrowserBackend,
} from '../adapters/browser-execution.adapter';
import { ChromeDevtoolsCliAdapter } from '../adapters/chrome-devtools-cli.adapter';
import { PlaywrightCliAdapter } from '../adapters/playwright-cli.adapter';
import { PlaywrightSdkAdapter } from '../adapters/playwright-sdk';
import { BrowserActionStep } from '../domain/browser-step.types';
import { BrowserStepService } from './browser-step.service';

@Injectable()
export class BrowserCommandService {
  private readonly adapters: Map<BrowserExecutionBackend, BrowserExecutionAdapter>;

  constructor(
    private readonly playwrightCliAdapter: PlaywrightCliAdapter,
    private readonly chromeDevtoolsCliAdapter: ChromeDevtoolsCliAdapter,
    private readonly browserStepService: BrowserStepService,
    private readonly playwrightSdkAdapter: PlaywrightSdkAdapter
  ) {
    this.adapters = new Map<BrowserExecutionBackend, BrowserExecutionAdapter>([
      ['cli', this.playwrightCliAdapter],
      ['playwright-sdk', this.playwrightSdkAdapter],
      ['chrome-devtools', this.chromeDevtoolsCliAdapter],
    ]);
  }

  async executeCommands(
    commands: MCPCommand[],
    options?: {
      backend?: BrowserExecutionBackend;
      runtimeSessionId?: string;
      includeArtifacts?: boolean;
      includeSteps?: boolean;
    }
  ): Promise<{ success: boolean; results: any[]; message?: string; steps?: BrowserActionStep[] }> {
    const backend = options?.backend || resolveDefaultBrowserBackend();
    const adapter = this.getAdapter(backend);
    const adapterOptions = {
      runtimeSessionId: options?.runtimeSessionId,
      includeArtifacts: options?.includeArtifacts,
      includeSteps: options?.includeSteps,
    };
    const execution = await adapter.executeCommands(commands, adapterOptions);
    const steps =
      options?.includeSteps === false
        ? undefined
        : await this.browserStepService.buildSteps(
            commands,
            execution.results as Array<Record<string, unknown>>,
            backend,
            adapter,
            adapterOptions
          );
    return {
      ...execution,
      steps,
    };
  }

  async executeStep(dto: ExecuteStepDto, signal?: AbortSignal): Promise<ExecuteStepResultDto> {
    return this.getAdapter(
      (dto.backend || resolveDefaultBrowserBackend()) as BrowserExecutionBackend
    ).executeStep(dto, signal);
  }

  async cancel(
    runtimeSessionId: string,
    backend?: BrowserExecutionBackend,
    reason?: string
  ): Promise<void> {
    const targetBackend = backend || resolveDefaultBrowserBackend();
    const adapter = this.getAdapter(targetBackend);
    if (adapter.cancel) {
      await adapter.cancel(runtimeSessionId, reason);
      return;
    }
    await adapter.resetBrowser({ runtimeSessionId });
  }

  async inspectState(dto: InspectBrowserStateDto): Promise<BrowserPageStateDto> {
    return this.getAdapter(
      (dto.backend || resolveDefaultBrowserBackend()) as BrowserExecutionBackend
    ).inspectState(dto);
  }

  async assertState(dto: AssertBrowserStateDto): Promise<BrowserPageAssertionResultDto> {
    return this.getAdapter(
      (dto.backend || resolveDefaultBrowserBackend()) as BrowserExecutionBackend
    ).assertState(dto);
  }

  async freeze(dto: FreezeBrowserSessionDto): Promise<BrowserControlStateDto> {
    return this.getAdapter(
      (dto.backend || resolveDefaultBrowserBackend()) as BrowserExecutionBackend
    ).freeze(dto);
  }

  async resume(dto: ResumeBrowserSessionDto): Promise<BrowserControlStateDto> {
    return this.getAdapter(
      (dto.backend || resolveDefaultBrowserBackend()) as BrowserExecutionBackend
    ).resume(dto);
  }

  getAdapters(): BrowserExecutionAdapter[] {
    return [...this.adapters.values()];
  }

  private getAdapter(backend: BrowserExecutionBackend): BrowserExecutionAdapter {
    const adapter = this.adapters.get(backend);
    if (!adapter) {
      throw new Error(`Browser execution backend not registered: ${backend}`);
    }
    return adapter;
  }
}
