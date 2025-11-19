// src/sync/sync.service.ts
import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { PrismaService } from 'src/prisma/prisma.service';

type InfraRow = {
  id: bigint | number | string;
  id_parent: bigint | number | null;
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
  created_at?: Date | string | null;
};

const TZ = process.env.APP_TIMEZONE || 'Africa/Douala';

@Injectable()
export class SyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SyncService.name);
  private running = false;
  private pendingTimeout?: NodeJS.Timeout;

  private readonly SYNC_PAUSE_MS = Math.max(10_000, Number(process.env.SYNC_PAUSE_MS ?? 120_000));
  private readonly SUBTREE_CHUNK_SIZE = Math.max(100, Number(process.env.SYNC_SUBTREE_CHUNK_SIZE ?? 500));
  private readonly UNSYNCED_PARENT_LIMIT = Math.max(1, Number(process.env.SYNC_PARENT_LIMIT ?? 1000));
  private readonly UNSYNCED_PARENT_CUTOFF_HOURS = Math.max(0, Number(process.env.SYNC_PARENT_CUTOFF_HOURS ?? 48));
  private readonly HTTP_RETRY = Math.max(1, Number(process.env.SYNC_HTTP_RETRY ?? 3));
  private readonly HTTP_RETRY_BASE_MS = Math.max(500, Number(process.env.SYNC_HTTP_RETRY_BASE_MS ?? 500));

  constructor(
    private readonly prisma: PrismaService,
    private readonly http: HttpService,
  ) {}

  onModuleInit() {
    this.logger.log(
      `SyncService prêt. Planificateur quotidien à 10:00 (${TZ}) avec délai aléatoire. Now=${new Date().toISOString()}`,
    );
  }

  onModuleDestroy() {
    if (this.pendingTimeout) {
      clearTimeout(this.pendingTimeout);
      this.pendingTimeout = undefined;
    }
    this.logger.log('SyncService arrêté — timeout nettoyé.');
  }

  private sleep(ms: number) { return new Promise(res => setTimeout(res, ms)); }

  /**
   * Récupère depuis la DB la hiérarchie réelle des composants enfants avec leurs vrais id_type_infrastructure
   */
  private async fetchComponentsFromDb(parentId: bigint | number | string): Promise<any[]> {
    const normalizeId = (v: any) => (typeof v === 'bigint' ? v.toString() : String(v));

    // Trouver les enfants directs
    const children = await this.prisma.infrastructure.findMany({
      where: { id_parent: parentId as any },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        id_parent: true,
        id_type_infrastructure: true,
        name: true,
        description: true,
        existing_infrastructure: true,
        type: true,
        regionId: true,
        departementId: true,
        arrondissementId: true,
        communeId: true,
        domaineId: true,
        sousdomaineId: true,
        competenceId: true,
        utilisateurId: true,
        location: true,
        images: true,
        attribus: true,
        composant: true,
      },
    });

    const out: any[] = [];
    for (const c of children) {
      // Construire le node avec toutes les données de la DB
      const node: any = {
        id: normalizeId(c.id),
        name: String(c.name ?? ''),
        type: (String(c.type ?? 'SIMPLE').toUpperCase() === 'COMPLEXE') ? 'COMPLEXE' : 'SIMPLE',
        description: c.description ?? null,
        existing_infrastructure: typeof c.existing_infrastructure === 'boolean' ? c.existing_infrastructure : true,
        location: (c.location && typeof c.location === 'object') ? c.location : {},
        images: Array.isArray(c.images) ? c.images : [],
        attribus: (c.attribus && typeof c.attribus === 'object') ? c.attribus : {},
      };

      // Inclure les champs géographiques et autres depuis la DB
      if (c.regionId !== undefined && c.regionId !== null) {
        node.regionId = Number.isFinite(Number(c.regionId)) ? Number(c.regionId) : null;
      }
      if (c.departementId !== undefined && c.departementId !== null) {
        node.departementId = Number.isFinite(Number(c.departementId)) ? Number(c.departementId) : null;
      }
      if (c.arrondissementId !== undefined && c.arrondissementId !== null) {
        node.arrondissementId = Number.isFinite(Number(c.arrondissementId)) ? Number(c.arrondissementId) : null;
      }
      if (c.communeId !== undefined && c.communeId !== null) {
        node.communeId = Number.isFinite(Number(c.communeId)) ? Number(c.communeId) : null;
      }
      if (c.domaineId !== undefined && c.domaineId !== null) {
        node.domaineId = Number.isFinite(Number(c.domaineId)) ? Number(c.domaineId) : null;
      }
      if (c.sousdomaineId !== undefined && c.sousdomaineId !== null) {
        node.sousdomaineId = Number.isFinite(Number(c.sousdomaineId)) ? Number(c.sousdomaineId) : null;
      }
      if (c.competenceId !== undefined && c.competenceId !== null) {
        node.competenceId = Number.isFinite(Number(c.competenceId)) ? Number(c.competenceId) : null;
      }
      if (c.utilisateurId !== undefined && c.utilisateurId !== null) {
        node.utilisateurId = Number.isFinite(Number(c.utilisateurId)) ? Number(c.utilisateurId) : null;
      }

      // Récupérer l'id_type_infrastructure depuis la DB
      if (c.id_type_infrastructure !== undefined && c.id_type_infrastructure !== null) {
        const childTypeIdCandidate = c.id_type_infrastructure;
        node.id_type_infrastructure = Number.isFinite(Number(childTypeIdCandidate))
          ? Number(childTypeIdCandidate)
          : null;
      }

      // Récursion pour les sous-composants
      const subs = await this.fetchComponentsFromDb(c.id);
      if (subs && subs.length) node.composant = subs;
      
      out.push(node);
    }

    return out;
  }

  /**
   * Sanitize les composants avec fallback sur les données DB si disponibles
   */
  private sanitizeComponents(input: any[]): any[] {
    if (!Array.isArray(input)) return [];

    const out: any[] = [];
    for (const c of input) {
      const node: any = {
        name: String(c?.name ?? ''),
        type: (String(c?.type ?? 'SIMPLE').toUpperCase() === 'COMPLEXE') ? 'COMPLEXE' : 'SIMPLE',
        description: c?.description ?? null,
        existing_infrastructure: typeof c?.existing_infrastructure === 'boolean' ? c.existing_infrastructure : true,
        location: (c?.location && typeof c.location === 'object') ? c.location : {},
        images: Array.isArray(c?.images) ? c.images : [],
        attribus: (c?.attribus && typeof c.attribus === 'object') ? c.attribus : {},
      };

      // Récupérer id_type_infrastructure depuis plusieurs clés possibles
      const candidate = c?.id_type_infrastructure ?? c?.idTypeInfrastructure ?? c?.typeId ?? null;
      node.id_type_infrastructure = Number.isFinite(Number(candidate)) ? Number(candidate) : null;

      // Inclure les autres champs géographiques si présents
      if (c?.regionId !== undefined && c.regionId !== null) {
        node.regionId = Number.isFinite(Number(c.regionId)) ? Number(c.regionId) : null;
      }
      if (c?.departementId !== undefined && c.departementId !== null) {
        node.departementId = Number.isFinite(Number(c.departementId)) ? Number(c.departementId) : null;
      }
      if (c?.arrondissementId !== undefined && c.arrondissementId !== null) {
        node.arrondissementId = Number.isFinite(Number(c.arrondissementId)) ? Number(c.arrondissementId) : null;
      }
      if (c?.communeId !== undefined && c.communeId !== null) {
        node.communeId = Number.isFinite(Number(c.communeId)) ? Number(c.communeId) : null;
      }

      // Si le composant a des sous-composants, on les sanitize récursivement
      if (Array.isArray(c?.composant) && c.composant.length) {
        node.composant = this.sanitizeComponents(c.composant);
      }

      out.push(node);
    }
    return out;
  }

  /**
   * Construit le payload pour le serveur central en priorisant les données DB pour les composants
   */
  private async buildCentralCreatePayload(root: InfraRow) {
    // Essayer d'abord de récupérer les composants depuis la DB pour avoir les vrais id_type_infrastructure
    let composantsSanitized: any = null;
    try {
      composantsSanitized = await this.fetchComponentsFromDb(root.id);
      this.logger.debug(`Composants récupérés depuis DB pour parent ${root.id}: ${composantsSanitized?.length || 0} éléments`);
    } catch (error) {
      this.logger.warn(`Impossible de récupérer les composants depuis DB pour ${root.id}, fallback sur données JSON: ${error.message}`);
      // Fallback sur les données JSON si la DB échoue
      composantsSanitized = Array.isArray(root.composant) && root.composant.length
        ? this.sanitizeComponents(root.composant)
        : null;
    }

    // Fallback typeId du parent à partir du premier enfant si absent
    let finalTypeId = Number.isFinite(Number(root.id_type_infrastructure))
      ? Number(root.id_type_infrastructure)
      : null;

    if (!finalTypeId && composantsSanitized?.length) {
      const firstChildType = composantsSanitized.find(c => c.id_type_infrastructure != null)?.id_type_infrastructure;
      if (Number.isFinite(Number(firstChildType))) {
        finalTypeId = Number(firstChildType);
        this.logger.debug(`Parent fallback typeId from first child: ${finalTypeId} (parent ${root.id})`);
      }
    }

    const payload: any = {
      id: undefined,
      typeId: finalTypeId,
      name: String(root.name ?? ''),
      description: root.description ?? null,
      existing_infrastructure: !!root.existing_infrastructure,
      type: String(root.type ?? 'SIMPLE').toUpperCase() === 'COMPLEXE' ? 'COMPLEXE' : 'SIMPLE',
      regionId: Number.isFinite(Number(root.regionId)) ? Number(root.regionId) : null,
      departementId: Number.isFinite(Number(root.departementId ?? null)) ? Number(root.departementId) : null,
      arrondissementId: Number.isFinite(Number(root.arrondissementId ?? null)) ? Number(root.arrondissementId) : null,
      communeId: Number.isFinite(Number(root.communeId)) ? Number(root.communeId) : null,
      domaineId: root.domaineId ?? null,
      sousdomaineId: root.sousdomaineId ?? null,
      competenceId: root.competenceId ?? null,
      location: (root.location && typeof root.location === 'object') ? root.location : {},
      images: Array.isArray(root.images) ? root.images : [],
      attribus: (root.attribus && typeof root.attribus === 'object') ? root.attribus : {},
      composant: composantsSanitized,
      is_synchronized: true,
    };

    // Ajouter utilisateurId si valide
    const uId = root.utilisateurId;
    if (uId != null && Number.isFinite(Number(uId))) {
      payload.utilisateurId = Number(uId);
    }

    // Debug
    this.logger.debug(`Payload ready for parent ${root.id}, children count: ${composantsSanitized?.length || 0}`);
    if (composantsSanitized?.length) {
      composantsSanitized.forEach((c: any, i: number) => {
        this.logger.debug(`Child[${i}] id_type_infrastructure=${c.id_type_infrastructure} name=${c.name}`);
      });
    }

    return payload;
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
    if (!url) return null;
    return url.replace(/\/+$/, '');
  }

  private async getUnsyncedParents(limit = this.UNSYNCED_PARENT_LIMIT): Promise<InfraRow[]> {
    const cutoff = new Date(Date.now() - this.UNSYNCED_PARENT_CUTOFF_HOURS * 60 * 60 * 1000);
    const whereClause: any = {
      id_parent: null as any,
      is_synchronized: false,
    };
    if (this.UNSYNCED_PARENT_CUTOFF_HOURS > 0) {
      whereClause.created_at = { lte: cutoff };
    }

    const rows = await this.prisma.infrastructure.findMany({
      where: whereClause,
      orderBy: { id: 'asc' },
      take: limit,
      select: {
        id: true, id_parent: true, id_type_infrastructure: true,
        name: true, description: true, existing_infrastructure: true, type: true,
        regionId: true, departementId: true, arrondissementId: true, communeId: true,
        domaineId: true, sousdomaineId: true, competenceId: true, utilisateurId: true,
        location: true, images: true, attribus: true, composant: true,
        created_at: true,
      },
    });
    return rows as any;
  }

  private async collectSubtreeIds(rootId: bigint | number | string): Promise<string[]> {
    const normalize = (v: any) => (typeof v === 'bigint' ? v.toString() : String(v));
    const all: string[] = [normalize(rootId)];
    let level: Array<string> = [normalize(rootId)];

    while (level.length) {
      const kids = await this.prisma.infrastructure.findMany({
        where: { id_parent: { in: level.map(id => id) } as any },
        select: { id: true },
      });
      if (!kids.length) break;
      const ids = kids.map(k => normalize(k.id));
      all.push(...ids);
      level = ids;
    }
    return Array.from(new Set(all));
  }

  private normalizeForJson(obj: any): any {
    const seen = new WeakSet();
    const convert = (v: any): any => {
      if (v === null || v === undefined) return v;
      if (typeof v === 'bigint') return v.toString();
      if (typeof v !== 'object') return v;
      if (seen.has(v)) return undefined;
      seen.add(v);
      if (Array.isArray(v)) return v.map(convert);
      const out: any = {};
      for (const [k, val] of Object.entries(v)) {
        if (val === undefined) continue;
        out[k] = convert(val);
      }
      return out;
    };
    return convert(obj);
  }

  /** Remove local id-like keys so central can create its own ids */
  private stripIdsRecursive(obj: any, rootObj?: any): any {
    if (obj === null || obj === undefined) return obj;
    if (typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map(x => this.stripIdsRecursive(x, rootObj));
    const out: any = {};
    for (const [k, v] of Object.entries(obj)) {
      if ((k === 'id' && obj === rootObj) || k === '__typeRefId') continue;
      if (k === 'id_parent') continue;
      // if nested composant is an array, we still recurse
      out[k] = this.stripIdsRecursive(v, rootObj);
    }
    return out;
  }

  private validatePayload(payload: any): string[] {
    const errs: string[] = [];
    if (!payload) {
      errs.push('Payload vide');
      return errs;
    }
    if (!Number.isFinite(payload.typeId)) errs.push('typeId absent ou invalide');
    if (!payload.name || typeof payload.name !== 'string' || payload.name.trim().length === 0) errs.push('name absent ou vide');
    if (!Number.isFinite(payload.regionId)) errs.push('regionId absent ou invalide');
    if (!Number.isFinite(payload.communeId)) errs.push('communeId absent ou invalide');
    if (payload.attribus == null || typeof payload.attribus !== 'object') errs.push('attribus absent ou non-objet');
    if (payload.utilisateurId !== undefined && payload.utilisateurId !== null && !Number.isFinite(payload.utilisateurId)) {
      errs.push('utilisateurId présent mais invalide');
    }
    return errs;
  }

  private async postToCentralWithRetry(centralBaseUrl: string, payload: any) {
    const base = centralBaseUrl.replace(/\/+$/, '');
    const url = `${base}/api/v1/infrastructures`;

    // normalize and strip local ids
    const safePayload = this.normalizeForJson(payload);
    const cleanedPayload = this.stripIdsRecursive(safePayload, safePayload);

    const validationErrors = this.validatePayload(cleanedPayload);
    if (validationErrors.length) {
      const msg = `Validation payload failed: ${validationErrors.join('; ')}`;
      this.logger.error(msg);
      throw new Error(msg);
    }

    try {
      const preview = JSON.stringify(cleanedPayload, null, 2);
      this.logger.debug(`POST ${url} cleaned payload preview (truncated): ${preview.slice(0, 4000)}`);
    } catch (e) {
      this.logger.debug('POST payload preview unavailable');
    }

    let lastErr: any = null;
    for (let attempt = 1; attempt <= this.HTTP_RETRY; attempt++) {
      try {
        const obs$ = this.http.post(url, cleanedPayload, {
          headers: {
            'Content-Type': 'application/json',
            'X-Sync-From': 'edge',
            'X-Force-Synchronized': 'true',
          },
          timeout: 20_000,
          maxBodyLength: Infinity,
        });
        const resp = await firstValueFrom(obs$);
        this.logger.debug(`Central response status=${resp.status}`);
        return resp;
      } catch (err: any) {
        lastErr = err;
        const resp = err?.response;
        if (resp) {
          try {
            this.logger.error(`Central responded ${resp.status} ${resp.statusText} — body: ${JSON.stringify(resp.data).slice(0, 4000)}`);
          } catch (e) {
            this.logger.error(`Central responded ${resp.status} ${resp.statusText} — body unavailable`);
          }
          if (resp.status === 400) {
            const ex = new Error(`Central 400: ${JSON.stringify(resp.data)}`);
            (ex as any).response = resp;
            throw ex;
          }
        } else {
          this.logger.warn(`Tentative ${attempt}/${this.HTTP_RETRY} échouée (pas de response) : ${err?.message ?? err}`);
        }

        const wait = this.HTTP_RETRY_BASE_MS * Math.pow(2, attempt - 1);
        if (attempt < this.HTTP_RETRY) await this.sleep(wait);
      }
    }
    throw lastErr ?? new Error('Échec postToCentral inconnu');
  }

  private async markSubtreeSynchronized(ids: string[]) {
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += this.SUBTREE_CHUNK_SIZE) {
      chunks.push(ids.slice(i, i + this.SUBTREE_CHUNK_SIZE));
    }

    for (const [index, chunk] of chunks.entries()) {
      await this.prisma.$transaction(async (tx) => {
        await tx.infrastructure.updateMany({
          where: { id: { in: chunk as any } },
          data: { is_synchronized: true },
        });
      }, { maxWait: 20_000, timeout: 60_000 });
      this.logger.log(`Marqué synchronisé chunk ${index + 1}/${chunks.length} (${chunk.length} éléments).`);
    }
  }

  private async processOneParent(centralUrl: string, parent: InfraRow) {
    const payload = await this.buildCentralCreatePayload(parent);
    const resp = await this.postToCentralWithRetry(centralUrl, payload);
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

      const parents = await this.getUnsyncedParents(this.UNSYNCED_PARENT_LIMIT);
      if (!parents.length) {
        this.logger.log('Aucun parent à synchroniser (selon cutoff & filtre unsynced).');
        return;
      }

      this.logger.log(`Parents à synchroniser: ${parents.length}`);

      for (let i = 0; i < parents.length; i++) {
        const p = parents[i];
        const pid = (typeof p.id === 'bigint') ? p.id.toString() : String(p.id);
        try {
          this.logger.log(`[${i+1}/${parents.length}] Sync parent ${pid}…`);
          await this.processOneParent(centralUrl, p);
          this.logger.log(`[${i+1}/${parents.length}] OK parent ${pid}. Pause ${this.SYNC_PAUSE_MS}ms…`);
        } catch (err: any) {
          this.logger.error(`Échec parent ${pid}: ${err?.message ?? err}`, err?.stack);
        }
        await this.sleep(this.SYNC_PAUSE_MS);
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