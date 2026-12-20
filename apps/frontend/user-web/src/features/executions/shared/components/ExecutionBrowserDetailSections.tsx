import React from 'react';
import { Tabs, Tag, Typography } from 'antd';
import LiveSessionPreviewCard from './LiveSessionPreviewCard';
import ExecutionBrowserActionCard from '@/features/executions/shared/components/ExecutionBrowserActionCard';
import ExecutionBrowserAuditEvidenceCard from '@/features/executions/shared/components/ExecutionBrowserAuditEvidenceCard';
import ExecutionBrowserSummaryCard from '@/features/executions/shared/components/ExecutionBrowserSummaryCard';
import type { ExecutionDetailSectionsProps } from '@/features/executions/detail/components/ExecutionDetailSections.types';
import ExecutionDetailSectionCard from '@/features/executions/detail/components/ExecutionDetailSectionCard';
import ExecutionLegacyStepsProgressCard from '@/features/executions/shared/components/ExecutionLegacyStepsProgressCard';
import ExecutionNonBrowserResultCard from '@/features/executions/shared/components/ExecutionNonBrowserResultCard';
import ExecutionPayloadContent from '@/features/executions/shared/components/ExecutionPayloadContent';
import ExecutionPhaseTimelineCard from '@/features/executions/shared/components/ExecutionPhaseTimelineCard';
import type { BrowserExecutionResultViewModel } from '@/features/executions/shared/lib/browser';
import { hasBrowserAuditEvidence } from '@/features/executions/shared/lib/browser';
import { stepStatusLabels } from '@/features/executions/detail/lib/detailView';
import {
  getRuntimeSessionStatusLabel,
  isPreviewRuntimeSessionState,
} from '@/features/executions/shared/lib/runtimeSession';

const { Text } = Typography;

const ExecutionBrowserDetailSections: React.FC<ExecutionDetailSectionsProps> = ({
  text,
  isEnglish,
  execution,
  displayRuntimeType,
  statusLabels,
  statusColors,
  effectiveBrowserExecutionResult,
  getSkillDisplayName,
  displayActivityPhases,
  currentPhase,
  completedActivityCount,
  pendingActivityCount,
  totalLoopCount,
  currentPhaseDetailUrl,
  waitingInputStep,
  waitingInputSummary,
  requiredInputs,
  requiredInputGroups,
  approveAndContinueLoading,
  approveLoading,
  rejectLoading,
  submitInputLoading,
  onApproveAndContinue,
  onApprove,
  onReject,
  onSubmitInput,
  runtimeSession,
  isExecutionActive,
  stableRuntimeSessionNovncUrl,
  shouldShowLegacySteps,
  steps,
  currentStepIndex,
  executionInput,
  normalizedResult,
  primaryResultText,
  shouldRenderPrimaryAsMarkdown,
  shouldShowStructuredResult,
  resultPreviewValue,
  effectiveResultJson,
}) => {
  const phaseTimelineSectionRef = React.useRef<HTMLDivElement | null>(null);

  if (!execution) {
    return null;
  }

  const skillDisplayName = getSkillDisplayName(execution.skillId);
  const needsHumanAction = Boolean(
    execution.takeoverRequired ||
      execution.approvalStatus === 'pending' ||
      waitingInputStep
  );
  const showLiveBrowserView = Boolean(
    stableRuntimeSessionNovncUrl &&
      (isExecutionActive || isPreviewRuntimeSessionState(runtimeSession?.state))
  );
  const hasAuditEvidence = Boolean(
    effectiveBrowserExecutionResult &&
      hasBrowserAuditEvidence(effectiveBrowserExecutionResult as BrowserExecutionResultViewModel)
  );

  const overviewTabContent = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, paddingTop: 4 }}>
      {/* 紧凑元信息条（替代重复的 SummaryCard 与 ActivityOverviewCard） */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 10,
          padding: '10px 14px',
          borderRadius: 12,
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border-color)',
        }}
      >
        <Tag color="blue" style={{ marginInlineEnd: 0 }}>
          {displayRuntimeType}
        </Tag>
        {displayActivityPhases.length > 0 ? (() => {
          const failedCount = displayActivityPhases.filter((p) => p.status === 'failed').length;
          const remainingPending = Math.max(pendingActivityCount - failedCount, 0);
          return (
            <Text type="secondary" style={{ fontSize: 13 }}>
              {isEnglish
                ? `Steps: ${completedActivityCount}/${displayActivityPhases.length} completed`
                : `执行步骤：已完成 ${completedActivityCount} / ${displayActivityPhases.length}`}
              {failedCount > 0
                ? isEnglish
                  ? ` (${failedCount} failed)`
                  : `（失败 ${failedCount}）`
                : null}
              {remainingPending > 0
                ? isEnglish
                  ? ` (${remainingPending} pending)`
                  : `（待处理 ${remainingPending}）`
                : null}
            </Text>
          );
        })() : null}
        {totalLoopCount > 0 ? (
          <Text type="secondary" style={{ fontSize: 13 }}>
            {isEnglish ? `Loops: ${totalLoopCount}` : `循环次数：${totalLoopCount}`}
          </Text>
        ) : null}
        {execution.endedAt ? (
          <Text type="secondary" style={{ fontSize: 13, marginLeft: 'auto' }}>
            {isEnglish ? 'Ended: ' : '完成时间：'}
            {new Date(execution.endedAt).toLocaleString()}
          </Text>
        ) : null}
      </div>

      {primaryResultText || normalizedResult || effectiveResultJson ? (
        <ExecutionNonBrowserResultCard
          executionInput={executionInput}
          normalizedResult={normalizedResult}
          primaryResultText={primaryResultText}
          shouldRenderPrimaryAsMarkdown={shouldRenderPrimaryAsMarkdown}
          shouldShowStructuredResult={shouldShowStructuredResult}
          resultPreviewValue={resultPreviewValue}
          effectiveResultJson={effectiveResultJson}
          labels={{
            title: text.inputOutput,
            input: text.input,
            result: text.result,
            resultArtifacts: isEnglish ? 'Result artifacts' : '成果物 / 交付文件',
            sourceLinks: isEnglish ? 'Source links' : '来源链接',
            temporalExecutionLink: isEnglish ? 'Open Temporal Execution' : '打开 Temporal 执行链路',
            noInput: isEnglish ? 'No input' : '暂无输入内容',
            noStructuredResult: isEnglish ? 'No structured result' : '暂无结构化结果',
            noResultOutput: isEnglish ? 'No result output' : '暂无结果输出',
          }}
        />
      ) : null}

      {displayActivityPhases.length > 0 ? (
        <ExecutionPhaseTimelineCard
          phases={displayActivityPhases}
          currentPhase={currentPhase}
          executionStatus={execution.status}
          isEnglish={isEnglish}
          sectionRef={phaseTimelineSectionRef}
          labels={{
            phaseTimeline: text.phaseTimeline,
            expandPhaseTimeline: text.expandPhaseTimeline,
            phaseAttempt: text.phaseAttempt,
            phaseSteps: text.phaseSteps,
            phaseArtifactCount: text.phaseArtifactCount,
            phaseActionFailed: text.phaseActionFailed,
            phaseArtifacts: text.phaseArtifacts,
            phaseNoData: text.phaseNoData,
            step: text.step,
          }}
        />
      ) : null}

      {!displayActivityPhases.length && shouldShowLegacySteps && steps && steps.length > 0 ? (
        <ExecutionLegacyStepsProgressCard
          steps={steps}
          currentStepIndex={currentStepIndex}
          isEnglish={isEnglish}
          labels={{
            title: text.stepsProgress,
            step: text.step,
          }}
          stepStatusLabels={stepStatusLabels}
        />
      ) : null}
    </div>
  );

  const debugTabContent = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, paddingTop: 4 }}>
      <ExecutionBrowserSummaryCard
        execution={execution}
        skillDisplayName={skillDisplayName}
        displayRuntimeType={displayRuntimeType}
        statusLabel={statusLabels[execution.status]}
        statusColor={statusColors[execution.status]}
        labels={{
          summaryInfo: text.summaryInfo,
          status: text.status,
          skillLabel: text.skillLabel,
          runtimeInfo: text.runtimeInfo,
          idLabel: text.idLabel,
        }}
      />

      {hasAuditEvidence ? (
        <ExecutionBrowserAuditEvidenceCard
          result={effectiveBrowserExecutionResult as BrowserExecutionResultViewModel}
          executionSkillId={execution.skillId}
          executionTakeoverReason={execution.takeoverReason}
          labels={{
            title: text.browserAuditEvidence,
            browserExecutionPlanVersion: text.browserExecutionPlanVersion,
            browserDegradedMode: text.browserDegradedMode,
            browserDegradeReason: text.browserDegradeReason,
            browserCurrentStepId: text.browserCurrentStepId,
            browserCurrentLoopIteration: text.browserCurrentLoopIteration,
            browserCurrentRiskLevel: text.browserCurrentRiskLevel,
            browserRiskReason: text.browserRiskReason,
            browserTakeoverReason: text.browserTakeoverReason,
            browserLastReadValue: text.browserLastReadValue,
            browserLastBranchDecision: text.browserLastBranchDecision,
            browserTraceability: text.browserTraceability,
            browserRecorderSessionId: text.browserRecorderSessionId,
            browserExportArtifactId: text.browserExportArtifactId,
            browserReleaseId: text.browserReleaseId,
            browserSkillDraftId: text.browserSkillDraftId,
            browserPublishedSkillId: text.browserPublishedSkillId,
            browserRuntimeExecutionId: text.browserRuntimeExecutionId,
            yes: text.yes,
            no: text.no,
          }}
        />
      ) : null}

      <ExecutionDetailSectionCard title={isEnglish ? 'Input Payload (JSON)' : '输入参数 (JSON)'}>
        <ExecutionPayloadContent
          value={executionInput}
          emptyText={isEnglish ? 'No input' : '暂无输入参数'}
        />
      </ExecutionDetailSectionCard>

      <ExecutionDetailSectionCard title={isEnglish ? 'Raw Result JSON' : '原始输出 (JSON)'}>
        <ExecutionPayloadContent
          value={effectiveResultJson}
          emptyText={isEnglish ? 'No raw output' : '暂无原始输出'}
        />
      </ExecutionDetailSectionCard>
    </div>
  );

  return (
    <>
      {showLiveBrowserView ? (
        <div style={{ marginBottom: 16 }}>
          <LiveSessionPreviewCard
            novncUrl={stableRuntimeSessionNovncUrl!}
            title={isEnglish ? 'Live Browser View' : '实时画面'}
            statusLabel={getRuntimeSessionStatusLabel(runtimeSession?.state, isEnglish)}
            height={420}
          />
        </div>
      ) : null}

      {needsHumanAction ? (
        <ExecutionBrowserActionCard
          execution={execution}
          currentPhase={currentPhase}
          currentPhaseDetailUrl={currentPhaseDetailUrl}
          waitingInputStep={waitingInputStep}
          waitingInputSummary={waitingInputSummary}
          requiredInputs={requiredInputs}
          requiredInputGroups={requiredInputGroups}
          approveAndContinueLoading={approveAndContinueLoading}
          approveLoading={approveLoading}
          rejectLoading={rejectLoading}
          submitInputLoading={submitInputLoading}
          confirmTagLabel={isEnglish ? 'Needs confirmation' : '待确认'}
          labels={{
            operationsArea: text.operationsArea,
            browserTakeoverReason: text.browserTakeoverReason,
            currentPageLink: text.currentPageLink,
            takeoverApproveAndContinue: text.takeoverApproveAndContinue,
            approvalWaiting: text.approvalWaiting,
            approvalStatusPrefix: text.approvalStatusPrefix,
            approvalDescDefault: text.approvalDescDefault,
            approveAndContinue: text.approveAndContinue,
            rejectExecution: text.rejectExecution,
            submitAndResume: text.submitAndResume,
            reset: text.reset,
            provideField: text.provideField,
            source: text.source,
            enterJsonString: text.enterJsonString,
            enterField: text.enterField,
            invalidJson: text.invalidJson,
            noPendingActions: text.noPendingActions,
          }}
          onApproveAndContinue={onApproveAndContinue}
          onApprove={onApprove}
          onReject={onReject}
          onSubmitInput={onSubmitInput}
        />
      ) : null}

      <Tabs
        defaultActiveKey="overview"
        size="large"
        items={[
          {
            key: 'overview',
            label: isEnglish ? 'Result & Steps' : '📊 结果与步骤',
            children: overviewTabContent,
          },
          {
            key: 'debug',
            label: isEnglish ? 'Audit & Raw Data' : '⚙️ 调试与审计证据',
            children: debugTabContent,
          },
        ]}
      />
    </>
  );
};

export default ExecutionBrowserDetailSections;
