// src/sync-geo/sync-geo.controller.ts
import { Controller, Param, ParseIntPipe, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SyncGeoService } from './sync-geo.service';

@ApiTags('api/v1/sync-geo')
@Controller('api/v1/sync-geo')
export class SyncGeoRunController {
  constructor(private readonly svc: SyncGeoService) {}

  /** Déclenche manuellement la synchro d’une commune précise depuis le central */
  @Post('commune/:id/run')
  async run(@Param('id', ParseIntPipe) id: number) {
    return this.svc.runOnce(id);
  }
}
