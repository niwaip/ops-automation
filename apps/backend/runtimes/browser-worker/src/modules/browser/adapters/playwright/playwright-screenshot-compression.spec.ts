import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { PlaywrightInspectionHandler } from './playwright-inspection.handler';
import { PlaywrightSessionManager } from './playwright-session.manager';

describe('PlaywrightInspectionHandler readScreenshotAsBase64', () => {
  it('preserves readable width for ultra-tall full-page screenshots instead of squishing to a narrow strip', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shot-compress-'));
    const imgPath = path.join(tmpDir, 'tall.png');

    try {
      // Create a synthetic noisy 1340 x 14263 image larger than compression threshold
      const noise = Buffer.alloc(1340 * 10000 * 3);
      for (let i = 0; i < noise.length; i += 7) {
        noise[i] = (i * 31) & 0xff;
      }
      await sharp(noise, { raw: { width: 1340, height: 10000, channels: 3 } })
        .png()
        .toFile(imgPath);

      const sessionManager = new PlaywrightSessionManager({} as any);
      const handler = new PlaywrightInspectionHandler({} as any, sessionManager, {} as any, {
        screenshotCompressionThresholdBytes: 1024,
        screenshotMaxDimension: 1600,
        screenshotMaxAspectRatio: 2.5,
        screenshotMaxFullPageHeight: 4000,
        screenshotJpegQuality: 70,
      });

      const dataUrl = await handler.readScreenshotAsBase64(imgPath);
      expect(dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);
      const compressedBuf = Buffer.from(dataUrl.replace('data:image/jpeg;base64,', ''), 'base64');
      const meta = await sharp(compressedBuf).metadata();

      expect(meta.width).toBe(1340);
      expect(meta.height).toBe(4000);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
