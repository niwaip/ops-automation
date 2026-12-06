import { ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import { WORKBENCH_PRISMA, WorkbenchPrismaPort } from '../ports';
import type {
  ContentMatchSnippet,
  ContentSearchResultDto,
  MyWorkspacesResponseDto,
  WorkspaceNodeDto,
  WorkspaceScopeType,
} from './dto/workspace.dto';
import { WorkspaceContentIndexerService } from './workspace-content-indexer.service';
import {
  buildQueryTokenProfile,
  evaluateDocumentRelevance,
  extractMetadataMatchSnippets,
  scoreCandidateNode,
} from './workspace-search-relevance.helper';

export interface WorkspaceSearchFilesOptions {
  workspaceId?: string;
  workspaceType?: WorkspaceScopeType;
}

export interface WorkspaceSearchContentOptions {
  workspaceId?: string;
  workspaceType?: WorkspaceScopeType;
  folderId?: string;
  includePreview?: boolean;
}

const SEARCH_CONFIG = {
  fileSearchLimit: 20,
  minContentQueryLength: 2,
  nameMatchLimit: 100,
  metadataMatchLimit: 100,
  maxMetadataSearchTerms: 5,
  recentScanLimits: {
    deepExactScan: 500,
    withStrongMatches: 60,
    withCoreEntities: 200,
    default: 80,
  },
  batchConcurrency: 12,
  maxAdmittedResults: 30,
  maxMatchesPerPrimaryQuery: 3,
  maxMatchesPerSubToken: 2,
  maxMergedSubMatches: 8,
  fullTextPreviewMaxChars: 8000,
  tempFolderKeywords: ['temp', '临时'],
  ignoredBinaryExts: new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.svg', '.ico',
    '.zip', '.tar', '.gz', '.7z', '.rar', '.bz2',
    '.mp4', '.avi', '.mov', '.wmv', '.mkv', '.mp3', '.wav', '.flac',
    '.exe', '.dll', '.bin', '.iso', '.dmg', '.pkg', '.apk',
    '.woff', '.woff2', '.ttf', '.eot',
    '.xls', '.doc', '.pptx', '.ppt',
  ]),
} as const;

@Injectable()
export class WorkspaceSearchService {
  private readonly logger = new Logger(WorkspaceSearchService.name);

  constructor(
    @Inject(WORKBENCH_PRISMA) private readonly prisma: WorkbenchPrismaPort,
    private readonly contentIndexer: WorkspaceContentIndexerService
  ) {}

  /**
   * 跨可见空间快速模糊搜索文件（供聊天框 # 选文件使用）
   * 支持按 workspaceId / workspaceType 在数据库层直接过滤，避免全局截断丢弃目标空间文件
   */
  public async searchFiles(
    spaces: MyWorkspacesResponseDto,
    query?: string,
    options?: WorkspaceSearchFilesOptions
  ): Promise<WorkspaceNodeDto[]> {
    const targetWorkspaceIds = this.resolveTargetWorkspaceIds(spaces, {
      workspaceId: options?.workspaceId,
      workspaceType: options?.workspaceType,
      isAdmin: false,
      strictOwnershipCheck: false,
    });
    if (targetWorkspaceIds.length === 0) {
      return [];
    }

    const q = (query || '').trim();
    const nodes = await this.prisma.workspaceNode.findMany({
      where: {
        workspaceId: { in: targetWorkspaceIds },
        type: 'file',
        name: q ? { contains: q, mode: 'insensitive' } : undefined,
      },
      include: {
        workspace: true,
      },
      take: SEARCH_CONFIG.fileSearchLimit,
      orderBy: { updatedAt: 'desc' },
    });

    return nodes.map((node) => ({
      ...this.toNodeDto(node),
      workspaceType: node.workspace.type,
      workspaceName: node.workspace.name,
    }));
  }

  /**
   * 基于纯文本与伴生缓存的全文关键词检索（Grep / Content Search）
   * 单文件仅读取一次文本并复用内存缓存，热路径禁止同步解析大二进制文档
   */
  public async searchContent(
    spaces: MyWorkspacesResponseDto,
    query: string,
    userRoles: string[] = [],
    options?: WorkspaceSearchContentOptions
  ): Promise<ContentSearchResultDto[]> {
    const startedAt = Date.now();
    const q = (query || '').trim();
    if (!q || q.length < SEARCH_CONFIG.minContentQueryLength) {
      return [];
    }

    const isAdmin = userRoles.includes('admin');
    const includePreview = options?.includePreview !== false;
    const targetWorkspaceIds = this.resolveTargetWorkspaceIds(spaces, {
      workspaceId: options?.workspaceId,
      workspaceType: options?.workspaceType,
      isAdmin,
      strictOwnershipCheck: true,
    });
    if (targetWorkspaceIds.length === 0) {
      return [];
    }

    // 目录作用域收敛与临时文件隔离
    let scopedFileNodeIds: string[] | undefined = undefined;
    const excludedFileNodeIds: string[] = [];

    if (options?.folderId) {
      const targetWorkspaceId = options.workspaceId || targetWorkspaceIds[0];
      const descendants = await this.getAllDescendantNodeMeta(targetWorkspaceId, [options.folderId]);
      scopedFileNodeIds = descendants.filter((d) => d.type === 'file').map((d) => d.id);
      if (scopedFileNodeIds.length === 0) {
        return [];
      }
    } else {
      const tempFolders = await this.prisma.workspaceNode.findMany({
        where: {
          workspaceId: { in: targetWorkspaceIds },
          parentId: null,
          type: 'folder',
          OR: SEARCH_CONFIG.tempFolderKeywords.map((kw) => ({
            name: { contains: kw, mode: 'insensitive' as const },
          })),
        },
        select: { id: true, workspaceId: true },
      });
      if (tempFolders.length > 0) {
        const descendantLists = await Promise.all(
          tempFolders.map((tf) => this.getAllDescendantNodeMeta(tf.workspaceId, [tf.id]))
        );
        for (const list of descendantLists) {
          for (const td of list) {
            if (td.type === 'file') excludedFileNodeIds.push(td.id);
          }
        }
      }
    }

    const nodeScopeFilter: any = {};
    if (scopedFileNodeIds) {
      nodeScopeFilter.id = { in: scopedFileNodeIds };
    } else if (excludedFileNodeIds.length > 0) {
      nodeScopeFilter.id = { notIn: excludedFileNodeIds };
    }

    const cleanQ = q.replace(/^#+/, '').trim() || q;
    const tokenProfile = buildQueryTokenProfile(cleanQ);
    const rawTokens = tokenProfile.hasCoreEntities ? tokenProfile.coreEntities : tokenProfile.tokens;
    const searchTokens = Array.from(new Set([cleanQ, ...rawTokens])).filter(
      (t) => t.length >= SEARCH_CONFIG.minContentQueryLength
    );

    // 1 & 2. 并发执行文件名匹配与元数据摘要匹配
    const [matchedNodes, metadataMatchedNodes] = await Promise.all([
      this.prisma.workspaceNode.findMany({
        where: {
          workspaceId: { in: targetWorkspaceIds },
          type: 'file',
          storagePath: { not: null },
          ...nodeScopeFilter,
          OR: [
            { name: { contains: cleanQ, mode: 'insensitive' } },
            ...searchTokens.map((token) => ({
              name: { contains: token, mode: 'insensitive' as const },
            })),
          ],
        },
        include: { workspace: true },
        orderBy: { updatedAt: 'desc' },
        take: SEARCH_CONFIG.nameMatchLimit,
      }),
      this.findMetadataMatchedNodes(
        targetWorkspaceIds,
        cleanQ,
        searchTokens,
        scopedFileNodeIds,
        excludedFileNodeIds
      ),
    ]);

    // 3. 补充最近更新文件候选（若已从元数据/标题获取充分候选，收敛扫描窗口）
    const hasStrongMatches = matchedNodes.length > 0 || metadataMatchedNodes.length > 0;
    const isDeepExactScan = tokenProfile.exactIdentifiers.length > 0 && !hasStrongMatches;
    const recentTakeLimit = isDeepExactScan
      ? SEARCH_CONFIG.recentScanLimits.deepExactScan
      : hasStrongMatches
      ? SEARCH_CONFIG.recentScanLimits.withStrongMatches
      : tokenProfile.exactIdentifiers.length > 0 || tokenProfile.hasCoreEntities
      ? SEARCH_CONFIG.recentScanLimits.withCoreEntities
      : SEARCH_CONFIG.recentScanLimits.default;

    const recentNodes = await this.prisma.workspaceNode.findMany({
      where: {
        workspaceId: { in: targetWorkspaceIds },
        type: 'file',
        storagePath: { not: null },
        ...nodeScopeFilter,
      },
      include: { workspace: true },
      orderBy: { updatedAt: 'desc' },
      take: recentTakeLimit,
    });

    const candidateMap = new Map<string, (typeof recentNodes)[0]>();
    for (const node of matchedNodes) candidateMap.set(node.id, node);
    for (const node of metadataMatchedNodes) {
      if (!candidateMap.has(node.id)) candidateMap.set(node.id, node);
    }
    for (const node of recentNodes) {
      if (!candidateMap.has(node.id)) candidateMap.set(node.id, node);
    }

    const scoreNode = (node: (typeof recentNodes)[0]): number =>
      scoreCandidateNode(node, tokenProfile);

    const nodes = Array.from(candidateMap.values())
      .filter((node) => {
        const ext = node.name.toLowerCase().slice(node.name.lastIndexOf('.'));
        if (SEARCH_CONFIG.ignoredBinaryExts.has(ext)) {
          const digest = (node as any).digestJson as
            | { summary?: string; cleanedContent?: string }
            | undefined;
          return Boolean(digest?.summary || digest?.cleanedContent);
        }
        return true;
      })
      .sort((a, b) => scoreNode(b) - scoreNode(a));

    const seenNodeIds = new Set<string>();
    const seenFileIdentities = new Set<string>();
    const admittedCandidates: Array<{ item: ContentSearchResultDto; relevanceScore: number }> = [];

    for (let i = 0; i < nodes.length; i += SEARCH_CONFIG.batchConcurrency) {
      if (admittedCandidates.length >= SEARCH_CONFIG.maxAdmittedResults) {
        break;
      }
      const batch = nodes.slice(i, i + SEARCH_CONFIG.batchConcurrency);
      await Promise.all(
        batch.map(async (node) => {
          if (!node.storagePath) return;
          if (seenNodeIds.has(node.id)) return;
          const fileIdentity = `${node.workspaceId}:${node.parentId || 'root'}:${node.name
            .trim()
            .toLowerCase()}`;
          if (seenFileIdentities.has(fileIdentity)) return;
          seenNodeIds.add(node.id);
          seenFileIdentities.add(fileIdentity);

          // 每个候选文件在单次检索中仅读取一次文本，热路径禁止同步解析未缓存的大二进制文档
          const extractedText = await this.contentIndexer.getExtractedText(
            node.storagePath,
            node.name,
            node.mimeType,
            { allowSyncBinaryExtract: false }
          );

          let matches: Array<ContentMatchSnippet> = extractedText
            ? this.contentIndexer
                .grepText(extractedText, cleanQ, SEARCH_CONFIG.maxMatchesPerPrimaryQuery)
                .map((m) => ({ ...m, sourceKind: 'physical_line' as const }))
            : [];

          if (matches.length === 0 && extractedText && searchTokens.length > 0) {
            const seenLines = new Set<number>();
            for (const token of searchTokens) {
              if (token === cleanQ) continue;
              const subMatches = this.contentIndexer.grepText(
                extractedText,
                token,
                SEARCH_CONFIG.maxMatchesPerSubToken
              );
              for (const m of subMatches) {
                if (!seenLines.has(m.line)) {
                  seenLines.add(m.line);
                  matches.push({ ...m, sourceKind: 'physical_line' as const });
                }
              }
              if (matches.length >= SEARCH_CONFIG.maxMergedSubMatches) break;
            }
          }

          if (matches.length === 0) {
            matches = extractMetadataMatchSnippets({
              digestJson: (node as any).digestJson,
              searchTokens,
              rawQuery: cleanQ,
            });
          }

          if (
            matches.length === 0 &&
            extractedText &&
            searchTokens.some((t) => node.name.toLowerCase().includes(t.toLowerCase()))
          ) {
            matches = extractedText
              .split(/\r?\n/)
              .filter((l) => l.trim().length > 0)
              .slice(0, SEARCH_CONFIG.maxMatchesPerPrimaryQuery)
              .map((line, idx) => ({
                line: idx + 1,
                snippet: line.slice(0, 140),
                sourceKind: 'physical_line' as const,
              }));
          }

          if (matches.length > 0) {
            const relevanceEval = evaluateDocumentRelevance({
              nodeName: node.name,
              digestSummary: (node as any).digestJson?.summary,
              digestJson: (node as any).digestJson,
              profile: tokenProfile,
              contentMatches: matches,
              baseScore: scoreNode(node),
            });

            if (!relevanceEval.admitted) {
              return;
            }

            const fullTextPreview =
              includePreview &&
              extractedText &&
              extractedText.length <= SEARCH_CONFIG.fullTextPreviewMaxChars
                ? extractedText
                : undefined;

            admittedCandidates.push({
              item: {
                ...this.toNodeDto(node),
                workspaceType: node.workspace.type,
                workspaceName: node.workspace.name,
                matches,
                fullTextPreview,
                physicalVerified: relevanceEval.physicalVerified,
              },
              relevanceScore: relevanceEval.totalScore,
            });
          }
        })
      );
    }

    admittedCandidates.sort((a, b) => b.relevanceScore - a.relevanceScore);
    const results = admittedCandidates
      .slice(0, SEARCH_CONFIG.maxAdmittedResults)
      .map((c) => c.item);

    this.logger.log(
      `[Zero-Vector Retrieval] query="${q}" engine=physical_grep_metadata scope=${
        options?.workspaceType || (options?.workspaceId ? 'single' : 'all')
      } includePreview=${includePreview} candidates=${nodes.length} admitted=${
        results.length
      } durationMs=${Date.now() - startedAt}`
    );
    return results;
  }

  private resolveTargetWorkspaceIds(
    spaces: MyWorkspacesResponseDto,
    params: {
      workspaceId?: string;
      workspaceType?: WorkspaceScopeType;
      isAdmin: boolean;
      strictOwnershipCheck: boolean;
    }
  ): string[] {
    const additionalDeptWorkspaceIds = ((spaces as any).departments || [])
      .map((d: any) => d.workspaceId || d.id)
      .filter(Boolean) as string[];

    const visibleWorkspaceIds = Array.from(
      new Set(
        [
          spaces.personal?.id,
          spaces.company?.id,
          spaces.department?.id,
          spaces.process?.id,
          ...additionalDeptWorkspaceIds,
        ].filter(Boolean) as string[]
      )
    );

    if (params.workspaceId) {
      if (!visibleWorkspaceIds.includes(params.workspaceId) && !params.isAdmin) {
        if (params.strictOwnershipCheck) {
          throw new ForbiddenException('您无权检索指定工作空间的内容');
        }
        return [];
      }
      return [params.workspaceId];
    }

    if (params.workspaceType) {
      switch (params.workspaceType) {
        case 'personal':
          return spaces.personal?.id ? [spaces.personal.id] : [];
        case 'company':
          return spaces.company?.id ? [spaces.company.id] : [];
        case 'process':
          return spaces.process?.id ? [spaces.process.id] : [];
        case 'department':
          return Array.from(
            new Set([spaces.department?.id, ...additionalDeptWorkspaceIds].filter(Boolean) as string[])
          );
        default:
          return visibleWorkspaceIds;
      }
    }

    return visibleWorkspaceIds;
  }

  private async findMetadataMatchedNodes(
    targetWorkspaceIds: string[],
    cleanQ: string,
    searchTokens: string[],
    scopedFileNodeIds?: string[],
    excludedFileNodeIds: string[] = []
  ): Promise<any[]> {
    try {
      const searchTerms = Array.from(new Set([cleanQ, ...searchTokens])).slice(
        0,
        SEARCH_CONFIG.maxMetadataSearchTerms
      );
      if (searchTerms.length === 0) return [];
      const orConditions = searchTerms
        .map((_, idx) => `digest_json::text ILIKE $${idx + 2}`)
        .join(' OR ');
      const rawRows = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id FROM workspace_nodes WHERE workspace_id = ANY($1::uuid[]) AND type = 'file' AND storage_path IS NOT NULL AND (${orConditions}) ORDER BY updated_at DESC LIMIT ${SEARCH_CONFIG.metadataMatchLimit}`,
        targetWorkspaceIds,
        ...searchTerms.map((t) => `%${t}%`)
      );
      if (rawRows.length === 0) return [];

      let metadataMatchedNodes = await this.prisma.workspaceNode.findMany({
        where: { id: { in: rawRows.map((r) => r.id) } },
        include: { workspace: true },
      });
      if (scopedFileNodeIds) {
        const allowedSet = new Set(scopedFileNodeIds);
        metadataMatchedNodes = metadataMatchedNodes.filter((n) => allowedSet.has(n.id));
      } else if (excludedFileNodeIds.length > 0) {
        const excludeSet = new Set(excludedFileNodeIds);
        metadataMatchedNodes = metadataMatchedNodes.filter((n) => !excludeSet.has(n.id));
      }
      return metadataMatchedNodes;
    } catch (err: any) {
      this.logger.warn(`Metadata full-text search fallback: ${err.message}`);
      return [];
    }
  }

  private async getAllDescendantNodeMeta(
    workspaceId: string,
    parentIds: string[]
  ): Promise<Array<{ id: string; type: string }>> {
    if (!parentIds.length) return [];
    const children = await this.prisma.workspaceNode.findMany({
      where: {
        workspaceId,
        parentId: { in: parentIds },
      },
      select: { id: true, type: true },
    });
    if (!children.length) return [];
    const folderIds = children.filter((c) => c.type === 'folder').map((c) => c.id);
    const subDescendants = await this.getAllDescendantNodeMeta(workspaceId, folderIds);
    return [...children, ...subDescendants];
  }

  private toNodeDto(node: any): WorkspaceNodeDto {
    return {
      id: node.id,
      workspaceId: node.workspaceId,
      parentId: node.parentId,
      name: node.name,
      type: node.type,
      fileSize: node.fileSize.toString(),
      mimeType: node.mimeType,
      storagePath: node.storagePath,
      digest: node.digestJson || null,
      createdBy: node.createdBy,
      createdAt: node.createdAt.toISOString(),
      updatedAt: node.updatedAt.toISOString(),
    };
  }
}
