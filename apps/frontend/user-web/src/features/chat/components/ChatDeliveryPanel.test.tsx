import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import { ChatDeliveryPanel } from './ChatDeliveryPanel';

describe('ChatDeliveryPanel', () => {
  it('hides stale draft content until final delivery', () => {
    const message: any = { role: 'assistant', isStreaming: true, content: '', metadata: {
      mode: 'chat', progressLogs: [{ stage: 'observation', text:
        '正在生成（待校验）\n### 热点\n\n| 排名 | 话题 |\n| --- | --- |\n| 1 | **热点一** |' }],
    } };
    const running = renderToStaticMarkup(<ChatDeliveryPanel message={message} />);
    expect(running).not.toContain('<table');
    expect(running).not.toContain('热点一');
    expect(running).toContain('等待校验');
    expect(running).not.toContain('### 热点');
    expect(running).not.toContain('overflow-y');
    expect(renderToStaticMarkup(<ChatDeliveryPanel message={{ ...message, isStreaming: false }} />)).toBe('');
  });
  it('shows progress separately and files only when delivery completes', () => {
    const message: any = { role: 'assistant', content: '固定正文', isStreaming: true,
      metadata: { mode: 'chat', progressLogs: [{ stage: 'observation', text: '正在验收' }],
        artifacts: [{ name: 'result.xlsx', downloadUrl: '/api/ai/chat/workspace-files/me/result.xlsx' }] } };
    const running = renderToStaticMarkup(<ChatDeliveryPanel message={message} />);
    expect(running).toContain('正在验收');
    expect(running).not.toContain('result.xlsx');
    const complete = renderToStaticMarkup(<ChatDeliveryPanel message={{ ...message, isStreaming: false }} />);
    expect(complete).toContain('生成文件');
    expect(complete).toContain('result.xlsx');
    expect(complete).not.toContain('固定正文');
    expect(complete).not.toContain('正在验收');
  });
  it('excludes search_result and web reference artifacts from generated files panel', () => {
    const message: any = {
      role: 'assistant',
      content: '回答正文，包含参考引用',
      isStreaming: false,
      metadata: {
        mode: 'chat',
        artifacts: [
          {
            type: 'search_result',
            name: '目标页面: https://global.fujitsu/ja-JP/pr/news/2026/11/25-01',
            downloadUrl: 'https://global.fujitsu/ja-JP/pr/news/2026/11/25-01',
            url: 'https://global.fujitsu/ja-JP/pr/news/2026/11/25-01',
          },
          {
            type: 'search_result',
            name: 'Fujitsu Ltd: Fujitsu expands strategic partnership',
            downloadUrl: 'https://www.finanznachrichten.de/123.htm',
            url: 'https://www.finanznachrichten.de/123.htm',
          },
        ],
      },
    };
    const rendered = renderToStaticMarkup(<ChatDeliveryPanel message={message} />);
    expect(rendered).toBe('');
  });
  it('only shows physical downloadable files when mixed with search_result artifacts', () => {
    const message: any = {
      role: 'assistant',
      content: '已生成分析报告，并参考了外部新闻',
      isStreaming: false,
      metadata: {
        mode: 'chat',
        artifacts: [
          {
            type: 'search_result',
            name: '目标页面: https://global.fujitsu/ja-JP/pr/news/2026/11/25-01',
            downloadUrl: 'https://global.fujitsu/ja-JP/pr/news/2026/11/25-01',
          },
          {
            type: 'file',
            name: 'Fujitsu_OpenAI_Analysis.docx',
            downloadUrl: '/api/ai/chat/workspace-files/me/Fujitsu_OpenAI_Analysis.docx',
          },
        ],
      },
    };
    const rendered = renderToStaticMarkup(<ChatDeliveryPanel message={message} />);
    expect(rendered).toContain('生成文件');
    expect(rendered).toContain('Fujitsu_OpenAI_Analysis.docx');
    expect(rendered).not.toContain('目标页面');
  });
});
