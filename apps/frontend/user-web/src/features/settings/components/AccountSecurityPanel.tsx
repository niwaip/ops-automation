import React from 'react';
import { App, Button, Card, Form, Input, Space, Typography, theme } from 'antd';
import { LockOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { useMutation } from 'react-query';
import { authApi } from '../../../api';

const { Title, Text } = Typography;

interface ChangePasswordFormValues {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

const PASSWORD_ERROR_MESSAGES: Record<string, string> = {
  'Current password is incorrect': '当前密码不正确',
  'New password must be different from current password': '新密码不能与当前密码相同',
  'New password must be at least 6 characters long': '新密码长度不能少于 6 位',
  'Password login is not configured for this account': '当前账号未配置密码登录方式',
};

function resolveChangePasswordError(error: unknown): string {
  if (!(error instanceof Error) || !error.message) {
    return '修改密码失败，请稍后重试';
  }
  return PASSWORD_ERROR_MESSAGES[error.message] ?? error.message;
}

/**
 * 账号安全与密码修改面板。
 */
export const AccountSecurityPanel: React.FC = () => {
  const { message } = App.useApp();
  const { token } = theme.useToken();
  const [form] = Form.useForm<ChangePasswordFormValues>();

  const changePasswordMutation = useMutation(authApi.changePassword, {
    onSuccess: () => {
      form.resetFields();
      void message.success('密码修改成功');
    },
    onError: (error) => {
      void message.error(resolveChangePasswordError(error));
    },
  });

  const handleFinish = (values: ChangePasswordFormValues) => {
    changePasswordMutation.mutate({
      currentPassword: values.currentPassword,
      newPassword: values.newPassword,
    });
  };

  return (
    <div>
      <div style={{ marginBottom: 24 }}>
        <Title level={4} style={{ margin: '0 0 4px', display: 'flex', alignItems: 'center', gap: 8 }}>
          <SafetyCertificateOutlined style={{ color: token.colorPrimary }} />
          账号安全与登录密码
        </Title>
        <Text type="secondary" style={{ fontSize: 13, lineHeight: 1.6 }}>
          定期更新登录密码可提升账号安全性。修改成功后，下次登录请使用新密码。
        </Text>
      </div>

      <Card
        style={{
          maxWidth: 540,
          borderRadius: 14,
          borderColor: token.colorBorderSecondary,
          boxShadow: '0 2px 8px rgba(0, 0, 0, 0.03)',
        }}
        styles={{ body: { padding: '24px' } }}
      >
        <Form<ChangePasswordFormValues>
          form={form}
          layout="vertical"
          onFinish={handleFinish}
          requiredMark={false}
        >
          <Form.Item
            name="currentPassword"
            label="当前密码"
            rules={[{ required: true, message: '请输入当前密码' }]}
          >
            <Input.Password
              prefix={<LockOutlined />}
              placeholder="请输入当前密码"
              autoComplete="current-password"
              size="large"
            />
          </Form.Item>

          <Form.Item
            name="newPassword"
            label="新密码"
            rules={[
              { required: true, message: '请输入新密码' },
              { min: 6, message: '新密码长度至少为 6 位' },
              { max: 128, message: '新密码长度不能超过 128 位' },
              ({ getFieldValue }) => ({
                validator(_, value) {
                  if (!value || getFieldValue('currentPassword') !== value) {
                    return Promise.resolve();
                  }
                  return Promise.reject(new Error('新密码不能与当前密码相同'));
                },
              }),
            ]}
          >
            <Input.Password
              prefix={<LockOutlined />}
              placeholder="请输入至少 6 位的新密码"
              autoComplete="new-password"
              size="large"
            />
          </Form.Item>

          <Form.Item
            name="confirmPassword"
            label="确认新密码"
            dependencies={['newPassword']}
            rules={[
              { required: true, message: '请再次输入新密码' },
              ({ getFieldValue }) => ({
                validator(_, value) {
                  if (!value || getFieldValue('newPassword') === value) {
                    return Promise.resolve();
                  }
                  return Promise.reject(new Error('两次输入的新密码不一致'));
                },
              }),
            ]}
          >
            <Input.Password
              prefix={<LockOutlined />}
              placeholder="请再次输入新密码"
              autoComplete="new-password"
              size="large"
            />
          </Form.Item>

          <Form.Item style={{ marginBottom: 0, marginTop: 8 }}>
            <Space>
              <Button
                type="primary"
                htmlType="submit"
                loading={changePasswordMutation.isLoading}
              >
                确认修改密码
              </Button>
              <Button
                onClick={() => form.resetFields()}
                disabled={changePasswordMutation.isLoading}
              >
                重置
              </Button>
            </Space>
          </Form.Item>
        </Form>
      </Card>
    </div>
  );
};

export default AccountSecurityPanel;
