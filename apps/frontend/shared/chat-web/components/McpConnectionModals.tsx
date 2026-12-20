import type { FormInstance } from 'antd';
import { Button, Form, Input, Modal, Select, Typography, message, theme } from 'antd';
import type { McpConnectionRow } from './McpConnectionTableCard';
import { MONO_FONT } from './McpConnectionDisplay';

export function useMcpPreStyle() {
  const { token } = theme.useToken();
  return {
    maxHeight: 220,
    overflow: 'auto' as const,
    margin: '0 0 12px',
    padding: '12px 14px',
    borderRadius: 10,
    background: token.colorFillAlter,
    border: `1px solid ${token.colorBorderSecondary}`,
    fontFamily: MONO_FONT,
    fontSize: 12,
    lineHeight: 1.6,
    whiteSpace: 'pre-wrap' as const,
    color: token.colorText,
  };
}

export function McpConnectionEditorModal({
  editing,
  form,
  administrator,
  busy,
  onCancel,
  onSubmit,
}: {
  editing: McpConnectionRow | 'new' | null;
  form: FormInstance;
  administrator: boolean;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (data: any) => Promise<void>;
}) {
  const authType = Form.useWatch('authType', form);
  const authLocation = Form.useWatch('authLocation', form);

  return (
    <Modal
      title={editing === 'new' ? '新增外部连接' : '修改连接（将使旧授权失效）'}
      open={!!editing}
      onCancel={onCancel}
      confirmLoading={busy}
      width={560}
      centered
      onOk={async () => {
        const values = await form.validateFields();
        const data = {
          ...values,
          authLocation: values.authType === 'api_key' ? values.authLocation || 'header' : 'header',
          scope: administrator ? 'organization' : 'personal',
          privateHosts: String(values.privateHosts || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        };
        await onSubmit(data);
      }}
    >
      <Form form={form} layout="vertical" style={{ marginTop: 12 }}>
        <Form.Item name="name" label="名称" rules={[{ required: true }]}>
          <Input maxLength={128} placeholder="例如：Windows 桌面执行器" />
        </Form.Item>
        <Form.Item
          name="transport"
          label="传输方式"
          extra="当前仅支持远程 Streamable HTTP；其他方式尚未实现。"
        >
          <Select
            options={[
              { value: 'streamable_http', label: 'Streamable HTTP' },
              { value: 'sse', label: 'HTTP + SSE（旧版，尚未支持）', disabled: true },
              { value: 'stdio', label: 'stdio（本地进程，尚未支持）', disabled: true },
            ]}
          />
        </Form.Item>
        <Form.Item
          name="endpoint"
          label="MCP 服务地址"
          extra="支持 HTTP 和 HTTPS，请填写完整 MCP 路径（如 /mcp）。容器部署的宿主机服务使用 host.docker.internal；配置本机映射后，localhost 会自动转换。API Key 请通过「连接我的账号」单独设置。"
          rules={[
            { required: true },
            { type: 'url' },
            {
              validator: async (_, value) => {
                if (!value) return;
                let url: URL;
                try {
                  url = new URL(value);
                } catch {
                  return;
                }
                if (url.search || url.hash || url.username || url.password) {
                  throw new Error('请移除地址中的凭证、查询参数或片段；API Key 可选择查询参数方式');
                }
              },
            },
          ]}
        >
          <Input placeholder="https://mcp.example.com/mcp 或 http://host.docker.internal:9000/mcp" />
        </Form.Item>
        <Form.Item name="authType" label="认证方式">
          <Select
            options={[
              { value: 'none', label: '无需认证（公开服务）' },
              { value: 'bearer', label: 'Bearer Token' },
              { value: 'api_key', label: 'API Key' },
            ]}
          />
        </Form.Item>
        {authType === 'api_key' && (
          <>
            <Form.Item name="authLocation" label="API Key 位置">
              <Select
                options={[
                  { value: 'header', label: '请求头' },
                  { value: 'query', label: '查询参数' },
                ]}
              />
            </Form.Item>
            {authLocation === 'query' ? (
              <Form.Item
                name="queryParameter"
                label="API Key 参数名"
                extra="按服务要求填写参数名（例如 key），密钥由各用户单独保存。"
                rules={[
                  { required: true },
                  {
                    pattern: /^[A-Za-z][A-Za-z0-9_-]{0,63}$/,
                    message: '字母开头，最多 64 位字母、数字、下划线或连字符',
                  },
                ]}
              >
                <Input placeholder="key" maxLength={64} />
              </Form.Item>
            ) : (
              <Form.Item name="headerName" label="API Key 请求头">
                <Select
                  options={[
                    { value: 'X-API-Key', label: 'X-API-Key' },
                    { value: 'API-Key', label: 'API-Key' },
                  ]}
                />
              </Form.Item>
            )}
          </>
        )}
        {administrator && (
          <Form.Item name="privateHosts" label="内网目标（需已在运维允许名单中）">
            <Input placeholder="精确主机名，逗号分隔" />
          </Form.Item>
        )}
      </Form>
    </Modal>
  );
}

export function McpCredentialModal({
  credential,
  tokenValue,
  expiresAt,
  busy,
  onChangeToken,
  onChangeExpiresAt,
  onCancel,
  onConfirm,
}: {
  credential: McpConnectionRow | null;
  tokenValue: string;
  expiresAt: string;
  busy: boolean;
  onChangeToken: (value: string) => void;
  onChangeExpiresAt: (value: string) => void;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const { token } = theme.useToken();
  return (
    <Modal
      title={`连接我的账号：${credential?.name || ''}`}
      open={!!credential}
      onCancel={onCancel}
      confirmLoading={busy}
      centered
      onOk={async () => {
        if (!tokenValue.trim()) {
          message.warning('请输入凭证');
          return;
        }
        await onConfirm();
      }}
    >
      <div
        style={{
          padding: '10px 12px',
          borderRadius: 10,
          background: token.colorFillAlter,
          border: `1px solid ${token.colorBorderSecondary}`,
          marginBottom: 14,
          fontSize: 12.5,
          lineHeight: 1.6,
          color: token.colorTextSecondary,
        }}
      >
        <div>
          凭证将发送至：
          <Typography.Text code style={{ fontSize: 12, wordBreak: 'break-all' }}>
            {credential?.config?.endpoint}
          </Typography.Text>
        </div>
        <div>仅保存到您自己的凭证库，不会交给模型。</div>
        {credential?.config?.authType === 'api_key' && (
          <div>
            发送方式：
            {credential.config.authLocation === 'query'
              ? `查询参数 ${credential.config.queryParameter}`
              : `请求头 ${credential.config.headerName}`}
            。只填写 API Key 的值。
          </div>
        )}
      </div>
      <Typography.Text strong style={{ display: 'block', marginBottom: 6, fontSize: 13 }}>
        Token / API Key
      </Typography.Text>
      <Input.Password
        value={tokenValue}
        onChange={(e) => onChangeToken(e.target.value)}
        autoComplete="new-password"
        placeholder="服务为您签发的 Token / API Key"
      />
      <Typography.Text strong style={{ display: 'block', marginTop: 14, marginBottom: 6, fontSize: 13 }}>
        有效期（可选）
      </Typography.Text>
      <Input type="datetime-local" value={expiresAt} onChange={(e) => onChangeExpiresAt(e.target.value)} />
    </Modal>
  );
}

export function McpInvokeModal({
  run,
  argumentsText,
  busy,
  onChangeArguments,
  onCancel,
  onConfirm,
}: {
  run: any;
  argumentsText: string;
  busy: boolean;
  onChangeArguments: (value: string) => void;
  onCancel: () => void;
  onConfirm: (args: any) => Promise<void>;
}) {
  const preStyle = useMcpPreStyle();
  return (
    <Modal
      title={`调用工具：${run?.remoteName || ''}`}
      open={!!run}
      onCancel={onCancel}
      confirmLoading={busy}
      width={640}
      centered
      onOk={async () => {
        let args;
        try {
          args = JSON.parse(argumentsText);
        } catch {
          message.error('参数必须是 JSON');
          return;
        }
        await onConfirm(args);
      }}
    >
      <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 6, fontSize: 12 }}>
        参数结构（inputSchema）
      </Typography.Text>
      <pre style={preStyle}>{JSON.stringify(run?.inputSchema, null, 2)}</pre>
      <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 6, fontSize: 12 }}>
        请求参数（JSON）
      </Typography.Text>
      <Input.TextArea
        rows={8}
        value={argumentsText}
        onChange={(e) => onChangeArguments(e.target.value)}
        aria-label="工具 JSON 参数"
        style={{ fontFamily: MONO_FONT, fontSize: 12.5 }}
      />
    </Modal>
  );
}

export function McpResultModal({ result, onClose }: { result: any; onClose: () => void }) {
  const preStyle = useMcpPreStyle();
  return (
    <Modal
      title="调用结果"
      open={!!result}
      onCancel={onClose}
      footer={
        <Button type="primary" onClick={onClose}>
          关闭
        </Button>
      }
      width={760}
      centered
    >
      <pre style={{ ...preStyle, maxHeight: 500, marginBottom: 0 }}>
        {JSON.stringify(result, null, 2)}
      </pre>
    </Modal>
  );
}
