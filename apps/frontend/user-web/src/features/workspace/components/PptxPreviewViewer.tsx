import { Alert, Spin } from 'antd';
import { init } from 'pptx-preview';
import { useEffect, useRef, useState } from 'react';

interface PptxPreviewViewerProps {
  buffer: ArrayBuffer | null;
  loading: boolean;
  error: string | null;
  isFullscreen: boolean;
}

/**
 * 基于 pptx-preview 的纯前端 PPTX 幻灯片渲染器
 */
export function PptxPreviewViewer({
  buffer,
  loading,
  error,
  isFullscreen,
}: PptxPreviewViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !buffer) return;

    let cancelled = false;
    let previewer: ReturnType<typeof init> | null = null;

    container.innerHTML = '';
    setRendering(true);
    setRenderError(null);

    const containerWidth = container.clientWidth > 320 ? container.clientWidth - 24 : 840;
    const width = isFullscreen ? Math.min(containerWidth, 1200) : Math.min(containerWidth, 840);
    const height = Math.round((width * 9) / 16);

    try {
      previewer = init(container, {
        width,
        height,
        mode: 'slide',
      });

      void Promise.resolve(previewer.preview(buffer))
        .catch((err: unknown) => {
          if (!cancelled) {
            setRenderError(err instanceof Error ? err.message : '幻灯片解析失败');
          }
        })
        .finally(() => {
          if (!cancelled) {
            setRendering(false);
          }
        });
    } catch (err: unknown) {
      setRenderError(err instanceof Error ? err.message : '幻灯片渲染器初始化失败');
      setRendering(false);
    }

    return () => {
      cancelled = true;
      if (previewer) {
        try {
          previewer.destroy();
        } catch {
          // Ignore cleanup errors on unmount
        }
      }
      container.innerHTML = '';
    };
  }, [buffer, isFullscreen]);

  const activeError = error || renderError;

  if (activeError) {
    return (
      <Alert
        type="warning"
        showIcon
        message="幻灯片视图渲染失败"
        description={`${activeError}，可切换至「提取文本」查看内容或下载原文件。`}
        style={{ margin: '16px 0' }}
      />
    );
  }

  return (
    <div style={{ position: 'relative', minHeight: 420 }}>
      {(loading || rendering) && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(15, 23, 42, 0.35)',
            zIndex: 2,
            borderRadius: 8,
          }}
        >
          <Spin tip={loading ? '正在下载 PPTX 文件...' : '正在渲染幻灯片...'} />
        </div>
      )}
      <div
        ref={containerRef}
        style={{
          width: '100%',
          minHeight: isFullscreen ? '74vh' : 460,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'auto',
          padding: 12,
          borderRadius: 8,
          background: '#111827',
        }}
      />
    </div>
  );
}
