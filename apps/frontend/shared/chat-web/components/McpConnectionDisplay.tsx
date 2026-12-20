import { useState } from 'react';
import { Tag, Typography, theme } from 'antd';

export const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

export const MCP_EFFECT_META: Record<string, { label: string; color: string }> = {
  read: { label: '只读', color: 'green' },
  write: { label: '写入', color: 'orange' },
  unknown: { label: '未知', color: 'gold' },
};

export function formatEndpointDisplay(endpoint?: string): string {
  if (!endpoint) return '';
  try {
    const url = new URL(endpoint);
    const path = url.pathname === '/' ? '' : url.pathname;
    return `${url.host}${path}`;
  } catch {
    return endpoint;
  }
}

export function ExpandableSummary({
  text,
  placeholder,
  rows = 2,
  threshold = 56,
}: {
  text?: string;
  placeholder?: string;
  rows?: number;
  threshold?: number;
}) {
  const { token } = theme.useToken();
  const [expanded, setExpanded] = useState(false);

  if (!text) {
    return (
      <Typography.Text
        type="secondary"
        style={{ fontSize: 13, color: token.colorTextTertiary, fontStyle: 'italic' }}
      >
        {placeholder || '暂无摘要'}
      </Typography.Text>
    );
  }

  const canExpand = text.length > threshold || text.includes('\n');

  return (
    <div style={{ fontSize: 13, lineHeight: 1.6, color: token.colorTextSecondary }}>
      <span
        style={
          expanded
            ? { whiteSpace: 'pre-wrap', wordBreak: 'break-word' }
            : {
                display: '-webkit-box',
                WebkitLineClamp: rows,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
                wordBreak: 'break-word',
              }
        }
      >
        {text}
      </span>
      {canExpand && (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            marginTop: 2,
            padding: 0,
            border: 'none',
            background: 'transparent',
            color: token.colorPrimary,
            fontSize: 12,
            fontWeight: 500,
            lineHeight: 1.4,
            cursor: 'pointer',
          }}
        >
          {expanded ? '收起' : '展开'}
        </button>
      )}
    </div>
  );
}

export function EffectBadge({ effect }: { effect: string }) {
  const meta = MCP_EFFECT_META[effect] || { label: effect || '未知', color: 'default' };
  return (
    <Tag
      color={meta.color}
      bordered={false}
      style={{
        marginInlineEnd: 0,
        borderRadius: 999,
        paddingInline: 10,
        fontSize: 12,
        fontWeight: 500,
        lineHeight: '20px',
      }}
    >
      {meta.label}
    </Tag>
  );
}
