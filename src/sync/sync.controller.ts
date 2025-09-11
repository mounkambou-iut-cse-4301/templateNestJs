import { Controller, Post } from '@nestjs/common';
import { SyncService } from './sync.service';

@Controller('api/v1/sync')
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  // Déclenche une exécution immédiate pour test
  @Post('run-once')
  async runOnce() {
    await this.sync.syncNowOnce();
    return { ok: true };
  }
}
