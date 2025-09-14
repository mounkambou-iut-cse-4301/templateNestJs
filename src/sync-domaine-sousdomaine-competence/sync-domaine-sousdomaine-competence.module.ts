import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { HttpModule } from '@nestjs/axios';

import { SyncDomaineSousdomaineCompetenceController } from './sync-domaine-sousdomaine-competence.controller';
import { RefsSyncService } from './sync-domaine-sousdomaine-competence.service';
import { PrismaModule } from '../prisma/prisma.module';

@Module({
  imports: [
    PrismaModule,
    ScheduleModule.forRoot(),
    HttpModule,
  ],
  controllers: [SyncDomaineSousdomaineCompetenceController],
  providers: [RefsSyncService],
  exports: [],
})
export class SyncDomaineSousdomaineCompetenceModule {}
