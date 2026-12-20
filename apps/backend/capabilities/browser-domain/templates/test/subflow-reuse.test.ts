import {
  BROWSER_SUBFLOW_SCHEMA_VERSION,
  compileSubflowWorkflow,
  SubflowContractV1,
  SubflowRegistry,
  SubflowWorkflowDefinition,
} from '../subflow';
import { LocatorValidator } from '../validators/locator.validator';
import { TemplateValidator } from '../validators/template.validator';

describe('Subflow contract & cross-workflow reuse', () => {
  let registry: SubflowRegistry;

  const createErpSubflows = (): SubflowContractV1[] => [
    {
      schema_version: BROWSER_SUBFLOW_SCHEMA_VERSION,
      subflow_id: 'erp.login',
      version: '1.0.0',
      name: 'ERP Login',
      status: 'PUBLISHED',
      input_schema: {
        type: 'object',
        properties: {
          baseUrl: { type: 'string' },
          accountName: { type: 'string' },
        },
        required: ['baseUrl', 'accountName'],
      },
      output_schema: {
        type: 'object',
        properties: {
          sessionReady: { type: 'boolean' },
        },
        required: ['sessionReady'],
      },
      postconditions: [
        { code: 'dashboard_visible', type: 'url_contains', expected: '/dashboard' },
      ],
      steps: [
        {
          step_id: 'step_1',
          action: 'navigate',
          params: { url: '{{baseUrl}}/login' },
        },
        {
          step_id: 'step_2',
          action: 'fill',
          locator: { type: 'label', value: 'Account' },
          params: { value: '{{accountName}}' },
        },
        {
          step_id: 'step_3',
          action: 'click',
          locator: { type: 'role', value: 'button[name="Sign In"]' },
        },
      ],
    },
    {
      schema_version: BROWSER_SUBFLOW_SCHEMA_VERSION,
      subflow_id: 'erp.open_approval_item',
      version: '1.0.0',
      name: 'Open ERP Approval Item',
      status: 'PUBLISHED',
      input_schema: {
        type: 'object',
        properties: {
          dealCode: { type: 'string' },
        },
        required: ['dealCode'],
      },
      output_schema: {
        type: 'object',
        properties: {
          grossMargin: { type: 'string' },
        },
        required: ['grossMargin'],
      },
      preconditions: [
        { code: 'on_dashboard', type: 'url_contains', expected: '/dashboard' },
      ],
      steps: [
        {
          step_id: 'step_1',
          action: 'click',
          locator: { type: 'text', value: '{{dealCode}}' },
        },
        {
          step_id: 'step_2',
          action: 'read_value',
          locator: { type: 'test-id', value: 'gross-margin' },
          output_var: 'grossMargin',
        },
      ],
    },
    {
      schema_version: BROWSER_SUBFLOW_SCHEMA_VERSION,
      subflow_id: 'erp.approve_and_verify',
      version: '1.0.0',
      name: 'Approve Deal & Verify',
      status: 'PUBLISHED',
      input_schema: {
        type: 'object',
        properties: {
          approvalNote: { type: 'string' },
        },
        required: ['approvalNote'],
      },
      output_schema: {
        type: 'object',
        properties: {
          approvalStatus: { type: 'string' },
        },
        required: ['approvalStatus'],
      },
      postconditions: [
        {
          code: 'approve_api_200',
          type: 'network_response',
          urlPattern: '/api/approvals',
          method: 'POST',
          expectedStatus: 200,
          jsonPath: 'status',
          expectedValue: 'APPROVED',
        },
      ],
      steps: [
        {
          step_id: 'step_1',
          action: 'fill',
          locator: { type: 'label', value: 'Approval Note' },
          params: { value: '{{approvalNote}}' },
        },
        {
          step_id: 'step_2',
          action: 'click',
          locator: { type: 'role', value: 'button[name="Approve"]' },
        },
      ],
    },
  ];

  beforeEach(() => {
    registry = new SubflowRegistry(new TemplateValidator(new LocatorValidator()));
    for (const sf of createErpSubflows()) {
      registry.register(sf);
    }
  });

  it('reuses published subflows across two distinct business workflows and propagates version upgrades', () => {
    const autoApprovalWorkflow: SubflowWorkflowDefinition = {
      workflow_id: 'deal-auto-approval',
      name: 'Deal Auto Approval',
      version: '1.0.0',
      nodes: [
        {
          node_id: 'login',
          type: 'call_subflow' as const,
          subflow_id: 'erp.login',
          version: 'latest',
          input_bindings: { baseUrl: 'https://erp.local', accountName: 'bot_ops' },
        },
        {
          node_id: 'open_deal',
          type: 'call_subflow' as const,
          subflow_id: 'erp.open_approval_item',
          version: 'latest',
          input_bindings: { dealCode: 'PRJ-2026-001' },
          output_bindings: { grossMargin: 'currentMargin' },
        },
        {
          node_id: 'approve',
          type: 'call_subflow' as const,
          subflow_id: 'erp.approve_and_verify',
          version: 'latest',
          input_bindings: { approvalNote: 'auto-approved' },
          output_bindings: { approvalStatus: 'finalStatus' },
        },
      ],
    };

    const escalationWorkflow: SubflowWorkflowDefinition = {
      workflow_id: 'high-value-escalation-approval',
      name: 'High-Value Escalation Approval',
      version: '1.0.0',
      nodes: [
        {
          node_id: 'login',
          type: 'call_subflow' as const,
          subflow_id: 'erp.login',
          version: '1.0.0',
          input_bindings: { baseUrl: 'https://erp.local', accountName: 'director_ops' },
        },
        {
          node_id: 'approve_escalated',
          type: 'call_subflow' as const,
          subflow_id: 'erp.approve_and_verify',
          version: 'latest',
          input_bindings: { approvalNote: 'director-confirmed' },
        },
      ],
    };

    const planA1 = compileSubflowWorkflow(autoApprovalWorkflow, registry);
    const planB1 = compileSubflowWorkflow(escalationWorkflow, registry);

    expect(planA1.executionPlanVersion).toBe('browser-recording-ir/v1');
    expect(planA1.commands).toHaveLength(7);
    expect(planA1.subflowDependencies).toEqual([
      { subflowId: 'erp.login', version: '1.0.0' },
      { subflowId: 'erp.open_approval_item', version: '1.0.0' },
      { subflowId: 'erp.approve_and_verify', version: '1.0.0' },
    ]);
    expect(planA1.commands[6]?.postAssertions).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'approve_api_200' })])
    );
    expect(planB1.commands).toHaveLength(5);

    // Upgrade shared subflow once (1.0.0 -> 1.1.0) with an extra DOM status assertion
    const v110 = registry.get('erp.approve_and_verify', '1.0.0')!;
    v110.version = '1.1.0';
    v110.postconditions = [
      ...(v110.postconditions || []),
      { code: 'badge_approved', type: 'dom_text', selector: '.status-badge', expected: 'APPROVED' },
    ];
    registry.register(v110);

    const planA2 = compileSubflowWorkflow(autoApprovalWorkflow, registry);
    const planB2 = compileSubflowWorkflow(escalationWorkflow, registry);

    expect(planA2.subflowDependencies).toContainEqual({
      subflowId: 'erp.approve_and_verify',
      version: '1.1.0',
    });
    expect(planB2.subflowDependencies).toContainEqual({
      subflowId: 'erp.approve_and_verify',
      version: '1.1.0',
    });
    expect(planA2.commands[6]?.postAssertions).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'badge_approved' })])
    );
    expect(planB2.commands[4]?.postAssertions).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'badge_approved' })])
    );
  });

  it('rejects secret parameters, missing input bindings, undeclared output bindings, and cycles', () => {
    expect(() =>
      registry.register({
        schema_version: BROWSER_SUBFLOW_SCHEMA_VERSION,
        subflow_id: 'erp.bad_secret',
        version: '1.0.0',
        name: 'Bad Secret Subflow',
        status: 'DRAFT',
        input_schema: {
          type: 'object',
          properties: { password: { type: 'string' } },
          required: ['password'],
        },
        output_schema: { type: 'object', properties: {}, required: [] },
        steps: [{ step_id: 'step_1', action: 'screenshot' }],
      })
    ).toThrow(/Forbidden secret parameter/i);

    expect(() =>
      compileSubflowWorkflow(
        {
          workflow_id: 'missing-input',
          name: 'Missing Input',
          version: '1.0.0',
          nodes: [
            {
              node_id: 'n1',
              type: 'call_subflow',
              subflow_id: 'erp.login',
              version: '1.0.0',
              input_bindings: { baseUrl: 'https://erp.local' },
            },
          ],
        },
        registry
      )
    ).toThrow(/missing required input binding "accountName"/i);

    expect(() =>
      compileSubflowWorkflow(
        {
          workflow_id: 'bad-output',
          name: 'Bad Output',
          version: '1.0.0',
          nodes: [
            {
              node_id: 'n1',
              type: 'call_subflow',
              subflow_id: 'erp.open_approval_item',
              version: '1.0.0',
              input_bindings: { dealCode: 'D-1' },
              output_bindings: { nonExistent: 'x' },
            },
          ],
        },
        registry
      )
    ).toThrow(/undeclared output "nonExistent"/i);

    // Circular nested subflows: cyc.a -> cyc.b -> cyc.a
    registry.register({
      schema_version: BROWSER_SUBFLOW_SCHEMA_VERSION,
      subflow_id: 'cyc.a',
      version: '1.0.0',
      name: 'Cycle A',
      status: 'PUBLISHED',
      input_schema: { type: 'object', properties: {}, required: [] },
      output_schema: { type: 'object', properties: {}, required: [] },
      steps: [
        {
          step_id: 'step_1',
          action: 'call_subflow',
          subflow_ref: { subflow_id: 'cyc.b', version: '1.0.0' },
        },
      ],
    });
    registry.register({
      schema_version: BROWSER_SUBFLOW_SCHEMA_VERSION,
      subflow_id: 'cyc.b',
      version: '1.0.0',
      name: 'Cycle B',
      status: 'PUBLISHED',
      input_schema: { type: 'object', properties: {}, required: [] },
      output_schema: { type: 'object', properties: {}, required: [] },
      steps: [
        {
          step_id: 'step_1',
          action: 'call_subflow',
          subflow_ref: { subflow_id: 'cyc.a', version: '1.0.0' },
        },
      ],
    });

    expect(() =>
      compileSubflowWorkflow(
        {
          workflow_id: 'cycle-test',
          name: 'Cycle Test',
          version: '1.0.0',
          nodes: [
            {
              node_id: 'n1',
              type: 'call_subflow',
              subflow_id: 'cyc.a',
              version: '1.0.0',
              input_bindings: {},
            },
          ],
        },
        registry
      )
    ).toThrow(/Circular subflow reference/i);
  });
});
