import { describe, expect, it } from 'vitest';
import { resolveFileTypeLabel } from './useWorkspaceTableColumns';

describe('resolveFileTypeLabel', () => {
  it('returns uppercase extension for normal filenames', () => {
    expect(resolveFileTypeLabel('什么是_内心的自洽_.md')).toBe('MD');
    expect(resolveFileTypeLabel('report.final.pdf')).toBe('PDF');
  });

  it('falls back to mimeType or 文件 when filename has no extension', () => {
    expect(resolveFileTypeLabel('自洽，是人生最深層的穩定力量')).toBe('文件');
    expect(resolveFileTypeLabel('南京心理咨询：心理自洽是一种什么样的状态？', 'application/octet-stream')).toBe('文件');
    expect(resolveFileTypeLabel('无后缀网页', 'text/html; charset=utf-8')).toBe('HTML');
    expect(resolveFileTypeLabel('无后缀文档', 'text/markdown')).toBe('MD');
  });

  it('ignores non-extension dots in titles with spaces', () => {
    expect(resolveFileTypeLabel('v1.0 发布说明')).toBe('文件');
  });
});
