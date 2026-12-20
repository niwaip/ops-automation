import React, { useEffect, useMemo, useState } from 'react';
import { Checkbox, Form, Input, Modal, Radio, Select, Space, Typography } from 'antd';

const { Text } = Typography;

export type ManualInterventionPresetKey = 'mfa' | 'otp' | 'captcha' | 'sso' | 'custom';
export type ManualInterventionBehavior = 'optional_takeover_if_present' | 'stop_if_present';
export type ManualInterventionMethod =
  | 'attribute'
  | 'visible'
  | 'innerText'
  | 'textContent'
  | 'value';

export interface ManualInterventionDraft {
  label: string;
  behavior: ManualInterventionBehavior;
  selector: string;
  method: ManualInterventionMethod;
  attribute: string;
  expectedValue: string;
  precheck: boolean;
  fallbackKeywords: string;
}

const PRESET_MAP: Record<ManualInterventionPresetKey, ManualInterventionDraft> = {
  mfa: {
    label: 'MFA认证',
    behavior: 'optional_takeover_if_present',
    selector: 'body',
    method: 'attribute',
    attribute: 'data-auth-stage',
    expectedValue: 'mfa',
    precheck: true,
    fallbackKeywords:
      'mfa,otp,two factor,multi factor,verification code,one time code,authenticator,验证码,二次验证,双重认证,双因素,多因素',
  },
  otp: {
    label: '短信或邮箱验证码',
    behavior: 'optional_takeover_if_present',
    selector: 'input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="code" i]',
    method: 'visible',
    attribute: '',
    expectedValue: 'true',
    precheck: false,
    fallbackKeywords: 'one time code,sms code,email code,otp,验证码,短信验证,邮箱验证,認証コード',
  },
  captcha: {
    label: '图形验证码或滑块',
    behavior: 'optional_takeover_if_present',
    selector: '[class*="captcha" i], [id*="captcha" i], iframe[src*="captcha" i]',
    method: 'visible',
    attribute: '',
    expectedValue: 'true',
    precheck: false,
    fallbackKeywords: 'captcha,recaptcha,hcaptcha,turnstile,滑块,图形验证,人机验证,セキュリティ',
  },
  sso: {
    label: 'SSO登录失效',
    behavior: 'optional_takeover_if_present',
    selector: 'input[type="password"]',
    method: 'visible',
    attribute: '',
    expectedValue: 'true',
    precheck: true,
    fallbackKeywords: 'sign in,log in,session expired,重新登录,登录已过期,セッション',
  },
  custom: {
    label: '特定人工处理',
    behavior: 'optional_takeover_if_present',
    selector: 'body',
    method: 'innerText',
    attribute: '',
    expectedValue: '',
    precheck: false,
    fallbackKeywords: '',
  },
};

export const buildManualInterventionToken = (draft: ManualInterventionDraft): string => {
  const label = (draft.label.trim() || '人工介入').replace(/[|\]]/g, '');
  const parts: string[] = [`behavior=${draft.behavior}`];

  const selector = draft.selector.trim().replace(/[|\]]/g, '');
  if (selector) {
    parts.push(`selector=${selector}`);
    parts.push(`method=${draft.method}`);
    if (draft.method === 'attribute' && draft.attribute.trim()) {
      parts.push(`attribute=${draft.attribute.trim().replace(/[|\]]/g, '')}`);
    }
    if (draft.expectedValue.trim()) {
      parts.push(`expect=${draft.expectedValue.trim().replace(/[|\]]/g, '')}`);
    }
    if (draft.precheck) {
      parts.push('precheck=true');
    }
  }

  const keywords = draft.fallbackKeywords
    .split(/[,，\n]/)
    .map((item) => item.trim().replace(/[|\]]/g, ''))
    .filter(Boolean);
  if (keywords.length > 0) {
    parts.push(`fallbackPattern=${keywords.join(',')}`);
  }

  return `[人工介入:${label}|${parts.join('|')}]`;
};

export interface ManualInterventionModalProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: (token: string, draft: ManualInterventionDraft) => void;
}

const ManualInterventionModal: React.FC<ManualInterventionModalProps> = ({
  open,
  onCancel,
  onConfirm,
}) => {
  const [preset, setPreset] = useState<ManualInterventionPresetKey>('mfa');
  const [draft, setDraft] = useState<ManualInterventionDraft>(PRESET_MAP.mfa);

  useEffect(() => {
    if (open) {
      setPreset('mfa');
      setDraft(PRESET_MAP.mfa);
    }
  }, [open]);

  const tokenPreview = useMemo(() => buildManualInterventionToken(draft), [draft]);

  const handlePresetChange = (nextPreset: ManualInterventionPresetKey) => {
    setPreset(nextPreset);
    setDraft(PRESET_MAP[nextPreset]);
  };

  const canSubmit =
    Boolean(draft.label.trim()) &&
    (draft.method !== 'attribute' || Boolean(draft.attribute.trim()));

  return (
    <Modal
      title="配置人工介入点"
      open={open}
      onCancel={onCancel}
      onOk={() => onConfirm(tokenPreview, draft)}
      okText="插入介入点"
      cancelText="取消"
      okButtonProps={{ disabled: !canSubmit }}
      width={620}
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <div>
          <Text strong>快捷场景模板</Text>
          <div style={{ marginTop: 8 }}>
            <Radio.Group
              value={preset}
              onChange={(event) =>
                handlePresetChange(event.target.value as ManualInterventionPresetKey)
              }
              optionType="button"
              buttonStyle="solid"
              options={[
                { label: 'MFA认证', value: 'mfa' },
                { label: 'OTP验证码', value: 'otp' },
                { label: '验证码/滑块', value: 'captcha' },
                { label: 'SSO失效', value: 'sso' },
                { label: '自定义', value: 'custom' },
              ]}
            />
          </div>
        </div>

        <Form layout="vertical" size="small">
          <Form.Item label="介入点名称" required style={{ marginBottom: 10 }}>
            <Input
              value={draft.label}
              onChange={(event) => setDraft((prev) => ({ ...prev, label: event.target.value }))}
              placeholder="例如：MFA认证 / 财务二次确认"
            />
          </Form.Item>

          <Form.Item label="触发后的处理策略" style={{ marginBottom: 10 }}>
            <Radio.Group
              value={draft.behavior}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  behavior: event.target.value as ManualInterventionBehavior,
                }))
              }
              options={[
                { label: '出现时暂停并人工接管', value: 'optional_takeover_if_present' },
                { label: '出现时停止自动执行', value: 'stop_if_present' },
              ]}
            />
          </Form.Item>

          <Space style={{ width: '100%' }} size={8} align="start">
            <Form.Item label="检测选择器" style={{ flex: 1, minWidth: 260, marginBottom: 10 }}>
              <Input
                value={draft.selector}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, selector: event.target.value }))
                }
                placeholder="例如：body 或 #mfa-panel"
              />
            </Form.Item>
            <Form.Item label="读取方式" style={{ width: 150, marginBottom: 10 }}>
              <Select
                value={draft.method}
                onChange={(value) => setDraft((prev) => ({ ...prev, method: value }))}
                options={[
                  { label: 'attribute', value: 'attribute' },
                  { label: 'visible', value: 'visible' },
                  { label: 'innerText', value: 'innerText' },
                  { label: 'textContent', value: 'textContent' },
                  { label: 'value', value: 'value' },
                ]}
              />
            </Form.Item>
          </Space>

          <Space style={{ width: '100%' }} size={8} align="start">
            {draft.method === 'attribute' ? (
              <Form.Item label="属性名" required style={{ width: 200, marginBottom: 10 }}>
                <Input
                  value={draft.attribute}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, attribute: event.target.value }))
                  }
                  placeholder="例如：data-auth-stage"
                />
              </Form.Item>
            ) : null}
            <Form.Item label="命中期望值" style={{ flex: 1, minWidth: 180, marginBottom: 10 }}>
              <Input
                value={draft.expectedValue}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, expectedValue: event.target.value }))
                }
                placeholder={draft.method === 'visible' ? 'true' : '例如：mfa'}
              />
            </Form.Item>
          </Space>

          <Form.Item label="兜底文本关键字（逗号分隔）" style={{ marginBottom: 8 }}>
            <Input.TextArea
              value={draft.fallbackKeywords}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, fallbackKeywords: event.target.value }))
              }
              autoSize={{ minRows: 2, maxRows: 3 }}
              placeholder="主信号为空时按页面文本兜底检测，例如：验证码, otp, mfa"
            />
          </Form.Item>

          <Checkbox
            checked={draft.precheck}
            onChange={(event) => setDraft((prev) => ({ ...prev, precheck: event.target.checked }))}
          >
            作为前置检查（在录制步骤开始前先检测一次）
          </Checkbox>
        </Form>

        <div>
          <Text type="secondary" style={{ fontSize: 12 }}>
            将插入的控制符（兼容现有后端解析）：
          </Text>
          <pre
            style={{
              marginTop: 4,
              marginBottom: 0,
              padding: 8,
              borderRadius: 6,
              background: '#0f172a',
              color: '#e2e8f0',
              fontSize: 11,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
            }}
          >
            {tokenPreview}
          </pre>
        </div>
      </Space>
    </Modal>
  );
};

export default ManualInterventionModal;
