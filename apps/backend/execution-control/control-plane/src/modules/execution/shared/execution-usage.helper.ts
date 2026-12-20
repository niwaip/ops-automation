export type AggregatedExecutionUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

type LoggerLike = {
  warn: (message: string) => void;
};

type PrismaUsageLike = {
  llmUsageLedger?: {
    aggregate: (args: {
      where: { executionId: string };
      _sum: { inputTokens: true; outputTokens: true };
    }) => Promise<{ _sum?: { inputTokens?: number | null; outputTokens?: number | null } }>;
  };
  $queryRaw?: <T = unknown>(query: TemplateStringsArray, ...values: unknown[]) => Promise<T>;
  executionStep?: {
    findMany: (args: {
      where: { executionId: string };
      select: { outputJson: true };
    }) => Promise<Array<{ outputJson?: unknown }>>;
  };
};

function toPositiveUsage(
  promptTokens: unknown,
  completionTokens: unknown,
  totalTokens?: unknown
): AggregatedExecutionUsage | undefined {
  const prompt = Math.max(0, Number(promptTokens) || 0);
  const completion = Math.max(0, Number(completionTokens) || 0);
  const explicitTotal = Math.max(0, Number(totalTokens) || 0);
  const total = explicitTotal > 0 ? explicitTotal : prompt + completion;
  if (prompt === 0 && completion === 0 && total === 0) {
    return undefined;
  }
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
  };
}

/**
 * Aggregates token usage for an execution using a tiered fallback chain:
 * 1. `llm_usage_ledger` (authoritative ledger when MODEL_INVOCATION_LEDGER_ENABLED=true)
 * 2. `llm_operation_invocations` (always recorded by LlmOperationV2RuntimeService)
 * 3. `execution_steps.output_json.__usage` (inline usage returned by LLM runtime adapter)
 */
export async function aggregateExecutionUsage(
  prisma: PrismaUsageLike,
  executionId: string,
  logger?: LoggerLike
): Promise<AggregatedExecutionUsage | undefined> {
  if (prisma.llmUsageLedger) {
    try {
      const ledgerAgg = await prisma.llmUsageLedger.aggregate({
        where: { executionId },
        _sum: {
          inputTokens: true,
          outputTokens: true,
        },
      });
      const usage = toPositiveUsage(
        ledgerAgg._sum?.inputTokens,
        ledgerAgg._sum?.outputTokens
      );
      if (usage) {
        return usage;
      }
    } catch (err) {
      logger?.warn(
        `Failed to aggregate llm_usage_ledger for execution ${executionId}: ${(err as Error).message}`
      );
    }
  }

  if (typeof prisma.$queryRaw === 'function') {
    try {
      const rows = await prisma.$queryRaw<
        Array<{
          input_tokens: bigint | number | string | null;
          output_tokens: bigint | number | string | null;
          total_tokens: bigint | number | string | null;
        }>
      >`
        SELECT
          COALESCE(SUM(COALESCE((token_usage_json->>'inputTokens')::bigint, (token_usage_json->>'promptTokens')::bigint, 0)), 0) AS input_tokens,
          COALESCE(SUM(COALESCE((token_usage_json->>'outputTokens')::bigint, (token_usage_json->>'completionTokens')::bigint, 0)), 0) AS output_tokens,
          COALESCE(SUM(COALESCE((token_usage_json->>'totalTokens')::bigint, 0)), 0) AS total_tokens
        FROM llm_operation_invocations
        WHERE execution_id = ${executionId}::uuid
          AND token_usage_json IS NOT NULL
      `;
      const row = rows?.[0];
      if (row) {
        const usage = toPositiveUsage(row.input_tokens, row.output_tokens, row.total_tokens);
        if (usage) {
          return usage;
        }
      }
    } catch (err) {
      logger?.warn(
        `Failed to aggregate llm_operation_invocations for execution ${executionId}: ${(err as Error).message}`
      );
    }
  }

  if (prisma.executionStep?.findMany) {
    try {
      const steps = await prisma.executionStep.findMany({
        where: { executionId },
        select: { outputJson: true },
      });
      let prompt = 0;
      let completion = 0;
      let total = 0;
      for (const step of steps || []) {
        const out = step?.outputJson;
        if (!out || typeof out !== 'object' || Array.isArray(out)) continue;
        const stepUsage = (out as Record<string, unknown>).__usage;
        if (!stepUsage || typeof stepUsage !== 'object' || Array.isArray(stepUsage)) continue;
        const rec = stepUsage as Record<string, unknown>;
        const p = Math.max(0, Number(rec.promptTokens ?? rec.prompt_tokens ?? rec.inputTokens) || 0);
        const c = Math.max(
          0,
          Number(rec.completionTokens ?? rec.completion_tokens ?? rec.outputTokens) || 0
        );
        const t = Math.max(0, Number(rec.totalTokens ?? rec.total_tokens) || p + c);
        prompt += p;
        completion += c;
        total += t;
      }
      return toPositiveUsage(prompt, completion, total);
    } catch (err) {
      logger?.warn(
        `Failed to aggregate step __usage for execution ${executionId}: ${(err as Error).message}`
      );
    }
  }

  return undefined;
}
