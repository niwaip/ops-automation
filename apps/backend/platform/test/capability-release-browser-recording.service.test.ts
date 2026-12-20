import { BrowserRecordingFlowNormalizerService } from '../../registry-release/release-manager/src/compiler/browser-recording-flow-normalizer.service';
import { BrowserRecordingRuntimeLoopPlannerService } from '../../registry-release/release-manager/src/compiler/browser-recording-runtime-loop-planner.service';
import { BrowserRecordingRuntimePlannerService } from '../../registry-release/release-manager/src/compiler/browser-recording-runtime-planner.service';
import { BrowserRecordingRuntimeStepBuilderService } from '../../registry-release/release-manager/src/compiler/browser-recording-runtime-step-builder.service';
import { CapabilityReleaseBrowserRecordingService } from '../../registry-release/release-manager/src/compiler/capability-release-browser-recording.service';
import { CapabilityReleaseBrowserRuntimeSupportService } from '../../registry-release/release-manager/src/publisher/capability-release-browser-runtime-support.service';
import { CapabilityReleaseBrowserRuntimeStepExecutorService } from '../../registry-release/release-manager/src/publisher/capability-release-browser-runtime-step-executor.service';
import { CapabilityReleaseBrowserRuntimeLoopExecutorService } from '../../registry-release/release-manager/src/publisher/capability-release-browser-runtime-loop-executor.service';
import axios from 'axios';
import { BrowserRecordingActionPolicyService } from '../../registry-release/release-manager/src/validator/browser-recording-action-policy.service';
import { BrowserPostStateReconcilerService } from '../../registry-release/release-manager/src/publisher/browser-runtime-result/browser-post-state-reconciler.service';
import { BrowserRuntimeStepResultStateService } from '../../registry-release/release-manager/src/publisher/browser-runtime-result/browser-runtime-step-result-state.service';

describe('CapabilityReleaseBrowserRecordingService', () => {
  const createService = () => {
    const flowNormalizerService = new BrowserRecordingFlowNormalizerService();
    const runtimeStepBuilderService = new BrowserRecordingRuntimeStepBuilderService(
      flowNormalizerService
    );
    const runtimeLoopPlannerService = new BrowserRecordingRuntimeLoopPlannerService();

    return new CapabilityReleaseBrowserRecordingService(
      flowNormalizerService,
      new BrowserRecordingRuntimePlannerService(
        runtimeStepBuilderService,
        runtimeLoopPlannerService
      )
    );
  };

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.BROWSER_RECORDING_BACKEND;
    delete process.env.BROWSER_EXECUTION_BACKEND;
    delete process.env.BROWSER_RUNTIME_SESSION_MODE;
    delete process.env.BROWSER_RUNTIME_ENABLE_CODEGEN;
    delete process.env.BROWSER_RUNTIME_HEADLESS;
  });

  it('accepts an immutable recorder snapshot whose only executable steps are executionPlan.templateSteps', () => {
    const result = createService().validateSnapshot({
      sourcePayload: {
        runtimeMetadata: {
          executionPlan: {
            templateSteps: [{ step_id: 'open', action: 'goto', params: { url: 'https://example.com' } }],
          },
        },
      },
    } as any);

    expect(result).toEqual(expect.objectContaining({
      success: true,
      score: 100,
      resultSnapshot: expect.objectContaining({ templateStepCount: 1 }),
    }));
  });

  it('prefers templateSteps from apiEndpoints runtime metadata executionPlan', () => {
    const service = createService();

    const runtimePlan = service.buildRuntimePlan(
      {
        apiEndpoints: {
          runtimeMetadata: {
            executionPlan: {
              backend: 'cli',
              sessionPreferences: {
                mode: 'agent',
              },
              templateSteps: [
                {
                  step_id: 'step_read',
                  action: 'read_value',
                  locator: { type: 'css', value: '#detail-gross-margin' },
                  params: { selector: '#detail-gross-margin', method: 'innerText' },
                  output_var: 'grossMarginRaw',
                  description: '读取毛利率',
                },
                {
                  step_id: 'step_branch',
                  action: 'branch',
                  branch: {
                    condition_fn:
                      '(ctx) => Number(String(ctx.grossMarginRaw || "").replace(/[^0-9.]+/g, "")) >= 20',
                    on_match: 'continue',
                    on_mismatch: 'takeover',
                    takeover_reason: '低于阈值需要人工介入',
                    description: '根据毛利率阈值判断',
                  },
                  description: '根据毛利率阈值判断',
                },
                {
                  step_id: 'step_click',
                  action: 'click',
                  locator: { type: 'role', value: 'button[name="承認する (Approve)"]' },
                  description: '条件满足后点击承认按钮',
                },
              ],
            },
          },
        },
      },
      {}
    );

    expect(runtimePlan.backend).toBe('cli');
    expect(runtimePlan.runtimeSteps).toEqual([
      expect.objectContaining({
        id: 'step_read',
        action: 'read_value',
        target: '#detail-gross-margin',
        args: {
          selector: '#detail-gross-margin',
          method: 'innerText',
        },
        outputVar: 'grossMarginRaw',
        description: '读取毛利率',
      }),
      expect.objectContaining({
        id: 'step_branch',
        action: 'branch',
        branch: {
          conditionFn:
            '(ctx) => Number(String(ctx.grossMarginRaw || "").replace(/[^0-9.]+/g, "")) >= 20',
          onMatch: 'continue',
          onMismatch: 'takeover',
          takeoverReason: '低于阈值需要人工介入',
          description: '根据毛利率阈值判断',
        },
        description: '根据毛利率阈值判断',
      }),
      expect.objectContaining({
        id: 'step_click',
        action: 'click',
        target: 'role=button[name="承認する (Approve)"]',
        description: '条件满足后点击承认按钮',
      }),
    ]);
    expect(runtimePlan.runtimeStepsToExecute).toHaveLength(3);
    expect(runtimePlan.targetRuntimeStep).toBeNull();
    expect(runtimePlan.loopPlan).toBeNull();
  });

  it('builds repeat_until loop plan from executionPlan loopDraft', () => {
    const service = createService();

    const runtimePlan = service.buildRuntimePlan(
      {
        apiEndpoints: {
          runtimeMetadata: {
            executionPlan: {
              backend: 'cli',
              templateSteps: [
                {
                  step_id: 'step_nav',
                  action: 'navigate',
                  params: { url: 'http://localhost/list' },
                  description: '打开列表页',
                },
                {
                  step_id: 'step_detail',
                  action: 'click',
                  locator: {
                    type: 'css',
                    value: ':nth-match([data-ai-action="detail"], ${rowIndex})',
                  },
                  description: '打开详情',
                },
                {
                  step_id: 'step_approve',
                  action: 'click',
                  locator: { type: 'text', value: '承认' },
                  description: '执行承认',
                },
              ],
              loopDraft: {
                mode: 'repeat_until',
                target: {
                  scope: 'current_list',
                  currentPageUrl: 'http://localhost/list',
                  match: {
                    field: 'status',
                    operator: 'equals',
                    value: '未承认',
                  },
                },
                eachIteration: {
                  stepIds: ['step_detail', 'step_approve'],
                  stepCount: 2,
                },
                stopWhen: {
                  read: {
                    type: 'count',
                    locator: {
                      type: 'css',
                      value: '.pending-count',
                    },
                  },
                  conditionFn: 'Number(value || 0) === 0',
                  description: '待处理数量为 0 时结束',
                },
                onNoProgress: 'takeover',
                maxIterations: 20,
              },
            },
          },
        },
      },
      { rowIndex: 1 }
    );

    expect(runtimePlan.loopPlan).toEqual(
      expect.objectContaining({
        mode: 'repeat_until',
        maxIterations: 20,
        onNoProgress: 'takeover',
        preLoopSteps: [expect.objectContaining({ id: 'step_nav', action: 'goto' })],
        iterationSteps: [
          expect.objectContaining({ id: 'step_detail', action: 'click' }),
          expect.objectContaining({ id: 'step_approve', action: 'click' }),
        ],
        postLoopSteps: [],
        stopWhen: {
          read: {
            type: 'count',
            step: expect.objectContaining({
              id: 'loop_stop_read',
              action: 'read_value',
              target: '.pending-count',
            }),
          },
          conditionFn: 'Number(value || 0) === 0',
          description: '待处理数量为 0 时结束',
        },
      })
    );
    expect(runtimePlan.runtimeStepsToExecute).toEqual([
      expect.objectContaining({ id: 'step_nav' }),
      expect.objectContaining({ id: 'step_detail' }),
      expect.objectContaining({ id: 'step_approve' }),
    ]);
  });

  it('rewrites legacy gross margin branch thresholds with runtime input', () => {
    const service = createService();

    const runtimePlan = service.buildRuntimePlan(
      {
        apiEndpoints: {
          runtimeMetadata: {
            executionPlan: {
              templateSteps: [
                {
                  step_id: 'step_read',
                  action: 'read_value',
                  locator: { type: 'css', value: '#detail-gross-margin' },
                  params: { selector: '#detail-gross-margin', method: 'innerText' },
                  output_var: 'grossMarginRaw',
                  description: '读取案件粗利率',
                },
                {
                  step_id: 'step_branch',
                  action: 'branch',
                  branch: {
                    condition_fn:
                      '(ctx) => Number(String(ctx.grossMarginRaw || "").replace(/[^0-9.]+/g, "")) >= 20',
                    on_match: 'continue',
                    on_mismatch: 'takeover',
                    takeover_reason: '案件粗利率未达到 20% 自动批准标准，需要人工介入判断',
                    description: '提取页面中的案件粗利率，若大于 20% 则继续自动承认',
                  },
                  description: '根据毛利率阈值判断是否自动承认',
                },
              ],
            },
          },
        },
      },
      { grossMarginThreshold: 10 }
    );

    expect(runtimePlan.runtimeSteps).toEqual([
      expect.objectContaining({
        id: 'step_read',
        action: 'read_value',
      }),
      expect.objectContaining({
        id: 'step_branch',
        action: 'branch',
        branch: expect.objectContaining({
          conditionFn:
            '(ctx) => Number(String(ctx.grossMarginRaw || "").replace(/[^0-9.]+/g, "")) >= 10',
        }),
      }),
    ]);
  });

  it('preserves on_match=takeover when compiling branch steps', () => {
    const runtimePlan = createService().buildRuntimePlan(
      {
        runtimeMetadata: {
          executionPlan: {
            templateSteps: [
              {
                step_id: 'step_captcha_branch',
                action: 'branch',
                branch: {
                  condition_fn: '(ctx) => String(ctx.pageText || "").includes("验证码错误")',
                  on_match: 'takeover',
                  on_mismatch: 'continue',
                  takeover_reason: '检测到验证码错误，需要人工接管',
                  description: '验证码错误转人工',
                },
              },
            ],
          },
        },
      },
      {}
    );

    expect(runtimePlan.runtimeSteps[0]?.branch).toEqual(
      expect.objectContaining({
        onMatch: 'takeover',
        onMismatch: 'continue',
        takeoverReason: '检测到验证码错误，需要人工接管',
      })
    );
  });

  it('evaluates safe branch/loop conditions and rejects unsafe identifiers', () => {
    const support = new CapabilityReleaseBrowserRuntimeSupportService();

    expect(
      support.evaluateBrowserBranchStep(
        {
          branch: {
            conditionFn: '(ctx) => String(ctx.pageText || "").includes("验证码错误")',
            onMatch: 'takeover',
            onMismatch: 'continue',
            takeoverReason: '需要人工处理验证码',
          },
        },
        { pageText: '提示：验证码错误，请重试' }
      )
    ).toEqual(
      expect.objectContaining({
        outcome: 'takeover',
        takeover: true,
        takeoverReason: '需要人工处理验证码',
      })
    );

    expect(
      support.evaluateBrowserBranchStep(
        {
          branch: {
            conditionFn: '(ctx) => { return process.exit(1); }',
            onMatch: 'continue',
            onMismatch: 'takeover',
          },
        },
        {}
      )
    ).toEqual(
      expect.objectContaining({
        outcome: 'stop',
        error: expect.stringContaining('不安全标识符'),
      })
    );

    expect(
      support.evaluateLoopStopCondition('!String(value || "").includes("保留中")', '承認済み')
    ).toBe(true);
    expect(support.evaluateLoopStopCondition('value === 0', 0)).toBe(true);
  });

  it('short-circuits fallback read_value when only_when_empty primary variable already has a value', async () => {
    const executor = new CapabilityReleaseBrowserRuntimeStepExecutorService(
      new BrowserRecordingActionPolicyService(),
      new CapabilityReleaseBrowserRuntimeSupportService(),
      new BrowserPostStateReconcilerService(),
      new BrowserRuntimeStepResultStateService()
    );
    const state: any = {
      variables: { manual_signal: 'authenticated' },
      logs: [],
      stepResults: [],
      warnings: [],
      runtimeEvidence: {},
      attemptsByStep: {},
      preserveRuntimeSession: false,
    };

    const result = await executor.executeSequence(
      {
        browserWorkerUrl: 'http://127.0.0.1:1',
        runtimeExecutionId: 'exec-1',
        runtimeSessionId: 'rt-1',
        backend: 'cli',
        skillId: 'skill-1',
        release: { id: 'rel-1' },
        runtimeInput: {},
        options: { metadata: {} },
        failWithAudit: jest.fn(),
      } as any,
      [
        {
          id: 'fallback_read',
          name: 'fallback body read',
          action: 'read_value',
          target: 'body',
          args: { selector: 'body', method: 'innerText', only_when_empty: 'manual_signal' },
          outputVar: 'manual_text',
        },
      ],
      'Main',
      state
    );

    expect(result).toBeNull();
    expect(state.variables.manual_text).toBe('');
    expect(state.stepResults[0]).toEqual(
      expect.objectContaining({
        stepId: 'fallback_read',
        skipped: true,
        skippedReason: 'primary_signal_present:manual_signal',
      })
    );
  });

  it('compiles count loop stopWhen with method=count and reuses after-check as next before-check', async () => {
    const loopPlan = createService().buildRuntimePlan(
      {
        runtimeMetadata: {
          executionPlan: {
            templateSteps: [
              {
                step_id: 'step_row',
                action: 'click',
                locator: { type: 'css', value: '.pending-row' },
                description: '处理当前项',
              },
            ],
            loopDraft: {
              mode: 'repeat_until',
              target: { scope: 'current_list' },
              eachIteration: { stepIds: ['step_row'], stepCount: 1 },
              stopWhen: {
                read: { type: 'count', locator: { type: 'css', value: '.pending-row' } },
                conditionFn: 'value === 0',
                description: '待处理条数为 0 时停止',
              },
              maxIterations: 5,
              onNoProgress: 'stop',
            },
          },
        },
      },
      {}
    ).loopPlan!;

    expect(loopPlan.stopWhen.read.step.args).toEqual({
      selector: '.pending-row',
      method: 'count',
    });

    const postSpy = jest
      .spyOn(axios, 'post')
      .mockResolvedValueOnce({ data: { success: true, output: { text: '2' } } } as any) // iter 1 before
      .mockResolvedValueOnce({ data: { success: true, output: { text: '1' } } } as any) // iter 1 after (reused as iter 2 before!)
      .mockResolvedValueOnce({ data: { success: true, output: { text: '0' } } } as any); // iter 2 after

    const stepExecutor = {
      executeSequence: jest.fn().mockResolvedValue(null),
    };
    const loopExecutor = new CapabilityReleaseBrowserRuntimeLoopExecutorService(
      stepExecutor as any,
      new CapabilityReleaseBrowserRuntimeSupportService(),
      new BrowserRuntimeStepResultStateService()
    );
    const state: any = {
      variables: {},
      logs: [],
      stepResults: [],
      warnings: [],
      runtimeEvidence: {},
      attemptByStepId: {},
      preserveRuntimeSession: false,
    };

    try {
      const result = await loopExecutor.executeLoopPlan(
        {
          browserWorkerUrl: 'http://127.0.0.1:1',
          runtimeExecutionId: 'exec-loop',
          runtimeSessionId: 'rt-loop',
          backend: 'cli',
          skillId: 'skill-loop',
          release: { id: 'rel-loop' },
          runtimeInput: {},
          options: { metadata: {} },
          loopPlan,
          failWithAudit: jest.fn(),
        } as any,
        state
      );

      expect(result).toBeNull();
      expect(stepExecutor.executeSequence).toHaveBeenCalledTimes(2);
      // 2N = 4 without reuse; N+1 = 3 with reuse!
      expect(postSpy).toHaveBeenCalledTimes(3);
    } finally {
      postSpy.mockRestore();
    }
  });
});
