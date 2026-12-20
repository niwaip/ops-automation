import { useEffect, useState } from 'react';
import {
  ApiOutlined,
  CheckOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  DownOutlined,
  UpOutlined,
} from '@ant-design/icons';
import { Alert, Button, Popconfirm, Space, Tag, Typography, theme } from 'antd';
import type { PendingMcpConfirmation } from '../hooks/usePendingMcpConfirmations';
import { formatMonthDayTime } from '../../../shared/utils/dateText';
import styles from '../pages/DashboardPage.module.css';
import inboxStyles from './InboxList.module.css';

const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

function formatRemaining(expiresAt: string | undefined, nowMs: number): string {
  if (!expiresAt) return '';
  const diffMs = new Date(expiresAt).getTime() - nowMs;
  if (Number.isNaN(diffMs)) return '';
  if (diffMs <= 0) return '已过期';
  const mins = Math.ceil(diffMs / 60000);
  return `${mins} 分钟内有效`;
}

export function McpPendingInterventionList({
  items,
  isError = false,
  busyId,
  onConfirm,
  onCancel,
  onRetry,
}: {
  items: PendingMcpConfirmation[];
  isError?: boolean;
  busyId?: string | null;
  onConfirm?: (invocationId: string) => void;
  onCancel?: (invocationId: string) => void;
  onRetry?: () => void;
}) {
  const { token } = theme.useToken();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!items.length) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, [items.length]);

  const errorBanner = isError ? (
    <Alert
      type="warning"
      showIcon
      message="待确认外部操作加载失败"
      action={
        onRetry ? (
          <Button size="small" onClick={onRetry}>
            重试
          </Button>
        ) : undefined
      }
      style={{ marginBottom: items.length ? 8 : 0 }}
    />
  ) : null;

  if (!items.length) return errorBanner;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {errorBanner}
      {items.map((item) => {
        const isBusy = busyId === item.invocationId;
        const isExpanded = Boolean(expanded[item.invocationId]);
        const argsJson = JSON.stringify(item.result?.arguments ?? {}, null, 2);
        const remaining = formatRemaining(item.expiresAt, nowMs);
        const isExpired = Boolean(item.expiresAt && new Date(item.expiresAt).getTime() <= nowMs);
        const timeText = item.createdAt ? formatMonthDayTime(item.createdAt) : '';

        return (
          <div
            key={item.invocationId}
            className={styles['workbench-todo-item']}
            style={{
              width: '100%',
              borderLeft: `3px solid ${token.colorWarning}`,
            }}
          >
            <div className={inboxStyles['inbox-item-container']}>
              <div className={inboxStyles['inbox-item-header']}>
                <div className={inboxStyles['inbox-item-title-wrapper']}>
                  <Tag
                    color="warning"
                    bordered={false}
                    icon={<ApiOutlined />}
                    style={{ marginInlineEnd: 4, borderRadius: 6 }}
                  >
                    外部操作待确认
                  </Tag>
                  <Typography.Text strong style={{ fontSize: 13.5 }}>
                    {item.connectionName || '外部工具'} / {item.toolName || '未命名工具'}
                  </Typography.Text>
                </div>

                <Space size={6} style={{ flexShrink: 0 }}>
                  {onCancel && (
                    <Button
                      size="small"
                      disabled={isBusy}
                      icon={<CloseOutlined />}
                      onClick={() => onCancel(item.invocationId)}
                    >
                      取消
                    </Button>
                  )}
                  {onConfirm && (
                    <Popconfirm
                      title="确认执行此外部写入操作？"
                      description="将按当前展示的参数执行一次；结果未知时请先核查远端，勿重复提交。"
                      okText="确认执行"
                      cancelText="再看看"
                      okButtonProps={{ danger: true, loading: isBusy }}
                      onConfirm={() => onConfirm(item.invocationId)}
                    >
                      <Button
                        size="small"
                        type="primary"
                        danger
                        loading={isBusy}
                        disabled={isExpired}
                        icon={<CheckOutlined />}
                      >
                        确认执行
                      </Button>
                    </Popconfirm>
                  )}
                </Space>
              </div>

              <div
                style={{
                  marginTop: 6,
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: token.colorFillAlter,
                  border: `1px solid ${token.colorBorderSecondary}`,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: isExpanded ? 6 : 0,
                  }}
                >
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    待核对参数（JSON）
                  </Typography.Text>
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0, height: 'auto', fontSize: 12 }}
                    icon={isExpanded ? <UpOutlined /> : <DownOutlined />}
                    onClick={() =>
                      setExpanded((prev) => ({ ...prev, [item.invocationId]: !prev[item.invocationId] }))
                    }
                  >
                    {isExpanded ? '收起' : '展开'}
                  </Button>
                </div>
                <pre
                  style={{
                    margin: 0,
                    maxHeight: isExpanded ? 260 : 76,
                    overflow: 'auto',
                    fontFamily: MONO_FONT,
                    fontSize: 12,
                    lineHeight: 1.5,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    color: token.colorText,
                  }}
                >
                  {argsJson}
                </pre>
              </div>

              <div className={inboxStyles['inbox-item-footer']}>
                <Space size={8} split={<span style={{ opacity: 0.3 }}>|</span>}>
                  <span style={{ fontSize: 12, fontFamily: MONO_FONT, color: token.colorTextTertiary }}>
                    #{item.invocationId.slice(0, 8)}
                  </span>
                  {timeText && (
                    <Space size={4} style={{ fontSize: 12, color: token.colorTextTertiary }}>
                      <ClockCircleOutlined />
                      <span>{timeText}</span>
                    </Space>
                  )}
                  {remaining && (
                    <span style={{ fontSize: 12, color: token.colorWarning }}>{remaining}</span>
                  )}
                </Space>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
