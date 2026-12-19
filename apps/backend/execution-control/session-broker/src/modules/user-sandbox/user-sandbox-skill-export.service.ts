import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import JSZip from 'jszip';
import { UserSandboxStorageService } from './user-sandbox-storage.service';

export interface ExportableSharedSkillItem {
  name: string;
  zhName?: string;
  description: string;
  tags: string[];
  executionMode?: string;
  scope: 'shared';
  hasScripts: boolean;
  hasTests: boolean;
  supportsUserProfiles: boolean;
  profilesCount: number;
  profileIds: string[];
  fileCount: number;
}

export interface ExportablePersonalSkillItem {
  name: string;
  skillId?: string;
  displayName: string;
  description: string;
  version?: number;
  hasScript: boolean;
  scope: 'personal';
  updatedAt?: string;
  fileCount: number;
}

export interface ExportableReportProfileItem {
  profileId: string;
  domainName: string;
  description: string;
  status: string;
  referenceRowsCount: number;
  updatedAt?: string;
  fileName: string;
}

export interface ListExportableSkillsResult {
  userId?: string;
  sharedSkills: ExportableSharedSkillItem[];
  personalSkills: ExportablePersonalSkillItem[];
  reportProfiles: ExportableReportProfileItem[];
}

export interface ExportSkillZipOptions {
  scope: 'shared' | 'personal';
  name: string;
  userId?: string;
  includeTests?: boolean;
  includeUserProfiles?: boolean;
  stripInstances?: boolean;
}

interface ParsedSkillFrontmatter {
  name?: string;
  zhName?: string;
  description?: string;
  executionMode?: string;
  tags: string[];
}

interface PersonalSkillCatalogEntry {
  skillId?: string;
  slug?: string;
  displayName?: string;
  description?: string;
  version?: number;
  hasScript?: boolean;
  updatedAt?: string;
}

const SAFE_IDENTIFIER_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const IGNORED_DIR_NAMES = new Set(['__pycache__', '.pytest_cache', 'node_modules', '.git']);
const MAX_EXPORT_FILES = 500;
const MAX_EXPORT_TOTAL_BYTES = 50 * 1024 * 1024;

@Injectable()
export class UserSandboxSkillExportService {
  private readonly logger = new Logger(UserSandboxSkillExportService.name);

  constructor(private readonly storage: UserSandboxStorageService) {}

  getSharedSkillsRoot(): string {
    const canonicalDir = path.join(
      this.storage.localProjectRoot,
      'apps',
      'backend',
      'runtimes',
      'personal-sandbox-runner',
      'skills'
    );
    if (fs.existsSync(canonicalDir)) {
      return canonicalDir;
    }
    return path.join(this.storage.localProjectRoot, 'data', 'shared', 'dsh-skills');
  }

  private getUserKnowledgeDir(userId: string): string {
    const sanitized = this.storage.sanitizeUserId(userId);
    return path.join(this.storage.localProjectRoot, 'data', 'users', sanitized, 'knowledge');
  }

  private getUserPersonalSkillsDir(userId: string): string {
    return path.join(this.getUserKnowledgeDir(userId), 'skills');
  }

  private getUserReportProfilesDir(userId: string): string {
    const sanitized = this.storage.sanitizeUserId(userId);
    return path.join(
      this.storage.localProjectRoot,
      'data',
      'users',
      sanitized,
      'workspace',
      '.report-analyst',
      '_profiles'
    );
  }

  private assertSafeIdentifier(value: string, label: string): string {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!SAFE_IDENTIFIER_RE.test(trimmed)) {
      throw new BadRequestException(
        `非法 ${label}: [${value || ''}]。仅允许 1-64 位字母、数字、下划线(_)与中划线(-)`
      );
    }
    return trimmed;
  }

  private assertPathWithin(baseDir: string, targetPath: string): string {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(targetPath);
    if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) {
      throw new BadRequestException('非法路径访问');
    }
    return resolvedTarget;
  }

  private assertSafeRealPathWithin(baseDir: string, targetPath: string, label: string): string {
    const resolvedTarget = this.assertPathWithin(baseDir, targetPath);
    if (!fs.existsSync(resolvedTarget)) {
      throw new NotFoundException(`${label} 不存在`);
    }
    const lst = fs.lstatSync(resolvedTarget);
    if (lst.isSymbolicLink()) {
      throw new BadRequestException(`拒绝导出符号链接: ${label}`);
    }
    const realBase = fs.realpathSync(baseDir);
    const realTarget = fs.realpathSync(resolvedTarget);
    if (realTarget !== realBase && !realTarget.startsWith(`${realBase}${path.sep}`)) {
      throw new BadRequestException('非法路径访问');
    }
    return realTarget;
  }

  private stripQuotes(value: string): string {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  }

  private parseSkillFrontmatter(skillDir: string): ParsedSkillFrontmatter {
    const result: ParsedSkillFrontmatter = { tags: [] };
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillMdPath)) {
      return result;
    }
    try {
      const content = fs.readFileSync(skillMdPath, 'utf-8');
      const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
      if (!match) {
        return result;
      }
      const lines = match[1].split(/\r?\n/);
      let activeListKey: string | null = null;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        if (line.startsWith('- ') && activeListKey === 'tags') {
          const item = this.stripQuotes(line.slice(2));
          if (item) result.tags.push(item);
          continue;
        }
        const kv = line.match(/^([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
        if (!kv) {
          activeListKey = null;
          continue;
        }
        const [, key, rawVal] = kv;
        const val = this.stripQuotes(rawVal);
        activeListKey = rawVal.trim() === '' ? key : null;
        if (key === 'name' && val) result.name = val;
        if (key === 'zh_name' && val) result.zhName = val;
        if (key === 'description' && val) result.description = val;
        if (key === 'execution_mode' && val) result.executionMode = val;
      }
    } catch (err: any) {
      this.logger.warn(`Failed to parse SKILL.md in ${skillDir}: ${err.message}`);
    }
    return result;
  }

  private isIgnoredEntryName(name: string, isDir: boolean): boolean {
    if (!name || name.startsWith('.')) return true;
    if (isDir) return IGNORED_DIR_NAMES.has(name);
    return name.endsWith('.pyc') || name.endsWith('.pyo') || name === '.DS_Store';
  }

  private countExportableFiles(dir: string, includeTests = true, isRoot = true): number {
    if (!fs.existsSync(dir)) return 0;
    let count = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (this.isIgnoredEntryName(entry.name, entry.isDirectory())) continue;
      if (isRoot && !includeTests && entry.isDirectory() && entry.name === 'tests') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        count += this.countExportableFiles(full, includeTests, false);
      } else if (entry.isFile()) {
        count += 1;
      }
    }
    return count;
  }

  private listProfileIdsInDir(profilesDir: string): string[] {
    if (!fs.existsSync(profilesDir)) return [];
    return fs
      .readdirSync(profilesDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.json') && !e.name.startsWith('.'))
      .map((e) => e.name.replace(/\.json$/, ''))
      .sort();
  }

  listSharedSkills(): ExportableSharedSkillItem[] {
    const root = this.getSharedSkillsRoot();
    if (!fs.existsSync(root)) return [];

    const items: ExportableSharedSkillItem[] = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) {
        continue;
      }
      const skillDir = path.join(root, entry.name);
      const meta = this.parseSkillFrontmatter(skillDir);
      const profilesDir = path.join(skillDir, 'profiles');
      const profileIds = this.listProfileIdsInDir(profilesDir);
      items.push({
        name: entry.name,
        zhName: meta.zhName,
        description: meta.description || '',
        tags: meta.tags,
        executionMode: meta.executionMode,
        scope: 'shared',
        hasScripts: fs.existsSync(path.join(skillDir, 'scripts')),
        hasTests: fs.existsSync(path.join(skillDir, 'tests')),
        supportsUserProfiles: profileIds.length > 0 || fs.existsSync(profilesDir),
        profilesCount: profileIds.length,
        profileIds,
        fileCount: this.countExportableFiles(skillDir, true, true),
      });
    }
    return items.sort((a, b) => a.name.localeCompare(b.name));
  }

  private loadPersonalSkillCatalogBySlug(userId: string): Map<string, PersonalSkillCatalogEntry> {
    const map = new Map<string, PersonalSkillCatalogEntry>();
    const catalogPath = path.join(this.getUserKnowledgeDir(userId), '.personal-skills-catalog.json');
    if (!fs.existsSync(catalogPath)) return map;
    try {
      const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf-8')) as Record<
        string,
        PersonalSkillCatalogEntry
      >;
      for (const entry of Object.values(parsed || {})) {
        if (entry && typeof entry.slug === 'string' && entry.slug) {
          map.set(entry.slug, entry);
        }
      }
    } catch (err: any) {
      this.logger.warn(`Failed to read personal skills catalog for ${userId}: ${err.message}`);
    }
    return map;
  }

  listPersonalSkills(userId: string): ExportablePersonalSkillItem[] {
    const skillsDir = this.getUserPersonalSkillsDir(userId);
    if (!fs.existsSync(skillsDir)) return [];

    const catalogBySlug = this.loadPersonalSkillCatalogBySlug(userId);
    const items: ExportablePersonalSkillItem[] = [];

    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) {
        continue;
      }
      const skillDir = path.join(skillsDir, entry.name);
      const meta = this.parseSkillFrontmatter(skillDir);
      const cat = catalogBySlug.get(entry.name);
      items.push({
        name: entry.name,
        skillId: cat?.skillId,
        displayName: cat?.displayName || meta.zhName || meta.name || entry.name,
        description: cat?.description || meta.description || '',
        version: cat?.version,
        hasScript:
          typeof cat?.hasScript === 'boolean'
            ? cat.hasScript
            : fs.existsSync(path.join(skillDir, 'scripts')),
        scope: 'personal',
        updatedAt: cat?.updatedAt,
        fileCount: this.countExportableFiles(skillDir, true, true),
      });
    }
    return items.sort((a, b) => a.name.localeCompare(b.name));
  }

  listUserReportProfiles(userId: string): ExportableReportProfileItem[] {
    const profilesDir = this.getUserReportProfilesDir(userId);
    if (!fs.existsSync(profilesDir)) return [];

    const items: ExportableReportProfileItem[] = [];
    for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) {
        continue;
      }
      const filePath = path.join(profilesDir, entry.name);
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<string, any>;
        const profileId = String(raw.profile_id || entry.name.replace(/\.json$/, ''));
        items.push({
          profileId,
          domainName: String(raw.domain_name || profileId),
          description: String(raw.description || ''),
          status: String(raw.status || 'draft'),
          referenceRowsCount: Array.isArray(raw.reference_rows) ? raw.reference_rows.length : 0,
          updatedAt: typeof raw.updated_at === 'string' ? raw.updated_at : undefined,
          fileName: entry.name,
        });
      } catch (err: any) {
        this.logger.warn(`Failed to parse report profile ${filePath}: ${err.message}`);
      }
    }
    return items.sort((a, b) => a.profileId.localeCompare(b.profileId));
  }

  listExportableSkills(userId?: string): ListExportableSkillsResult {
    const sharedSkills = this.listSharedSkills();
    if (!userId || !userId.trim()) {
      return {
        sharedSkills,
        personalSkills: [],
        reportProfiles: [],
      };
    }
    const sanitized = this.storage.sanitizeUserId(userId);
    return {
      userId: sanitized,
      sharedSkills,
      personalSkills: this.listPersonalSkills(sanitized),
      reportProfiles: this.listUserReportProfiles(sanitized),
    };
  }

  private async addDirectoryToZip(
    dir: string,
    zipFolder: JSZip,
    options: { includeTests: boolean; isRoot: boolean },
    budget: { files: number; bytes: number }
  ): Promise<void> {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (this.isIgnoredEntryName(entry.name, entry.isDirectory())) continue;
      if (options.isRoot && !options.includeTests && entry.isDirectory() && entry.name === 'tests') {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const subFolder = zipFolder.folder(entry.name);
        if (subFolder) {
          await this.addDirectoryToZip(
            fullPath,
            subFolder,
            {
              includeTests: options.includeTests,
              isRoot: false,
            },
            budget
          );
        }
      } else if (entry.isFile()) {
        budget.files += 1;
        if (budget.files > MAX_EXPORT_FILES) {
          throw new BadRequestException(`导出文件数量超过上限 (${MAX_EXPORT_FILES})`);
        }
        const stat = await fs.promises.stat(fullPath);
        budget.bytes += stat.size;
        if (budget.bytes > MAX_EXPORT_TOTAL_BYTES) {
          throw new BadRequestException(
            `导出包总体积超过上限 (${Math.round(MAX_EXPORT_TOTAL_BYTES / 1024 / 1024)}MB)`
          );
        }
        const content = await fs.promises.readFile(fullPath);
        zipFolder.file(entry.name, content);
      }
    }
  }

  private sanitizeProfileJson(rawContent: string, stripInstances: boolean): string {
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(rawContent) as Record<string, any>;
    } catch {
      throw new BadRequestException('报表模板 JSON 格式损坏，无法导出');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BadRequestException('报表模板 JSON 必须是对象结构');
    }
    if (stripInstances) {
      parsed.reference_rows = [];
    }
    return JSON.stringify(parsed, null, 2);
  }

  async exportSkillZip(
    options: ExportSkillZipOptions
  ): Promise<{ buffer: Buffer; fileName: string }> {
    const scope = options.scope;
    if (scope !== 'shared' && scope !== 'personal') {
      throw new BadRequestException(`不支持的 scope: ${String(scope)}`);
    }

    const safeName = this.assertSafeIdentifier(options.name, 'skillName');
    const includeTests = options.includeTests !== false;
    const includeUserProfiles = options.includeUserProfiles === true;
    const stripInstances = options.stripInstances !== false;

    let baseDir: string;
    let sanitizedUserId: string | undefined;
    if (scope === 'shared') {
      baseDir = this.getSharedSkillsRoot();
      if (options.userId && options.userId.trim()) {
        sanitizedUserId = this.storage.sanitizeUserId(options.userId);
      }
    } else {
      if (!options.userId || !options.userId.trim()) {
        throw new BadRequestException('导出个人 Skill 时 userId 不能为空');
      }
      sanitizedUserId = this.storage.sanitizeUserId(options.userId);
      baseDir = this.getUserPersonalSkillsDir(sanitizedUserId);
    }

    const sourceDir = this.assertSafeRealPathWithin(
      baseDir,
      path.join(baseDir, safeName),
      `Skill [${safeName}]`
    );
    if (!(await fs.promises.stat(sourceDir)).isDirectory()) {
      throw new NotFoundException(`Skill [${safeName}] 不存在`);
    }

    const zip = new JSZip();
    const rootFolder = zip.folder(safeName) || zip;
    const budget = { files: 0, bytes: 0 };
    await this.addDirectoryToZip(
      sourceDir,
      rootFolder,
      {
        includeTests,
        isRoot: true,
      },
      budget
    );

    const supportsUserProfiles = fs.existsSync(path.join(sourceDir, 'profiles'));
    if (
      scope === 'shared' &&
      supportsUserProfiles &&
      includeUserProfiles &&
      sanitizedUserId
    ) {
      const userProfilesDir = this.getUserReportProfilesDir(sanitizedUserId);
      if (fs.existsSync(userProfilesDir)) {
        const profilesFolder = rootFolder.folder('profiles') || rootFolder;
        for (const entry of await fs.promises.readdir(userProfilesDir, { withFileTypes: true })) {
          if (
            !entry.isFile() ||
            entry.isSymbolicLink() ||
            !entry.name.endsWith('.json') ||
            entry.name.startsWith('.')
          ) {
            continue;
          }
          try {
            const profilePath = this.assertSafeRealPathWithin(
              userProfilesDir,
              path.join(userProfilesDir, entry.name),
              entry.name
            );
            const raw = await fs.promises.readFile(profilePath, 'utf-8');
            const content = this.sanitizeProfileJson(raw, stripInstances);
            const contentBytes = Buffer.byteLength(content, 'utf-8');
            budget.files += 1;
            budget.bytes += contentBytes;
            if (budget.files > MAX_EXPORT_FILES || budget.bytes > MAX_EXPORT_TOTAL_BYTES) {
              throw new BadRequestException('导出包超过大小或文件数上限');
            }
            profilesFolder.file(entry.name, content);
          } catch (err: any) {
            if (err instanceof BadRequestException && err.message.includes('上限')) {
              throw err;
            }
            this.logger.warn(`Skip invalid user report profile ${entry.name}: ${err.message}`);
          }
        }
      }
    }

    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const suffix =
      scope === 'personal' && sanitizedUserId
        ? `${safeName}-${sanitizedUserId}`
        : includeUserProfiles && sanitizedUserId
          ? `${safeName}-with-${sanitizedUserId}-profiles`
          : safeName;

    return {
      buffer,
      fileName: `${suffix}.zip`,
    };
  }

  exportReportProfile(
    userId: string,
    profileId: string,
    stripInstances = true
  ): { buffer: Buffer; fileName: string } {
    const sanitizedUserId = this.storage.sanitizeUserId(userId);
    const safeProfileId = this.assertSafeIdentifier(profileId, 'profileId');
    const profilesDir = this.getUserReportProfilesDir(sanitizedUserId);
    const targetPath = this.assertSafeRealPathWithin(
      profilesDir,
      path.join(profilesDir, `${safeProfileId}.json`),
      `自定义报表模板 [${safeProfileId}]`
    );

    if (!fs.statSync(targetPath).isFile()) {
      throw new NotFoundException(`自定义报表模板 [${safeProfileId}] 不存在`);
    }

    const raw = fs.readFileSync(targetPath, 'utf-8');
    const formatted = this.sanitizeProfileJson(raw, stripInstances);
    return {
      buffer: Buffer.from(formatted, 'utf-8'),
      fileName: `${safeProfileId}.json`,
    };
  }
}
