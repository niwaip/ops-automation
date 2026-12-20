jest.mock('dockerode', () => jest.fn(() => ({})), { virtual: true });

import { RecorderService } from './recorder.service';

describe('RecorderService', () => {
  const createService = (overrides?: {
    eventEmitter?: Record<string, unknown>;
    workerService?: Record<string, unknown>;
  }) =>
    new RecorderService(
      (overrides?.eventEmitter || { emit: jest.fn() }) as any,
      (overrides?.workerService || {
        getInternalCodegenUrl: jest.fn(),
        getWorkerByRuntimeSessionId: jest.fn(),
      }) as any
    );

  it('startTakeoverRecording should reuse runtime worker internal codegen endpoint', async () => {
    const workerService = {
      getInternalCodegenUrl: jest.fn().mockReturnValue('http://172.20.0.10:3011'),
      getWorkerByRuntimeSessionId: jest.fn(),
    };
    const service = createService({ workerService });
    const startBrowserSpy = jest
      .spyOn(service, 'startBrowser')
      .mockResolvedValue({ cdpPort: 9222, noVncPort: 6080 });

    await expect(
      service.startTakeoverRecording('runtime-1', {
        startUrl: 'https://example.com/login',
        reuseExistingPage: true,
      })
    ).resolves.toEqual({ sessionId: 'runtime-1' });

    expect(startBrowserSpy).toHaveBeenCalledWith('runtime-1', 'https://example.com/login', {
      codegenBaseUrl: 'http://172.20.0.10:3011',
      reuseBrowser: true,
    });
    expect(workerService.getInternalCodegenUrl).toHaveBeenCalledWith('runtime-1');
    expect(workerService.getWorkerByRuntimeSessionId).not.toHaveBeenCalled();
  });

  it('startTakeoverRecording should fail when runtime worker is missing', async () => {
    const workerService = {
      getInternalCodegenUrl: jest.fn().mockReturnValue(undefined),
      getWorkerByRuntimeSessionId: jest.fn().mockResolvedValue(null),
    };
    const service = createService({ workerService });

    await expect(service.startTakeoverRecording('runtime-missing')).rejects.toThrow(
      'No browser worker found for runtime session runtime-missing'
    );
  });

  it('stopTakeoverRecording should return the final script returned by stopBrowser', async () => {
    const service = createService();
    (service as any).sessions.set('runtime-stop', {
      id: 'runtime-stop',
      status: 'recording',
      url: 'https://example.com',
      script: 'stale polled script',
      cdpPort: 9222,
      noVncPort: 6080,
      codegenBaseUrl: 'http://127.0.0.1:3011',
    });
    jest.spyOn(service, 'stopBrowser').mockResolvedValue('authoritative final script');

    const result = await service.stopTakeoverRecording('runtime-stop');

    expect(result.rawScript).toBe('authoritative final script');
    expect(typeof result.recordedAt).toBe('string');
  });
});
