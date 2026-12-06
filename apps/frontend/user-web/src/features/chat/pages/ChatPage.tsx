import {
  ClearOutlined,
  DeleteOutlined,
  DesktopOutlined,
  FontSizeOutlined,
  MenuUnfoldOutlined,
  PlusOutlined,
  ReloadOutlined,
  WechatOutlined,
} from '@ant-design/icons';
import {
  App,
  Button,
  Dropdown,
  Popconfirm,
  Space,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'react-query';
import {
  type AIModel,
  type UploadedFileDescriptor,
} from '@ops/user-core';
import { chatApi } from '../../../api';
import { ChatMessageList } from '../components/ChatMessageList';
import { ChatSessionSidebar } from '../components/ChatSessionSidebar';
import { ChatStatusAlerts } from '../components/ChatStatusAlerts';
import { UserChatComposer } from '../components/UserChatComposer';
import { useChatPageActions } from '../hooks/useChatPageActions';
import { useChatSessions } from '../hooks/useChatSessions';
import { useChatStreaming } from '../hooks/useChatStreaming';
import { usePassportChatInbox } from '../hooks/usePassportChatInbox';
import {
  useChatStore,
  CHAT_FONT_SIZE_OPTIONS,
  type ChatFontSize,
} from '../chatStore';
import {
  supportsNativeReasoning,
  getModelDefaultReasoningEffort,
  type ReasoningEffort,
} from '@/shared/lib/aiModelReasoning';
import {
  CHAT_SESSION_POLL_INTERVAL,
  CHAT_SESSION_STREAMING_POLL_INTERVAL,
} from '@/shared/config/pollingConfig';
import {
  formatRelativeTime,
  getSessionPreview,
  resolveModelDisplayInfo,
  resolveSessionChannel,
} from '../lib/sessionView';
import {
  getLatestWaitingInputExecutionId,
  resolveMessageTaskStatus,
} from '../lib/taskStatus';
import '../ChatMessage.css';
import styles from './ChatPage.module.css';

const resolveDefaultChatModel = (models: AIModel[]): AIModel | null => {
  if (!models.length) {
    return null;
  }

  const preferredDefault = models.find((model) => {
    const config = model.config as (AIModel['config'] & { default?: boolean }) | undefined;
    return config?.default === true;
  });

  return preferredDefault || models[0] || null;
};


interface ChatPageProps {
  embedded?: boolean;
}

export function ChatPage({ embedded = false }: ChatPageProps) {
  const { message: toast } = App.useApp();
  const currentSession = useChatStore((state) => state.currentSession);
  const prefetchedDraftMessage = useChatStore((state) => state.draftMessage);
  const prefetchedChatMode = useChatStore((state) => state.chatMode);
  const prefetchedDraftExecutionId = useChatStore((state) => state.draftExecutionId);
  const prefetchedDraftFiles = useChatStore((state) => state.draftFiles);
  const prefetchedAutoSend = useChatStore((state) => state.autoSend);
  const clearDraftContext = useChatStore((state) => state.clearDraftContext);
  const setCurrentSession = useChatStore((state) => state.setCurrentSession);
  const fontSize = useChatStore((state) => state.fontSize);
  const setFontSize = useChatStore((state) => state.setFontSize);
  const [draft, setDraft] = useState('');
  const [sentHistory, setSentHistory] = useState<string[]>([]);
  const [pendingExecutionId, setPendingExecutionId] = useState<string | null>(null);
  const [selectedModel, setSelectedModel] = useState<string>('default');
  const [chatMode, setChatMode] = useState<'chat' | 'task'>(() => useChatStore.getState().chatMode);
  const [enableThinking, setEnableThinking] = useState(true);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('medium');
  const [enableWebSearch, setEnableWebSearch] = useState(false);
  const [enableWorkspaceSearch, setEnableWorkspaceSearch] = useState(false);
  const [enableResearch, setEnableResearch] = useState(false);
  const [expandedThoughtMessageId, setExpandedThoughtMessageId] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const notifiedTaskStateKeysRef = useRef<Set<string>>(new Set());

  const modelsQuery = useQuery(['user-web-chat-models'], () => chatApi.getAvailableModels());
  const sessionsQuery = useQuery(['user-web-chat-sessions'], () => chatApi.listSessions(), {
    refetchOnWindowFocus: false,
  });
  const refetchSessions = sessionsQuery.refetch;

  const remoteSessions = sessionsQuery.data || [];
  const remoteSessionIds = useMemo(
    () => new Set(remoteSessions.map((session) => session.id)),
    [remoteSessions]
  );
  const {
    activeMessages,
    appendProgressLog,
    createDraftSession,
    deleteSession,
    clearAllSessions,
    ensureSession,
    isSessionListCollapsed,
    mergeSessionHistory,
    selectedSession,
    selectedSessionId,
    sessionMessages,
    sessionMessagesRef,
    sessions,
    showSessionSidebar,
    snapshotMessageThoughts,
    updateMessage,
    updateSessionMessages,
    updateSessionMeta,
    setIsSessionListCollapsed,
    setSelectedSessionId,
  } = useChatSessions({
    currentSession,
    embedded,
    remoteSessions,
    selectedModel,
    setCurrentSession,
  });
  const selectedSessionIdRef = useRef<string | null>(selectedSessionId);
  selectedSessionIdRef.current = selectedSessionId;

  const {
    clearError,
    error,
    handleStopStreaming,
    handleRunInBackground,
    isSessionStreaming,
    isStreaming,
    runAssistantRequest,
  } = useChatStreaming({
    toast,
    notifiedTaskStateKeysRef,
    sessionMessagesRef,
    appendProgressLog,
    snapshotMessageThoughts,
    updateMessage,
    updateSessionMeta,
    getCurrentSelectedSessionId: () => selectedSessionIdRef.current,
  });

  const isCurrentSessionStreaming = Boolean(
    selectedSessionId && isSessionStreaming(selectedSessionId)
  );

  const selectedSessionNeedsRefresh = useMemo(
    () =>
      activeMessages.some(
        (message) =>
          message.role === 'assistant' &&
          (message.isStreaming ||
            resolveMessageTaskStatus(message) === 'running' ||
            resolveMessageTaskStatus(message) === 'waiting_input' ||
            resolveMessageTaskStatus(message) === 'pending_approval')
      ),
    [activeMessages]
  );

  useEffect(() => {
    if (!selectedSessionNeedsRefresh) {
      return;
    }
    const timer = window.setInterval(() => {
      void refetchSessions({ cancelRefetch: false });
    }, CHAT_SESSION_POLL_INTERVAL);
    return () => window.clearInterval(timer);
  }, [refetchSessions, selectedSessionNeedsRefresh]);

  const selectedSessionHistoryQuery = useQuery(
    ['user-web-chat-history', selectedSessionId],
    () => chatApi.getChatHistory(selectedSessionId!),
    {
      enabled: Boolean(selectedSessionId && remoteSessionIds.has(selectedSessionId)),
      // useChatSessions owns the bounded history cache; do not retain a second
      // full payload for every previously visited session in React Query.
      cacheTime: 0,
      refetchOnWindowFocus: false,
      refetchInterval:
        selectedSessionNeedsRefresh && !isCurrentSessionStreaming ? CHAT_SESSION_STREAMING_POLL_INTERVAL : false,
    }
  );
  const availableModels = useMemo(() => ((modelsQuery.data || []) as AIModel[]) || [], [modelsQuery.data]);
  const selectedModelInfo = useMemo(() => {
    if (selectedModel && selectedModel !== 'default') {
      return availableModels.find((model) => model.id === selectedModel) || null;
    }

    return resolveDefaultChatModel(availableModels);
  }, [availableModels, selectedModel]);
  const nativeReasoningSupported = useMemo(
    () => supportsNativeReasoning(selectedModelInfo),
    [selectedModelInfo]
  );

  const handleModelChange = useCallback((newModelId: string) => {
    setSelectedModel(newModelId);
    const targetModel = newModelId === 'default'
      ? resolveDefaultChatModel(availableModels)
      : availableModels.find((m) => m.id === newModelId);
    if (targetModel && supportsNativeReasoning(targetModel)) {
      const defEffort = getModelDefaultReasoningEffort(targetModel);
      setReasoningEffort(defEffort);
    }
  }, [availableModels]);

  useEffect(() => {
    if (selectedModelInfo && supportsNativeReasoning(selectedModelInfo)) {
      const defEffort = getModelDefaultReasoningEffort(selectedModelInfo);
      setReasoningEffort((prev) => prev || defEffort);
    }
  }, [selectedModelInfo]);

  const thinkingToggleLabel = useMemo(() => {
    if (chatMode === 'chat' && nativeReasoningSupported) {
      return '推理';
    }
    return '思考';
  }, [chatMode, nativeReasoningSupported]);
  const thinkingToggleHint = useMemo(() => {
    if (chatMode === 'chat' && nativeReasoningSupported) {
      return '当前模型支持原生推理，可自由选择思考强度';
    }
    if (chatMode === 'chat') {
      return '当前模型不支持原生推理，将使用思考增强';
    }
    return '任务模式下展示思考过程与中间状态';
  }, [chatMode, nativeReasoningSupported]);
  const nativeReasoningEnabled = chatMode === 'chat' && nativeReasoningSupported && enableThinking;
  const {
    actionLoadingByMessage,
    handleApprove,
    handleCreateSession,
    handleReject,
    handleRetry,
    handleSend,
  } = useChatPageActions({
    activeMessages,
    chatMode,
    clearError,
    createDraftSession,
    draft,
    enableThinking,
    reasoningEffort,
    enableWebSearch,
    enableWorkspaceSearch,
    enableResearch,
    ensureSession,
    isStreaming,
    nativeReasoningEnabled,
    pendingExecutionId,
    runAssistantRequest,
    selectedModel,
    selectedSession,
    setDraft,
    setPendingExecutionId,
    toast,
    updateMessage,
    updateSessionMessages,
    updateSessionMeta,
  });

  // 个人模式专属：点击“后台运行”后解锁输入框，页面视窗不变，旧流继续在当前页面流式输出
  const [isChatBackgroundUnlocked, setIsChatBackgroundUnlocked] = useState(false);

  useEffect(() => {
    if (!isCurrentSessionStreaming) {
      setIsChatBackgroundUnlocked(false);
    }
  }, [isCurrentSessionStreaming]);

  const handleRunInBackgroundModeAware = useCallback(() => {
    if (chatMode === 'task') {
      handleRunInBackground(selectedSessionId || undefined);
      return;
    }

    // 个人模式后台运行：
    // 1. 视窗不变，停留在原页面！
    // 2. 旧流不断开，继续在当前页面流式输出！
    // 3. 不转到 GTD 收集箱！
    // 4. 输入框立刻解锁，允许用户在当前页面继续输入新问题！
    setIsChatBackgroundUnlocked(true);
    toast.info('当前回答已转入后台生成，您可在当前页面继续提问');
  }, [chatMode, handleRunInBackground, selectedSessionId, toast]);

  // Wrap handleSend to push draft into sent history before clearing it
  const handleSendWithHistory = useCallback((files?: UploadedFileDescriptor[], contentOverride?: string) => {
    const textToSave = contentOverride !== undefined ? contentOverride : draft;
    if (handleSend(files, contentOverride) === false) return false;
    if (textToSave.trim()) {
      setSentHistory((prev) => {
        const next = [...prev, textToSave.trim()];
        return next.length > 50 ? next.slice(next.length - 50) : next;
      });
    }
    setIsChatBackgroundUnlocked(false);
    return true;
  }, [draft, handleSend]);

  usePassportChatInbox({
    selectedSessionId, busy: isStreaming, draft, setDraft,
    send: (text) => handleSendWithHistory([], text),
  });

  const handleChatModeChange = useCallback(
    (nextMode: 'chat' | 'task') => {
      if (nextMode === chatMode) {
        return;
      }
      setChatMode(nextMode);
      useChatStore.getState().setChatMode(nextMode);
      setPendingExecutionId(null);
      clearError();
      if (nextMode === 'task') {
        setEnableResearch(false);
      }
      // 切换模式时开启新的对话，避免跨模式历史上下文污染与 Token 暴增
      handleCreateSession();
    },
    [chatMode, clearError, handleCreateSession]
  );

  const handleClearAllSessions = useCallback(async () => {
    clearAllSessions();
    handleCreateSession();
    try {
      if (typeof chatApi.clearAllSessions === 'function') {
        await chatApi.clearAllSessions();
      } else {
        await Promise.allSettled(sessions.map((s) => chatApi.deleteSession(s.id)));
      }
      toast.success('已清理全部会话');
      void refetchSessions();
    } catch {
      try {
        await Promise.allSettled(sessions.map((s) => chatApi.deleteSession(s.id)));
        void refetchSessions();
        toast.success('已清理全部会话');
      } catch {
        toast.error('清理会话失败，请稍后重试');
      }
    }
  }, [clearAllSessions, handleCreateSession, refetchSessions, sessions, toast]);

  const handleToggleThought = useCallback((messageId: string) => {
    setExpandedThoughtMessageId((current) => (current === messageId ? null : messageId));
  }, []);

  const handleApproveRef = useRef(handleApprove);
  handleApproveRef.current = handleApprove;
  const handleApproveExecution = useCallback(
    (messageId: string, executionId: string, effectId?: string, approvedPayloadHash?: string) => {
      void handleApproveRef.current(messageId, executionId, effectId, approvedPayloadHash);
    },
    []
  );

  const handleRejectRef = useRef(handleReject);
  handleRejectRef.current = handleReject;
  const handleRejectExecution = useCallback(
    (messageId: string, executionId: string, effectId?: string) => {
      void handleRejectRef.current(messageId, executionId, effectId);
    },
    []
  );

  const handleRetryRef = useRef(handleRetry);
  handleRetryRef.current = handleRetry;
  const handleRetryExecution = useCallback((message: Parameters<typeof handleRetry>[0]) => {
    void handleRetryRef.current(message);
  }, []);

  useEffect(() => {
    const models = modelsQuery.data || [];
    setSelectedModel((current) => current || models[0]?.id || 'default');
  }, [modelsQuery.data]);

  useEffect(() => {
    if (!prefetchedDraftMessage) {
      return;
    }
    const messageToSend = prefetchedDraftMessage;
    const shouldAutoSend = prefetchedAutoSend;
    setDraft(messageToSend);
    setChatMode(prefetchedChatMode);
    setPendingExecutionId(prefetchedDraftExecutionId);
    clearDraftContext();

    if (shouldAutoSend) {
      const timer = window.setTimeout(() => {
        handleSendWithHistory([], messageToSend);
      }, 100);
      return () => window.clearTimeout(timer);
    }
  }, [
    clearDraftContext,
    handleSendWithHistory,
    prefetchedAutoSend,
    prefetchedChatMode,
    prefetchedDraftExecutionId,
    prefetchedDraftMessage,
  ]);

  useEffect(() => {
    if (prefetchedDraftFiles.length === 0) {
      return;
    }
    setDraft(prefetchedDraftMessage || '');
    setChatMode(prefetchedChatMode);
    setPendingExecutionId(null);
  }, [prefetchedChatMode, prefetchedDraftFiles, prefetchedDraftMessage]);

  useEffect(() => {
    if (!selectedSessionId || !selectedSessionHistoryQuery.data || isStreaming) {
      return;
    }

    mergeSessionHistory(selectedSessionId, selectedSessionHistoryQuery.data, isStreaming);
  }, [isStreaming, mergeSessionHistory, selectedSessionHistoryQuery.data, selectedSessionId]);

  const prevMessagesLengthRef = useRef(activeMessages.length);
  const prevStreamingRef = useRef(isStreaming);

  useEffect(() => {
    const lengthChanged = activeMessages.length !== prevMessagesLengthRef.current;
    const streamingStarted = isStreaming && !prevStreamingRef.current;
    prevMessagesLengthRef.current = activeMessages.length;
    prevStreamingRef.current = isStreaming;

    if (lengthChanged || streamingStarted) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [activeMessages.length, isStreaming]);

  useEffect(() => {
    if (!activeMessages || activeMessages.length === 0) return;
    const historyUserContents = activeMessages
      .filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim())
      .map((m) => m.content.trim());
    if (historyUserContents.length > 0) {
      setSentHistory((prev) => {
        const combined = [...historyUserContents, ...prev];
        const result: string[] = [];
        for (const item of combined) {
          if (item && result[result.length - 1] !== item) {
            result.push(item);
          }
        }
        return result.length > 50 ? result.slice(result.length - 50) : result;
      });
    }
  }, [activeMessages]);

  const placeholder = useMemo(
    () => {
      const waitingExecutionId = getLatestWaitingInputExecutionId(activeMessages);
      if (waitingExecutionId || pendingExecutionId) {
        return '请直接在聊天框补充所需信息，Enter 发送后会继续当前任务';
      }
      return chatMode === 'task'
        ? '例如：/doc 分析工作空间架构 或 /email 总结今日邮件（输入 / 唤起工作技能，! 唤起工作流）'
        : '例如：/ppt 制作商业汇报 或 /research 调研开源模型（输入 / 唤起快捷指令）';
    },
    [activeMessages, chatMode, pendingExecutionId]
  );

  return (
    <div
      className={`${styles['user-chat-page']}${embedded ? ` ${styles.embedded}` : ''}`}
      data-chat-font-size={fontSize}
    >
      {!embedded && isSessionListCollapsed ? (
        <div className={styles['user-chat-sidebar-rail']}>
          <Button
            type="text"
            icon={<MenuUnfoldOutlined />}
            onClick={() => setIsSessionListCollapsed(false)}
            className={styles['user-chat-sidebar-toggle']}
            title="展开会话管理"
          />
          <Button
            type="primary"
            shape="circle"
            icon={<PlusOutlined />}
            onClick={handleCreateSession}
            title="新建会话"
          />
          <Popconfirm
            title="清理全部会话"
            description="清空后所有会话记录无法恢复。"
            overlayStyle={{ maxWidth: 280 }}
            okText="清空"
            cancelText="取消"
            okButtonProps={{ danger: true, size: 'small' }}
            cancelButtonProps={{ size: 'small' }}
            disabled={sessions.length === 0}
            onConfirm={handleClearAllSessions}
          >
            <Tooltip title={sessions.length === 0 ? '暂无会话可清理' : '清理全部会话'} placement="right">
              <Button
                type="text"
                danger
                icon={<ClearOutlined />}
                disabled={sessions.length === 0}
                className={styles['user-chat-sidebar-clear-btn']}
                aria-label="清理全部会话"
              />
            </Tooltip>
          </Popconfirm>
        </div>
      ) : null}

      {showSessionSidebar ? (
        <ChatSessionSidebar
          sessions={sessions}
          availableModels={availableModels}
          selectedSessionId={selectedSessionId}
          isLoading={sessionsQuery.isLoading}
          onSelectSession={setSelectedSessionId}
          onDeleteSession={async (sessionId) => {
            deleteSession(sessionId);
            try {
              await chatApi.deleteSession(sessionId);
              refetchSessions();
            } catch {
              // ignore
            }
          }}
          onClearAllSessions={handleClearAllSessions}
          onRefresh={() => {
            void refetchSessions();
          }}
          onCollapse={() => setIsSessionListCollapsed(true)}
          onCreateSession={handleCreateSession}
          getPreview={(sessionId) => getSessionPreview(sessionMessages[sessionId])}
          formatUpdatedAt={formatRelativeTime}
        />
      ) : null}

      <div className={styles['user-chat-main']}>
        <ChatStatusAlerts
          embedded={embedded}
          modelsError={modelsQuery.error}
          sessionsError={sessionsQuery.error}
          historyError={selectedSessionHistoryQuery.error}
          pageError={error}
        />

        <div
          className={`${styles['user-chat-window-shell']}${embedded ? ` ${styles.embedded}` : ''}`}
          data-chat-font-size={fontSize}
        >
          {selectedSession ? (
            <div className={styles['user-chat-header-bar']}>
              <div className={styles['user-chat-header-info']}>
                {(() => {
                  const channelMeta = resolveSessionChannel(selectedSession);
                  return (
                    <span
                      className={`${styles['session-channel-tag']} ${
                        styles[`channel-${channelMeta.key}`] || ''
                      }`}
                    >
                      {channelMeta.key === 'wechat' ? (
                        <WechatOutlined style={{ marginRight: 4 }} />
                      ) : (
                        <DesktopOutlined style={{ marginRight: 4 }} />
                      )}
                      {channelMeta.badgeText}
                    </span>
                  );
                })()}
                <Typography.Text
                  strong
                  className={styles['user-chat-header-title']}
                  ellipsis={{ tooltip: selectedSession.title || '新对话' }}
                >
                  {selectedSession.title || '新对话'}
                </Typography.Text>
                {(() => {
                  const modelInfo = resolveModelDisplayInfo(selectedSession.modelId, availableModels);
                  if (!modelInfo) return null;
                  return (
                    <Tooltip title={modelInfo.tooltip}>
                      <Tag className={styles['session-model-tag']}>{modelInfo.name}</Tag>
                    </Tooltip>
                  );
                })()}
              </div>
              <Space size={4} className={styles['user-chat-header-actions']}>
                <Dropdown
                  menu={{
                    items: CHAT_FONT_SIZE_OPTIONS.map((opt) => ({
                      key: opt.key,
                      label: (
                        <Space style={{ minWidth: 130, justifyContent: 'space-between' }}>
                          <span style={{ fontWeight: fontSize === opt.key ? 600 : 400 }}>
                            {opt.label}
                          </span>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {opt.description}
                          </Typography.Text>
                        </Space>
                      ),
                    })),
                    selectedKeys: [fontSize],
                    onClick: ({ key }) => setFontSize(key as ChatFontSize),
                  }}
                  trigger={['click']}
                  placement="bottomRight"
                >
                  <Tooltip
                    title={`阅读字体大小 (当前: ${
                      CHAT_FONT_SIZE_OPTIONS.find((o) => o.key === fontSize)?.label || '舒适'
                    })`}
                  >
                    <Button
                      type="text"
                      shape="circle"
                      icon={<FontSizeOutlined />}
                      className={styles['user-chat-header-btn']}
                      aria-label="调整阅读字体大小"
                    />
                  </Tooltip>
                </Dropdown>
                <Tooltip title="新建会话">
                  <Button
                    type="text"
                    shape="circle"
                    icon={<PlusOutlined />}
                    onClick={handleCreateSession}
                    className={styles['user-chat-header-btn']}
                  />
                </Tooltip>
                <Tooltip title="刷新会话">
                  <Button
                    type="text"
                    shape="circle"
                    icon={<ReloadOutlined spin={selectedSessionHistoryQuery.isFetching} />}
                    onClick={() => {
                      void selectedSessionHistoryQuery.refetch();
                      void refetchSessions();
                    }}
                    className={styles['user-chat-header-btn']}
                  />
                </Tooltip>
                <Popconfirm
                  title="删除当前会话"
                  description="删除后当前会话记录无法恢复。"
                  overlayStyle={{ maxWidth: 280 }}
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true, size: 'small' }}
                  cancelButtonProps={{ size: 'small' }}
                  onConfirm={async () => {
                    const sid = selectedSession.id;
                    deleteSession(sid);
                    try {
                      await chatApi.deleteSession(sid);
                      void refetchSessions();
                    } catch {
                      // ignore
                    }
                  }}
                >
                  <Tooltip title="删除会话">
                    <Button
                      type="text"
                      danger
                      shape="circle"
                      icon={<DeleteOutlined />}
                      className={styles['user-chat-header-btn']}
                    />
                  </Tooltip>
                </Popconfirm>
              </Space>
            </div>
          ) : null}

          <ChatMessageList
            actionLoadingByMessage={actionLoadingByMessage}
            activeMessages={activeMessages}
            expandedThoughtMessageId={expandedThoughtMessageId}
            historyLoading={selectedSessionHistoryQuery.isLoading}
            messagesEndRef={messagesEndRef}
            onToggleThought={handleToggleThought}
            onApproveExecution={handleApproveExecution}
            onRejectExecution={handleRejectExecution}
            onRetry={handleRetryExecution}
          />

          <UserChatComposer
            draft={draft}
            onDraftChange={setDraft}
            onSend={handleSendWithHistory}
            onStop={() => {
              setIsChatBackgroundUnlocked(false);
              handleStopStreaming(selectedSessionId || undefined);
            }}
            onRunInBackground={isChatBackgroundUnlocked ? undefined : handleRunInBackgroundModeAware}
            onNewSession={handleCreateSession}
            chatMode={chatMode}
            onChatModeChange={handleChatModeChange}
            enableThinking={enableThinking}
            onEnableThinkingChange={setEnableThinking}
            reasoningEffort={reasoningEffort}
            onReasoningEffortChange={setReasoningEffort}
            enableWebSearch={enableWebSearch}
            onEnableWebSearchChange={setEnableWebSearch}
            enableWorkspaceSearch={enableWorkspaceSearch}
            onEnableWorkspaceSearchChange={setEnableWorkspaceSearch}
            enableResearch={enableResearch}
            onEnableResearchChange={setEnableResearch}
            thinkingLabel={thinkingToggleLabel}
            thinkingHint={thinkingToggleHint}
            nativeReasoningSupported={nativeReasoningSupported}
            selectedModel={selectedModel}
            availableModels={availableModels}
            onModelChange={handleModelChange}
            isStreaming={isChatBackgroundUnlocked ? false : isCurrentSessionStreaming}
            modelsLoading={modelsQuery.isLoading}
            disabled={false}
            placeholder={placeholder}
            sentHistory={sentHistory}
          />
        </div>
      </div>

    </div>
  );
}
