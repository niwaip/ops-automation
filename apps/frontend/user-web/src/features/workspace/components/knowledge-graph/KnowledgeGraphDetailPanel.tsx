import {
  CloseOutlined,
  DownloadOutlined,
  EyeOutlined,
  FileTextOutlined,
  FolderOutlined,
  LinkOutlined,
  MessageOutlined,
  ThunderboltOutlined,
  TagOutlined,
} from '@ant-design/icons';
import { Button, Empty, Space, Tag, Tooltip, Typography } from 'antd';
import type {
  KnowledgeGraphFileNode,
  WorkspaceNode,
} from '../../../../api/workspace';
import { formatBytes, resolveFileTypeLabel } from '../../utils/workspaceFormatters';
import { findRelatedFiles, type PositionedGraphNode } from './graphLayout';

const { Text, Paragraph } = Typography;

interface KnowledgeGraphDetailPanelProps {
  workspaceId: string;
  selectedNode: PositionedGraphNode | null;
  allFiles: KnowledgeGraphFileNode[];
  visibleTagIds?: Set<string>;
  isReadOnly: boolean;
  regeneratingFileId: string | null;
  onClose: () => void;
  onSelectNodeId: (nodeId: string) => void;
  onPreviewFile: (node: WorkspaceNode) => void;
  onDownloadFile: (node: WorkspaceNode) => void;
  onRegenerateTags: (fileId: string) => void;
  onQuoteTagFiles?: (tagLabel: string, files: KnowledgeGraphFileNode[]) => void;
}

function toWorkspaceNode(workspaceId: string, file: KnowledgeGraphFileNode): WorkspaceNode {
  return {
    id: file.id,
    workspaceId,
    parentId: file.parentId,
    name: file.name,
    type: 'file',
    fileSize: file.fileSize,
    mimeType: file.mimeType,
    createdBy: '',
    createdAt: file.updatedAt,
    updatedAt: file.updatedAt,
  };
}

export function KnowledgeGraphDetailPanel({
  workspaceId,
  selectedNode,
  allFiles,
  visibleTagIds,
  isReadOnly,
  regeneratingFileId,
  onClose,
  onSelectNodeId,
  onPreviewFile,
  onDownloadFile,
  onRegenerateTags,
  onQuoteTagFiles,
}: KnowledgeGraphDetailPanelProps) {
  if (!selectedNode) return null;

  if (selectedNode.kind === 'file' && selectedNode.file) {
    const file = selectedNode.file;
    const relatedFiles = findRelatedFiles(file, allFiles);
    const isRegenerating = regeneratingFileId === file.id;

    return (
      <aside
        style={{
          width: 340,
          flexShrink: 0,
          borderLeft: '1px solid var(--border-color, rgba(255,255,255,0.08))',
          background: 'var(--bg-surface, rgba(17, 24, 39, 0.72))',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            padding: '12px 14px',
            borderBottom: '1px solid var(--border-color, rgba(255,255,255,0.08))',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <FileTextOutlined style={{ color: '#60a5fa', flexShrink: 0 }} />
            <Text strong ellipsis={{ tooltip: file.name }} style={{ fontSize: 13.5 }}>
              {file.name}
            </Text>
          </div>
          <Button type="text" size="small" icon={<CloseOutlined />} onClick={onClose} />
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
            <Tag bordered={false} color="blue">
              {resolveFileTypeLabel(file.name, file.mimeType)}
            </Tag>
            <Text type="secondary" style={{ fontSize: 12 }}>
              {formatBytes(file.fileSize)}
            </Text>
            <Text type="secondary" style={{ fontSize: 12 }}>
              · {new Date(file.updatedAt).toLocaleString()}
            </Text>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
            <FolderOutlined />
            <span style={{ wordBreak: 'break-all' }}>{file.folderPath}</span>
          </div>

          <Space wrap size={8}>
            <Button
              type="primary"
              size="small"
              icon={<EyeOutlined />}
              onClick={() => onPreviewFile(toWorkspaceNode(workspaceId, file))}
            >
              快速预览
            </Button>
            <Button
              size="small"
              icon={<DownloadOutlined />}
              onClick={() => onDownloadFile(toWorkspaceNode(workspaceId, file))}
            >
              下载
            </Button>
            {!isReadOnly && (
              <Button
                size="small"
                icon={<ThunderboltOutlined />}
                loading={isRegenerating}
                onClick={() => onRegenerateTags(file.id)}
              >
                {file.tags.length === 0 ? 'AI 生成标签' : '刷新标签'}
              </Button>
            )}
          </Space>

          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6, color: 'var(--text-secondary)' }}>
              内容摘要
            </div>
            {file.summary ? (
              <Paragraph style={{ fontSize: 12.5, marginBottom: 0, lineHeight: 1.6 }}>
                {file.summary}
              </Paragraph>
            ) : (
              <Text type="secondary" style={{ fontSize: 12 }}>
                暂无摘要信息，可点击「AI 生成标签」自动提炼摘要与主题标签。
              </Text>
            )}
          </div>

          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6, color: 'var(--text-secondary)' }}>
              关联标签 ({file.tags.length})
            </div>
            {file.tags.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {file.tags.map((tag) => {
                  const tagId = `tag:${tag.toLowerCase()}`;
                  const isVisibleInGraph = Boolean(visibleTagIds?.has(tagId));
                  return (
                    <Tag
                      key={tag}
                      color="purple"
                      bordered={false}
                      style={{ cursor: isVisibleInGraph ? 'pointer' : 'default', margin: 0 }}
                      onClick={() => {
                        if (isVisibleInGraph) onSelectNodeId(tagId);
                      }}
                    >
                      #{tag}
                    </Tag>
                  );
                })}
              </div>
            ) : (
              <Text type="secondary" style={{ fontSize: 12 }}>
                当前文件尚未提取标签
              </Text>
            )}
          </div>

          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8, color: 'var(--text-secondary)' }}>
              <LinkOutlined style={{ marginRight: 4 }} />
              同标签关联文档 ({relatedFiles.length})
            </div>
            {relatedFiles.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {relatedFiles.map(({ file: rel, sharedTags }) => (
                  <div
                    key={rel.id}
                    style={{
                      padding: '8px 10px',
                      borderRadius: 8,
                      border: '1px solid var(--border-color, rgba(255,255,255,0.08))',
                      background: 'rgba(255,255,255,0.02)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <Text
                        ellipsis={{ tooltip: rel.name }}
                        style={{ fontSize: 12.5, fontWeight: 500, cursor: 'pointer' }}
                        onClick={() => onSelectNodeId(rel.id)}
                      >
                        {rel.name}
                      </Text>
                      <Tooltip title="快速预览">
                        <Button
                          type="text"
                          size="small"
                          icon={<EyeOutlined />}
                          onClick={() => onPreviewFile(toWorkspaceNode(workspaceId, rel))}
                        />
                      </Tooltip>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                      {sharedTags.map((st) => (
                        <Tag key={st} color="cyan" bordered={false} style={{ fontSize: 11, margin: 0 }}>
                          #{st}
                        </Tag>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <Text type="secondary" style={{ fontSize: 12 }}>
                暂无共享相同标签的关联文档
              </Text>
            )}
          </div>
        </div>
      </aside>
    );
  }

  // Folder node selected
  if (selectedNode.kind === 'folder' && selectedNode.folder) {
    const folder = selectedNode.folder;
    const folderFiles = allFiles.filter((f) => (f.parentId || 'folder:root') === folder.id);
    return (
      <aside
        style={{
          width: 340,
          flexShrink: 0,
          borderLeft: '1px solid var(--border-color, rgba(255,255,255,0.08))',
          background: 'var(--bg-surface, rgba(17, 24, 39, 0.72))',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            padding: '12px 14px',
            borderBottom: '1px solid var(--border-color, rgba(255,255,255,0.08))',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <FolderOutlined style={{ color: '#fbbf24', flexShrink: 0 }} />
            <Text strong ellipsis={{ tooltip: folder.name }} style={{ fontSize: 13.5 }}>
              {folder.name}
            </Text>
            <Tag color="gold" bordered={false} style={{ margin: 0 }}>
              {folderFiles.length} 份
            </Tag>
          </div>
          <Button type="text" size="small" icon={<CloseOutlined />} onClick={onClose} />
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            路径：{folder.folderPath}
          </Text>
          {folderFiles.length > 0 ? (
            folderFiles.map((file) => (
              <div
                key={file.id}
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border-color, rgba(255,255,255,0.08))',
                  background: 'rgba(255,255,255,0.02)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                  <Text
                    strong
                    ellipsis={{ tooltip: file.name }}
                    style={{ fontSize: 13, cursor: 'pointer' }}
                    onClick={() => onSelectNodeId(file.id)}
                  >
                    {file.name}
                  </Text>
                  <Space size={2}>
                    <Tooltip title="快速预览">
                      <Button
                        type="text"
                        size="small"
                        icon={<EyeOutlined />}
                        onClick={() => onPreviewFile(toWorkspaceNode(workspaceId, file))}
                      />
                    </Tooltip>
                    <Tooltip title="下载">
                      <Button
                        type="text"
                        size="small"
                        icon={<DownloadOutlined />}
                        onClick={() => onDownloadFile(toWorkspaceNode(workspaceId, file))}
                      />
                    </Tooltip>
                  </Space>
                </div>
                {file.summary && (
                  <Text type="secondary" style={{ fontSize: 12, lineHeight: 1.5 }}>
                    {file.summary.slice(0, 100)}
                    {file.summary.length > 100 ? '...' : ''}
                  </Text>
                )}
              </div>
            ))
          ) : (
            <Empty description="该目录下暂无直接文件" image={Empty.PRESENTED_IMAGE_SIMPLE} />
          )}
        </div>
      </aside>
    );
  }

  // Tag node selected
  const tagNode = selectedNode.tag;
  if (!tagNode) return null;
  const tagKey = tagNode.label.toLowerCase();
  const connectedFiles = allFiles.filter((f) =>
    f.tags.some((t) => t.toLowerCase() === tagKey)
  );

  return (
    <aside
      style={{
        width: 340,
        flexShrink: 0,
        borderLeft: '1px solid var(--border-color, rgba(255,255,255,0.08))',
        background: 'var(--bg-surface, rgba(17, 24, 39, 0.72))',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          padding: '12px 14px',
          borderBottom: '1px solid var(--border-color, rgba(255,255,255,0.08))',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <TagOutlined style={{ color: '#a78bfa', flexShrink: 0 }} />
          <Text strong ellipsis style={{ fontSize: 13.5 }}>
            #{tagNode.label}
          </Text>
          <Tag color="purple" bordered={false} style={{ margin: 0, flexShrink: 0 }}>
            {connectedFiles.length} 篇
          </Tag>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          {onQuoteTagFiles && (
            <Tooltip title={`将 #${tagNode.label} 关联的 ${connectedFiles.length} 篇文档作为引用，新建 AI 对话`}>
              <Button
                type="primary"
                ghost
                size="small"
                icon={<MessageOutlined />}
                disabled={connectedFiles.length === 0}
                onClick={() => onQuoteTagFiles(tagNode.label, connectedFiles)}
              >
                引用
              </Button>
            </Tooltip>
          )}
          <Button type="text" size="small" icon={<CloseOutlined />} onClick={onClose} />
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
        {connectedFiles.length > 0 ? (
          connectedFiles.map((file) => (
            <div
              key={file.id}
              style={{
                padding: '10px 12px',
                borderRadius: 8,
                border: '1px solid var(--border-color, rgba(255,255,255,0.08))',
                background: 'rgba(255,255,255,0.02)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <Text
                  strong
                  ellipsis={{ tooltip: file.name }}
                  style={{ fontSize: 13, cursor: 'pointer' }}
                  onClick={() => onSelectNodeId(file.id)}
                >
                  {file.name}
                </Text>
                <Space size={2}>
                  <Tooltip title="快速预览">
                    <Button
                      type="text"
                      size="small"
                      icon={<EyeOutlined />}
                      onClick={() => onPreviewFile(toWorkspaceNode(workspaceId, file))}
                    />
                  </Tooltip>
                  <Tooltip title="下载">
                    <Button
                      type="text"
                      size="small"
                      icon={<DownloadOutlined />}
                      onClick={() => onDownloadFile(toWorkspaceNode(workspaceId, file))}
                    />
                  </Tooltip>
                </Space>
              </div>
              {file.summary && (
                <Text type="secondary" style={{ fontSize: 12, lineHeight: 1.5 }}>
                  {file.summary.slice(0, 100)}
                  {file.summary.length > 100 ? '...' : ''}
                </Text>
              )}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {file.tags.map((t) => (
                  <Tag
                    key={t}
                    color={t.toLowerCase() === tagKey ? 'purple' : 'default'}
                    bordered={false}
                    style={{ fontSize: 11, margin: 0, cursor: 'pointer' }}
                    onClick={() => onSelectNodeId(`tag:${t.toLowerCase()}`)}
                  >
                    #{t}
                  </Tag>
                ))}
              </div>
            </div>
          ))
        ) : (
          <Empty description="当前筛选条件下暂无关联文档" image={Empty.PRESENTED_IMAGE_SIMPLE} />
        )}
      </div>
    </aside>
  );
}
