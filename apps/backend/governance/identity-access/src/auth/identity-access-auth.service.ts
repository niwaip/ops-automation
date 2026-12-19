import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'crypto';
import * as bcrypt from 'bcryptjs';
import type {
  IdentityAccessAuthRepository,
  IdentityAccessAuthUserRecord,
  IdentityAccessUserProfileRecord,
} from '../adapters/auth-repository';
import { IDENTITY_ACCESS_AUTH_REPOSITORY } from '../adapters/tokens';
import type {
  IdentityAccessLoginResult,
  IdentityAccessMeResult,
  IdentityAccessRefreshResult,
  IdentityAccessSsoCallbackInput,
  IdentityAccessSsoStartInput,
  IdentityAccessUser,
} from './auth.types';

@Injectable()
export class IdentityAccessAuthService {
  private readonly bcryptCost = 12;
  private readonly logger = new Logger(IdentityAccessAuthService.name);

  constructor(
    @Inject(IDENTITY_ACCESS_AUTH_REPOSITORY)
    private readonly authRepository: IdentityAccessAuthRepository,
    private readonly jwtService: JwtService
  ) {}

  async login(input: {
    username: string;
    password: string;
  }): Promise<IdentityAccessLoginResult> {
    const user = await this.authRepository.findUserByUsername(input.username);

    if (!user || !user.isActive) {
      throw new UnauthorizedException('Invalid username or password');
    }

    const isPasswordValid = await this.verifyPassword(
      input.password,
      user.passwordHash,
      user.username
    );

    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid username or password');
    }

    try {
      await this.authRepository.updateLastLoginAt(user.id);
    } catch (error: any) {
      this.logger.warn(
        `Failed to update lastLoginAt for user ${user.username}: ${error?.message || error}`
      );
    }

    return {
      accessToken: this.generateAccessToken(user),
      refreshToken: this.generateRefreshToken(user),
      user: this.toUser(user),
      activeOrgId: user.activeOrgId ?? null,
    };
  }

  async register(input: {
    username: string;
    password: string;
    email?: string;
    role?: 'employee' | 'admin' | 'agent';
  }): Promise<{ user: IdentityAccessUser }> {
    const existingUser = await this.authRepository.findUserByUsername(input.username);

    if (existingUser) {
      throw new ConflictException('Username already exists');
    }

    if (input.email) {
      const existingEmail = await this.authRepository.findUserByEmail(input.email);
      if (existingEmail) {
        throw new ConflictException('Email already exists');
      }
    }

    const requestedRole = input.role ?? 'employee';
    if (requestedRole !== 'employee') {
      throw new BadRequestException('Only employee accounts can be self-registered');
    }

    const passwordHash = await bcrypt.hash(input.password, this.bcryptCost);
    const user = await this.authRepository.createUser({
      username: input.username,
      passwordHash,
      email: input.email,
      role: 'employee',
    });

    return { user: this.toUser(user) };
  }

  async refresh(refreshToken: string): Promise<IdentityAccessRefreshResult> {
    let payload: { sub?: string; type?: string; activeOrgId?: string | null };

    try {
      payload = await this.jwtService.verifyAsync(refreshToken);
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    if (payload.type !== 'refresh' || !payload.sub) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const user = await this.authRepository.findUserById(payload.sub);

    if (!user || !user.isActive) {
      throw new UnauthorizedException('User not found or inactive');
    }

    return {
      accessToken: this.generateAccessToken(user),
      refreshToken: this.generateRefreshToken(user),
    };
  }

  async me(userId: string): Promise<IdentityAccessMeResult> {
    const profile = await this.authRepository.findUserProfile(userId);

    if (!profile) {
      throw new UnauthorizedException('User not found');
    }

    return {
      user: this.toUser(profile),
      roles: profile.roles,
      activeOrgId: profile.activeOrgId ?? null,
      organizations: profile.organizations,
    };
  }

  async switchActiveOrganization(
    userId: string,
    orgId: string
  ): Promise<{ activeOrgId: string }> {
    const hasMembership = await this.authRepository.hasActiveOrganizationMembership(userId, orgId);

    if (!hasMembership) {
      throw new UnauthorizedException('Organization not found in user memberships');
    }

    await this.authRepository.switchActiveOrganization(userId, orgId);

    return { activeOrgId: orgId };
  }

  async changePassword(
    userId: string,
    input: { currentPassword: string; newPassword: string }
  ): Promise<{ success: boolean; message: string }> {
    const user = await this.authRepository.findUserById(userId);

    if (!user || !user.isActive) {
      throw new UnauthorizedException('User not found or inactive');
    }

    if (typeof user.passwordHash !== 'string' || !user.passwordHash.trim()) {
      throw new BadRequestException('Password login is not configured for this account');
    }

    const isCurrentPasswordValid = await this.verifyPassword(
      input.currentPassword,
      user.passwordHash,
      user.username
    );

    if (!isCurrentPasswordValid) {
      throw new BadRequestException('Current password is incorrect');
    }

    if (!input.newPassword || input.newPassword.length < 6) {
      throw new BadRequestException('New password must be at least 6 characters long');
    }

    if (input.newPassword === input.currentPassword) {
      throw new BadRequestException('New password must be different from current password');
    }

    const passwordHash = await bcrypt.hash(input.newPassword, this.bcryptCost);
    await this.authRepository.updatePasswordHash(user.id, passwordHash);

    return { success: true, message: 'Password has been changed successfully' };
  }

  async listSsoProviders(orgId?: string) {
    if (!orgId) {
      return {
        providers: [
          {
            key: 'microsoft',
            providerType: 'microsoft_oidc',
            enabled: false,
            note: 'Pass orgId to get tenant specific SSO configuration',
          },
        ],
      };
    }

    const providers = await this.authRepository.listEnabledSsoProviders(orgId);
    return { providers };
  }

  async buildSsoStartUrl(provider: string, input: IdentityAccessSsoStartInput) {
    const providerConfig = await this.authRepository.findSsoProviderConfig({
      provider,
      orgId: input.orgId,
    });

    if (!providerConfig) {
      throw new BadRequestException('SSO provider config not found');
    }

    const callbackUri = input.redirectUri || process.env.SSO_DEFAULT_CALLBACK_URL || '';
    if (!callbackUri) {
      throw new BadRequestException('SSO callback URL is not configured');
    }

    const tenantId = providerConfig.tenantId || 'common';
    const authBase =
      providerConfig.authUrl ||
      `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize`;
    const scopes = providerConfig.scopes.length > 0 ? providerConfig.scopes : ['openid', 'profile', 'email'];
    const state = `${input.orgId}:${randomBytes(24).toString('base64url')}`;

    const authUrl = new URL(authBase);
    authUrl.searchParams.set('client_id', providerConfig.clientId);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('redirect_uri', callbackUri);
    authUrl.searchParams.set('scope', scopes.join(' '));
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('response_mode', 'query');

    return {
      provider,
      orgId: input.orgId,
      authUrl: authUrl.toString(),
      callbackMode: 'planned',
    };
  }

  async handleSsoCallback(provider: string, callback: IdentityAccessSsoCallbackInput) {
    return {
      provider,
      orgId: callback.orgId,
      status: 'pending_implementation',
      message:
        'SSO callback exchange and user provisioning are reserved for enterprise IdP integration.',
      received: {
        hasCode: Boolean(callback.code),
        hasIdToken: Boolean(callback.idToken),
        hasState: Boolean(callback.state),
      },
    };
  }

  private async verifyPassword(
    rawPassword: string,
    passwordHash: string | null | undefined,
    username: string
  ): Promise<boolean> {
    if (typeof passwordHash !== 'string' || !passwordHash.trim()) {
      this.logger.warn(`User ${username} has an invalid password hash`);
      return false;
    }

    try {
      return await bcrypt.compare(rawPassword, passwordHash);
    } catch (error: any) {
      this.logger.warn(
        `Password verification failed for user ${username}: ${error?.message || error}`
      );
      return false;
    }
  }

  private generateAccessToken(user: {
    id: string;
    username: string;
    role: string;
    activeOrgId?: string | null;
  }): string {
    return this.jwtService.sign(
      {
        sub: user.id,
        username: user.username,
        role: user.role,
        activeOrgId: user.activeOrgId ?? null,
      },
      { expiresIn: '15m' }
    );
  }

  private generateRefreshToken(user: {
    id: string;
    username: string;
    role: string;
    activeOrgId?: string | null;
  }): string {
    return this.jwtService.sign(
      {
        sub: user.id,
        username: user.username,
        role: user.role,
        activeOrgId: user.activeOrgId ?? null,
        type: 'refresh',
      },
      { expiresIn: '7d' }
    );
  }

  private toUser(
    user: IdentityAccessAuthUserRecord | IdentityAccessUserProfileRecord
  ): IdentityAccessUser {
    return {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role as 'employee' | 'admin' | 'agent',
      isActive: user.isActive,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  }
}
