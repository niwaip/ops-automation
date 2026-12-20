import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { getAuthServiceUrl } from '../../../config/service-endpoints';
import {
  createChildTraceparent,
  generateW3cTraceparent,
  parseTraceparent,
} from '../../../common/interceptors/trace.interceptor';
import { OutputNormalizerService } from '../plan-runtime/output-normalizer.service';
import {
  ArtifactRef,
  SnapshotRef,
  buildRuntimeAdapterRouteKey,
  RuntimeAdapter,
  RuntimeStepInvokeRequest,
  RuntimeStepInvokeResult,
} from './runtime-adapter.interface';

interface LLMUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
}

interface CapabilityRuntimeExecuteResult {
  releaseId: string;
  capabilityId: string;
  capabilityVersion?: string | null;
  publishedSkillId: string;
  runtime: string;
  status?: 'completed' | 'failed' | 'blocked' | 'waiting' | 'takeover_required';
  fn?: string;
  taskQueue?: string;
  success: boolean;
  output?: Record<string, unknown> | null;
  result?: Record<string, unknown> | null;
  usage?: LLMUsage;
  retryable?: boolean;
  requiresTakeover?: boolean;
  takeoverReason?: string | null;
  logs: string[];
  error?: string | null;
}

interface RuntimeArtifactRecord {
  command?: unknown;
  status?: unknown;
  snapshot?: {
    id?: unknown;
    path?: unknown;
  } | null;
  artifact?: {
    path?: unknown;
  } | null;
}

@Injectable()
export class CapabilityRuntimeAdapter implements RuntimeAdapter {
  private readonly logger = new Logger(CapabilityRuntimeAdapter.name);
  readonly runtimeType = 'custom' as const;
  readonly routeKeys = [buildRuntimeAdapterRouteKey('custom', 'skill.runtime')] as const;
  private readonly authServiceUrl = getAuthServiceUrl();

  constructor(private readonly outputNormalizer: OutputNormalizerService) {}

  supports(request: RuntimeStepInvokeRequest): boolean {
    return request.capabilityType === 'skill.runtime';
  }

  async invokeStep(request: RuntimeStepInvokeRequest): Promise<RuntimeStepInvokeResult> {
    let response;
    try {
      const internalSecret =
        process.env.INTERNAL_API_SHARED_SECRET || process.env.INTERNAL_API_SECRET;
      const tracedUserId = request.traceContext?.userId;

      const headers: Record<string, string> = {};
      if (internalSecret && tracedUserId) {
        headers['x-internal-auth'] = internalSecret;
        headers['x-user-id'] = tracedUserId;
      }

      if (request.traceContext?.traceparent) {
        headers['traceparent'] = createChildTraceparent(request.traceContext.traceparent);
        const childTraceId = parseTraceparent(headers['traceparent']) || request.traceContext.traceId;
        if (childTraceId) {
          headers['x-trace-id'] = childTraceId;
        }
      } else if (request.traceContext?.traceId) {
        headers['traceparent'] = generateW3cTraceparent(request.traceContext.traceId);
        headers['x-trace-id'] = request.traceContext.traceId;
      }

      if (request.traceContext?.tracestate) {
        headers['tracestate'] = request.traceContext.tracestate;
      }

      const requestConfig = {
        timeout: 300_000,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
      const captureProfile =
        (request.input?.captureProfile as Record<string, unknown>) ||
        (request.input?.capture_profile as Record<string, unknown>) ||
        (request.metadata?.captureProfile as Record<string, unknown>) ||
        (request.metadata?.capture_profile as Record<string, unknown>) ||
        {
          schemaVersion: 'capture-profile/v1',
          profile: 'application',
          capture: { screenshot: true, html: true, snapshot: true, mainContent: false },
          limits: { htmlBytes: 1_000_000, contentChars: 30_000, tableCells: 500 },
        };
      const metadata = {
        ...(request.metadata || {}),
        captureProfile,
      };
      response = await axios.post<CapabilityRuntimeExecuteResult>(
        `${this.authServiceUrl}/capabilities/runtime/execute`,
        {
          capabilityId: request.publishedSkillId || request.skillId,
          capabilityVersion:
            typeof request.metadata?.capabilityVersion === 'string'
              ? request.metadata.capabilityVersion
              : undefined,
          executionId: request.executionId,
          stepId: request.stepId,
          runtimeSessionId: request.runtimeSessionId || undefined,
          phaseKey:
            typeof request.metadata?.phaseKey === 'string' ? request.metadata.phaseKey : undefined,
          input: request.input,
          metadata,
        },
        requestConfig
      );
    } catch (err: any) {
      const errMsg =
        err?.response?.data?.message ||
        err?.response?.data?.errorMessage ||
        err?.response?.data?.error ||
        err?.message ||
        'Capability runtime call failed';
      const status = err?.response?.status;
      const isPayloadTooLarge =
        status === 413 ||
        err?.type === 'entity.too.large' ||
        String(errMsg).toLowerCase().includes('request entity too large');

      return {
        success: false,
        status: 'failed',
        errorCode: isPayloadTooLarge ? 'CAPABILITY_PAYLOAD_TOO_LARGE' : 'CAPABILITY_RUNTIME_FAILED',
        errorMessage: errMsg,
        retryable: isPayloadTooLarge ? false : (status ? status >= 500 : false),
      };
    }

    const runtimeResult = response.data;
    const output = this.outputNormalizer.normalize(
      runtimeResult.output || runtimeResult.result || undefined
    );
    const artifacts = this.extractArtifacts(runtimeResult);
    const snapshot = this.extractSnapshot(artifacts);
    const rawOutput = (runtimeResult.output || runtimeResult.result) as Record<string, unknown> | undefined;
    const businessData = (rawOutput?.businessData || (runtimeResult as any)?.businessData) as Record<string, unknown> | undefined;
    const executionRecord = (rawOutput?.execution || (runtimeResult as any)?.execution) as Record<string, unknown> | undefined;

    const requiresTakeover =
      runtimeResult.requiresTakeover === true ||
      runtimeResult.status === 'takeover_required' ||
      executionRecord?.status === 'waiting_takeover' ||
      businessData?.requiresTakeover === true ||
      businessData?.status === 'takeover_required';
    const takeoverReason =
      runtimeResult.takeoverReason ||
      (typeof businessData?.takeoverReason === 'string' ? businessData.takeoverReason : undefined) ||
      (typeof rawOutput?.takeoverReason === 'string' ? rawOutput.takeoverReason : undefined) ||
      undefined;
    const status = requiresTakeover
      ? 'takeover_required'
      : runtimeResult.status === 'waiting'
        ? 'waiting'
        : runtimeResult.status === 'blocked'
          ? 'blocked'
          : runtimeResult.success
            ? 'completed'
            : 'failed';

    return {
      success: runtimeResult.success,
      status,
      output: output || undefined,
      artifacts,
      snapshot,
      errorCode: runtimeResult.success ? undefined : 'CAPABILITY_RUNTIME_FAILED',
      errorMessage: runtimeResult.error || undefined,
      retryable: runtimeResult.retryable,
      requiresTakeover,
      takeoverReason: runtimeResult.takeoverReason || undefined,
      rawResult: runtimeResult as unknown as Record<string, unknown>,
    };
  }

  // Output alias/normalization (searchResults synthesis + businessData
  // surfacing) moved to OutputNormalizerService — the single authority.

  private extractArtifacts(
    runtimeResult: CapabilityRuntimeExecuteResult
  ): ArtifactRef[] | undefined {
    const output = runtimeResult.output || runtimeResult.result;
    if (!output || typeof output !== 'object') {
      return undefined;
    }

    const artifacts: ArtifactRef[] = [];

    const outputRecord = output as Record<string, unknown>;
    const browserRunOutput = outputRecord.browserRunOutput;
    const browserArtifacts =
      browserRunOutput && typeof browserRunOutput === 'object' && !Array.isArray(browserRunOutput)
        ? (browserRunOutput as Record<string, unknown>).artifacts
        : undefined;
    const resultRecord =
      outputRecord.result && typeof outputRecord.result === 'object' && !Array.isArray(outputRecord.result)
        ? (outputRecord.result as Record<string, unknown>)
        : undefined;
    const businessDataRecord =
      resultRecord?.businessData && typeof resultRecord.businessData === 'object' && !Array.isArray(resultRecord.businessData)
        ? (resultRecord.businessData as Record<string, unknown>)
        : outputRecord.businessData && typeof outputRecord.businessData === 'object' && !Array.isArray(outputRecord.businessData)
          ? (outputRecord.businessData as Record<string, unknown>)
          : undefined;

    const directArtifacts = Array.isArray(outputRecord.artifacts)
      ? (outputRecord.artifacts as ArtifactRef[])
      : Array.isArray(browserArtifacts)
        ? (browserArtifacts as ArtifactRef[])
        : Array.isArray(resultRecord?.artifacts)
          ? (resultRecord.artifacts as ArtifactRef[])
          : Array.isArray(businessDataRecord?.artifacts)
            ? (businessDataRecord.artifacts as ArtifactRef[])
            : outputRecord.artifact
              ? [outputRecord.artifact as ArtifactRef]
              : [];

    for (const rawArt of directArtifacts) {
      if (!rawArt || typeof rawArt !== 'object') continue;
      const art = rawArt as Record<string, any>;
      const resolvedUrl = art.url || art.downloadUrl || art.storageUri || art.path;
      if (resolvedUrl || art.id) {
        artifacts.push({
          ...art,
          url: resolvedUrl,
          name: art.name || art.filename || 'output_artifact',
        } as ArtifactRef);
      }
    }
    const phaseResults = Array.isArray((output as Record<string, unknown>).phaseResults)
      ? ((output as Record<string, unknown>).phaseResults as Array<Record<string, unknown>>)
      : Array.isArray(businessDataRecord?.phaseResults)
        ? (businessDataRecord.phaseResults as Array<Record<string, unknown>>)
        : Array.isArray(resultRecord?.phaseResults)
          ? (resultRecord.phaseResults as Array<Record<string, unknown>>)
          : [];

    for (const phaseResult of phaseResults) {
      const phaseOutput = phaseResult?.result;
      if (!phaseOutput || typeof phaseOutput !== 'object') {
        continue;
      }

      const runtimeArtifacts = Array.isArray((phaseOutput as Record<string, unknown>).artifacts)
        ? ((phaseOutput as Record<string, unknown>).artifacts as RuntimeArtifactRecord[])
        : [];

      runtimeArtifacts.forEach((artifact, index) => {
        const snapshotId =
          typeof artifact.snapshot?.id === 'string' ? artifact.snapshot.id : undefined;
        const snapshotPath =
          typeof artifact.snapshot?.path === 'string' ? artifact.snapshot.path : undefined;
        const artifactPath =
          typeof artifact.artifact?.path === 'string' ? artifact.artifact.path : undefined;
        const command = typeof artifact.command === 'string' ? artifact.command : undefined;
        const status = typeof artifact.status === 'string' ? artifact.status : undefined;

        if (!snapshotId && !snapshotPath && !artifactPath) {
          return;
        }

        const resolvedPath = artifactPath || snapshotPath;
        const resolvedFileName = resolvedPath
          ? resolvedPath.split('/').filter(Boolean).pop()
          : undefined;
        const resolvedUrl = resolvedFileName
          ? `/api/browser-runtime/artifacts/${encodeURIComponent(resolvedFileName)}`
          : undefined;
        const resolvedMimeType = resolvedFileName
          ? /\.png$/i.test(resolvedFileName)
            ? 'image/png'
            : /\.jpe?g$/i.test(resolvedFileName)
              ? 'image/jpeg'
              : /\.webp$/i.test(resolvedFileName)
                ? 'image/webp'
                : undefined
          : undefined;

        artifacts.push({
          type: snapshotId ? 'snapshot' : 'browser_artifact',
          id: snapshotId,
          name: command ? `${command}-${index + 1}` : resolvedFileName,
          ...(resolvedPath ? { path: resolvedPath } : {}),
          ...(resolvedUrl ? { url: resolvedUrl } : {}),
          ...(resolvedMimeType ? { mimeType: resolvedMimeType } : {}),
          metadata: {
            ...(command ? { command } : {}),
            ...(status ? { status } : {}),
            ...(snapshotPath ? { snapshotPath } : {}),
            ...(artifactPath ? { artifactPath } : {}),
          },
        });
      });
    }

    if (artifacts.length === 0) {
      const directUrl =
        (typeof outputRecord.downloadUrl === 'string' && outputRecord.downloadUrl) ||
        (typeof outputRecord.url === 'string' && outputRecord.url) ||
        (typeof resultRecord?.downloadUrl === 'string' && resultRecord.downloadUrl) ||
        (typeof resultRecord?.url === 'string' && resultRecord.url) ||
        (typeof businessDataRecord?.downloadUrl === 'string' && businessDataRecord.downloadUrl) ||
        (typeof businessDataRecord?.url === 'string' && businessDataRecord.url);
      if (directUrl) {
        artifacts.push({
          type: (outputRecord.type || resultRecord?.type || 'file') as string,
          url: directUrl,
          name: (outputRecord.filename || outputRecord.name || resultRecord?.filename || resultRecord?.name || 'output_artifact') as string,
          mimeType: (outputRecord.mimeType || resultRecord?.mimeType) as string,
          sizeBytes:
            typeof outputRecord.sizeBytes === 'number'
              ? outputRecord.sizeBytes
              : typeof resultRecord?.sizeBytes === 'number'
                ? resultRecord.sizeBytes
                : undefined,
        });
      }
    }

    return artifacts.length > 0 ? artifacts : undefined;
  }

  private extractSnapshot(artifacts?: ArtifactRef[]): SnapshotRef | null | undefined {
    if (!Array.isArray(artifacts) || artifacts.length === 0) {
      return undefined;
    }

    const lastSnapshotArtifact = [...artifacts].reverse().find((artifact) => artifact.id);
    if (!lastSnapshotArtifact?.id) {
      return undefined;
    }

    return {
      id: lastSnapshotArtifact.id,
      type: 'browser',
      metadata: lastSnapshotArtifact.metadata,
    };
  }
}
