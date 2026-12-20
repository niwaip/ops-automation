import { ChatResultNormalizerService } from './chat-result-normalizer.service';

describe('ChatResultNormalizerService', () => {
  const service = new ChatResultNormalizerService();

  it('normalizes standard workflow result envelope', () => {
    const normalized = service.normalize(
      {
        execution: {
          status: 'success',
          executionId: 'exec-1',
        },
        result: {
          resultType: 'report',
          title: '销售日报',
          summary: '日报已生成并发送。',
          businessData: {
            orderCount: 12,
          },
        },
        artifacts: [
          {
            type: 'file',
            name: 'report.pdf',
            downloadUrl: 'https://example.com/report.pdf',
          },
        ],
        presentation: {
          preferAiSummary: true,
          summaryFormat: 'markdown',
          detailText: '## 销售日报\n\n- 订单数: 12',
          detailFormat: 'markdown',
        },
      },
      {
        executionId: 'exec-1',
        status: 'success',
      }
    );

    expect(normalized.resultType).toBe('report');
    expect(normalized.title).toBe('销售日报');
    expect(normalized.summary).toBe('日报已生成并发送。');
    expect(normalized.summaryFormat).toBe('markdown');
    expect(normalized.detailText).toBe('## 销售日报\n\n- 订单数: 12');
    expect(normalized.detailFormat).toBe('markdown');
    expect(normalized.structuredData).toEqual({ orderCount: 12 });
    expect(normalized.downloadUrl).toBe('https://example.com/report.pdf');
    expect(normalized.hasBusinessResult).toBe(true);

    const contract = service.toContract(normalized, { executionId: 'exec-1', status: 'success' });
    expect(contract._version).toBe('1');
    expect(contract.executionId).toBe('exec-1');
    expect(contract.status).toBe('success');
    expect(contract.hasBusinessResult).toBe(true);
    expect(contract.chatSummary).toBe('日报已生成并发送。');
    expect(contract.summaryFormat).toBe('markdown');
    expect(contract.title).toBe('销售日报');
    expect(contract.businessData).toEqual({ orderCount: 12 });
    expect(contract.downloadUrl).toBe('https://example.com/report.pdf');
  });


  it('falls back to legacy result fields', () => {
    const normalized = service.normalize(
      {
        summary: '同步完成，共处理 18 条记录。',
        output: {
          processedCount: 18,
        },
        temporalLink: 'https://temporal.local/executions/exec-2',
      },
      {
        executionId: 'exec-2',
        status: 'success',
      }
    );

    expect(normalized.summary).toBe('同步完成，共处理 18 条记录。');
    expect(normalized.structuredData).toEqual({ processedCount: 18 });
    expect(normalized.temporalLink).toBe('https://temporal.local/executions/exec-2');
    expect(service.formatForChat(normalized, 'exec-2')).toBe('同步完成，共处理 18 条记录。');
  });

  it('uses detail text as the chat answer instead of a notification-only count', () => {
    const normalized = service.normalize({
      execution: { status: 'success' },
      result: { businessData: { results: [{ title: 'DSH 安装方法' }] } },
      presentation: {
        chatSummary: '找到 1 条相关结果',
        notificationSummary: '找到 1 条相关结果',
        detailText: '1. DSH 安装方法\n   执行 npm install ...',
      },
    });

    expect(service.formatForChat(normalized, 'exec-search')).toBe(
      '1. DSH 安装方法\n   执行 npm install ...',
    );
  });

  it('treats string result field as user-readable summary instead of structured json', () => {
    const normalized = service.normalize(
      {
        result: 'Beijing 天气报告\n\n【今天概览】\n当前天气：Mist',
        temporalLink: 'https://temporal.local/executions/exec-3',
      },
      {
        executionId: 'exec-3',
        status: 'success',
      }
    );

    expect(normalized.summary).toBe('Beijing 天气报告\n\n【今天概览】\n当前天气：Mist');
    expect(normalized.body).toBe('Beijing 天气报告\n\n【今天概览】\n当前天气：Mist');
    expect(normalized.structuredData).toBeUndefined();
    expect(service.formatForChat(normalized, 'exec-3')).toBe(
      'Beijing 天气报告\n\n【今天概览】\n当前天气：Mist'
    );
  });

  it('summarizes rendered document result instead of dumping raw json', () => {
    const normalized = service.normalize(
      {
        format: 'docx',
        status: 'rendered',
        skillId: 'skill-1',
        fileName: '保密合同_202606151327.docx',
        templateId: 'template-1',
        downloadUrl: 'https://example.com/generated.docx',
      },
      {
        executionId: 'exec-4',
        status: 'success',
      }
    );

    expect(normalized.downloadUrl).toBe('https://example.com/generated.docx');
    expect(service.formatForChat(normalized, 'exec-4')).toBe(
      '文档已生成。\n- 文件名：保密合同_202606151327.docx\n- 格式：DOCX\n- 可直接下载查看。'
    );
  });

  it('presents contract business data before a completion-only workflow title', () => {
    const normalized = service.normalize(
      {
        execution: { status: 'success' },
        result: {
          resultType: 'generic',
          title: 'weather_query_workflow',
          summary: null,
          businessData: {
            date: '2026-08-12',
            morning: { tempC: '26' },
            noon: { tempC: '28' },
            evening: { tempC: '27' },
          },
        },
        presentation: {
          preferAiSummary: true,
          chatSummary: null,
        },
      },
      { executionId: 'exec-weather', status: 'success' }
    );

    expect(service.formatForChat(normalized, 'exec-weather')).toContain('"date": "2026-08-12"');
    expect(service.formatForChat(normalized, 'exec-weather')).not.toBe(
      'weather_query_workflow已完成。'
    );
    expect(service.toContract(normalized, { executionId: 'exec-weather' }).chatSummary).toContain(
      '"morning"'
    );
  });

  it('formats multi-artifact split result cleanly as markdown list with links', () => {
    const normalized = service.normalize(
      {
        artifact: {
          id: 'art-1',
          name: 'part1.pdf',
          url: 'https://example.com/part1.pdf',
          sizeBytes: 102400,
        },
        artifacts: [
          {
            id: 'art-1',
            name: 'part1.pdf',
            url: 'https://example.com/part1.pdf',
            sizeBytes: 102400,
          },
          {
            id: 'art-2',
            name: 'part2.pdf',
            url: 'https://example.com/part2.pdf',
            sizeBytes: 204800,
          },
        ],
        operation: 'split',
        pageCount: 2,
        selectedPages: [1, 2],
      },
      { executionId: 'exec-split', status: 'success' }
    );

    const formatted = service.formatForChat(normalized, 'exec-split');
    expect(formatted).toContain('已为您生成 2 个文档产物：');
    expect(formatted).toContain('[part1.pdf](https://example.com/part1.pdf) (100 KB)');
    expect(formatted).toContain('[part2.pdf](https://example.com/part2.pdf) (200 KB)');
    expect(formatted).toContain('执行单 ID: exec-split');
  });

  it('formats workflow document execution result with nested result.result cleanly', () => {
    const normalized = service.normalize(
      {
        result: {
          title: 'ConfidentialityAgreementGenerationWorkflow',
          resultType: 'document',
          businessData: {
            result: {
              format: 'docx',
              status: 'rendered',
              skillId: 'skill-123',
              fileName: '保密合同_豆包有限公司_v1_20260920.docx',
              templateId: 'template-123',
              downloadUrl: 'http://example.com/download/file.docx',
            },
          },
        },
        artifacts: [
          {
            name: '保密合同_豆包有限公司_v1_20260920.docx',
            type: 'file',
            downloadUrl: 'http://example.com/download/file.docx',
          },
        ],
        downloadUrl: 'http://example.com/download/file.docx',
      },
      { executionId: 'exec-doc-1', status: 'success' }
    );

    const formatted = service.formatForChat(normalized, 'exec-doc-1');
    expect(formatted).toBe(
      '文档已生成。\n- 文件名：保密合同_豆包有限公司_v1_20260920.docx\n- 格式：DOCX\n- 可直接下载查看。'
    );
  });

  it('normalizes tool result containing answer field directly into presentation text without raw JSON dump', () => {
    const rawResult = {
      query: 'deepseek harness的安装方法',
      answer: '### 🔍 工作空间文档探查结果\n\n针对 "deepseek harness的安装方法"，在工作空间中检索到 2 个相关文档：\n\n### 📄 03-spell-unique.md',
      citations: [
        {
          fileName: '03-spell-unique.md',
          snippet: 'source tests/harness.sh',
        },
      ],
    };

    const normalized = service.normalize(rawResult, {
      executionId: 'exec-answer-1',
      status: 'success',
    });

    expect(normalized.summary).toContain('### 🔍 工作空间文档探查结果');
    expect(normalized.detailText).toContain('### 🔍 工作空间文档探查结果');
    expect(normalized.summaryFormat).toBe('markdown');
    expect(normalized.envelope.presentation?.preferAiSummary).toBe(false);

    const formatted = service.formatForChat(normalized, 'exec-answer-1');
    expect(formatted).toContain('### 🔍 工作空间文档探查结果');
    expect(formatted).not.toContain('任务已完成，返回结果如下：\n\n{');
  });

  it('normalizes nested browser screenshot artifacts and drops empty artifact shells', () => {
    const normalized = service.normalize(
      {
        envelope: {
          result: {
            title: '百度搜索并打开指定结果',
            businessData: {
              result: {
                artifacts: [
                  {
                    status: 'success',
                    command: 'click_result',
                    artifact: {
                      path: '/backend-var/tmp/browser-worker/playwright-cli-artifacts/exec-1-auto.png',
                    },
                    snapshot: {
                      id: 'exec-1-auto',
                      path: '/backend-var/tmp/browser-worker/playwright-cli-artifacts/exec-1-auto.png',
                    },
                  },
                ],
              },
            },
          },
          artifacts: [{ type: 'artifact' }],
        },
      },
      { executionId: 'exec-1', status: 'success' }
    );

    expect(normalized.artifacts).toEqual([
      expect.objectContaining({
        type: 'snapshot',
        name: 'click_result-snapshot',
        url: '/api/browser-runtime/artifacts/exec-1-auto.png',
        downloadUrl: '/api/browser-runtime/artifacts/exec-1-auto.png',
        mimeType: 'image/png',
      }),
    ]);
    expect(normalized.downloadUrl).toBe('/api/browser-runtime/artifacts/exec-1-auto.png');
  });
});
