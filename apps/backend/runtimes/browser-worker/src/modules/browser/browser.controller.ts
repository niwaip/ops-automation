import {
  Controller,
  Post,
  Body,
  Get,
  Param,
  Query,
  Req,
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
  Res,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';
import type { Request, Response } from 'express';
import { Public } from '../../common/guards/internal-auth.guard';
import { verifyArtifactToken } from './application/browser-artifact-token.util';
import { BrowserService } from './browser.service';
import {
  AssertBrowserStateDto,
  BrowserPageAssertionResultDto,
  BrowserExecutionBackendDto,
  BrowserControlStateDto,
  BrowserPageStateDto,
  ExecuteStepDto,
  ExecuteStepResultDto,
  FreezeBrowserSessionDto,
  InspectBrowserStateDto,
  ResumeBrowserSessionDto,
} from '../../dto/worker.dto';
import { MCPCommand } from './adapters/browser-execution.adapter';
import { BrowserActionStep } from './domain/browser-step.types';
import { ExportOptions } from './application/browser-script-export.service';

@ApiTags('browser')
@Controller('browser')
export class BrowserController {
  private readonly artifactDir =
    process.env.PLAYWRIGHT_CLI_ARTIFACT_DIR?.trim() ||
    path.join(process.cwd(), 'temp', 'playwright-cli-artifacts');

  constructor(private readonly browserService: BrowserService) {}

  @Post('init')
  @ApiOperation({ summary: 'Initialize browser session for AI control' })
  @ApiResponse({ status: 200, description: 'Browser initialized successfully' })
  @ApiResponse({ status: 500, description: 'Failed to initialize browser' })
  async initBrowser(
    @Body()
    body: {
      backend?: BrowserExecutionBackendDto;
      runtimeSessionId?: string;
      initialUrl?: string;
      sessionPreferences?: {
        mode?: 'interactive' | 'agent';
        enableCodegen?: boolean;
        headless?: boolean;
      };
    } = {}
  ): Promise<{ success: boolean; message: string; endpoints?: any }> {
    return this.browserService.initBrowser(body);
  }

  @Post('execute')
  @ApiOperation({ summary: 'Execute MCP commands on the browser' })
  @ApiResponse({ status: 200, description: 'Commands executed successfully' })
  @ApiResponse({ status: 400, description: 'Browser not initialized' })
  async executeCommands(
    @Body()
    body: {
      commands: MCPCommand[];
      backend?: BrowserExecutionBackendDto;
      runtimeSessionId?: string;
      includeArtifacts?: boolean;
      includeSteps?: boolean;
    }
  ): Promise<{ success: boolean; results: any[]; message?: string; steps?: BrowserActionStep[] }> {
    return this.browserService.executeCommands(body.commands, body);
  }

  @Post('reset')
  @ApiOperation({ summary: 'Reset browser session' })
  @ApiResponse({ status: 200, description: 'Browser reset successfully' })
  async resetBrowser(
    @Body()
    body: {
      backend?: BrowserExecutionBackendDto;
      runtimeSessionId?: string;
    } = {}
  ): Promise<{ success: boolean }> {
    await this.browserService.resetBrowser(body);
    return { success: true };
  }

  @Post('execute-step')
  @ApiOperation({ summary: 'Execute a standardized step' })
  @ApiResponse({ status: 200, type: ExecuteStepResultDto, description: 'Step execution result' })
  @ApiResponse({ status: 400, description: 'Browser not initialized' })
  async executeStep(
    @Body() dto: ExecuteStepDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response
  ): Promise<ExecuteStepResultDto> {
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    };
    req.on('close', onClose);
    try {
      return await this.browserService.executeStep(dto, controller.signal);
    } finally {
      req.removeListener('close', onClose);
    }
  }

  @Post('cancel')
  @ApiOperation({ summary: 'Cancel active browser step execution and release session resources' })
  async cancelExecution(
    @Body()
    body: {
      runtimeSessionId: string;
      backend?: BrowserExecutionBackendDto;
      reason?: string;
    }
  ): Promise<{ cancelled: boolean; abortedRequests: number }> {
    if (!body?.runtimeSessionId?.trim()) {
      throw new BadRequestException('runtimeSessionId is required');
    }
    return this.browserService.cancelExecution({
      runtimeSessionId: body.runtimeSessionId.trim(),
      backend: body.backend,
      reason: body.reason,
    });
  }

  @Post('inspect-state')
  @ApiOperation({ summary: 'Inspect current browser page state' })
  @ApiResponse({
    status: 200,
    type: BrowserPageStateDto,
    description: 'Current browser page state',
  })
  async inspectState(@Body() dto: InspectBrowserStateDto): Promise<BrowserPageStateDto> {
    return this.browserService.inspectState(dto);
  }

  @Post('assert-state')
  @ApiOperation({ summary: 'Assert browser page state and content conditions' })
  @ApiResponse({
    status: 200,
    type: BrowserPageAssertionResultDto,
    description: 'Browser assertion result',
  })
  async assertState(@Body() dto: AssertBrowserStateDto): Promise<BrowserPageAssertionResultDto> {
    return this.browserService.assertState(dto);
  }

  @Post('freeze')
  @ApiOperation({ summary: 'Freeze browser execution for human takeover' })
  @ApiResponse({ status: 200, type: BrowserControlStateDto, description: 'Browser session frozen' })
  async freeze(@Body() dto: FreezeBrowserSessionDto): Promise<BrowserControlStateDto> {
    return this.browserService.freeze(dto);
  }

  @Post('resume')
  @ApiOperation({ summary: 'Resume browser execution after human takeover' })
  @ApiResponse({
    status: 200,
    type: BrowserControlStateDto,
    description: 'Browser session resumed',
  })
  async resume(@Body() dto: ResumeBrowserSessionDto): Promise<BrowserControlStateDto> {
    return this.browserService.resume(dto);
  }

  @Post('export-script')
  @ApiOperation({ summary: 'Export steps to Playwright script' })
  @ApiResponse({ status: 200, description: 'Script exported successfully' })
  async exportScript(
    @Body()
    body: {
      steps: BrowserActionStep[];
      options?: ExportOptions;
    }
  ): Promise<{ script: string }> {
    const script = this.browserService.exportScript(body.steps, body.options);
    return { script };
  }

  @Post('generate-schema')
  @ApiOperation({ summary: 'Generate params schema from steps' })
  @ApiResponse({ status: 200, description: 'Schema generated successfully' })
  async generateSchema(
    @Body()
    body: {
      steps: BrowserActionStep[];
    }
  ): Promise<{ schema: Record<string, any> }> {
    const schema = this.browserService.generateParamsSchema(body.steps);
    return { schema };
  }

  @Public()
  @Get('artifacts/:filename')
  @ApiOperation({ summary: 'Serve browser execution artifacts' })
  @ApiResponse({ status: 200, description: 'Artifact file content' })
  @ApiResponse({ status: 401, description: 'Unauthorized access to artifact' })
  @ApiResponse({ status: 404, description: 'Artifact not found' })
  async getArtifact(
    @Param('filename') filename: string,
    @Query('token') token: string | undefined,
    @Req() req: Request,
    @Res() res: Response
  ): Promise<void> {
    const normalizedFilename = path.basename(filename || '').trim();
    if (!normalizedFilename || normalizedFilename !== filename) {
      throw new BadRequestException('Invalid artifact filename');
    }

    const isProduction = process.env.NODE_ENV === 'production';
    const requireAuth = isProduction || process.env.ARTIFACT_REQUIRE_AUTH === 'true';

    const hasValidToken = verifyArtifactToken(normalizedFilename, token);
    const internalSecret = process.env.INTERNAL_API_SHARED_SECRET;
    const provInternal = req.headers['x-internal-auth'];
    const hasValidInternal = Boolean(
      internalSecret &&
      typeof provInternal === 'string' &&
      provInternal.length === internalSecret.length &&
      crypto.timingSafeEqual(Buffer.from(provInternal), Buffer.from(internalSecret))
    );
    const hasBearer = Boolean(req.headers['authorization']?.startsWith('Bearer '));

    const isAuthorized = hasValidToken || hasValidInternal || hasBearer;
    if (!isAuthorized && requireAuth) {
      throw new UnauthorizedException('Valid artifact token or authorization required');
    }

    const artifactPath = path.join(this.artifactDir, normalizedFilename);
    try {
      await fs.access(artifactPath);
    } catch {
      throw new NotFoundException('Artifact not found');
    }

    res.sendFile(artifactPath);
  }

  // v4.1 P0: recorder state capture/restore/cleanup endpoints.
  // Worker owns the state files (PLAYWRIGHT_CLI_ARTIFACT_DIR/recorder-state/...).
  // ai-orchestrator only stores the opaque stateHandle + metadata.

  @Post('state/capture')
  @ApiOperation({ summary: 'Capture browser storage state before recorder action' })
  @ApiResponse({ status: 200, description: 'State captured and persisted to worker filesystem' })
  @ApiResponse({ status: 400, description: 'Missing runtimeSessionId / executionIndex' })
  async captureState(
    @Body() body: { runtimeSessionId: string; executionIndex: number }
  ): Promise<{ stateHandle: string; url?: string; capturedAt: string }> {
    if (!body?.runtimeSessionId) {
      throw new BadRequestException('runtimeSessionId is required');
    }
    if (typeof body.executionIndex !== 'number' || !Number.isFinite(body.executionIndex) || body.executionIndex < 0) {
      throw new BadRequestException('executionIndex must be a non-negative number');
    }
    return this.browserService.captureState({
      runtimeSessionId: body.runtimeSessionId,
      executionIndex: body.executionIndex,
    });
  }

  @Post('state/restore')
  @ApiOperation({ summary: 'Restore browser state from a previously captured stateHandle' })
  @ApiResponse({ status: 200, description: 'State restored (possibly partial)' })
  @ApiResponse({ status: 400, description: 'Missing runtimeSessionId / stateHandle' })
  async restoreState(
    @Body() body: { runtimeSessionId: string; stateHandle: string }
  ): Promise<{ restored: boolean; partial?: boolean; reason?: string; url?: string }> {
    if (!body?.runtimeSessionId) {
      throw new BadRequestException('runtimeSessionId is required');
    }
    if (!body?.stateHandle || typeof body.stateHandle !== 'string') {
      throw new BadRequestException('stateHandle is required');
    }
    return this.browserService.restoreState({
      runtimeSessionId: body.runtimeSessionId,
      stateHandle: body.stateHandle,
    });
  }

  @Post('state/cleanup-after')
  @ApiOperation({ summary: 'Clean up recorder state files at and after the given executionIndex' })
  @ApiResponse({ status: 200, description: 'Cleanup result with count of removed files' })
  async cleanupStateAfter(
    @Body() body: { runtimeSessionId: string; executionIndex: number }
  ): Promise<{ cleanedCount: number }> {
    if (!body?.runtimeSessionId) {
      throw new BadRequestException('runtimeSessionId is required');
    }
    if (typeof body.executionIndex !== 'number' || !Number.isFinite(body.executionIndex) || body.executionIndex < 0) {
      throw new BadRequestException('executionIndex must be a non-negative number');
    }
    return this.browserService.cleanupStateFilesAfter({
      runtimeSessionId: body.runtimeSessionId,
      executionIndex: body.executionIndex,
    });
  }

  @Post('state/cleanup-all')
  @ApiOperation({ summary: 'Clean up all recorder state files for a session' })
  @ApiResponse({ status: 200, description: 'Cleanup result with count of removed files' })
  async cleanupAllState(
    @Body() body: { runtimeSessionId: string }
  ): Promise<{ cleanedCount: number }> {
    if (!body?.runtimeSessionId) {
      throw new BadRequestException('runtimeSessionId is required');
    }
    return this.browserService.cleanupAllStateFiles({
      runtimeSessionId: body.runtimeSessionId,
    });
  }
}
