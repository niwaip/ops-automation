import { Test, TestingModule } from '@nestjs/testing';
import * as JSZip from 'jszip';
import axios from 'axios';
import {
  WORKBENCH_PRISMA,
  STORAGE_DRIVER,
  WorkspaceContentIndexerService,
  WorkspaceDigestService,
} from '@ops/workbench';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('Workspace PPTX/ODF & Attachment Digest Extension', () => {
  let contentIndexer: WorkspaceContentIndexerService;
  let digestService: WorkspaceDigestService;
  let files: Map<string, Buffer>;

  const mockPrisma: any = {
    workspaceNode: {
      update: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue([]),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };

  const mockStorage: any = {
    exists: jest.fn(async (key: string) => files.has(key)),
    getFile: jest.fn(async (key: string) => {
      const buf = files.get(key);
      if (!buf) throw new Error(`Not found: ${key}`);
      return buf;
    }),
    putFile: jest.fn(async (key: string, buf: Buffer) => {
      files.set(key, buf);
    }),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    files = new Map<string, Buffer>();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WorkspaceContentIndexerService,
        WorkspaceDigestService,
        { provide: WORKBENCH_PRISMA, useValue: mockPrisma },
        { provide: STORAGE_DRIVER, useValue: mockStorage },
      ],
    }).compile();

    contentIndexer = module.get(WorkspaceContentIndexerService);
    digestService = module.get(WorkspaceDigestService);
  });

  it('extracts ordered slide text, speaker notes, and diagrams from a .pptx buffer', async () => {
    const zip = new JSZip();
    zip.file(
      'ppt/slides/slide2.xml',
      '<p:sld><a:p><a:r><a:t>第二页：零信任架构 &amp; 态势感知</a:t></a:r></a:p></p:sld>'
    );
    zip.file(
      'ppt/slides/slide1.xml',
      '<p:sld><a:p><a:r><a:t>启明星辰安全解决方案</a:t></a:r></a:p></p:sld>'
    );
    zip.file(
      'ppt/notesSlides/notesSlide1.xml',
      '<p:notes><a:p><a:r><a:t>演讲者备注：重点介绍政企客户案例</a:t></a:r></a:p></p:notes>'
    );
    zip.file(
      'ppt/diagrams/data1.xml',
      '<dgm:dataModel><a:p><a:r><a:t>SOC 安全运营中心</a:t></a:r></a:p></dgm:dataModel>'
    );
    const pptxBuf = await zip.generateAsync({ type: 'nodebuffer' });

    const extracted = await contentIndexer.extractText(
      pptxBuf,
      '启明星辰安全解决方案及案例简介.pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    );

    expect(extracted).not.toBeNull();
    expect(extracted!).toContain('--- Slide 1 ---\n启明星辰安全解决方案');
    expect(extracted!).toContain('--- Slide 2 ---\n第二页：零信任架构 & 态势感知');
    expect(extracted!).toContain('--- Notes 1 ---\n演讲者备注：重点介绍政企客户案例');
    expect(extracted!).toContain('SOC 安全运营中心');
    expect(extracted!.indexOf('Slide 1')).toBeLessThan(extracted!.indexOf('Slide 2'));
  });

  it('extracts text from OpenDocument (.odp) files', async () => {
    const zip = new JSZip();
    zip.file(
      'content.xml',
      '<office:document-content><text:h>架构总览</text:h><text:p>容器化部署方案</text:p></office:document-content>'
    );
    const odpBuf = await zip.generateAsync({ type: 'nodebuffer' });

    const extracted = await contentIndexer.extractText(odpBuf, 'architecture.odp');
    expect(extracted).toBe('架构总览\n容器化部署方案');
  });

  it('generates AI digest and tags for a .pptx file via getExtractedText', async () => {
    const zip = new JSZip();
    zip.file(
      'ppt/slides/slide1.xml',
      '<p:sld><a:p><a:r><a:t>启明星辰安全解决方案及政企安全运营案例</a:t></a:r></a:p></p:sld>'
    );
    const pptxBuf = await zip.generateAsync({ type: 'nodebuffer' });
    files.set('personal/ws-1/deck.pptx', pptxBuf);

    mockedAxios.post.mockResolvedValueOnce({
      data: {
        response: JSON.stringify({
          summary: '介绍启明星辰企业安全解决方案与政企安全运营落地案例。',
          keyTopics: ['启明星辰', '安全运营', '政企案例'],
          headings: ['安全解决方案'],
          cleanedContent: '核心内容涵盖安全运营中心建设与政企客户实践。',
          extractedData: null,
        }),
      },
    } as any);

    const digest = await digestService.generateAndSaveDigest(
      'node-pptx',
      'personal/ws-1/deck.pptx',
      '启明星辰安全解决方案及案例简介.pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      { useAi: true }
    );

    expect(digest).not.toBeNull();
    expect(digest!.hasExtractedText).toBe(true);
    expect(digest!.cleanedByAi).toBe(true);
    expect(digest!.keyTopics).toEqual(['启明星辰', '安全运营', '政企案例']);
    expect(mockPrisma.workspaceNode.update).toHaveBeenCalledTimes(1);
    expect(files.has('personal/ws-1/deck.pptx.digest.json')).toBe(true);
  });

  it('falls back to metadata-based AI tagging for image/binary attachments when useAi is true, and returns null when useAi is false', async () => {
    files.set('personal/ws-1/topology.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const heuristicDigest = await digestService.generateAndSaveDigest(
      'node-img',
      'personal/ws-1/topology.png',
      'K8s生产集群网络拓扑图.png',
      'image/png'
    );
    expect(heuristicDigest).toBeNull();

    mockedAxios.post.mockResolvedValueOnce({
      data: {
        response: JSON.stringify({
          summary: '（未提取到文本层，基于文件名元数据归纳）K8s 生产集群网络拓扑图。',
          keyTopics: ['K8s', '生产集群', '网络拓扑'],
        }),
      },
    } as any);

    const aiDigest = await digestService.generateAndSaveDigest(
      'node-img',
      'personal/ws-1/topology.png',
      'K8s生产集群网络拓扑图.png',
      'image/png',
      { useAi: true }
    );

    expect(aiDigest).not.toBeNull();
    expect(aiDigest!.hasExtractedText).toBe(false);
    expect(aiDigest!.cleanedByAi).toBe(true);
    expect(aiDigest!.keyTopics).toEqual(['K8s', '生产集群', '网络拓扑']);
    expect(mockedAxios.post).toHaveBeenCalledWith(
      expect.stringContaining('/ai/chat'),
      expect.objectContaining({
        files: [
          expect.objectContaining({
            fileId: 'node-img',
            fileName: 'K8s生产集群网络拓扑图.png',
            mimeType: 'image/png',
            content: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
          }),
        ],
      }),
      expect.any(Object)
    );
  });
});
