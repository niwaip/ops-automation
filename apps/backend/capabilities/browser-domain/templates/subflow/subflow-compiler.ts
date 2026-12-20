import { SubflowRegistry } from './subflow.registry';
import {
  CompiledSubflowStep,
  CompiledSubflowWorkflowPlan,
  SubflowContractV1,
  SubflowWorkflowDefinition,
} from './subflow.types';

/**
 * Compiles a business workflow composed of versioned `call_subflow` nodes
 * into a deterministic `browser-recording-ir/v1` execution plan while enforcing
 * input/output schema bindings, version resolution, cycle guards, and postconditions.
 */
export function compileSubflowWorkflow(
  workflow: SubflowWorkflowDefinition,
  registry: SubflowRegistry
): CompiledSubflowWorkflowPlan {
  if (!workflow.nodes?.length) {
    throw new Error(`Workflow "${workflow.workflow_id}" has no nodes to compile`);
  }

  const commands: CompiledSubflowStep[] = [];
  const dependencies = new Map<string, { subflowId: string; version: string }>();

  for (const node of workflow.nodes) {
    const subflow = registry.resolve(node.subflow_id, node.version);
    if (!subflow) {
      throw new Error(
        `Workflow "${workflow.workflow_id}" node "${node.node_id}" references missing subflow "${node.subflow_id}@${node.version}"`
      );
    }

    validateInputBindings(workflow.workflow_id, node.node_id, subflow, node.input_bindings || {});
    validateOutputBindings(workflow.workflow_id, node.node_id, subflow, node.output_bindings);

    dependencies.set(`${subflow.subflow_id}@${subflow.version}`, {
      subflowId: subflow.subflow_id,
      version: subflow.version,
    });

    const expanded = expandSubflowSteps({
      subflow,
      workflowNodeId: node.node_id,
      inputBindings: node.input_bindings || {},
      outputBindings: node.output_bindings,
      registry,
      stack: new Set([`${subflow.subflow_id}@${subflow.version}`]),
      globalOffset: commands.length,
    });
    commands.push(...expanded);
  }

  return {
    executionPlanVersion: 'browser-recording-ir/v1',
    workflowId: workflow.workflow_id,
    workflowVersion: workflow.version,
    backend: 'playwright-sdk',
    commands,
    subflowDependencies: [...dependencies.values()],
    runtimeHints: {
      sourceType: 'subflow_workflow',
      fixedPlan: true,
    },
  };
}

function expandSubflowSteps(input: {
  subflow: SubflowContractV1;
  workflowNodeId: string;
  inputBindings: Record<string, string | number | boolean>;
  outputBindings?: Record<string, string>;
  registry: SubflowRegistry;
  stack: Set<string>;
  globalOffset: number;
}): CompiledSubflowStep[] {
  const { subflow, workflowNodeId, inputBindings, outputBindings, registry, stack } = input;
  const result: CompiledSubflowStep[] = [];
  const totalSteps = subflow.steps.length;

  for (const [idx, step] of subflow.steps.entries()) {
    if (step.action === 'call_subflow' && step.subflow_ref) {
      const nested = registry.resolve(step.subflow_ref.subflow_id, step.subflow_ref.version);
      if (!nested) {
        throw new Error(
          `Subflow "${subflow.subflow_id}@${subflow.version}" references missing nested subflow "${step.subflow_ref.subflow_id}@${step.subflow_ref.version}"`
        );
      }
      const nestedKey = `${nested.subflow_id}@${nested.version}`;
      if (stack.has(nestedKey)) {
        throw new Error(`Circular subflow reference detected: ${[...stack, nestedKey].join(' -> ')}`);
      }
      const nestedBindings: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(step.subflow_ref.input_bindings || {})) {
        nestedBindings[k] = typeof v === 'string' ? interpolate(v, inputBindings) : (v as number | boolean);
      }
      const nextStack = new Set(stack);
      nextStack.add(nestedKey);
      result.push(
        ...expandSubflowSteps({
          subflow: nested,
          workflowNodeId,
          inputBindings: nestedBindings,
          outputBindings: step.subflow_ref.output_bindings,
          registry,
          stack: nextStack,
          globalOffset: input.globalOffset + result.length,
        })
      );
      continue;
    }

    const params: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(step.params || {})) {
      params[k] = typeof v === 'string' ? interpolate(v, inputBindings) : v;
    }

    const locator = step.locator
      ? {
          ...step.locator,
          value: interpolate(step.locator.value, inputBindings),
        }
      : undefined;

    const isFirst = idx === 0;
    const isLast = idx === totalSteps - 1;
    const combinedPostAssertions = [
      ...(step.post_assertions || []),
      ...(isLast ? subflow.postconditions || [] : []),
    ];

    result.push({
      stepId: `step_${input.globalOffset + result.length + 1}`,
      workflowNodeId,
      sourceSubflow: {
        subflowId: subflow.subflow_id,
        version: subflow.version,
        originalStepId: step.step_id,
      },
      tool: step.action,
      params: {
        ...params,
        ...(locator ? { target: locator.value } : {}),
        ...(step.wait ? { wait: step.wait } : {}),
      },
      ...(locator ? { locator } : {}),
      ...(isFirst && subflow.preconditions?.length ? { preconditions: subflow.preconditions } : {}),
      ...(combinedPostAssertions.length > 0 ? { postAssertions: combinedPostAssertions } : {}),
      ...(step.output_var ? { outputVar: step.output_var } : {}),
      ...(isLast && outputBindings ? { outputBindings } : {}),
    });
  }

  return result;
}

function validateInputBindings(
  workflowId: string,
  nodeId: string,
  subflow: SubflowContractV1,
  bindings: Record<string, unknown>
): void {
  const required = subflow.input_schema.required || [];
  for (const field of required) {
    if (bindings[field] === undefined || bindings[field] === null) {
      throw new Error(
        `Workflow "${workflowId}" node "${nodeId}" is missing required input binding "${field}" for subflow "${subflow.subflow_id}@${subflow.version}"`
      );
    }
  }
}

function validateOutputBindings(
  workflowId: string,
  nodeId: string,
  subflow: SubflowContractV1,
  outputBindings?: Record<string, string>
): void {
  if (!outputBindings) return;
  const declaredOutputs = new Set(Object.keys(subflow.output_schema.properties || {}));
  for (const sourceKey of Object.keys(outputBindings)) {
    if (!declaredOutputs.has(sourceKey)) {
      throw new Error(
        `Workflow "${workflowId}" node "${nodeId}" binds undeclared output "${sourceKey}" from subflow "${subflow.subflow_id}@${subflow.version}"`
      );
    }
  }
}

function interpolate(
  template: string,
  bindings: Record<string, string | number | boolean>
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => {
    const val = bindings[key];
    return val !== undefined ? String(val) : match;
  });
}
