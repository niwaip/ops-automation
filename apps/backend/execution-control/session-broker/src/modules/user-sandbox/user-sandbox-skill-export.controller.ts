import { BadRequestException, Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { InternalAuthGuard } from '../../common/guards/internal-auth.guard';
import {
  ListExportableSkillsResult,
  UserSandboxSkillExportService,
} from './user-sandbox-skill-export.service';

@ApiTags('User Sandboxes')
@UseGuards(InternalAuthGuard)
@Controller('user-sandboxes')
export class UserSandboxSkillExportController {
  constructor(private readonly skillExportService: UserSandboxSkillExportService) {}

  @Get('skills')
  @ApiOperation({ summary: '列出沙箱可导出的共享 Skill、用户个人 Skill 与自定义报表模板' })
  @ApiResponse({ status: 200, description: '返回可导出 Skill 列表' })
  listSkills(@Query('userId') userId?: string): ListExportableSkillsResult {
    return this.skillExportService.listExportableSkills(userId);
  }

  @Get('skills/export')
  @ApiOperation({ summary: '导出完整 Skill 包（ZIP）' })
  @ApiResponse({ status: 200, description: '返回 Skill ZIP 压缩包' })
  async exportSkill(
    @Query('scope') scope: string,
    @Query('name') name: string,
    @Query('userId') userId: string | undefined,
    @Query('includeTests') includeTests: string | undefined,
    @Query('includeUserProfiles') includeUserProfiles: string | undefined,
    @Query('stripInstances') stripInstances: string | undefined,
    @Res() res: Response
  ): Promise<void> {
    if (scope !== 'shared' && scope !== 'personal') {
      throw new BadRequestException('scope 必须为 shared 或 personal');
    }
    if (!name) {
      throw new BadRequestException('name 不能为空');
    }

    const { buffer, fileName } = await this.skillExportService.exportSkillZip({
      scope,
      name,
      userId,
      includeTests: includeTests !== 'false',
      includeUserProfiles: includeUserProfiles === 'true',
      stripInstances: stripInstances !== 'false',
    });

    const encodedFileName = encodeURIComponent(fileName);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodedFileName}"; filename*=UTF-8''${encodedFileName}`
    );
    res.setHeader('Cache-Control', 'no-store');
    res.send(buffer);
  }

  @Get('report-profiles/export')
  @ApiOperation({ summary: '导出用户沙箱中的自定义报表模板（JSON）' })
  @ApiResponse({ status: 200, description: '返回报表模板 JSON' })
  exportReportProfile(
    @Query('userId') userId: string,
    @Query('profileId') profileId: string,
    @Query('stripInstances') stripInstances: string | undefined,
    @Res() res: Response
  ): void {
    if (!userId) {
      throw new BadRequestException('userId 不能为空');
    }
    if (!profileId) {
      throw new BadRequestException('profileId 不能为空');
    }

    const { buffer, fileName } = this.skillExportService.exportReportProfile(
      userId,
      profileId,
      stripInstances !== 'false'
    );

    const encodedFileName = encodeURIComponent(fileName);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodedFileName}"; filename*=UTF-8''${encodedFileName}`
    );
    res.setHeader('Cache-Control', 'no-store');
    res.send(buffer);
  }
}
