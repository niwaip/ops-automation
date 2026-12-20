import type { Page } from 'playwright';
import type { ExecuteStepDto, ExecuteStepResultDto } from '../../../../dto/worker.dto';
import {
  AccessibilityCandidate,
  extractAccessibilityCandidates,
} from './playwright-sdk-accessibility';

export const HEALABLE_ERROR_CODES = new Set([
  'ELEMENT_NOT_FOUND',
  'STRICT_MODE_VIOLATION',
  'ACTION_TIMEOUT',
]);

export interface DurableLocatorCandidate {
  strategy: 'role' | 'text' | 'label' | 'test-id' | 'css';
  value: string;
  role?: string;
  name?: string;
}

export interface RelocatorRequest {
  step: ExecuteStepDto;
  errorCode: string;
  errorMessage?: string;
  pageUrl?: string;
  intentHint?: string;
  candidates: AccessibilityCandidate[];
}

export interface RelocatorResponse {
  locator: DurableLocatorCandidate;
  confidence: number;
  reason: string;
}

export interface SingleStepRelocatorPort {
  relocate(request: RelocatorRequest): Promise<RelocatorResponse | null>;
}

export interface CandidateWritebackRecord {
  executionId: string;
  stepId: string;
  pageUrl?: string;
  oldTarget?: string;
  healedTarget: string;
  locator: DurableLocatorCandidate;
  confidence: number;
  reason: string;
  status: 'DRAFT' | 'CANARY';
  source: 'self_healing';
  verificationEvidence: ExecuteStepResultDto['postCheck'];
  createdAt: string;
}

export interface CandidateWritebackPort {
  submitCandidate(record: CandidateWritebackRecord): Promise<{ candidateId: string }>;
}

export interface SelfHealingExecutionResult {
  result: ExecuteStepResultDto;
  selfHealed: boolean;
  relocatorInvoked: boolean;
  candidateWrittenBack: boolean;
  candidateId?: string;
  healedTarget?: string;
}

const VALID_STRATEGIES = new Set(['role', 'text', 'label', 'test-id', 'css']);

export function toTargetExpression(locator: DurableLocatorCandidate): string {
  switch (locator.strategy) {
    case 'role': {
      const role = (locator.role || '').trim();
      const name = (locator.name || '').trim();
      if (role && name) {
        return `role=${role}[name="${name.replace(/"/g, '\\"')}"]`;
      }
      return locator.value.startsWith('role=') ? locator.value : `role=${locator.value}`;
    }
    case 'test-id':
      return locator.value.startsWith('data-testid=')
        ? locator.value
        : `data-testid=${locator.value}`;
    case 'label':
      return locator.value.startsWith('label=') ? locator.value : `label=${locator.value}`;
    case 'text':
      return locator.value.startsWith('text=') ? locator.value : `text=${locator.value}`;
    case 'css':
    default:
      return locator.value;
  }
}

export function validateRelocatorResponse(
  response: RelocatorResponse | null
): RelocatorResponse | null {
  if (!response?.locator || typeof response.locator !== 'object') {
    return null;
  }
  const { strategy, value } = response.locator;
  if (!VALID_STRATEGIES.has(strategy) || typeof value !== 'string' || !value.trim()) {
    return null;
  }
  if (typeof response.confidence !== 'number' || !Number.isFinite(response.confidence)) {
    return null;
  }
  if (response.confidence < 0 || response.confidence > 1) {
    return null;
  }
  return response;
}

/**
 * Built-in deterministic reference relocator using normalized Accessibility Tree tokens.
 * Plug in an LLM-backed `SingleStepRelocatorPort` (Stagehand observe-style) with the same schema.
 */
export class HeuristicAccessibilityRelocator implements SingleStepRelocatorPort {
  async relocate(request: RelocatorRequest): Promise<RelocatorResponse | null> {
    const hint = (request.intentHint || request.step.target || '').trim().toLowerCase();
    if (!hint) return null;

    const hintTokens = hint
      .replace(/[#._[\]="':-]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    if (hintTokens.length === 0) return null;

    let best: { candidate: AccessibilityCandidate; score: number } | null = null;
    for (const candidate of request.candidates) {
      if (candidate.disabled || !candidate.visible) continue;
      const haystack = [
        candidate.name,
        candidate.label,
        candidate.testId,
        candidate.placeholder,
        candidate.role,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

      let score = 0;
      if (candidate.name && candidate.name.toLowerCase() === hint) {
        score += 10;
      }
      for (const token of hintTokens) {
        if (haystack.includes(token)) score += 2;
      }
      if (request.step.action === 'click' && (candidate.role === 'button' || candidate.role === 'link')) {
        score += 1;
      }
      if (request.step.action === 'fill' && candidate.role === 'textbox') {
        score += 1;
      }
      if (score > 0 && (!best || score > best.score)) {
        best = { candidate, score };
      }
    }

    if (!best || best.score < 2) {
      return null;
    }

    const c = best.candidate;
    const confidence = Math.min(0.95, 0.5 + best.score * 0.08);
    if (c.role && c.name) {
      return {
        locator: {
          strategy: 'role',
          role: c.role,
          name: c.name,
          value: `${c.role}[name="${c.name.replace(/"/g, '\\"')}"]`,
        },
        confidence,
        reason: `Matched accessible ${c.role} "${c.name}" for "${request.intentHint || request.step.target}"`,
      };
    }
    if (c.testId) {
      return {
        locator: { strategy: 'test-id', value: c.testId },
        confidence,
        reason: `Matched data-testid="${c.testId}"`,
      };
    }
    return null;
  }
}

/**
 * Deterministic-first single-step execution loop:
 * 1. Normal replay ALWAYS runs the cached locator directly (0 relocator / LLM calls).
 * 2. Only whitelisted locator failures trigger single-step Accessibility Tree relocation.
 * 3. Candidate locator is written back as DRAFT/CANARY ONLY after BOTH step execution
 *    AND all business post-assertions succeed.
 */
export async function executeStepWithSelfHealing(input: {
  dto: ExecuteStepDto;
  intentHint?: string;
  signal?: AbortSignal;
  executeStep: (dto: ExecuteStepDto, signal?: AbortSignal) => Promise<ExecuteStepResultDto>;
  getPage: () => Promise<Page>;
  relocator?: SingleStepRelocatorPort;
  writeback?: CandidateWritebackPort;
  writebackStatus?: 'DRAFT' | 'CANARY';
}): Promise<SelfHealingExecutionResult> {
  const initialResult = await input.executeStep(input.dto, input.signal);
  if (initialResult.success) {
    return {
      result: initialResult,
      selfHealed: false,
      relocatorInvoked: false,
      candidateWrittenBack: false,
    };
  }

  if (
    !input.relocator ||
    !initialResult.errorCode ||
    !HEALABLE_ERROR_CODES.has(initialResult.errorCode)
  ) {
    return {
      result: initialResult,
      selfHealed: false,
      relocatorInvoked: false,
      candidateWrittenBack: false,
    };
  }

  const page = await input.getPage();
  const candidates = await extractAccessibilityCandidates(page);
  const rawCandidate = await input.relocator.relocate({
    step: input.dto,
    errorCode: initialResult.errorCode,
    errorMessage: initialResult.errorMessage,
    pageUrl: initialResult.pageState?.pageUrl || page.url(),
    intentHint: input.intentHint,
    candidates,
  });

  const validated = validateRelocatorResponse(rawCandidate);
  if (!validated) {
    return {
      result: {
        ...initialResult,
        shouldTakeover: true,
      },
      selfHealed: false,
      relocatorInvoked: true,
      candidateWrittenBack: false,
    };
  }

  const healedTarget = toTargetExpression(validated.locator);
  // Strictly preserve original action, args, and business postAssertions
  const healedDto: ExecuteStepDto = {
    ...input.dto,
    target: healedTarget,
    attempt: (input.dto.attempt || 1) + 1,
  };

  const healedResult = await input.executeStep(healedDto, input.signal);
  const postAssertionsPassed =
    !input.dto.postAssertions?.length ||
    (healedResult.postCheck?.inspected === true &&
      healedResult.postCheck.evidence.every((item) => item.passed === true));

  if (!healedResult.success || !postAssertionsPassed) {
    return {
      result: {
        ...healedResult,
        shouldTakeover: true,
      },
      selfHealed: false,
      relocatorInvoked: true,
      candidateWrittenBack: false,
      healedTarget,
    };
  }

  let candidateId: string | undefined;
  let candidateWrittenBack = false;
  if (input.writeback) {
    const submitted = await input.writeback.submitCandidate({
      executionId: input.dto.executionId,
      stepId: input.dto.stepId,
      pageUrl: healedResult.pageState?.pageUrl || page.url(),
      oldTarget: input.dto.target,
      healedTarget,
      locator: validated.locator,
      confidence: validated.confidence,
      reason: validated.reason,
      status: input.writebackStatus || 'DRAFT',
      source: 'self_healing',
      verificationEvidence: healedResult.postCheck,
      createdAt: new Date().toISOString(),
    });
    candidateId = submitted.candidateId;
    candidateWrittenBack = true;
  }

  return {
    result: {
      ...healedResult,
      output: {
        ...(healedResult.output || {}),
        selfHealing: {
          oldTarget: input.dto.target,
          healedTarget,
          confidence: validated.confidence,
          reason: validated.reason,
          candidateWrittenBack,
          ...(candidateId ? { candidateId } : {}),
        },
      },
    },
    selfHealed: true,
    relocatorInvoked: true,
    candidateWrittenBack,
    ...(candidateId ? { candidateId } : {}),
    healedTarget,
  };
}
