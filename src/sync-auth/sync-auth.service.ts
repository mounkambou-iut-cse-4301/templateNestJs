// src/sync-auth/sync-auth.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { PrismaService } from '../prisma/prisma.service';
import { firstValueFrom } from 'rxjs';
import { LocalAuthBootstrapDto } from './dto/local-auth-bootstrap.dto';
import { SyncGeoService } from '../sync-geo/sync-geo.service';
import { RefsSyncService } from '../sync-domaine-sousdomaine-competence/sync-domaine-sousdomaine-competence.service';
import { SyncTypesService } from '../sync-types/sync-types.service';

@Injectable()
export class SyncAuthService {
  private readonly logger = new Logger(SyncAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly http: HttpService,
    private readonly geo: SyncGeoService,
    private readonly refs: RefsSyncService,
    private readonly types: SyncTypesService,
  ) {}

  /** Base URL du central (Setting prioritaire, sinon .env), toujours sans "/" final */
  private async getCentralUrl(): Promise<string> {
    const s = await this.prisma.setting.findFirst();
    const fromSetting = s?.centralServerUrl?.toString().trim();
    const fromEnv = process.env.CENTRAL_SERVER_URL?.toString().trim();
    const raw = (fromSetting && fromSetting.length ? fromSetting : fromEnv) || '';
    if (!raw) throw new Error('Central URL not configured (Setting.centralServerUrl or CENTRAL_SERVER_URL).');
    return raw.replace(/\/+$/, '');
  }

  async bootstrap(dto: LocalAuthBootstrapDto) {
    this.logger.log(`Bootstrap depuis central pour ${dto.email}`);

    // 1) Appel central
    const central = await this.getCentralUrl();
    const resp = await firstValueFrom(
      this.http.post(`${central}/sync/auth/bundle`, dto, {
        headers: { 'Content-Type': 'application/json' },
        timeout: 20000,
      }),
    );
    if (!resp.data?.ok) {
      return { ok: false, reason: resp.data?.reason ?? 'unknown' };
    }
    const bundle = resp.data;

    // 2) Upsert des rôles / permissions / rolePermissions (aucune FK vers GEO ici)
    await this.prisma.$transaction(async (tx) => {
      // Roles
      for (const r of bundle.roles as Array<{ id: number; nom: string }>) {
        await tx.role.upsert({
          where: { id: r.id },
          update: { nom: r.nom },
          create: { id: r.id, nom: r.nom },
        });
      }

      // Permissions
      for (const p of bundle.permissions as Array<{ id: number; code: string }>) {
        await tx.permission.upsert({
          where: { id: p.id },
          update: { code: p.code },
          create: { id: p.id, code: p.code },
        });
      }

      // RolePermissions
      for (const rp of bundle.rolePermissions as Array<{ roleId: number; permissionId: number }>) {
        await tx.rolePermission.upsert({
          where: { roleId_permissionId: { roleId: rp.roleId, permissionId: rp.permissionId } },
          update: {},
          create: { roleId: rp.roleId, permissionId: rp.permissionId },
        });
      }
    });

    this.logger.log('Rôles & permissions synchronisés ✅');

    // 3) Sync GEO (AVANT l’insertion de l’utilisateur) pour garantir que communeId existe localement
    if (bundle.user?.communeId) {
      await this.geo.runOnce(Number(bundle.user.communeId));
    }

    // 4) Upsert de l’utilisateur + liaisons de rôles (maintenant que GEO est en place)
    await this.prisma.$transaction(async (tx) => {
      // User (on conserve le hash venant du central)
      await tx.utilisateur.upsert({
        where: { id: bundle.user.id },
        update: {
          nom: bundle.user.nom,
          email: bundle.user.email,
          telephone: bundle.user.telephone,
          mot_de_passe: bundle.user.mot_de_passe, // hash transmis par le central
          communeId: bundle.user.communeId,       // FK valide car GEO déjà sync
          is_block: bundle.user.is_block,
          is_verified: bundle.user.is_verified,
          photo_url: bundle.user.photo_url,
          ville: bundle.user.ville,
          adresse: bundle.user.adresse,
        },
        create: {
          id: bundle.user.id,
          nom: bundle.user.nom,
          email: bundle.user.email,
          mot_de_passe: bundle.user.mot_de_passe, // hash transmis par le central
          telephone: bundle.user.telephone,
          communeId: bundle.user.communeId,       // FK valide car GEO déjà sync
          is_block: bundle.user.is_block,
          is_verified: bundle.user.is_verified,
          photo_url: bundle.user.photo_url,
          ville: bundle.user.ville,
          adresse: bundle.user.adresse,
        },
      });

      // UserRoles
      for (const ur of bundle.userRoles as Array<{ utilisateurId: number; roleId: number }>) {
        await tx.utilisateurRole.upsert({
          where: { utilisateurId_roleId: { utilisateurId: ur.utilisateurId, roleId: ur.roleId } },
          update: {},
          create: { utilisateurId: ur.utilisateurId, roleId: ur.roleId },
        });
      }
    });

    this.logger.log('Utilisateur + userRoles synchronisés ✅');

    // 5) Référentiels (domaines/sous-domaines/compétences) — indépendants du user
    await this.refs.runOnce();

    // 6) Types d’infrastructure — après les référentiels (FK propres)
    await this.types.runOnce();

    return { ok: true, userId: bundle.user.id };
  }
}
