/** Pure Playwright CLI run-code script builders extracted from PlaywrightSearchHandler. */

import {
  buildSharedSearchRankingFunctionSource,
  resolveSearchRankingPolicy,
  type SearchRankingPolicy,
} from './playwright-search-ranking';

export function buildSearchScript(
  activePageExpr: string,
  query: string,
  allowLooseFallback: boolean
): string {
    const minScore = allowLooseFallback ? 25 : 60;
    const errorMessage = allowLooseFallback
      ? 'No searchable input found on current page'
      : 'No explicit search entry found on current page';
    return `async page => {
      const activePage = ${activePageExpr};
      return await activePage.evaluate(({ query, minScore, errorMessage, allowLooseFallback }) => {
        const isVisible = element => {
          if (!(element instanceof HTMLElement)) {
            return false;
          }
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.visibility !== 'hidden'
            && style.display !== 'none'
            && rect.width > 0
            && rect.height > 0;
        };

        const editableCandidates = [
          ...document.querySelectorAll('input:not([type="hidden"]):not([disabled])'),
          ...document.querySelectorAll('textarea:not([disabled])'),
          ...document.querySelectorAll('[contenteditable="true"]'),
          ...document.querySelectorAll('[role="textbox"]'),
          ...document.querySelectorAll('[role="searchbox"]'),
          ...document.querySelectorAll('[role="combobox"]'),
        ].filter(isVisible);

        const keywordPattern = /(search|query|keyword|find|搜|查询|检索)/i;
        const buttonKeywordPattern = /(search|go|submit|搜|查询)/i;

        const scoreCandidate = element => {
          let score = 0;
          const tagName = element.tagName.toLowerCase();
          const type = tagName === 'input' ? (element.getAttribute('type') || 'text').toLowerCase() : tagName;
          const attributes = [
            element.getAttribute('name'),
            element.getAttribute('id'),
            element.getAttribute('placeholder'),
            element.getAttribute('aria-label'),
            element.getAttribute('role'),
            element.getAttribute('enterkeyhint'),
            element.getAttribute('autocomplete'),
            element.getAttribute('title'),
          ].filter(Boolean).join(' ');

          if (type === 'search') {
            score += 80;
          }
          if (type === 'text' || type === 'search') {
            score += 20;
          }
          if (tagName === 'textarea') {
            score -= 15;
          }
          if (keywordPattern.test(attributes)) {
            score += 45;
          }

          const form = element.closest('form');
          if (form) {
            score += 10;
            if ((form.getAttribute('role') || '').toLowerCase() === 'search') {
              score += 40;
            }
            const submitControls = [...form.querySelectorAll('button, input[type="submit"], input[type="button"]')];
            if (submitControls.some(control => buttonKeywordPattern.test(
              [control.textContent, control.getAttribute('value'), control.getAttribute('aria-label')]
                .filter(Boolean)
                .join(' ')
            ))) {
              score += 20;
            }
          }

          const rect = element.getBoundingClientRect();
          if (rect.width >= 160) {
            score += 5;
          }
          if (rect.top >= 0 && rect.top <= 280) {
            score += 15;
          }
          if (element === document.activeElement) {
            score += 15;
          }
          if (
            (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
            && element.value.trim().length > 0
            && rect.top >= 0
            && rect.top <= 280
          ) {
            score += 10;
          }

          const container = element.parentElement;
          if (container) {
            const nearbyControls = [...container.querySelectorAll('button, input[type="submit"], input[type="button"]')]
              .filter(control => control !== element && isVisible(control));
            if (nearbyControls.length > 0) {
              score += 15;
            }
          }

          return { element, score, tagName, type, attributes };
        };

        const rankedCandidates = editableCandidates
          .map(scoreCandidate)
          .sort((a, b) => b.score - a.score);

        let target = rankedCandidates.find(candidate => candidate.score >= minScore);
        if (!target && allowLooseFallback) {
          const activeCandidate = rankedCandidates.find(candidate => candidate.element === document.activeElement);
          if (activeCandidate) {
            target = activeCandidate;
          }
        }
        if (!target && allowLooseFallback) {
          const focusedEditable = document.activeElement;
          if (focusedEditable && editableCandidates.includes(focusedEditable)) {
            target = rankedCandidates.find(candidate => candidate.element === focusedEditable);
          }
        }
        if (!target && allowLooseFallback) {
          const likelySingleLineInput = rankedCandidates.find(candidate => (
            candidate.tagName === 'input'
            || candidate.type === 'search'
            || candidate.type === 'text'
          ));
          if (likelySingleLineInput) {
            target = likelySingleLineInput;
          }
        }
        if (!target) {
          throw new Error(errorMessage);
        }

        const element = target.element;
        element.focus();

        if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
          const prototype = element instanceof HTMLInputElement
            ? window.HTMLInputElement.prototype
            : window.HTMLTextAreaElement.prototype;
          const valueSetter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
          valueSetter?.call(element, query);
        } else {
          element.textContent = query;
        }

        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));

        return JSON.stringify({
          status: 'search-input-filled',
          score: target.score,
          tagName: target.tagName,
          type: target.type,
          attributes: target.attributes,
        });
      }, {
        query: ${JSON.stringify(query)},
        minScore: ${minScore},
        errorMessage: ${JSON.stringify(errorMessage)},
        allowLooseFallback: ${allowLooseFallback ? 'true' : 'false'},
      });
    }`;
  }

export function buildAtomicSearchScript(
  activePageExpr: string,
  settleTimeout: number,
  query: string,
  allowLooseFallback: boolean
): string {
    const minScore = allowLooseFallback ? 25 : 60;
    const errorMessage = allowLooseFallback
      ? 'No searchable input found on current page'
      : 'No explicit search entry found on current page';

    return `async page => {
      const activePage = ${activePageExpr};
      await activePage.bringToFront().catch(() => {});
      const originalUrl = activePage.url();
      const originalTitle = await activePage.title().catch(() => '');

      const searchMeta = await activePage.evaluate(({ query, minScore, errorMessage, allowLooseFallback }) => {
        const isVisible = element => {
          if (!(element instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
        };

        const editableCandidates = [
          ...document.querySelectorAll('input:not([type="hidden"]):not([disabled])'),
          ...document.querySelectorAll('textarea:not([disabled])'),
          ...document.querySelectorAll('[contenteditable="true"]'),
          ...document.querySelectorAll('[role="textbox"]'),
          ...document.querySelectorAll('[role="searchbox"]'),
          ...document.querySelectorAll('[role="combobox"]'),
        ].filter(isVisible);

        const keywordPattern = /(search|query|keyword|find|搜|查询|检索)/i;
        const buttonKeywordPattern = /(search|go|submit|搜|查询)/i;

        const scoreCandidate = element => {
          let score = 0;
          const tagName = element.tagName.toLowerCase();
          const type = tagName === 'input' ? (element.getAttribute('type') || 'text').toLowerCase() : tagName;
          const attributes = [
            element.getAttribute('name'),
            element.getAttribute('id'),
            element.getAttribute('placeholder'),
            element.getAttribute('aria-label'),
            element.getAttribute('role'),
            element.getAttribute('enterkeyhint'),
            element.getAttribute('autocomplete'),
            element.getAttribute('title'),
          ].filter(Boolean).join(' ');

          if (type === 'search') score += 80;
          if (type === 'text' || type === 'search') score += 20;
          if (tagName === 'textarea') score -= 15;
          if (keywordPattern.test(attributes)) score += 45;

          const form = element.closest('form');
          if (form) {
            score += 10;
            if ((form.getAttribute('role') || '').toLowerCase() === 'search') score += 40;
            const submitControls = [...form.querySelectorAll('button, input[type="submit"], input[type="button"]')];
            if (submitControls.some(control => buttonKeywordPattern.test(
              [control.textContent, control.getAttribute('value'), control.getAttribute('aria-label')].filter(Boolean).join(' ')
            ))) {
              score += 25;
            }
          }

          if (element === document.activeElement) score += 20;
          const parent = element.parentElement;
          if (parent) {
            const nearbyControls = [...parent.querySelectorAll('button, [role="button"]')];
            if (nearbyControls.length > 0) score += 15;
          }
          return { element, score, tagName, type, attributes };
        };

        const rankedCandidates = editableCandidates.map(scoreCandidate).sort((a, b) => b.score - a.score);
        let target = rankedCandidates.find(c => c.score >= minScore);
        if (!target && allowLooseFallback) {
          const activeCandidate = rankedCandidates.find(c => c.element === document.activeElement);
          if (activeCandidate) target = activeCandidate;
        }
        if (!target && allowLooseFallback) {
          const focusedEditable = document.activeElement;
          if (focusedEditable && editableCandidates.includes(focusedEditable)) {
            target = rankedCandidates.find(c => c.element === focusedEditable);
          }
        }
        if (!target && allowLooseFallback) {
          const likely = rankedCandidates.find(c => c.tagName === 'input' || c.type === 'search' || c.type === 'text');
          if (likely) target = likely;
        }
        if (!target) throw new Error(errorMessage);

        const el = target.element;
        el.focus();
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          const prototype = el instanceof HTMLInputElement ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype;
          const valueSetter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
          valueSetter?.call(el, query);
        } else {
          el.textContent = query;
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));

        const pickSubmitControl = root => {
          if (!(root instanceof Element)) return null;
          const controls = [...root.querySelectorAll('button, input[type="submit"], input[type="button"]')];
          return controls.find(control => {
            if (!(control instanceof HTMLElement) || !isVisible(control)) return false;
            const label = [control.textContent, control.getAttribute('value'), control.getAttribute('aria-label'), control.getAttribute('title')].filter(Boolean).join(' ');
            return buttonKeywordPattern.test(label);
          }) || controls.find(control => control instanceof HTMLElement && isVisible(control)) || null;
        };

        const form = el.closest('form');
        const submitControl = pickSubmitControl(form || el.parentElement || document.body);
        let submitMethod = 'keyboard';
        if (submitControl instanceof HTMLElement) {
          submitControl.click();
          submitMethod = 'button-click';
        } else if (form instanceof HTMLFormElement) {
          if (typeof form.requestSubmit === 'function') {
            form.requestSubmit();
            submitMethod = 'requestSubmit';
          } else {
            form.submit();
            submitMethod = 'submit';
          }
        } else {
          ['keydown', 'keypress', 'keyup'].forEach(type => {
            el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          });
          submitMethod = 'keyboard-event';
        }

        return {
          score: target.score,
          tagName: target.tagName,
          submitMethod,
        };
      }, {
        query: ${JSON.stringify(query)},
        minScore: ${minScore},
        errorMessage: ${JSON.stringify(errorMessage)},
        allowLooseFallback: ${allowLooseFallback ? 'true' : 'false'},
      });

      if (searchMeta?.submitMethod === 'keyboard-event') {
        await activePage.keyboard.press('Enter').catch(() => {});
      }
      await activePage.waitForTimeout(150).catch(() => {});
      await activePage.waitForLoadState('domcontentloaded', { timeout: ${settleTimeout} }).catch(() => {});
      await Promise.race([
        activePage.waitForLoadState('networkidle', { timeout: 1000 }).catch(() => {}),
        activePage.waitForTimeout(500),
      ]);

      const landedUrl = activePage.url();
      const landedTitle = await activePage.title().catch(() => '');
      return JSON.stringify({
        status: 'search-completed',
        ...searchMeta,
        originalUrl,
        landedUrl,
        landedTitle,
        navigationConfirmed: landedUrl !== originalUrl || landedTitle !== originalTitle,
      });
    }`;
  }

export function buildSearchSubmitScript(
  activePageExpr: string,
  settleTimeoutMs: number
): string {
    return `async page => {
      const activePage = ${activePageExpr};
      const settleTimeout = ${settleTimeoutMs};
      const originalUrl = activePage.url();
      const originalTitle = await activePage.title().catch(() => '');

      const submitMeta = await activePage.evaluate(() => {
        const isVisible = element => {
          if (!(element instanceof HTMLElement)) {
            return false;
          }
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.visibility !== 'hidden'
            && style.display !== 'none'
            && rect.width > 0
            && rect.height > 0;
        };
        const isEditable = element => (
          element instanceof HTMLInputElement
          || element instanceof HTMLTextAreaElement
          || element?.isContentEditable === true
          || ['textbox', 'searchbox', 'combobox'].includes(String(element?.getAttribute?.('role') || '').toLowerCase())
        );
        const buttonKeywordPattern = /(search|go|submit|搜|查询|检索|google)/i;
        const candidates = [
          document.activeElement,
          ...document.querySelectorAll('input:not([type="hidden"]):not([disabled])'),
          ...document.querySelectorAll('textarea:not([disabled])'),
          ...document.querySelectorAll('[contenteditable="true"]'),
          ...document.querySelectorAll('[role="textbox"]'),
          ...document.querySelectorAll('[role="searchbox"]'),
          ...document.querySelectorAll('[role="combobox"]'),
        ];
        const target = candidates.find((candidate) => isEditable(candidate) && isVisible(candidate));
        if (!(target instanceof HTMLElement)) {
          throw new Error('No focused search input found after filling query');
        }

        const pickSubmitControl = root => {
          if (!(root instanceof Element)) {
            return null;
          }
          const controls = [
            ...root.querySelectorAll('button, input[type="submit"], input[type="button"]'),
          ];
          return controls.find((control) => {
            if (!(control instanceof HTMLElement) || !isVisible(control)) {
              return false;
            }
            const label = [
              control.textContent,
              control.getAttribute('value'),
              control.getAttribute('aria-label'),
              control.getAttribute('title'),
            ].filter(Boolean).join(' ');
            return buttonKeywordPattern.test(label);
          }) || controls.find((control) => control instanceof HTMLElement && isVisible(control)) || null;
        };

        target.focus();
        const form = target.closest('form');
        const submitControl = pickSubmitControl(form || target.parentElement || document.body);
        if (submitControl instanceof HTMLElement) {
          submitControl.click();
          return {
            submitted: true,
            submitMethod: 'button-click',
            usedForm: Boolean(form),
          };
        }

        if (form instanceof HTMLFormElement) {
          if (typeof form.requestSubmit === 'function') {
            form.requestSubmit();
            return {
              submitted: true,
              submitMethod: 'requestSubmit',
              usedForm: true,
            };
          }
          form.submit();
          return {
            submitted: true,
            submitMethod: 'submit',
            usedForm: true,
          };
        }

        ['keydown', 'keypress', 'keyup'].forEach((type) => {
          target.dispatchEvent(new KeyboardEvent(type, {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
          }));
        });
        return {
          submitted: true,
          submitMethod: 'keyboard-event',
          usedForm: false,
        };
      });

      await activePage.waitForTimeout(150).catch(() => {});
      await activePage.waitForLoadState('domcontentloaded', { timeout: settleTimeout }).catch(() => {});
      await Promise.race([
        activePage.waitForLoadState('networkidle', { timeout: 1000 }).catch(() => {}),
        activePage.waitForTimeout(500),
      ]);

      const landedUrl = activePage.url();
      const landedTitle = await activePage.title().catch(() => '');
      return JSON.stringify({
        ...submitMeta,
        originalUrl,
        landedUrl,
        landedTitle,
        navigationConfirmed: landedUrl !== originalUrl || landedTitle !== originalTitle,
      });
    }`;
  }

export function buildListSearchResultsScript(
  activePageExpr: string,
  settleTimeoutMs: number,
  limit: number,
  policyOverride?: SearchRankingPolicy
): string {
    const policy = policyOverride ?? resolveSearchRankingPolicy();
    const normalizedLimit = Math.max(1, Math.min(limit, policy.maxCandidates));
    const rankingFnSource = buildSharedSearchRankingFunctionSource();
    return `async page => {
      const activePage = ${activePageExpr};
      const settleTimeout = ${settleTimeoutMs};
      await activePage.waitForLoadState('domcontentloaded', { timeout: settleTimeout }).catch(() => {});
      await activePage.waitForLoadState('networkidle', { timeout: settleTimeout }).catch(() => {});
      await activePage.waitForTimeout(500).catch(() => {});

      return await activePage.evaluate(({ limit, policy }) => {
        ${rankingFnSource}
        const { ranked, filteredAdCount, host } = rankAndTagSearchResults(policy, limit);
        const results = ranked.map((item, idx) => ({
          rank: idx + 1,
          text: item.text,
          href: item.href,
          score: item.score,
        }));

        return JSON.stringify({
          host,
          candidateCount: results.length,
          filteredAdCount,
          results,
        });
      }, { limit: ${normalizedLimit}, policy: ${JSON.stringify(policy)} });
    }`;
  }

export function buildClickSearchResultScript(
  activePageExpr: string,
  settleTimeoutMs: number,
  index: number,
  policyOverride?: SearchRankingPolicy
): string {
    const policy = policyOverride ?? resolveSearchRankingPolicy();
    const normalizedIndex = Math.max(index, 1);
    const rankingFnSource = buildSharedSearchRankingFunctionSource();
    return `async page => {
      const activePage = ${activePageExpr};
      const settleTimeout = ${settleTimeoutMs};
      await activePage.waitForLoadState('domcontentloaded', { timeout: settleTimeout }).catch(() => {});
      const originalUrl = await activePage.url();
      const originalTitle = await activePage.title().catch(() => '');
      await Promise.race([
        activePage.waitForLoadState('networkidle', { timeout: 1000 }).catch(() => {}),
        activePage.waitForTimeout(500),
      ]);

      let selected = await activePage.evaluate(({ targetIndex, flagAttr }) => {
        const target = document.querySelector(\`[\${flagAttr}="\${targetIndex}"]\`);
        if (!(target instanceof HTMLAnchorElement)) {
          return null;
        }
        return {
          selectedText: (target.innerText || target.textContent || '').replace(/\\s+/g, ' ').trim(),
          selectedHref: target.href || target.getAttribute('href') || '',
          host: location.hostname,
        };
      }, { targetIndex: ${normalizedIndex}, flagAttr: ${JSON.stringify(policy.flagAttr)} });

      if (!selected) {
        selected = await activePage.evaluate(({ targetIndex, policy }) => {
          ${rankingFnSource}
          const { ranked, filteredAdCount, host } = rankAndTagSearchResults(policy, policy.maxCandidates);
          if (ranked.length < targetIndex) {
            throw new Error(\`Search result index out of range; only found \${ranked.length} organic ranked candidates (filtered \${filteredAdCount} ads)\`);
          }
          const chosen = ranked[targetIndex - 1];
          return {
            selectedText: chosen.text,
            selectedHref: chosen.href,
            candidateCount: ranked.length,
            filteredAdCount,
            score: chosen.score,
            host,
          };
        }, { targetIndex: ${normalizedIndex}, policy: ${JSON.stringify(policy)} });
      }

      const target = activePage.locator(\`[${policy.flagAttr}="${normalizedIndex}"]\`).first();
      const pageCountBefore = page.context().pages().length;
      const popupPromise = page.context().waitForEvent('page', { timeout: 5000 }).catch(() => null);
      await target.scrollIntoViewIfNeeded().catch(() => {});
      await activePage.waitForTimeout(200).catch(() => {});
      await target.click({ force: true });
      const popup = await popupPromise;
      if (popup) {
        await popup.waitForLoadState('domcontentloaded', { timeout: settleTimeout }).catch(() => {});
        await popup.evaluate(() => { window.focus(); }).catch(() => {});
        await popup.waitForTimeout(300).catch(() => {});
        await popup.bringToFront().catch(() => {});
        return JSON.stringify({
          openedNewPage: true,
          landedUrl: await popup.url(),
          title: await popup.title().catch(() => ''),
          pageCount: page.context().pages().length,
          ...selected,
          navigationConfirmed: true,
        });
      }

      await activePage.waitForLoadState('domcontentloaded', { timeout: settleTimeout }).catch(() => {});
      await activePage.waitForTimeout(500).catch(() => {});
      await activePage.evaluate(() => { window.focus(); }).catch(() => {});
      await activePage.waitForTimeout(300).catch(() => {});
      await activePage.bringToFront().catch(() => {});

      const landedUrl = await activePage.url();
      const title = await activePage.title().catch(() => '');
      const navigationConfirmed = landedUrl !== originalUrl || title !== originalTitle;

      if (!navigationConfirmed) {
        const allPages = page.context().pages();
        if (allPages.length > pageCountBefore) {
          const newTab = allPages[allPages.length - 1];
          await newTab.waitForLoadState('domcontentloaded', { timeout: settleTimeout }).catch(() => {});
          await newTab.bringToFront().catch(() => {});
          return JSON.stringify({
            openedNewPage: true,
            landedUrl: await newTab.url(),
            title: await newTab.title().catch(() => ''),
            pageCount: allPages.length,
            ...selected,
            navigationConfirmed: true,
          });
        }
        throw new Error(\`Click did not navigate away from current page; host=\${selected.host}; target=\${selected.selectedText}; href=\${selected.selectedHref}\`);
      }

      return JSON.stringify({
        openedNewPage: false,
        landedUrl,
        title,
        pageCount: page.context().pages().length,
        ...selected,
        navigationConfirmed,
      });
    }`;
  }
