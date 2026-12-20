import type { Page } from 'playwright';
import { resolveTargetString } from './playwright-sdk-locator.resolver';

export interface SdkReadinessPolicy {
  waitUntil: 'domcontentloaded' | 'networkidle';
  timeoutMs: number;
  stableMs: number;
  selector?: string;
  minCount: number;
}

export interface SdkReadinessResult {
  ready: boolean;
  required: boolean;
  reason: 'stable' | 'selector_timeout' | 'dom_not_stable' | 'not_applicable';
  selector?: string;
  selectorCount?: number;
  elapsedMs?: number;
}

const PAGE_CHANGING_ACTIONS = new Set([
  'goto',
  'navigate',
  'click',
  'select',
  'selectOption',
  'click_result',
  'click_table_row',
  'switch_latest_tab',
]);

export function resolveSdkReadinessPolicy(captureProfile?: Record<string, unknown>): SdkReadinessPolicy {
  const readiness =
    captureProfile?.readiness && typeof captureProfile.readiness === 'object'
      ? (captureProfile.readiness as Record<string, unknown>)
      : {};
  const selector =
    typeof readiness.selector === 'string' && readiness.selector.trim()
      ? readiness.selector.trim()
      : undefined;

  return {
    waitUntil: readiness.waitUntil === 'domcontentloaded' ? 'domcontentloaded' : 'networkidle',
    timeoutMs: boundedInt(readiness.timeoutMs, 8_000, 500, 60_000),
    stableMs: boundedInt(readiness.stableMs, 200, 0, 10_000),
    minCount: boundedInt(readiness.minCount, 1, 1, 10_000),
    ...(selector ? { selector } : {}),
  };
}

/**
 * Waits for genuine Playwright load/network states and optional target selector readiness.
 * Does NOT race networkidle against a short fixed timeout or sleep unconditionally after clicks.
 */
export async function waitForSdkPageReadiness(
  page: Page,
  action: string,
  captureProfile?: Record<string, unknown>
): Promise<SdkReadinessResult> {
  if (!PAGE_CHANGING_ACTIONS.has(action)) {
    return { ready: true, required: false, reason: 'not_applicable' };
  }

  const policy = resolveSdkReadinessPolicy(captureProfile);
  const startedAt = Date.now();
  const remainingMs = () => Math.max(100, policy.timeoutMs - (Date.now() - startedAt));

  await page.waitForLoadState('domcontentloaded', { timeout: remainingMs() });

  if (policy.waitUntil === 'networkidle') {
    await page.waitForLoadState('networkidle', { timeout: remainingMs() }).catch(() => {
      // Allow selector/DOM stability check below to determine actual readiness
    });
  }

  if (policy.selector) {
    const locator = resolveTargetString(page, policy.selector);
    const deadline = startedAt + policy.timeoutMs;
    let count = 0;
    while (Date.now() <= deadline) {
      count = await locator.count();
      if (count >= policy.minCount) {
        if (policy.minCount === 1) {
          await locator
            .first()
            .waitFor({ state: 'visible', timeout: Math.max(100, deadline - Date.now()) });
        }
        return {
          ready: true,
          required: true,
          reason: 'stable',
          selector: policy.selector,
          selectorCount: count,
          elapsedMs: Date.now() - startedAt,
        };
      }
      if (Date.now() >= deadline) break;
      await page.waitForTimeout(50);
    }

    return {
      ready: false,
      required: true,
      reason: 'selector_timeout',
      selector: policy.selector,
      selectorCount: count,
      elapsedMs: Date.now() - startedAt,
    };
  }

  if (policy.stableMs === 0) {
    return {
      ready: true,
      required: false,
      reason: 'stable',
      elapsedMs: Date.now() - startedAt,
    };
  }

  const sampleIntervalMs = Math.min(100, Math.max(50, policy.stableMs));
  let previousSignature = '';
  let stableSince = 0;
  while (Date.now() - startedAt <= policy.timeoutMs) {
    const sample = await page.evaluate(() => ({
      readyState: document.readyState,
      contentChars: (document.body?.innerText || '').trim().length,
      htmlChars: document.documentElement?.innerHTML.length || 0,
      elementCount: document.body ? document.body.getElementsByTagName('*').length : 0,
    }));
    const documentReady = sample.readyState === 'interactive' || sample.readyState === 'complete';
    const signature = `${sample.readyState}:${sample.contentChars}:${sample.htmlChars}:${sample.elementCount}`;

    if (documentReady && signature === previousSignature) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince >= policy.stableMs) {
        return {
          ready: true,
          required: false,
          reason: 'stable',
          elapsedMs: Date.now() - startedAt,
        };
      }
    } else {
      previousSignature = signature;
      stableSince = documentReady ? Date.now() : 0;
    }

    await page.waitForTimeout(sampleIntervalMs);
  }

  return {
    ready: false,
    required: false,
    reason: 'dom_not_stable',
    elapsedMs: Date.now() - startedAt,
  };
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
