import { useEffect, useMemo, useState } from 'react';
import { ConfigProvider, Form, Space, Tag, Typography, message, theme } from 'antd';
import { InfoCircleOutlined } from '@ant-design/icons';
import McpSkillDetailsModal, { type McpSkillSelection } from './McpSkillDetailsModal';
import McpSummaryEditor from './McpSummaryEditor';
import McpToolSelectionModal, { type McpDiscoveredTool, type McpToolPolicy } from './McpToolSelectionModal';
import McpSelectedToolsCard from './McpSelectedToolsCard';
import McpConnectionTableCard, { type McpConnectionRow } from './McpConnectionTableCard';
import {
  McpConnectionEditorModal,
  McpCredentialModal,
  McpInvokeModal,
  McpResultModal,
} from './McpConnectionModals';

interface Api {
  get<T = any>(path: string): Promise<T>;
  post<T = any>(path: string, data?: any): Promise<T>;
  put<T = any>(path: string, data: any): Promise<T>;
  delete<T = any>(path: string): Promise<T>;
}

const base = '/mcp-integrations';
const errorMessage = (e: any) => e?.response?.data?.message || e?.message || '操作失败';

export default function McpConnectionsPanel({ api, administrator = false }: { api: Api; administrator?: boolean }) {
  const { token } = theme.useToken();
  const [rows, setRows] = useState<McpConnectionRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [form] = Form.useForm();
  const [editing, setEditing] = useState<McpConnectionRow | 'new' | null>(null);
  const [credential, setCredential] = useState<McpConnectionRow | null>(null);
  const [tokenValue, setTokenValue] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [tools, setTools] = useState<McpDiscoveredTool[]>([]);
  const [discovery, setDiscovery] = useState<McpConnectionRow | null>(null);
  const [selected, setSelected] = useState<Record<string, McpToolPolicy>>({});
  const [available, setAvailable] = useState<any[]>([]);
  const [run, setRun] = useState<any>(null);
  const [argumentsText, setArgumentsText] = useState('{}');
  const [result, setResult] = useState<any>(null);
  const [skills, setSkills] = useState<any[]>([]);
  const [skillDetails, setSkillDetails] = useState<McpSkillSelection | null>(null);
  const [summaryTarget, setSummaryTarget] = useState<McpConnectionRow | null>(null);

  const reload = async () => {
    setBusy(true);
    try {
      const [connections, personal, work, personalSkills, workSkills] = await Promise.all([
        api.get<McpConnectionRow[]>(`${base}/connections`),
        api.get<any[]>(`${base}/tools?mode=personal&view=index`),
        api.get<any[]>(`${base}/tools?mode=work&view=index`),
        api.get<any[]>(`${base}/skills?mode=personal`),
        api.get<any[]>(`${base}/skills?mode=work`),
      ]);
      setRows(connections);
      setAvailable([...personal, ...work]);
      setSkills([...personalSkills, ...workSkills]);
    } catch (e) {
      message.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void reload();
  }, [api]);

  const action = async (fn: () => Promise<any>) => {
    setBusy(true);
    try {
      const value = await fn();
      await reload();
      return value;
    } catch (e) {
      message.error(errorMessage(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  const openEditor = (row: McpConnectionRow | 'new') => {
    setEditing(row);
    form.resetFields();
    form.setFieldsValue(
      row === 'new'
        ? {
            transport: 'streamable_http',
            authType: 'bearer',
            authLocation: 'header',
            queryParameter: 'key',
            headerName: 'X-API-Key',
            timeoutMs: 15000,
          }
        : {
            transport: 'streamable_http',
            authLocation: 'header',
            queryParameter: 'key',
            name: row.name,
            ...row.config,
            privateHosts: row.config.privateHosts?.join(','),
          }
    );
  };

  const discover = async (row: McpConnectionRow) => {
    const value = await action(() => api.post<any>(`${base}/connections/${row.id}/discover`));
    if (value) {
      setTools(value.tools);
      setSelected({});
      setDiscovery(row);
    }
  };

  const prepareRun = async (tool: any) => {
    const connection = rows.find((row) => row.id === tool.connectionId);
    if (!connection) return;
    setBusy(true);
    try {
      const detail = await api.get<any>(
        `${base}/skills/mcp-${connection.id}/tools/${encodeURIComponent(tool.remoteName)}?mode=${connection.scope === 'personal' ? 'personal' : 'work'}`
      );
      setRun({ ...tool, inputSchema: detail.inputSchema });
      setArgumentsText('{}');
    } catch (e) {
      message.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const scopedRows = useMemo(
    () => rows.filter((r) => !administrator || r.scope === 'organization'),
    [administrator, rows]
  );
  const scopedConnectionIds = useMemo(() => new Set(scopedRows.map((r) => r.id)), [scopedRows]);
  const scopedTools = useMemo(
    () => available.filter((t) => scopedConnectionIds.has(t.connectionId)),
    [available, scopedConnectionIds]
  );

  return (
    <ConfigProvider
      button={{ autoInsertSpace: false }}
      theme={{
        components: {
          Table: {
            headerBg: token.colorFillAlter,
            headerColor: token.colorTextSecondary,
            headerSplitColor: 'transparent',
            rowHoverBg: token.colorFillQuaternary,
            borderColor: token.colorBorderSecondary,
            cellPaddingBlock: 16,
            cellPaddingInline: 18,
          },
        },
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18, width: '100%' }}>
        {/* 统一主色系提示横幅 */}
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 14,
            padding: '14px 18px',
            borderRadius: 14,
            background: token.colorBgContainer,
            border: `1px solid ${token.colorBorderSecondary}`,
            borderLeft: `3px solid ${token.colorPrimary}`,
            boxShadow: '0 2px 8px rgba(0, 0, 0, 0.03)',
          }}
        >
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
              flexShrink: 0,
              marginTop: 1,
            }}
          >
            <InfoCircleOutlined />
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8,
                marginBottom: 4,
              }}
            >
              <Typography.Text strong style={{ fontSize: 14, color: token.colorText }}>
                {administrator
                  ? '工作连接由管理员配置，调用使用各用户自己的账号'
                  : '个人连接由您管理；工作连接由管理员发布，您只需连接自己的账号'}
              </Typography.Text>
              <Space size={6} wrap>
                <Tag
                  bordered={false}
                  style={{
                    marginInlineEnd: 0,
                    borderRadius: 999,
                    background: token.colorFillSecondary,
                    color: token.colorTextSecondary,
                    fontSize: 11.5,
                  }}
                >
                  Streamable HTTP
                </Tag>
                <Tag
                  bordered={false}
                  style={{
                    marginInlineEnd: 0,
                    borderRadius: 999,
                    background: token.colorFillSecondary,
                    color: token.colorTextSecondary,
                    fontSize: 11.5,
                  }}
                >
                  无需认证 / Bearer / API Key
                </Tag>
                <Tag bordered={false} color="warning" style={{ marginInlineEnd: 0, borderRadius: 999, fontSize: 11.5 }}>
                  写入操作需确认
                </Tag>
              </Space>
            </div>
            <Typography.Text type="secondary" style={{ fontSize: 12.5, lineHeight: 1.65 }}>
              传输方式仅支持 Streamable HTTP；stdio（本地进程）与旧版 HTTP+SSE 尚未支持。认证支持无需认证、Bearer Token
              和 API Key（请求头或查询参数）。连接测试不代表数据库权限已核验。写入和未知操作需在对话卡片或工作台 GTD
              收集箱「待介入」中核对参数后确认。
            </Typography.Text>
          </div>
        </div>

        <McpConnectionTableCard
          rows={scopedRows}
          skills={skills}
          toolCount={scopedTools.length}
          busy={busy}
          administrator={administrator}
          onReload={() => void reload()}
          onAdd={() => openEditor('new')}
          onEdit={(r) => openEditor(r)}
          onOpenCredential={(r) => {
            setTokenValue('');
            setExpiresAt('');
            setCredential(r);
          }}
          onRevokeAuth={(r) => void action(() => api.delete(`${base}/connections/${r.id}/authorization`))}
          onDiscover={(r) => void discover(r)}
          onToggleStatus={(r) =>
            void action(() => api.post(`${base}/connections/${r.id}/status`, { disabled: r.status === 'active' }))
          }
          onOpenDetails={(r) => setSkillDetails({ id: `mcp-${r.id}`, name: r.name, scope: r.scope })}
          onOpenSummary={(r) => setSummaryTarget(r)}
        />

        <McpSelectedToolsCard
          tools={scopedTools}
          connections={scopedRows}
          busy={busy}
          onInvoke={(t) => void prepareRun(t)}
        />

        <McpConnectionEditorModal
          editing={editing}
          form={form}
          administrator={administrator}
          busy={busy}
          onCancel={() => setEditing(null)}
          onSubmit={async (data) => {
            const value = await action(() =>
              editing === 'new'
                ? api.post(`${base}/connections`, data)
                : api.put(`${base}/connections/${(editing as McpConnectionRow).id}`, data)
            );
            if (value) setEditing(null);
          }}
        />

        <McpCredentialModal
          credential={credential}
          tokenValue={tokenValue}
          expiresAt={expiresAt}
          busy={busy}
          onChangeToken={setTokenValue}
          onChangeExpiresAt={setExpiresAt}
          onCancel={() => {
            setCredential(null);
            setTokenValue('');
          }}
          onConfirm={async () => {
            const value = await action(() =>
              api.put(`${base}/connections/${credential!.id}/authorization`, {
                token: tokenValue,
                ...(expiresAt ? { expiresAt: new Date(expiresAt).toISOString() } : {}),
              })
            );
            if (value) {
              setCredential(null);
              setTokenValue('');
            }
          }}
        />

        <McpToolSelectionModal
          open={!!discovery}
          connectionName={discovery?.name || ''}
          scope={discovery?.scope}
          tools={tools}
          selected={selected}
          busy={busy}
          onChangeSelected={setSelected}
          onCancel={() => setDiscovery(null)}
          onConfirm={async () => {
            const value = await action(() =>
              api.post(`${base}/connections/${discovery!.id}/publish`, {
                tools: Object.entries(selected).map(([name, policy]) => ({ name, ...policy })),
              })
            );
            if (value) setDiscovery(null);
          }}
        />

        <McpInvokeModal
          run={run}
          argumentsText={argumentsText}
          busy={busy}
          onChangeArguments={setArgumentsText}
          onCancel={() => setRun(null)}
          onConfirm={async (args) => {
            const c = rows.find((r) => r.id === run.connectionId);
            const value = await action(() =>
              api.post(`${base}/tools/${run.id}/invoke`, {
                arguments: args,
                requestKey: crypto.randomUUID(),
                mode: c?.scope === 'organization' ? 'work' : 'personal',
              })
            );
            if (value) {
              setRun(null);
              setResult(value);
            }
          }}
        />

        <McpResultModal result={result} onClose={() => setResult(null)} />

        <McpSkillDetailsModal api={api} selection={skillDetails} onClose={() => setSkillDetails(null)} />

        {summaryTarget && (
          <McpSummaryEditor
            api={api}
            connectionId={summaryTarget.id}
            name={summaryTarget.name}
            autoOpen
            onClose={() => setSummaryTarget(null)}
            onSaved={reload}
          />
        )}
      </div>
    </ConfigProvider>
  );
}
