/**
 * Shared capture-profile helpers used by both Playwright CLI and SDK adapters
 * so HTML cloning/serialization and screenshot capture strictly follow the
 * declared capture profile and environment policy overrides.
 */

type CaptureProfileLike = {
  profile?: string;
  capture?: {
    html?: boolean;
    mainContent?: boolean;
    fullPage?: boolean;
  };
  readiness?: {
    visualReadyTimeoutMs?: number;
  };
  limits?: {
    htmlBytes?: number;
  };
};

const NON_HTML_CAPTURE_ACTIONS = new Set(['wait', 'screenshot']);
const DEFAULT_FULL_PAGE_PROFILES = ['article', 'document', 'report'];
const DEFAULT_VISUAL_READY_TIMEOUT_MS = 1_500;
const MAX_VISUAL_READY_TIMEOUT_MS = 10_000;

function parseBooleanEnv(raw?: string): boolean | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return undefined;
}

function parseCsvEnv(raw?: string): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const items = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function boundedInteger(raw: unknown, fallback: number, min: number, max: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

export function shouldCapturePageHtml(input: {
  action: string;
  captureProfile?: Record<string, unknown>;
  artifactsEnabled?: boolean;
}): boolean {
  if (NON_HTML_CAPTURE_ACTIONS.has(input.action)) {
    return false;
  }
  const hasProfile = Boolean(input.captureProfile);
  const extractionEnabled = process.env.BROWSER_CONTENT_EXTRACTION_ENABLED !== 'false';
  const needArtifacts = Boolean(input.artifactsEnabled) || (extractionEnabled && hasProfile);
  if (!needArtifacts) {
    return false;
  }
  const profile = input.captureProfile as CaptureProfileLike | undefined;
  const captureFlags = profile?.capture;
  if (!captureFlags) {
    return true;
  }
  return captureFlags.html === true || captureFlags.mainContent === true;
}

export function resolveHtmlCaptureLimit(
  captureProfile?: Record<string, unknown>,
  configuredMaxChars = 1_000_000
): number {
  const raw = (captureProfile as CaptureProfileLike | undefined)?.limits?.htmlBytes;
  const candidate = Number(raw);
  if (Number.isFinite(candidate) && candidate > 0) {
    return Math.min(Math.floor(candidate), configuredMaxChars);
  }
  return configuredMaxChars;
}

export function resolveScreenshotFullPage(input: {
  captureProfile?: Record<string, unknown>;
  explicitFullPage?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (typeof input.explicitFullPage === 'boolean') {
    return input.explicitFullPage;
  }
  const profile = input.captureProfile as CaptureProfileLike | undefined;
  if (typeof profile?.capture?.fullPage === 'boolean') {
    return profile.capture.fullPage;
  }
  const env = input.env ?? process.env;
  const envDefault = parseBooleanEnv(env.BROWSER_SCREENSHOT_FULL_PAGE_DEFAULT);
  if (typeof envDefault === 'boolean') {
    return envDefault;
  }
  const fullPageProfiles = new Set(
    parseCsvEnv(env.BROWSER_SCREENSHOT_FULL_PAGE_PROFILES) ?? DEFAULT_FULL_PAGE_PROFILES
  );
  const profileName = typeof profile?.profile === 'string' ? profile.profile.trim().toLowerCase() : '';
  if (profileName && fullPageProfiles.has(profileName)) {
    return true;
  }
  return profile?.capture?.mainContent === true;
}

export function resolveScreenshotVisualReadyTimeoutMs(
  captureProfile?: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): number {
  const profile = captureProfile as CaptureProfileLike | undefined;
  const envDefault = boundedInteger(
    env.BROWSER_SCREENSHOT_VISUAL_READY_TIMEOUT_MS,
    DEFAULT_VISUAL_READY_TIMEOUT_MS,
    0,
    MAX_VISUAL_READY_TIMEOUT_MS
  );
  return boundedInteger(
    profile?.readiness?.visualReadyTimeoutMs,
    envDefault,
    0,
    MAX_VISUAL_READY_TIMEOUT_MS
  );
}

/**
 * Returns a best-effort browser-side evaluate function source that waits up to
 * `timeoutMs` for web fonts and pending images to finish loading and paints two
 * animation frames before taking a screenshot.
 */
export function buildVisualReadyWaitSnippet(
  activePageExpr: string,
  timeoutMs: number,
  checkAllImages: boolean
): string {
  if (timeoutMs <= 0) {
    return '';
  }
  return `await ${activePageExpr}.evaluate(({ maxWaitMs, allImages }) => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const waitFrames = () => new Promise((resolve) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      } else {
        setTimeout(resolve, 32);
      }
    });
    const waitForMedia = async () => {
      const tasks = [];
      if (document.fonts && document.fonts.ready) {
        tasks.push(document.fonts.ready.catch(() => {}));
      }
      const imgs = Array.from(document.images || []);
      const pendingImgs = imgs.filter((img) => {
        if (!img || img.complete) return false;
        const src = img.currentSrc || img.getAttribute('src') || '';
        if (!src) return false;
        if (allImages) return (img.getAttribute('loading') || '').toLowerCase() !== 'lazy';
        const rect = img.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.top < window.innerHeight && rect.bottom > 0;
      });
      for (const img of pendingImgs) {
        tasks.push(new Promise((resolve) => {
          const done = () => resolve();
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
        }));
      }
      if (tasks.length > 0) {
        await Promise.all(tasks);
      }
      await waitFrames();
    };
    return Promise.race([waitForMedia(), sleep(maxWaitMs)]).then(() => true).catch(() => false);
  }, { maxWaitMs: ${Math.floor(timeoutMs)}, allImages: ${checkAllImages ? 'true' : 'false'} }).catch(() => {});`;
}

/**
 * Reusable Playwright Page helper for SDK adapters to wait for fonts/images
 * before taking a screenshot without throwing on slow third-party resources.
 */
export async function waitForVisualReadinessOnPage(
  page: { evaluate: <T, A>(fn: (arg: A) => T | Promise<T>, arg: A) => Promise<T> },
  timeoutMs: number,
  checkAllImages: boolean
): Promise<void> {
  if (timeoutMs <= 0) return;
  await page
    .evaluate(
      ({ maxWaitMs, allImages }) => {
        const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        const waitFrames = () =>
          new Promise<void>((resolve) => {
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            } else {
              setTimeout(resolve, 32);
            }
          });
        const waitForMedia = async () => {
          const tasks: Array<Promise<unknown>> = [];
          const fonts = (document as Document & { fonts?: { ready?: Promise<unknown> } }).fonts;
          if (fonts?.ready) {
            tasks.push(fonts.ready.catch(() => {}));
          }
          const pendingImgs = Array.from(document.images || []).filter((img) => {
            if (!img || img.complete) return false;
            const src = img.currentSrc || img.getAttribute('src') || '';
            if (!src) return false;
            if (allImages) return (img.getAttribute('loading') || '').toLowerCase() !== 'lazy';
            const rect = img.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && rect.top < window.innerHeight && rect.bottom > 0;
          });
          for (const img of pendingImgs) {
            tasks.push(
              new Promise<void>((resolve) => {
                img.addEventListener('load', () => resolve(), { once: true });
                img.addEventListener('error', () => resolve(), { once: true });
              })
            );
          }
          if (tasks.length > 0) {
            await Promise.all(tasks);
          }
          await waitFrames();
        };
        return Promise.race([waitForMedia(), sleep(maxWaitMs)])
          .then(() => true)
          .catch(() => false);
      },
      { maxWaitMs: Math.floor(timeoutMs), allImages: checkAllImages }
    )
    .catch(() => {});
}
