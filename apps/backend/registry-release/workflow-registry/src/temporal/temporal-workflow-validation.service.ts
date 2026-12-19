import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { getWorkflowValidationAgentUrl } from './service-endpoints';

@Injectable()
export class TemporalWorkflowValidationService {
  private readonly logger = new Logger(TemporalWorkflowValidationService.name);

  async validateWorkflowReal(
    code: string,
    fn: string,
    input?: Record<string, any>,
    taskQueue?: string,
    timeout?: string
  ): Promise<{ success: boolean; logs: string[]; result?: any; error?: string; score: number }> {
    const logs: string[] = [];

    try {
      const validationAgentUrl = this.getWorkflowValidationAgentUrl();
      const workflowId = `workflow-validate-${Date.now()}`;
      const validationInput = {
        ...(input || { test: 'workflow-validation' }),
      };
      if (!validationInput.runtimeSessionId) {
        validationInput.runtimeSessionId = workflowId;
      }
      if (!validationInput.workflowId) {
        validationInput.workflowId = workflowId;
      }

      const internalSecret =
        process.env.INTERNAL_API_SHARED_SECRET ||
        process.env.INTERNAL_API_SECRET ||
        (process.env.NODE_ENV !== 'production' ? 'ops_internal_shared_secret_change_me' : '');
      const response = await axios.post<any>(
        `${validationAgentUrl}/validate-workflow`,
        {
          code,
          fn_name: fn,
          workflow_id: workflowId,
          input_data: validationInput,
          task_queue: taskQueue,
          timeout: timeout || '180s',
        },
        {
          timeout: Number(process.env.WORKFLOW_VALIDATION_TIMEOUT_MS || 300000),
          headers: internalSecret ? { 'x-internal-auth': internalSecret } : undefined,
        }
      );

      logs.push(`Workflow validation response: ${JSON.stringify(response.data)}`);

      const executionResult = response.data?.result;
      const rawResult = executionResult?.result;
      const executionStatus = String(rawResult?.execution?.status || '').trim().toLowerCase();
      const hasFailedExecutionStatus =
        Boolean(executionStatus) && executionStatus !== 'success';
      const executionErrorCode =
        rawResult?.result?.businessData?.errorCode ||
        rawResult?.businessData?.errorCode ||
        rawResult?.errorCode;
      const executionErrorMessage =
        rawResult?.result?.businessData?.errorMessage ||
        rawResult?.businessData?.errorMessage ||
        rawResult?.errorMessage ||
        (hasFailedExecutionStatus ? `工作流执行状态为 "${executionStatus}"` : undefined);

      const resolvedError =
        executionResult?.error ||
        (hasFailedExecutionStatus || executionErrorCode
          ? executionErrorMessage || `执行错误: ${executionErrorCode || executionStatus}`
          : undefined);

      const resultSuccess =
        response.data?.success === true &&
        executionResult?.success === true &&
        !executionResult?.error &&
        !hasFailedExecutionStatus &&
        !executionErrorCode;

      if (resolvedError) {
        logs.push(`执行错误: ${resolvedError}`);
      }

      return {
        success: resultSuccess,
        logs,
        result: executionResult,
        error: resolvedError,
        score: resultSuccess ? 100 : 0,
      };
    } catch (error: any) {
      this.logger.error(`Workflow real validation failed: ${error.message}`);
      logs.push(`Error: ${error.message}`);
      return {
        success: false,
        logs,
        error: error.message,
        score: 0,
      };
    }
  }

  async validateWorkflowRealStreaming(
    code: string,
    fn: string,
    input: Record<string, any> | undefined,
    taskQueue: string | undefined,
    timeout: string | undefined,
    onLog: (log: string) => void
  ): Promise<{
    success: boolean;
    result?: any;
    logs?: string[];
    traceback?: string;
    error?: string;
    score: number;
  }> {
    const validationAgentUrl = this.getWorkflowValidationAgentUrl();
    const workflowId = `workflow-validate-${Date.now()}`;
    const validationInput = {
      ...(input || { test: 'workflow-validation' }),
    };
    if (!validationInput.runtimeSessionId) {
      validationInput.runtimeSessionId = workflowId;
    }
    if (!validationInput.workflowId) {
      validationInput.workflowId = workflowId;
    }
    const streamedLogs: string[] = [];
    const pushLog = (log: string) => {
      streamedLogs.push(log);
      onLog(log);
    };

    pushLog(`[${new Date().toISOString()}] 连接到 Workflow 测试 Worker: ${validationAgentUrl}`);
    pushLog(`[${new Date().toISOString()}] Workflow ID: ${workflowId}`);

    try {
      pushLog(`[${new Date().toISOString()}] 开始真实验证工作流代码...`);
      const internalSecret =
        process.env.INTERNAL_API_SHARED_SECRET ||
        process.env.INTERNAL_API_SECRET ||
        (process.env.NODE_ENV !== 'production' ? 'ops_internal_shared_secret_change_me' : '');
      const response = await axios.post(
        `${validationAgentUrl}/validate-workflow/stream`,
        {
          code,
          fn_name: fn,
          workflow_id: workflowId,
          input_data: validationInput,
          task_queue: taskQueue,
          timeout: timeout || '180s',
        },
        {
          responseType: 'stream',
          timeout: Number(process.env.WORKFLOW_VALIDATION_TIMEOUT_MS || 300000),
          headers: internalSecret ? { 'x-internal-auth': internalSecret } : undefined,
        }
      );
      const stream = response.data as NodeJS.ReadableStream;

      const finalEvent = await new Promise<any>((resolve, reject) => {
        let buffer = '';
        let resolved = false;

        const processChunk = (chunk: string) => {
          buffer += chunk;
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            if (!line.startsWith('data: ')) {
              continue;
            }
            try {
              const event = JSON.parse(line.slice(6)) as {
                type?: string;
                content?: string;
                success?: boolean;
                result?: any;
                error?: string;
                traceback?: string;
              };
              if (event.type === 'log' && event.content) {
                pushLog(event.content);
                continue;
              }
              if (event.type === 'done') {
                resolved = true;
                resolve(event);
                return;
              }
              if (event.type === 'error') {
                resolved = true;
                reject(new Error(event.content || 'Workflow validation stream failed'));
                return;
              }
            } catch (parseError: any) {
              this.logger.warn(
                `Failed to parse validation stream event: ${parseError?.message || parseError}`
              );
            }
          }
        };

        stream.on('data', (chunk: Buffer | string) => {
          processChunk(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
        });
        stream.on('end', () => {
          if (!resolved) {
            reject(new Error('Workflow validation stream ended without done event'));
          }
        });
        stream.on('error', (streamError: Error) => {
          reject(streamError);
        });
      });

      const finalResult = finalEvent.result;
      const executionStatus = String(finalResult?.execution?.status || '').trim().toLowerCase();
      const hasFailedExecutionStatus =
        Boolean(executionStatus) && executionStatus !== 'success';
      const executionErrorCode =
        finalResult?.result?.businessData?.errorCode ||
        finalResult?.businessData?.errorCode ||
        finalResult?.errorCode;
      const executionErrorMessage =
        finalResult?.result?.businessData?.errorMessage ||
        finalResult?.businessData?.errorMessage ||
        finalResult?.errorMessage ||
        (hasFailedExecutionStatus ? `工作流执行状态为 "${executionStatus}"` : undefined);

      const resolvedError =
        finalEvent.error ||
        (hasFailedExecutionStatus || executionErrorCode
          ? executionErrorMessage || `执行错误: ${executionErrorCode || executionStatus}`
          : undefined);

      const resultSuccess =
        finalEvent.success === true &&
        !finalEvent.error &&
        !hasFailedExecutionStatus &&
        !executionErrorCode;

      pushLog(`[${new Date().toISOString()}] 响应状态: ${resultSuccess ? '成功' : '失败'}`);

      if (resolvedError) {
        pushLog(`[${new Date().toISOString()}] 执行错误: ${resolvedError}`);
        if (finalEvent.traceback) {
          pushLog(`[${new Date().toISOString()}] 详细堆栈:\n${finalEvent.traceback}`);
        }
      }

      if (resultSuccess) {
        pushLog(
          `[${new Date().toISOString()}] 执行成功，返回结果: ${JSON.stringify(finalResult, null, 2)}`
        );
      }

      return {
        success: resultSuccess,
        result: finalResult,
        logs: streamedLogs,
        error: resolvedError,
        traceback: finalEvent.traceback,
        score: resultSuccess ? 100 : 0,
      };
    } catch (error: any) {
      this.logger.error(`Workflow real validation failed: ${error.message}`);
      pushLog(`[${new Date().toISOString()}] 错误: ${error.message}`);
      return {
        success: false,
        logs: streamedLogs,
        error: error.message,
        score: 0,
      };
    }
  }

  private getWorkflowValidationAgentUrl(): string {
    return getWorkflowValidationAgentUrl();
  }
}
