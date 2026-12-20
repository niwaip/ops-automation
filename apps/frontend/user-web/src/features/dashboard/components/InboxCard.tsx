import {
  App,
  Button,
  Card,
  Space,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import { ReloadOutlined } from "@ant-design/icons";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ExecutionDto } from "@ops/user-core";
import { useWorkbenchInbox } from "../hooks/useWorkbenchInbox";
import { usePendingMcpConfirmations } from "../hooks/usePendingMcpConfirmations";
import { InboxList } from "./InboxList";
import styles from "../pages/DashboardPage.module.css";

interface InboxCardProps {
  priorityItems?: ExecutionDto[];
  onOpenExecution?: (executionId: string) => void;
  onViewAllExecutions?: () => void;
  onIgnoreAllPriorityItems?: () => void;
  onIgnorePriorityItem?: (executionId: string) => void;
  onLaunchAiAssistant?: (prompt: string) => void;
  getExecutionDisplayDescription?: (execution: ExecutionDto) => string;
  getExecutionDisplayTime?: (execution: ExecutionDto) => string;
  getSkillDisplayName?: (skillId?: string) => string;
  onTodoCreated?: () => void;
  onRefresh?: () => void;
  isRefreshing?: boolean;
}

export function InboxCard({
  priorityItems = [],
  onOpenExecution,
  onViewAllExecutions,
  onIgnoreAllPriorityItems,
  onIgnorePriorityItem,
  onLaunchAiAssistant,
  getExecutionDisplayDescription,
  getExecutionDisplayTime,
  getSkillDisplayName,
  onTodoCreated,
  onRefresh,
  isRefreshing = false,
}: InboxCardProps) {
  const { message } = App.useApp();
  const { t } = useTranslation("dashboard");
  const [internalRefreshing, setInternalRefreshing] = useState(false);

  const {
    pendingMcpItems,
    isPendingMcpError,
    busyMcpId,
    confirmMcp,
    cancelMcp,
    refetchPendingMcp,
  } = usePendingMcpConfirmations(message);

  const totalInterventionCount = priorityItems.length + pendingMcpItems.length;
  const userSelectedFilterRef = useRef(false);

  const {
    inboxDraft,
    setInboxDraft,
    inboxFilter,
    setInboxFilter,
    inboxItems,
    inboxSummary,
    clarifyingIds,
    isSyncingEmail,
    handleQuickIngest,
    handleClarifyItem,
    handleConvertToTodo,
    handleArchiveItem,
    handleUnarchiveItem,
    handleDeleteItem,
    handleSyncEmail,
    refreshInbox,
  } = useWorkbenchInbox({
    message,
    onTodoCreated,
    defaultFilter: totalInterventionCount > 0 ? "intervention" : "unprocessed",
  });

  useEffect(() => {
    if (!userSelectedFilterRef.current && pendingMcpItems.length > 0 && inboxFilter === "unprocessed") {
      setInboxFilter("intervention");
    }
  }, [inboxFilter, pendingMcpItems.length, setInboxFilter]);

  const handleFilterChange = (next: typeof inboxFilter) => {
    userSelectedFilterRef.current = true;
    setInboxFilter(next);
  };

  const handleRefresh = async () => {
    if (onRefresh) {
      onRefresh();
      return;
    }
    try {
      setInternalRefreshing(true);
      await Promise.all([refreshInbox(), refetchPendingMcp()]);
      void message.success(t("inbox.refresh_success", "已刷新 GTD 收集箱"));
    } finally {
      setInternalRefreshing(false);
    }
  };

  return (
    <Card
      className={`${styles["workbench-panel"]} ${styles["workbench-dual-card"]}`}
      styles={{ body: { display: "flex", flexDirection: "column", flex: 1, minHeight: 0, padding: "14px 18px" } }}
      title={
        <div className={styles["workbench-panel-header"]}>
          <Typography.Text strong className={styles["workbench-panel-title"]}>
            {t("inbox.title", "GTD 收集箱")}
          </Typography.Text>
        </div>
      }
      extra={
        <Space size={6}>
          {totalInterventionCount > 0 ? (
            <Tag
              color={inboxFilter === "intervention" ? "error" : "default"}
              bordered={false}
              style={{ cursor: "pointer" }}
              onClick={() => handleFilterChange("intervention")}
            >
              {t("inbox.pending_intervention", "待介入")} {totalInterventionCount}
            </Tag>
          ) : null}
          {inboxSummary.unprocessed > 0 ? (
            <Tag
              color={inboxFilter === "unprocessed" ? "warning" : "default"}
              bordered={false}
              style={{ cursor: "pointer" }}
              onClick={() => handleFilterChange("unprocessed")}
            >
              {t("inbox.pending_clarification", "待整理")} {inboxSummary.unprocessed}
            </Tag>
          ) : null}
          <Tag
            color={inboxFilter === "clarified_archived" ? "cyan" : "default"}
            bordered={false}
            style={{ cursor: "pointer" }}
            onClick={() => handleFilterChange("clarified_archived")}
          >
            {t("inbox.clarified_archived", "已厘清/归档")} {inboxSummary.clarified + inboxSummary.archived}
          </Tag>
          <Tag
            color={inboxFilter === "all" ? "blue" : "default"}
            bordered={false}
            style={{ cursor: "pointer" }}
            onClick={() => handleFilterChange("all")}
          >
            {t("inbox.all", "全部")} {inboxSummary.total}
          </Tag>
          <Tooltip title={t("inbox.refresh_inbox", "刷新收集箱")}>
            <Button
              type="text"
              size="small"
              icon={<ReloadOutlined spin={isRefreshing || internalRefreshing} />}
              onClick={handleRefresh}
            />
          </Tooltip>
        </Space>
      }
    >
      <div className={styles["workbench-card-body-wrapper"]}>
        <InboxList
          inboxItems={inboxItems}
          inboxFilter={inboxFilter}
          inboxSummary={inboxSummary}
          inboxDraft={inboxDraft}
          clarifyingIds={clarifyingIds}
          isSyncingEmail={isSyncingEmail}
          priorityItems={priorityItems}
          pendingMcpItems={pendingMcpItems}
          isPendingMcpError={isPendingMcpError}
          busyMcpId={busyMcpId}
          onConfirmMcp={(id) => void confirmMcp(id)}
          onCancelMcp={(id) => void cancelMcp(id)}
          onRetryMcp={() => void refetchPendingMcp()}
          onOpenExecution={onOpenExecution}
          onIgnorePriorityItem={onIgnorePriorityItem}
          onIgnoreAllPriorityItems={onIgnoreAllPriorityItems}
          onViewAllExecutions={onViewAllExecutions}
          onLaunchAiAssistant={onLaunchAiAssistant}
          getExecutionDisplayDescription={getExecutionDisplayDescription}
          getExecutionDisplayTime={getExecutionDisplayTime}
          getSkillDisplayName={getSkillDisplayName}
          onFilterChange={handleFilterChange}
          onDraftChange={setInboxDraft}
          onQuickIngest={handleQuickIngest}
          onSyncEmail={handleSyncEmail}
          onClarifyItem={handleClarifyItem}
          onConvertToTodo={(id) => handleConvertToTodo(id)}
          onArchiveItem={handleArchiveItem}
          onUnarchiveItem={handleUnarchiveItem}
          onDeleteItem={handleDeleteItem}
        />
      </div>
    </Card>
  );
}
