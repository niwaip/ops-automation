import * as fs from 'fs';
import * as path from 'path';

export interface DeclaredPersonalSlashCommand {
  command: string;
  aliases?: string[];
  title: string;
  description: string;
  skillId?: string;
  badge?: string;
  placeholderHint?: string;
  scope: 'personal';
}

export const DEFAULT_PERSONAL_SLASH_COMMANDS: DeclaredPersonalSlashCommand[] = [
  {
    command: '/ppt',
    aliases: ['/slides', '/deck'],
    title: '演示文稿与交互报告',
    description: '生成高品质商业汇报 PPT、幻灯片或自包含交互式 HTML 演示报告',
    skillId: 'guizang-ppt',
    badge: '生产力',
    placeholderHint: '输入主题或大纲，如 /ppt 2026年Q3业务增长复盘',
    scope: 'personal',
  },
  {
    command: '/research',
    aliases: ['/last30days', '/调研'],
    title: '深度多源技术调研',
    description: '全网多源（Web + GitHub + HackerNews）时效动态采集与真实口碑深度调研',
    skillId: 'research',
    badge: '深度调研',
    placeholderHint: '输入调研主题，如 /research Qwen 3.8 27B 最近30天动态与社区评价',
    scope: 'personal',
  },
  {
    command: '/excel',
    aliases: ['/xlsx', '/table', '/表格'],
    title: 'Excel 电子表格与数据计算',
    description: '创建专业 xlsx 表格、整理数据、编写动态公式并执行无头重算校验',
    skillId: 'xlsx',
    badge: '生产力',
    placeholderHint: '输入表格需求，如 /excel 制作销售提成核算表并加入计算公式',
    scope: 'personal',
  },
  {
    command: '/word',
    aliases: ['/docx', '/word文档'],
    title: 'Word 文档起草与合同审阅',
    description: '起草 docx 专业文档、审查合同合规风险、注入原生批注与修订留痕',
    skillId: 'docx',
    badge: '生产力',
    placeholderHint: '输入文档或合同需求，如 /word 审查保密协议并标注风险条款',
    scope: 'personal',
  },
  {
    command: '/pdf',
    aliases: ['/form'],
    title: 'PDF 文档设计与表单',
    description: '生成讲义、报告、阅读长文或手机 PDF；仅输入 /pdf 查看排版建议与提示词示例',
    skillId: 'pdf',
    badge: '生产力',
    placeholderHint: '直接发送 /pdf 查看帮助，或输入 /pdf 制作2页暖色讲义，A4打印版',
    scope: 'personal',
  },
  {
    command: '/image',
    aliases: ['/draw', '/生图'],
    title: 'AI 图像创作与海报设计',
    description: '对话式文生图、以图生图、设计海报插画与 Logo 资产',
    skillId: 'image-gen',
    badge: '创意生图',
    placeholderHint: '输入生图画面描述，如 /image 科技感赛博朋克风插画',
    scope: 'personal',
  },
  {
    command: '/design',
    aliases: ['/ui', '/prototype'],
    title: '前端页面与交互原型',
    description: '设计单页面 Web 原型、数据大屏看板或交互小游戏（自包含单文件）',
    skillId: 'frontend-design',
    badge: '原型设计',
    placeholderHint: '输入原型构想，如 /design 制作一个暗黑风数据监控大屏',
    scope: 'personal',
  },
  {
    command: '/search',
    aliases: ['/web'],
    title: '联网搜索',
    description: '实时检索公开互联网获取最新资讯',
    skillId: 'sandbox.search',
    badge: '网络搜索',
    placeholderHint: '输入检索内容，如 /search 最新 AI 大模型发布动向',
    scope: 'personal',
  },
  {
    command: '/clear',
    aliases: ['/new', '/reset', '/新会话'],
    title: '重置并开启新会话',
    description: '清空当前上下文并开启全新独立对话',
    badge: '会话管理',
    placeholderHint: '输入 /clear 开启全新会话',
    scope: 'personal',
  },
  {
    command: '/help',
    aliases: ['/?', '/帮助'],
    title: '快捷指令帮助',
    description: '查看个人模式下所有可用的快捷指令与功能说明',
    badge: '指令帮助',
    placeholderHint: '输入 /help 查看所有可用指令',
    scope: 'personal',
  },
];

function resolveProjectRoot(): string | null {
  if (process.env.PROJECT_ROOT?.trim()) {
    return path.resolve(process.env.PROJECT_ROOT.trim());
  }
  let candidate = path.resolve(process.cwd());
  for (let i = 0; i < 8; i += 1) {
    if (
      fs.existsSync(path.join(candidate, 'apps', 'backend', 'runtimes', 'personal-sandbox-runner')) ||
      fs.existsSync(path.join(candidate, 'pnpm-workspace.yaml'))
    ) {
      return candidate;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  return null;
}

function normalizeCmd(raw: string): string {
  const tok = String(raw || '')
    .trim()
    .replace(/^[/／]+/, '')
    .toLowerCase();
  return tok ? `/${tok}` : '';
}

function parseInlineList(val: string): string[] {
  const inner = val.trim().replace(/^\[/, '').replace(/\]$/, '');
  return inner
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

function parseSlashCommandsFromSkillMd(content: string): Array<Record<string, unknown>> {
  if (!content.startsWith('---')) return [];
  const parts = content.split('---', 3);
  if (parts.length < 3) return [];
  const frontmatter = parts[1];
  if (!frontmatter) return [];
  const lines = frontmatter.split(/\r?\n/);

  const entries: Array<Record<string, unknown>> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const m = line.match(/^(?:slash_commands|slashCommands)\s*:\s*(.*)$/);
    if (!m) continue;

    const rest = (m[1] || '').trim();
    if (rest.startsWith('[')) {
      try {
        const parsed = JSON.parse(rest);
        if (Array.isArray(parsed)) {
          return parsed.filter((x) => x && typeof x === 'object');
        }
      } catch {
        // fall through to block parse
      }
    }

    let current: Record<string, unknown> | null = null;
    let activeListKey: string | null = null;
    for (let j = i + 1; j < lines.length; j += 1) {
      const subLine = lines[j] ?? '';
      const trimmed = subLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (!/^[ \t]/.test(subLine)) break;

      if (/^-\s+/.test(trimmed)) {
        if (current) entries.push(current);
        current = {};
        activeListKey = null;
        const itemRest = trimmed.slice(1).trim();
        const colonIdx = itemRest.indexOf(':');
        if (colonIdx !== -1) {
          const k = itemRest.slice(0, colonIdx).trim();
          const v = itemRest.slice(colonIdx + 1).trim();
          if (k === 'aliases' && v.startsWith('[')) {
            current[k] = parseInlineList(v);
          } else {
            current[k] = v.replace(/^["']|["']$/g, '');
          }
        } else if (itemRest) {
          current.command = itemRest.replace(/^["']|["']$/g, '');
        }
        continue;
      }

      if (current) {
        if (trimmed.startsWith('-') && activeListKey === 'aliases') {
          const itemVal = trimmed.replace(/^-+/, '').trim().replace(/^["']|["']$/g, '');
          if (itemVal) {
            const list = (current.aliases as string[]) || [];
            list.push(itemVal);
            current.aliases = list;
          }
          continue;
        }
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx !== -1) {
          const k = trimmed.slice(0, colonIdx).trim();
          const v = trimmed.slice(colonIdx + 1).trim();
          if (k === 'aliases') {
            if (v) {
              current[k] = parseInlineList(v);
              activeListKey = null;
            } else {
              current[k] = [];
              activeListKey = k;
            }
          } else {
            activeListKey = null;
            current[k] = v.replace(/^["']|["']$/g, '');
          }
        }
      }
    }
    if (current) entries.push(current);
    break;
  }
  return entries;
}

function readSkillDeclaredSlashCommands(skillDir: string): DeclaredPersonalSlashCommand[] {
  const results: DeclaredPersonalSlashCommand[] = [];
  if (!fs.existsSync(skillDir)) return results;

  const entries = fs.readdirSync(skillDir, { withFileTypes: true });
  for (const dirent of entries) {
    if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
    const itemDir = path.join(skillDir, dirent.name);
    const skillId = dirent.name;
    let rawCommands: Array<Record<string, unknown>> = [];
    let skillDesc = '';
    let skillName = skillId;

    const manifestPath = path.join(itemDir, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      try {
        const m = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
        const mCmds = m?.slash_commands || m?.slashCommands;
        if (Array.isArray(mCmds)) {
          rawCommands = rawCommands.concat(mCmds);
        }
        if (typeof m?.description === 'string') skillDesc = m.description;
        if (typeof m?.name === 'string') skillName = m.name;
      } catch {
        // ignore invalid manifest
      }
    }

    const skillMdPath = fs.existsSync(path.join(itemDir, 'SKILL.md'))
      ? path.join(itemDir, 'SKILL.md')
      : path.join(itemDir, 'README.md');
    if (fs.existsSync(skillMdPath)) {
      try {
        const content = fs.readFileSync(skillMdPath, 'utf-8');
        const parsed = parseSlashCommandsFromSkillMd(content);
        if (parsed.length > 0) {
          rawCommands = rawCommands.concat(parsed);
        }
      } catch {
        // ignore unreadable skill markdown
      }
    }

    for (const raw of rawCommands) {
      const cmd = normalizeCmd(String(raw.command || raw.cmd || ''));
      if (!cmd) continue;
      const rawAliases = Array.isArray(raw.aliases)
        ? raw.aliases
        : typeof raw.aliases === 'string'
          ? parseInlineList(raw.aliases)
          : [];
      const aliases = Array.from(
        new Set(rawAliases.map((a) => normalizeCmd(String(a))).filter((a) => a && a !== cmd))
      );
      const placeholderHint = String(
        raw.placeholderHint || raw.placeholder_hint || raw.argument_hint || `输入 ${cmd}`
      ).trim();

      results.push({
        command: cmd,
        aliases,
        title: String(raw.title || skillName || skillId).trim(),
        description: String(raw.description || skillDesc || '').trim(),
        skillId,
        badge: String(raw.badge || '专项技能').trim(),
        placeholderHint,
        scope: 'personal',
      });
    }
  }
  return results;
}

export function listPersonalSlashCommands(options?: {
  userId?: string;
  extraSkillDirs?: string[];
}): DeclaredPersonalSlashCommand[] {
  const byCommand = new Map<string, DeclaredPersonalSlashCommand>();
  for (const def of DEFAULT_PERSONAL_SLASH_COMMANDS) {
    byCommand.set(def.command.toLowerCase(), def);
  }

  const skillDirs: string[] = [];
  if (process.env.DSH_SKILL_DIR?.trim()) {
    skillDirs.push(path.resolve(process.env.DSH_SKILL_DIR.trim()));
  }
  const root = resolveProjectRoot();
  if (root) {
    skillDirs.push(path.join(root, 'apps', 'backend', 'runtimes', 'personal-sandbox-runner', 'skills'));
    if (options?.userId?.trim()) {
      const sanitized = options.userId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
      skillDirs.push(path.join(root, 'data', 'users', sanitized, 'knowledge', 'skills'));
    }
  }
  if (options?.extraSkillDirs) {
    skillDirs.push(...options.extraSkillDirs);
  }

  const visited = new Set<string>();
  for (const dir of skillDirs) {
    const resolved = path.resolve(dir);
    if (visited.has(resolved)) continue;
    visited.add(resolved);
    for (const cmd of readSkillDeclaredSlashCommands(resolved)) {
      byCommand.set(cmd.command.toLowerCase(), cmd);
    }
  }

  return Array.from(byCommand.values());
}
