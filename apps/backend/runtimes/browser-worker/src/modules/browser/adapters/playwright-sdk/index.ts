export { PlaywrightSdkAdapter } from './playwright-sdk.adapter';
export {
  PlaywrightSdkSessionManager,
  type CdpConnector,
  type SdkSessionState,
} from './playwright-sdk-session.manager';
export {
  classifySdkError,
  parseRoleLocator,
  resolveStrictLocator,
  resolveTargetString,
  SessionFrozenError,
  StepCancelledError,
  type SdkActionErrorCode,
} from './playwright-sdk-locator.resolver';
export {
  evaluatePostAssertions,
  matchesUrlPattern,
  prepareNetworkAssertionHandles,
  readJsonPath,
  type PostAssertionEvidenceItem,
} from './playwright-sdk-assertions';
export {
  finishStepTrace,
  startStepTrace,
  type ActiveStepTrace,
} from './playwright-sdk-tracing';
export {
  extractAccessibilityCandidates,
  type AccessibilityCandidate,
} from './playwright-sdk-accessibility';
export {
  executeStepWithSelfHealing,
  HEALABLE_ERROR_CODES,
  HeuristicAccessibilityRelocator,
  toTargetExpression,
  validateRelocatorResponse,
  type CandidateWritebackPort,
  type CandidateWritebackRecord,
  type DurableLocatorCandidate,
  type RelocatorRequest,
  type RelocatorResponse,
  type SelfHealingExecutionResult,
  type SingleStepRelocatorPort,
} from './playwright-sdk-self-healing';
export {
  SemanticsCandidateWritebackAdapter,
  type SemanticsWritebackConfig,
} from './playwright-sdk-semantics-writeback.adapter';
export {
  resolveSdkReadinessPolicy,
  waitForSdkPageReadiness,
  type SdkReadinessPolicy,
  type SdkReadinessResult,
} from './playwright-sdk-readiness';
