// src/sync-auth/sync-auth.module.ts
import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { PrismaModule } from '../prisma/prisma.module';
import { SyncGeoModule } from '../sync-geo/sync-geo.module';
import { SyncDomaineSousdomaineCompetenceModule } from '../sync-domaine-sousdomaine-competence/sync-domaine-sousdomaine-competence.module';
import { SyncTypesModule } from '../sync-types/sync-types.module';
import { SyncAuthController } from './sync-auth.controller';
import { SyncAuthService } from './sync-auth.service';

@Module({
  imports: [
    PrismaModule,
    HttpModule,
    SyncGeoModule,
    SyncDomaineSousdomaineCompetenceModule,
    SyncTypesModule,
  ],
  controllers: [SyncAuthController],
  providers: [SyncAuthService],
  exports: [SyncAuthService],
})
export class SyncAuthModule {}
