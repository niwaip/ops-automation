import { CanActivate,ExecutionContext,Injectable,Optional,UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import * as crypto from 'crypto';
import { INTERNAL_ONLY_KEY, IS_PUBLIC_KEY } from '../metadata/authz.constants';

const INTERNAL_ALLOWED_ROLES = new Set(['employee', 'manager', 'admin']);

const INSECURE_INTERNAL_SECRETS = new Set([
  'ops_internal_shared_secret_change_me',
  'ops_local_dev_jwt_secret_2026_06_02_8f4a6c9d7b1e53aa',
  'ops-automation-jwt-secret-key-change-in-production',
  'jwt_secret_key_change_in_production',
  'secret',
  'change_me',
  'default_secret',
]);

@Injectable()
export class JwtAuthGuard implements CanActivate {
  private readonly reflector: Reflector;

  constructor(
    private readonly jwtService: JwtService,
    @Optional() reflector?: Reflector
  ) {
    this.reflector = reflector ?? new Reflector();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isInternalOnly = this.reflector.getAllAndOverride<boolean>(INTERNAL_ONLY_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const request = context.switchToHttp().getRequest();
    const authMode = await this.tryAuthenticate(request);

    if (isInternalOnly) {
      if (authMode !== 'internal') {
        throw new UnauthorizedException('Internal service authentication required');
      }
      return true;
    }

    if (isPublic) {
      return true;
    }

    if (!authMode) {
      throw new UnauthorizedException('Authorization header is required');
    }

    return true;
  }

  private async tryAuthenticate(request: any): Promise<'internal' | 'jwt' | false> {
    const isProduction = process.env.NODE_ENV === 'production';
    const internalSecret =
      process.env.INTERNAL_API_SHARED_SECRET ||
      process.env.INTERNAL_API_SECRET ||
      (!isProduction ? process.env.JWT_SECRET : undefined);
    const internalAuth =
      request.headers['x-internal-auth'] || request.headers['x-internal-secret'];
    const internalUserId = request.headers['x-user-id'];
    const internalUserRole = request.headers['x-user-role'];
    const internalUsername = request.headers['x-user-name'];

    if (
      internalSecret &&
      (!isProduction || (!INSECURE_INTERNAL_SECRETS.has(internalSecret) && internalSecret.length >= 16)) &&
      typeof internalAuth === 'string' &&
      internalAuth.length > 0
    ) {
      const provBuf = Buffer.from(internalAuth);
      const expBuf = Buffer.from(internalSecret);
      if (provBuf.length === expBuf.length && crypto.timingSafeEqual(provBuf, expBuf)) {
        const requestedRole =
          typeof internalUserRole === 'string' && internalUserRole.trim()
            ? internalUserRole.trim()
            : 'employee';
        const safeRole = INTERNAL_ALLOWED_ROLES.has(requestedRole) ? requestedRole : 'employee';

        request.user = {
          id:
            typeof internalUserId === 'string' && internalUserId.trim()
              ? internalUserId
              : 'system',
          username:
            typeof internalUsername === 'string' && internalUsername.trim()
              ? internalUsername
              : 'system',
          role: safeRole,
          activeOrgId: null,
        };
        return 'internal';
      }
    }

    const authorization = request.headers.authorization;
    if (!authorization) {
      return false;
    }

    const token = authorization.replace(/^Bearer\s+/i, '');
    if (!token) {
      return false;
    }

    try {
      const payload = await this.jwtService.verifyAsync<{
        sub: string;
        username: string;
        role: string;
        activeOrgId?: string | null;
      }>(token);
      request.user = {
        id: payload.sub,
        username: payload.username,
        role: payload.role,
        activeOrgId: payload.activeOrgId ?? null,
      };
      return 'jwt';
    } catch {
      return false;
    }
  }
}
