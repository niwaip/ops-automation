import type { Page, Response } from 'playwright';
import type { BrowserPostAssertionInput } from '../../../../dto/worker.dto';
import { resolveStrictLocator } from './playwright-sdk-locator.resolver';

export interface PostAssertionEvidenceItem {
  code: string;
  type: BrowserPostAssertionInput['type'];
  passed: boolean;
  expected?: unknown;
  actual?: unknown;
  message?: string;
}

export interface NetworkWaitHandle {
  assertion: BrowserPostAssertionInput;
  promise: Promise<{ response?: Response; error?: string }>;
}

/**
 * Registers Playwright `waitForResponse` listeners BEFORE the triggering action runs
 * so fast responses are never missed.
 */
export function prepareNetworkAssertionHandles(
  page: Page,
  assertions: BrowserPostAssertionInput[] | undefined,
  defaultTimeoutMs: number
): NetworkWaitHandle[] {
  if (!assertions?.length) {
    return [];
  }

  return assertions
    .filter((item) => item.type === 'network_response' && typeof item.urlPattern === 'string' && item.urlPattern.trim())
    .map((assertion) => {
      const pattern = assertion.urlPattern!.trim();
      const expectedMethod = assertion.method?.trim().toUpperCase();
      const timeout =
        typeof assertion.timeoutMs === 'number' && assertion.timeoutMs > 0
          ? assertion.timeoutMs
          : defaultTimeoutMs;

      const promise = page
        .waitForResponse(
          (res) => {
            if (!matchesUrlPattern(res.url(), pattern)) {
              return false;
            }
            if (expectedMethod && res.request().method().toUpperCase() !== expectedMethod) {
              return false;
            }
            return true;
          },
          { timeout }
        )
        .then((response) => ({ response }))
        .catch((error: unknown) => ({
          error: error instanceof Error ? error.message : String(error),
        }));

      return { assertion, promise };
    });
}

export async function evaluatePostAssertions(input: {
  page: Page;
  assertions: BrowserPostAssertionInput[] | undefined;
  networkHandles: NetworkWaitHandle[];
}): Promise<{
  allPassed: boolean;
  evidence: PostAssertionEvidenceItem[];
}> {
  const { page, assertions, networkHandles } = input;
  if (!assertions?.length) {
    return { allPassed: true, evidence: [] };
  }

  const evidence: PostAssertionEvidenceItem[] = [];
  const handleByAssertion = new Map<BrowserPostAssertionInput, NetworkWaitHandle>();
  for (const handle of networkHandles) {
    handleByAssertion.set(handle.assertion, handle);
  }

  for (const [index, assertion] of assertions.entries()) {
    const code = assertion.code || `${assertion.type}_${index + 1}`;
    try {
      if (assertion.type === 'network_response') {
        const handle = handleByAssertion.get(assertion);
        const item = await evaluateNetworkAssertion(code, assertion, handle);
        evidence.push(item);
      } else {
        const item = await evaluateDomOrUrlAssertion(page, code, assertion);
        evidence.push(item);
      }
    } catch (error: unknown) {
      evidence.push({
        code,
        type: assertion.type,
        passed: false,
        expected: assertion.expected ?? assertion.expectedStatus ?? assertion.expectedValue,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    allPassed: evidence.every((item) => item.passed),
    evidence,
  };
}

async function evaluateNetworkAssertion(
  code: string,
  assertion: BrowserPostAssertionInput,
  handle?: NetworkWaitHandle
): Promise<PostAssertionEvidenceItem> {
  if (!handle) {
    return {
      code,
      type: assertion.type,
      passed: false,
      expected: assertion.urlPattern,
      message: 'Network assertion requires a non-empty urlPattern',
    };
  }

  const outcome = await handle.promise;
  if (!outcome.response) {
    return {
      code,
      type: assertion.type,
      passed: false,
      expected: assertion.urlPattern,
      message: outcome.error || `Timed out waiting for network response matching ${assertion.urlPattern}`,
    };
  }

  const response = outcome.response;
  const status = response.status();
  const expectedStatuses = Array.isArray(assertion.expectedStatus)
    ? assertion.expectedStatus
    : typeof assertion.expectedStatus === 'number'
      ? [assertion.expectedStatus]
      : undefined;

  const statusPassed = expectedStatuses
    ? expectedStatuses.includes(status)
    : status >= 200 && status < 300;

  if (!statusPassed) {
    return {
      code,
      type: assertion.type,
      passed: false,
      expected: expectedStatuses ?? '2xx',
      actual: { url: response.url(), status },
      message: `Unexpected HTTP status ${status} for ${response.url()}`,
    };
  }

  if (assertion.jsonPath) {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return {
        code,
        type: assertion.type,
        passed: false,
        expected: { jsonPath: assertion.jsonPath, value: assertion.expectedValue },
        actual: { url: response.url(), status, body: null },
        message: `Response body for ${response.url()} is not valid JSON`,
      };
    }

    const actualValue = readJsonPath(body, assertion.jsonPath);
    const valuePassed =
      assertion.expectedValue !== undefined
        ? Object.is(actualValue, assertion.expectedValue)
        : actualValue !== undefined && actualValue !== null;

    return {
      code,
      type: assertion.type,
      passed: valuePassed,
      expected:
        assertion.expectedValue !== undefined
          ? { jsonPath: assertion.jsonPath, value: assertion.expectedValue }
          : { jsonPath: assertion.jsonPath, defined: true },
      actual: { url: response.url(), status, value: actualValue },
      ...(!valuePassed
        ? {
            message: `JSON path "${assertion.jsonPath}" mismatch: expected ${JSON.stringify(assertion.expectedValue)}, got ${JSON.stringify(actualValue)}`,
          }
        : {}),
    };
  }

  return {
    code,
    type: assertion.type,
    passed: true,
    expected: expectedStatuses ?? '2xx',
    actual: { url: response.url(), status },
  };
}

async function evaluateDomOrUrlAssertion(
  page: Page,
  code: string,
  assertion: BrowserPostAssertionInput
): Promise<PostAssertionEvidenceItem> {
  if (assertion.type === 'url_contains') {
    const actual = page.url();
    const expected = String(assertion.expected ?? '');
    const passed = actual.includes(expected);
    return {
      code,
      type: assertion.type,
      passed,
      expected,
      actual,
      ...(!passed ? { message: `URL "${actual}" does not contain "${expected}"` } : {}),
    };
  }

  const locator = resolveStrictLocator(page, {
    target: assertion.selector,
    locator: assertion.locator,
  });

  switch (assertion.type) {
    case 'dom_visible': {
      const expected = assertion.expected !== false;
      const waitTimeout =
        typeof assertion.timeoutMs === 'number' && assertion.timeoutMs > 0
          ? assertion.timeoutMs
          : 1_500;
      await locator
        .waitFor({ state: expected ? 'visible' : 'hidden', timeout: waitTimeout })
        .catch(() => undefined);
      const actual = await locator.isVisible();
      const passed = actual === expected;
      return {
        code,
        type: assertion.type,
        passed,
        expected,
        actual,
        ...(!passed ? { message: `Expected visible=${expected}, got ${actual}` } : {}),
      };
    }
    case 'dom_hidden': {
      const expected = assertion.expected !== false;
      const waitTimeout =
        typeof assertion.timeoutMs === 'number' && assertion.timeoutMs > 0
          ? assertion.timeoutMs
          : 1_500;
      await locator
        .waitFor({ state: expected ? 'hidden' : 'visible', timeout: waitTimeout })
        .catch(() => undefined);
      const actual = await locator.isHidden();
      const passed = actual === expected;
      return {
        code,
        type: assertion.type,
        passed,
        expected,
        actual,
        ...(!passed ? { message: `Expected hidden=${expected}, got ${actual}` } : {}),
      };
    }
    case 'dom_text': {
      const actual = (await locator.innerText()).trim();
      const expected = String(assertion.expected ?? '');
      const passed = assertion.exact ? actual === expected : actual.includes(expected);
      return {
        code,
        type: assertion.type,
        passed,
        expected,
        actual,
        ...(!passed ? { message: `Expected text "${expected}", got "${actual}"` } : {}),
      };
    }
    case 'dom_value': {
      const actual = await locator.inputValue();
      const expected = String(assertion.expected ?? '');
      const passed = actual === expected;
      return {
        code,
        type: assertion.type,
        passed,
        expected,
        actual,
        ...(!passed ? { message: `Expected value "${expected}", got "${actual}"` } : {}),
      };
    }
    case 'dom_count': {
      const actual = await locator.count();
      const expected = Number(assertion.expected);
      const passed = actual === expected;
      return {
        code,
        type: assertion.type,
        passed,
        expected,
        actual,
        ...(!passed ? { message: `Expected count ${expected}, got ${actual}` } : {}),
      };
    }
    default:
      return {
        code,
        type: assertion.type,
        passed: false,
        message: `Unsupported post-assertion type: ${String(assertion.type)}`,
      };
  }
}

export function matchesUrlPattern(url: string, pattern: string): boolean {
  if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
    const lastSlash = pattern.lastIndexOf('/');
    const source = pattern.slice(1, lastSlash);
    const flags = pattern.slice(lastSlash + 1);
    try {
      return new RegExp(source, flags).test(url);
    } catch {
      return url.includes(pattern);
    }
  }
  if (pattern.includes('*')) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(escaped).test(url);
  }
  return url.includes(pattern);
}

export function readJsonPath(root: unknown, rawPath: string): unknown {
  const segments = rawPath
    .replace(/^\$\.?/, '')
    .split('.')
    .map((s) => s.trim())
    .filter(Boolean);

  let current: unknown = root;
  for (const segment of segments) {
    if (current === null || current === undefined) {
      return undefined;
    }
    if (Array.isArray(current)) {
      const idx = Number(segment);
      current = Number.isInteger(idx) ? current[idx] : undefined;
      continue;
    }
    if (typeof current === 'object') {
      current = (current as Record<string, unknown>)[segment];
      continue;
    }
    return undefined;
  }
  return current;
}
