import { Injectable, BadRequestException } from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import {
  TemplateJSON,
  TemplateStep,
  ParamsSchema,
  ParamSchema,
  ValidationResult,
} from '../types/template.types';
import { TemplateValidator } from '../validators/template.validator';
import {
  parseLocatorString,
  parsePlaywrightScript,
  ScriptParseDiagnostic,
} from './playwright-script-ast.parser';

export const BROWSER_RECORDING_IR_VERSION = 'browser-recording-ir/v1';

export interface CompiledExecutionPlan {
  executionPlanVersion: typeof BROWSER_RECORDING_IR_VERSION;
  backend: string;
  runtimeSessionId: string;
  commands: Array<Record<string, unknown>>;
  templateSteps: TemplateStep[];
  parameters: Array<{
    name: string;
    description: string;
    required: boolean;
  }>;
  outputs: Array<{
    name: string;
    description: string;
    location: string;
    type?: 'string' | 'number' | 'boolean' | 'array' | 'object';
  }>;
  runtimeHints: Record<string, unknown>;
  executionLimits: Record<string, unknown>;
  trace: Record<string, unknown>;
}

export interface CompileScriptResult {
  template: TemplateJSON;
  validation: ValidationResult;
  executionPlan: CompiledExecutionPlan;
  diagnostics: ScriptParseDiagnostic[];
}

@Injectable()
export class PlaywrightCompiler {
  constructor(private readonly templateValidator: TemplateValidator) {}

  compile(
    script: string,
    createdBy: string,
    intent?: string
  ): CompileScriptResult {
    if (!script || script.trim() === '') {
      throw new BadRequestException('Script cannot be empty');
    }

    const { actions, diagnostics } = parsePlaywrightScript(script);

    if (actions.length === 0) {
      const errorDetails = diagnostics
        .map((d) => d.message)
        .filter(Boolean)
        .join('; ');
      throw new BadRequestException(
        errorDetails
          ? `No valid actions found in script (${errorDetails})`
          : 'No valid actions found in script'
      );
    }

    const steps: TemplateStep[] = actions.map((action, index) => ({
      step_id: `step_${index + 1}`,
      action: action.action,
      locator: action.locator,
      params: action.params,
      wait: action.wait,
      assertions: action.assertions,
      on_fail: 'stop' as const,
      retry: { max_attempts: 3, delay_ms: 1000 },
    }));

    const paramsSchema = this.extractParamsSchema(script);

    // Generate description from intent or use default
    const description = intent ? `AI-整理: ${intent}` : 'Auto-generated from Playwright script';

    const template: TemplateJSON = {
      id: uuidv4(),
      name: this.extractTemplateName(script) || 'Compiled Template',
      version: '1.0.0',
      status: 'DRAFT',
      description,
      params_schema: paramsSchema,
      steps,
      guards: [],
      config: {},
      created_by: createdBy,
      reviewed_by: null,
      published_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deprecated_at: null,
      metadata: {
        created_by: createdBy,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        description,
        intent: intent || undefined,
      },
    };

    const baseValidation = this.templateValidator.validate(template);
    const diagnosticErrors = diagnostics
      .filter((d) => d.severity === 'error')
      .map((d) => `[${d.code}] ${d.message}`);
    const diagnosticWarnings = diagnostics
      .filter((d) => d.severity === 'warning')
      .map((d) => `[${d.code}] ${d.message}`);

    const errors = [...baseValidation.errors, ...diagnosticErrors];
    const warnings = [...baseValidation.warnings, ...diagnosticWarnings];
    const validation: ValidationResult = {
      valid: errors.length === 0,
      errors,
      warnings,
    };

    const executionPlan = this.buildExecutionPlan(template);

    return { template, validation, executionPlan, diagnostics };
  }

  private buildExecutionPlan(template: TemplateJSON): CompiledExecutionPlan {
    const commands = template.steps.map((step) => ({
      stepId: step.step_id,
      tool: step.action,
      params: {
        ...(step.params || {}),
        ...(step.wait ? { wait: step.wait } : {}),
        ...(step.locator ? { target: step.locator.value } : {}),
      },
      ...(step.locator ? { locator: step.locator } : {}),
      ...(step.assertions?.length ? { assertions: step.assertions } : {}),
    }));

    const requiredSet = new Set(template.params_schema.required || []);
    const parameters = Object.entries(template.params_schema.properties || {}).map(
      ([name, schema]) => ({
        name,
        description: schema.description || `Parameter ${name}`,
        required: requiredSet.has(name) || Boolean(schema.required),
      })
    );

    return {
      executionPlanVersion: BROWSER_RECORDING_IR_VERSION,
      backend: 'playwright-sdk',
      runtimeSessionId: 'template-compile-preview',
      commands,
      templateSteps: template.steps,
      parameters,
      outputs: [],
      runtimeHints: {
        sourceType: 'template_compiler',
        parameterMode: 'collected_only',
        fixedPlan: true,
        templateId: template.id,
        templateVersion: template.version,
      },
      executionLimits: {
        maxCommandCount: commands.length,
        hasLoop: false,
      },
      trace: {},
    };
  }

  /**
   * Kept for callers/subclasses needing standalone locator string normalization.
   */
  parseLocatorString(locatorStr: string) {
    return parseLocatorString(locatorStr);
  }

  private extractTemplateName(script: string): string | null {
    const nameMatch = script.match(/\/\/\s*@template-name:\s*([^\n]+)/);
    return nameMatch?.[1]?.trim() ?? null;
  }

  private extractParamsSchema(script: string): ParamsSchema {
    const properties: Record<string, ParamSchema> = {};
    const required: string[] = [];

    const paramRegex = /\{\{(\w+)\}\}/g;
    let match: RegExpExecArray | null;
    while ((match = paramRegex.exec(script)) !== null) {
      const paramName = match[1]!;
      if (!properties[paramName]) {
        properties[paramName] = { type: 'string', description: `Parameter ${paramName}` };
        required.push(paramName);
      }
    }

    const annotationRegex = /\/\/\s*@param\s+(\w+)\s*(?:\((\w+)\))?\s*:\s*([^\n]+)/g;
    while ((match = annotationRegex.exec(script)) !== null) {
      const paramName = match[1]!;
      const paramType = match[2] || 'string';
      const description = match[3]!.trim();
      properties[paramName] = { type: paramType as 'string' | 'number' | 'boolean', description };
    }

    return { type: 'object', properties, required };
  }
}
