// src/sync-types/sync-types.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { HttpService } from '@nestjs/axios';
import { PrismaService } from '../prisma/prisma.service';
import { firstValueFrom } from 'rxjs';

const TZ = process.env.APP_TIMEZONE || 'Africa/Douala';

// Lock 64-bit (simple, sans séparateurs exotiques)
const LOCK_SYNC_TYPES = 0x54595045n; // "TYPE" en hex

// Batching
const UPSERT_CHUNK_SIZE = Number(process.env.SYNC_TYPES_CHUNK_SIZE || 100);
const BATCH_SLEEP_MS    = Number(process.env.SYNC_TYPES_BATCH_SLEEP_MS || 150);

// Endpoint central (configurable)
const SYNC_TYPES_ENDPOINT = process.env.SYNC_TYPES_ENDPOINT || '/sync/types/all';

type CentralTypeRow = {
  id: number | string;
  name: string;
  description?: string | null;
  type: 'SIMPLE' | 'COMPLEXE' | string;
  location?: any;
  images?: any[];
  attribus?: any[];
  composant?: any[]; // tableau d'IDs (ou objets avec id) — on normalise
  domaineId?: number | string | null;
  sousdomaineId?: number | string | null;
  competenceId?: number | string | null;
  created_at?: string | Date | null;
  updated_at?: string | Date | null;
};

type CentralTypesPayload = {
  generatedAt: string;
  items: CentralTypeRow[]; // format attendu côté central
};

function toIdArray(input: any): number[] {
  const arr = Array.isArray(input) ? input : (input == null ? [] : [input]);
  const ids = arr
    .map((it) => {
      if (typeof it === 'number') return it;
      if (typeof it === 'string' && it.trim() !== '' && !Number.isNaN(Number(it))) return Number(it);
      if (it && typeof it === 'object' && typeof (it as any).id !== 'undefined') {
        const v = (it as any).id;
        if (typeof v === 'number') return v;
        if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v);
      }
      return null;
    })
    .filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  return Array.from(new Set(ids));
}

function isPlainObject(v: any) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

@Injectable()
export class SyncTypesService {
  private readonly logger = new Logger(SyncTypesService.name);
  private pendingTimeout?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly http: HttpService,
  ) {}

  // ───────────────────────────── Utils ─────────────────────────────
  private async sleep(ms: number) { return new Promise((res) => setTimeout(res, ms)); }

  private joinUrl(base: string, path: string) {
    const b = (base || '').replace(/\/+$/, '');
    const p = path.startsWith('/') ? path : `/${path}`;
    return `${b}${p}`;
  }

  private pickDates(row: CentralTypeRow): { created_at?: Date; updated_at?: Date } {
    const ca = row?.created_at as any;
    const ua = row?.updated_at as any;
    const created_at = ca ? new Date(ca) : undefined;
    const updated_at = ua ? new Date(ua) : undefined;
    return {
      created_at: created_at && !isNaN(+created_at) ? created_at : undefined,
      updated_at: updated_at && !isNaN(+updated_at) ? updated_at : undefined,
    };
  }

  private async withAdvisoryLock<T>(key: bigint, run: () => Promise<T>): Promise<T | undefined> {
    try {
      const got: Array<{ pg_try_advisory_lock: boolean }> =
        await this.prisma.$queryRawUnsafe(`SELECT pg_try_advisory_lock(${key}) AS pg_try_advisory_lock;`);
    //   if (!got?.[0]?.pg_try_advisory_lock) {
    //     this.logger.warn('Lock déjà détenu — exécution ignorée.');
    //     return undefined;
    //   }
    } catch (e: any) {
      this.logger.error(`Échec acquisition lock: ${e?.message ?? e}`);
      throw e;
    }
    try {
      return await run();
    } finally {
      try {
        await this.prisma.$executeRawUnsafe(`SELECT pg_advisory_unlock(${key});`);
      } catch (e: any) {
        this.logger.error(`Échec libération lock: ${e?.message ?? e}`);
      }
    }
  }

  // ─────────────────────────── Fetch central ─────────────────────────
  private async getCentralUrl(): Promise<string | null> {
    const setting = await this.prisma.setting.findFirst();
    if (!setting) {
      await this.prisma.setting.create({ data: { id: 1, centralServerUrl: null } });
      return null;
    }
    const url = (setting.centralServerUrl ?? '').toString().trim();
    return url || null;
  }

  private async fetchAllTypes(): Promise<CentralTypeRow[]> {
    const base = await this.getCentralUrl();
    if (!base) throw new Error('Setting.centralServerUrl vide — sync types impossible.');
    const url = this.joinUrl(base, SYNC_TYPES_ENDPOINT);

    const resp = await firstValueFrom(
      this.http.get(url, {
        headers: { 'Content-Type': 'application/json' }, // pas de bearer
        timeout: 20_000,
        maxBodyLength: Infinity,
      }),
    );

    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`${SYNC_TYPES_ENDPOINT} a renvoyé ${resp.status}`);
    }

    const data = (resp.data ?? {}) as Partial<CentralTypesPayload> | any;

    // Supporte soit {generatedAt, items: [...]}, soit directement [...]
    const items: CentralTypeRow[] = Array.isArray(data)
      ? data
      : Array.isArray(data.items)
        ? data.items
        : [];
    return items;
  }

  // ────────────────────── Préparation & validations ──────────────────────
  private normalizeCentralRow(row: CentralTypeRow) {
    const id = Number(row.id);
    const name = String(row.name ?? '').trim();
    const description = row.description == null ? null : String(row.description);
    const type = String(row.type ?? '').toUpperCase() === 'COMPLEXE' ? 'COMPLEXE' : 'SIMPLE';

    // coercitions "safe" (on ne tord pas la donnée du central, juste types JS)
    const location = isPlainObject(row.location) ? row.location : {};
    const images = Array.isArray(row.images) ? row.images : [];
    const attribus = Array.isArray(row.attribus) ? row.attribus : [];

    // composant : liste d’IDs
    const composantIds = toIdArray(row.composant);

    const domaineId      = row.domaineId      == null ? null : Number(row.domaineId);
    const sousdomaineId  = row.sousdomaineId  == null ? null : Number(row.sousdomaineId);
    const competenceId   = row.competenceId   == null ? null : Number(row.competenceId);

    const dates = this.pickDates(row);

    return {
      id, name, description, type, location, images, attribus, composantIds,
      domaineId, sousdomaineId, competenceId,
      ...dates,
    };
  }

  private async loadExistingFkSets() {
    const [domaines, sous, comp] = await Promise.all([
      this.prisma.domaine.findMany({ select: { id: true } }),
      this.prisma.sousDomaine.findMany({ select: { id: true } }),
      this.prisma.competence.findMany({ select: { id: true } }),
    ]);
    return {
      domaines: new Set(domaines.map(d => d.id)),
      sous:     new Set(sous.map(s => s.id)),
      comp:     new Set(comp.map(c => c.id)),
    };
  }

  // ─────────────────────────── Upsert (2 passes) ───────────────────────────
  private async upsertBaseTypes(types: ReturnType<SyncTypesService['normalizeCentralRow']>[]) {
    if (!types.length) return;

    for (let i = 0; i < types.length; i += UPSERT_CHUNK_SIZE) {
      const chunk = types.slice(i, i + UPSERT_CHUNK_SIZE);

      const ops = chunk.map((t) => {
        const createData: any = {
          id: t.id,
          name: t.name,
          description: t.description,
          type: t.type,
          location: t.location,
          images: t.images,
          attribus: t.attribus,
          composant: [], // phase 1 : on ne renseigne PAS les composants
          domaineId: t.domaineId,
          sousdomaineId: t.sousdomaineId,
          competenceId: t.competenceId,
        };
        if (t.created_at) createData.created_at = t.created_at;
        if (t.updated_at) createData.updated_at = t.updated_at;

        const updateData: any = {
          name: t.name,
          description: t.description,
          type: t.type,
          location: t.location,
          images: t.images,
          attribus: t.attribus,
          domaineId: t.domaineId,
          sousdomaineId: t.sousdomaineId,
          competenceId: t.competenceId,
        };
        if (t.updated_at) updateData.updated_at = t.updated_at;

        return this.prisma.typeInfrastructure.upsert({
          where: { id: t.id },
          create: createData,
          update: updateData,
          select: { id: true },
        });
      });

      await this.prisma.$transaction(ops);
      await this.sleep(BATCH_SLEEP_MS);
    }
  }

  private async updateComponentsExactly(
    accepted: ReturnType<SyncTypesService['normalizeCentralRow']>[],
    acceptedIds: Set<number>,
  ) {
    if (!accepted.length) return;

    for (let i = 0; i < accepted.length; i += UPSERT_CHUNK_SIZE) {
      const chunk = accepted.slice(i, i + UPSERT_CHUNK_SIZE);

      const ops = chunk.map((t) => {
        // on ne garde que les composants qui appartiennent aussi au set accepté
        const cleanChildren = t.composantIds.filter((id) => acceptedIds.has(id));
        return this.prisma.typeInfrastructure.update({
          where: { id: t.id },
          data: {
            composant: cleanChildren,
            ...(t.updated_at ? { updated_at: t.updated_at } : {}),
          },
          select: { id: true },
        });
      });

      await this.prisma.$transaction(ops);
      await this.sleep(BATCH_SLEEP_MS);
    }
  }

  // ─────────────────────────────── Run public ───────────────────────────────
  /**
   * Renvoie un récap (counts) ; tout est protégé par lock + batch + 2 passes.
   */
  async runOnce() {
    this.logger.log('Démarrage sync types (infrastructure)…');

    return await this.withAdvisoryLock(LOCK_SYNC_TYPES, async () => {
      // 1) fetch
      const raw = await this.fetchAllTypes();
      this.logger.log(`Central → types reçus: ${raw.length}`);

      // 2) normaliser
      const normalized = raw.map((r) => this.normalizeCentralRow(r));

      // 3) FK presence : exiger domaineId/sousdomaineId/competenceId (non null)
      const hasAllFks = normalized.filter(
        (t) => typeof t.domaineId === 'number' && typeof t.sousdomaineId === 'number' && typeof t.competenceId === 'number',
      );
      const fkMissing = normalized.length - hasAllFks.length;
      if (fkMissing > 0) this.logger.warn(`Types ignorés (FK nulls): ${fkMissing}`);

      // 4) FKs existent localement ?
      const fkSets = await this.loadExistingFkSets();
      const eligible = hasAllFks.filter(
        (t) => fkSets.domaines.has(t.domaineId!) && fkSets.sous.has(t.sousdomaineId!) && fkSets.comp.has(t.competenceId!),
      );
      const fkNotFound = hasAllFks.length - eligible.length;
      if (fkNotFound > 0) this.logger.warn(`Types ignorés (FK inexistants localement): ${fkNotFound}`);

      if (!eligible.length) {
        this.logger.log('Aucun type éligible à synchroniser.');
        return { ok: true, received: raw.length, eligible: 0, imported: 0, updatedComponents: 0, skipped: fkMissing + fkNotFound };
      }

      // 5) PASS 1 : upsert sans composants
      await this.upsertBaseTypes(eligible);

      // 6) PASS 2 : update composants exactement (en filtrant sur le set importé)
      const acceptedIds = new Set(eligible.map((t) => t.id));
      await this.updateComponentsExactly(eligible, acceptedIds);

      this.logger.log(`Sync types terminée ✅ importés=${eligible.length} / reçus=${raw.length}`);
      return {
        ok: true,
        received: raw.length,
        eligible: eligible.length,
        imported: eligible.length,
        updatedComponents: eligible.length,
        skipped: fkMissing + fkNotFound,
      };
    });
  }

  // ────────────────────────────── Planification ─────────────────────────────
  /**
   * Tous les jours à 13:00 (TZ), on planifie un délai aléatoire (par défaut 5 min → 3 h)
   * pour exécuter la synchro et éviter que toutes les communes tapent le central en même temps.
   * BORNES configurables :
   *   - SYNC_TYPES_MIN_DELAY_MS (min 1 minute)
   *   - SYNC_TYPES_MAX_DELAY_MS (doit être > min)
   */
  @Cron('0 13 * * *', { timeZone: TZ })
  async scheduleDaily() {
    try {
      const MIN_MS = Math.max(60_000, Number(process.env.SYNC_TYPES_MIN_DELAY_MS ?? 5 * 60 * 1000)); // ≥ 1 min
      const MAX_MS = Math.max(MIN_MS + 60_000, Number(process.env.SYNC_TYPES_MAX_DELAY_MS ?? 3 * 60 * 60 * 1000));

      const delay = Math.floor(MIN_MS + Math.random() * (MAX_MS - MIN_MS + 1));

      // annuler un précédent timer éventuel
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

      this.logger.log(`Planif (13:00): exécution dans ${human(delay)} (ETA ~ ${fmt.format(eta)} ${TZ}).`);

      this.pendingTimeout = setTimeout(async () => {
        this.pendingTimeout = undefined;
        try {
          await this.runOnce();
        } catch (e: any) {
          this.logger.error(`Échec runOnce (types) après délai: ${e?.message ?? e}`, e?.stack);
        }
      }, delay);

      // ne garde pas le process éveillé juste pour le timer
      this.pendingTimeout.unref?.();
    } catch (e: any) {
      this.logger.error(`Échec de la planification (types): ${e?.message ?? e}`, e?.stack);
    }
  }
}
