import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import * as fs from 'fs/promises';
import * as path from 'path';

const DEFAULT_RETENTION_HOURS = 48;
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

@Injectable()
export class BrowserArtifactCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BrowserArtifactCleanupService.name);
  private timer: NodeJS.Timeout | null = null;
  private readonly artifactDir =
    process.env.PLAYWRIGHT_CLI_ARTIFACT_DIR?.trim() ||
    path.join(process.cwd(), 'temp', 'playwright-cli-artifacts');

  onModuleInit(): void {
    const retentionHours = parseInt(process.env.ARTIFACT_RETENTION_HOURS || '', 10) || DEFAULT_RETENTION_HOURS;
    this.logger.log(
      `BrowserArtifactCleanupService initialized. Artifact retention: ${retentionHours}h, target dir: ${this.artifactDir}`
    );

    // Initial pass on startup
    this.cleanupOldArtifacts().catch((err) => {
      this.logger.warn(`Initial artifact cleanup failed: ${err.message}`);
    });

    // Scheduled periodic pass
    this.timer = setInterval(() => {
      this.cleanupOldArtifacts().catch((err) => {
        this.logger.warn(`Periodic artifact cleanup failed: ${err.message}`);
      });
    }, DEFAULT_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Scan artifact directory and remove files older than retention threshold.
   */
  async cleanupOldArtifacts(): Promise<{ removedCount: number; scannedCount: number }> {
    const retentionHours = parseInt(process.env.ARTIFACT_RETENTION_HOURS || '', 10) || DEFAULT_RETENTION_HOURS;
    const maxAgeMs = retentionHours * 3600 * 1000;
    const now = Date.now();

    let removedCount = 0;
    let scannedCount = 0;

    try {
      const targetDirs = Array.from(
        new Set([this.artifactDir, path.join(process.cwd(), '.playwright-cli')])
      );
      for (const dir of targetDirs) {
        try {
          await fs.access(dir);
        } catch {
          continue;
        }
        await this.cleanDirectory(dir, maxAgeMs, now, (r, s) => {
          removedCount += r;
          scannedCount += s;
        });
      }
      if (removedCount > 0) {
        this.logger.log(`Pruned ${removedCount} expired artifacts (scanned: ${scannedCount}, retention: ${retentionHours}h)`);
      }
    } catch (err: any) {
      this.logger.warn(`Failed during artifact cleanup: ${err.message}`);
    }

    return { removedCount, scannedCount };
  }

  private async cleanDirectory(
    dir: string,
    maxAgeMs: number,
    now: number,
    onResult: (removed: number, scanned: number) => void
  ): Promise<void> {
    let removed = 0;
    let scanned = 0;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      scanned++;
      const filePath = path.join(dir, entry.name);
      try {
        const stats = await fs.stat(filePath);
        if (now - stats.mtimeMs > maxAgeMs) {
          await fs.unlink(filePath);
          removed++;
        }
      } catch {
        // File might have been removed concurrently
      }
    }
    onResult(removed, scanned);
  }
}
