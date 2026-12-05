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

export interface WorkspaceKnowledgeGraphResponse {
  workspaceId: string;
  rootFolderId: string | null;
  files: KnowledgeGraphFileNode[];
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
    await this.assertReadAccess(workspaceId, userId, userRoles);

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
        const digestTopics = Array.isArray(digest?.keyTopics)
          ? digest!.keyTopics.map((t: any) => String(t).trim()).filter(Boolean)
          : [];
        const frontmatterTags = await this.readFrontmatterTags(file);
        const mergedTags = this.dedupeTags([...digestTopics, ...frontmatterTags]);
        const parentFolder = file.parentId ? nodeById.get(file.parentId) : null;

        return {
          id: file.id,
          name: file.name,
          parentId: file.parentId || null,
          folderName: parentFolder?.name || '根目录',
          folderPath: buildFolderPath(file.parentId || null),
          fileSize: String(file.fileSize ?? 0),
          mimeType: file.mimeType || null,
          updatedAt: new Date(file.updatedAt).toISOString(),
          summary: typeof digest?.summary === 'string' ? digest.summary : null,
          tags: mergedTags,
          hasDigest: Boolean(digest),
          cleanedByAi: Boolean(digest?.cleanedByAi),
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

    return {
      workspaceId,
      rootFolderId,
      files: enrichedFiles,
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
