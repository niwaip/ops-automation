import React from 'react';
import { Collapse, Space, Timeline, Typography } from 'antd';
import type { ExecutionPhaseArtifactDto, ExecutionPhaseDto, ExecutionStatus } from '@/api/execution';
import ExecutionErrorAlert from '@/features/executions/shared/components/ExecutionErrorAlert';
import ExecutionImageGallery from '@/features/executions/shared/components/ExecutionImageGallery';
import ExecutionDetailSectionCard from '@/features/executions/detail/components/ExecutionDetailSectionCard';
import ExecutionPayloadContent from '@/features/executions/shared/components/ExecutionPayloadContent';
import ExecutionStatusTag from '@/features/executions/shared/components/ExecutionStatusTag';
import {
  extractPhaseStepImageSources,
  extractPhaseStepUrl,
  extractWorkflowActivitySnapshotSources,
  sortExecutionPhaseArtifactsByTime,
  sortExecutionPhaseStepsByTime,
} from '@/features/executions/shared/lib/artifacts';
import { getPhaseStatusColor, getPhaseStatusLabel } from '@/features/executions/shared/lib/phase';
import { formatPhaseDisplayName } from '@/features/executions/shared/lib/phaseText';
import { formatLocalizedDateTime } from '@/shared/utils/dateText';
import ExecutionStepSnapshotViewer from '@/features/executions/shared/components/ExecutionStepSnapshotViewer';

const { Text } = Typography;

const getPhaseSteps = (phase?: ExecutionPhaseDto) =>
  sortExecutionPhaseStepsByTime(
    (Array.isArray(phase?.steps) ? phase.steps : []) as NonNullable<ExecutionPhaseDto['steps']>
  );

const getPhaseArtifacts = (phase?: ExecutionPhaseDto) =>
  sortExecutionPhaseArtifactsByTime(
    (Array.isArray(phase?.artifacts) ? phase.artifacts : []) as ExecutionPhaseArtifactDto[]
  );

interface ExecutionPhaseTimelineCardLabels {
  phaseTimeline: string;
  expandPhaseTimeline: string;
  phaseAttempt: string;
  phaseSteps: string;
  phaseArtifactCount: string;
  phaseActionFailed: string;
  phaseArtifacts: string;
  phaseNoData: string;
  step: string;
}

interface ExecutionPhaseTimelineCardProps {
  phases: ExecutionPhaseDto[];
  currentPhase?: ExecutionPhaseDto;
  executionStatus: ExecutionStatus;
  isEnglish: boolean;
  labels: ExecutionPhaseTimelineCardLabels;
  sectionRef?: React.Ref<HTMLDivElement>;
}

const imageStyle: React.CSSProperties = {
  width: 320,
  maxWidth: '100%',
  maxHeight: 320,
  objectFit: 'contain',
  background: 'var(--bg-secondary)',
  borderRadius: 8,
  border: '1px solid var(--bg-secondary)',
  padding: 6,
};

const ExecutionPhaseTimelineCard: React.FC<ExecutionPhaseTimelineCardProps> = ({
  phases,
  currentPhase,
  executionStatus,
  isEnglish,
  labels,
  sectionRef,
}) => {
  if (phases.length === 0) {
    return null;
  }

  return (
    <div ref={sectionRef}>
      <ExecutionDetailSectionCard title={labels.phaseTimeline} style={{ marginBottom: 16 }}>
        <Collapse
          size="small"
          items={[
            {
              key: 'phase-timeline',
              label: `${labels.expandPhaseTimeline} (${phases.length})`,
              children: (
                <Timeline
                  items={phases.map((phase) => {
                    const phaseSteps = getPhaseSteps(phase);
                    const phaseSnapshotSources = extractWorkflowActivitySnapshotSources(phase);
                    const phaseArtifacts = getPhaseArtifacts(phase);
                    const stepImageList = phaseSteps.map((step) =>
                      extractPhaseStepImageSources(step, phaseArtifacts)
                    );
                    const stepImageSet = new Set(stepImageList.flat());
                    // 仅保留未被子步骤展示过的阶段级截图，避免同一张图在阶段与步骤里重复出现
                    const remainingPhaseSnapshots = phaseSnapshotSources.filter(
                      (src) => !stepImageSet.has(src)
                    );
                    const singleStep = phaseSteps.length === 1 ? phaseSteps[0] : undefined;
                    const singleStepUrl = singleStep ? extractPhaseStepUrl(singleStep) : undefined;
                    const singleStepImages = singleStep ? stepImageList[0] || [] : [];

                    return {
                      color: getPhaseStatusColor(phase.status),
                      children: (
                        <ExecutionDetailSectionCard>
                          <Space direction="vertical" size={10} style={{ width: '100%' }}>
                            <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
                              <Space wrap size={8}>
                                <Text strong style={{ fontSize: 14 }}>
                                  {formatPhaseDisplayName(phase, { isEnglish })}
                                </Text>
                                <ExecutionStatusTag color={getPhaseStatusColor(phase.status)}>
                                  {getPhaseStatusLabel(phase.status, isEnglish)}
                                </ExecutionStatusTag>
                                {singleStep?.action ? (
                                  <Text type="secondary" style={{ fontSize: 12 }}>
                                    {singleStep.action}
                                  </Text>
                                ) : null}
                                {phase.attempt > 1 ? (
                                  <Text type="secondary" style={{ fontSize: 12 }}>
                                    {`${labels.phaseAttempt}: ${phase.attempt}`}
                                  </Text>
                                ) : null}
                              </Space>
                              <Text type="secondary" style={{ fontSize: 12 }}>
                                {formatLocalizedDateTime(phase.startedAt || phase.createdAt)}
                              </Text>
                            </Space>

                            {phase.errorMessage &&
                            !(executionStatus === 'human_control' && currentPhase?.id === phase.id) ? (
                              <ExecutionErrorAlert
                                message={phase.errorCode || labels.phaseActionFailed}
                                description={phase.errorMessage}
                              />
                            ) : null}

                            {/* 单步骤阶段直接扁平展示，不再套娃两层卡片 */}
                            {singleStep ? (
                              <>
                                {singleStepUrl ? (
                                  <div style={{ display: 'flex', alignItems: 'center', maxWidth: '100%' }}>
                                    <Text
                                      type="secondary"
                                      copyable={{ text: singleStepUrl }}
                                      ellipsis={{ tooltip: singleStepUrl }}
                                      style={{ fontSize: 12, maxWidth: '100%' }}
                                    >
                                      {singleStepUrl}
                                    </Text>
                                  </div>
                                ) : null}
                                <ExecutionStepSnapshotViewer step={singleStep} />
                                {singleStep.errorMessage ? (
                                  <ExecutionErrorAlert
                                    message={labels.phaseActionFailed}
                                    description={singleStep.errorMessage}
                                  />
                                ) : null}
                                {singleStepImages.length > 0 ? (
                                  <ExecutionImageGallery
                                    imageStyle={imageStyle}
                                    items={singleStepImages.map((src, index) => ({
                                      key: `${singleStep.id}-img-${index + 1}`,
                                      src,
                                      alt: `${phase.phaseName || phase.phaseKey}-${index + 1}`,
                                    }))}
                                  />
                                ) : null}
                              </>
                            ) : null}

                            {remainingPhaseSnapshots.length > 0 ? (
                              <ExecutionImageGallery
                                title={labels.phaseArtifacts}
                                imageStyle={imageStyle}
                                items={remainingPhaseSnapshots.map((src, index) => ({
                                  key: `${phase.id}-snapshot-${index + 1}`,
                                  src,
                                  alt: `${phase.phaseName || phase.phaseKey}-snapshot-${index + 1}`,
                                }))}
                              />
                            ) : null}

                            {/* 多步骤阶段才渲染内部子步骤时间线，并使用轻量分隔而非嵌套 Card */}
                            {phaseSteps.length > 1 ? (
                              <Timeline
                                style={{ marginTop: 4 }}
                                items={phaseSteps.map((step, idx) => {
                                  const stepImageSources = stepImageList[idx] || [];
                                  const stepUrl = extractPhaseStepUrl(step);
                                  return {
                                    color: getPhaseStatusColor(step.status),
                                    children: (
                                      <div
                                        style={{
                                          padding: '8px 12px',
                                          borderRadius: 10,
                                          background: 'var(--bg-secondary)',
                                          border: '1px solid var(--border-color)',
                                        }}
                                      >
                                        <Space direction="vertical" size={8} style={{ width: '100%' }}>
                                          <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
                                            <Space wrap size={6}>
                                              <Text strong style={{ fontSize: 13 }}>{`${labels.step} ${step.stepIndex}`}</Text>
                                              <Text style={{ fontSize: 13 }}>{step.action || '-'}</Text>
                                              <ExecutionStatusTag color={getPhaseStatusColor(step.status)}>
                                                {step.status}
                                              </ExecutionStatusTag>
                                            </Space>
                                            <Text type="secondary" style={{ fontSize: 12 }}>
                                              {formatLocalizedDateTime(step.startedAt || step.createdAt)}
                                            </Text>
                                          </Space>
                                          {stepUrl ? (
                                            <Text
                                              type="secondary"
                                              copyable={{ text: stepUrl }}
                                              ellipsis={{ tooltip: stepUrl }}
                                              style={{ fontSize: 12, maxWidth: '100%' }}
                                            >
                                              {stepUrl}
                                            </Text>
                                          ) : null}
                                          <ExecutionStepSnapshotViewer step={step} />
                                          {step.errorMessage ? (
                                            <ExecutionErrorAlert
                                              message={labels.phaseActionFailed}
                                              description={step.errorMessage}
                                            />
                                          ) : null}
                                          {stepImageSources.length > 0 ? (
                                            <ExecutionImageGallery
                                              imageStyle={imageStyle}
                                              items={stepImageSources.map((src, index) => ({
                                                key: `${src}-${index}`,
                                                src,
                                                alt: `${phase.phaseName || phase.phaseKey}-step-${index + 1}`,
                                              }))}
                                            />
                                          ) : null}
                                        </Space>
                                      </div>
                                    ),
                                  };
                                })}
                              />
                            ) : null}

                            {phase.output ? (
                              <ExecutionDetailSectionCard title={isEnglish ? 'Phase Output' : '阶段输出'}>
                                <ExecutionPayloadContent
                                  value={
                                    phase.output &&
                                    typeof phase.output === 'object' &&
                                    'output' in phase.output &&
                                    (phase.output as any).output !== null
                                      ? (phase.output as any).output
                                      : phase.output
                                  }
                                  emptyText={labels.phaseNoData}
                                  treatSingleResultFieldAsMarkdown
                                />
                              </ExecutionDetailSectionCard>
                            ) : null}
                          </Space>
                        </ExecutionDetailSectionCard>
                      ),
                    };
                  })}
                />
              ),
            },
          ]}
        />
      </ExecutionDetailSectionCard>
    </div>
  );
};

export default ExecutionPhaseTimelineCard;
