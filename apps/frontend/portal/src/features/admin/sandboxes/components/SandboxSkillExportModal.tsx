import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Empty,
  Input,
  Modal,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import {
  AppstoreOutlined,
  DownloadOutlined,
  FileTextOutlined,
  SearchOutlined,
  UserOutlined,
} from '@ant-design/icons';
import axios from 'axios';
import { useAuthStore } from '@/shared/store/authStore';
import type {
  ExportablePersonalSkill,
  ExportableReportProfile,
  ExportableSharedSkill,
  SandboxExportableSkillsResponse,
} from '../types';

const { Text } = Typography;

export interface SandboxUserOption {
  userId: string;
  label: string;
}

interface SandboxSkillExportModalProps {
  visible: boolean;
  onClose: () => void;
  initialUserId?: string;
  initialTab?: 'shared' | 'personal' | 'profiles';
  userOptions: SandboxUserOption[];
}

function getSandboxAuthHeaders(): Record<string, string> {
  const token = useAuthStore.getState().accessToken;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function resolveFileName(contentDisposition: string | undefined, fallback: string): string {
  if (!contentDisposition) return fallback;
  const starMatch = contentDisposition.match(/filename\*=(?:UTF-8'')?["']?([^"';]+)["']?/i);
  const plainMatch = contentDisposition.match(/filename=["']?([^"';]+)["']?/i);
  const raw = starMatch?.[1] || plainMatch?.[1];
  if (!raw) return fallback;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = window.URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
}

async function extractErrorMessage(err: any): Promise<string> {
  const data = err?.response?.data;
  if (data instanceof Blob) {
    try {
      const text = await data.text();
      const parsed = JSON.parse(text);
      if (parsed?.message) {
        return Array.isArray(parsed.message) ? parsed.message.join('; ') : String(parsed.message);
      }
    } catch {
      // fall back to err.message
    }
  }
  return err?.response?.data?.message || err?.message || '未知错误';
}

export const SandboxSkillExportModal: React.FC<SandboxSkillExportModalProps> = ({
  visible,
  onClose,
  initialUserId,
  initialTab = 'shared',
  userOptions,
}) => {
  const [selectedUserId, setSelectedUserId] = useState<string | undefined>(initialUserId);
  const [activeTab, setActiveTab] = useState<'shared' | 'personal' | 'profiles'>(initialTab);
  const [searchText, setSearchText] = useState('');
  const [includeTests, setIncludeTests] = useState(true);
  const [includeUserProfiles, setIncludeUserProfiles] = useState(true);
  const [stripInstances, setStripInstances] = useState(true);
  const [loading, setLoading] = useState(false);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const fetchSeqRef = useRef(0);
  const [data, setData] = useState<SandboxExportableSkillsResponse>({
    sharedSkills: [],
    personalSkills: [],
    reportProfiles: [],
  });

  useEffect(() => {
    if (visible) {
      setSelectedUserId(initialUserId);
      setActiveTab(initialTab);
      setSearchText('');
    }
  }, [visible, initialUserId, initialTab]);

  const fetchSkills = useCallback(async (userId?: string) => {
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    try {
      const res = await axios.get<SandboxExportableSkillsResponse>('/api/user-sandboxes/skills', {
        params: userId ? { userId } : undefined,
        headers: getSandboxAuthHeaders(),
      });
      if (seq !== fetchSeqRef.current) return;
      setData(
        res.data || {
          sharedSkills: [],
          personalSkills: [],
          reportProfiles: [],
        }
      );
    } catch (err: any) {
      if (seq !== fetchSeqRef.current) return;
      message.error(`加载可导出 Skill 列表失败: ${err.response?.data?.message || err.message}`);
    } finally {
      if (seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (visible) {
      fetchSkills(selectedUserId);
    }
  }, [visible, selectedUserId, fetchSkills]);

  const handleDownloadSkill = async (scope: 'shared' | 'personal', name: string) => {
    const key = `${scope}:${name}`;
    setDownloadingKey(key);
    try {
      const sharedMeta =
        scope === 'shared' ? data.sharedSkills.find((s) => s.name === name) : undefined;
      const supportsProfiles = Boolean(
        sharedMeta?.supportsUserProfiles ?? (sharedMeta && sharedMeta.profilesCount > 0)
      );
      const mergeProfiles =
        scope === 'shared' &&
        supportsProfiles &&
        Boolean(selectedUserId) &&
        includeUserProfiles &&
        data.reportProfiles.length > 0;
      const res = await axios.get<Blob>('/api/user-sandboxes/skills/export', {
        params: {
          scope,
          name,
          userId: scope === 'personal' || mergeProfiles ? selectedUserId : undefined,
          includeTests: String(includeTests),
          includeUserProfiles: String(mergeProfiles),
          stripInstances: String(stripInstances),
        },
        headers: getSandboxAuthHeaders(),
        responseType: 'blob',
      });
      const fileName = resolveFileName(res.headers['content-disposition'], `${name}.zip`);
      triggerBlobDownload(res.data, fileName);
      message.success(`已导出完整 Skill 包: ${fileName}`);
    } catch (err: any) {
      message.error(`导出 Skill 失败: ${await extractErrorMessage(err)}`);
    } finally {
      setDownloadingKey(null);
    }
  };

  const handleDownloadProfile = async (profileId: string) => {
    if (!selectedUserId) return;
    const key = `profile:${profileId}`;
    setDownloadingKey(key);
    try {
      const res = await axios.get<Blob>('/api/user-sandboxes/report-profiles/export', {
        params: {
          userId: selectedUserId,
          profileId,
          stripInstances: String(stripInstances),
        },
        headers: getSandboxAuthHeaders(),
        responseType: 'blob',
      });
      const fileName = resolveFileName(res.headers['content-disposition'], `${profileId}.json`);
      triggerBlobDownload(res.data, fileName);
      message.success(`已导出自定义报表模板: ${fileName}`);
    } catch (err: any) {
      message.error(`导出报表模板失败: ${await extractErrorMessage(err)}`);
    } finally {
      setDownloadingKey(null);
    }
  };

  const keyword = searchText.trim().toLowerCase();

  const filteredSharedSkills = useMemo(() => {
    if (!keyword) return data.sharedSkills;
    return data.sharedSkills.filter(
      (s) =>
        s.name.toLowerCase().includes(keyword) ||
        (s.zhName || '').toLowerCase().includes(keyword) ||
        s.description.toLowerCase().includes(keyword) ||
        s.tags.some((t) => t.toLowerCase().includes(keyword))
    );
  }, [data.sharedSkills, keyword]);

  const filteredPersonalSkills = useMemo(() => {
    if (!keyword) return data.personalSkills;
    return data.personalSkills.filter(
      (s) =>
        s.name.toLowerCase().includes(keyword) ||
        s.displayName.toLowerCase().includes(keyword) ||
        s.description.toLowerCase().includes(keyword)
    );
  }, [data.personalSkills, keyword]);

  const filteredProfiles = useMemo(() => {
    if (!keyword) return data.reportProfiles;
    return data.reportProfiles.filter(
      (p) =>
        p.profileId.toLowerCase().includes(keyword) ||
        p.domainName.toLowerCase().includes(keyword) ||
        p.description.toLowerCase().includes(keyword)
    );
  }, [data.reportProfiles, keyword]);

  const sharedColumns = [
    {
      title: 'Skill 名称',
      dataIndex: 'name',
      key: 'name',
      width: 220,
      render: (_: string, record: ExportableSharedSkill) => (
        <Space direction="vertical" size={2}>
          <Space size={6} wrap>
            <Text strong>{record.name}</Text>
            {(record.supportsUserProfiles || record.profilesCount > 0) && (
              <Tag color="purple" style={{ margin: 0, fontSize: 11 }}>
                可迁移
              </Tag>
            )}
          </Space>
          {record.zhName && (
            <Text type="secondary" style={{ fontSize: 12 }}>
              {record.zhName}
            </Text>
          )}
        </Space>
      ),
    },
    {
      title: '说明与内置能力',
      dataIndex: 'description',
      key: 'description',
      render: (desc: string, record: ExportableSharedSkill) => (
        <Space direction="vertical" size={4} style={{ width: '100%' }}>
          <Text style={{ fontSize: 12.5 }}>{desc || '无描述'}</Text>
          <Space size={4} wrap>
            <Tag style={{ margin: 0, fontSize: 11 }}>{record.fileCount} 个文件</Tag>
            {record.hasScripts && (
              <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>
                含 scripts
              </Tag>
            )}
            {record.profilesCount > 0 && (
              <Tag color="geekblue" style={{ margin: 0, fontSize: 11 }}>
                内置 {record.profilesCount} 个模板
              </Tag>
            )}
            {(record.supportsUserProfiles || record.profilesCount > 0) &&
              selectedUserId &&
              includeUserProfiles &&
              data.reportProfiles.length > 0 && (
                <Tag color="green" style={{ margin: 0, fontSize: 11 }}>
                  将额外合并用户 {data.reportProfiles.length} 个模板
                </Tag>
              )}
          </Space>
        </Space>
      ),
    },
    {
      title: '操作',
      key: 'action',
      width: 120,
      align: 'right' as const,
      render: (_: unknown, record: ExportableSharedSkill) => (
        <Button
          type="primary"
          size="small"
          icon={<DownloadOutlined />}
          loading={downloadingKey === `shared:${record.name}`}
          onClick={() => handleDownloadSkill('shared', record.name)}
          style={{ borderRadius: 6 }}
        >
          导出 ZIP
        </Button>
      ),
    },
  ];

  const personalColumns = [
    {
      title: '个人 Skill',
      dataIndex: 'name',
      key: 'name',
      width: 220,
      render: (_: string, record: ExportablePersonalSkill) => (
        <Space direction="vertical" size={2}>
          <Space size={6}>
            <Text strong>{record.displayName}</Text>
            {typeof record.version === 'number' && (
              <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>
                v{record.version}
              </Tag>
            )}
          </Space>
          <Text code style={{ fontSize: 11 }}>
            {record.name}
          </Text>
        </Space>
      ),
    },
    {
      title: '描述',
      dataIndex: 'description',
      key: 'description',
      render: (desc: string, record: ExportablePersonalSkill) => (
        <Space direction="vertical" size={4}>
          <Text style={{ fontSize: 12.5 }}>{desc || '无描述'}</Text>
          <Space size={4}>
            <Tag style={{ margin: 0, fontSize: 11 }}>{record.fileCount} 个文件</Tag>
            {record.hasScript && (
              <Tag color="cyan" style={{ margin: 0, fontSize: 11 }}>
                含脚本
              </Tag>
            )}
          </Space>
        </Space>
      ),
    },
    {
      title: '操作',
      key: 'action',
      width: 120,
      align: 'right' as const,
      render: (_: unknown, record: ExportablePersonalSkill) => (
        <Button
          type="primary"
          size="small"
          icon={<DownloadOutlined />}
          loading={downloadingKey === `personal:${record.name}`}
          onClick={() => handleDownloadSkill('personal', record.name)}
          style={{ borderRadius: 6 }}
        >
          导出 ZIP
        </Button>
      ),
    },
  ];

  const profileColumns = [
    {
      title: '模板 ID / 领域名',
      dataIndex: 'profileId',
      key: 'profileId',
      width: 240,
      render: (_: string, record: ExportableReportProfile) => (
        <Space direction="vertical" size={2}>
          <Space size={6}>
            <Text strong>{record.domainName}</Text>
            <Tag color={record.status === 'active' ? 'success' : 'default'} style={{ margin: 0, fontSize: 11 }}>
              {record.status}
            </Tag>
          </Space>
          <Text code style={{ fontSize: 11 }}>
            {record.profileId}
          </Text>
        </Space>
      ),
    },
    {
      title: '说明',
      dataIndex: 'description',
      key: 'description',
      render: (desc: string, record: ExportableReportProfile) => (
        <Space direction="vertical" size={4}>
          <Text style={{ fontSize: 12.5 }}>{desc || '无描述'}</Text>
          <Tag style={{ margin: 0, fontSize: 11 }}>
            观测行样例: {record.referenceRowsCount} 条{stripInstances ? '（导出将清空）' : ''}
          </Tag>
        </Space>
      ),
    },
    {
      title: '操作',
      key: 'action',
      width: 120,
      align: 'right' as const,
      render: (_: unknown, record: ExportableReportProfile) => (
        <Button
          size="small"
          icon={<FileTextOutlined />}
          loading={downloadingKey === `profile:${record.profileId}`}
          onClick={() => handleDownloadProfile(record.profileId)}
          style={{ borderRadius: 6 }}
        >
          导出 JSON
        </Button>
      ),
    },
  ];

  return (
    <Modal
      title={
        <Space size={8}>
          <AppstoreOutlined style={{ color: '#1677ff' }} />
          <Text strong>导出沙箱 Skill 包</Text>
          {selectedUserId && (
            <Tag color="blue" icon={<UserOutlined />}>
              {userOptions.find((u) => u.userId === selectedUserId)?.label || selectedUserId}
            </Tag>
          )}
        </Space>
      }
      open={visible}
      onCancel={onClose}
      footer={
        <Button onClick={onClose} style={{ borderRadius: 6 }}>
          关闭
        </Button>
      }
      width={860}
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 14, borderRadius: 8 }}
        message="自动剔除 __pycache__ / .pyc / .DS_Store 等运行时缓存文件，打包为可直接迁移到其他 Agent 环境或平台导入的完整包。"
      />

      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 12,
          marginBottom: 14,
        }}
      >
        <Space wrap size={10}>
          <Select
            allowClear
            placeholder="选择用户（查看个人 Skill / 自定义模板）"
            value={selectedUserId}
            onChange={(val) => setSelectedUserId(val)}
            style={{ width: 260 }}
            options={userOptions.map((u) => ({
              label: `${u.label} (${u.userId})`,
              value: u.userId,
            }))}
          />
          <Input
            allowClear
            placeholder="搜索 Skill 名称 / 描述..."
            prefix={<SearchOutlined style={{ color: '#8c8c8c' }} />}
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            style={{ width: 220 }}
          />
        </Space>

        <Space wrap size={14}>
          <Tooltip title="打包时是否附带 tests/ 单元测试目录">
            <Space size={6}>
              <Switch size="small" checked={includeTests} onChange={setIncludeTests} />
              <Text style={{ fontSize: 12 }}>含 tests/</Text>
            </Space>
          </Tooltip>
          <Tooltip title="导出 structured-report 或报表模板时清空具体行名样例 reference_rows">
            <Space size={6}>
              <Switch size="small" checked={stripInstances} onChange={setStripInstances} />
              <Text style={{ fontSize: 12 }}>模板脱敏</Text>
            </Space>
          </Tooltip>
          {selectedUserId && (
            <Tooltip title="导出全局 structured-report 时自动将该用户工作区 .report-analyst/_profiles 下的自定义模板合入 profiles/ 目录">
              <Space size={6}>
                <Switch
                  size="small"
                  checked={includeUserProfiles}
                  onChange={setIncludeUserProfiles}
                />
                <Text style={{ fontSize: 12 }}>合并用户报表模板</Text>
              </Space>
            </Tooltip>
          )}
        </Space>
      </div>

      <Tabs
        activeKey={activeTab}
        onChange={(k) => setActiveTab(k as 'shared' | 'personal' | 'profiles')}
        items={[
          {
            key: 'shared',
            label: `全局共享 Skill (${filteredSharedSkills.length})`,
            children: (
              <Table
                size="small"
                rowKey="name"
                loading={loading}
                columns={sharedColumns}
                dataSource={filteredSharedSkills}
                pagination={{ pageSize: 6, hideOnSinglePage: true }}
              />
            ),
          },
          {
            key: 'personal',
            label: `用户个人 Skill (${filteredPersonalSkills.length})`,
            children: selectedUserId ? (
              <Table
                size="small"
                rowKey="name"
                loading={loading}
                columns={personalColumns}
                dataSource={filteredPersonalSkills}
                pagination={{ pageSize: 6, hideOnSinglePage: true }}
                locale={{ emptyText: <Empty description="该用户暂无个人 Skill" /> }}
              />
            ) : (
              <Empty description="请先在上方选择一名用户，以查看其 /knowledge/skills 个人 Skill" />
            ),
          },
          {
            key: 'profiles',
            label: `自定义报表模板 (${filteredProfiles.length})`,
            children: selectedUserId ? (
              <Table
                size="small"
                rowKey="profileId"
                loading={loading}
                columns={profileColumns}
                dataSource={filteredProfiles}
                pagination={{ pageSize: 6, hideOnSinglePage: true }}
                locale={{
                  emptyText: (
                    <Empty description="该用户工作区 .report-analyst/_profiles 暂无自定义模板" />
                  ),
                }}
              />
            ) : (
              <Empty description="请先在上方选择一名用户，以查看其工作区中的自定义报表模板" />
            ),
          },
        ]}
      />
    </Modal>
  );
};
