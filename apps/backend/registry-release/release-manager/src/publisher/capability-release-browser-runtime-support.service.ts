import { Injectable, Optional } from '@nestjs/common';
import * as vm from 'vm';
import axios from 'axios';
import { BrowserRecordingRuntimeStep } from '../compiler/browser-recording-runtime.types';
import { CapabilityReleaseBrowserSessionBrokerService } from './capability-release-browser-session-broker.service';

type BrowserBranchEvaluationResult = {
  outcome: 'continue' | 'stop' | 'takeover';
  message?: string;
  error?: string;
  takeover?: boolean;
  takeoverReason?: string;
};

@Injectable()
export class CapabilityReleaseBrowserRuntimeSupportService {
  constructor(
    @Optional()
    private readonly browserSessionBroker?: CapabilityReleaseBrowserSessionBrokerService
  ) {}

  reportApproveThresholdDebug(
    _hypothesisId: 'A' | 'B' | 'C' | 'D' | 'E',
    _msg: string,
    _data: Record<string, unknown>,
    _runId = 'pre-fix'
  ): void {}

  extractBrowserStepText(output?: Record<string, unknown>): string {
    const rawValue =
      (typeof output?.text === 'string' && output.text) ||
      (typeof output?.stdout === 'string' && output.stdout) ||
      '';
    const trimmed = rawValue.trim();
    if (!trimmed) {
      return '';
    }

    const resultBlockMatch = trimmed.match(/### Result\s*\n([\s\S]*?)\n### Ran Playwright code/);
    const candidate = resultBlockMatch?.[1]?.trim() || trimmed;
    if (candidate.startsWith('"') && candidate.endsWith('"')) {
      try {
        const parsed = JSON.parse(candidate);
        if (typeof parsed === 'string') {
          return parsed.trim();
        }
      } catch {
        return candidate.slice(1, -1).trim();
      }
    }
    return candidate;
  }

  extractLoopPageSignalValue(output: unknown, key: string): unknown {
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      return undefined;
    }
    const keyParts = trimmedKey
      .split('.')
      .map((part) => part.trim())
      .filter(Boolean);
    let current: unknown = output;
    for (const part of keyParts) {
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        current = undefined;
        break;
      }
      current = (current as Record<string, unknown>)[part];
    }
    return current;
  }

  private static readonly FORBIDDEN_CONDITION_IDENTIFIERS =
    /\b(process|global|globalThis|require|module|exports|import|eval|Function|constructor|__proto__|prototype|Reflect|Proxy|fetch|setTimeout|setInterval|Buffer|child_process)\b/;

  private isSafeConditionExpression(expr: string): boolean {
    const stripped = expr
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
      .replace(/`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '');
    return !CapabilityReleaseBrowserRuntimeSupportService.FORBIDDEN_CONDITION_IDENTIFIERS.test(
      stripped
    );
  }

  private runConditionInSandbox(code: string, inputJson: string): unknown {
    const sandbox = Object.create(null) as Record<string, unknown>;
    sandbox.__inputJson = inputJson;
    const context = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    });
    return vm.runInContext(code, context, { timeout: 50 });
  }

  evaluateLoopStopCondition(conditionFn: string, value: unknown): boolean {
    try {
      if (!this.isSafeConditionExpression(conditionFn)) {
        throw new Error('Unsafe identifier in loop stop condition');
      }
      const serialized = JSON.stringify(value ?? null);
      return Boolean(
        this.runConditionInSandbox(
          `(function() { "use strict"; const value = JSON.parse(__inputJson); const fn = (value) => ${conditionFn}; return Boolean(fn(value)); })()`,
          serialized
        )
      );
    } catch {
      if (typeof value === 'number') {
        return value === 0;
      }
      if (typeof value === 'string') {
        return value.trim().length === 0;
      }
      return value === false || value == null;
    }
  }

  evaluateBrowserBranchStep(
    step: Pick<BrowserRecordingRuntimeStep, 'branch'>,
    variables: Record<string, unknown>
  ): BrowserBranchEvaluationResult {
    const branch = step.branch;
    if (!branch?.conditionFn) {
      return {
        outcome: 'stop',
        error: 'branch step missing conditionFn',
      };
    }

    try {
      if (!this.isSafeConditionExpression(branch.conditionFn)) {
        return {
          outcome: 'stop',
          error: '执行条件表达式被拒绝: 包含不安全标识符',
        };
      }
      const serialized = JSON.stringify(variables ?? {});
      const matched = Boolean(
        this.runConditionInSandbox(
          `(function() { "use strict"; const ctx = JSON.parse(__inputJson); const fn = (${branch.conditionFn}); if (typeof fn !== "function") { return false; } return Boolean(fn(ctx)); })()`,
          serialized
        )
      );
      const outcome = matched ? branch.onMatch : branch.onMismatch;

      if (outcome === 'continue') {
        return {
          outcome: 'continue',
          message: matched ? '条件成立，继续执行' : '条件不成立，但配置为继续执行',
        };
      }
      if (outcome === 'stop') {
        return {
          outcome: 'stop',
          error: matched ? '条件成立，按配置停止执行' : '条件不满足，按配置停止执行',
          message: branch.description || '条件分歧停止执行',
        };
      }
      return {
        outcome: 'takeover',
        takeover: true,
        error: branch.takeoverReason || (matched ? '条件成立，需要人工接管' : '条件不满足，需要人工接管'),
        message: branch.description || '条件分歧触发人工接管',
        takeoverReason:
          branch.takeoverReason || (matched ? '条件成立，需要人工接管' : '条件不满足，需要人工接管'),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        outcome: 'stop',
        error: `执行条件表达式失败: ${message}`,
      };
    }
  }

  async freezeBrowserRuntimeSession(
    browserWorkerUrl: string,
    runtimeSessionId: string,
    backend: string,
    reason: string
  ): Promise<void> {
    if (this.browserSessionBroker) {
      try {
        await this.browserSessionBroker.freeze(runtimeSessionId, reason);
        return;
      } catch {
        // Compatibility fallback for legacy sessions created before the
        // session-broker invariant was introduced.
      }
    }
    await axios
      .post(
        `${browserWorkerUrl}/browser/freeze`,
        {
          runtimeSessionId,
          backend,
          reason,
        },
        {
          timeout: 30000,
          headers: {
            'x-internal-auth': process.env.INTERNAL_API_SHARED_SECRET || 'ops_internal_shared_secret_change_me',
          },
        }
      )
      .catch(() => undefined);
  }
}
