import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { listPersonalSlashCommands } from './personal-slash-registry.util';
import { isPersonalSlashCommand } from './chat-slash-command.util';

describe('Declarative Personal Slash Command Registry', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slash-reg-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('discovers slash commands declared in SKILL.md frontmatter and manifest.json', () => {
    const skillA = path.join(tmpDir, 'matrix-skill');
    fs.mkdirSync(skillA, { recursive: true });
    fs.writeFileSync(
      path.join(skillA, 'SKILL.md'),
      `---
name: matrix-skill
description: 多期矩阵分析技能
slash_commands:
  - command: /matrixrun
    aliases: [/mx, /矩阵]
    title: 矩阵分析
    description: 执行多期矩阵提取与对比
    placeholder_hint: 输入 /matrixrun 对比5月和6月
    badge: 专项技能
---
# Body
`,
      'utf-8'
    );

    const skillB = path.join(tmpDir, 'ledger-skill');
    fs.mkdirSync(skillB, { recursive: true });
    fs.writeFileSync(
      path.join(skillB, 'manifest.json'),
      JSON.stringify({
        name: 'ledger-skill',
        description: '原件台账技能',
        slash_commands: [
          {
            command: '/ledgeradd',
            aliases: ['/la'],
            title: '原件入库',
            placeholderHint: '上传 PDF 后输入 /ledgeradd',
          },
        ],
      }),
      'utf-8'
    );

    const commands = listPersonalSlashCommands({ extraSkillDirs: [tmpDir] });
    const matrixCmd = commands.find((c) => c.command === '/matrixrun');
    const ledgerCmd = commands.find((c) => c.command === '/ledgeradd');

    expect(matrixCmd).toBeDefined();
    expect(matrixCmd?.skillId).toBe('matrix-skill');
    expect(matrixCmd?.aliases).toEqual(['/mx', '/矩阵']);
    expect(matrixCmd?.placeholderHint).toBe('输入 /matrixrun 对比5月和6月');

    expect(ledgerCmd).toBeDefined();
    expect(ledgerCmd?.skillId).toBe('ledger-skill');
    expect(ledgerCmd?.aliases).toEqual(['/la']);

    expect(isPersonalSlashCommand('/matrixrun 对比', commands)).toBe(true);
    expect(isPersonalSlashCommand('/mx 5月', commands)).toBe(true);
    expect(isPersonalSlashCommand('/ledgeradd', commands)).toBe(true);
    expect(isPersonalSlashCommand('/unknowncmd', commands)).toBe(false);
  });

  it('no longer ships retired car-supply-demand slash commands after structured-report migration', () => {
    const commands = listPersonalSlashCommands();
    expect(commands.find((c) => c.skillId === 'car-supply-demand')).toBeUndefined();
  });
});
