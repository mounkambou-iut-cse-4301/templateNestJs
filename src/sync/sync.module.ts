import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { SyncService } from './sync.service';
import { PrismaModule } from 'src/prisma/prisma.module';
import { SyncController } from './sync.controller'; // Facultatif, utile pour tester manuellement

@Module({
  imports: [HttpModule, PrismaModule],
  providers: [SyncService],
  controllers: [SyncController], // supprime si tu ne veux pas d’endpoint manuel
  exports: [SyncService],
})
export class SyncModule {}
