import { useState } from 'react';
import { useQuery, useQueryClient } from 'react-query';
import type { MessageInstance } from 'antd/es/message/interface';
import { apiClient } from '@/api';

export interface PendingMcpConfirmation {
  invocationId: string;
  connectionId: string;
  connectionName?: string;
  bindingId: string;
  toolName?: string;
  status: string;
  createdAt?: string;
  expiresAt?: string;
  result?: {
    arguments?: Record<string, unknown>;
    mode?: string;
  };
}

export const PENDING_MCP_QUERY_KEY = ['mcp-pending-invocations'] as const;

const getErrorMessage = (err: any, fallback: string) =>
  err?.response?.data?.message || err?.message || fallback;

export function usePendingMcpConfirmations(message?: MessageInstance) {
  const queryClient = useQueryClient();
  const [busyId, setBusyId] = useState<string | null>(null);

  const { data, isLoading, isError, refetch } = useQuery<PendingMcpConfirmation[]>(
    PENDING_MCP_QUERY_KEY,
    async () => {
      const list = await apiClient.get<PendingMcpConfirmation[]>('/mcp-integrations/invocations');
      return Array.isArray(list) ? list : [];
    },
    {
      staleTime: 15000,
      refetchInterval: 30000,
    }
  );

  const confirm = async (invocationId: string) => {
    setBusyId(invocationId);
    try {
      const res = await apiClient.post<any>(`/mcp-integrations/invocations/${invocationId}/confirm`);
      await queryClient.invalidateQueries(PENDING_MCP_QUERY_KEY);
      if (res?.status === 'completed') {
        void message?.success('外部操作已确认并执行成功');
      } else if (res?.status === 'outcome_unknown') {
        void message?.warning('已发送执行请求，但远端结果尚未确认，请核查远端状态后再决定是否重试');
      } else if (res?.status === 'tool_error' || res?.status === 'failed' || res?.status === 'contract_changed') {
        void message?.error(`外部操作执行未成功（${res.status}）`);
      } else {
        void message?.success('已提交确认');
      }
      return res;
    } catch (err: any) {
      await queryClient.invalidateQueries(PENDING_MCP_QUERY_KEY);
      void message?.error(getErrorMessage(err, '确认执行失败'));
      return undefined;
    } finally {
      setBusyId(null);
    }
  };

  const cancel = async (invocationId: string) => {
    setBusyId(invocationId);
    try {
      const res = await apiClient.post<any>(`/mcp-integrations/invocations/${invocationId}/cancel`);
      await queryClient.invalidateQueries(PENDING_MCP_QUERY_KEY);
      if (res?.status === 'cancelled') {
        void message?.success('已取消该待确认操作');
      } else {
        void message?.warning(`该操作已处理（当前状态：${res?.status || '未知'}）`);
      }
    } catch (err: any) {
      await queryClient.invalidateQueries(PENDING_MCP_QUERY_KEY);
      void message?.error(getErrorMessage(err, '取消操作失败'));
    } finally {
      setBusyId(null);
    }
  };

  return {
    pendingMcpItems: data ?? [],
    isLoadingPendingMcp: isLoading,
    isPendingMcpError: isError,
    busyMcpId: busyId,
    confirmMcp: confirm,
    cancelMcp: cancel,
    refetchPendingMcp: refetch,
  };
}
