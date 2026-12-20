import type { Page } from 'playwright';

export interface AccessibilityCandidate {
  role: string;
  name: string;
  testId?: string;
  placeholder?: string;
  label?: string;
  tag: string;
  disabled: boolean;
  visible: boolean;
}

/**
 * Extracts a compact, normalized list of interactive Accessibility Tree candidates
 * from the active page (never raw HTML dumps), suitable for Stagehand `observe()`-style
 * single-step relocation.
 */
export async function extractAccessibilityCandidates(
  page: Page,
  limit = 120
): Promise<AccessibilityCandidate[]> {
  return page.evaluate((maxItems: number) => {
    const selector = [
      'button',
      'a[href]',
      'input:not([type="hidden"])',
      'select',
      'textarea',
      '[role="button"]',
      '[role="link"]',
      '[role="textbox"]',
      '[role="combobox"]',
      '[role="checkbox"]',
      '[role="menuitem"]',
      '[role="tab"]',
      '[data-testid]',
    ].join(',');

    const inferRole = (el: Element): string => {
      const explicit = el.getAttribute('role')?.trim().toLowerCase();
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      if (tag === 'button') return 'button';
      if (tag === 'a') return 'link';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'input') {
        const type = (el.getAttribute('type') || 'text').toLowerCase();
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'submit' || type === 'button') return 'button';
        return 'textbox';
      }
      return 'generic';
    };

    const resolveLabel = (el: Element): string => {
      const id = el.getAttribute('id');
      if (id) {
        const labelEl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (labelEl?.textContent?.trim()) return labelEl.textContent.trim();
      }
      const wrapped = el.closest('label');
      if (wrapped?.textContent?.trim()) return wrapped.textContent.trim();
      return '';
    };

    const resolveName = (el: Element, label: string): string => {
      const aria = el.getAttribute('aria-label')?.trim();
      if (aria) return aria;
      if (label) return label;
      const text = (el as HTMLElement).innerText?.trim() || el.textContent?.trim() || '';
      if (text) return text.slice(0, 120);
      const placeholder = el.getAttribute('placeholder')?.trim();
      if (placeholder) return placeholder;
      const title = el.getAttribute('title')?.trim();
      if (title) return title;
      return '';
    };

    const results: Array<{
      role: string;
      name: string;
      testId?: string;
      placeholder?: string;
      label?: string;
      tag: string;
      disabled: boolean;
      visible: boolean;
    }> = [];

    for (const el of Array.from(document.querySelectorAll(selector))) {
      if (results.length >= maxItems) break;
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      const visible =
        rect.width > 0 &&
        rect.height > 0 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none';
      if (!visible) continue;

      const label = resolveLabel(el);
      const name = resolveName(el, label);
      const testId = el.getAttribute('data-testid')?.trim() || undefined;
      const placeholder = el.getAttribute('placeholder')?.trim() || undefined;
      const disabled =
        (el as HTMLButtonElement).disabled === true ||
        el.getAttribute('aria-disabled') === 'true';

      results.push({
        role: inferRole(el),
        name,
        ...(testId ? { testId } : {}),
        ...(placeholder ? { placeholder } : {}),
        ...(label ? { label } : {}),
        tag: el.tagName.toLowerCase(),
        disabled,
        visible,
      });
    }

    return results;
  }, limit);
}
