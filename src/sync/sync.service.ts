// src/sync/sync.service.ts
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { PrismaService } from 'src/prisma/prisma.service';

type InfraRow = {
  id: bigint;
  id_parent: bigint | null;
  id_type_infrastructure: number;
  name: string;
  description: string | null;
  existing_infrastructure: boolean;
  type: 'SIMPLE'|'COMPLEXE'|string;
  regionId: number;
  departementId: number;
  arrondissementId: number;
  communeId: number;
  domaineId: number | null;
  sousdomaineId: number | null;
  competenceId: number | null;
  utilisateurId: number | null;
  location: any;
  images: any;
  attribus: any;
  composant: any;
};

const TZ = process.env.APP_TIMEZONE || 'Africa/Douala';

@Injectable()
export class SyncService implements OnModuleInit {
  private readonly logger = new Logger(SyncService.name);
  private running = false;
  private pendingTimeout?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly http: HttpService,
  ) {}

  onModuleInit() {
    this.logger.log(
      `SyncService prêt. Planificateur quotidien à 10:00 (${TZ}) avec délai aléatoire. Now=${new Date().toISOString()}`,
    );
  }

  private sleep(ms: number) { return new Promise(res => setTimeout(res, ms)); }

  private sanitizeComponents(input: any): any[] {
    const arr = Array.isArray(input) ? input : [];
    const out: any[] = [];
    for (const c of arr) {
      const existing =
        typeof c?.existing_infrastructure === 'boolean' ? c.existing_infrastructure :
        typeof c?.existingInfrastructure === 'boolean' ? c.existingInfrastructure : true;

      const node: any = {
        name: String(c?.name ?? ''),
        type: (String(c?.type ?? 'SIMPLE').toUpperCase() === 'COMPLEXE') ? 'COMPLEXE' : 'SIMPLE',
        description: c?.description ?? null,
        location: (c && typeof c.location === 'object' && !Array.isArray(c.location)) ? c.location : {},
        images: Array.isArray(c?.images) ? c.images : [],
        attribus: (c && typeof c.attribus === 'object' && !Array.isArray(c.attribus)) ? c.attribus : {},
        existing_infrastructure: existing,
      };
      if (Array.isArray(c?.composant) && c.composant.length) {
        node.composant = this.sanitizeComponents(c.composant);
      }
      out.push(node);
    }
    return out;
  }

  private buildCentralCreatePayload(root: InfraRow) {
    return {
      typeId: root.id_type_infrastructure,
      name: root.name,
      description: root.description ?? null,
      existing_infrastructure: !!root.existing_infrastructure,
      type: String(root.type).toUpperCase() === 'COMPLEXE' ? 'COMPLEXE' : 'SIMPLE',

      regionId: root.regionId,
      departementId: root.departementId,
      arrondissementId: root.arrondissementId,
      communeId: root.communeId,

      domaineId: root.domaineId ?? null,
      sousdomaineId: root.sousdomaineId ?? null,
      competenceId: root.competenceId ?? null,

      /** ✅ EXIGÉ : on ENVOIE utilisateurId = null au CENTRAL (mais on ne modifie PAS la BD locale) */
      utilisateurId: null,

      location: root.location ?? {},
      images: Array.isArray(root.images) ? root.images : [],
      attribus: root.attribus ?? {},

      composant: this.sanitizeComponents(root.composant),
      is_synchronized: true,
    };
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

  private async getUnsyncedParents(limit = 100): Promise<InfraRow[]> {
    const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const rows = await this.prisma.infrastructure.findMany({
      where: {
        id_parent: null as any,
        is_synchronized: false,
        // created_at: { lte: cutoff },
      },
      orderBy: { id: 'asc' },
      take: limit,
      select: {
        id: true, id_parent: true, id_type_infrastructure: true,
        name: true, description: true, existing_infrastructure: true, type: true,
        regionId: true, departementId: true, arrondissementId: true, communeId: true,
        domaineId: true, sousdomaineId: true, competenceId: true, utilisateurId: true,
        location: true, images: true, attribus: true, composant: true,
      },
    });
    return rows as any;
  }

  private async collectSubtreeIds(rootId: bigint): Promise<bigint[]> {
    const all: bigint[] = [rootId];
    let level: bigint[] = [rootId];

    while (level.length) {
      const kids = await this.prisma.infrastructure.findMany({
        where: { id_parent: { in: level } },
        select: { id: true },
      });
      if (!kids.length) break;
      const ids = kids.map(k => k.id as bigint);
      all.push(...ids);
      level = ids;
    }
    return all;
  }

  private async postToCentral(centralBaseUrl: string, payload: any) {
    const base = centralBaseUrl.replace(/\/+$/, '');
    const url = `${base}/api/v1/infrastructures`;

    const obs$ = this.http.post(url, payload, {
      headers: {
        'Content-Type': 'application/json',
        'X-Sync-From': 'edge',
        'X-Force-Synchronized': 'true',
      },
      timeout: 20_000,
      maxBodyLength: Infinity,
    });
    return await firstValueFrom(obs$);
  }

  private async markSubtreeSynchronized(ids: bigint[]) {
    await this.prisma.$transaction(async (tx) => {
      await tx.infrastructure.updateMany({
        where: { id: { in: ids } },
        data: { is_synchronized: true },
      });
    }, { maxWait: 20_000, timeout: 60_000 });
  }

  private async processOneParent(centralUrl: string, parent: InfraRow) {
    const payload = this.buildCentralCreatePayload(parent);
    const resp = await this.postToCentral(centralUrl, payload);
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`Central responded ${resp.status}`);
    }
    const subtreeIds = await this.collectSubtreeIds(parent.id);
    await this.markSubtreeSynchronized(subtreeIds);
  }

  private async runDailySync() {
    if (this.running) {
      this.logger.warn('Synchronisation déjà en cours — skip ce tick.');
      return;
    }
    this.running = true;
    try {
      const centralUrl = await this.getCentralUrl();
      if (!centralUrl) {
        this.logger.warn('Aucun centralServerUrl défini (DB/.env) — abort.');
        return;
      }

      const parents = await this.getUnsyncedParents(1000);
      if (!parents.length) {
        this.logger.log('Aucun parent à synchroniser (≥48h & unsynced).');
        return;
      }

      this.logger.log(`Parents à synchroniser: ${parents.length}`);

      for (let i = 0; i < parents.length; i++) {
        const p = parents[i];
        const pid = p.id.toString();
        try {
          this.logger.log(`[${i+1}/${parents.length}] Sync parent ${pid}…`);
          await this.processOneParent(centralUrl, p);
          this.logger.log(`[${i+1}/${parents.length}] OK parent ${pid}. Pause 2 minutes…`);
        } catch (err: any) {
          this.logger.error(`Échec parent ${pid}: ${err?.message ?? err}`, err?.stack);
        }
        await this.sleep(120_000);
      }

      this.logger.log('Synchronisation terminée.');
    } catch (e: any) {
      this.logger.error(`Sync job fatal error: ${e?.message ?? e}`, e?.stack);
    } finally {
      this.running = false;
    }
  }

  async syncNowOnce() {
    await this.runDailySync();
  }

  @Cron('0 10 * * *', { timeZone: TZ })
  async plannerAtTen() {
    try {
      const MIN_MS = Math.max(60_000, Number(process.env.SYNC_MIN_DELAY_MS ?? 5 * 60 * 1000));
      const MAX_MS = Math.max(MIN_MS + 60_000, Number(process.env.SYNC_MAX_DELAY_MS ?? 3 * 60 * 60 * 1000));

      const delay = Math.floor(MIN_MS + Math.random() * (MAX_MS - MIN_MS + 1));

      if (this.pendingTimeout) {
        clearTimeout(this.pendingTimeout);
        this.pendingTimeout = undefined;
      }

      const eta = new Date(Date.now() + delay);
      const fmt = new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
      const human = (ms: number) => {
        const m = Math.floor(ms / 60000);
        const h = Math.floor(m / 60);
        const mm = String(m % 60).padStart(2, '0');
        return h ? `${h}h${mm}` : `${m}min`;
      };

      this.logger.log(`Planification 10:00: exécution dans ${human(delay)} (ETA ~ ${fmt.format(eta)} ${TZ}).`);

      this.pendingTimeout = setTimeout(async () => {
        this.pendingTimeout = undefined;
        try {
          await this.runDailySync();
        } catch (e: any) {
          this.logger.error(`Échec runDailySync après délai: ${e?.message ?? e}`, e?.stack);
        }
      }, delay);

      this.pendingTimeout.unref?.();
    } catch (e: any) {
      this.logger.error(`Échec de la planification différée: ${e?.message ?? e}`, e?.stack);
    }
  }
}
