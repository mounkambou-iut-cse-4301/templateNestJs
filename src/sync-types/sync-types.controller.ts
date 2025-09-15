// src/sync-types/sync-types.run.controller.ts (COMMUNAL)
import { Controller, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SyncTypesService } from './sync-types.service';

@ApiTags('sync/types')
@Controller('api/v1/sync/types')
export class SyncTypesRunController {
  constructor(private readonly service: SyncTypesService) {}

  @Post('run-once')
  async runOnce() {
    const result = await this.service.runOnce();
    return { ok: true, result };
  }
}
