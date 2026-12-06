import { Module } from '@nestjs/common';
import { WorkspaceService } from './workspace.service';
import { WorkspaceController } from './workspace.controller';
import { LocalDiskStorageService } from './storage/local-disk-storage.service';
import { STORAGE_DRIVER } from './storage/storage-driver.interface';
import { WorkspaceContentIndexerService } from './workspace-content-indexer.service';
import { WorkspaceDigestService } from './workspace-digest.service';
import { WorkspaceNoteService } from './workspace-note.service';
import { WorkspaceProcessArchiveService } from './workspace-process-archive.service';
import { WorkspaceSearchService } from './workspace-search.service';
import { WorkspaceArtifactSyncHelper } from './workspace-artifact-sync.helper';
import { WorkspaceNoteAiHelper } from './workspace-note-ai.helper';
import { WorkspaceTempCleanerService } from './workspace-temp-cleaner.service';
import { PersonalKnowledgeController } from './personal-knowledge.controller';
import { PersonalKnowledgeService } from './personal-knowledge.service';
import { WorkspaceKnowledgeGraphService } from './workspace-knowledge-graph.service';

@Module({
  controllers: [WorkspaceController, PersonalKnowledgeController],
  providers: [
    PersonalKnowledgeService,
    WorkspaceKnowledgeGraphService,
    WorkspaceService,
    WorkspaceTempCleanerService,
    WorkspaceNoteService,
    WorkspaceArtifactSyncHelper,
    WorkspaceNoteAiHelper,
    WorkspaceProcessArchiveService,
    WorkspaceContentIndexerService,
    WorkspaceSearchService,
    WorkspaceDigestService,
    LocalDiskStorageService,
    {
      provide: STORAGE_DRIVER,
      useExisting: LocalDiskStorageService,
    },
  ],
  exports: [
    WorkspaceService,
    WorkspaceTempCleanerService,
    WorkspaceNoteService,
    WorkspaceArtifactSyncHelper,
    WorkspaceNoteAiHelper,
    WorkspaceProcessArchiveService,
    WorkspaceContentIndexerService,
    WorkspaceSearchService,
    WorkspaceDigestService,
    WorkspaceKnowledgeGraphService,
    STORAGE_DRIVER,
  ],
})
export class WorkspaceModule {}
