import { aggregateExecutionUsage } from '../src/modules/execution/shared/execution-usage.helper';

describe('aggregateExecutionUsage', () => {
  it('prefers llm_usage_ledger when ledger rows exist', async () => {
    const prisma = {
      llmUsageLedger: {
        aggregate: jest.fn().mockResolvedValue({
          _sum: { inputTokens: 120, outputTokens: 80 },
        }),
      },
      $queryRaw: jest.fn(),
    };

    const usage = await aggregateExecutionUsage(prisma, 'exec-1');
    expect(usage).toEqual({
      prompt_tokens: 120,
      completion_tokens: 80,
      total_tokens: 200,
    });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('falls back to llm_operation_invocations when ledger is empty', async () => {
    const prisma = {
      llmUsageLedger: {
        aggregate: jest.fn().mockResolvedValue({
          _sum: { inputTokens: 0, outputTokens: 0 },
        }),
      },
      $queryRaw: jest.fn().mockResolvedValue([
        { input_tokens: 4856n, output_tokens: 1816n, total_tokens: 6672n },
      ]),
    };

    const usage = await aggregateExecutionUsage(prisma, 'b6839bd9-bd1a-4d22-a6cb-6ca452afe63a');
    expect(usage).toEqual({
      prompt_tokens: 4856,
      completion_tokens: 1816,
      total_tokens: 6672,
    });
  });

  it('falls back to execution_steps.output_json.__usage when ledger and invocations are unavailable', async () => {
    const prisma = {
      llmUsageLedger: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { inputTokens: null, outputTokens: null } }),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      executionStep: {
        findMany: jest.fn().mockResolvedValue([
          { outputJson: { content: 'ok', __usage: { promptTokens: 300, completionTokens: 200, totalTokens: 500 } } },
          { outputJson: { content: 'step2', __usage: { promptTokens: 50, completionTokens: 25 } } },
        ]),
      },
    };

    const usage = await aggregateExecutionUsage(prisma, 'exec-3');
    expect(usage).toEqual({
      prompt_tokens: 350,
      completion_tokens: 225,
      total_tokens: 575,
    });
  });

  it('returns undefined when no usage records exist anywhere', async () => {
    const prisma = {
      llmUsageLedger: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { inputTokens: 0, outputTokens: 0 } }),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ input_tokens: 0n, output_tokens: 0n, total_tokens: 0n }]),
      executionStep: {
        findMany: jest.fn().mockResolvedValue([{ outputJson: { ok: true } }]),
      },
    };

    expect(await aggregateExecutionUsage(prisma, 'exec-empty')).toBeUndefined();
  });
});
