import { Body, Controller, Logger, Post, Req, UnauthorizedException } from '@nestjs/common';
import axios from 'axios';
import type { AuthenticatedRequest } from '../../auth/auth.middleware';
import { executeWebSearch } from './search-web.handler';
import { getAuthServiceUrl } from '../../../config/service-endpoints';

const DEFAULT_CREDENTIAL_CACHE_TTL_MS = 60_000;
const MAX_CREDENTIAL_CACHE_ENTRIES = 500;

type CachedUserEnv = {
  values: Record<string, string>;
  expiresAt: number;
};

/** Internal structured-search entry point. Credentials remain inside the control plane. */
@Controller('internal/search')
export class SearchWebController {
  private readonly logger = new Logger(SearchWebController.name);
  private readonly userEnvCache = new Map<string, CachedUserEnv>();
  private readonly inFlightUserEnv = new Map<string, Promise<Record<string, string>>>();
  private warnedMissingSecret = false;

  private getCacheTtlMs(): number {
    const parsed = Number(process.env.USER_CREDENTIAL_CACHE_TTL_MS);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return DEFAULT_CREDENTIAL_CACHE_TTL_MS;
    }
    return Math.trunc(parsed);
  }

  private async resolveUserEnv(userId: string): Promise<Record<string, string>> {
    const ttlMs = this.getCacheTtlMs();
    const now = Date.now();
    if (ttlMs > 0) {
      const cached = this.userEnvCache.get(userId);
      if (cached && cached.expiresAt > now) {
        return cached.values;
      }
      if (cached) {
        this.userEnvCache.delete(userId);
      }
    }

    const existingFlight = this.inFlightUserEnv.get(userId);
    if (existingFlight) {
      return existingFlight;
    }

    const secret = process.env.INTERNAL_API_SHARED_SECRET || process.env.INTERNAL_API_SECRET;
    if (!secret) {
      if (!this.warnedMissingSecret) {
        this.logger.warn(
          'INTERNAL_API_SHARED_SECRET is not configured; skipping user credential pre-fetch for web search.'
        );
        this.warnedMissingSecret = true;
      }
      return {};
    }

    const flight = (async () => {
      try {
        const authUrl = getAuthServiceUrl();
        const res = await axios.get<Record<string, string>>(
          `${authUrl}/internal/credentials/user-env/${encodeURIComponent(userId)}`,
          {
            timeout: 2500,
            headers: { 'x-internal-auth': secret },
          }
        );
        const values =
          res.data && typeof res.data === 'object' ? res.data : {};
        if (ttlMs > 0) {
          if (this.userEnvCache.size >= MAX_CREDENTIAL_CACHE_ENTRIES) {
            const oldestKey = this.userEnvCache.keys().next().value;
            if (oldestKey !== undefined) {
              this.userEnvCache.delete(oldestKey);
            }
          }
          this.userEnvCache.set(userId, { values, expiresAt: Date.now() + ttlMs });
        }
        return values;
      } catch (err: any) {
        this.logger.debug?.(`Failed to pre-fetch user credentials for user [${userId}]: ${err?.message}`);
        return {};
      } finally {
        this.inFlightUserEnv.delete(userId);
      }
    })();

    this.inFlightUserEnv.set(userId, flight);
    return flight;
  }

  @Post('web')
  async search(@Body() input: Record<string, unknown>, @Req() req: AuthenticatedRequest) {
    if (!req.user?.id) throw new UnauthorizedException('Authentication required');

    // 双重保底：如果请求体未显式附带 customApiKeys，自动根据已认证的 req.user.id 尝试加载用户专属凭据（带 TTL 缓存与并发合并）
    const existingCustomKeys =
      input.customApiKeys && typeof input.customApiKeys === 'object'
        ? (input.customApiKeys as Record<string, string>)
        : {};

    if (Object.keys(existingCustomKeys).length === 0) {
      const userEnv = await this.resolveUserEnv(req.user.id);
      if (Object.keys(userEnv).length > 0) {
        input.customApiKeys = userEnv;
      }
    }

    return executeWebSearch({ input } as any);
  }
}
