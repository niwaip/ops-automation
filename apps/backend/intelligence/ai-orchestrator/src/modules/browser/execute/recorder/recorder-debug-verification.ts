import type { BrowserCommand } from '../../intent';
import type {
  BrowserExecuteResponse,
  RecorderDebugObservation,
  RecorderGroundedTarget,
  RecorderGrounding,
  RecorderIntent,
  RecorderObservedNode,
  RecorderObservationDiff,
  RecorderVerification,
  RecorderVerificationCheck,
  RecorderVerifierType,
} from '../recorder-debug.types';

type RecorderDebugStatus = 'executed' | 'answer' | 'question' | 'completed';

export interface RecorderVerificationContext {
  kind: 'action' | 'answer' | 'question';
  status: RecorderDebugStatus;
  intent: RecorderIntent;
  commands: BrowserCommand[];
  execution?: BrowserExecuteResponse;
  beforeObservation?: RecorderDebugObservation;
  observation?: RecorderDebugObservation;
  diff?: RecorderObservationDiff;
  grounding?: RecorderGrounding;
  exportArtifacts?: boolean;
}

export function buildRecorderVerification(
  input: RecorderVerificationContext
): RecorderVerification {
  const routed = routeVerifier(input.intent, input.commands, input.kind);
  const checks = buildChecks(routed.verifier, input);
  const confidence = calculateConfidence(checks);
  const hasRequiredFailure = checks.some((check) => check.required && check.passed === false);
  const { success, level } = resolveVerificationSuccess(input.kind, input.status, checks);

  return {
    verifier: routed.verifier,
    routeReason: routed.routeReason,
    level,
    success,
    confidence: hasRequiredFailure ? Math.min(confidence, 0.49) : confidence,
    checks,
    ...(resolveFailureReason(checks, success)
      ? { failureReason: resolveFailureReason(checks, success) }
      : {}),
  };
}

function routeVerifier(
  intent: RecorderIntent,
  commands: BrowserCommand[],
  kind: 'action' | 'answer' | 'question'
): { verifier: RecorderVerifierType; routeReason: RecorderVerification['routeReason'] } {
  if (kind !== 'action') {
    return { verifier: 'observation-answer', routeReason: 'fallback' };
  }
  if (
    commands.some((command) => ['search', 'smart_search'].includes(command.tool)) ||
    commands.some((command) => command.tool === 'click_result')
  ) {
    return { verifier: 'search-result-open', routeReason: 'goal-pattern' };
  }
  if (intent.actionType === 'navigate') {
    return { verifier: 'navigate', routeReason: 'actionType' };
  }
  // Goal-pattern verifiers run before the actionType-based `fill` route so that
  // multi-step flows whose first command is a `fill` (e.g. 填写用户名/密码后点击登录)
  // are verified as a form submit rather than as a standalone fill, which would
  // otherwise observe the input boxes disappearing after page navigation and drop
  // confidence below 100% even when the migration succeeded.
  if (shouldUseDetailOpenVerifier(intent, commands)) {
    return { verifier: 'detail-open', routeReason: 'goal-pattern' };
  }
  if (shouldUseFormSubmitVerifier(intent, commands)) {
    return { verifier: 'form-submit', routeReason: 'goal-pattern' };
  }
  if (intent.actionType === 'fill') {
    return { verifier: 'fill', routeReason: 'actionType' };
  }
  if (intent.actionType === 'select') {
    return { verifier: 'select', routeReason: 'goal-pattern' };
  }
  if (commands[0]?.tool === 'click') {
    return { verifier: 'click', routeReason: 'command-family' };
  }
  return { verifier: 'observation-answer', routeReason: 'fallback' };
}

function buildChecks(
  verifier: RecorderVerifierType,
  input: RecorderVerificationContext
): RecorderVerificationCheck[] {
  const changed = Boolean(
    input.diff?.urlChanged ||
      input.diff?.titleChanged ||
      input.diff?.interactiveNodeChanges?.length ||
      input.diff?.regionChanges?.length ||
      input.diff?.salientTextChanges?.length
  );
  const targetVisible = input.grounding?.chosenTarget
    ? isGroundedTargetVisible(
        input.grounding.chosenTarget,
        input.beforeObservation,
        input.observation
      )
    : undefined;
  const inputWriteState = evaluateRequestedValueWrite(input);
  const targetSelectedState = evaluateTargetSelection(input);
  const detailChanged = didDetailViewChange(input.diff);
  const isExportOnly = Boolean(input.exportArtifacts) && !input.execution;
  const checks: RecorderVerificationCheck[] = [
    {
      code: 'tool_command_succeeded',
      level: 'tool',
      passed: isExportOnly
        ? true
        : Boolean(input.execution?.success),
      message: isExportOnly
        ? '导出轮次无需浏览器执行。'
        : input.execution?.success
          ? '浏览器命令执行成功。'
          : '浏览器命令未成功执行。',
      required: isExportOnly ? false : true,
      weight: 3,
      evidencePath: 'evidence.toolExecution.success',
    },
  ];

  if (isExportOnly) {
    checks.push({
      code: 'export_artifacts_generated',
      level: 'goal',
      passed: true,
      message: '已生成 CLI 脚本和 skill 草稿。',
      required: true,
      weight: 3,
    });
    return checks;
  }

  if (verifier === 'navigate') {
    const expectedUrl = input.commands.find((command) => command.tool === 'navigate')?.params.url;
    const observedUrl = input.observation?.currentPageUrl;
    const reachedExpectedUrl = urlsRepresentSamePage(expectedUrl, observedUrl);
    const hasExplicitPathMismatch = hasExplicitNavigationPathMismatch(expectedUrl, observedUrl);
    const pageChanged = Boolean(input.diff?.urlChanged || input.diff?.titleChanged);
    checks.push({
      code: 'url_changed',
      level: 'page',
      passed: reachedExpectedUrl || (!hasExplicitPathMismatch && pageChanged),
      message: reachedExpectedUrl
        ? '当前页面已到达导航目标。'
        : hasExplicitPathMismatch
          ? '页面 URL 虽已变化，但停留在站点首页，未到达指定目标路径。'
          : pageChanged
            ? '页面 URL 或标题已变化。'
            : '页面 URL 未变化，且未确认到达导航目标。',
      required: true,
      weight: 3,
      evidencePath: 'evidence.diff.urlChanged',
    });
    return checks;
  }

  if (verifier === 'search-result-open') {
    const hasSearchCommand = input.commands.some((command) =>
      ['search', 'smart_search'].includes(command.tool)
    );
    const hasClickResultCommand = input.commands.some((command) =>
      command.tool === 'click_result'
    );
    const initialUrl =
      input.commands.find((command) => command.tool === 'navigate')?.params.url ||
      input.beforeObservation?.currentPageUrl;
    const observedUrl = input.observation?.currentPageUrl;
    const executionOpenedNewPage = Boolean(
      input.execution?.results?.some(
        (r) => r?.data?.openedNewPage === true || r?.openedNewPage === true
      )
    );
    const urlChanged = Boolean(
      input.diff?.urlChanged ||
        (typeof initialUrl === 'string' &&
          typeof observedUrl === 'string' &&
          initialUrl.trim() &&
          observedUrl.trim() &&
          !urlsRepresentSamePage(initialUrl, observedUrl))
    );
    const landedResultUrl = (input.execution?.results?.map(
      (r) => (r?.data?.landedUrl || r?.landedUrl) as string | undefined
    ).find((u) => typeof u === 'string' && u.trim())) || undefined;

    const landedResultTitle = (input.execution?.results?.map(
      (r) => (r?.data?.title || r?.title) as string | undefined
    ).find((t) => typeof t === 'string' && t.trim())) || undefined;

    const isLandedOnTarget = Boolean(
      (landedResultUrl && observedUrl && urlsRepresentSamePage(landedResultUrl, observedUrl)) ||
      (landedResultTitle && input.observation?.pageTitle && input.observation.pageTitle.includes(landedResultTitle))
    );

    const observationConfirmedNewPage = Boolean(
      landedResultUrl
        ? isLandedOnTarget
        : (urlChanged || input.diff?.titleChanged) && (!initialUrl || !observedUrl || !urlsRepresentSamePage(initialUrl, observedUrl))
    );

    const openedResult = Boolean(
      isLandedOnTarget ||
      (executionOpenedNewPage ? observationConfirmedNewPage : (urlChanged || input.diff?.titleChanged))
    );

    if (hasSearchCommand) {
      checks.push({
        code: 'search_submitted',
        level: 'page',
        passed: Boolean(input.execution?.success),
        message: input.execution?.success ? '搜索动作已成功执行。' : '搜索动作未成功执行。',
        required: true,
        weight: 2,
        evidencePath: 'evidence.toolExecution.commands',
      });
    }

    if (hasClickResultCommand) {
      const observationMismatched = Boolean(
        (executionOpenedNewPage && !urlChanged && !input.diff?.titleChanged) ||
        (landedResultUrl && !isLandedOnTarget)
      );
      checks.push({
        code: 'result_opened',
        level: 'goal',
        passed: openedResult ? true : false,
        message: openedResult
          ? '已观察到搜索结果页面或目标详情页，且执行与观察一致。'
          : observationMismatched
            ? '工具已执行点击，但当前观察视图未到达目标页面（执行与观察不一致，未观察到目标页面）。'
            : '点击结果后未观察到页面变化或新标签页（未达到目标页面）。',
        required: true,
        weight: 3,
        evidencePath: 'evidence.after.currentPageUrl',
      });
    } else {
      checks.push({
        code: 'result_opened',
        level: 'goal',
        passed: openedResult ? true : input.execution?.success ? 'unknown' : false,
        message: openedResult
          ? '已观察到搜索结果页面或目标详情页。'
          : '搜索执行成功，但尚未取得足够页面证据确认结果已打开。',
        required: false,
        weight: 3,
        evidencePath: 'evidence.after.currentPageUrl',
      });
    }
    return checks;
  }

  if (verifier === 'fill') {
    checks.push({
      code: 'target_visible',
      level: 'page',
      passed: typeof targetVisible === 'boolean' ? targetVisible : 'unknown',
      message: targetVisible ? '输入目标仍可见。' : '输入目标可见性不明确。',
      weight: 1,
      evidencePath: 'grounding.chosenTarget',
    });
    checks.push({
      code: 'input_value_written',
      level: 'page',
      passed: inputWriteState,
      message:
        inputWriteState === true
          ? '已在目标输入框中观察到请求值。'
          : inputWriteState === false
            ? '请求值出现在非目标输入框，或目标输入框未写入该值。'
            : '尚未可靠观察到目标输入框的值变化。',
      required: true,
      weight: 3,
      evidencePath: 'evidence.diff.interactiveNodeChanges',
    });
    return checks;
  }

  if (verifier === 'detail-open') {
    checks.push({
      code: 'target_visible',
      level: 'page',
      passed: typeof targetVisible === 'boolean' ? targetVisible : 'unknown',
      message: targetVisible ? '详情入口在执行前后可被定位。' : '详情入口可见性不明确。',
      weight: 1,
      evidencePath: 'grounding.chosenTarget',
    });
    checks.push({
      code: 'url_changed',
      level: 'page',
      passed:
        typeof input.diff?.urlChanged === 'boolean' || typeof input.diff?.titleChanged === 'boolean'
          ? Boolean(input.diff?.urlChanged || input.diff?.titleChanged)
          : 'unknown',
      message:
        input.diff?.urlChanged || input.diff?.titleChanged
          ? '已观察到详情页路由变化。'
          : '未观察到明确的详情页路由变化。',
      weight: 2,
      evidencePath: 'evidence.diff.urlChanged',
    });
    checks.push({
      code: 'detail_panel_changed',
      level: 'page',
      passed: detailChanged ? true : input.observation ? false : 'unknown',
      message: detailChanged ? '详情区域或详情页关键信息已变化。' : '尚未观察到明确的详情区域变化。',
      required: true,
      weight: 3,
      evidencePath: 'evidence.diff',
    });
    return checks;
  }

  if (verifier === 'form-submit') {
    checks.push({
      code: 'url_changed',
      level: 'page',
      passed:
        typeof input.diff?.urlChanged === 'boolean' || typeof input.diff?.titleChanged === 'boolean'
          ? Boolean(input.diff?.urlChanged || input.diff?.titleChanged)
          : 'unknown',
      message:
        input.diff?.urlChanged || input.diff?.titleChanged
          ? '提交后页面已发生路由或标题变化。'
          : '未观察到提交后的页面路由或标题变化。',
      weight: 2,
      evidencePath: 'evidence.diff.urlChanged',
    });
    checks.push({
      code: 'node_state_changed',
      level: 'page',
      passed: changed ? true : input.execution?.success ? 'unknown' : false,
      message: changed ? '提交后页面已观察到状态变化。' : '尚未观察到明确的页面变化。',
      required: true,
      weight: 3,
      evidencePath: 'evidence.diff',
    });
    checks.push({
      code: 'confirmation_required',
      level: 'goal',
      passed: hasBlockingOverlay(input.observation) ? false : true,
      message: hasBlockingOverlay(input.observation)
        ? '检测到阻塞型确认弹窗，需用户确认后才能继续。'
        : '未检测到阻塞型确认弹窗。',
      weight: 2,
      evidencePath: 'evidence.after.facts',
    });
    return checks;
  }

  if (verifier === 'select') {
    checks.push({
      code: 'target_visible',
      level: 'page',
      passed: typeof targetVisible === 'boolean' ? targetVisible : 'unknown',
      message: targetVisible ? '候选目标仍可见。' : '候选目标可见性不明确。',
      weight: 1,
    });
    checks.push({
      code: 'target_selected',
      level: 'page',
      passed: targetSelectedState,
      message:
        targetSelectedState === true
          ? '观察到目标进入选中态。'
          : targetSelectedState === false
            ? '观察到其他节点变化，但目标本身未进入选中态。'
            : '尚未观察到明确的目标选中态变化。',
      required: true,
      weight: 3,
      evidencePath: 'evidence.diff.interactiveNodeChanges',
    });
    checks.push({
      code: 'detail_panel_changed',
      level: 'page',
      passed: detailChanged ? true : 'unknown',
      message: detailChanged ? '详情区域或关键信息已变化。' : '详情区域变化不明确。',
      weight: 2,
      evidencePath: 'evidence.diff.regionChanges',
    });
    checks.push({
      code: 'list_count_changed',
      level: 'page',
      passed: hasListCountChange(input.diff) ? true : input.execution?.success ? 'unknown' : false,
      message: hasListCountChange(input.diff)
        ? '观察到列表条目数量变化。'
        : '尚未观察到列表条目数量变化。',
      weight: 1,
      evidencePath: 'evidence.diff.regionChanges',
    });
    checks.push({
      code: 'blocking_overlay_detected',
      level: 'page',
      passed: hasBlockingOverlay(input.observation) ? false : true,
      message: hasBlockingOverlay(input.observation)
        ? '检测到阻塞型弹窗，可能影响后续交互。'
        : '未检测到阻塞型弹窗。',
      weight: 1,
      evidencePath: 'evidence.after.facts',
    });
    return checks;
  }

  if (verifier === 'click') {
    checks.push({
      code: 'target_visible',
      level: 'page',
      passed: typeof targetVisible === 'boolean' ? targetVisible : 'unknown',
      message: targetVisible ? '点击目标可见。' : '点击目标可见性不明确。',
      weight: 1,
    });
    checks.push({
      code: 'node_state_changed',
      level: 'page',
      // Not required: many valid clicks (menu expand, tab switch, input focus, row select)
      // do not produce an observable DOM diff within the observation window.  The browser
      // tool reporting success is the authoritative signal; page-observation is supporting
      // evidence only.  Marking this required caused spurious "验证失败" for actions that
      // actually worked fine in the browser.
      passed: changed ? true : input.execution?.success ? 'unknown' : false,
      message: changed ? '页面已观察到状态变化。' : '尚未观察到明确的页面变化（工具执行结果为主要依据）。',
      weight: 2,
      evidencePath: 'evidence.diff',
    });
    checks.push({
      code: 'blocking_overlay_detected',
      level: 'page',
      passed: hasBlockingOverlay(input.observation) ? false : true,
      message: hasBlockingOverlay(input.observation)
        ? '检测到阻塞型弹窗，可能影响后续交互。'
        : '未检测到阻塞型弹窗。',
      weight: 1,
      evidencePath: 'evidence.after.facts',
    });
    return checks;
  }

  checks.push({
    code: 'intent_alignment',
    level: 'goal',
    passed: input.observation ? true : 'unknown',
    message: input.observation ? '当前回答基于最新 observation。' : '缺少最新 observation 作为回答依据。',
    weight: 2,
    evidencePath: 'evidence.after',
  });
  return checks;
}

function normalizeUrlPath(path: string): string {
  return path.replace(/\/+$/, '') || '/';
}

function tryParseUrl(value: unknown): URL | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed);
  } catch {
    return null;
  }
}

function urlsRepresentSamePage(expected: unknown, actual: unknown): boolean {
  const left = tryParseUrl(expected);
  const right = tryParseUrl(actual);
  if (left && right) {
    return (
      left.hostname.toLowerCase() === right.hostname.toLowerCase() &&
      normalizeUrlPath(left.pathname) === normalizeUrlPath(right.pathname)
    );
  }
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  const expectedValue = expected.trim();
  const actualValue = actual.trim();
  if (!expectedValue || !actualValue) return false;
  return expectedValue.replace(/\/+$/, '') === actualValue.replace(/\/+$/, '');
}

function hasExplicitNavigationPathMismatch(expected: unknown, actual: unknown): boolean {
  const left = tryParseUrl(expected);
  const right = tryParseUrl(actual);
  if (!left || !right) return false;
  return (
    left.hostname.toLowerCase() === right.hostname.toLowerCase() &&
    normalizeUrlPath(left.pathname) !== '/' &&
    normalizeUrlPath(right.pathname) === '/'
  );
}

function resolveVerificationSuccess(
  kind: 'action' | 'answer' | 'question',
  status: RecorderDebugStatus,
  checks: RecorderVerificationCheck[]
): { success: RecorderVerification['success']; level: RecorderVerification['level'] } {
  if (kind === 'question') {
    return { success: 'unknown', level: 'goal' };
  }
  if (status === 'question') {
    return { success: false, level: 'goal' };
  }

  const layers: Array<RecorderVerification['level']> = ['tool', 'page', 'goal'];
  for (const layer of layers) {
    const layerChecks = checks.filter((check) => (check.level || 'goal') === layer);
    if (layerChecks.length === 0) {
      continue;
    }

    const layerHasRequiredFailure = layerChecks.some(
      (check) => check.required && check.passed === false
    );
    const layerAllPassed = layerChecks.every((check) => check.passed === true);

    // A required check explicitly failing is a hard failure for this layer.
    if (layerHasRequiredFailure) {
      return { success: false, level: layer };
    }

    // Any other non-passing result (unknown, partial, or a non-required false)
    // means we have partial evidence — not a hard failure.  Callers (e.g.
    // resolveOutcomeStatus) map 'partial' to a yellow/warning state rather than
    // a red/error state, which matches the recording UX requirement:
    // "只有明确出错的才提示出错".
    if (!layerAllPassed) {
      return { success: 'partial', level: layer };
    }
  }

  return { success: true, level: 'goal' };
}

function calculateConfidence(checks: RecorderVerificationCheck[]): number {
  const totalWeight = checks.reduce((sum, check) => sum + (check.weight || 1), 0);
  if (totalWeight <= 0) {
    return 0;
  }
  const score = checks.reduce((sum, check) => {
    const weight = check.weight || 1;
    const value =
      check.passed === true ? 1 : check.passed === 'partial' ? 0.5 : check.passed === 'unknown' ? 0.25 : 0;
    return sum + value * weight;
  }, 0);
  return Number((score / totalWeight).toFixed(2));
}

function resolveFailureReason(
  checks: RecorderVerificationCheck[],
  success: RecorderVerification['success']
): string | undefined {
  if (success === true) {
    return undefined;
  }
  return checks.find((check) => check.required && check.passed === false)?.message;
}

function evaluateRequestedValueWrite(
  input: RecorderVerificationContext
): boolean | 'unknown' {
  const requestedValue = extractRequestedValue(input.commands);
  if (!requestedValue) {
    return input.execution?.success ? 'unknown' : false;
  }

  const target = input.grounding?.chosenTarget;
  const targetNodeAfter = target ? findObservedTargetNode(input.observation, target) : undefined;
  const targetChange = target ? findGroundedTargetChange(input.diff, target) : undefined;

  if (matchesRequestedValue(targetNodeAfter?.value, requestedValue)) {
    return true;
  }
  if (targetChange?.fieldsChanged.includes('value')) {
    return matchesRequestedValue(targetChange.after?.value, requestedValue);
  }
  if (didOtherNodeReceiveRequestedValue(input.diff, target, requestedValue)) {
    return false;
  }
  if (!target) {
    return didAnyNodeReceiveRequestedValue(input.diff, requestedValue)
      ? true
      : input.execution?.success
        ? 'unknown'
        : false;
  }

  return input.execution?.success ? 'unknown' : false;
}

function evaluateTargetSelection(
  input: RecorderVerificationContext
): boolean | 'unknown' {
  const target = input.grounding?.chosenTarget;
  const anySelectedChange = Boolean(
    input.diff?.interactiveNodeChanges?.some((change) => change.fieldsChanged.includes('selected'))
  );

  if (!target) {
    return anySelectedChange ? true : input.execution?.success ? 'unknown' : false;
  }

  const afterNode = findObservedTargetNode(input.observation, target);
  const beforeNode = findObservedTargetNode(input.beforeObservation, target);
  if (resolveSelectedState(afterNode) === true) {
    return true;
  }
  if (afterNode && resolveSelectedState(beforeNode) === false && resolveSelectedState(afterNode) === false) {
    return false;
  }

  const targetChange = findGroundedTargetChange(input.diff, target);
  if (targetChange?.fieldsChanged.includes('selected')) {
    return resolveSelectedState(targetChange.after) === true;
  }

  return anySelectedChange ? false : input.execution?.success ? 'unknown' : false;
}

function extractRequestedValue(commands: BrowserCommand[]): string | undefined {
  const fillCommand = commands.find((command) => command.tool === 'fill' || command.tool === 'type_text');
  const rawValue =
    typeof fillCommand?.params?.value === 'string'
      ? fillCommand.params.value
      : typeof fillCommand?.params?.text === 'string'
        ? fillCommand.params.text
        : undefined;
  return rawValue?.trim() || undefined;
}

function matchesRequestedValue(value: unknown, requestedValue: string): boolean {
  return typeof value === 'string' && value.includes(requestedValue);
}

function didAnyNodeReceiveRequestedValue(
  diff: RecorderObservationDiff | undefined,
  requestedValue: string
): boolean {
  return Boolean(
    diff?.interactiveNodeChanges?.some(
      (change) =>
        change.fieldsChanged.includes('value') && matchesRequestedValue(change.after?.value, requestedValue)
    )
  );
}

function didOtherNodeReceiveRequestedValue(
  diff: RecorderObservationDiff | undefined,
  target: RecorderGroundedTarget | undefined,
  requestedValue: string
): boolean {
  return Boolean(
    diff?.interactiveNodeChanges?.some((change) => {
      if (!change.fieldsChanged.includes('value')) {
        return false;
      }
      if (!matchesRequestedValue(change.after?.value, requestedValue)) {
        return false;
      }
      return !matchesGroundedTargetChange(change, target);
    })
  );
}

function didDetailViewChange(diff: RecorderObservationDiff | undefined): boolean {
  return Boolean(
    diff?.urlChanged || diff?.titleChanged || diff?.regionChanges?.length || diff?.salientTextChanges?.length
  );
}

function shouldUseDetailOpenVerifier(intent: RecorderIntent, commands: BrowserCommand[]): boolean {
  if (commands[0]?.tool !== 'click') {
    return false;
  }
  const detailSignals = [
    intent.userGoal,
    intent.normalizedGoal,
    commands[0]?.description,
    typeof commands[0]?.params?.target === 'string' ? commands[0].params.target : undefined,
    typeof commands[0]?.params?.text === 'string' ? commands[0].params.text : undefined,
    typeof commands[0]?.locator?.value === 'string' ? commands[0].locator.value : undefined,
  ]
    .filter((value): value is string => Boolean(value))
    .join(' ');
  return isDetailOpenGoal(detailSignals);
}

function isDetailOpenGoal(value: string | undefined): boolean {
  return /(详情|詳細|detail|明细)/i.test(value || '');
}

function shouldUseFormSubmitVerifier(intent: RecorderIntent, commands: BrowserCommand[]): boolean {
  const submitTools = new Set(['click', 'fill', 'type_text', 'press_key']);
  if (!commands.some((command) => submitTools.has(command.tool))) {
    return false;
  }
  // A form-submit verification only makes sense when an actual submit trigger
  // (click or key press) is present. Pure fill-only turns must keep using the
  // `fill` verifier, since a value write alone never triggers a page transition.
  if (!commands.some((command) => command.tool === 'click' || command.tool === 'press_key')) {
    return false;
  }
  const submitSignals = [
    intent.userGoal,
    intent.normalizedGoal,
    intent.actionType,
    ...commands.map((command) => command.description),
    ...commands.map((command) =>
      typeof command.params?.target === 'string' ? command.params.target : undefined
    ),
    ...commands.map((command) =>
      typeof command.params?.text === 'string' ? command.params.text : undefined
    ),
    ...commands.map((command) =>
      typeof command.locator?.value === 'string' ? command.locator.value : undefined
    ),
  ]
    .filter((value): value is string => Boolean(value))
    .join(' ');
  return isFormSubmitGoal(submitSignals);
}

function isFormSubmitGoal(value: string | undefined): boolean {
  return /(提交|submit|保存|save|搜索|查询|search|登录|login|登入|注册|register|确认提交)/i.test(
    value || ''
  );
}

function hasBlockingOverlay(observation: RecorderDebugObservation | undefined): boolean {
  return Boolean(
    observation?.facts?.some((fact) => fact.type === 'modal-open' && fact.value === true)
  );
}

function hasListCountChange(diff: RecorderObservationDiff | undefined): boolean {
  return Boolean(
    diff?.regionChanges?.some((change) => change.changeType === 'entry-count')
  );
}

function isGroundedTargetVisible(
  target: RecorderGroundedTarget,
  beforeObservation?: RecorderDebugObservation,
  afterObservation?: RecorderDebugObservation
): boolean {
  return hasGroundedTarget(beforeObservation, target) || hasGroundedTarget(afterObservation, target);
}

function hasGroundedTarget(
  observation: RecorderDebugObservation | undefined,
  target: RecorderGroundedTarget
): boolean {
  return Boolean(findObservedTargetNode(observation, target));
}

function findObservedTargetNode(
  observation: RecorderDebugObservation | undefined,
  target: RecorderGroundedTarget
): RecorderObservedNode | undefined {
  if (!observation) {
    return undefined;
  }
  return getObservedNodes(observation).find((node) => matchesGroundedTarget(node, target));
}

function getObservedNodes(observation: RecorderDebugObservation): RecorderObservedNode[] {
  return [
    ...(observation.interactiveState?.inputs || []),
    ...(observation.interactiveState?.buttons || []),
    ...(observation.interactiveState?.candidates || []),
  ];
}

function findGroundedTargetChange(
  diff: RecorderObservationDiff | undefined,
  target: RecorderGroundedTarget
): NonNullable<RecorderObservationDiff['interactiveNodeChanges']>[number] | undefined {
  return diff?.interactiveNodeChanges?.find((change) => matchesGroundedTargetChange(change, target));
}

function matchesGroundedTargetChange(
  change: NonNullable<RecorderObservationDiff['interactiveNodeChanges']>[number],
  target: RecorderGroundedTarget | undefined
): boolean {
  if (!target) {
    return false;
  }

  const beforeNode: Partial<RecorderObservedNode> = {
    diffKey: change.diffKey,
    ...(change.refBefore ? { ref: change.refBefore } : {}),
    ...(change.before || {}),
  };
  const afterNode: Partial<RecorderObservedNode> = {
    diffKey: change.diffKey,
    ...(change.refAfter ? { ref: change.refAfter } : {}),
    ...(change.after || {}),
  };

  return matchesGroundedTarget(beforeNode, target) || matchesGroundedTarget(afterNode, target);
}

function matchesGroundedTarget(
  node: Partial<RecorderObservedNode>,
  target: RecorderGroundedTarget
): boolean {
  if (target.ref && (node.ref === target.ref || node.diffKey === target.ref)) {
    return true;
  }
  if (target.regionId && node.regionId && target.regionId === node.regionId) {
    const targetName = normalizeValue(target.name || target.text || target.locator?.value);
    const nodeName = normalizeValue(node.name || node.text || node.contextLabel);
    if (!targetName || !nodeName) {
      return true;
    }
  }

  const needles = [target.locator?.value, target.text, target.name, target.contextLabel]
    .filter((value): value is string => Boolean(value))
    .map(normalizeValue)
    .filter(Boolean);
  if (!needles.length) {
    return false;
  }
  const haystack = [node.ref, node.diffKey, node.text, node.name, node.contextLabel]
    .filter((value): value is string => Boolean(value))
    .map(normalizeValue)
    .filter(Boolean);

  return needles.some((needle) =>
    haystack.some((value) => value === needle || value.includes(needle) || needle.includes(value))
  );
}

function resolveSelectedState(node: Partial<RecorderObservedNode> | undefined): boolean | undefined {
  if (!node) {
    return undefined;
  }
  if (typeof node.selected === 'boolean') {
    return node.selected;
  }

  const ariaSelected = node.attributes?.ariaSelected;
  if (typeof ariaSelected === 'boolean') {
    return ariaSelected;
  }
  const checked = node.attributes?.checked;
  if (typeof checked === 'boolean') {
    return checked;
  }
  const ariaPressed = node.attributes?.ariaPressed;
  if (typeof ariaPressed === 'boolean') {
    return ariaPressed;
  }
  const dataState = node.attributes?.dataState;
  if (typeof dataState === 'string') {
    const normalized = dataState.trim().toLowerCase();
    if (['selected', 'active', 'checked', 'open', 'expanded'].includes(normalized)) {
      return true;
    }
    if (['inactive', 'unselected', 'unchecked', 'closed'].includes(normalized)) {
      return false;
    }
  }

  return undefined;
}

function normalizeValue(value: string | undefined): string {
  return (value || '').trim().toLowerCase();
}
