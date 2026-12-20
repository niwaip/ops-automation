import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import axios from 'axios';
import {
  WorkspaceNoteService,
  STORAGE_DRIVER,
  WorkspaceContentIndexerService,
  WorkspaceDigestService,
  WorkspaceArtifactSyncHelper,
  WorkspaceNoteAiHelper,
} from '@ops/workbench/workspace';
import { WORKBENCH_PRISMA } from '@ops/workbench';

jest.mock('axios');

describe('WorkspaceNoteService', () => {
  let service: WorkspaceNoteService;
  let artifactSyncHelper: WorkspaceArtifactSyncHelper;
  let aiHelper: WorkspaceNoteAiHelper;
  let mockPrisma: any;
  let mockStorage: any;
  let mockIndexer: any;
  let mockDigest: any;

  beforeEach(async () => {
    (axios.post as jest.Mock).mockResolvedValue({
      data: {
        response: JSON.stringify({
          title: '精炼标题',
          tags: ['标签'],
          summary: '摘要',
          refinedContent: '正文',
        }),
      },
    });

    mockPrisma = {
      workspace: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      workspaceNode: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation((args: any) => ({
          ...args.data,
          id: args.data.id || 'generated-id',
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
        update: jest.fn().mockResolvedValue({}),
      },
      executionArtifact: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    mockStorage = {
      putFile: jest.fn().mockResolvedValue(undefined),
      getFile: jest.fn(),
      deleteFile: jest.fn(),
    };

    mockIndexer = {
      extractText: jest.fn().mockResolvedValue('Extracted Text'),
      cacheExtractedText: jest.fn().mockResolvedValue(undefined),
    };

    mockDigest = {
      generateAndSaveDigest: jest.fn().mockResolvedValue({}),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WorkspaceNoteService,
        WorkspaceArtifactSyncHelper,
        WorkspaceNoteAiHelper,
        { provide: WORKBENCH_PRISMA, useValue: mockPrisma },
        { provide: STORAGE_DRIVER, useValue: mockStorage },
        { provide: WorkspaceContentIndexerService, useValue: mockIndexer },
        { provide: WorkspaceDigestService, useValue: mockDigest },
      ],
    }).compile();

    service = module.get<WorkspaceNoteService>(WorkspaceNoteService);
    artifactSyncHelper = module.get<WorkspaceArtifactSyncHelper>(WorkspaceArtifactSyncHelper);
    aiHelper = module.get<WorkspaceNoteAiHelper>(WorkspaceNoteAiHelper);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should format Markdown note with FrontMatter and save node to personal workspace', async () => {
    const userId = 'user-123';
    const personalWorkspace = {
      id: 'ws-personal-1',
      name: '我的空间',
      type: 'personal',
      ownerUserId: userId,
      quotaBytes: BigInt(1000000),
      usedBytes: BigInt(100),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    mockPrisma.workspace.findFirst.mockResolvedValue(personalWorkspace);
    mockPrisma.workspaceNode.findFirst.mockResolvedValue(null);
    mockPrisma.workspaceNode.create.mockImplementation((args: any) => ({
      ...args.data,
      id: args.data.id || 'generated-id',
      createdAt: new Date(),
      updatedAt: new Date(),
    }));

    const result = await service.saveTextNote(userId, {
      title: '上海天气预报',
      content: '今日上海多云转阵雨，气温 30°C。',
      userQuery: '查看上海的天气',
      tags: ['天气', '生活'],
      type: 'task_result',
      sessionId: 'sess-1',
      messageId: 'msg-1',
      executionId: 'exec-1',
      rawResultData: { tempC: '30', condition: 'rain' },
    });

    expect(result).toBeDefined();
    expect(result.name).toBe('上海天气预报.md');
    expect(result.type).toBe('file');
    expect(mockStorage.putFile).toHaveBeenCalled();

    const [storageKey, buffer] = mockStorage.putFile.mock.calls[0];
    expect(storageKey).toContain('personal/ws-personal-1');
    const storedText = buffer.toString('utf-8');
    expect(storedText).toContain('status: "candidate"');
    expect(storedText).toContain('title: "上海天气预报"');
    expect(storedText).toContain('execution_id: "exec-1"');
    expect(storedText).toContain('## 📌 提问背景');
    expect(storedText).toContain('> 查看上海的天气');
    expect(storedText).toContain('## 🔍 原始佐证与执行详情');
    expect(storedText).toContain('"tempC": "30"');
    expect(storedText).toContain('## 📝 知识核验与批注');
  });

  it('should throw BadRequestException if title is missing', async () => {
    await expect(
      service.saveTextNote('user-1', {
        title: '',
        content: 'some content',
      })
    ).rejects.toThrow(BadRequestException);
  });

  it('should throw BadRequestException if quota is exceeded', async () => {
    const userId = 'user-123';
    const personalWorkspace = {
      id: 'ws-personal-1',
      name: '我的空间',
      type: 'personal',
      ownerUserId: userId,
      quotaBytes: BigInt(50),
      usedBytes: BigInt(50),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mockPrisma.workspace.findFirst.mockResolvedValue(personalWorkspace);

    await expect(
      service.saveTextNote(userId, {
        title: '巨大文档',
        content: '这是一段很长的内容'.repeat(10),
      })
    ).rejects.toThrow('工作空间存储配额已满');
  });

  it('should call LLM and refine document in background', async () => {
    mockPrisma.workspaceNode.findUnique.mockResolvedValue({ id: 'node-1', workspaceId: 'ws-1' });
    (axios.post as jest.Mock).mockResolvedValueOnce({
      data: {
        response: JSON.stringify({
          title: '2026-09-04 上海气象预警与出行建议',
          tags: ['气象', '上海', '出行'],
          summary: '今日上海多云转阵雨，体感34度。',
          refinedContent: '精炼正文内容',
        }),
      },
    });

    await service.refineNoteWithAi(
      'node-1',
      'storage/key/1.md',
      'old.md',
      {
        title: '初始标题',
        content: '初始正文',
        userQuery: '查看上海天气',
      },
      'user-123'
    );

    expect(mockStorage.putFile).toHaveBeenCalled();
    expect(mockPrisma.workspaceNode.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'node-1' },
        data: expect.objectContaining({
          name: '2026-09-04 上海气象预警与出行建议.md',
        }),
      })
    );
  });

  it('should return existing node if identical note was saved within 5 minutes (idempotency)', () => {
    mockPrisma.workspace.findFirst.mockResolvedValue({
      id: 'ws-personal-1',
      name: '我的空间',
      type: 'personal',
      ownerUserId: 'user-1',
      quotaBytes: BigInt(1000000),
      usedBytes: BigInt(100),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const now = new Date();
    // Simulate folder lookup returning null so it creates folder (1 segment: 沙盒保存内容 (saved))
    mockPrisma.workspaceNode.findFirst
      .mockResolvedValueOnce(null) // folder segment: 沙盒保存内容 (saved)
      .mockResolvedValueOnce(null) // targetFolderNode lookup
      .mockResolvedValueOnce({
        id: 'existing-node-id',
        workspaceId: 'ws-personal-1',
        name: '测试文档.md',
        type: 'file',
        fileSize: BigInt(Buffer.from(
          service['buildStructuredMarkdown']({ title: '测试文档', content: '内容' }, now),
          'utf-8'
        ).length),
        mimeType: 'text/markdown',
        storagePath: 'path/to/existing',
        createdBy: 'user-1',
        createdAt: now,
        updatedAt: now,
      });

    return service
      .saveTextNote('user-1', {
        title: '测试文档',
        content: '内容',
      })
      .then((res) => {
        expect(res.id).toBe('existing-node-id');
        expect(res.name).toBe('测试文档.md');
      });
  });

  it('should save task results into 工作任务成果 (tasks) and query execution artifacts', async () => {
    const userId = 'user-task-1';
    const personalWorkspace = {
      id: 'ws-personal-task',
      name: '我的空间',
      type: 'personal',
      ownerUserId: userId,
      quotaBytes: BigInt(1000000),
      usedBytes: BigInt(100),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    mockPrisma.workspace.findFirst.mockResolvedValue(personalWorkspace);
    mockPrisma.workspaceNode.findFirst.mockResolvedValue(null);
    mockPrisma.executionArtifact.findMany.mockResolvedValue([
      {
        id: 'art-1',
        executionId: 'exec-12345',
        name: '合同合规审查报告.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        url: 'http://carbone-engine:3009/renders/contract_review.docx',
      },
    ]);

    const result = await service.saveTextNote(userId, {
      title: '合同合规审查总结',
      content: '审查已完成，详情参见报告。',
      type: 'task_result',
      executionId: 'exec-12345',
    });

    expect(result).toBeDefined();
    expect(result.name).toBe('合同合规审查总结.md');

    // 验证目标文件夹创建为 工作任务成果 (tasks)
    expect(mockPrisma.workspaceNode.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: '工作任务成果 (tasks)',
          type: 'folder',
        }),
      })
    );

    // 等待异步流水线在 setImmediate 中执行
    await new Promise((resolve) => setImmediate(resolve));

    // 验证 executionArtifact.findMany 被调用
    expect(mockPrisma.executionArtifact.findMany).toHaveBeenCalledWith({
      where: { executionId: 'exec-12345' },
      orderBy: { createdAt: 'asc' },
    });
  });

  it('should create dedicated subfolder under 沙盒保存内容 (saved) with YYYYMMDD_ prefix', async () => {
    const userId = 'user-qa-1';
    const personalWorkspace = {
      id: 'ws-personal-qa',
      name: '我的空间',
      type: 'personal',
      ownerUserId: userId,
      quotaBytes: BigInt(1000000),
      usedBytes: BigInt(100),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    mockPrisma.workspace.findFirst.mockResolvedValue(personalWorkspace);
    mockPrisma.workspaceNode.findFirst.mockResolvedValue(null);

    const createdNodes: any[] = [];
    mockPrisma.workspaceNode.create.mockImplementation((args: any) => {
      const node = {
        ...args.data,
        id: `node-${createdNodes.length + 1}`,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      createdNodes.push(node);
      return node;
    });

    const result = await service.saveTextNote(userId, {
      title: '市场运营方案',
      content: '请参考附件中的营销原型与报表。',
      userQuery: '生成一份Q3市场营销推广方案',
    });

    expect(result).toBeDefined();
    expect(result.name).toBe('市场运营方案.md');

    // 1. 验证创建了根分类文件夹 "沙盒保存内容 (saved)"
    const baseFolder = createdNodes.find((n) => n.name === '沙盒保存内容 (saved)');
    expect(baseFolder).toBeDefined();
    expect(baseFolder.type).toBe('folder');

    // 2. 验证在分类文件夹下创建了专属子文件夹 (带日期前缀)
    const instanceFolder = createdNodes.find((n) => /^\d{8}_[^_]+_市场运营方案/.test(n.name));
    expect(instanceFolder).toBeDefined();
    expect(instanceFolder.type).toBe('folder');
    expect(instanceFolder.parentId).toBe(baseFolder.id);

    // 3. 验证主 Markdown 文档的 parentId 正确绑定为专属子文件夹 ID
    const noteFile = createdNodes.find((n) => n.name === '市场运营方案.md');
    expect(noteFile).toBeDefined();
    expect(noteFile.type).toBe('file');
    expect(noteFile.parentId).toBe(instanceFolder.id);
  });

  it('should refine folder name and inject artifact catalog via WorkspaceNoteAiHelper', async () => {
    mockPrisma.workspaceNode.findUnique.mockImplementation(async (args: any) => ({ id: args.where.id }));
    (axios.post as jest.Mock).mockResolvedValueOnce({
      data: {
        response: JSON.stringify({
          folderName: '20260920_生活出行_上海实时天气与出行指南',
          title: '上海实时气温与出行指南',
          tags: ['天气', '生活'],
          summary: '今日上海多云转阵雨，体感34度。',
          refinedContent: '## 核心要点\n出门建议备伞。',
          artifactsDescription: [
            { fileName: 'route_map.html', description: '交互式出行路线积水点分布图' },
          ],
        }),
      },
    });

    await aiHelper.refineFolderAndNoteWithAi({
      folderNodeId: 'folder-123',
      baseFolderId: 'base-saved-dir',
      currentFolderName: '20260920_初始文件夹',
      noteNodeId: 'note-456',
      noteStorageKey: 'personal/ws-1/note-456_test.md',
      currentNoteFileName: 'test.md',
      dto: {
        title: '天气分析',
        content: '上海有雨',
        userQuery: '上海天气怎么样',
      },
      userId: 'user-1',
      workspace: { id: 'ws-1', type: 'personal' },
      syncedArtifacts: [
        {
          id: 'art-1',
          name: 'route_map.html',
          mimeType: 'text/html',
          sizeBytes: BigInt(2048),
          storagePath: 'personal/ws-1/route_map.html',
        },
      ],
    });

    // 验证专属文件夹重命名为大模型规范格式
    expect(mockPrisma.workspaceNode.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'folder-123' },
        data: { name: '20260920_生活出行_上海实时天气与出行指南' },
      })
    );

    // 验证更新后的 Markdown 正文中注入了交付资产清单与相对链接
    expect(mockStorage.putFile).toHaveBeenCalled();
    const storageCall = mockStorage.putFile.mock.calls.find(
      (call: any[]) => call[0] === 'personal/ws-1/note-456_test.md'
    );
    expect(storageCall).toBeDefined();
    const updatedContent = storageCall[1].toString('utf-8');
    expect(updatedContent).toContain('## 📁 交付资产与文件清单');
    expect(updatedContent).toContain('route_map.html');
    expect(updatedContent).toContain('交互式出行路线积水点分布图');
  });

  it('should create new unique folder when an older folder exists from a different session', async () => {
    const userId = 'user-qa-isolation';
    const personalWorkspace = {
      id: 'ws-personal-iso',
      name: '我的空间',
      type: 'personal',
      ownerUserId: userId,
      quotaBytes: BigInt(1000000),
      usedBytes: BigInt(100),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    mockPrisma.workspace.findFirst.mockResolvedValue(personalWorkspace);

    const existingOldFolder = {
      id: 'old-folder-id',
      workspaceId: 'ws-personal-iso',
      parentId: 'base-f-id',
      name: '20261010_方案设计',
      type: 'folder',
      createdAt: new Date(Date.now() - 3600_000), // 1 hour ago
      digestJson: { sessionId: 'old-session-123' },
    };

    const today = new Date();
    const dateTag = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
    const baseName = `${dateTag}_技术架构_方案设计`;
    mockPrisma.workspaceNode.findFirst.mockImplementation((args: any) => {
      if (
        args?.where?.type === 'folder' &&
        args?.where?.name &&
        args.where.name === baseName
      ) {
        return Promise.resolve(existingOldFolder);
      }
      return Promise.resolve(null);
    });

    const createdNodes: any[] = [];
    mockPrisma.workspaceNode.create.mockImplementation((args: any) => {
      const node = {
        ...args.data,
        id: `node-${createdNodes.length + 1}`,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      createdNodes.push(node);
      return node;
    });

    await service.saveTextNote(userId, {
      title: '方案设计',
      content: '全新会话的独立方案内容...',
      userQuery: '生成方案',
      sessionId: 'new-session-456',
      messageId: 'msg-456',
    });

    // 验证新专属文件夹被独立创建，且带有时间后缀
    const createdFolderNames = createdNodes
      .filter((n) => n.type === 'folder')
      .map((n) => n.name);

    expect(createdFolderNames).not.toContain(baseName);
    expect(createdFolderNames.some((n) => new RegExp(`^${baseName}_\\d{6}$`).test(n))).toBe(true);
  });

  it('should construct topic boundary prompt and refine multi-turn conversation into consolidated topic note', async () => {
    let sentPrompt = '';
    (axios.post as jest.Mock).mockImplementation((url: string, body: any) => {
      sentPrompt = body?.prompt || body?.message || '';
      return Promise.resolve({
        data: {
          response: JSON.stringify({
            folderName: '20261116_技术评估_EgoLite跨平台特性分析',
            title: 'Ego Lite 架构原理与跨平台兼容性报告',
            topicSummaryScope: '汇总关于 Ego Lite 浏览器架构、对比测评及 Ubuntu 兼容性的多轮探讨',
            tags: ['EgoLite', 'Ubuntu', '无头浏览器', 'Playwright'],
            summary: '全面梳理了 Ego Lite 的轻量级设计理念与跨平台支持现状。',
            refinedContent: '## 1. 架构原理\nEgo Lite 专为 AI Agent 打造...\n\n## 2. 操作系统兼容性\n目前仅支持 macOS 与 Windows。',
            artifactsDescription: [],
          }),
        },
      });
    });

    mockPrisma.workspaceNode.findUnique.mockResolvedValue({ id: 'folder-ego' });
    mockPrisma.workspaceNode.findFirst.mockResolvedValue(null);
    mockPrisma.workspaceNode.update.mockResolvedValue({});

    await aiHelper.refineFolderAndNoteWithAi({
      folderNodeId: 'folder-ego',
      baseFolderId: 'base-saved-dir',
      currentFolderName: '20261116_技术评估_EgoLite兼容性',
      noteNodeId: 'note-ego-1',
      noteStorageKey: 'personal/ws-1/note-ego-1.md',
      currentNoteFileName: 'test.md',
      dto: {
        title: 'Ego Lite 兼容性',
        content: '根据搜索结果，Ego Lite 暂不支持 Ubuntu...',
        userQuery: '支持ubuntu系统吗？无头浏览器比如',
        sessionId: 'chat-session-ego',
        targetMessageId: 'msg-ego-b2',
        contextMessages: [
          { id: 'msg-env-a1', role: 'user', content: '如何配置 Redis 哨兵集群？' },
          { id: 'msg-env-a2', role: 'assistant', content: '配置 Redis 哨兵需配置 sentinel.conf...' },
          { id: 'msg-ego-b1', role: 'user', content: 'ego lite是什么，详细介绍' },
          { id: 'msg-ego-b1-ans', role: 'assistant', content: 'Ego Lite 是专为 AI Agent 优化的轻量级浏览器...' },
          { id: 'msg-ego-b2', role: 'user', content: '支持ubuntu系统吗？无头浏览器比如' },
          { id: 'msg-ego-b2-ans', role: 'assistant', content: '根据搜索结果，Ego Lite 暂不支持 Ubuntu...' },
          { id: 'msg-doc-c1', role: 'user', content: '写一个 Node.js 的 Dockerfile' },
          { id: 'msg-doc-c1-ans', role: 'assistant', content: 'FROM node:20-alpine...' },
        ],
      },
      userId: 'user-1',
      workspace: { id: 'ws-1', type: 'personal' },
      syncedArtifacts: [],
    });

    // 验证 Prompt 包含了主题边界识别指令与目标轮次标记
    expect(sentPrompt).toContain('Topic Boundary Detection');
    expect(sentPrompt).toContain('🎯【用户当前选中的保存目标轮次】');
    expect(sentPrompt).toContain('支持ubuntu系统吗？无头浏览器比如');
    expect(sentPrompt).toContain('Full-Topic High-Fidelity Synthesis');

    // 验证写入的物理 Markdown 文件包含主题范畴标注
    const putFileCalls = mockStorage.putFile.mock.calls;
    const writtenContent = putFileCalls[putFileCalls.length - 2][1].toString('utf-8');
    expect(writtenContent).toContain('🎯 **主题范畴**：汇总关于 Ego Lite 浏览器架构、对比测评及 Ubuntu 兼容性的多轮探讨');
    expect(writtenContent).toContain('Ego Lite 架构原理与跨平台兼容性报告');
  });

  it('should skip search_result and web link artifacts during workspace sync', async () => {
    (axios.get as jest.Mock).mockClear();
    const synced = await artifactSyncHelper.syncReferencedArtifactsToWorkspace(
      'user-1',
      { id: 'ws-1', type: 'personal', usedBytes: BigInt(0), quotaBytes: BigInt(10_000_000) },
      'folder-1',
      {
        title: '什么是内心的自洽',
        content: '什么是内心的自洽',
        rawResultData: {
          artifacts: [
            {
              type: 'search_result',
              name: '自洽，是人生最深層的穩定力量',
              url: 'https://example.com/article-1',
            },
            {
              type: 'url',
              name: '参考链接',
              url: 'https://example.com/article-2',
            },
          ],
        },
      } as any
    );

    expect(synced).toEqual([]);
    expect(axios.get).not.toHaveBeenCalled();
  });

  it('should call stateless /ai/model/call and preserve >3500-char associated turns without truncation', async () => {
    let calledUrl = '';
    let sentPrompt = '';
    let sentBody: any = null;
    (axios.post as jest.Mock).mockImplementation((url: string, body: any) => {
      calledUrl = url;
      sentBody = body;
      sentPrompt = body?.prompt || '';
      return Promise.resolve({
        data: {
          result: JSON.stringify({
            folderName: '20261206_技术对比_Strata与oMLX推理引擎对比',
            title: 'Strata 与 oMLX 推理引擎深度对比',
            topicSummaryScope: '汇总 Strata 架构管理特性及与 oMLX 的对比',
            includedTurnNumbers: [1, 2, 3, 4],
            tags: ['Strata', 'oMLX', 'MoE', 'MLX'],
            summary: '全面汇总 Strata 引擎架构、管理机制与 oMLX 差异。',
            refinedContent: '## Strata 与 oMLX 核心对比\n简化结论摘要。',
            artifactsDescription: [],
          }),
        },
      });
    });

    mockPrisma.workspaceNode.findUnique.mockResolvedValue({ id: 'folder-strata' });
    mockPrisma.workspaceNode.findFirst.mockResolvedValue(null);
    mockPrisma.workspaceNode.update.mockResolvedValue({});

    const longStrataManagementTail = 'MCP Server 管理与 Strata Manager CLI 参数 --calibrate --kv-streaming';
    const longStrataDoc = `${'Strata 三端协同架构说明。'.repeat(240)}\n\n### 管理与配置\n${longStrataManagementTail}`;
    expect(longStrataDoc.length).toBeGreaterThan(3600);

    const targetDoc = `${'Strata 与 oMLX 平台与功能对比分析。'.repeat(180)}\n\n### 选型总结\n两者互补。`;
    expect(targetDoc.length).toBeGreaterThan(3600);

    await aiHelper.refineFolderAndNoteWithAi({
      folderNodeId: 'folder-strata',
      baseFolderId: 'base-saved-dir',
      currentFolderName: '20261206_技术调研_和omlx比较一下',
      noteNodeId: 'note-strata-1',
      noteStorageKey: 'personal/ws-1/note-strata-1.md',
      currentNoteFileName: 'test.md',
      dto: {
        title: '和omlx比较一下',
        content: targetDoc,
        userQuery: '和omlx比较一下',
        sessionId: 'chat-session-strata',
        targetMessageId: 'msg-4',
        contextMessages: [
          { id: 'msg-1', role: 'user', content: 'Niko1221/Strata 详细查看和说明这个是什么' },
          { id: 'msg-2', role: 'assistant', content: longStrataDoc },
          { id: 'msg-3', role: 'user', content: '和omlx比较一下' },
          { id: 'msg-4', role: 'assistant', content: targetDoc },
        ],
      },
      userId: 'user-1',
      workspace: { id: 'ws-1', type: 'personal' },
      syncedArtifacts: [],
    });

    expect(calledUrl).toContain('/ai/model/call');
    expect(calledUrl).not.toContain('/ai/chat');
    expect(sentBody.thinking).toBe(false);
    expect(sentBody.responseFormat).toBe('json_object');
    // 确认不再在 3400 字处截断，后半段管理配置内容完整传入模型
    expect(sentPrompt).toContain(longStrataManagementTail);
    expect(sentPrompt).toContain('两者互补');
    expect(sentPrompt).not.toContain('...(内容较长，略)...');

    // 当模型输出过度压缩时，自动保真补全前序关联轮次的技术与管理明细
    const putFileCalls = mockStorage.putFile.mock.calls;
    const writtenContent = putFileCalls[putFileCalls.length - 2][1].toString('utf-8');
    expect(writtenContent).toContain('## 📑 同主题关联对话完整明细（自动保真补全）');
    expect(writtenContent).toContain(longStrataManagementTail);
  });

  it('should skip emoji-prefixed generic headings when resolving initial note title', async () => {
    mockPrisma.workspace.findFirst.mockResolvedValue({
      id: 'ws-personal-1',
      name: '我的空间',
      type: 'personal',
      ownerUserId: 'user-1',
      quotaBytes: BigInt(1000000),
      usedBytes: BigInt(100),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockPrisma.workspaceNode.findFirst.mockResolvedValue(null);

    const result = await service.saveTextNote('user-1', {
      title: '和omlx比较一下',
      content: '## 📊 核心定位对比\n\n详细对比内容...',
      userQuery: '和omlx比较一下',
    });

    expect(result.name).toBe('和omlx比较一下.md');
  });

  it('should split long multi-turn topic (>= 10000 chars) into 00_总览 + sanitized per-turn sub-documents including target turn', async () => {
    (axios.post as jest.Mock).mockResolvedValueOnce({
      data: {
        result: JSON.stringify({
          folderName: '20261207_技术沉淀_Agent Skills规范演进与最佳实践',
          title: 'Agent Skills协议解析、最佳实践与前沿评测',
          topicSummaryScope: '汇总 Agent Skills 协议规范、工程案例与论文评测',
          includedTurnNumbers: [1, 2, 3, 4, 5, 6],
          tags: ['Agent Skills', 'SKILL.md', 'SkillsBench', 'MCP'],
          summary: '系统梳理了 Agent Skills 协议规范与进阶工程实践。',
          refinedContent: '## 一、综合总览\n整合三轮探讨的核心结构与结论。',
          artifactsDescription: [],
        }),
      },
    });

    mockPrisma.workspaceNode.findUnique.mockResolvedValue({ id: 'folder-skills' });
    mockPrisma.workspaceNode.findFirst.mockResolvedValue(null);
    mockPrisma.workspaceNode.update.mockResolvedValue({});

    const createdSubNodes: any[] = [];
    mockPrisma.workspaceNode.create.mockImplementation((args: any) => {
      const node = {
        ...args.data,
        id: args.data.id || `sub-node-${createdSubNodes.length + 1}`,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      createdSubNodes.push(node);
      return node;
    });

    const turn2Body = [
      '现在我已经收集到了足够的信息。让我整理一份全面的归纳分析。',
      '',
      '---',
      '',
      '# Agent Skills 全面解析：协议、内容、发展与高级技巧',
      '',
      '详细协议解析与渐进披露设计。'.repeat(280),
      '',
      '### 📚 资料与引用来源',
      '1. [agentskills.io](https://agentskills.io)',
    ].join('\n');

    const turn4Body = [
      '# 从 pdf 和 mcp-builder 看 Skill 的工程技巧',
      '',
      '操作型与构建型 Skill 的对比实践。'.repeat(220),
      '',
      '---',
      '',
      '注意本轮我只有阅读和检索类工具，**无法在此环境生成或写出任何文件**——草稿只能以对话形式给出。',
      '',
      '---',
      '### 📚 资料与引用来源',
      '1. [GUIDE.md](https://github.com/anthropics/skills)',
    ].join('\n');

    const targetTurnBody = [
      '# Agent Skills 的进阶实践与用法：来自论文与一线工程的经验',
      '',
      'SkillsBench 量化基准表明 curated Skill 带来显著提升。'.repeat(200),
    ].join('\n');

    await aiHelper.refineFolderAndNoteWithAi({
      folderNodeId: 'folder-skills',
      baseFolderId: 'base-saved-dir',
      currentFolderName: '20261207_技术调研_Agent Skills',
      noteNodeId: 'note-skills-main',
      noteStorageKey: 'personal/ws-1/note-skills-main.md',
      currentNoteFileName: 'Agent Skills 的进阶实践.md',
      dto: {
        title: 'Agent Skills 的进阶实践与用法',
        content: targetTurnBody,
        userQuery: '查看网络和论文，还有没有其他skills好的实践和用法',
        sessionId: 'chat-session-skills',
        targetMessageId: 'msg-6',
        contextMessages: [
          { id: 'msg-1', role: 'user', content: '查看 Skills 这个概念，包含它的协议，内容，发展，都一些高级技巧' },
          { id: 'msg-2', role: 'assistant', content: turn2Body },
          { id: 'msg-3', role: 'user', content: '参考 https://github.com/anthropics/skills/tree/main/skills 里面的' },
          { id: 'msg-4', role: 'assistant', content: turn4Body },
          { id: 'msg-5', role: 'user', content: '查看网络和论文，还有没有其他skills好的实践和用法' },
          { id: 'msg-6', role: 'assistant', content: targetTurnBody },
        ],
      },
      userId: 'user-1',
      workspace: { id: 'ws-1', type: 'personal', usedBytes: BigInt(1000), quotaBytes: BigInt(10_000_000) },
      syncedArtifacts: [],
    });

    // 1. 创建了 3 个独立子文档节点（包含目标轮次本身）
    expect(createdSubNodes).toHaveLength(3);
    expect(createdSubNodes.map((n) => n.name)).toEqual([
      '01_Agent Skills 全面解析：协议、内容、发展与高级技巧.md',
      '02_从 pdf 和 mcp-builder 看 Skill 的工程技巧.md',
      '03_Agent Skills 的进阶实践与用法：来自论文与一线工程的经验.md',
    ]);
    expect(createdSubNodes.every((n) => n.parentId === 'folder-skills')).toBe(true);

    // 2. 主笔记节点更名为 00_总览_<主题>.md，且包含分卷导航表，不再拼接原始明细全文
    expect(mockPrisma.workspaceNode.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'note-skills-main' },
        data: expect.objectContaining({
          name: '00_总览_Agent Skills协议解析、最佳实践与前沿评测.md',
        }),
      })
    );

    const overviewCall = mockStorage.putFile.mock.calls.find(
      (call: any[]) => call[0] === 'personal/ws-1/note-skills-main.md'
    );
    expect(overviewCall).toBeDefined();
    const overviewText = overviewCall[1].toString('utf-8');
    expect(overviewText).toContain('doc_role: "overview"');
    expect(overviewText).toContain('## 📑 专题分卷导航');
    expect(overviewText).toContain('01_Agent Skills 全面解析：协议、内容、发展与高级技巧.md');
    expect(overviewText).toContain('03_Agent Skills 的进阶实践与用法：来自论文与一线工程的经验.md');
    expect(overviewText).toContain('*(保存锚点)*');
    expect(overviewText).not.toContain('## 📑 同主题关联对话完整明细（自动保真补全）');

    // 3. 子文档剥离了对话态开场白与工具限制提示语，但完整保留资料引用来源
    const sub1Call = mockStorage.putFile.mock.calls.find(
      (call: any[]) => call[0].includes('01_Agent Skills 全面解析') && !call[0].endsWith('.digest.json')
    );
    expect(sub1Call).toBeDefined();
    const sub1Text = sub1Call[1].toString('utf-8');
    expect(sub1Text).not.toContain('现在我已经收集到了足够的信息');
    expect(sub1Text).toContain('### 📚 资料与引用来源');

    const sub2Call = mockStorage.putFile.mock.calls.find(
      (call: any[]) => call[0].includes('02_从 pdf 和 mcp-builder') && !call[0].endsWith('.digest.json')
    );
    expect(sub2Call).toBeDefined();
    const sub2Text = sub2Call[1].toString('utf-8');
    expect(sub2Text).not.toContain('注意本轮我只有阅读和检索类工具');
    expect(sub2Text).toContain('### 📚 资料与引用来源');

    const sub3Call = mockStorage.putFile.mock.calls.find(
      (call: any[]) => call[0].includes('03_Agent Skills 的进阶实践与用法') && !call[0].endsWith('.digest.json')
    );
    expect(sub3Call).toBeDefined();
    expect(sub3Call[1].toString('utf-8')).toContain('is_target_turn: true');

    // 4. AI 精炼后的纯净标签与 cleanedByAi 状态不被启发式摘要覆盖
    expect(mockDigest.generateAndSaveDigest).not.toHaveBeenCalled();
    expect(createdSubNodes[0].digestJson.keyTopics).toEqual(['Agent Skills', 'SKILL.md', 'SkillsBench', 'MCP']);
    expect(createdSubNodes[0].digestJson.cleanedByAi).toBe(true);
  });

  it('should ignore 00_总览_ / 02_ prefixes and particle phrases in WorkspaceDigestService.extractDigestFromText', () => {
    const realDigestService = new WorkspaceDigestService(mockPrisma, mockStorage, mockIndexer);
    const sampleDoc = [
      '---',
      'title: "Agent Skills协议解析"',
      'tags: ["Agent Skills","SKILL.md","SkillsBench"]',
      '---',
      '',
      '# Agent Skills协议解析',
      '正文内容讨论了 mcp-builder 与渐进披露规范。',
    ].join('\n');

    const overviewDigest = realDigestService.extractDigestFromText(
      sampleDoc,
      '00_总览_Agent Skills协议解析.md',
      'text/markdown'
    );
    expect(overviewDigest.keyTopics).toEqual(
      expect.arrayContaining(['Agent Skills', 'SKILL.md', 'SkillsBench'])
    );
    expect(overviewDigest.keyTopics).not.toContain('00');
    expect(overviewDigest.keyTopics).not.toContain('总览');

    const sub2Digest = realDigestService.extractDigestFromText(
      sampleDoc,
      '02_从 pdf 和 mcp-builder 看 Skill 的工程技巧.md',
      'text/markdown'
    );
    expect(sub2Digest.keyTopics).not.toContain('02');
    expect(sub2Digest.keyTopics).not.toContain('的工程技巧');
  });

  it('should update existing sub-documents in place on repeated split save', async () => {
    (axios.post as jest.Mock).mockResolvedValueOnce({
      data: {
        result: JSON.stringify({
          folderName: '20261207_技术沉淀_Agent Skills规范演进与最佳实践',
          title: 'Agent Skills协议解析',
          includedTurnNumbers: [1, 2, 3, 4],
          tags: ['Agent Skills'],
          summary: '摘要',
          refinedContent: '## 总览\n核心结论。',
          artifactsDescription: [],
        }),
      },
    });

    mockPrisma.workspaceNode.findUnique.mockResolvedValue({ id: 'folder-repeat' });
    mockPrisma.workspaceNode.findFirst.mockImplementation(async (args: any) => {
      if (args?.where?.name === '01_分卷一.md') {
        return {
          id: 'existing-sub-1',
          name: '01_分卷一.md',
          storagePath: 'personal/ws-1/existing-sub-1_01_分卷一.md',
          fileSize: BigInt(4000),
        };
      }
      return null;
    });

    const createdNodes: any[] = [];
    mockPrisma.workspaceNode.create.mockImplementation((args: any) => {
      createdNodes.push(args.data);
      return { ...args.data, createdAt: new Date(), updatedAt: new Date() };
    });

    await aiHelper.refineFolderAndNoteWithAi({
      folderNodeId: 'folder-repeat',
      baseFolderId: 'base-saved-dir',
      currentFolderName: '20261207_技术沉淀_Agent Skills',
      noteNodeId: 'note-repeat-main',
      noteStorageKey: 'personal/ws-1/note-repeat-main.md',
      currentNoteFileName: 'test.md',
      dto: {
        title: '分卷二',
        content: '# 分卷二\n' + '详细内容。'.repeat(1100),
        userQuery: '分卷二问题',
        sessionId: 'sess-repeat',
        targetMessageId: 'msg-4',
        contextMessages: [
          { id: 'msg-1', role: 'user', content: '分卷一问题' },
          { id: 'msg-2', role: 'assistant', content: '# 分卷一\n' + '基础内容。'.repeat(1100) },
          { id: 'msg-3', role: 'user', content: '分卷二问题' },
          { id: 'msg-4', role: 'assistant', content: '# 分卷二\n' + '详细内容。'.repeat(1100) },
        ],
      },
      userId: 'user-1',
      workspace: { id: 'ws-1', type: 'personal', usedBytes: BigInt(10_000) },
      syncedArtifacts: [],
    });

    // 01_分卷一.md 走原地更新，仅新建 02_分卷二.md
    expect(createdNodes).toHaveLength(1);
    expect(createdNodes[0].name).toBe('02_分卷二.md');
    expect(mockPrisma.workspaceNode.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'existing-sub-1' },
      })
    );
  });
});

