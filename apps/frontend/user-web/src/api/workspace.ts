import { apiClient } from './index';
import { authStore } from '../adapters/auth/authStore';

export interface WorkspaceSummary {
  id: string;
  name: string;
  type: 'personal' | 'department' | 'company' | 'process';
  ownerUserId?: string | null;
  departmentId?: string | null;
  quotaBytes: string;
  usedBytes: string;
  createdAt: string;
  updatedAt: string;
}

export interface DepartmentItem {
  id: string;
  name: string;
  workspaceId?: string;
}

export interface MyWorkspacesResponse {
  personal: WorkspaceSummary;
  company: WorkspaceSummary;
  department: WorkspaceSummary | null;
  process?: WorkspaceSummary;
  departments?: DepartmentItem[];
}

export interface WorkspaceFileDigest {
  summary: string;
  keyTopics: string[];
  headings: string[];
  charCount: number;
  wordCount: number;
  readingTimeMinutes: number;
  extractedAt: string;
  hasExtractedText: boolean;
  cleanedContent?: string;
  extractedData?: Record<string, any> | Array<any> | null;
  cleanedByAi?: boolean;
  aiModel?: string;
  cleanPrompt?: string;
}

export interface WorkspaceNode {
  id: string;
  workspaceId: string;
  parentId: string | null;
  name: string;
  type: 'file' | 'folder';
  fileSize: string;
  mimeType: string | null;
  storagePath?: string | null;
  digest?: WorkspaceFileDigest | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  workspaceType?: 'personal' | 'department' | 'company' | 'process';
  workspaceName?: string;
  fileCount?: number;
  latestUpdatedAt?: string;
}

export interface ContentMatchSnippet {
  line: number;
  snippet: string;
}

export interface ContentSearchResult extends WorkspaceNode {
  matches: ContentMatchSnippet[];
}

export interface FilePreviewResponse {
  content: string;
  mimeType: string;
  fileName: string;
  isText: boolean;
}

export interface RegenerateDigestRequest {
  useAi?: boolean;
  modelId?: string;
  promptInstructions?: string;
  extractMode?: 'clean_summary' | 'extract_data' | 'custom';
}

export interface ContextMessageItem {
  id?: string;
  role: string;
  content: string;
  timestamp?: string;
}

export interface SaveTextNoteDto {
  title: string;
  content: string;
  tags?: string[];
  type?: string;
  userQuery?: string;
  sessionId?: string;
  messageId?: string;
  executionId?: string;
  skillUsed?: string;
  aiModel?: string;
  rawResultData?: any;
  folderPath?: string;
  workspaceId?: string;
  targetMessageId?: string;
  contextMessages?: ContextMessageItem[];
}

export const workspaceApi = {
  getMyWorkspaces: async (params?: { departmentId?: string }): Promise<MyWorkspacesResponse> => {
    const query = new URLSearchParams();
    if (params?.departmentId) query.append('departmentId', params.departmentId);
    const qs = query.toString() ? `?${query.toString()}` : '';
    return await apiClient.get(`/workspaces/my${qs}`, {
      headers: params?.departmentId ? { 'x-department-id': params.departmentId } : undefined,
    });
  },

  saveTextNote: async (dto: SaveTextNoteDto): Promise<WorkspaceNode> => {
    return await apiClient.post('/workspaces/my/notes', dto);
  },

  getNodes: async (
    workspaceId: string,
    parentId?: string | null,
    params?: { sortBy?: string; order?: 'asc' | 'desc' }
  ): Promise<WorkspaceNode[]> => {
    const searchParams = new URLSearchParams();
    if (parentId) searchParams.set('parentId', parentId);
    if (params?.sortBy) searchParams.set('sortBy', params.sortBy);
    if (params?.order) searchParams.set('order', params.order);
    const qs = searchParams.toString();
    const query = qs ? `?${qs}` : '';
    return await apiClient.get(`/workspaces/${workspaceId}/nodes${query}`);
  },

  createFolder: async (
    workspaceId: string,
    name: string,
    parentId?: string | null
  ): Promise<WorkspaceNode> => {
    return await apiClient.post(`/workspaces/${workspaceId}/folder`, {
      name,
      parentId: parentId || null,
    });
  },

  uploadFile: async (
    workspaceId: string,
    file: File,
    parentId?: string | null
  ): Promise<WorkspaceNode> => {
    const formData = new FormData();
    formData.append('file', file);
    if (parentId) {
      formData.append('parentId', parentId);
    }
    const token = (await apiClient.ensureFreshAccessToken()) || authStore.getState().accessToken;
    const response = await fetch(`/api/workspaces/${workspaceId}/upload`, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      body: formData,
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({ message: '上传失败' }));
      throw new Error(err.message || `上传失败 (HTTP ${response.status})`);
    }

    return await response.json();
  },

  deleteNode: async (
    workspaceId: string,
    nodeId: string
  ): Promise<{ success: boolean; deletedCount: number }> => {
    return await apiClient.delete(`/workspaces/${workspaceId}/nodes/${nodeId}`);
  },

  batchDeleteNodes: async (
    workspaceId: string,
    nodeIds: string[]
  ): Promise<{ success: boolean; deletedCount: number }> => {
    return await apiClient.post(`/workspaces/${workspaceId}/nodes/batch-delete`, { nodeIds });
  },

  downloadFile: async (workspaceId: string, nodeId: string, fileName: string): Promise<void> => {
    const token = (await apiClient.ensureFreshAccessToken()) || authStore.getState().accessToken;
    const res = await fetch(`/api/workspaces/${workspaceId}/nodes/${nodeId}/download`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (!res.ok) {
      throw new Error(`下载失败: ${res.statusText}`);
    }
    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    window.URL.revokeObjectURL(url);
    document.body.removeChild(a);
  },

  searchFiles: async (
    query?: string,
    options?: {
      workspaceId?: string;
      workspaceType?: 'personal' | 'department' | 'company' | 'process';
      signal?: AbortSignal;
    }
  ): Promise<WorkspaceNode[]> => {
    const searchParams = new URLSearchParams();
    if (query) searchParams.set('q', query);
    if (options?.workspaceId) searchParams.set('workspaceId', options.workspaceId);
    if (options?.workspaceType) searchParams.set('workspaceType', options.workspaceType);
    const qs = searchParams.toString();
    return await apiClient.get(`/workspaces/search${qs ? `?${qs}` : ''}`, {
      signal: options?.signal,
    });
  },

  searchContent: async (
    query: string,
    workspaceId?: string,
    folderId?: string | null,
    options?: {
      workspaceType?: 'personal' | 'department' | 'company' | 'process';
      includePreview?: boolean;
      signal?: AbortSignal;
    }
  ): Promise<ContentSearchResult[]> => {
    const searchParams = new URLSearchParams();
    searchParams.set('q', query);
    if (workspaceId) {
      searchParams.set('workspaceId', workspaceId);
    }
    if (folderId) {
      searchParams.set('folderId', folderId);
    }
    if (options?.workspaceType) {
      searchParams.set('workspaceType', options.workspaceType);
    }
    if (options?.includePreview === false) {
      searchParams.set('includePreview', 'false');
    }
    return await apiClient.get(`/workspaces/search-content?${searchParams.toString()}`, {
      signal: options?.signal,
    });
  },

  previewFileContent: async (workspaceId: string, nodeId: string): Promise<FilePreviewResponse> => {
    return await apiClient.get(`/workspaces/${workspaceId}/nodes/${nodeId}/preview`);
  },

  regenerateDigest: async (
    workspaceId: string,
    nodeId: string,
    options?: RegenerateDigestRequest
  ): Promise<{ success: boolean; digest: WorkspaceFileDigest }> => {
    return await apiClient.post(`/workspaces/${workspaceId}/nodes/${nodeId}/digest`, options || {});
  },

  getFileBlob: async (workspaceId: string, nodeId: string): Promise<Blob> => {
    const res = await apiClient.get(`/workspaces/${workspaceId}/nodes/${nodeId}/download`, {
      responseType: 'blob',
    });
    return res as unknown as Blob;
  },

  cleanupTempWorkspace: async (
    workspaceId: string,
    options?: { retentionDays?: number; forceEmpty?: boolean }
  ): Promise<{
    success: boolean;
    ghostNodesCleaned: number;
    cacheFilesCleaned: number;
    expiredFilesCleaned?: number;
    totalCleaned: number;
    remainingFiles: number;
  }> => {
    return await apiClient.post(`/workspaces/${workspaceId}/temp-cleanup`, options || {});
  },

  getKnowledgeGraph: async (
    workspaceId: string,
    params?: { parentId?: string | null; maxFiles?: number; maxTags?: number }
  ): Promise<WorkspaceKnowledgeGraphResponse> => {
    const query = new URLSearchParams();
    if (params?.parentId) query.set('parentId', params.parentId);
    if (params?.maxFiles) query.set('maxFiles', String(params.maxFiles));
    if (params?.maxTags) query.set('maxTags', String(params.maxTags));
    const qs = query.toString() ? `?${query.toString()}` : '';
    return await apiClient.get(`/workspaces/${workspaceId}/knowledge-graph${qs}`);
  },
};

export interface KnowledgeGraphFileNode {
  id: string;
  name: string;
  parentId: string | null;
  folderName: string;
  folderPath: string;
  fileSize: string;
  mimeType: string | null;
  storagePath?: string | null;
  updatedAt: string;
  summary: string | null;
  tags: string[];
  hasDigest: boolean;
  cleanedByAi: boolean;
}

export interface KnowledgeGraphFolderNode {
  id: string;
  name: string;
  parentId: string | null;
  folderPath: string;
  fileCount: number;
}

export interface KnowledgeGraphTagNode {
  id: string;
  label: string;
  count: number;
}

export interface KnowledgeGraphEdge {
  source: string;
  target: string;
}

export interface WorkspaceKnowledgeGraphResponse {
  workspaceId: string;
  workspaceType?: WorkspaceSummary['type'];
  rootFolderId: string | null;
  files: KnowledgeGraphFileNode[];
  folders?: KnowledgeGraphFolderNode[];
  tags: KnowledgeGraphTagNode[];
  edges: KnowledgeGraphEdge[];
  stats: {
    totalFiles: number;
    renderedFiles: number;
    untaggedFiles: number;
    totalTags: number;
    renderedTags: number;
    truncated: boolean;
  };
}
