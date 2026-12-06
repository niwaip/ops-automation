import type { UploadedFileDescriptor } from '@ops/user-core';
import type { KnowledgeGraphFileNode, WorkspaceSummary } from '../../../../api/workspace';
import type { ChatMode } from '../../../chat/chatStore';

export function buildTagReferenceFiles(
  workspaceId: string,
  files: KnowledgeGraphFileNode[],
  workspaceType?: WorkspaceSummary['type']
): UploadedFileDescriptor[] {
  const resolvedType = workspaceType || 'personal';
  return files.map((file) => ({
    fileId: file.id,
    fileName: file.name,
    mimeType: file.mimeType || 'application/octet-stream',
    size: Number(file.fileSize) || 0,
    source: 'workspace',
    workspaceNodeId: file.id,
    workspaceId,
    workspaceType: resolvedType,
    ...(file.storagePath ? { storagePath: file.storagePath } : {}),
  }));
}

export function resolveReferenceChatMode(
  workspaceType?: WorkspaceSummary['type']
): ChatMode | undefined {
  if (!workspaceType || workspaceType === 'personal') {
    return undefined;
  }
  return 'task';
}
