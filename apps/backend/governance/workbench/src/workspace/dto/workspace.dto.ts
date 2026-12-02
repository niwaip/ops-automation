import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class CreateFolderDto {
  @ApiProperty({ description: '文件夹名称', example: '产品文档' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name!: string;

  @ApiPropertyOptional({ description: '父级文件夹 ID（为空则在根目录创建）' })
  @IsOptional()
  @IsString()
  parentId?: string | null;
}

export type WorkspaceScopeType = 'personal' | 'department' | 'company' | 'process';

export class SearchFilesQueryDto {
  @ApiPropertyOptional({ description: '搜索关键词' })
  @IsOptional()
  @IsString()
  q?: string;

  @ApiPropertyOptional({ description: '指定工作空间 ID' })
  @IsOptional()
  @IsString()
  workspaceId?: string;

  @ApiPropertyOptional({
    description: '指定工作空间类型（personal / department / company / process）',
    enum: ['personal', 'department', 'company', 'process'],
  })
  @IsOptional()
  @IsString()
  workspaceType?: WorkspaceScopeType;
}

export class ContentSearchQueryDto {
  @ApiProperty({ description: '搜索关键词' })
  @IsString()
  @IsNotEmpty()
  q!: string;

  @ApiPropertyOptional({ description: '指定工作空间 ID' })
  @IsOptional()
  @IsString()
  workspaceId?: string;

  @ApiPropertyOptional({
    description: '指定工作空间类型（personal / department / company / process）',
    enum: ['personal', 'department', 'company', 'process'],
  })
  @IsOptional()
  @IsString()
  workspaceType?: WorkspaceScopeType;

  @ApiPropertyOptional({ description: '指定文件夹 ID（只检索此目录及子目录下的文件）' })
  @IsOptional()
  @IsString()
  folderId?: string;

  @ApiPropertyOptional({
    description: '是否附带 fullTextPreview（默认 true；前端下拉联想可传 false 减少读盘和响应体）',
  })
  @IsOptional()
  @IsString()
  includePreview?: string;
}

export class RegenerateDigestDto {
  @ApiPropertyOptional({ description: '是否使用大模型深度清洗与分析' })
  @IsOptional()
  @IsBoolean()
  useAi?: boolean;

  @ApiPropertyOptional({ description: '指定模型 ID，不填则使用系统默认模型' })
  @IsOptional()
  @IsString()
  modelId?: string;

  @ApiPropertyOptional({ description: '清洗与特定数据提取的自定义指令' })
  @IsOptional()
  @IsString()
  promptInstructions?: string;

  @ApiPropertyOptional({
    description: '清洗提取模式',
    enum: ['clean_summary', 'extract_data', 'custom'],
  })
  @IsOptional()
  @IsString()
  extractMode?: 'clean_summary' | 'extract_data' | 'custom';
}

export class BatchRegenerateDigestDto {
  @ApiPropertyOptional({ description: '需要清洗的文件节点 ID 列表（若 scope 为 all/uncleaned 则可为空）' })
  @IsOptional()
  @IsArray()
  nodeIds?: string[];

  @ApiPropertyOptional({
    description: '治理扫描范围',
    enum: ['selected', 'all', 'uncleaned', 'folder'],
  })
  @IsOptional()
  @IsString()
  scope?: 'selected' | 'all' | 'uncleaned' | 'folder';

  @ApiPropertyOptional({ description: '指定目录 ID（scope 为 folder 时生效）' })
  @IsOptional()
  @IsString()
  folderId?: string;

  @ApiPropertyOptional({ description: '是否使用大模型深度清洗与分析' })
  @IsOptional()
  @IsBoolean()
  useAi?: boolean;

  @ApiPropertyOptional({ description: '指定模型 ID' })
  @IsOptional()
  @IsString()
  modelId?: string;

  @ApiPropertyOptional({ description: '自定义清洗/特定数据提取指令' })
  @IsOptional()
  @IsString()
  promptInstructions?: string;

  @ApiPropertyOptional({
    description: '清洗提取模式',
    enum: ['clean_summary', 'extract_data', 'custom'],
  })
  @IsOptional()
  @IsString()
  extractMode?: 'clean_summary' | 'extract_data' | 'custom';
}

export interface WorkspaceDigestStatsDto {
  totalFiles: number;
  aiCleanedFiles: number;
  ruleDigestFiles: number;
  noDigestFiles: number;
  coveragePercent: number;
}

export class SaveTextNoteDto {
  @ApiProperty({ description: '文档标题', example: '2026-09-04 上海实时天气与出行建议' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  title!: string;

  @ApiProperty({ description: '文档正文（Markdown 格式）' })
  @IsString()
  @IsNotEmpty()
  content!: string;

  @ApiPropertyOptional({ description: '分类标签', example: ['天气', '上海', '生活出行'] })
  @IsOptional()
  @IsArray()
  tags?: string[];

  @ApiPropertyOptional({
    description: '笔记类型',
    example: 'task_result',
    enum: ['task_result', 'qa_note', 'trouble_shooting', 'general_note'],
  })
  @IsOptional()
  @IsString()
  type?: string;

  @ApiPropertyOptional({ description: '用户提问背景/原始指令' })
  @IsOptional()
  @IsString()
  userQuery?: string;

  @ApiPropertyOptional({ description: '关联的会话 ID' })
  @IsOptional()
  @IsString()
  sessionId?: string;

  @ApiPropertyOptional({ description: '关联的消息 ID' })
  @IsOptional()
  @IsString()
  messageId?: string;

  @ApiPropertyOptional({ description: '关联的执行单 ID' })
  @IsOptional()
  @IsString()
  executionId?: string;

  @ApiPropertyOptional({ description: '执行技能标识' })
  @IsOptional()
  @IsString()
  skillUsed?: string;

  @ApiPropertyOptional({ description: '使用的大模型标识' })
  @IsOptional()
  @IsString()
  aiModel?: string;

  @ApiPropertyOptional({ description: '原始执行数据或结构化结果（JSON 或字符串）' })
  @IsOptional()
  rawResultData?: any;

  @ApiPropertyOptional({ description: '自定义保存文件夹路径，默认为 AI知识候选/YYYY-MM' })
  @IsOptional()
  @IsString()
  folderPath?: string;

  @ApiPropertyOptional({ description: '指定目标工作空间 ID，不传默认使用当前用户的 personal 工作空间' })
  @IsOptional()
  @IsString()
  workspaceId?: string;

  @ApiPropertyOptional({ description: '目标锚点消息 ID (选中的轮次)' })
  @IsOptional()
  @IsString()
  targetMessageId?: string;

  @ApiPropertyOptional({
    description: '当前会话上下文候选消息流（供多轮主题识别与聚合）',
    type: 'array',
  })
  @IsOptional()
  @IsArray()
  contextMessages?: Array<{
    id?: string;
    role: string;
    content: string;
    timestamp?: string;
  }>;
}

export type ContentMatchSourceKind =
  | 'physical_line'
  | 'metadata_topic'
  | 'metadata_summary'
  | 'structured_data';

export interface ContentMatchSnippet {
  line: number;
  snippet: string;
  sourceKind?: ContentMatchSourceKind;
}

export interface ContentSearchResultDto extends WorkspaceNodeDto {
  matches: ContentMatchSnippet[];
  fullTextPreview?: string;
  physicalVerified?: boolean;
}

export interface WorkspaceSummaryDto {
  id: string;
  name: string;
  type: 'personal' | 'department' | 'company' | 'process';
  ownerUserId?: string | null;
  departmentId?: string | null;
  quotaBytes: string;
  usedBytes: string;
  createdAt: string;
  updatedAt: string;
}

export interface DepartmentSummaryDto {
  id: string;
  name: string;
  workspaceId?: string;
}

export interface MyWorkspacesResponseDto {
  personal: WorkspaceSummaryDto;
  company: WorkspaceSummaryDto;
  department: WorkspaceSummaryDto | null;
  process?: WorkspaceSummaryDto;
  departments?: DepartmentSummaryDto[];
}

export interface WorkspaceFileDigest {
  summary: string;
  keyTopics: string[];
  headings: string[];
  charCount: number;
  wordCount: number;
  readingTimeMinutes: number;
  extractedAt: string;
  hasExtractedText: boolean;
  cleanedContent?: string;
  extractedData?: Record<string, any> | Array<any> | null;
  cleanedByAi?: boolean;
  aiModel?: string;
  cleanPrompt?: string;
}

export class BatchDeleteNodesDto {
  @ApiProperty({ description: '要删除的文件或文件夹节点 ID 列表', type: [String] })
  @IsArray()
  @IsNotEmpty()
  nodeIds!: string[];
}

export class TempCleanupDto {
  @ApiPropertyOptional({ description: '临时文件保留天数，默认 7 天；超过 7 天的文件自动清理' })
  @IsOptional()
  retentionDays?: number;

  @ApiPropertyOptional({ description: '是否彻底清空临时目录全部文件' })
  @IsOptional()
  @IsBoolean()
  forceEmpty?: boolean;
}

export interface WorkspaceNodeDto {
  id: string;
  workspaceId: string;
  parentId: string | null;
  name: string;
  type: 'file' | 'folder';
  fileSize: string;
  mimeType: string | null;
  storagePath?: string | null;
  digest?: WorkspaceFileDigest | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  workspaceType?: 'personal' | 'department' | 'company' | 'process';
  workspaceName?: string;
  fileCount?: number;
  latestUpdatedAt?: string;
  parentName?: string;
}

export interface MulterUploadedFile {
  fieldname?: string;
  originalname: string;
  encoding?: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
  destination?: string;
  filename?: string;
  path?: string;
}
