// src/sync-auth/sync-auth.controller.ts (COMMUNAL)
import { Body, Controller, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SyncAuthService } from './sync-auth.service';
import { LocalAuthBootstrapDto } from './dto/local-auth-bootstrap.dto';

@ApiTags('sync/auth')
@Controller('sync/auth')
export class SyncAuthController {
  constructor(private readonly syncAuth: SyncAuthService) {}

  @Post('bootstrap')
  async bootstrap(@Body() dto: LocalAuthBootstrapDto) {
    return this.syncAuth.bootstrap(dto);
  }
}
