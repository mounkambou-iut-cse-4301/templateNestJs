// src/sync-geo/sync-geo.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';

@Injectable()
export class SyncGeoService {
  private readonly logger = new Logger(SyncGeoService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly http: HttpService,
  ) {}

  private joinUrl(base: string, path: string) {
    const b = (base || '').replace(/\/+$/, '');
    const p = path.startsWith('/') ? path : `/${path}`;
    return `${b}${p}`;
  }

  private async getCentralUrl(): Promise<string | null> {
    const setting = await this.prisma.setting.findFirst();
    const fromDb  = setting?.centralServerUrl?.toString().trim() ?? '';
    const fromEnv = (process.env.CENTRAL_SERVER_URL ?? '').toString().trim();

    if (!setting) {
      await this.prisma.setting.create({
        data: { id: 1, centralServerUrl: fromDb || fromEnv || null },
      });
    }
    const url = fromDb || fromEnv;
    return (url ? url.replace(/\/+$/, '') : null);
  }

  private async fetchBundle(communeId: number) {
    const base = await this.getCentralUrl();
    if (!base) throw new Error('Setting.centralServerUrl est vide');

    const url = this.joinUrl(base, `/sync/geo/commune/${communeId}`);
    const resp = await firstValueFrom(
      this.http.get(url, { timeout: 20_000, maxBodyLength: Infinity }),
    );

    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`Central a renvoyé ${resp.status}`);
    }
    const data = resp.data ?? {};
    if (data.found === false) {
      throw new Error(`Commune ${communeId} introuvable au central`);
    }
    return data.payload as {
      region: any;
      departement: any;
      arrondissement: any | null;
      typeCommune: any | null;
      commune: any;
    };
  }

  private async upsertRegion(region: any) {
    await this.prisma.region.upsert({
      where: { id: Number(region.id) },
      update: { nom: region.nom, nom_en: region.nom_en, code: region.code },
      create: { id: Number(region.id), nom: region.nom, nom_en: region.nom_en, code: region.code },
    });
  }

  private async upsertDepartement(dep: any) {
    await this.prisma.departement.upsert({
      where: { id: Number(dep.id) },
      update: {
        regionId: Number(dep.regionId),
        nom: dep.nom,
        nom_en: dep.nom_en,
        code: dep.code,
      },
      create: {
        id: Number(dep.id),
        regionId: Number(dep.regionId),
        nom: dep.nom,
        nom_en: dep.nom_en,
        code: dep.code,
      },
    });
  }

  private async upsertArrondissement(arr: any | null) {
    if (!arr) return;
    await this.prisma.arrondissement.upsert({
      where: { id: Number(arr.id) },
      update: {
        departementId: Number(arr.departementId),
        nom: arr.nom,
        nom_en: arr.nom_en,
        code: arr.code,
      },
      create: {
        id: Number(arr.id),
        departementId: Number(arr.departementId),
        nom: arr.nom,
        nom_en: arr.nom_en,
        code: arr.code,
      },
    });
  }

  private async upsertTypeCommune(tc: any | null) {
    if (!tc) return;
    await this.prisma.typeCommune.upsert({
      where: { id: Number(tc.id) },
      update: { name: tc.name },
      create: { id: Number(tc.id), name: tc.name },
    });
  }

  private async upsertCommune(commune: any) {
    await this.prisma.commune.upsert({
      where: { id: Number(commune.id) },
      update: {
        nom: commune.nom,
        nom_en: commune.nom_en,
        nom_maire: commune.nom_maire,
        longitude: commune.longitude,
        latitude: commune.latitude,
        code: commune.code,
        communeUrl: commune.communeUrl,
        is_verified: !!commune.is_verified,
        is_block: !!commune.is_block,
        regionId: Number(commune.regionId),
        departementId: Number(commune.departementId),
        arrondissementId: commune.arrondissementId != null ? Number(commune.arrondissementId) : null,
        typeCommuneId: commune.typeCommuneId != null ? Number(commune.typeCommuneId) : null,
      },
      create: {
        id: Number(commune.id),
        nom: commune.nom,
        nom_en: commune.nom_en,
        nom_maire: commune.nom_maire,
        longitude: commune.longitude,
        latitude: commune.latitude,
        code: commune.code,
        communeUrl: commune.communeUrl,
        is_verified: !!commune.is_verified,
        is_block: !!commune.is_block,
        regionId: Number(commune.regionId),
        departementId: Number(commune.departementId),
        arrondissementId: commune.arrondissementId != null ? Number(commune.arrondissementId) : null,
        typeCommuneId: commune.typeCommuneId != null ? Number(commune.typeCommuneId) : null,
      },
    });
  }

  async runOnce(communeId: number) {
    this.logger.log(`Sync GEO communeId=${communeId} — fetch central…`);
    const bundle = await this.fetchBundle(communeId);

    await this.upsertRegion(bundle.region);
    await this.upsertDepartement(bundle.departement);
    await this.upsertArrondissement(bundle.arrondissement);
    await this.upsertTypeCommune(bundle.typeCommune);
    await this.upsertCommune(bundle.commune);

    this.logger.log('Sync GEO terminée ✅');
    return {
      ok: true,
      ids: {
        regionId: bundle.region.id,
        departementId: bundle.departement.id,
        arrondissementId: bundle.arrondissement?.id ?? null,
        typeCommuneId: bundle.typeCommune?.id ?? null,
        communeId: bundle.commune.id,
      },
    };
  }
}
