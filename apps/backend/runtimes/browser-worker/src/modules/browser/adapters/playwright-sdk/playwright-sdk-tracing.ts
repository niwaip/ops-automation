import * as fs from 'fs/promises';
import * as path from 'path';
import type { BrowserContext } from 'playwright';
import type { ArtifactRefDto, BrowserStepTracingConfig } from '../../../../dto/worker.dto';

export interface ActiveStepTrace {
  mode: 'on' | 'on_failure';
  traceId: string;
  filePath: string;
  context: BrowserContext;
  startedAt: string;
}

export async function startStepTrace(input: {
  context: BrowserContext;
  artifactDir: string;
  executionId: string;
  stepId: string;
  config?: BrowserStepTracingConfig;
}): Promise<ActiveStepTrace | null> {
  const envMode = process.env.PLAYWRIGHT_SDK_TRACE_MODE?.trim();
  const mode = input.config?.mode ?? (envMode === 'on' || envMode === 'on_failure' ? envMode : 'off');
  if (mode === 'off') {
    return null;
  }

  const safeExec = sanitizeSegment(input.executionId || 'exec');
  const safeStep = sanitizeSegment(input.stepId || 'step');
  const traceId = `trace-${safeExec}-${safeStep}-${Date.now()}`;
  const traceDir = path.join(input.artifactDir, 'traces');
  const filePath = path.join(traceDir, `${traceId}.zip`);

  await fs.mkdir(traceDir, { recursive: true });
  await input.context.tracing.start({
    screenshots: input.config?.screenshots !== false,
    snapshots: input.config?.snapshots !== false,
    sources: false,
  });

  return {
    mode,
    traceId,
    filePath,
    context: input.context,
    startedAt: new Date().toISOString(),
  };
}

export async function finishStepTrace(
  activeTrace: ActiveStepTrace | null,
  stepSucceeded: boolean
): Promise<ArtifactRefDto | undefined> {
  if (!activeTrace) {
    return undefined;
  }

  const shouldPersist = activeTrace.mode === 'on' || (activeTrace.mode === 'on_failure' && !stepSucceeded);
  try {
    if (!shouldPersist) {
      await activeTrace.context.tracing.stop();
      return undefined;
    }

    await activeTrace.context.tracing.stop({ path: activeTrace.filePath });
    return {
      id: activeTrace.traceId,
      type: 'trace',
      mimeType: 'application/zip',
      metadata: {
        path: activeTrace.filePath,
        mode: activeTrace.mode,
        startedAt: activeTrace.startedAt,
      },
    };
  } catch {
    return undefined;
  }
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}
