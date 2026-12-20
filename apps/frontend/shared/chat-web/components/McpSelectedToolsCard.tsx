import { useMemo, useState } from 'react';
import { Button, Card, Empty, Input, Segmented, Space, Table, Typography, theme } from 'antd';
import { PlayCircleOutlined, SearchOutlined, ToolOutlined } from '@ant-design/icons';
import { EffectBadge, ExpandableSummary, MONO_FONT } from './McpConnectionDisplay';

type ConnectionLite = { id: string; name: string; scope: string };

type ToolFilter = 'all' | 'read' | 'write' | 'unknown';

export default function McpSelectedToolsCard({
  tools,
  connections,
  busy,
  onInvoke,
}: {
  tools: any[];
  connections: ConnectionLite[];
  busy: boolean;
  onInvoke: (tool: any) => void;
}) {
  const { token } = theme.useToken();
  const [query, setQuery] = useState('');
  const [effectFilter, setEffectFilter] = useState<ToolFilter>('all');

  const connectionNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of connections) map.set(c.id, c.name);
    return map;
  }, [connections]);

  const counts = useMemo(() => {
    let read = 0;
    let write = 0;
    let unknown = 0;
    for (const t of tools) {
      if (t.effect === 'read') read += 1;
      else if (t.effect === 'write') write += 1;
      else unknown += 1;
    }
    return { all: tools.length, read, write, unknown };
  }, [tools]);

  const filteredTools = useMemo(() => {
    const kw = query.trim().toLowerCase();
    return tools.filter((t) => {
      if (effectFilter !== 'all') {
        const normalized = t.effect === 'read' || t.effect === 'write' ? t.effect : 'unknown';
        if (normalized !== effectFilter) return false;
      }
      if (!kw) return true;
      const connName = (connectionNameMap.get(t.connectionId) || '').toLowerCase();
      return (
        String(t.remoteName || '').toLowerCase().includes(kw) ||
        String(t.description || '').toLowerCase().includes(kw) ||
        connName.includes(kw)
      );
    });
  }, [connectionNameMap, effectFilter, query, tools]);

  return (
    <Card
      style={{
        borderRadius: 14,
        borderColor: token.colorBorderSecondary,
        overflow: 'hidden',
        boxShadow: '0 2px 10px rgba(0, 0, 0, 0.04)',
      }}
      styles={{
        header: {
          borderBottom: `1px solid ${token.colorBorderSecondary}`,
          padding: '14px 20px',
          minHeight: 'auto',
        },
        body: { padding: 0 },
      }}
      title={
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 12,
          }}
        >
          <Space size={8}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 28,
                height: 28,
                borderRadius: 8,
                background: token.colorPrimaryBg,
                color: token.colorPrimary,
                fontSize: 14,
              }}
            >
              <ToolOutlined />
            </span>
            <Typography.Text strong style={{ fontSize: 15 }}>
              已选择的工具
            </Typography.Text>
            <span
              style={{
                fontSize: 12,
                fontWeight: 500,
                padding: '1px 8px',
                borderRadius: 999,
                background: token.colorFillSecondary,
                color: token.colorTextSecondary,
              }}
            >
              {tools.length}
            </span>
          </Space>

          {tools.length > 0 && (
            <Space size={8} wrap>
              <Input
                allowClear
                size="small"
                prefix={<SearchOutlined style={{ color: token.colorTextTertiary }} />}
                placeholder="搜索工具、描述或来源连接…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                style={{ width: 220, borderRadius: 8 }}
              />
              <Segmented
                size="small"
                value={effectFilter}
                onChange={(val) => setEffectFilter(val as ToolFilter)}
                options={[
                  { label: `全部 ${counts.all}`, value: 'all' },
                  { label: `只读 ${counts.read}`, value: 'read' },
                  { label: `写入 ${counts.write}`, value: 'write' },
                  ...(counts.unknown > 0 ? [{ label: `未知 ${counts.unknown}`, value: 'unknown' }] : []),
                ]}
              />
            </Space>
          )}
        </div>
      }
    >
      <Table
        rowKey="id"
        dataSource={filteredTools}
        pagination={filteredTools.length > 8 ? { pageSize: 8, showSizeChanger: false, style: { paddingInline: 20, marginBlock: 12 } } : false}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={tools.length === 0 ? '尚未发布任何工具，请先在上方连接中「发现并选择工具」' : '没有匹配当前筛选条件的工具'}
              style={{ marginBlock: 28 }}
            />
          ),
        }}
        scroll={{ x: 680 }}
        columns={[
          {
            title: '工具',
            dataIndex: 'remoteName',
            width: 240,
            render: (name: string, t: any) => {
              const sourceName = connectionNameMap.get(t.connectionId);
              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                  <Typography.Text
                    strong
                    style={{
                      fontFamily: MONO_FONT,
                      fontSize: 13,
                      color: token.colorText,
                      wordBreak: 'break-all',
                    }}
                  >
                    {name}
                  </Typography.Text>
                  {sourceName && (
                    <Typography.Text
                      type="secondary"
                      ellipsis={{ tooltip: sourceName }}
                      style={{ fontSize: 12, color: token.colorTextTertiary }}
                    >
                      {sourceName}
                    </Typography.Text>
                  )}
                </div>
              );
            },
          },
          {
            title: '工具描述',
            render: (_, t: any) => (
              <ExpandableSummary text={t.description} placeholder="暂无工具描述" rows={2} threshold={72} />
            ),
          },
          {
            title: '操作类型',
            dataIndex: 'effect',
            width: 110,
            align: 'center' as const,
            render: (effect: string) => <EffectBadge effect={effect} />,
          },
          {
            title: '操作',
            width: 100,
            align: 'right' as const,
            render: (_, t: any) => (
              <Button
                size="small"
                icon={<PlayCircleOutlined aria-hidden="true" />}
                disabled={!t.configured}
                loading={busy}
                onClick={() => onInvoke(t)}
                style={{ borderRadius: 7 }}
              >
                调用
              </Button>
            ),
          },
        ]}
      />
    </Card>
  );
}
