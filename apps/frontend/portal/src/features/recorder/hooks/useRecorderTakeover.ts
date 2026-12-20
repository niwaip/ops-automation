import { useState, useEffect, useCallback } from 'react';
import { message } from 'antd';
import type { RecorderTakeoverViewState } from '@/features/recorder/lib/types';
import recorderRuntimeService from '@/services/recorder.service';
import type {
  CommandHistoryEntry,
  ExecutionBackend,
  MCPCommand,
  TakeoverUiState,
} from '../components/AIControls.types';
import { createIdleTakeoverState, resolveErrorMessage } from '../components/AIControls.utils';

export interface UseRecorderTakeoverParams {
  executionBackend: ExecutionBackend;
  recorderDebugSessionId?: string;
  setHistory: React.Dispatch<React.SetStateAction<CommandHistoryEntry[]>>;
  setCurrentPageUrl: (url: string) => void;
  onBrowserEndpoints?: (endpoints: { novnc?: string; cdp?: string }) => void;
  onTakeoverStateChange?: (state: RecorderTakeoverViewState) => void;
}

export const useRecorderTakeover = ({
  executionBackend,
  recorderDebugSessionId,
  setHistory,
  setCurrentPageUrl,
  onBrowserEndpoints,
  onTakeoverStateChange,
}: UseRecorderTakeoverParams) => {
  const [takeoverState, setTakeoverState] = useState<TakeoverUiState>(createIdleTakeoverState);

  useEffect(() => {
    onTakeoverStateChange?.({
      mode: takeoverState.mode,
      runtimeSessionId: takeoverState.runtimeSessionId,
      sessionId: takeoverState.sessionId,
      backend: takeoverState.backend,
      takeoverSessionId: takeoverState.takeoverSessionId,
      reason: takeoverState.reason,
      strategy: takeoverState.strategy,
      explanation: takeoverState.explanation,
      currentPageUrl: takeoverState.observation?.currentPageUrl,
      patchStepCount: takeoverState.patchSteps.length,
      resumeCommandCount: takeoverState.resumeCommands.length,
    });
  }, [onTakeoverStateChange, takeoverState]);

  const resetTakeoverState = useCallback(() => {
    setTakeoverState(createIdleTakeoverState());
  }, []);

  const markTakeoverRequired = useCallback(
    (input: {
      runtimeSessionId?: string;
      sessionId?: string;
      backend: ExecutionBackend;
      reason: string;
      originalCommands: MCPCommand[];
      failedCommand?: MCPCommand;
      verifyCleared?: TakeoverUiState['verifyCleared'];
    }) => {
      const runtimeSessionId = input.runtimeSessionId?.trim();
      if (!runtimeSessionId) {
        return;
      }

      setTakeoverState((prev) => {
        if (
          prev.mode === 'recording' ||
          prev.mode === 'reconciling' ||
          prev.mode === 'ready_to_resume' ||
          prev.mode === 'resuming'
        ) {
          return prev;
        }

        return {
          mode: 'required',
          runtimeSessionId,
          sessionId: input.sessionId,
          backend: input.backend,
          reason: input.reason,
          originalCommands: input.originalCommands,
          failedCommand: input.failedCommand
            ? {
                ...input.failedCommand,
                errorMessage: input.reason,
              }
            : undefined,
          patchSteps: [],
          resumeCommands: [],
          verifyCleared: input.verifyCleared,
          gateBlocked: false,
        };
      });
    },
    []
  );

  const handleStartTakeover = async () => {
    if (takeoverState.mode !== 'required' || !takeoverState.runtimeSessionId) {
      return;
    }

    try {
      const response = await recorderRuntimeService.startTakeover({
        runtimeSessionId: takeoverState.runtimeSessionId,
        sessionId: takeoverState.sessionId,
        backend: takeoverState.backend || executionBackend,
        failedCommand: takeoverState.failedCommand,
        reason: takeoverState.reason,
      });
      setTakeoverState((prev) => ({
        ...prev,
        mode: 'recording',
        takeoverSessionId: response.takeoverSessionId,
      }));
      if (response.endpoints) {
        onBrowserEndpoints?.(response.endpoints);
      }
      void message.success('已进入人工接管模式');
    } catch (error: unknown) {
      void message.error(resolveErrorMessage(error, '进入人工接管失败'));
    }
  };

  const runReconcile = async (input: {
    sessionId: string;
    runtimeSessionId: string;
    backend: ExecutionBackend;
    failedCommand?: TakeoverUiState['failedCommand'];
    originalCommands: MCPCommand[];
    patchSteps: TakeoverUiState['patchSteps'];
    observation: NonNullable<TakeoverUiState['observation']>;
  }) => {
    setTakeoverState((prev) => ({
      ...prev,
      mode: 'reconciling',
      patchSteps: input.patchSteps,
      observation: input.observation,
    }));

    try {
      const reconcile = await recorderRuntimeService.reconcileAfterTakeover(input);
      setTakeoverState((prev) => ({
        ...prev,
        mode: 'ready_to_resume',
        patchSteps: input.patchSteps,
        observation: input.observation,
        strategy: reconcile.strategy,
        explanation: reconcile.explanation,
        resumeCommands: reconcile.resumeCommands,
      }));
      void message.success('已生成恢复方案');
    } catch (error: unknown) {
      setTakeoverState((prev) => ({
        ...prev,
        mode: 'ready_to_resume',
        patchSteps: input.patchSteps,
        observation: input.observation,
        explanation: resolveErrorMessage(error, '恢复方案生成失败'),
        resumeCommands: [],
      }));
      void message.warning('已结束接管，但恢复方案生成失败，可点击重试');
    }
  };

  const handleStopTakeover = async () => {
    if (
      takeoverState.mode !== 'recording' ||
      !takeoverState.runtimeSessionId ||
      !takeoverState.takeoverSessionId
    ) {
      return;
    }

    setTakeoverState((prev) => ({
      ...prev,
      mode: 'reconciling',
    }));

    try {
      const stopped = await recorderRuntimeService.stopTakeover({
        runtimeSessionId: takeoverState.runtimeSessionId,
        takeoverSessionId: takeoverState.takeoverSessionId,
      });

      if (stopped.observation.currentPageUrl) {
        setCurrentPageUrl(stopped.observation.currentPageUrl);
      }

      await runReconcile({
        sessionId: takeoverState.sessionId || recorderDebugSessionId || stopped.runtimeSessionId,
        runtimeSessionId: stopped.runtimeSessionId,
        backend: takeoverState.backend || executionBackend,
        failedCommand: takeoverState.failedCommand,
        originalCommands: takeoverState.originalCommands,
        patchSteps: stopped.patchSteps,
        observation: stopped.observation,
      });
    } catch (error: unknown) {
      setTakeoverState((prev) => ({
        ...prev,
        mode: 'recording',
      }));
      void message.error(resolveErrorMessage(error, '结束人工接管失败'));
    }
  };

  const handleRetryReconcile = async () => {
    if (
      takeoverState.mode !== 'ready_to_resume' ||
      !takeoverState.runtimeSessionId ||
      !takeoverState.observation
    ) {
      return;
    }

    await runReconcile({
      sessionId:
        takeoverState.sessionId || recorderDebugSessionId || takeoverState.runtimeSessionId,
      runtimeSessionId: takeoverState.runtimeSessionId,
      backend: takeoverState.backend || executionBackend,
      failedCommand: takeoverState.failedCommand,
      originalCommands: takeoverState.originalCommands,
      patchSteps: takeoverState.patchSteps,
      observation: takeoverState.observation,
    });
  };

  const handleResumeAfterTakeover = async (options?: { force?: boolean }) => {
    if (
      takeoverState.mode !== 'ready_to_resume' ||
      !takeoverState.runtimeSessionId ||
      takeoverState.resumeCommands.length === 0
    ) {
      return;
    }

    setTakeoverState((prev) => ({
      ...prev,
      mode: 'resuming',
      gateBlocked: false,
    }));

    try {
      const verifyCleared = takeoverState.verifyCleared
        ? {
            ...takeoverState.verifyCleared,
            ...(options?.force ? { force: true } : {}),
          }
        : undefined;
      const resumed = await recorderRuntimeService.resumeAfterTakeover({
        runtimeSessionId: takeoverState.runtimeSessionId,
        takeoverSessionId: takeoverState.takeoverSessionId,
        backend: takeoverState.backend || executionBackend,
        strategy: takeoverState.strategy,
        resumeCommands: takeoverState.resumeCommands,
        ...(verifyCleared ? { verifyCleared } : {}),
      });

      if (resumed.status === 'gate_still_active' || resumed.gateActive) {
        const warningText =
          resumed.gateMessage || '检测到人工介入门禁仍未解除，请完成处理后再点击继续执行';
        setTakeoverState((prev) => ({
          ...prev,
          mode: 'ready_to_resume',
          explanation: warningText,
          gateBlocked: true,
        }));
        void message.warning(warningText);
        return;
      }

      setHistory((prev) => [
        ...prev,
        {
          id: Date.now().toString(),
          type: 'system',
          content: resumed.success
            ? `已按 ${takeoverState.strategy || '恢复方案'} 继续执行`
            : '恢复执行返回失败状态，请查看详情后重试',
          timestamp: new Date(),
          backend: takeoverState.backend || executionBackend,
        },
      ]);
      resetTakeoverState();
      void message.success(resumed.success ? '已恢复 AI 执行' : '恢复执行完成，但结果为失败');
    } catch (error: unknown) {
      setTakeoverState((prev) => ({
        ...prev,
        mode: 'ready_to_resume',
      }));
      void message.error(resolveErrorMessage(error, '恢复执行失败'));
    }
  };

  return {
    takeoverState,
    setTakeoverState,
    resetTakeoverState,
    markTakeoverRequired,
    handleStartTakeover,
    handleStopTakeover,
    handleRetryReconcile,
    handleResumeAfterTakeover,
  };
};
