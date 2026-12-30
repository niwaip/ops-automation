import { useMemo, useState } from 'react';
import {
  Badge,
  Button,
  Card,
  Dropdown,
  Empty,
  Input,
  Segmented,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import type { MenuProps } from 'antd';
import {
  ApiOutlined,
  BulbOutlined,
  CheckCircleOutlined,
  CloudServerOutlined,
  DisconnectOutlined,
  FileTextOutlined,
  KeyOutlined,
  MoreOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  SettingOutlined,
  SyncOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { ExpandableSummary, MONO_FONT, formatEndpointDisplay } from './McpConnectionDisplay';

export type McpConnectionRow = {
  id: string;
  name: string;
  scope: string;
  status: string;
  configured: boolean;
  canManage: boolean;
  config: any;
};

type StatusFilter = 'all' | 'active' | 'needs_auth' | 'inactive';

export default function McpConnectionTableCard({
  rows,
  skills,
  toolCount,
  busy,
  administrator,
  onReload,
  onAdd,
  onEdit,
  onOpenCredential,
  onRevokeAuth,
  onDiscover,
  onToggleStatus,
  onOpenDetails,
  onOpenSummary,
}: {
  rows: McpConnectionRow[];
  skills: any[];
  toolCount: number;
  busy: boolean;
  administrator: boolean;
  onReload: () => void;
  onAdd: () => void;
  onEdit: (row: McpConnectionRow) => void;
  onOpenCredential: (row: McpConnectionRow) => void;
  onRevokeAuth: (row: McpConnectionRow) => void;
  onDiscover: (row: McpConnectionRow) => void;
  onToggleStatus: (row: McpConnectionRow) => void;
  onOpenDetails: (row: McpConnectionRow) => void;
  onOpenSummary: (row: McpConnectionRow) => void;
}) {
  const { token } = theme.useToken();
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');

  const skillByConnection = useMemo(() => {
    const map = new Map<string, any>();
    for (const s of skills) map.set(s.connectionId, s);
    return map;
  }, [skills]);

  const stats = useMemo(() => {
    let active = 0;
    let needsAuth = 0;
    let inactive = 0;
    for (const r of rows) {
      if (r.status === 'active') active += 1;
      else inactive += 1;
      if (r.config?.authType !== 'none' && !r.configured) needsAuth += 1;
    }
    return { total: rows.length, active, needsAuth, inactive };
  }, [rows]);

  const filteredRows = useMemo(() => {
    const kw = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (statusFilter === 'active' && r.status !== 'active') return false;
      if (statusFilter === 'inactive' && r.status === 'active') return false;
      if (statusFilter === 'needs_auth' && (r.config?.authType === 'none' || r.configured)) return false;
      if (!kw) return true;
      const summary = String(skillByConnection.get(r.id)?.description || '').toLowerCase();
      const endpoint = String(r.config?.endpoint || '').toLowerCase();
      return r.name.toLowerCase().includes(kw) || summary.includes(kw) || endpoint.includes(kw);
    });
  }, [query, rows, skillByConnection, statusFilter]);

  const buildRowMenu = (r: McpConnectionRow, hasSkill: boolean): MenuProps['items'] => {
    const items: MenuProps['items'] = [];
    if (hasSkill) {
      items.push({
        key: 'details',
        icon: <FileTextOutlined />,
        label: '能力与执行说明',
        onClick: () => onOpenDetails(r),
      });
    }
    if (r.canManage && hasSkill) {
      items.push({
        key: 'summary',
        icon: <BulbOutlined />,
        label: 'AI 生成能力摘要',
        onClick: () => onOpenSummary(r),
      });
    }
    if (r.canManage) {
      items.push({
        key: 'discover',
        icon: <SyncOutlined />,
        label: '发现并选择工具',
        disabled: !r.configured || r.status !== 'active',
        onClick: () => onDiscover(r),
      });
    }
    if (r.config?.authType !== 'none') {
      items.push({
        key: 'auth',
        icon: <KeyOutlined />,
        label: r.configured ? '更新本人凭证' : '连接我的账号',
        onClick: () => onOpenCredential(r),
      });
      items.push({
        key: 'revoke',
        icon: <DisconnectOutlined />,
        label: '撤销授权',
        danger: true,
        disabled: !r.configured,
        onClick: () => onRevokeAuth(r),
      });
    }
    if (r.canManage) {
      if (items.length > 0) items.push({ type: 'divider' });
      items.push({
        key: 'edit',
        icon: <SettingOutlined />,
        label: '配置',
        onClick: () => onEdit(r),
      });
      items.push({
        key: 'toggle',
        icon: r.status === 'active' ? <PauseCircleOutlined /> : <PlayCircleOutlined />,
        label: r.status === 'active' ? '停用' : '启用',
        danger: r.status === 'active',
        onClick: () => onToggleStatus(r),
      });
    }
    return items;
  };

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
          <Space size={10} wrap>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 30,
                height: 30,
                borderRadius: 9,
                background: token.colorPrimaryBg,
                color: token.colorPrimary,
                fontSize: 15,
              }}
            >
              <CloudServerOutlined />
            </span>
            <Typography.Text strong style={{ fontSize: 15 }}>
              {administrator ? '工作连接列表' : '外部连接列表'}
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
              {stats.total}
            </span>
            {stats.total > 0 && (
              <Space size={10} style={{ fontSize: 12, color: token.colorTextTertiary, marginLeft: 4 }}>
                <span>启用 {stats.active}</span>
                {stats.needsAuth > 0 && <span style={{ color: token.colorWarning }}>待授权 {stats.needsAuth}</span>}
                <span>已发布工具 {toolCount}</span>
              </Space>
            )}
          </Space>

          <Space size={8} wrap>
            {stats.total > 1 && (
              <Input
                allowClear
                size="middle"
                prefix={<SearchOutlined style={{ color: token.colorTextTertiary }} />}
                placeholder="搜索连接或能力…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                style={{ width: 200, borderRadius: 8 }}
              />
            )}
            <Button icon={<ReloadOutlined />} loading={busy} onClick={onReload} style={{ borderRadius: 8 }}>
              刷新
            </Button>
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={onAdd}
              style={{ borderRadius: 8, fontWeight: 500 }}
            >
              {administrator ? '新增工作连接' : '新增个人连接'}
            </Button>
          </Space>
        </div>
      }
    >
      {stats.total > 2 && (
        <div
          style={{
            padding: '10px 20px',
            borderBottom: `1px solid ${token.colorBorderSecondary}`,
            background: token.colorFillQuaternary,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          <Segmented
            size="small"
            value={statusFilter}
            onChange={(val) => setStatusFilter(val as StatusFilter)}
            options={[
              { label: `全部 ${stats.total}`, value: 'all' },
              { label: `启用 ${stats.active}`, value: 'active' },
              ...(stats.needsAuth > 0 ? [{ label: `待授权 ${stats.needsAuth}`, value: 'needs_auth' }] : []),
              ...(stats.inactive > 0 ? [{ label: `停用 ${stats.inactive}`, value: 'inactive' }] : []),
            ]}
          />
          {query.trim() && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              匹配 {filteredRows.length} 个连接
            </Typography.Text>
          )}
        </div>
      )}

      <Table<McpConnectionRow>
        rowKey="id"
        loading={busy}
        dataSource={filteredRows}
        pagination={false}
        scroll={{ x: 860 }}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                rows.length === 0
                  ? administrator
                    ? '暂未配置工作连接，点击右上角「新增工作连接」开始接入'
                    : '暂未添加外部工具连接，点击右上角「新增个人连接」开始接入'
                  : '没有符合筛选条件的连接'
              }
              style={{ marginBlock: 32 }}
            />
          ),
        }}
        columns={[
          {
            title: '连接',
            dataIndex: 'name',
            width: 240,
            render: (name: string, r) => {
              const isActive = r.status === 'active';
              const endpointDisplay = formatEndpointDisplay(r.config?.endpoint);
              return (
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                  <div
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 10,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                      fontSize: 16,
                      background: !isActive
                        ? token.colorFillSecondary
                        : r.configured
                        ? token.colorPrimaryBg
                        : token.colorWarningBg,
                      color: !isActive
                        ? token.colorTextTertiary
                        : r.configured
                        ? token.colorPrimary
                        : token.colorWarning,
                      border: `1px solid ${
                        !isActive
                          ? token.colorBorderSecondary
                          : r.configured
                          ? token.colorPrimaryBorder
                          : token.colorWarningBorder
                      }`,
                    }}
                  >
                    {r.scope === 'personal' ? <ApiOutlined /> : <CloudServerOutlined />}
                  </div>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <Tooltip title={name}>
                      <Typography.Text
                        strong
                        style={{
                          display: 'block',
                          fontSize: 14,
                          lineHeight: 1.4,
                          color: isActive ? token.colorText : token.colorTextTertiary,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {name}
                      </Typography.Text>
                    </Tooltip>
                    {endpointDisplay && (
                      <Tooltip title={r.config?.endpoint}>
                        <span
                          style={{
                            display: 'block',
                            fontSize: 11.5,
                            fontFamily: MONO_FONT,
                            color: token.colorTextTertiary,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            marginTop: 1,
                          }}
                        >
                          {endpointDisplay}
                        </span>
                      </Tooltip>
                    )}
                  </div>
                </div>
              );
            },
          },
          {
            title: '能力摘要',
            render: (_, r) => (
              <ExpandableSummary
                text={skillByConnection.get(r.id)?.description}
                placeholder={r.status === 'active' ? '尚未发布本人可见的工具' : '连接已停用'}
                rows={2}
                threshold={58}
              />
            ),
          },
          {
            title: '范围与传输',
            width: 155,
            render: (_, r) => (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 5 }}>
                <Tag
                  bordered={false}
                  icon={r.scope === 'personal' ? <UserOutlined /> : <CloudServerOutlined />}
                  color={r.scope === 'personal' ? 'geekblue' : 'purple'}
                  style={{ marginInlineEnd: 0, borderRadius: 6, fontSize: 11.5, lineHeight: '20px', paddingInline: 8 }}
                >
                  {r.scope === 'personal' ? '个人' : '工作'}
                </Tag>
                <span style={{ fontSize: 11, fontFamily: MONO_FONT, color: token.colorTextTertiary, whiteSpace: 'nowrap' }}>
                  Streamable HTTP
                </span>
              </div>
            ),
          },
          {
            title: '状态',
            width: 168,
            render: (_, r) => {
              const isActive = r.status === 'active';
              const isPublic = r.config?.authType === 'none';
              return (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 5 }}>
                  <Badge
                    status={isActive ? 'success' : 'default'}
                    text={
                      <span
                        style={{
                          fontSize: 13,
                          fontWeight: 500,
                          color: isActive ? token.colorText : token.colorTextTertiary,
                        }}
                      >
                        {isActive ? '启用' : '停用'}
                      </span>
                    }
                  />
                  <Tag
                    bordered={false}
                    color={r.configured ? 'success' : 'warning'}
                    icon={r.configured ? <CheckCircleOutlined /> : <KeyOutlined />}
                    style={{
                      marginInlineEnd: 0,
                      borderRadius: 999,
                      fontSize: 11.5,
                      lineHeight: '20px',
                      paddingInline: 9,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {isPublic ? '公开 · 无需凭证' : r.configured ? '本人凭证已设置' : '需要本人授权'}
                  </Tag>
                </div>
              );
            },
          },
          {
            title: '操作',
            width: 200,
            align: 'right' as const,
            render: (_, r) => {
              const hasSkill = skillByConnection.has(r.id);
              const menuItems = buildRowMenu(r, hasSkill);

              let primaryButton = (
                <Button
                  size="small"
                  disabled={!hasSkill}
                  icon={<FileTextOutlined aria-hidden="true" />}
                  onClick={() => onOpenDetails(r)}
                  style={{ borderRadius: 7 }}
                >
                  能力与执行说明
                </Button>
              );

              if (!hasSkill) {
                if (!r.configured && r.config?.authType !== 'none') {
                  primaryButton = (
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      icon={<KeyOutlined />}
                      onClick={() => onOpenCredential(r)}
                      style={{ borderRadius: 7 }}
                    >
                      连接我的账号
                    </Button>
                  );
                } else if (r.canManage && r.configured && r.status === 'active') {
                  primaryButton = (
                    <Button
                      size="small"
                      icon={<SyncOutlined />}
                      onClick={() => onDiscover(r)}
                      style={{ borderRadius: 7 }}
                    >
                      发现并选择工具
                    </Button>
                  );
                } else if (r.canManage) {
                  primaryButton = (
                    <Button
                      size="small"
                      icon={<SettingOutlined />}
                      onClick={() => onEdit(r)}
                      style={{ borderRadius: 7 }}
                    >
                      配置
                    </Button>
                  );
                }
              }

              return (
                <Space size={6} style={{ flexWrap: 'nowrap' }}>
                  {primaryButton}
                  {menuItems && menuItems.length > 0 && (
                    <Dropdown menu={{ items: menuItems }} trigger={['click']} placement="bottomRight">
                      <Tooltip title="更多操作">
                        <Button
                          size="small"
                          aria-label={`${r.name} 更多操作`}
                          icon={<MoreOutlined />}
                          style={{ borderRadius: 7, width: 28, paddingInline: 0 }}
                        />
                      </Tooltip>
                    </Dropdown>
                  )}
                </Space>
              );
            },
          },
        ]}
      />
    </Card>
  );
}
