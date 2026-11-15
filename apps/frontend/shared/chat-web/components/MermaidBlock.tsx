import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Button, Segmented, Tooltip, Space, Modal } from 'antd';
import {
  FullscreenOutlined,
  CopyOutlined,
  CheckOutlined,
  DownloadOutlined,
  ApartmentOutlined,
} from '@ant-design/icons';
import mermaid from 'mermaid';

interface MermaidBlockProps {
  code: string;
  className?: string;
  isStreaming?: boolean;
}

/**
 * 监听暗黑模式状态 Hook：适配 AntdProvider 的 data-theme="dark"、类名以及系统偏好
 */
export const useIsDarkMode = (): boolean => {
  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof document === 'undefined') return false;
    const themeAttr = document.documentElement.getAttribute('data-theme');
    if (themeAttr === 'dark') return true;
    if (themeAttr === 'light') return false;
    if (document.documentElement.classList.contains('dark') || document.body.classList.contains('dark')) {
      return true;
    }
    return Boolean(
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
    );
  });

  useEffect(() => {
    if (typeof document === 'undefined') return;

    const checkDarkMode = () => {
      const themeAttr = document.documentElement.getAttribute('data-theme');
      if (themeAttr === 'dark') {
        setIsDark(true);
      } else if (themeAttr === 'light') {
        setIsDark(false);
      } else if (
        document.documentElement.classList.contains('dark') ||
        document.body.classList.contains('dark')
      ) {
        setIsDark(true);
      } else if (typeof window !== 'undefined' && window.matchMedia) {
        setIsDark(window.matchMedia('(prefers-color-scheme: dark)').matches);
      } else {
        setIsDark(false);
      }
    };

    checkDarkMode();

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (
          mutation.type === 'attributes' &&
          (mutation.attributeName === 'data-theme' || mutation.attributeName === 'class')
        ) {
          checkDarkMode();
          break;
        }
      }
    });

    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });

    let mediaQuery: MediaQueryList | null = null;
    const handleMediaChange = () => {
      if (!document.documentElement.getAttribute('data-theme')) {
        checkDarkMode();
      }
    };

    if (typeof window !== 'undefined' && window.matchMedia) {
      mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      if (mediaQuery.addEventListener) {
        mediaQuery.addEventListener('change', handleMediaChange);
      } else if ('addListener' in mediaQuery) {
        (mediaQuery as any).addListener(handleMediaChange);
      }
    }

    return () => {
      observer.disconnect();
      if (mediaQuery) {
        if (mediaQuery.removeEventListener) {
          mediaQuery.removeEventListener('change', handleMediaChange);
        } else if ('removeListener' in mediaQuery) {
          (mediaQuery as any).removeListener(handleMediaChange);
        }
      }
    };
  }, []);

  return isDark;
};

/**
 * 根据浅色/暗黑模式动态构造 Mermaid 配置项与调色板
 */
export const getMermaidThemeConfig = (isDark: boolean) => ({
  startOnLoad: false,
  securityLevel: 'loose' as const,
  theme: isDark ? ('dark' as const) : ('default' as const),
  fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  themeVariables: isDark
    ? {
        darkMode: true,
        background: '#0f172a',
        mainBkg: '#1e293b',
        primaryColor: '#312e81',
        primaryTextColor: '#f8fafc',
        primaryBorderColor: '#6366f1',
        lineColor: '#94a3b8',
        secondaryColor: '#1e293b',
        tertiaryColor: '#0f172a',
        nodeTextColor: '#f8fafc',
        edgeLabelBackground: '#1e293b',
        clusterBkg: '#1e293b',
        clusterBorder: '#475569',
        defaultLinkColor: '#94a3b8',
        titleColor: '#f8fafc',
      }
    : {
        darkMode: false,
        background: '#ffffff',
        mainBkg: '#f8fafc',
        primaryColor: '#e0e7ff',
        primaryTextColor: '#1e293b',
        primaryBorderColor: '#6366f1',
        lineColor: '#64748b',
        secondaryColor: '#f1f5f9',
        tertiaryColor: '#ffffff',
        nodeTextColor: '#1e293b',
        edgeLabelBackground: '#ffffff',
        clusterBkg: '#f8fafc',
        clusterBorder: '#cbd5e1',
        defaultLinkColor: '#64748b',
        titleColor: '#1e293b',
      },
  flowchart: {
    htmlLabels: true,
    curve: 'linear' as const,
    useMaxWidth: true,
  },
});

/**
 * 自动纠正常见 Mermaid 容错语法（如未加引号的包含括号/特殊字符的节点标签）
 */
export const sanitizeMermaidCode = (rawCode: string): string => {
  if (!rawCode) return '';
  let code = rawCode.trim();

  // 1. 去除包裹的 markdown 标记
  code = code.replace(/^```(?:mermaid|graph|flowchart)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();

  // 2. 自动修正包含圆括号但未加引号的节点名称：Chart[前端图表渲染 (ECharts/Vue)] -> Chart["前端图表渲染 (ECharts/Vue)"]
  code = code.replace(
    /(\b[a-zA-Z0-9_\-]+)\s*\[([^"\]\n]*\([^"\]\n]*\)[^"\]\n]*)\]/g,
    (_m, id, label) => `${id}["${label.trim()}"]`
  );

  return code;
};

export const MermaidBlock: React.FC<MermaidBlockProps> = React.memo(function MermaidBlock({
  code = '',
  className,
  isStreaming = false,
}) {
  const [activeTab, setActiveTab] = useState<'diagram' | 'code'>('diagram');
  const [svgContent, setSvgContent] = useState<string>('');
  const [renderError, setRenderError] = useState<string | null>(null);
  const [isCopied, setIsCopied] = useState<boolean>(false);
  const [isFullscreenModal, setIsFullscreenModal] = useState<boolean>(false);

  const isDark = useIsDarkMode();
  const containerRef = useRef<HTMLDivElement>(null);
  const uniqueIdRef = useRef<string>(`mermaid-${Math.random().toString(36).slice(2, 9)}`);

  const sanitizedCode = React.useMemo(() => sanitizeMermaidCode(code), [code]);

  useEffect(() => {
    // 流式输出中若语法未闭合，暂不强行渲染以防语法报错闪烁
    if (isStreaming) {
      return;
    }

    if (!sanitizedCode) {
      setSvgContent('');
      setRenderError(null);
      return;
    }

    let isSubscribed = true;
    const renderId = `${uniqueIdRef.current}-${isDark ? 'dark' : 'light'}-${Date.now()}`;

    const renderDiagram = async () => {
      try {
        if (typeof window !== 'undefined') {
          mermaid.initialize(getMermaidThemeConfig(isDark));
        }
        const { svg } = await mermaid.render(renderId, sanitizedCode);
        if (isSubscribed) {
          setSvgContent(svg);
          setRenderError(null);
        }
      } catch (err: any) {
        console.warn('Mermaid rendering error:', err?.message || err);
        // 清理 mermaid 失败遗留在 DOM 中的临时容器节点
        if (typeof document !== 'undefined') {
          const el = document.getElementById(renderId);
          if (el) el.remove();
          const dEl = document.getElementById(`d${renderId}`);
          if (dEl) dEl.remove();
        }
        if (isSubscribed) {
          setRenderError(err?.message || '图表语法解析失败');
        }
      }
    };

    renderDiagram();

    return () => {
      isSubscribed = false;
    };
  }, [sanitizedCode, isStreaming, isDark]);

  const handleCopyCode = useCallback(() => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(code).then(() => {
        setIsCopied(true);
        setTimeout(() => setIsCopied(false), 2000);
      });
    }
  }, [code]);

  const handleDownloadSvg = useCallback(() => {
    if (!svgContent) return;
    const blob = new Blob([svgContent], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `architecture-diagram-${Date.now()}.svg`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, [svgContent]);

  return (
    <div
      className={['mermaid-block-container', className].filter(Boolean).join(' ')}
      data-is-dark={isDark ? 'true' : 'false'}
      style={{
        margin: '16px 0',
        borderRadius: '10px',
        border: '1px solid var(--border-color, #e2e8f0)',
        background: 'var(--bg-card, #ffffff)',
        boxShadow: '0 2px 8px rgba(0, 0, 0, 0.04)',
        overflow: 'hidden',
      }}
    >
      {/* 暗黑与浅色模式高对比度样式补丁，消除外部富文本继承和 mermaid 样式白底白字冲突 */}
      <style
        dangerouslySetInnerHTML={{
          __html: `
        .mermaid-block-container[data-is-dark="true"] .node rect,
        .mermaid-block-container[data-is-dark="true"] .node circle,
        .mermaid-block-container[data-is-dark="true"] .node polygon {
          fill: #1e293b !important;
          stroke: #818cf8 !important;
        }
        .mermaid-block-container[data-is-dark="true"] .node .label,
        .mermaid-block-container[data-is-dark="true"] .nodeLabel,
        .mermaid-block-container[data-is-dark="true"] .label text,
        .mermaid-block-container[data-is-dark="true"] svg text {
          color: #f8fafc !important;
          fill: #f8fafc !important;
        }
        .mermaid-block-container[data-is-dark="true"] .edgeLabel {
          background-color: #1e293b !important;
          color: #cbd5e1 !important;
        }
        .mermaid-block-container[data-is-dark="true"] .edgePath .path {
          stroke: #94a3b8 !important;
        }
        .mermaid-block-container[data-is-dark="true"] marker path {
          fill: #94a3b8 !important;
          stroke: #94a3b8 !important;
        }
        .mermaid-block-container[data-is-dark="false"] .node .label,
        .mermaid-block-container[data-is-dark="false"] .nodeLabel,
        .mermaid-block-container[data-is-dark="false"] .label text,
        .mermaid-block-container[data-is-dark="false"] svg text {
          color: #0f172a !important;
          fill: #0f172a !important;
        }
      `,
        }}
      />

      {/* 顶部工具栏 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '8px 12px',
          background: 'var(--bg-secondary, #f8fafc)',
          borderBottom: '1px solid var(--border-color, #e2e8f0)',
          fontSize: '13px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--text-primary, #1e293b)', fontWeight: 500 }}>
          <ApartmentOutlined style={{ color: 'var(--primary-color, #2563eb)' }} />
          <span>架构与流程图 (Mermaid)</span>
          {isStreaming && (
            <span style={{ fontSize: '12px', color: '#64748b', fontWeight: 'normal' }}>
              （生成中...）
            </span>
          )}
          {renderError && (
            <span style={{ fontSize: '12px', color: '#ef4444', fontWeight: 'normal' }}>
              （已回退源码）
            </span>
          )}
        </div>

        <Space size="small">
          <Segmented
            size="small"
            value={renderError ? 'code' : activeTab}
            onChange={(val) => setActiveTab(val as 'diagram' | 'code')}
            options={[
              { label: '图表', value: 'diagram', disabled: Boolean(renderError) },
              { label: '源码', value: 'code' },
            ]}
          />

          <Tooltip title={isCopied ? '已复制' : '复制图表源码'}>
            <Button
              size="small"
              type="text"
              icon={isCopied ? <CheckOutlined style={{ color: '#10b981' }} /> : <CopyOutlined />}
              onClick={handleCopyCode}
            />
          </Tooltip>

          {svgContent && !renderError && (
            <Tooltip title="下载矢量图 (SVG)">
              <Button
                size="small"
                type="text"
                icon={<DownloadOutlined />}
                onClick={handleDownloadSvg}
              />
            </Tooltip>
          )}

          {svgContent && !renderError && (
            <Tooltip title="全屏查看图表">
              <Button
                size="small"
                type="text"
                icon={<FullscreenOutlined />}
                onClick={() => setIsFullscreenModal(true)}
              />
            </Tooltip>
          )}
        </Space>
      </div>

      {/* 主展示区 */}
      <div style={{ position: 'relative', width: '100%', minHeight: '120px' }}>
        {activeTab === 'diagram' && !renderError ? (
          <div
            ref={containerRef}
            style={{
              padding: '24px 16px',
              display: 'flex',
              justifyContent: 'center',
              alignItems: 'center',
              overflowX: 'auto',
              background: isDark ? 'var(--bg-card-secondary, #0f172a)' : 'var(--bg-card, #ffffff)',
              transition: 'background-color 0.2s ease',
            }}
          >
            {svgContent ? (
              <div
                dangerouslySetInnerHTML={{ __html: svgContent }}
                style={{
                  maxWidth: '100%',
                  display: 'flex',
                  justifyContent: 'center',
                }}
              />
            ) : (
              <div style={{ color: '#94a3b8', fontSize: '13px', padding: '24px 0' }}>
                {isStreaming ? '正在解析图表结构...' : '暂无图表内容'}
              </div>
            )}
          </div>
        ) : (
          <pre
            style={{
              margin: 0,
              padding: '12px 16px',
              background: '#0f172a',
              color: '#f8fafc',
              fontSize: '12.5px',
              fontFamily: 'SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
              lineHeight: 1.6,
              overflowX: 'auto',
            }}
          >
            <code>{code}</code>
          </pre>
        )}
      </div>

      {/* 全屏放大 Modal */}
      <Modal
        open={isFullscreenModal}
        onCancel={() => setIsFullscreenModal(false)}
        footer={null}
        width="94vw"
        style={{ top: '3vh' }}
        styles={{
          body: {
            padding: '24px',
            maxHeight: '88vh',
            overflow: 'auto',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            background: isDark ? '#0f172a' : '#ffffff',
          },
        }}
        title={
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingRight: '24px' }}>
            <span>架构与流程图全屏预览</span>
            <Space size="small">
              <Button size="small" icon={<DownloadOutlined />} onClick={handleDownloadSvg}>
                下载 SVG
              </Button>
              <Button size="small" icon={<CopyOutlined />} onClick={handleCopyCode}>
                复制源码
              </Button>
            </Space>
          </div>
        }
      >
        <div
          dangerouslySetInnerHTML={{ __html: svgContent }}
          style={{
            width: '100%',
            display: 'flex',
            justifyContent: 'center',
          }}
        />
      </Modal>
    </div>
  );
});

export default MermaidBlock;