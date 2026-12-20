import { Injectable } from '@nestjs/common';
import axios from 'axios';
import { getBrowserWorkerUrl } from '../../../config/service-endpoints';
import {
  buildRuntimeAdapterRouteKey,
  ArtifactRef,
  RuntimeAdapter,
  SnapshotRef,
  RuntimeStepInvokeRequest,
  RuntimeStepInvokeResult,
} from './runtime-adapter.interface';
import {
  BROWSER_RUNTIME,
  BROWSER_SESSION_PREFERENCES,
  BROWSER_WORKER_ENDPOINTS,
} from '../step-runner/browser/browser-execution-constants';

interface LegacyBrowserExecuteStepRequest {
  executionId: string;
  runtimeSessionId: string;
  stepId: string;
  action: string;
  target?: string;
  args?: Record<string, unknown>;
}

interface LegacyBrowserExecuteStepResult {
  success: boolean;
  snapshotId?: string;
  output?: Record<string, unknown>;
  pageState?: {
    runtimeSessionId: string;
    pageUrl?: string;
    pageTitle?: string;
    pageFingerprint?: string;
    readyState?: string;
    observedAt?: string;
  };
  errorCode?: string;
  errorMessage?: string;
  shouldTakeover: boolean;
  takeoverReason?: string;
}

type JsonRecord = Record<string, unknown>;

interface BrowserSessionPreferencesPayload {
  mode?: 'interactive' | 'agent';
  enableCodegen?: boolean;
  headless?: boolean;
}

interface BrowserPageStateResponse {
  runtimeSessionId: string;
  pageUrl?: string;
  pageTitle?: string;
  pageFingerprint?: string;
  readyState?: string;
  observedAt?: string;
}

interface BrowserPageAssertionResponse {
  matched: boolean;
  pageState: BrowserPageStateResponse;
  details?: Record<string, unknown>;
}

@Injectable()
export class BrowserRuntimeAdapter implements RuntimeAdapter {
  readonly runtimeType = BROWSER_RUNTIME.TYPE;
  readonly routeKeys = [
    buildRuntimeAdapterRouteKey(BROWSER_RUNTIME.TYPE, BROWSER_RUNTIME.CAPABILITY_TYPE),
  ] as const;
  private readonly browserWorkerUrl = getBrowserWorkerUrl();

  supports(request: RuntimeStepInvokeRequest): boolean {
    return (
      request.runtimeType === BROWSER_RUNTIME.TYPE &&
      request.capabilityType === BROWSER_RUNTIME.CAPABILITY_TYPE
    );
  }

  private resolveSessionPreferences(
    _request?: RuntimeStepInvokeRequest
  ): BrowserSessionPreferencesPayload {
    return { ...BROWSER_SESSION_PREFERENCES };
  }

  private getInternalAuthHeaders(): Record<string, string> {
    const secret =
      process.env.INTERNAL_API_SHARED_SECRET ||
      process.env.INTERNAL_API_SECRET ||
      'ops_internal_shared_secret_change_me';
    return { 'x-internal-auth': secret };
  }

  async initializeSession(runtimeSessionId: string): Promise<void> {
    await axios.post<{ success: boolean; message: string }>(
      `${this.browserWorkerUrl}${BROWSER_WORKER_ENDPOINTS.INIT}`,
      {
        runtimeSessionId,
        sessionPreferences: this.resolveSessionPreferences(),
      },
      { headers: this.getInternalAuthHeaders() }
    );
  }

  async invokeStep(request: RuntimeStepInvokeRequest): Promise<RuntimeStepInvokeResult> {
    const payload: LegacyBrowserExecuteStepRequest & { captureProfile?: Record<string, unknown> } = {
      executionId: request.executionId,
      runtimeSessionId: request.runtimeSessionId || '',
      stepId: request.stepId,
      action: request.action,
      target: typeof request.input.target === 'string' ? request.input.target : undefined,
      args:
        request.input.args && typeof request.input.args === 'object'
          ? (request.input.args as Record<string, unknown>)
          : undefined,
      captureProfile:
        (request.input?.captureProfile as Record<string, unknown>) ||
        (request.input?.capture_profile as Record<string, unknown>) ||
        (request.metadata?.captureProfile as Record<string, unknown>) ||
        (request.metadata?.capture_profile as Record<string, unknown>) ||
        {
          schemaVersion: 'capture-profile/v1',
          profile: 'application',
          capture: { screenshot: true, html: true, snapshot: true, mainContent: false },
          limits: { htmlBytes: 1_000_000, contentChars: 30_000, tableCells: 500 },
        },
    };

    const response = await axios.post<LegacyBrowserExecuteStepResult>(
      `${this.browserWorkerUrl}${BROWSER_WORKER_ENDPOINTS.EXECUTE_STEP}`,
      payload,
      { headers: this.getInternalAuthHeaders() }
    );

    const legacyResult = response.data;
    const requiresTakeover = Boolean(legacyResult.shouldTakeover);
    const artifacts = this.extractArtifacts(legacyResult);
    const snapshot = this.extractSnapshot(legacyResult, artifacts);
    const outputData = (legacyResult.output?.data as Record<string, unknown>) || {};
    const text =
      (legacyResult.output?.text as string) ||
      (outputData?.text as string) ||
      (legacyResult as any).text ||
      null;

    return {
      success: legacyResult.success,
      status: requiresTakeover
        ? 'takeover_required'
        : legacyResult.success
          ? 'completed'
          : 'failed',
      output: {
        ...(legacyResult.output || {}),
        ...(text ? { text } : {}),
        pageUrl: legacyResult.pageState?.pageUrl || legacyResult.output?.pageUrl || null,
        pageTitle: legacyResult.pageState?.pageTitle || legacyResult.output?.pageTitle || null,
        pageFingerprint:
          legacyResult.pageState?.pageFingerprint || legacyResult.output?.pageFingerprint || null,
      },
      errorCode: legacyResult.errorCode,
      errorMessage: legacyResult.errorMessage,
      requiresTakeover,
      takeoverReason: legacyResult.takeoverReason,
      artifacts,
      snapshot: snapshot || null,
      rawResult: legacyResult as unknown as Record<string, unknown>,
    };
  }

  async inspectState(input: {
    runtimeSessionId: string;
    backend?: 'cli' | 'chrome-devtools' | 'playwright-sdk';
  }): Promise<BrowserPageStateResponse> {
    const response = await axios.post<BrowserPageStateResponse>(
      `${this.browserWorkerUrl}${BROWSER_WORKER_ENDPOINTS.INSPECT_STATE}`,
      {
        runtimeSessionId: input.runtimeSessionId,
        backend: input.backend || BROWSER_RUNTIME.DEFAULT_BACKEND,
      },
      { headers: this.getInternalAuthHeaders() }
    );
    return response.data;
  }

  async assertState(input: {
    runtimeSessionId: string;
    backend?: 'cli' | 'chrome-devtools' | 'playwright-sdk';
    pageUrl?: string;
    pageUrlIncludes?: string;
    pageTitle?: string;
    pageTitleIncludes?: string;
    pageFingerprint?: string;
    readyState?: string;
    selectorExists?: string;
    textIncludes?: string;
  }): Promise<BrowserPageAssertionResponse> {
    const response = await axios.post<BrowserPageAssertionResponse>(
      `${this.browserWorkerUrl}${BROWSER_WORKER_ENDPOINTS.ASSERT_STATE}`,
      {
        runtimeSessionId: input.runtimeSessionId,
        backend: input.backend || BROWSER_RUNTIME.DEFAULT_BACKEND,
        pageUrl: input.pageUrl,
        pageUrlIncludes: input.pageUrlIncludes,
        pageTitle: input.pageTitle,
        pageTitleIncludes: input.pageTitleIncludes,
        pageFingerprint: input.pageFingerprint,
        readyState: input.readyState,
        selectorExists: input.selectorExists,
        textIncludes: input.textIncludes,
      },
      { headers: this.getInternalAuthHeaders() }
    );
    return response.data;
  }

  private extractArtifacts(
    legacyResult: LegacyBrowserExecuteStepResult
  ): ArtifactRef[] | undefined {
    const output = this.readRecord(legacyResult.output);
    if (!output) {
      return undefined;
    }

    const snapshot = this.readRecord(output.snapshot);
    const data = this.readRecord(output.data);
    const pageState = legacyResult.pageState;
    const command = this.readString(output.command);
    const screenshotPath = this.readString(snapshot?.path, data?.path);
    const screenshotBase64 = this.readString(output.screenshot);
    const mimeType = this.inferArtifactMimeType(screenshotPath, screenshotBase64);
    const snapshotId = this.readString(snapshot?.id, legacyResult.snapshotId);

    if (!snapshotId && !screenshotPath && !screenshotBase64) {
      return undefined;
    }

    const artifact: ArtifactRef = {
      type: snapshotId ? 'snapshot' : 'browser_artifact',
      id: snapshotId || undefined,
      name: command || undefined,
      mimeType: mimeType || undefined,
      metadata: {
        ...(command ? { command } : {}),
        ...(screenshotPath
          ? { snapshotPath: screenshotPath, artifactPath: screenshotPath, path: screenshotPath }
          : {}),
        ...(screenshotBase64 ? { imageSrc: this.toDataImageUrl(screenshotBase64) } : {}),
        ...(pageState
          ? {
              pageUrl: pageState.pageUrl || null,
              pageTitle: pageState.pageTitle || null,
              pageFingerprint: pageState.pageFingerprint || null,
              readyState: pageState.readyState || null,
              observedAt: pageState.observedAt || null,
            }
          : {}),
      },
    };

    return [artifact];
  }

  private extractSnapshot(
    legacyResult: LegacyBrowserExecuteStepResult,
    artifacts?: ArtifactRef[]
  ): SnapshotRef | undefined {
    const output = this.readRecord(legacyResult.output);
    const snapshot = this.readRecord(output?.snapshot);
    const snapshotId = this.readString(snapshot?.id, legacyResult.snapshotId, artifacts?.[0]?.id);
    if (!snapshotId) {
      return undefined;
    }

    const snapshotPath = this.readString(snapshot?.path, this.readRecord(output?.data)?.path);
    return {
      id: snapshotId,
      type: 'browser',
      url: legacyResult.pageState?.pageUrl || undefined,
      metadata: {
        ...(snapshotPath ? { snapshotPath, artifactPath: snapshotPath, path: snapshotPath } : {}),
        ...(legacyResult.pageState
          ? {
              pageTitle: legacyResult.pageState.pageTitle || null,
              pageFingerprint: legacyResult.pageState.pageFingerprint || null,
              readyState: legacyResult.pageState.readyState || null,
              observedAt: legacyResult.pageState.observedAt || null,
            }
          : {}),
      },
    };
  }

  private readRecord(value: unknown): JsonRecord | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return undefined;
    }
    return value as JsonRecord;
  }

  private readString(...values: unknown[]): string | undefined {
    for (const value of values) {
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
    return undefined;
  }

  private inferArtifactMimeType(path?: string, screenshotBase64?: string): string | undefined {
    if (path && /\.png$/i.test(path)) {
      return 'image/png';
    }
    if (path && /\.jpe?g$/i.test(path)) {
      return 'image/jpeg';
    }
    if (path && /\.webp$/i.test(path)) {
      return 'image/webp';
    }
    if (path && /\.gif$/i.test(path)) {
      return 'image/gif';
    }
    if (path && /\.ya?ml$/i.test(path)) {
      return 'text/yaml';
    }
    if (screenshotBase64) {
      return 'image/png';
    }
    return undefined;
  }

  private toDataImageUrl(value: string): string {
    return value.startsWith('data:') ? value : `data:image/png;base64,${value}`;
  }
}
