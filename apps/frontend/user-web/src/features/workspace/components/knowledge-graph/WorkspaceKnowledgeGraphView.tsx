import {
  FolderOutlined,
  FullscreenExitOutlined,
  FullscreenOutlined,
  ReloadOutlined,
  SearchOutlined,
  TagOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Empty,
  Input,
  Segmented,
  Select,
  Spin,
  Switch,
  Tooltip,
  message as antdMessage,
} from 'antd';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from 'react-query';
import {
  workspaceApi,
  type KnowledgeGraphFileNode,
  type WorkspaceNode,
  type WorkspaceSummary,
} from '../../../../api/workspace';
import { useChatStore } from '../../../chat';
import { KnowledgeGraphCanvas } from './KnowledgeGraphCanvas';
import { KnowledgeGraphDetailPanel } from './KnowledgeGraphDetailPanel';
import {
  computeBipartiteForceLayout,
  computeFolderHierarchyLayout,
  filterKnowledgeGraphData,
} from './graphLayout';
import { buildTagReferenceFiles, resolveReferenceChatMode } from './graphReferences';

interface WorkspaceKnowledgeGraphViewProps {
  workspaceId: string;
  workspaceType?: WorkspaceSummary['type'];
  currentFolderId: string | null;
  isReadOnly: boolean;
  onPreviewFile: (node: WorkspaceNode) => void;
  onDownloadFile: (node: WorkspaceNode) => void;
}

export function WorkspaceKnowledgeGraphView({
  workspaceId,
  workspaceType,
  currentFolderId,
  isReadOnly,
  onPreviewFile,
  onDownloadFile,
}: WorkspaceKnowledgeGraphViewProps) {
  const queryClient = useQueryClient();
  const [graphMode, setGraphMode] = useState<'tag' | 'folder'>('tag');
  const [searchQuery, setSearchQuery] = useState('');
  const [folderFilter, setFolderFilter] = useState<string>('all');
  const [showUntagged, setShowUntagged] = useState(true);
  const [minTagCount, setMinTagCount] = useState<number>(2);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [focusNodeId, setFocusNodeId] = useState<string | null>(null);
  const [resetSignal, setResetSignal] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [regeneratingFileId, setRegeneratingFileId] = useState<string | null>(null);

  const {
    data: graphData,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery(
    ['workspace-knowledge-graph', workspaceId, currentFolderId],
    () =>
      workspaceApi.getKnowledgeGraph(workspaceId, {
        parentId: currentFolderId,
      }),
    {
      enabled: Boolean(workspaceId),
      staleTime: 30_000,
    }
  );

  // Reset folder filter & selection when switching workspace or directory
  useEffect(() => {
    setFolderFilter('all');
    setSelectedNodeId(null);
    setFocusNodeId(null);
  }, [workspaceId, currentFolderId]);

  // If the current scope has no shared tags (>= 2), automatically fall back to 1 so the canvas isn't empty
  useEffect(() => {
    if (!graphData) return;
    const hasSharedTag = graphData.tags.some((t) => t.count >= 2);
    setMinTagCount(hasSharedTag ? 2 : 1);
  }, [graphData]);

  const folderOptions = useMemo(() => {
    if (!graphData) return [];
    const paths = Array.from(new Set(graphData.files.map((f) => f.folderPath))).sort((a, b) =>
      a.localeCompare(b, 'zh-CN')
    );
    return [
      { value: 'all', label: `全部子目录 (${graphData.files.length})` },
      ...paths.map((p) => ({ value: p, label: p })),
    ];
  }, [graphData]);

  const filteredData = useMemo(() => {
    if (!graphData) return { files: [], tags: [], edges: [] };
    return filterKnowledgeGraphData(graphData.files, graphData.tags, graphData.edges, {
      folderFilter,
      showUntagged,
      minTagCount,
    });
  }, [graphData, folderFilter, showUntagged, minTagCount]);

  const folderLayout = useMemo(() => {
    if (graphMode !== 'folder' || !graphData) return null;
    const scopedFiles =
      folderFilter === 'all'
        ? graphData.files
        : graphData.files.filter((f) => f.folderPath === folderFilter);
    return computeFolderHierarchyLayout(scopedFiles, graphData.folders || []);
  }, [graphMode, graphData, folderFilter]);

  const positionedNodes = useMemo(
    () =>
      graphMode === 'folder' && folderLayout
        ? folderLayout.nodes
        : computeBipartiteForceLayout(filteredData.files, filteredData.tags, filteredData.edges),
    [graphMode, folderLayout, filteredData]
  );

  const activeEdges = useMemo(
    () => (graphMode === 'folder' && folderLayout ? folderLayout.edges : filteredData.edges),
    [graphMode, folderLayout, filteredData.edges]
  );

  const searchMatchedIds = useMemo(() => {
    const q = searchQuery.trim().replace(/^#+/, '').toLowerCase();
    if (!q) return new Set<string>();
    const matches = new Set<string>();
    for (const node of positionedNodes) {
      if (node.label.toLowerCase().includes(q)) {
        matches.add(node.id);
      }
    }
    return matches;
  }, [positionedNodes, searchQuery]);

  // Focus first search match when query changes
  useEffect(() => {
    if (searchMatchedIds.size > 0) {
      const firstId = Array.from(searchMatchedIds)[0];
      setFocusNodeId(firstId);
    }
  }, [searchMatchedIds]);

  const selectedNode = useMemo(
    () => positionedNodes.find((n) => n.id === selectedNodeId) || null,
    [positionedNodes, selectedNodeId]
  );

  const handleSelectNodeId = useCallback((nodeId: string | null) => {
    setSelectedNodeId(nodeId);
    if (nodeId) {
      setFocusNodeId(nodeId);
    }
  }, []);

  const handleRegenerateTags = useCallback(
    async (fileId: string) => {
      setRegeneratingFileId(fileId);
      try {
        const res = await workspaceApi.regenerateDigest(workspaceId, fileId, { useAi: true });
        if (!res?.digest) {
          void antdMessage.warning('未能从该文件中提取到可用于生成标签的内容');
        } else {
          void antdMessage.success('已重新生成摘要与知识标签');
          await refetch();
          void queryClient.invalidateQueries('workspace-nodes');
        }
      } catch (err: unknown) {
        void antdMessage.error(err instanceof Error ? err.message : '生成标签失败');
      } finally {
        setRegeneratingFileId(null);
      }
    },
    [workspaceId, refetch, queryClient]
  );

  const handleQuoteTagFiles = useCallback(
    (tagLabel: string, files: KnowledgeGraphFileNode[]) => {
      if (files.length === 0) return;
      const resolvedWorkspaceType = workspaceType || graphData?.workspaceType || 'personal';
      const quotedFiles = buildTagReferenceFiles(workspaceId, files, resolvedWorkspaceType);
      const targetMode = resolveReferenceChatMode(resolvedWorkspaceType);
      if (isFullscreen) {
        setIsFullscreen(false);
      }
      useChatStore.getState().openWithReferences({
        files: quotedFiles,
        mode: targetMode,
      });
      void antdMessage.success(`已引用 #${tagLabel} 关联的 ${quotedFiles.length} 篇文档，请开始对话`);
    },
    [graphData?.workspaceType, isFullscreen, workspaceId, workspaceType]
  );

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: isFullscreen ? '100vh' : 'calc(100vh - 220px)',
        minHeight: 520,
        position: isFullscreen ? 'fixed' : 'relative',
        inset: isFullscreen ? 0 : undefined,
        zIndex: isFullscreen ? 1050 : undefined,
        background: 'var(--bg-primary, #0f172a)',
        borderRadius: isFullscreen ? 0 : 12,
        border: '1px solid var(--border-color, rgba(255,255,255,0.08))',
        overflow: 'hidden',
      }}
    >
      {/* Graph Toolbar */}
      <div
        style={{
          padding: '8px 12px',
          borderBottom: '1px solid var(--border-color, rgba(255,255,255,0.08))',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'nowrap',
          gap: 8,
          overflowX: 'auto',
          background: 'var(--bg-surface, rgba(17, 24, 39, 0.78))',
          backdropFilter: 'blur(8px)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'nowrap',
            gap: 6,
            flex: '1 1 auto',
            minWidth: 0,
          }}
        >
          <Segmented
            size="small"
            value={graphMode}
            onChange={(val) => {
              setGraphMode(val as 'tag' | 'folder');
              setSelectedNodeId(null);
            }}
            options={[
              { value: 'tag', label: '标签', icon: <TagOutlined /> },
              { value: 'folder', label: '目录', icon: <FolderOutlined /> },
            ]}
          />
          <Input
            allowClear
            size="small"
            prefix={<SearchOutlined style={{ color: 'var(--text-secondary)' }} />}
            placeholder={graphMode === 'folder' ? '搜索目录/文件' : '搜索文件/#标签'}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            style={{ width: 148, flexShrink: 0 }}
          />
          <Select
            size="small"
            value={folderFilter}
            onChange={setFolderFilter}
            options={folderOptions}
            popupMatchSelectWidth={false}
            style={{ width: 132, flexShrink: 0 }}
          />
          {graphMode === 'tag' && (
            <>
              <Select
                size="small"
                value={minTagCount}
                onChange={setMinTagCount}
                popupMatchSelectWidth={false}
                style={{ width: 106, flexShrink: 0 }}
                options={[
                  { value: 1, label: '全部标签' },
                  { value: 2, label: '共享 ≥2' },
                  { value: 3, label: '高频 ≥3' },
                ]}
              />
              <Tooltip title="是否在图谱中显示尚未提取任何标签的孤立文件">
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    height: 24,
                    padding: '0 7px',
                    borderRadius: 6,
                    border: '1px solid var(--border-color, rgba(255,255,255,0.1))',
                    background: 'rgba(255, 255, 255, 0.03)',
                    fontSize: 12,
                    color: 'var(--text-secondary)',
                    cursor: 'pointer',
                    userSelect: 'none',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  <Switch size="small" checked={showUntagged} onChange={setShowUntagged} />
                  未靶标
                </label>
              </Tooltip>
            </>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            marginLeft: 'auto',
            flexShrink: 0,
          }}
        >
          {graphData && (
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                height: 24,
                padding: '0 8px',
                borderRadius: 6,
                border: '1px solid var(--border-color, rgba(255,255,255,0.08))',
                background: 'rgba(15, 23, 42, 0.45)',
                fontSize: 12,
                whiteSpace: 'nowrap',
              }}
            >
              <span style={{ color: '#60a5fa', fontWeight: 500 }}>
                {filteredData.files.length} 文档
              </span>
              <span style={{ color: 'rgba(255,255,255,0.2)' }}>·</span>
              <span style={{ color: '#c084fc', fontWeight: 500 }}>
                {filteredData.tags.length} 标签
              </span>
              <span style={{ color: 'rgba(255,255,255,0.2)' }}>·</span>
              <span style={{ color: 'var(--text-secondary)' }}>
                {filteredData.edges.length} 关联
              </span>
            </div>
          )}
          <Tooltip title="重置视角与节点位置">
            <Button
              size="small"
              icon={<ReloadOutlined />}
              onClick={() => setResetSignal((s) => s + 1)}
              aria-label="重置视角"
            />
          </Tooltip>
          <Tooltip title={isFullscreen ? '退出全屏' : '全屏'}>
            <Button
              size="small"
              icon={isFullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
              onClick={() => setIsFullscreen((f) => !f)}
              aria-label={isFullscreen ? '退出全屏' : '全屏'}
            />
          </Tooltip>
        </div>
      </div>

      {graphData?.stats.truncated && (
        <Alert
          type="info"
          showIcon
          banner
          message={`当前目录共 ${graphData.stats.totalFiles} 份文档、${graphData.stats.totalTags} 个标签，为保证流畅已优先展示最近更新的 ${graphData.stats.renderedFiles} 份文档与高频 ${graphData.stats.renderedTags} 个标签；可进入具体子目录聚焦查看。`}
        />
      )}

      {/* Main Content */}
      <div style={{ flex: 1, display: 'flex', minHeight: 0, position: 'relative' }}>
        {isLoading ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Spin tip="正在构建知识关系图谱..." />
          </div>
        ) : isError ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: 12 }}>
            <Empty description={`图谱加载失败：${error instanceof Error ? error.message : '请稍后重试'}`} />
            <Button type="primary" size="small" onClick={() => void refetch()}>
              重新加载
            </Button>
          </div>
        ) : positionedNodes.length === 0 ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Empty
              description={
                graphData && graphData.files.length > 0
                  ? '当前筛选条件下暂无匹配节点，可尝试放宽标签频次或开启「显示未打标文件」'
                  : '当前目录下暂无可构建关系图的文件'
              }
            />
          </div>
        ) : (
          <>
            <KnowledgeGraphCanvas
              nodes={positionedNodes}
              edges={activeEdges}
              selectedNodeId={selectedNodeId}
              searchMatchedIds={searchMatchedIds}
              focusNodeId={focusNodeId}
              resetSignal={resetSignal}
              onSelectNode={handleSelectNodeId}
            />
            <KnowledgeGraphDetailPanel
              workspaceId={workspaceId}
              selectedNode={selectedNode}
              allFiles={graphMode === 'folder' ? (graphData?.files || []) : filteredData.files}
              visibleTagIds={new Set(filteredData.tags.map((t) => t.id))}
              isReadOnly={isReadOnly}
              regeneratingFileId={regeneratingFileId}
              onClose={() => setSelectedNodeId(null)}
              onSelectNodeId={handleSelectNodeId}
              onPreviewFile={onPreviewFile}
              onDownloadFile={onDownloadFile}
              onRegenerateTags={handleRegenerateTags}
              onQuoteTagFiles={handleQuoteTagFiles}
            />
          </>
        )}
      </div>
    </div>
  );
}
