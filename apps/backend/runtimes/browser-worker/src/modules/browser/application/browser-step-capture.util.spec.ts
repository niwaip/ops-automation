import {
  buildVisualReadyWaitSnippet,
  resolveHtmlCaptureLimit,
  resolveScreenshotFullPage,
  resolveScreenshotVisualReadyTimeoutMs,
  shouldCapturePageHtml,
} from './browser-step-capture.util';

describe('browser-step-capture.util', () => {
  it('skips HTML capture when captureProfile disables html and mainContent', () => {
    expect(
      shouldCapturePageHtml({
        action: 'smart_search',
        artifactsEnabled: true,
        captureProfile: {
          profile: 'raw',
          capture: { html: false, mainContent: false, screenshot: true },
        },
      })
    ).toBe(false);
  });

  it('captures HTML when mainContent is requested even if html artifact is false', () => {
    expect(
      shouldCapturePageHtml({
        action: 'click_result',
        artifactsEnabled: true,
        captureProfile: {
          profile: 'article',
          capture: { html: false, mainContent: true, screenshot: true },
        },
      })
    ).toBe(true);
  });

  it('never captures HTML for wait or screenshot actions', () => {
    expect(
      shouldCapturePageHtml({
        action: 'screenshot',
        artifactsEnabled: true,
        captureProfile: { capture: { html: true, mainContent: true } },
      })
    ).toBe(false);
  });

  it('preserves legacy behavior when captureProfile omits capture flags', () => {
    expect(
      shouldCapturePageHtml({
        action: 'navigate',
        artifactsEnabled: true,
        captureProfile: { profile: 'raw' },
      })
    ).toBe(true);
  });

  it('clamps capture limit to the smaller of profile limit and configured max', () => {
    expect(
      resolveHtmlCaptureLimit({ limits: { htmlBytes: 200_000 } }, 1_000_000)
    ).toBe(200_000);
    expect(
      resolveHtmlCaptureLimit({ limits: { htmlBytes: 5_000_000 } }, 1_000_000)
    ).toBe(1_000_000);
  });

  describe('resolveScreenshotFullPage', () => {
    it('defaults to fullPage for article/mainContent profiles and viewport for raw profiles', () => {
      expect(
        resolveScreenshotFullPage({
          captureProfile: { profile: 'article', capture: { mainContent: true } },
          env: {},
        })
      ).toBe(true);
      expect(
        resolveScreenshotFullPage({
          captureProfile: { profile: 'raw', capture: { mainContent: false } },
          env: {},
        })
      ).toBe(false);
    });

    it('prefers explicit parameter and captureProfile.capture.fullPage over defaults', () => {
      expect(
        resolveScreenshotFullPage({
          explicitFullPage: false,
          captureProfile: { profile: 'article', capture: { fullPage: true } },
          env: {},
        })
      ).toBe(false);
      expect(
        resolveScreenshotFullPage({
          captureProfile: { profile: 'raw', capture: { fullPage: true } },
          env: {},
        })
      ).toBe(true);
    });

    it('respects environment overrides for default and fullPage profiles', () => {
      expect(
        resolveScreenshotFullPage({
          captureProfile: { profile: 'raw' },
          env: { BROWSER_SCREENSHOT_FULL_PAGE_DEFAULT: 'true' },
        })
      ).toBe(true);
      expect(
        resolveScreenshotFullPage({
          captureProfile: { profile: 'custom-detail' },
          env: { BROWSER_SCREENSHOT_FULL_PAGE_PROFILES: 'custom-detail,report' },
        })
      ).toBe(true);
    });
  });

  describe('visual readiness helpers', () => {
    it('resolves bounded visual readiness timeout from profile or env', () => {
      expect(resolveScreenshotVisualReadyTimeoutMs(undefined, {})).toBe(1500);
      expect(
        resolveScreenshotVisualReadyTimeoutMs(
          undefined,
          { BROWSER_SCREENSHOT_VISUAL_READY_TIMEOUT_MS: '2200' }
        )
      ).toBe(2200);
      expect(
        resolveScreenshotVisualReadyTimeoutMs(
          { readiness: { visualReadyTimeoutMs: 800 } },
          { BROWSER_SCREENSHOT_VISUAL_READY_TIMEOUT_MS: '2200' }
        )
      ).toBe(800);
      expect(
        resolveScreenshotVisualReadyTimeoutMs(
          { readiness: { visualReadyTimeoutMs: 0 } },
          {}
        )
      ).toBe(0);
    });

    it('emits empty snippet when disabled and bounded fonts/images wait when enabled', () => {
      expect(buildVisualReadyWaitSnippet('activePage', 0, true)).toBe('');
      const snippet = buildVisualReadyWaitSnippet('activePage', 1500, true);
      expect(snippet).toContain('document.fonts.ready');
      expect(snippet).toContain('document.images');
      expect(snippet).toContain('requestAnimationFrame');
      expect(snippet).toContain('maxWaitMs: 1500');
      expect(snippet).toContain('allImages: true');
    });
  });
});
