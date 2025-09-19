// src/sync-geo/sync-geo.module.ts
import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { SyncGeoRunController } from './sync-geo.controller';
import { PrismaModule } from '../prisma/prisma.module'; // suppose que tu as un PrismaModule qui exporte PrismaService
import { PrismaService } from 'src/prisma/prisma.service';
import { SyncGeoService } from './sync-geo.service';

@Module({
  imports: [PrismaModule, HttpModule],
  controllers: [SyncGeoRunController],
  providers: [SyncGeoService, PrismaService],
  exports: [SyncGeoService],
})
export class SyncGeoModule {}
