import {
  All,
  Controller,
  HttpException,
  HttpStatus,
  Logger,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Roles } from '@ops/identity-access';

function resolveSessionBrokerUrl(): string {
  if (process.env.SESSION_BROKER_URL?.trim()) {
    return process.env.SESSION_BROKER_URL.trim().replace(/\/+$/, '');
  }
  const host =
    process.env.SESSION_BROKER_HOST ||
    (process.env.DOCKER_ENV ? 'session-broker' : 'localhost');
  const port = process.env.SESSION_BROKER_PORT || '3002';
  return `http://${host}:${port}`;
}

function resolveInternalAuthHeaders(): Record<string, string> {
  const secret =
    process.env.INTERNAL_API_SHARED_SECRET ||
    process.env.INTERNAL_API_SECRET ||
    (process.env.NODE_ENV !== 'production' ? 'ops_internal_shared_secret_change_me' : '');
  if (!secret) {
    throw new HttpException(
      'INTERNAL_API_SHARED_SECRET is not configured',
      HttpStatus.INTERNAL_SERVER_ERROR
    );
  }
  return { 'x-internal-auth': secret };
}

@Roles('admin')
@Controller(['user-sandboxes', 'api/user-sandboxes'])
export class UserSandboxProxyController {
  private readonly logger = new Logger(UserSandboxProxyController.name);

  @All()
  async proxyRoot(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.forward(req, res);
  }

  @All('*')
  async proxySubpath(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.forward(req, res);
  }

  private async forward(req: Request, res: Response): Promise<void> {
    const rawUrl = req.originalUrl || req.url || '/user-sandboxes';
    const targetPath = rawUrl.replace(/^\/api(?=\/user-sandboxes(?:[/?#]|$))/, '');
    const targetUrl = `${resolveSessionBrokerUrl()}${targetPath}`;

    const headers: Record<string, string> = {
      ...resolveInternalAuthHeaders(),
    };
    const contentType = req.headers['content-type'];
    if (typeof contentType === 'string') {
      headers['content-type'] = contentType;
    }
    const accept = req.headers['accept'];
    if (typeof accept === 'string') {
      headers['accept'] = accept;
    }

    const method = (req.method || 'GET').toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';

    try {
      const upstream = await fetch(targetUrl, {
        method,
        headers,
        body:
          hasBody && req.body !== undefined
            ? typeof req.body === 'string'
              ? req.body
              : JSON.stringify(req.body)
            : undefined,
        signal: AbortSignal.timeout(60000),
      });

      const passHeaders = [
        'content-type',
        'content-disposition',
        'cache-control',
        'content-length',
      ];
      for (const h of passHeaders) {
        const val = upstream.headers.get(h);
        if (val) {
          res.setHeader(h, val);
        }
      }

      const buf = Buffer.from(await upstream.arrayBuffer());
      res.status(upstream.status).send(buf);
    } catch (err: any) {
      this.logger.warn(`Failed proxying ${method} ${targetPath}: ${err?.message || err}`);
      if (!res.headersSent) {
        res.status(HttpStatus.BAD_GATEWAY).json({
          message: 'Session broker unavailable',
        });
      }
    }
  }
}
