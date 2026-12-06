import {
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { WORKBENCH_PRISMA, WorkbenchPrismaPort } from '../ports';
import { STORAGE_DRIVER, type StorageDriver } from './storage/storage-driver.interface';
import { parseKnowledgeFrontmatter } from './personal-knowledge-relevance';

export interface KnowledgeGraphQueryOptions {
  parentId?: string;
  maxFiles?: number;
  maxTags?: number;
}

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

export interface KnowledgeGraphTagNode {
  id: string;
  label: string;
  count: number;
}

export interface KnowledgeGraphEdge {
  source: string;
  target: string;
}

export interface KnowledgeGraphFolderNode {
  id: string;
  name: string;
  parentId: string | null;
  folderPath: string;
  fileCount: number;
}

export interface WorkspaceKnowledgeGraphResponse {
  workspaceId: string;
  workspaceType?: 'personal' | 'department' | 'company' | 'process';
  rootFolderId: string | null;
  files: KnowledgeGraphFileNode[];
  folders: KnowledgeGraphFolderNode[];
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

const DEFAULT_MAX_FILES = 120;
const DEFAULT_MAX_TAGS = 80;
const MAX_ALLOWED_FILES = 300;
const MAX_ALLOWED_TAGS = 200;
const MAX_TAGS_PER_FILE = 8;

const NOISE_TAG_SET = new Set([
  '并在', '以及', '通过', '基于', '进行', '可以', '使用', '作为', '为了', '从而', '同时',
  '没有', '自己', '这个', '那个', '一种', '一些', '所有', '每个', '其中', '其它', '其他',
  '定义', '机制', '性质', '维度', '中立', '停启', '卸载', '核心思想', '关键设计',
  '相关', '主要', '包括', '需要', '应该', '如何', '什么', '为什么',
]);

const ALLOWED_TWO_CHAR_ACRONYMS = new Set([
  'ai', 'os', 'ui', 'ux', 'db', 'qa', 'hr', 'pr', 'it', 'ci', 'cd', 'io', 'js', 'ts', 'py', 'go',
]);

const NOISE_TAG_PREFIX_REGEX = /^(?:并在|以及|和|与|对|将|把|被|让|使|从|向|每个|所有)/;

@Injectable()
export class WorkspaceKnowledgeGraphService {
  constructor(
    @Inject(WORKBENCH_PRISMA) private readonly prisma: WorkbenchPrismaPort,
    @Inject(STORAGE_DRIVER) private readonly storage: StorageDriver
  ) {}

  public async getKnowledgeGraph(
    workspaceId: string,
    userId: string,
    userRoles: string[] = [],
    _departmentId?: string,
    options: KnowledgeGraphQueryOptions = {}
  ): Promise<WorkspaceKnowledgeGraphResponse> {
    const workspace = await this.assertReadAccess(workspaceId, userId, userRoles);

    const maxFiles = Math.min(
      Math.max(1, options.maxFiles || DEFAULT_MAX_FILES),
      MAX_ALLOWED_FILES
    );
    const maxTags = Math.min(
      Math.max(1, options.maxTags || DEFAULT_MAX_TAGS),
      MAX_ALLOWED_TAGS
    );
    const rootFolderId = options.parentId?.trim() || null;

    const allNodes = await this.prisma.workspaceNode.findMany({
      where: { workspaceId },
      select: {
        id: true,
        parentId: true,
        name: true,
        type: true,
        fileSize: true,
        mimeType: true,
        storagePath: true,
        digestJson: true,
        updatedAt: true,
      },
      orderBy: [{ updatedAt: 'desc' }],
    });

    const nodeById = new Map<string, any>();
    const childrenByParent = new Map<string, any[]>();
    const tempFolderIds = new Set<string>();

    for (const node of allNodes) {
      nodeById.set(node.id, node);
      if (node.type === 'folder') {
        const lowerName = String(node.name || '').toLowerCase();
        if (lowerName.includes('temp') || node.name.includes('临时工作区')) {
          tempFolderIds.add(node.id);
        }
      }
      if (node.parentId) {
        const list = childrenByParent.get(node.parentId) || [];
        list.push(node);
        childrenByParent.set(node.parentId, list);
      }
    }

    const candidateFiles = this.collectSubtreeFiles(
      allNodes,
      nodeById,
      childrenByParent,
      tempFolderIds,
      rootFolderId
    );

    const totalFiles = candidateFiles.length;
    const sortedFiles = [...candidateFiles].sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    );
    const slicedFiles = sortedFiles.slice(0, maxFiles);
    const fileTruncated = totalFiles > slicedFiles.length;

    const folderPathCache = new Map<string, string>();
    const buildFolderPath = (folderId: string | null): string => {
      if (!folderId) return '根目录';
      const cached = folderPathCache.get(folderId);
      if (cached) return cached;
      const parts: string[] = [];
      let cursor: string | null = folderId;
      let guard = 0;
      while (cursor && guard < 20) {
        const folder = nodeById.get(cursor);
        if (!folder) break;
        parts.unshift(folder.name);
        cursor = folder.parentId || null;
        guard++;
      }
      const resolved = parts.length > 0 ? parts.join(' / ') : '根目录';
      folderPathCache.set(folderId, resolved);
      return resolved;
    };

    const enrichedFiles: KnowledgeGraphFileNode[] = await Promise.all(
      slicedFiles.map(async (file) => {
        const digest = (file.digestJson && typeof file.digestJson === 'object'
          ? file.digestJson
          : null) as Record<string, any> | null;
        const cleanedByAi = Boolean(digest?.cleanedByAi);
        const digestTopics = Array.isArray(digest?.keyTopics)
          ? digest!.keyTopics.map((t: any) => String(t).trim()).filter(Boolean)
          : [];
        const frontmatterTags = await this.readFrontmatterTags(file);
        const mergedTags = this.selectCleanGraphTags(
          digestTopics,
          frontmatterTags,
          cleanedByAi
        );
        const parentFolder = file.parentId ? nodeById.get(file.parentId) : null;

        return {
          id: file.id,
          name: file.name,
          parentId: file.parentId || null,
          folderName: parentFolder?.name || '根目录',
          folderPath: buildFolderPath(file.parentId || null),
          fileSize: String(file.fileSize ?? 0),
          mimeType: file.mimeType || null,
          storagePath: file.storagePath || null,
          updatedAt: new Date(file.updatedAt).toISOString(),
          summary: typeof digest?.summary === 'string' ? digest.summary : null,
          tags: mergedTags,
          hasDigest: Boolean(digest),
          cleanedByAi,
        };
      })
    );

    const tagCounts = new Map<string, { label: string; count: number }>();
    for (const file of enrichedFiles) {
      for (const tag of file.tags) {
        const key = tag.toLowerCase();
        const existing = tagCounts.get(key);
        if (existing) {
          existing.count += 1;
        } else {
          tagCounts.set(key, { label: tag, count: 1 });
        }
      }
    }

    const sortedTags = Array.from(tagCounts.entries())
      .map(([key, info]) => ({
        id: `tag:${key}`,
        label: info.label,
        count: info.count,
      }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'zh-CN'));

    const totalTags = sortedTags.length;
    const renderedTags = sortedTags.slice(0, maxTags);
    const allowedTagIds = new Set(renderedTags.map((t) => t.id));
    const tagTruncated = totalTags > renderedTags.length;

    const edges: KnowledgeGraphEdge[] = [];
    for (const file of enrichedFiles) {
      for (const tag of file.tags) {
        const targetId = `tag:${tag.toLowerCase()}`;
        if (allowedTagIds.has(targetId)) {
          edges.push({ source: file.id, target: targetId });
        }
      }
    }

    const untaggedFiles = enrichedFiles.filter((f) => f.tags.length === 0).length;

    const folderFileCounts = new Map<string, number>();
    for (const file of enrichedFiles) {
      if (file.parentId) {
        folderFileCounts.set(file.parentId, (folderFileCounts.get(file.parentId) || 0) + 1);
      }
    }
    const folders: KnowledgeGraphFolderNode[] = Array.from(folderFileCounts.entries()).map(
      ([folderId, fileCount]) => {
        const folder = nodeById.get(folderId);
        return {
          id: folderId,
          name: folder?.name || '根目录',
          parentId: folder?.parentId || null,
          folderPath: buildFolderPath(folderId),
          fileCount,
        };
      }
    );

    return {
      workspaceId,
      workspaceType: workspace.type as WorkspaceKnowledgeGraphResponse['workspaceType'],
      rootFolderId,
      files: enrichedFiles,
      folders,
      tags: renderedTags,
      edges,
      stats: {
        totalFiles,
        renderedFiles: enrichedFiles.length,
        untaggedFiles,
        totalTags,
        renderedTags: renderedTags.length,
        truncated: fileTruncated || tagTruncated,
      },
    };
  }

  private collectSubtreeFiles(
    allNodes: any[],
    nodeById: Map<string, any>,
    childrenByParent: Map<string, any[]>,
    tempFolderIds: Set<string>,
    rootFolderId: string | null
  ): any[] {
    if (!rootFolderId) {
      return allNodes.filter(
        (n) => n.type === 'file' && (!n.parentId || !this.isInsideTemp(n.parentId, nodeById, tempFolderIds))
      );
    }

    const rootNode = nodeById.get(rootFolderId);
    if (!rootNode) {
      return [];
    }

    const allowTemp = tempFolderIds.has(rootFolderId);
    const result: any[] = [];
    const queue: string[] = [rootFolderId];
    const visited = new Set<string>();

    while (queue.length > 0) {
      const currentId = queue.shift()!;
      if (visited.has(currentId)) continue;
      visited.add(currentId);

      const children = childrenByParent.get(currentId) || [];
      for (const child of children) {
        if (child.type === 'folder') {
          if (allowTemp || !tempFolderIds.has(child.id)) {
            queue.push(child.id);
          }
        } else if (child.type === 'file') {
          result.push(child);
        }
      }
    }
    return result;
  }

  private isInsideTemp(
    parentId: string | null,
    nodeById: Map<string, any>,
    tempFolderIds: Set<string>
  ): boolean {
    let cursor = parentId;
    let guard = 0;
    while (cursor && guard < 20) {
      if (tempFolderIds.has(cursor)) return true;
      cursor = nodeById.get(cursor)?.parentId || null;
      guard++;
    }
    return false;
  }

  private async readFrontmatterTags(file: any): Promise<string[]> {
    const lowerName = String(file.name || '').toLowerCase();
    const isMarkdown =
      lowerName.endsWith('.md') ||
      lowerName.endsWith('.markdown') ||
      file.mimeType === 'text/markdown';
    if (!isMarkdown || !file.storagePath) {
      return [];
    }
    try {
      const buf = await this.storage.getFile(file.storagePath);
      if (!buf) return [];
      const text = buf.toString('utf-8', 0, Math.min(buf.length, 4096));
      return parseKnowledgeFrontmatter(text).tags;
    } catch {
      return [];
    }
  }

  private selectCleanGraphTags(
    digestTopics: string[],
    frontmatterTags: string[],
    cleanedByAi: boolean
  ): string[] {
    const cleanFrontmatter = this.dedupeTags(frontmatterTags).filter((t) =>
      this.isMeaningfulTag(t, true)
    );
    const cleanDigest = this.dedupeTags(digestTopics).filter((t) =>
      this.isMeaningfulTag(t, cleanedByAi)
    );

    if (cleanedByAi) {
      return this.dedupeTags([...cleanFrontmatter, ...cleanDigest]).slice(0, MAX_TAGS_PER_FILE);
    }

    // Heuristic digest keyTopics often contain 2-6 char Chinese regex slices (e.g. "并在", "统一上下文范").
    // Drop 6-char truncated Chinese slices, prioritize FrontMatter + ASCII technical identifiers, and cap total tags.
    const nonTruncatedDigest = cleanDigest.filter(
      (t) => !/^[\u4e00-\u9fa5]{6}$/.test(t)
    );
    const asciiTechnicalTopics = nonTruncatedDigest.filter((t) =>
      /^[A-Za-z0-9][A-Za-z0-9._-]{1,24}$/.test(t)
    );
    if (cleanFrontmatter.length > 0) {
      return this.dedupeTags([
        ...cleanFrontmatter,
        ...asciiTechnicalTopics,
        ...nonTruncatedDigest.slice(0, 3),
      ]).slice(0, MAX_TAGS_PER_FILE);
    }

    // Without AI cleaning or FrontMatter tags, keep at most 5 clean heuristic tags (prefer technical identifiers)
    return this.dedupeTags([...asciiTechnicalTopics, ...nonTruncatedDigest]).slice(0, 5);
  }

  private isMeaningfulTag(raw: string, isCurated: boolean): boolean {
    const tag = raw.trim();
    if (tag.length < 2 || tag.length > 24) return false;
    if (/^[A-Za-z0-9]{2}$/.test(tag) && !ALLOWED_TWO_CHAR_ACRONYMS.has(tag.toLowerCase())) {
      return false;
    }
    if (/[：:，,。？！?!、()（）]/.test(tag)) return false;
    if (NOISE_TAG_SET.has(tag.toLowerCase())) return false;
    if (!isCurated && /[\u4e00-\u9fa5]/.test(tag) && NOISE_TAG_PREFIX_REGEX.test(tag)) {
      return false;
    }
    return true;
  }

  private dedupeTags(rawTags: string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const raw of rawTags) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(trimmed);
    }
    return result;
  }

  private async assertReadAccess(
    workspaceId: string,
    userId: string,
    userRoles: string[]
  ) {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
    });
    if (!workspace) {
      throw new NotFoundException('指定的工作空间不存在');
    }

    const isAdmin = userRoles.includes('admin');
    if (workspace.type === 'personal' && workspace.ownerUserId !== userId && !isAdmin) {
      throw new ForbiddenException('您无权访问此个人工作空间');
    }
    if (workspace.type === 'department' && !isAdmin) {
      const count = workspace.departmentId
        ? await this.prisma.orgMembership.count({
            where: {
              userId,
              departmentId: workspace.departmentId,
              status: 'active',
            },
          })
        : 0;
      if (count <= 0) {
        throw new ForbiddenException('您不属于该部门，无权访问该部门工作空间');
      }
    }
    return workspace;
  }
}
