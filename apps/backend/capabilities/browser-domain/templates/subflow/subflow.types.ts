import type {
  ParamsSchema,
  TemplateStep,
  TemplateStatus,
} from '../types/template.types';

export const BROWSER_SUBFLOW_SCHEMA_VERSION = 'browser-subflow/v1';

export interface SubflowAssertionSpec {
  code?: string;
  type:
    | 'dom_visible'
    | 'dom_hidden'
    | 'dom_text'
    | 'dom_value'
    | 'dom_count'
    | 'url_contains'
    | 'network_response';
  selector?: string;
  locator?: Record<string, unknown>;
  expected?: unknown;
  exact?: boolean;
  urlPattern?: string;
  method?: string;
  expectedStatus?: number | number[];
  jsonPath?: string;
  expectedValue?: unknown;
  timeoutMs?: number;
}

export interface SubflowStepSpec extends TemplateStep {
  post_assertions?: SubflowAssertionSpec[];
}

export interface SubflowContractV1 {
  schema_version: typeof BROWSER_SUBFLOW_SCHEMA_VERSION;
  subflow_id: string;
  version: string;
  name: string;
  description?: string;
  status: TemplateStatus;
  input_schema: ParamsSchema;
  output_schema: ParamsSchema;
  preconditions?: SubflowAssertionSpec[];
  postconditions?: SubflowAssertionSpec[];
  steps: SubflowStepSpec[];
}

export interface SubflowWorkflowNode {
  node_id: string;
  type: 'call_subflow';
  subflow_id: string;
  version: string;
  input_bindings: Record<string, string | number | boolean>;
  output_bindings?: Record<string, string>;
}

export interface SubflowWorkflowDefinition {
  workflow_id: string;
  name: string;
  version: string;
  parameters?: Record<string, unknown>;
  nodes: SubflowWorkflowNode[];
}

export interface CompiledSubflowStep {
  stepId: string;
  workflowNodeId: string;
  sourceSubflow: {
    subflowId: string;
    version: string;
    originalStepId: string;
  };
  tool: string;
  params: Record<string, unknown>;
  locator?: TemplateStep['locator'];
  preconditions?: SubflowAssertionSpec[];
  postAssertions?: SubflowAssertionSpec[];
  outputVar?: string;
  outputBindings?: Record<string, string>;
}

export interface CompiledSubflowWorkflowPlan {
  executionPlanVersion: 'browser-recording-ir/v1';
  workflowId: string;
  workflowVersion: string;
  backend: 'playwright-sdk';
  commands: CompiledSubflowStep[];
  subflowDependencies: Array<{ subflowId: string; version: string }>;
  runtimeHints: {
    sourceType: 'subflow_workflow';
    fixedPlan: true;
  };
}
