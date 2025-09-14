import { Controller, Post } from '@nestjs/common';
import { RefsSyncService } from './sync-domaine-sousdomaine-competence.service';
import { ApiTags } from '@nestjs/swagger';
@ApiTags('api/v1/sync-refs')
@Controller('api/v1/sync-refs')
export class SyncDomaineSousdomaineCompetenceController {
  constructor(private readonly svc: RefsSyncService) {}

  /** Déclenche une exécution immédiate (test manuel) */
  @Post('run-once')
  async runOnce() {
    const res = await this.svc.runOnce();
    return res ?? { skipped: true, reason: 'lock_held' };
  }
}
