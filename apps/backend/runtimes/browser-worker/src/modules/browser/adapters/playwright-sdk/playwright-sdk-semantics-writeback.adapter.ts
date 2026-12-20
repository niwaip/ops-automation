import { Logger } from '@nestjs/common';
import type {
  CandidateWritebackPort,
  CandidateWritebackRecord,
} from './playwright-sdk-self-healing';

export interface SemanticsWritebackConfig {
  baseUrl: string;
  domainCode?: string;
  internalSecret?: string;
  createdBy?: string;
  timeoutMs?: number;
}

/**
 * Submits verified self-healing locator candidates as DRAFT rule-sets into
 * `browser-semantics` (`POST /semantic-rule-sets`). Candidates NEVER auto-promote
 * to ACTIVE without passing the existing release gate.
 */
export class SemanticsCandidateWritebackAdapter implements CandidateWritebackPort {
  private readonly logger = new Logger(SemanticsCandidateWritebackAdapter.name);
  private readonly baseUrl: string;
  private readonly domainCode: string;
  private readonly internalSecret?: string;
  private readonly createdBy: string;
  private readonly timeoutMs: number;

  constructor(config?: Partial<SemanticsWritebackConfig>) {
    this.baseUrl = (
      config?.baseUrl ||
      process.env.BROWSER_SEMANTICS_URL ||
      'http://browser-semantics:3006'
    ).replace(/\/+$/, '');
    this.domainCode = config?.domainCode || process.env.BROWSER_SEMANTICS_DOMAIN || 'browser_default';
    this.internalSecret = config?.internalSecret ?? process.env.INTERNAL_API_SHARED_SECRET;
    this.createdBy = config?.createdBy || 'playwright-sdk-self-healing';
    this.timeoutMs = config?.timeoutMs ?? 5_000;
  }

  async submitCandidate(record: CandidateWritebackRecord): Promise<{ candidateId: string }> {
    const host = safeHost(record.pageUrl);
    const key = `self-heal-${sanitize(record.stepId)}-${Date.now()}`;
    const payload = {
      domain_code: this.domainCode,
      key,
      name: `Self-healed locator for ${record.stepId}`,
      version: `0.1.${Date.now() % 100000}`,
      description: `Verified candidate from execution ${record.executionId}: ${record.reason}`,
      change_summary: `Replaced "${record.oldTarget || ''}" with "${record.healedTarget}" (confidence=${record.confidence.toFixed(2)})`,
      created_by: this.createdBy,
      rules: [
        {
          type: 'INTENT_ALIAS',
          category: 'GENERIC_ALIAS',
          name: `healed:${record.stepId}`,
          enabled: true,
          priority: 100,
          stop_on_match: true,
          patterns: [record.oldTarget || record.stepId],
          outputs: {
            locator: record.locator,
            healedTarget: record.healedTarget,
            confidence: record.confidence,
            source: record.source,
            status: record.status,
          },
        },
      ],
      ...(host
        ? {
            targetings: [
              {
                hosts: [host],
                enabled: true,
              },
            ],
          }
        : {}),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (this.internalSecret) {
        headers['x-internal-auth'] = this.internalSecret;
      }

      const response = await fetch(`${this.baseUrl}/semantic-rule-sets`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`browser-semantics returned HTTP ${response.status}: ${text.slice(0, 200)}`);
      }
      const data = (await response.json()) as { id?: string };
      const candidateId = data.id || key;
      this.logger.log(`Submitted DRAFT self-healing candidate ${candidateId} for step ${record.stepId}`);
      return { candidateId };
    } finally {
      clearTimeout(timer);
    }
  }
}

function safeHost(pageUrl?: string): string | undefined {
  if (!pageUrl) return undefined;
  try {
    return new URL(pageUrl).host || undefined;
  } catch {
    return undefined;
  }
}

function sanitize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40) || 'step';
}
