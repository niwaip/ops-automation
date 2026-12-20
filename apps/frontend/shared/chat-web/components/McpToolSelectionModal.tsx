import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Dropdown,
  Empty,
  Input,
  Modal,
  Segmented,
  Select,
  Space,
  Tag,
  Typography,
  theme,
} from 'antd';
import { DownOutlined, SearchOutlined, UpOutlined } from '@ant-design/icons';

export type McpToolEffect = 'unknown' | 'read' | 'write';
export type McpToolPolicy = { effect: McpToolEffect; allowedRoles: string[] };
export type McpDiscoveredTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};

type FilterTab = 'all' | 'selected' | 'read' | 'write' | 'unknown';

const DEFAULT_ROLES = ['employee', 'manager', 'admin'];

const EFFECT_OPTIONS: Array<{ value: McpToolEffect; label: string }> = [
  { value: 'read', label: '只读' },
  { value: 'write', label: '写入（需确认）' },
  { value: 'unknown', label: '未知（需确认）' },
];

const EFFECT_META: Record<McpToolEffect, { label: string; color: string }> = {
  read: { label: '只读', color: 'green' },
  write: { label: '写入', color: 'orange' },
  unknown: { label: '未知', color: 'gold' },
};

function getHintTag(tool: McpDiscoveredTool) {
  if (tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true) {
    return { label: '远端标注只读', color: 'cyan' };
  }
  if (tool.annotations?.destructiveHint === true) {
    return { label: '远端标注写入', color: 'volcano' };
  }
  return null;
}

export default function McpToolSelectionModal({
  open,
  connectionName,
  scope,
  tools,
  selected,
  busy,
  onChangeSelected,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  connectionName: string;
  scope?: string;
  tools: McpDiscoveredTool[];
  selected: Record<string, McpToolPolicy>;
  busy: boolean;
  onChangeSelected: React.Dispatch<React.SetStateAction<Record<string, McpToolPolicy>>>;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { token } = theme.useToken();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<FilterTab>('all');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showSchema, setShowSchema] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (open) {
      setQuery('');
      setFilter('all');
      setExpanded({});
      setShowSchema({});
    }
  }, [open, connectionName]);

  const counts = useMemo(() => {
    let read = 0;
    let write = 0;
    let unknown = 0;
    for (const policy of Object.values(selected)) {
      if (policy.effect === 'read') read += 1;
      else if (policy.effect === 'write') write += 1;
      else unknown += 1;
    }
    return { total: tools.length, selected: read + write + unknown, read, write, unknown };
  }, [selected, tools.length]);

  const filteredTools = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return tools.filter((tool) => {
      const policy = selected[tool.name];
      if (filter === 'selected' && !policy) return false;
      if (filter === 'read' && policy?.effect !== 'read') return false;
      if (filter === 'write' && policy?.effect !== 'write') return false;
      if (filter === 'unknown' && policy?.effect !== 'unknown') return false;
      if (!keyword) return true;
      return (
        tool.name.toLowerCase().includes(keyword) ||
        String(tool.description || '').toLowerCase().includes(keyword)
      );
    });
  }, [filter, query, selected, tools]);

  const allFilteredSelected =
    filteredTools.length > 0 && filteredTools.every((tool) => Boolean(selected[tool.name]));

  const toggleTool = (name: string, checked: boolean) => {
    onChangeSelected((prev) => {
      const next = { ...prev };
      if (checked) {
        next[name] = prev[name] ?? { effect: 'unknown', allowedRoles: [...DEFAULT_ROLES] };
      } else {
        delete next[name];
      }
      return next;
    });
  };

  const toggleFiltered = () => {
    onChangeSelected((prev) => {
      const next = { ...prev };
      if (allFilteredSelected) {
        for (const tool of filteredTools) delete next[tool.name];
      } else {
        for (const tool of filteredTools) {
          if (!next[tool.name]) {
            next[tool.name] = { effect: 'unknown', allowedRoles: [...DEFAULT_ROLES] };
          }
        }
      }
      return next;
    });
  };

  const applyBatchEffect = (effect: McpToolEffect) => {
    onChangeSelected((prev) => {
      const next = { ...prev };
      const targets =
        filteredTools.filter((tool) => Boolean(prev[tool.name])).length > 0
          ? filteredTools.filter((tool) => Boolean(prev[tool.name])).map((tool) => tool.name)
          : Object.keys(prev);
      for (const name of targets) {
        if (next[name]) next[name] = { ...next[name], effect };
      }
      return next;
    });
  };

  return (
    <Modal
      title={
        <Space size={8} align="center">
          <span>选择工具：{connectionName}</span>
          <Tag style={{ marginInlineEnd: 0, fontWeight: 400 }}>{tools.length} 个</Tag>
        </Space>
      }
      open={open}
      width={900}
      centered
      onCancel={onCancel}
      styles={{
        header: { marginBottom: 12 },
        body: { display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 0, paddingBottom: 4 },
        footer: {
          marginTop: 12,
          paddingTop: 12,
          borderTop: `1px solid ${token.colorBorderSecondary}`,
        },
      }}
      footer={
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          <Space size={6} wrap>
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              已选 <Typography.Text strong>{counts.selected}</Typography.Text> / {counts.total}
            </Typography.Text>
            {counts.selected > 0 && (
              <>
                <Tag color="green" style={{ marginInlineEnd: 0 }}>只读 {counts.read}</Tag>
                <Tag color="orange" style={{ marginInlineEnd: 0 }}>写入 {counts.write}</Tag>
                <Tag color="gold" style={{ marginInlineEnd: 0 }}>未知 {counts.unknown}</Tag>
              </>
            )}
          </Space>
          <Space size={8}>
            <Button onClick={onCancel}>取消</Button>
            <Button
              type="primary"
              loading={busy}
              disabled={counts.selected === 0}
              onClick={onConfirm}
            >
              确定发布{counts.selected > 0 ? `（${counts.selected}）` : ''}
            </Button>
          </Space>
        </div>
      }
    >
      <Alert
        type="warning"
        showIcon
        style={{ padding: '6px 12px' }}
        message="工具描述由外部服务提供，请确认实际用途后分类；未知和写入操作均需要用户确认。"
      />

      {/* Sticky toolbar for large tool lists */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: '10px 12px',
          borderRadius: token.borderRadiusLG,
          background: token.colorFillQuaternary,
          border: `1px solid ${token.colorBorderSecondary}`,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Input
            allowClear
            prefix={<SearchOutlined style={{ color: token.colorTextTertiary }} />}
            placeholder="搜索工具名或描述…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            style={{ flex: '1 1 240px', minWidth: 180 }}
          />
          <Button size="small" disabled={filteredTools.length === 0} onClick={toggleFiltered}>
            {allFilteredSelected ? '取消当前结果' : `全选当前（${filteredTools.length}）`}
          </Button>
          <Button
            size="small"
            disabled={counts.selected === 0}
            onClick={() => onChangeSelected({})}
          >
            清空已选
          </Button>
          <Dropdown
            disabled={counts.selected === 0}
            menu={{
              items: EFFECT_OPTIONS.map((opt) => ({
                key: opt.value,
                label: `批量设为：${opt.label}`,
                onClick: () => applyBatchEffect(opt.value),
              })),
            }}
          >
            <Button size="small" disabled={counts.selected === 0}>
              批量设分类 <DownOutlined />
            </Button>
          </Dropdown>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <Segmented
            size="small"
            value={filter}
            onChange={(value) => setFilter(value as FilterTab)}
            options={[
              { label: `全部 ${counts.total}`, value: 'all' },
              { label: `已选 ${counts.selected}`, value: 'selected' },
              { label: `只读 ${counts.read}`, value: 'read' },
              { label: `写入 ${counts.write}`, value: 'write' },
              { label: `未知 ${counts.unknown}`, value: 'unknown' },
            ]}
          />
          {query.trim() && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              匹配 {filteredTools.length} 项
            </Typography.Text>
          )}
        </div>
      </div>

      {/* Constrained scrollable tool list keeps header & footer always visible */}
      <div
        style={{
          maxHeight: '50vh',
          minHeight: 160,
          overflowY: 'auto',
          paddingRight: 4,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        {filteredTools.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={tools.length === 0 ? '未发现可用工具' : '没有匹配当前筛选条件的工具'}
            style={{ margin: '36px 0' }}
          />
        ) : (
          filteredTools.map((tool) => {
            const policy = selected[tool.name];
            const isChecked = Boolean(policy);
            const isExpanded = Boolean(expanded[tool.name]);
            const isSchemaVisible = Boolean(showSchema[tool.name]);
            const desc = String(tool.description || '暂无描述');
            const isLongDesc = desc.length > 95;
            const hint = getHintTag(tool);

            return (
              <div
                key={tool.name}
                style={{
                  padding: '10px 14px',
                  borderRadius: token.borderRadiusLG,
                  border: `1px solid ${isChecked ? token.colorPrimaryBorder : token.colorBorderSecondary}`,
                  background: isChecked ? token.colorPrimaryBg : token.colorBgContainer,
                  transition: 'border-color 0.15s ease, background-color 0.15s ease',
                }}
              >
                {/* Header row: Checkbox + name + status/hint + inline effect selector + expand toggle */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: '1 1 300px' }}>
                    <Checkbox
                      checked={isChecked}
                      onChange={(e) => toggleTool(tool.name, e.target.checked)}
                    >
                      <Typography.Text
                        strong
                        style={{
                          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                          fontSize: 13,
                        }}
                      >
                        {tool.name}
                      </Typography.Text>
                    </Checkbox>
                    {isChecked ? (
                      <Tag
                        color={EFFECT_META[policy.effect].color}
                        style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '18px' }}
                      >
                        {EFFECT_META[policy.effect].label}
                      </Tag>
                    ) : (
                      hint && (
                        <Tag
                          color={hint.color}
                          bordered={false}
                          style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '18px', opacity: 0.9 }}
                        >
                          {hint.label}
                        </Tag>
                      )
                    )}
                  </div>

                  <Space size={6} style={{ flexShrink: 0 }}>
                    {isChecked && (
                      <Select
                        size="small"
                        value={policy.effect}
                        style={{ width: 144 }}
                        options={EFFECT_OPTIONS}
                        onChange={(effect) =>
                          onChangeSelected((prev) => ({
                            ...prev,
                            [tool.name]: { ...prev[tool.name], effect },
                          }))
                        }
                      />
                    )}
                    {(isLongDesc || tool.inputSchema != null) && (
                      <Button
                        type="link"
                        size="small"
                        style={{ paddingInline: 4, fontSize: 12, height: 24 }}
                        onClick={() =>
                          setExpanded((prev) => ({ ...prev, [tool.name]: !prev[tool.name] }))
                        }
                      >
                        {isExpanded ? (
                          <>收起 <UpOutlined style={{ fontSize: 10 }} /></>
                        ) : (
                          <>详情 <DownOutlined style={{ fontSize: 10 }} /></>
                        )}
                      </Button>
                    )}
                  </Space>
                </div>

                {/* Compact description row */}
                <div
                  style={{
                    marginTop: 6,
                    paddingLeft: 24,
                    color: token.colorTextSecondary,
                    fontSize: 12.5,
                    lineHeight: 1.55,
                    wordBreak: 'break-word',
                    ...(isExpanded
                      ? { whiteSpace: 'pre-wrap' as const }
                      : {
                          display: '-webkit-box',
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical' as const,
                          overflow: 'hidden',
                        }),
                  }}
                >
                  {desc}
                </div>

                {/* Expanded metadata: optional schema preview */}
                {isExpanded && tool.inputSchema != null && (
                  <div style={{ marginTop: 8, paddingLeft: 24 }}>
                    <Button
                      size="small"
                      type="text"
                      style={{ paddingInline: 0, fontSize: 12, color: token.colorPrimary }}
                      onClick={() =>
                        setShowSchema((prev) => ({ ...prev, [tool.name]: !prev[tool.name] }))
                      }
                    >
                      {isSchemaVisible ? '隐藏参数 Schema' : '查看参数 Schema'}
                    </Button>
                    {isSchemaVisible && (
                      <pre
                        style={{
                          margin: '6px 0 0',
                          padding: '8px 10px',
                          maxHeight: 180,
                          overflow: 'auto',
                          fontSize: 11.5,
                          borderRadius: token.borderRadius,
                          background: token.colorFillTertiary,
                          border: `1px solid ${token.colorBorderSecondary}`,
                        }}
                      >
                        {JSON.stringify(tool.inputSchema, null, 2)}
                      </pre>
                    )}
                  </div>
                )}

                {/* Organization role scoping */}
                {isChecked && scope === 'organization' && (
                  <div
                    style={{
                      marginTop: 8,
                      paddingLeft: 24,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      允许角色：
                    </Typography.Text>
                    <Select
                      size="small"
                      mode="multiple"
                      style={{ minWidth: 220 }}
                      value={policy.allowedRoles}
                      options={DEFAULT_ROLES.map((value) => ({ value, label: value }))}
                      onChange={(allowedRoles) =>
                        onChangeSelected((prev) => ({
                          ...prev,
                          [tool.name]: { ...prev[tool.name], allowedRoles },
                        }))
                      }
                    />
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </Modal>
  );
}
