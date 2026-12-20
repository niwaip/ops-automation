import type { Locator, Page } from 'playwright';
import type { BrowserRuntimeLocator } from '../../domain/browser-step.types';

export class SessionFrozenError extends Error {
  constructor(message = 'Browser session is under human control') {
    super(message);
    this.name = 'SessionFrozenError';
  }
}

export class StepCancelledError extends Error {
  constructor(message = 'Browser step execution was cancelled') {
    super(message);
    this.name = 'StepCancelledError';
  }
}

export type SdkActionErrorCode =
  | 'SESSION_FROZEN'
  | 'STEP_CANCELLED'
  | 'STRICT_MODE_VIOLATION'
  | 'ELEMENT_NOT_FOUND'
  | 'ELEMENT_OBSCURED_OR_DISABLED'
  | 'ACTION_TIMEOUT'
  | 'NAVIGATION_ERROR'
  | 'NAVIGATION_BLANK_PAGE'
  | 'PAGE_NOT_READY'
  | 'ASSERTION_FAILED'
  | 'BUSINESS_ASSERTION_FAILED'
  | 'ACTION_FAILED';

const ARIA_ROLES = new Set([
  'alert',
  'alertdialog',
  'application',
  'article',
  'banner',
  'blockquote',
  'button',
  'caption',
  'cell',
  'checkbox',
  'code',
  'columnheader',
  'combobox',
  'complementary',
  'contentinfo',
  'definition',
  'deletion',
  'dialog',
  'directory',
  'document',
  'emphasis',
  'feed',
  'figure',
  'form',
  'generic',
  'grid',
  'gridcell',
  'group',
  'heading',
  'img',
  'insertion',
  'link',
  'list',
  'listbox',
  'listitem',
  'log',
  'main',
  'marquee',
  'math',
  'menu',
  'menubar',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'meter',
  'navigation',
  'none',
  'note',
  'option',
  'paragraph',
  'presentation',
  'progressbar',
  'radio',
  'radiogroup',
  'region',
  'row',
  'rowgroup',
  'rowheader',
  'scrollbar',
  'search',
  'searchbox',
  'separator',
  'slider',
  'spinbutton',
  'status',
  'strong',
  'subscript',
  'superscript',
  'switch',
  'tab',
  'table',
  'tablist',
  'tabpanel',
  'term',
  'textbox',
  'time',
  'timer',
  'toolbar',
  'tooltip',
  'tree',
  'treegrid',
  'treeitem',
]);

export interface ResolveLocatorInput {
  target?: string;
  text?: string;
  locator?: BrowserRuntimeLocator | { type?: string; strategy?: string; value?: string; role?: string; name?: string };
}

/**
 * Resolves a durable selector/locator strictly against Playwright's native Locator API.
 * Intentionally NEVER appends `.first()` so strict mode violations surface loudly.
 */
export function resolveStrictLocator(page: Page, input: ResolveLocatorInput): Locator {
  const structured = input.locator;
  if (structured) {
    const kind = String(structured.strategy || (structured as { type?: string }).type || '').trim();
    const value = String(structured.value || '').trim();
    if (kind === 'role') {
      const role = (structured as { role?: string }).role;
      const name = (structured as { name?: string }).name;
      if (role && ARIA_ROLES.has(role)) {
        return page.getByRole(role as Parameters<Page['getByRole']>[0], name ? { name, exact: true } : undefined);
      }
      const parsed = parseRoleLocator(value);
      if (parsed) {
        return page.getByRole(
          parsed.role as Parameters<Page['getByRole']>[0],
          parsed.name !== undefined ? { name: parsed.name, exact: true } : undefined
        );
      }
    }
    if (kind === 'text' && value) {
      return page.getByText(value, { exact: false });
    }
    if (kind === 'label' && value) {
      return page.getByLabel(value, { exact: false });
    }
    if (kind === 'placeholder' && value) {
      return page.getByPlaceholder(value, { exact: false });
    }
    if ((kind === 'test-id' || kind === 'testid') && value) {
      return page.getByTestId(value);
    }
    if (kind === 'xpath' && value) {
      return page.locator(`xpath=${value}`);
    }
    if (kind === 'css' && value) {
      return page.locator(value);
    }
    if (value) {
      return resolveTargetString(page, value);
    }
  }

  if (input.target && input.target.trim()) {
    return resolveTargetString(page, input.target.trim());
  }

  if (input.text && input.text.trim()) {
    return page.getByText(input.text.trim(), { exact: false });
  }

  throw new Error('Missing required parameter: target, locator, or text');
}

export function resolveTargetString(page: Page, rawTarget: string): Locator {
  const target = rawTarget.trim();
  if (target.startsWith('role=')) {
    const parsed = parseRoleLocator(target.slice('role='.length));
    if (parsed) {
      return page.getByRole(
        parsed.role as Parameters<Page['getByRole']>[0],
        parsed.name !== undefined ? { name: parsed.name, exact: true } : undefined
      );
    }
  }
  if (target.startsWith('text=')) {
    return page.getByText(target.slice('text='.length), { exact: false });
  }
  if (target.startsWith('label=')) {
    return page.getByLabel(target.slice('label='.length), { exact: false });
  }
  if (target.startsWith('placeholder=')) {
    return page.getByPlaceholder(target.slice('placeholder='.length), { exact: false });
  }
  if (target.startsWith('data-testid=')) {
    return page.getByTestId(target.slice('data-testid='.length));
  }
  if (target.startsWith('testid=')) {
    return page.getByTestId(target.slice('testid='.length));
  }
  if (target.startsWith('xpath=')) {
    return page.locator(target);
  }
  if (target.startsWith('//') || target.startsWith('./')) {
    return page.locator(`xpath=${target}`);
  }
  const roleParsed = parseRoleLocator(target);
  if (roleParsed) {
    return page.getByRole(
      roleParsed.role as Parameters<Page['getByRole']>[0],
      roleParsed.name !== undefined ? { name: roleParsed.name, exact: true } : undefined
    );
  }
  return page.locator(target);
}

export function parseRoleLocator(value: string): { role: string; name?: string } | null {
  const trimmed = value.trim();
  const match = trimmed.match(/^([a-z]+)(?:\[name=["']([^"']*)["']\])?$/i);
  if (!match) return null;
  const role = match[1]!.toLowerCase();
  if (!ARIA_ROLES.has(role)) return null;
  return {
    role,
    ...(match[2] !== undefined ? { name: match[2].replace(/\\"/g, '"') } : {}),
  };
}

export function classifySdkError(error: unknown, isNavigation = false): {
  errorCode: SdkActionErrorCode;
  errorMessage: string;
} {
  if (error instanceof SessionFrozenError) {
    return { errorCode: 'SESSION_FROZEN', errorMessage: error.message };
  }
  if (error instanceof StepCancelledError) {
    return { errorCode: 'STEP_CANCELLED', errorMessage: error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();

  if (lower.includes('human control') || lower.includes('session is frozen')) {
    return { errorCode: 'SESSION_FROZEN', errorMessage: message };
  }
  if (lower.includes('strict mode violation')) {
    return { errorCode: 'STRICT_MODE_VIOLATION', errorMessage: message };
  }
  if (
    lower.includes('intercepts pointer events') ||
    lower.includes('element is not enabled') ||
    lower.includes('element is disabled') ||
    lower.includes('element is not visible') ||
    lower.includes('element is outside of the viewport')
  ) {
    return { errorCode: 'ELEMENT_OBSCURED_OR_DISABLED', errorMessage: message };
  }
  if (isNavigation && (lower.includes('net::') || lower.includes('navigation failed'))) {
    return { errorCode: 'NAVIGATION_ERROR', errorMessage: message };
  }
  if (lower.includes('timeout')) {
    return { errorCode: 'ACTION_TIMEOUT', errorMessage: message };
  }
  if (lower.includes('no node found') || lower.includes('waiting for locator')) {
    return { errorCode: 'ELEMENT_NOT_FOUND', errorMessage: message };
  }
  return { errorCode: isNavigation ? 'NAVIGATION_ERROR' : 'ACTION_FAILED', errorMessage: message };
}
