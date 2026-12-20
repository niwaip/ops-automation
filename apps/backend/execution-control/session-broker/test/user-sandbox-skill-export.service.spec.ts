import { BadRequestException, NotFoundException } from '@nestjs/common';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import JSZip from 'jszip';
import { UserSandboxSkillExportService } from '../src/modules/user-sandbox/user-sandbox-skill-export.service';
import { UserSandboxStorageService } from '../src/modules/user-sandbox/user-sandbox-storage.service';

describe('UserSandboxSkillExportService', () => {
  let tmpRoot: string;
  let storage: UserSandboxStorageService;
  let service: UserSandboxSkillExportService;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-skill-export-test-'));

    // Canonical shared skills layout
    const srDir = path.join(
      tmpRoot,
      'apps',
      'backend',
      'runtimes',
      'personal-sandbox-runner',
      'skills',
      'structured-report'
    );
    fs.mkdirSync(path.join(srDir, 'profiles'), { recursive: true });
    fs.mkdirSync(path.join(srDir, 'scripts', '__pycache__'), { recursive: true });
    fs.mkdirSync(path.join(srDir, 'tests', '.pytest_cache'), { recursive: true });

    fs.writeFileSync(
      path.join(srDir, 'SKILL.md'),
      `---
name: structured-report
zh_name: "高密结构化报表解析与跨期分析"
description: "通用高密结构化 PDF 报表解析技能"
tags:
  - "structured-report"
  - "pdf"
execution_mode: tool_workflow
---
# structured-report
`,
      'utf-8'
    );
    fs.writeFileSync(path.join(srDir, 'requirements.txt'), 'pydantic==2.11.7\n', 'utf-8');
    fs.writeFileSync(
      path.join(srDir, 'profiles', 'car_supply_demand.json'),
      JSON.stringify({ profile_id: 'car_supply_demand', domain_name: '汽车供需表' }),
      'utf-8'
    );
    fs.writeFileSync(path.join(srDir, 'scripts', 'report_cli.py'), 'print("ok")\n', 'utf-8');
    fs.writeFileSync(
      path.join(srDir, 'scripts', '__pycache__', 'report_cli.cpython-311.pyc'),
      'binary-pyc',
      'utf-8'
    );
    fs.writeFileSync(path.join(srDir, '.DS_Store'), 'junk', 'utf-8');
    fs.writeFileSync(path.join(srDir, 'tests', 'test_cli.py'), 'def test_ok(): pass\n', 'utf-8');
    fs.writeFileSync(path.join(srDir, 'tests', '.pytest_cache', 'README.md'), 'cache', 'utf-8');

    // User personal skill & custom report profile
    const userRoot = path.join(tmpRoot, 'data', 'users', 'alice');
    const personalSkillDir = path.join(userRoot, 'knowledge', 'skills', 'dept-summary');
    fs.mkdirSync(path.join(personalSkillDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(personalSkillDir, 'SKILL.md'),
      `---
name: dept-summary
description: "按部门汇总工时"
---
`,
      'utf-8'
    );
    fs.writeFileSync(path.join(personalSkillDir, 'scripts', 'run.py'), 'print("run")\n', 'utf-8');
    fs.writeFileSync(
      path.join(userRoot, 'knowledge', '.personal-skills-catalog.json'),
      JSON.stringify({
        'skill-1': {
          skillId: 'skill-1',
          slug: 'dept-summary',
          displayName: '部门汇总技能',
          description: '部门有偿工时统计',
          version: 3,
          hasScript: true,
          updatedAt: '2026-12-01T00:00:00Z',
        },
      }),
      'utf-8'
    );

    const userProfilesDir = path.join(userRoot, 'workspace', '.report-analyst', '_profiles');
    fs.mkdirSync(userProfilesDir, { recursive: true });
    fs.writeFileSync(
      path.join(userProfilesDir, 'custom_finance.json'),
      JSON.stringify({
        profile_id: 'custom_finance',
        domain_name: '定制财务月报',
        description: '月度财务明细模板',
        status: 'active',
        reference_rows: ['保密客户A', '保密客户B'],
        updated_at: '2026-12-05T10:00:00Z',
      }),
      'utf-8'
    );

    storage = {
      localProjectRoot: tmpRoot,
      sanitizeUserId: (id: string) => {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
          throw new BadRequestException('invalid userId');
        }
        return id.toLowerCase();
      },
    } as unknown as UserSandboxStorageService;

    service = new UserSandboxSkillExportService(storage);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('lists shared skills, personal skills, and user custom report profiles', () => {
    const res = service.listExportableSkills('Alice');
    expect(res.userId).toBe('alice');
    expect(res.sharedSkills).toHaveLength(1);
    expect(res.sharedSkills[0]).toMatchObject({
      name: 'structured-report',
      zhName: '高密结构化报表解析与跨期分析',
      profilesCount: 1,
      profileIds: ['car_supply_demand'],
      hasScripts: true,
      hasTests: true,
      fileCount: 5,
    });
    expect(res.personalSkills).toHaveLength(1);
    expect(res.personalSkills[0]).toMatchObject({
      name: 'dept-summary',
      displayName: '部门汇总技能',
      version: 3,
      hasScript: true,
    });
    expect(res.reportProfiles).toHaveLength(1);
    expect(res.reportProfiles[0]).toMatchObject({
      profileId: 'custom_finance',
      domainName: '定制财务月报',
      status: 'active',
      referenceRowsCount: 2,
    });
  });

  it('exports shared structured-report zip excluding cache files and merging stripped user profiles', async () => {
    const { buffer, fileName } = await service.exportSkillZip({
      scope: 'shared',
      name: 'structured-report',
      userId: 'alice',
      includeTests: false,
      includeUserProfiles: true,
      stripInstances: true,
    });

    expect(fileName).toBe('structured-report-with-alice-profiles.zip');
    const zip = await JSZip.loadAsync(buffer);
    const paths = Object.keys(zip.files).filter((k) => !zip.files[k].dir);

    expect(paths).toContain('structured-report/SKILL.md');
    expect(paths).toContain('structured-report/requirements.txt');
    expect(paths).toContain('structured-report/scripts/report_cli.py');
    expect(paths).toContain('structured-report/profiles/car_supply_demand.json');
    expect(paths).toContain('structured-report/profiles/custom_finance.json');

    // Excluded cache/test/hidden files
    expect(paths.some((p) => p.includes('__pycache__') || p.endsWith('.pyc'))).toBe(false);
    expect(paths.some((p) => p.includes('.DS_Store'))).toBe(false);
    expect(paths.some((p) => p.includes('/tests/'))).toBe(false);

    const mergedProfileText = await zip.file('structured-report/profiles/custom_finance.json')!.async('string');
    const mergedProfile = JSON.parse(mergedProfileText);
    expect(mergedProfile.reference_rows).toEqual([]);
  });

  it('exports personal skill zip and standalone report profile json', async () => {
    const personalZip = await service.exportSkillZip({
      scope: 'personal',
      name: 'dept-summary',
      userId: 'alice',
    });
    expect(personalZip.fileName).toBe('dept-summary-alice.zip');
    const zip = await JSZip.loadAsync(personalZip.buffer);
    expect(zip.file('dept-summary/SKILL.md')).toBeTruthy();
    expect(zip.file('dept-summary/scripts/run.py')).toBeTruthy();

    const profileRes = service.exportReportProfile('alice', 'custom_finance', true);
    expect(profileRes.fileName).toBe('custom_finance.json');
    const parsed = JSON.parse(profileRes.buffer.toString('utf-8'));
    expect(parsed.reference_rows).toEqual([]);
  });

  it('rejects path traversal and missing skills', async () => {
    await expect(
      service.exportSkillZip({
        scope: 'shared',
        name: '../secret',
      })
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.exportSkillZip({
        scope: 'shared',
        name: 'non-existent-skill',
      })
    ).rejects.toThrow(NotFoundException);

    expect(() => service.exportReportProfile('alice', '../evil')).toThrow(BadRequestException);
  });

  it('rejects symlinked skill/profile targets and malformed profile JSON', async () => {
    const outsideFile = path.join(tmpRoot, 'secret.json');
    fs.writeFileSync(outsideFile, '{"secret":true}', 'utf-8');
    const userProfilesDir = path.join(
      tmpRoot,
      'data',
      'users',
      'alice',
      'workspace',
      '.report-analyst',
      '_profiles'
    );
    fs.symlinkSync(outsideFile, path.join(userProfilesDir, 'sym_profile.json'));
    expect(() => service.exportReportProfile('alice', 'sym_profile')).toThrow(BadRequestException);

    fs.writeFileSync(path.join(userProfilesDir, 'broken_json.json'), '{not-json', 'utf-8');
    expect(() => service.exportReportProfile('alice', 'broken_json')).toThrow(BadRequestException);
  });
});
