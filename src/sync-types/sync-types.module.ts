// src/sync-types/sync-types.module.ts
import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from 'src/prisma/prisma.module';

import { SyncTypesService } from './sync-types.service';
import { SyncTypesRunController } from './sync-types.controller'; // vérifie le nom du contrôleur

@Module({
  imports: [
    PrismaModule,              // fournit PrismaService
    HttpModule,                // fournit HttpService
  ],
  providers: [SyncTypesService],
  controllers: [SyncTypesRunController],
  exports: [SyncTypesService],
})
export class SyncTypesModule {}
