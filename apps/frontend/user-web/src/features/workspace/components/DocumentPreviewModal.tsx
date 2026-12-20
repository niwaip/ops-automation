import {
  CopyOutlined,
  DesktopOutlined,
  DownloadOutlined,
  ExportOutlined,
  FileExcelOutlined,
  FileOutlined,
  FilePdfOutlined,
  FilePptOutlined,
  FileTextOutlined,
  FullscreenExitOutlined,
  FullscreenOutlined,
  PictureOutlined,
} from '@ant-design/icons';
import {
  Button,
  Empty,
  Modal,
  Segmented,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  message as antdMessage,
} from 'antd';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  workspaceApi,
  type FilePreviewResponse,
  type WorkspaceNode,
} from '../../../api/workspace';
import { extractFileExtension, resolveFileTypeLabel } from '../utils/workspaceFormatters';
import styles from './DocumentPreviewModal.module.css';

const PptxPreviewViewer = lazy(() =>
  import('./PptxPreviewViewer').then((m) => ({ default: m.PptxPreviewViewer }))
);

interface DocumentPreviewModalProps {
  open: boolean;
  node: WorkspaceNode | null;
  previewData: FilePreviewResponse | null;
  loading: boolean;
  siblingNodes?: WorkspaceNode[];
  onNavigateNode?: (node: WorkspaceNode) => void;
  onClose: () => void;
  onDownload: (node: WorkspaceNode) => void;
}

function getFileType(node: WorkspaceNode | null) {
  if (!node) return { type: 'unknown', ext: '' };
  const ext = extractFileExtension(node.name);
  if (['md', 'markdown'].includes(ext)) return { type: 'markdown', ext };
  if (ext === 'pdf' || node.mimeType === 'application/pdf') return { type: 'pdf', ext };
  if (
    ext === 'pptx' ||
    node.mimeType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  ) {
    return { type: 'pptx', ext };
  }
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp'].includes(ext)) return { type: 'image', ext };
  if (['csv', 'tsv'].includes(ext)) return { type: 'csv', ext };
  if (['json'].includes(ext)) return { type: 'json', ext };
  if (['html', 'htm'].includes(ext) || node.mimeType === 'text/html') return { type: 'html', ext };
  if (['ts', 'tsx', 'js', 'jsx', 'py', 'sh', 'yaml', 'yml', 'sql', 'css'].includes(ext)) {
    return { type: 'code', ext };
  }
  return { type: 'text', ext };
}

function getFileIcon(type: string) {
  if (type === 'markdown' || type === 'text') return <FileTextOutlined style={{ color: '#1677ff' }} />;
  if (type === 'pdf') return <FilePdfOutlined style={{ color: '#ff4d4f' }} />;
  if (type === 'pptx') return <FilePptOutlined style={{ color: '#f97316' }} />;
  if (type === 'image') return <PictureOutlined style={{ color: '#13c2c2' }} />;
  if (type === 'csv') return <FileExcelOutlined style={{ color: '#52c41a' }} />;
  if (type === 'html') return <DesktopOutlined style={{ color: '#fa8c16' }} />;
  return <FileOutlined style={{ color: '#8c8c8c' }} />;
}

export function DocumentPreviewModal({
  open,
  node,
  previewData,
  loading,
  siblingNodes,
  onNavigateNode,
  onClose,
  onDownload,
}: DocumentPreviewModalProps) {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [viewMode, setViewMode] = useState<string>('rendered');
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [isBlobLoading, setIsBlobLoading] = useState(false);
  const [pptxBuffer, setPptxBuffer] = useState<ArrayBuffer | null>(null);
  const [pptxError, setPptxError] = useState<string | null>(null);

  const { type: fileType, ext } = useMemo(() => getFileType(node), [node]);

  // 当切换文件时重置默认视图模式
  useEffect(() => {
    if (!open) {
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
        setBlobUrl(null);
      }
      setPptxBuffer(null);
      setPptxError(null);
      return;
    }
    if (fileType === 'markdown' || fileType === 'html') {
      setViewMode('rendered');
    } else if (fileType === 'pdf') {
      setViewMode('native');
    } else if (fileType === 'pptx') {
      setViewMode('slides');
    } else if (fileType === 'csv') {
      setViewMode('table');
    } else {
      setViewMode('raw');
    }
  }, [open, fileType]);

  // PDF、图片或 PPTX 时加载原生二进制内容
  useEffect(() => {
    if (!open || !node) return;
    if (fileType === 'pdf' || fileType === 'image') {
      let isMounted = true;
      setIsBlobLoading(true);
      workspaceApi
        .getFileBlob(node.workspaceId, node.id)
        .then((blob) => {
          if (isMounted) {
            const url = URL.createObjectURL(blob);
            setBlobUrl(url);
          }
        })
        .catch((err) => {
          console.warn('Failed to load blob for preview:', err);
        })
        .finally(() => {
          if (isMounted) setIsBlobLoading(false);
        });

      return () => {
        isMounted = false;
      };
    }

    if (fileType === 'pptx' && viewMode === 'slides') {
      if (pptxBuffer) return;
      let isMounted = true;
      setPptxError(null);
      setIsBlobLoading(true);
      workspaceApi
        .getFileBlob(node.workspaceId, node.id)
        .then((blob) => blob.arrayBuffer())
        .then((buffer) => {
          if (isMounted) {
            setPptxBuffer(buffer);
          }
        })
        .catch((err: unknown) => {
          console.warn('Failed to load PPTX for preview:', err);
          if (isMounted) {
            setPptxError(err instanceof Error ? err.message : 'PPTX 文件下载失败');
          }
        })
        .finally(() => {
          if (isMounted) setIsBlobLoading(false);
        });

      return () => {
        isMounted = false;
      };
    }
  }, [open, node, fileType, viewMode]);

  // 复制当前文本
  const handleCopy = () => {
    if (previewData?.content) {
      void navigator.clipboard.writeText(previewData.content);
      void antdMessage.success('文档内容已复制到剪贴板');
    }
  };

  // 在新窗口运行 HTML
  const handleOpenInNewTab = () => {
    if (!previewData?.content) return;
    const blob = new Blob([previewData.content], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank');
  };

  const handleRelativeLinkClick = async (rawHref: string) => {
    const cleanPath = rawHref.split('#')[0].split('?')[0].replace(/^\.\//, '').trim();
    if (!cleanPath) return;

    let decodedName = cleanPath;
    try {
      decodedName = decodeURIComponent(cleanPath);
    } catch {
      // keep raw cleanPath
    }
    const baseName = decodedName.split('/').pop() || decodedName;

    let candidates: WorkspaceNode[] = siblingNodes || [];
    if (candidates.length === 0 && node?.workspaceId && node?.parentId) {
      try {
        candidates = await workspaceApi.getNodes(node.workspaceId, node.parentId);
      } catch {
        candidates = [];
      }
    }

    let target = candidates.find(
      (item) => item.type === 'file' && (item.name === baseName || item.name === decodedName)
    );

    if (!target && node?.workspaceId) {
      try {
        const searchResults = await workspaceApi.searchFiles(baseName, {
          workspaceId: node.workspaceId,
        });
        target =
          searchResults.find(
            (item) =>
              item.type === 'file' &&
              item.name === baseName &&
              (!node.parentId || item.parentId === node.parentId)
          ) || searchResults.find((item) => item.type === 'file' && item.name === baseName);
      } catch {
        // ignore search error
      }
    }

    if (target && onNavigateNode) {
      onNavigateNode(target);
      return;
    }

    void antdMessage.warning(`未在当前目录找到对应文档：${baseName}`);
  };

  // CSV 简单解析
  const csvParsed = useMemo(() => {
    if (fileType !== 'csv' || !previewData?.content) return null;
    const lines = previewData.content.trim().split(/\r?\n/).filter(Boolean);
    if (lines.length === 0) return null;
    const delimiter = ext === 'tsv' ? '\t' : ',';
    const headerRow = lines[0].split(delimiter).map((c) => c.trim().replace(/^["']|["']$/g, ''));
    const columns = headerRow.map((col, idx) => ({
      title: col || `列 ${idx + 1}`,
      dataIndex: `col_${idx}`,
      key: `col_${idx}`,
    }));
    const data = lines.slice(1).map((line, rIdx) => {
      const cells = line.split(delimiter);
      const rowObj: Record<string, string> = { key: String(rIdx) };
      headerRow.forEach((_, cIdx) => {
        rowObj[`col_${cIdx}`] = (cells[cIdx] || '').trim().replace(/^["']|["']$/g, '');
      });
      return rowObj;
    });
    return { columns, data };
  }, [fileType, ext, previewData]);

  const rawText = previewData?.content || '';

  const renderedMarkdown = useMemo(() => {
    if (!rawText) return '';
    const standardFm = rawText.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]*)$/);
    if (standardFm) {
      return standardFm[1].trim();
    }
    return rawText;
  }, [rawText]);

  return (
    <Modal
      title={
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingRight: 32 }}>
          <div className={styles['preview-header-meta']}>
            {getFileIcon(fileType)}
            <span style={{ maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>
              {node?.name}
            </span>
            <Tag color={fileType === 'markdown' ? 'blue' : fileType === 'pdf' ? 'red' : fileType === 'pptx' || fileType === 'html' ? 'orange' : 'cyan'}>
              {fileType === 'markdown'
                ? 'Markdown'
                : fileType === 'pdf'
                ? 'PDF 文档'
                : fileType === 'pptx'
                ? 'PPTX 幻灯片'
                : fileType === 'csv'
                ? 'CSV 表格'
                : fileType === 'html'
                ? 'HTML 交互应用'
                : fileType === 'image'
                ? '图像'
                : resolveFileTypeLabel(node?.name || '', node?.mimeType)}
            </Tag>
          </div>

          {/* 视图模式切换 */}
          <div>
            {fileType === 'markdown' && (
              <Segmented
                size="small"
                value={viewMode}
                onChange={(val) => setViewMode(val as string)}
                options={[
                  { label: '渲染视图', value: 'rendered' },
                  { label: '源码视图', value: 'raw' },
                ]}
              />
            )}
            {fileType === 'html' && (
              <Segmented
                size="small"
                value={viewMode}
                onChange={(val) => setViewMode(val as string)}
                options={[
                  { label: '页面运行', value: 'rendered' },
                  { label: '源码视图', value: 'raw' },
                ]}
              />
            )}
            {fileType === 'pdf' && (
              <Segmented
                size="small"
                value={viewMode}
                onChange={(val) => setViewMode(val as string)}
                options={[
                  { label: 'PDF 原生视图', value: 'native' },
                  { label: '提取文本', value: 'text' },
                ]}
              />
            )}
            {fileType === 'pptx' && (
              <Segmented
                size="small"
                value={viewMode}
                onChange={(val) => setViewMode(val as string)}
                options={[
                  { label: '幻灯片视图', value: 'slides' },
                  { label: '提取文本', value: 'text' },
                ]}
              />
            )}
            {fileType === 'csv' && (
              <Segmented
                size="small"
                value={viewMode}
                onChange={(val) => setViewMode(val as string)}
                options={[
                  { label: '表格视图', value: 'table' },
                  { label: '原始文本', value: 'raw' },
                ]}
              />
            )}
          </div>
        </div>
      }
      open={open}
      onCancel={onClose}
      width={isFullscreen ? '96vw' : 920}
      style={isFullscreen ? { top: '2vh' } : { top: 36 }}
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            {rawText ? `字数: ${rawText.length.toLocaleString()} 字符` : ''}
          </div>
          <Space>
            <Tooltip title={isFullscreen ? '退出全屏' : '全屏预览'}>
              <Button
                icon={isFullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
                onClick={() => setIsFullscreen((prev) => !prev)}
              />
            </Tooltip>
            {rawText && (
              <Button icon={<CopyOutlined />} onClick={handleCopy}>
                复制文本
              </Button>
            )}
            {fileType === 'html' && rawText && (
              <Button icon={<ExportOutlined />} onClick={handleOpenInNewTab}>
                在新窗口运行
              </Button>
            )}
            <Button
              type="primary"
              icon={<DownloadOutlined />}
              onClick={() => {
                if (node) onDownload(node);
              }}
            >
              下载原文件
            </Button>
          </Space>
        </div>
      }
      destroyOnClose
    >
      <div className={styles['preview-container']}>
        {loading || (isBlobLoading && !rawText) ? (
          <div style={{ padding: '80px 0', textAlign: 'center' }}>
            <Spin tip="正在加载并准备文档预览..." />
          </div>
        ) : (
          <div
            className={styles['preview-body']}
            style={{
              maxHeight: isFullscreen ? '82vh' : '70vh',
              minHeight: isFullscreen ? '78vh' : '450px',
            }}
          >
            {/* 1. PDF 原生视图 */}
            {fileType === 'pdf' && viewMode === 'native' && (
              blobUrl ? (
                <iframe
                  className={styles['preview-pdf-frame']}
                  src={blobUrl}
                  title={node?.name || 'PDF Preview'}
                  style={{ height: isFullscreen ? '80vh' : '68vh' }}
                />
              ) : (
                <div style={{ padding: '60px 0', textAlign: 'center' }}>
                  <Spin tip="正在载入原生 PDF 渲染器..." />
                </div>
              )
            )}

            {/* 2. PDF 提取纯文本视图 */}
            {fileType === 'pdf' && viewMode === 'text' && (
              <div className={styles['preview-raw']}>
                {rawText || '暂未提取到文本内容'}
              </div>
            )}

            {/* 2.5 PPTX 幻灯片视图与提取文本视图 */}
            {fileType === 'pptx' && viewMode === 'slides' && (
              <Suspense
                fallback={
                  <div style={{ padding: '60px 0', textAlign: 'center' }}>
                    <Spin tip="正在加载 PPTX 渲染组件..." />
                  </div>
                }
              >
                <PptxPreviewViewer
                  buffer={pptxBuffer}
                  loading={isBlobLoading}
                  error={pptxError}
                  isFullscreen={isFullscreen}
                />
              </Suspense>
            )}
            {fileType === 'pptx' && viewMode === 'text' && (
              <div className={styles['preview-raw']}>
                {rawText || '暂未提取到文本内容'}
              </div>
            )}

            {/* 3. Markdown 渲染视图 */}
            {fileType === 'markdown' && viewMode === 'rendered' && (
              <div className={styles['preview-markdown']}>
                {rawText ? (
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    urlTransform={(url) => {
                      if (!url) return '';
                      const trimmed = url.trim();
                      if (
                        trimmed.startsWith('/') ||
                        trimmed.startsWith('./') ||
                        trimmed.startsWith('../') ||
                        trimmed.startsWith('data:image/') ||
                        trimmed.startsWith('blob:')
                      ) {
                        return trimmed;
                      }
                      try {
                        const parsed = new URL(trimmed, 'http://dummy.local');
                        if (['http:', 'https:', 'mailto:', 'tel:'].includes(parsed.protocol)) {
                          return trimmed;
                        }
                      } catch {
                        // Preview cleanup is best-effort.
                      }
                      return '';
                    }}
                    components={{
                      table: ({ children }) => (
                        <div style={{ overflowX: 'auto', margin: '14px 0' }}>
                          <table>{children}</table>
                        </div>
                      ),
                      a: ({ href, children }) => {
                        const rawHref = (href || '').trim();
                        const isRelativeDocLink =
                          rawHref.startsWith('./') ||
                          (!/^(?:https?:|mailto:|tel:|#|\/)/i.test(rawHref) &&
                            /\.[a-zA-Z0-9]{1,8}(?:[?#].*)?$/.test(rawHref));

                        if (isRelativeDocLink) {
                          return (
                            <a
                              href={rawHref}
                              onClick={(e) => {
                                e.preventDefault();
                                void handleRelativeLinkClick(rawHref);
                              }}
                            >
                              {children}
                            </a>
                          );
                        }

                        return (
                          <a href={href} target="_blank" rel="noopener noreferrer">
                            {children}
                          </a>
                        );
                      },
                      img: ({ src, alt, ...props }) => (
                        <span style={{ display: 'block', margin: '16px 0', textAlign: 'center' }}>
                          <img
                            src={src}
                            alt={alt || '文档图片'}
                            style={{
                              maxWidth: '100%',
                              maxHeight: '520px',
                              objectFit: 'contain',
                              borderRadius: '8px',
                              boxShadow: '0 4px 16px rgba(0,0,0,0.1)',
                              border: '1px solid #e5e7eb',
                              cursor: 'zoom-in',
                            }}
                            onClick={() => {
                              if (src) window.open(src, '_blank');
                            }}
                            {...props}
                          />
                          {alt && (
                            <span style={{ display: 'block', fontSize: '12px', color: '#64748b', marginTop: '6px' }}>
                              📷 {alt}
                            </span>
                          )}
                        </span>
                      ),
                    }}
                  >
                    {renderedMarkdown}
                  </ReactMarkdown>
                ) : (
                  <Empty description="暂无内容" />
                )}
              </div>
            )}

            {/* 4. Markdown 源码视图 */}
            {fileType === 'markdown' && viewMode === 'raw' && (
              <div className={styles['preview-raw']}>
                {rawText || '暂无内容'}
              </div>
            )}

            {/* 5. 图片视图 */}
            {fileType === 'image' && (
              <div className={styles['preview-image-container']}>
                {blobUrl ? (
                  <img src={blobUrl} alt={node?.name} className={styles['preview-image']} />
                ) : (
                  <Spin />
                )}
              </div>
            )}

            {/* 6. CSV 表格视图 */}
            {fileType === 'csv' && viewMode === 'table' && csvParsed && (
              <Table
                columns={csvParsed.columns}
                dataSource={csvParsed.data}
                size="small"
                pagination={{ pageSize: 20, showSizeChanger: true }}
                scroll={{ x: 'max-content' }}
              />
            )}

            {/* 7. CSV 原始文本视图 */}
            {fileType === 'csv' && viewMode === 'raw' && (
              <div className={styles['preview-raw']}>
                {rawText || '暂无内容'}
              </div>
            )}

            {/* 8. HTML 交互页面视图 */}
            {fileType === 'html' && viewMode === 'rendered' && (
              <iframe
                srcDoc={rawText}
                title={node?.name || 'HTML Preview'}
                style={{
                  width: '100%',
                  height: isFullscreen ? '80vh' : '68vh',
                  border: 'none',
                  borderRadius: 8,
                  backgroundColor: '#ffffff',
                }}
                sandbox="allow-scripts allow-same-origin allow-modals allow-popups allow-forms"
              />
            )}

            {/* 9. HTML 源码视图 */}
            {fileType === 'html' && viewMode === 'raw' && (
              <div className={styles['preview-raw']}>
                {rawText || '暂无内容'}
              </div>
            )}

            {/* 10. 通用代码与纯文本 */}
            {!['markdown', 'pdf', 'pptx', 'image', 'csv', 'html'].includes(fileType) && (
              <div className={styles['preview-raw']}>
                {rawText || '暂无内容'}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
