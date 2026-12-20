import { Injectable } from '@nestjs/common';
import {
  FORBIDDEN_PARAM_NAMES,
  ValidationResult,
} from '../types/template.types';
import { TemplateValidator } from '../validators/template.validator';
import {
  BROWSER_SUBFLOW_SCHEMA_VERSION,
  SubflowContractV1,
} from './subflow.types';

const SUBFLOW_ID_PATTERN = /^[a-z][a-z0-9_.-]*$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;

@Injectable()
export class SubflowRegistry {
  private readonly store = new Map<string, SubflowContractV1>();

  constructor(private readonly templateValidator: TemplateValidator) {}

  private key(subflowId: string, version: string): string {
    return `${subflowId}@${version}`;
  }

  validate(subflow: SubflowContractV1): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (subflow.schema_version !== BROWSER_SUBFLOW_SCHEMA_VERSION) {
      errors.push(`Unsupported subflow schema_version: ${String(subflow.schema_version)}`);
    }
    if (!subflow.subflow_id || !SUBFLOW_ID_PATTERN.test(subflow.subflow_id)) {
      errors.push(`Invalid subflow_id: "${subflow.subflow_id}"`);
    }
    if (!subflow.version || !SEMVER_PATTERN.test(subflow.version)) {
      errors.push(`Invalid subflow version (expected semver): "${subflow.version}"`);
    }
    if (!subflow.name?.trim()) {
      errors.push('Subflow name is required');
    }
    if (!subflow.steps || subflow.steps.length === 0) {
      errors.push('Subflow must define at least one step');
    }

    if (subflow.input_schema?.type !== 'object') {
      errors.push('Subflow input_schema.type must be "object"');
    }
    if (subflow.output_schema?.type !== 'object') {
      errors.push('Subflow output_schema.type must be "object"');
    }

    for (const paramName of Object.keys(subflow.input_schema?.properties || {})) {
      const lower = paramName.toLowerCase();
      if (FORBIDDEN_PARAM_NAMES.some((forbidden) => lower.includes(forbidden))) {
        errors.push(
          `Forbidden secret parameter "${paramName}" in subflow "${subflow.subflow_id}" input_schema`
        );
      }
    }

    if (subflow.steps?.length) {
      const stepValidation = this.templateValidator.validate({
        id: subflow.subflow_id,
        name: subflow.name,
        version: subflow.version,
        status: subflow.status,
        params_schema: subflow.input_schema,
        steps: subflow.steps,
        guards: [],
        config: {},
        created_by: 'subflow-registry',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        metadata: {
          created_by: 'subflow-registry',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      });
      errors.push(...stepValidation.errors);
      warnings.push(...stepValidation.warnings);
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    };
  }

  register(subflow: SubflowContractV1): ValidationResult {
    const validation = this.validate(subflow);
    if (!validation.valid) {
      throw new Error(
        `Invalid subflow "${subflow.subflow_id}@${subflow.version}": ${validation.errors.join('; ')}`
      );
    }
    this.store.set(this.key(subflow.subflow_id, subflow.version), structuredClone(subflow));
    return validation;
  }

  get(subflowId: string, version: string): SubflowContractV1 | undefined {
    const item = this.store.get(this.key(subflowId, version));
    return item ? structuredClone(item) : undefined;
  }

  resolve(subflowId: string, version?: string): SubflowContractV1 | undefined {
    if (version && version !== 'latest') {
      return this.get(subflowId, version);
    }
    const candidates = [...this.store.values()]
      .filter((s) => s.subflow_id === subflowId && s.status === 'PUBLISHED')
      .sort((a, b) => compareSemverDesc(a.version, b.version));
    return candidates[0] ? structuredClone(candidates[0]) : undefined;
  }

  listVersions(subflowId: string): string[] {
    return [...this.store.values()]
      .filter((s) => s.subflow_id === subflowId)
      .map((s) => s.version)
      .sort(compareSemverDesc);
  }
}

function compareSemverDesc(left: string, right: string): number {
  const lp = left.split('-')[0]!.split('.').map(Number);
  const rp = right.split('-')[0]!.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (rp[i] || 0) - (lp[i] || 0);
    if (diff !== 0) return diff;
  }
  return right.localeCompare(left);
}
