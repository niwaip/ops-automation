/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import type { KnowledgeGraphFileNode } from '../../../../api/workspace';
import { resolveChatFilePreviewUrl } from '../../../chat/lib/chatComposerMedia';
import { buildTagReferenceFiles, resolveReferenceChatMode } from './graphReferences';

describe('knowledge-graph tag references', () => {
  const sampleFiles: KnowledgeGraphFileNode[] = [
    {
      id: 'node-1',
      name: 'screenshot_1793755488438.png',
      parentId: null,
      folderName: '根目录',
      folderPath: '根目录',
      fileSize: '102400',
      mimeType: 'image/png',
      storagePath: 'personal/ws-1/screenshot_1793755488438.png',
      updatedAt: '2026-12-05T10:00:00Z',
      summary: 'MCP 控制平面架构',
      tags: ['MCP协议'],
      hasDigest: true,
      cleanedByAi: true,
    },
    {
      id: 'node-2',
      name: 'Microsoft Agentic AI 企业级架构全景.md',
      parentId: null,
      folderName: '根目录',
      folderPath: '根目录',
      fileSize: '4096',
      mimeType: null,
      storagePath: null,
      updatedAt: '2026-12-05T09:00:00Z',
      summary: '架构文档',
      tags: ['MCP协议'],
      hasDigest: true,
      cleanedByAi: true,
    },
  ];

  it('builds UploadedFileDescriptor list with valid workspace metadata and storagePath', () => {
    const refs = buildTagReferenceFiles('ws-1', sampleFiles, 'personal');

    expect(refs).toHaveLength(2);
    expect(refs[0]).toEqual({
      fileId: 'node-1',
      fileName: 'screenshot_1793755488438.png',
      mimeType: 'image/png',
      size: 102400,
      source: 'workspace',
      workspaceNodeId: 'node-1',
      workspaceId: 'ws-1',
      workspaceType: 'personal',
      storagePath: 'personal/ws-1/screenshot_1793755488438.png',
    });
    expect(refs[1].mimeType).toBe('application/octet-stream');
    expect(refs[1].storagePath).toBeUndefined();
  });

  it('forces task mode for non-personal workspaces and preserves mode for personal workspace', () => {
    expect(resolveReferenceChatMode('personal')).toBeUndefined();
    expect(resolveReferenceChatMode(undefined)).toBeUndefined();
    expect(resolveReferenceChatMode('department')).toBe('task');
    expect(resolveReferenceChatMode('company')).toBe('task');
    expect(resolveReferenceChatMode('process')).toBe('task');
  });

  it('does not generate broken /chat/files URL for unsent workspace image references without ticket', () => {
    const [imgRef] = buildTagReferenceFiles('ws-1', sampleFiles, 'personal');
    expect(resolveChatFilePreviewUrl(imgRef)).toBeUndefined();

    expect(resolveChatFilePreviewUrl({ ...imgRef, ticket: 'abc-ticket' })).toContain(
      '/chat/files/node-1?ticket=abc-ticket'
    );
  });
});
