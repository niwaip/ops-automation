import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { WORKBENCH_PRISMA, STORAGE_DRIVER, WorkspaceKnowledgeGraphService } from '@ops/workbench';

describe('WorkspaceKnowledgeGraphService', () => {
  let service: WorkspaceKnowledgeGraphService;

  const mockPrisma: any = {
    workspace: {
      findUnique: jest.fn(),
    },
    workspaceNode: {
      findMany: jest.fn(),
    },
    orgMembership: {
      findFirst: jest.fn(),
    },
  };

  const mockStorage: any = {
    getFile: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WorkspaceKnowledgeGraphService,
        { provide: WORKBENCH_PRISMA, useValue: mockPrisma },
        { provide: STORAGE_DRIVER, useValue: mockStorage },
      ],
    }).compile();

    service = module.get<WorkspaceKnowledgeGraphService>(WorkspaceKnowledgeGraphService);
  });

  it('builds a bipartite graph of files and deduplicated tags within a recursive folder subtree', async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({
      id: 'ws-1',
      type: 'personal',
      ownerUserId: 'user-1',
    });

    mockPrisma.workspaceNode.findMany.mockResolvedValue([
      {
        id: 'folder-saved',
        parentId: null,
        name: '沙盒保存内容 (saved)',
        type: 'folder',
        fileSize: BigInt(0),
        mimeType: null,
        storagePath: null,
        digestJson: null,
        updatedAt: new Date('2026-12-05T10:00:00Z'),
      },
      {
        id: 'folder-topic',
        parentId: 'folder-saved',
        name: '20261205_心理学_内心的自洽',
        type: 'folder',
        fileSize: BigInt(0),
        mimeType: null,
        storagePath: null,
        digestJson: null,
        updatedAt: new Date('2026-12-05T10:01:00Z'),
      },
      {
        id: 'folder-other',
        parentId: null,
        name: '其他目录',
        type: 'folder',
        fileSize: BigInt(0),
        mimeType: null,
        storagePath: null,
        digestJson: null,
        updatedAt: new Date('2026-12-05T10:00:00Z'),
      },
      {
        id: 'file-1',
        parentId: 'folder-topic',
        name: '什么是_内心的自洽_.md',
        type: 'file',
        fileSize: BigInt(1420),
        mimeType: 'text/markdown',
        storagePath: 'personal/ws-1/file-1.md',
        digestJson: {
          summary: '阐述内心自洽的定义与心理学渊源',
          keyTopics: ['心理学', '自我认知'],
          cleanedByAi: true,
        },
        updatedAt: new Date('2026-12-05T10:05:00Z'),
      },
      {
        id: 'file-2',
        parentId: 'folder-saved',
        name: '情绪管理笔记.md',
        type: 'file',
        fileSize: BigInt(980),
        mimeType: 'text/markdown',
        storagePath: 'personal/ws-1/file-2.md',
        digestJson: {
          summary: '情绪调节与心理自洽的关系',
          keyTopics: ['心理学', '情绪管理'],
          cleanedByAi: false,
        },
        updatedAt: new Date('2026-12-05T10:04:00Z'),
      },
      {
        id: 'file-untagged',
        parentId: 'folder-saved',
        name: '未整理附件.pdf',
        type: 'file',
        fileSize: BigInt(5000),
        mimeType: 'application/pdf',
        storagePath: 'personal/ws-1/file-untagged.pdf',
        digestJson: null,
        updatedAt: new Date('2026-12-05T10:03:00Z'),
      },
      {
        id: 'file-outside',
        parentId: 'folder-other',
        name: '无关文件.md',
        type: 'file',
        fileSize: BigInt(500),
        mimeType: 'text/markdown',
        storagePath: null,
        digestJson: { summary: '外部目录文件', keyTopics: ['无关主题'] },
        updatedAt: new Date('2026-12-05T10:02:00Z'),
      },
    ]);

    mockStorage.getFile.mockImplementation(async (storagePath: string) => {
      if (storagePath === 'personal/ws-1/file-1.md') {
        return Buffer.from('---\ntags: ["心理学", "个人成长"]\n---\n正文内容');
      }
      if (storagePath === 'personal/ws-1/file-2.md') {
        return Buffer.from('---\ntags: ["个人成长"]\n---\n正文内容');
      }
      return null;
    });

    const graph = await service.getKnowledgeGraph('ws-1', 'user-1', [], undefined, {
      parentId: 'folder-saved',
    });

    // Only files under folder-saved (recursively) are included; file-outside is excluded
    expect(graph.files.map((f) => f.id)).toEqual(['file-1', 'file-2', 'file-untagged']);
    expect(graph.files[0].folderPath).toBe('沙盒保存内容 (saved) / 20261205_心理学_内心的自洽');
    expect(graph.files[0].tags).toEqual(['心理学', '个人成长', '自我认知']);
    expect(graph.folders.map((fl) => fl.id)).toContain('folder-topic');
    expect(graph.folders.map((fl) => fl.id)).toContain('folder-saved');

    // Tags are deduplicated and ranked by document count
    const tagLabels = graph.tags.map((t) => `${t.label}:${t.count}`);
    expect(tagLabels).toContain('心理学:2');
    expect(tagLabels).toContain('个人成长:2');
    expect(tagLabels).toContain('自我认知:1');
    expect(tagLabels).toContain('情绪管理:1');
    expect(tagLabels).not.toContain('无关主题:1');

    // Edges connect files to tag nodes
    expect(graph.edges.some((e) => e.source === 'file-1' && e.target === 'tag:心理学')).toBe(true);
    expect(graph.edges.some((e) => e.source === 'file-2' && e.target === 'tag:心理学')).toBe(true);

    expect(graph.stats).toEqual({
      totalFiles: 3,
      renderedFiles: 3,
      untaggedFiles: 1,
      totalTags: 4,
      renderedTags: 4,
      truncated: false,
    });
  });

  it('caps large directories by maxFiles and maxTags and marks truncated=true', async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({
      id: 'ws-1',
      type: 'personal',
      ownerUserId: 'user-1',
    });

    const manyFiles = Array.from({ length: 5 }, (_, idx) => ({
      id: `file-${idx}`,
      parentId: null,
      name: `doc-${idx}.txt`,
      type: 'file',
      fileSize: BigInt(100),
      mimeType: 'text/plain',
      storagePath: null,
      digestJson: {
        summary: `doc ${idx}`,
        keyTopics: [`tag-${idx}`, 'shared-tag'],
      },
      updatedAt: new Date(Date.UTC(2026, 11, 5, 10, idx, 0)),
    }));
    mockPrisma.workspaceNode.findMany.mockResolvedValue(manyFiles);

    const graph = await service.getKnowledgeGraph('ws-1', 'user-1', [], undefined, {
      maxFiles: 3,
      maxTags: 2,
    });

    expect(graph.files).toHaveLength(3);
    expect(graph.tags).toHaveLength(2);
    expect(graph.tags[0].label).toBe('shared-tag');
    expect(graph.stats.truncated).toBe(true);
    expect(graph.stats.totalFiles).toBe(5);
    expect(graph.stats.renderedFiles).toBe(3);
  });

  it('filters out noisy heuristic fragments like 并在 and full-title tags', async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({
      id: 'ws-1',
      type: 'personal',
      ownerUserId: 'user-1',
    });

    mockPrisma.workspaceNode.findMany.mockResolvedValue([
      {
        id: 'file-noisy',
        parentId: null,
        name: 'Cordis时空可组合性编程范式：理论、形式化与实现.md',
        type: 'file',
        fileSize: BigInt(1000),
        mimeType: 'text/markdown',
        storagePath: 'personal/ws-1/noisy.md',
        digestJson: {
          summary: 'Cordis 论文解读',
          keyTopics: [
            'Cordis时空可组合性编程范式：理论、形式化与实现',
            '并在',
            '和次效应',
            '定义',
            'Cordis',
            'HMR',
          ],
          cleanedByAi: false,
        },
        updatedAt: new Date('2026-12-05T10:00:00Z'),
      },
    ]);

    mockStorage.getFile.mockResolvedValue(
      Buffer.from('---\ntags: ["编程范式", "元框架"]\n---\n正文')
    );

    const graph = await service.getKnowledgeGraph('ws-1', 'user-1', [], undefined, {});
    expect(graph.files[0].tags).toEqual(['编程范式', '元框架', 'Cordis', 'HMR']);
  });

  it('rejects unauthorized access to another user personal workspace', async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({
      id: 'ws-other',
      type: 'personal',
      ownerUserId: 'other-user',
    });

    await expect(
      service.getKnowledgeGraph('ws-other', 'user-1', [], undefined, {})
    ).rejects.toThrow(ForbiddenException);
  });
});
