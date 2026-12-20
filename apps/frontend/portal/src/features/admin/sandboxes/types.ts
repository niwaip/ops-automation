export interface UserSandboxStatus {
  userId: string;
  containerId?: string;
  containerName: string;
  status: 'running' | 'paused' | 'stopped' | 'not_found' | 'error';
  workspacePath: string;
  knowledgePath: string;
  endpoints?: {
    internalIp?: string;
    httpPort?: number;
  };
  createdAt?: string;
  lastActiveAt?: string;
  cpuLimit?: number;
  memoryLimitMb?: number;
}

export interface ExportableSharedSkill {
  name: string;
  zhName?: string;
  description: string;
  tags: string[];
  executionMode?: string;
  scope: 'shared';
  hasScripts: boolean;
  hasTests: boolean;
  supportsUserProfiles?: boolean;
  profilesCount: number;
  profileIds: string[];
  fileCount: number;
}

export interface ExportablePersonalSkill {
  name: string;
  skillId?: string;
  displayName: string;
  description: string;
  version?: number;
  hasScript: boolean;
  scope: 'personal';
  updatedAt?: string;
  fileCount: number;
}

export interface ExportableReportProfile {
  profileId: string;
  domainName: string;
  description: string;
  status: string;
  referenceRowsCount: number;
  updatedAt?: string;
  fileName: string;
}

export interface SandboxExportableSkillsResponse {
  userId?: string;
  sharedSkills: ExportableSharedSkill[];
  personalSkills: ExportablePersonalSkill[];
  reportProfiles: ExportableReportProfile[];
}
