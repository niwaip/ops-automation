import { describe, expect, it } from 'vitest';
import {
  computeBipartiteForceLayout,
  filterKnowledgeGraphData,
  findRelatedFiles,
} from './graphLayout';
import type { KnowledgeGraphFileNode, KnowledgeGraphTagNode } from '../../../../api/workspace';

const sampleFiles: KnowledgeGraphFileNode[] = [
  {
    id: 'f1',
    name: '自洽.md',
    parentId: 'p1',
    folderName: '心理学',
    folderPath: '个人模式成果 / 心理学',
    fileSize: '1200',
    mimeType: 'text/markdown',
    updatedAt: '2026-12-05T10:00:00Z',
    summary: '关于内心自洽',
    tags: ['心理学', '自我认知'],
    hasDigest: true,
    cleanedByAi: true,
  },
  {
    id: 'f2',
    name: '情绪.md',
    parentId: 'p1',
    folderName: '心理学',
    folderPath: '个人模式成果 / 心理学',
    fileSize: '800',
    mimeType: 'text/markdown',
    updatedAt: '2026-12-05T09:00:00Z',
    summary: '情绪调节',
    tags: ['心理学'],
    hasDigest: true,
    cleanedByAi: false,
  },
  {
    id: 'f3',
    name: '未打标.pdf',
    parentId: 'p2',
    folderName: '其他',
    folderPath: '个人模式成果 / 其他',
    fileSize: '5000',
    mimeType: 'application/pdf',
    updatedAt: '2026-12-05T08:00:00Z',
    summary: null,
    tags: [],
    hasDigest: false,
    cleanedByAi: false,
  },
];

const sampleTags: KnowledgeGraphTagNode[] = [
  { id: 'tag:心理学', label: '心理学', count: 2 },
  { id: 'tag:自我认知', label: '自我认知', count: 1 },
];

const sampleEdges = [
  { source: 'f1', target: 'tag:心理学' },
  { source: 'f1', target: 'tag:自我认知' },
  { source: 'f2', target: 'tag:心理学' },
];

describe('graphLayout helpers', () => {
  it('filters by folder, untagged toggle, and minTagCount', () => {
    const res = filterKnowledgeGraphData(sampleFiles, sampleTags, sampleEdges, {
      folderFilter: 'all',
      showUntagged: false,
      minTagCount: 2,
    });
    expect(res.files.map((f) => f.id)).toEqual(['f1', 'f2']);
    expect(res.tags.map((t) => t.id)).toEqual(['tag:心理学']);
    expect(res.edges).toHaveLength(2);
  });

  it('computes finite non-NaN coordinates for all nodes', () => {
    const positioned = computeBipartiteForceLayout(sampleFiles, sampleTags, sampleEdges, 900, 600);
    expect(positioned).toHaveLength(5);
    for (const node of positioned) {
      expect(Number.isFinite(node.x)).toBe(true);
      expect(Number.isFinite(node.y)).toBe(true);
    }
  });

  it('finds related files ranked by shared tag count', () => {
    const related = findRelatedFiles(sampleFiles[0], sampleFiles);
    expect(related).toHaveLength(1);
    expect(related[0].file.id).toBe('f2');
    expect(related[0].sharedTags).toEqual(['心理学']);
  });
});
