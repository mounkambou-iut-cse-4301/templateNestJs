// src/role-permissions/role-permissions.module.ts
import { Module } from '@nestjs/common';
import { RolePermissionsController } from './role-permissions.controller';
import { RolePermissionsService } from './role-permissions.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuthModule } from 'src/auth/auth.module';
import { PrismaModule } from 'src/prisma/prisma.module';

@Module({
  controllers: [RolePermissionsController],
  providers: [RolePermissionsService],
  imports: [AuthModule,PrismaModule],
})
export class RolePermissionsModule {}
