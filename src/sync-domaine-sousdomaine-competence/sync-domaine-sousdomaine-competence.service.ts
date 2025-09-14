// // src/sync-domaine-sousdomaine-competence/sync-domaine-sousdomaine-competence.service.ts
// import { Injectable, Logger } from '@nestjs/common';
// import { Cron } from '@nestjs/schedule';
// import { HttpService } from '@nestjs/axios';
// import { PrismaService } from '../prisma/prisma.service';
// import { firstValueFrom } from 'rxjs';
// import * as os from 'os';

// /**
//  * Sync Domaines / SousDomaines / Competences (COMMUNAL)
//  * - Planifié: chaque jour 16:30 (TZ configurable) puis "gate" 1 jour/2 pour anti-surcharge
//  * - Source CENTRAL: GET /sync/refs/all (pas de Bearer)
//  * - Conserve les mêmes IDs (upsert by id)
//  * - Ordre FK-safe: domaines ➜ sousDomaines ➜ competences
//  * - Anti-concurrence: advisory lock PostgreSQL
//  * - Anti-surcharge: chunk + sleep + gate pair/impair
//  */

// const TZ = process.env.APP_TIMEZONE || 'Africa/Douala';

// // Identifiant 64-bits arbitraire pour le lock de ce flux
// const LOCK_SYNC_MAIN = 0xD05D0D11n;

// // Taille des paquets d’upsert
// const UPSERT_CHUNK_SIZE = Number(process.env.SYNC_REFS_CHUNK_SIZE || 200);

// // Pause entre lots (ms)
// const BATCH_SLEEP_MS = Number(process.env.SYNC_REFS_BATCH_SLEEP_MS || 150);

// type CentralRefsPayload = {
//   generatedAt: string;
//   domaines: any[];
//   sousDomaines: any[];
//   competences: any[];
// };

// @Injectable()
// export class RefsSyncService {
//   private readonly logger = new Logger(RefsSyncService.name);
// private pendingTimeout?: NodeJS.Timeout;

//   constructor(
//     private readonly prisma: PrismaService,
//     private readonly http: HttpService,
    
//   ) {}

//   // ───────────────────────────── Helpers ─────────────────────────────

//   private async sleep(ms: number) {
//     return new Promise((res) => setTimeout(res, ms));
//   }

//   /** Normalise created/updated d’un item venant du central */
//   private pickDates(row: any): { created_at?: Date; updated_at?: Date } {
//     const ca = row?.created_at ?? row?.createdAt;
//     const ua = row?.updated_at ?? row?.updatedAt;
//     const created_at = ca ? new Date(ca) : undefined;
//     const updated_at = ua ? new Date(ua) : undefined;
//     return {
//       created_at: created_at && !isNaN(+created_at) ? created_at : undefined,
//       updated_at: updated_at && !isNaN(+updated_at) ? updated_at : undefined,
//     };
//   }

//   /** Concat propre baseURL + path */
//   private joinUrl(base: string, path: string) {
//     const b = (base || '').replace(/\/+$/, '');
//     const p = path.startsWith('/') ? path : `/${path}`;
//     return `${b}${p}`;
//   }

//   /** URL du central depuis Setting.centralServerUrl */
//   private async getCentralUrl(): Promise<string | null> {
//     const setting = await this.prisma.setting.findFirst();
//     if (!setting) {
//       await this.prisma.setting.create({ data: { id: 1, centralServerUrl: null } });
//       return null;
//     }
//     const url = (setting.centralServerUrl ?? '').toString().trim();
//     return url || null;
//   }

//   /** Advisory lock Postgres pour empêcher exécutions concurrentes */
//   private async withAdvisoryLock<T>(key: bigint, run: () => Promise<T>): Promise<T | undefined> {
//     try {
//       const got: Array<{ pg_try_advisory_lock: boolean }> = await this.prisma.$queryRawUnsafe(
//         `SELECT pg_try_advisory_lock(${key}) AS pg_try_advisory_lock;`,
//       );
//       if (!got?.[0]?.pg_try_advisory_lock) {
//         this.logger.warn('Lock déjà détenu ailleurs — exécution ignorée.');
//         return undefined;
//       }
//     } catch (e: any) {
//       this.logger.error(`Impossible d’acquérir le lock: ${e?.message ?? e}`);
//       throw e;
//     }

//     try {
//       return await run();
//     } finally {
//       try {
//         await this.prisma.$executeRawUnsafe(`SELECT pg_advisory_unlock(${key});`);
//       } catch (e: any) {
//         this.logger.error(`Impossible de libérer le lock: ${e?.message ?? e}`);
//       }
//     }
//   }

//   // ───────── Gate 1 jour sur 2 (pair/impair déterministe par hostname) ─────────

//   /** Day-of-month dans la timezone choisie */
//   private localDayOfMonth(tz = TZ, d = new Date()): number {
//     const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: '2-digit' });
//     return parseInt(fmt.format(d), 10);
//   }

//   /** Petit hash stable du hostname → bucket 0/1 */
//   private hostParity(): number {
//     const s = os.hostname();
//     let h = 5381; // djb2
//     for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
//     return Math.abs(h) % 2;
//   }

//   /** true si on doit exécuter aujourd’hui (sinon skip) */
//   private shouldRunToday(): boolean {
//     const day = this.localDayOfMonth(TZ);
//     const parity = this.hostParity(); // 0 ou 1
//     const ok = (day % 2) === parity;
//     this.logger.log(`Gate check: day=${day}, hostParity=${parity} → ${ok ? 'RUN' : 'SKIP'}`);
//     return ok;
//   }

//   // ─────────────────────────── Fetch central ─────────────────────────

//   private async fetchAllRefs(): Promise<CentralRefsPayload> {
//     const base = await this.getCentralUrl();
//     if (!base) throw new Error(`Setting.centralServerUrl est vide — impossible de synchroniser.`);
//     const url = this.joinUrl(base, '/sync/refs/all');

//     const resp = await firstValueFrom(
//       this.http.get(url, {
//         headers: { 'Content-Type': 'application/json' }, // pas de bearer
//         timeout: 20_000,
//         maxBodyLength: Infinity,
//       }),
//     );
//     if (resp.status < 200 || resp.status >= 300) {
//       throw new Error(`/sync/refs/all a renvoyé ${resp.status}`);
//     }

//     const data = (resp.data ?? {}) as CentralRefsPayload;
//     data.domaines = Array.isArray(data.domaines) ? data.domaines : [];
//     data.sousDomaines = Array.isArray(data.sousDomaines) ? data.sousDomaines : [];
//     data.competences = Array.isArray(data.competences) ? data.competences : [];
//     return data;
//   }

//   // ─────────────────────────── Upserts ───────────────────────────────

//   private async upsertDomaines(domaines: any[]) {
//     if (!domaines.length) return;

//     for (let i = 0; i < domaines.length; i += UPSERT_CHUNK_SIZE) {
//       const chunk = domaines.slice(i, i + UPSERT_CHUNK_SIZE);

//       const ops = chunk.map((d) => {
//         const id: number = Number(d.id);
//         const { created_at, updated_at } = this.pickDates(d);
//         const nom = d.nom ?? d.name ?? '';
//         const code = d.code ?? null;
//         return this.prisma.domaine.upsert({
//           where: { id },
//           create: { id, nom, code, ...(created_at ? { created_at } : {}), ...(updated_at ? { updated_at } : {}) },
//           update: { nom, code, ...(updated_at ? { updated_at } : {}) },
//         });
//       });

//       await this.prisma.$transaction(ops);
//       await this.sleep(BATCH_SLEEP_MS);
//     }
//   }

//   private async upsertSousDomaines(sousDomaines: any[]) {
//     if (!sousDomaines.length) return;

//     const skipped: number[] = [];

//     for (let i = 0; i < sousDomaines.length; i += UPSERT_CHUNK_SIZE) {
//       const chunk = sousDomaines.slice(i, i + UPSERT_CHUNK_SIZE);

//       const ops = chunk.map((sd) => {
//         const id: number = Number(sd.id);
//         const { created_at, updated_at } = this.pickDates(sd);
//         const nom = sd.nom ?? sd.name ?? '';
//         const code = sd.code ?? null;

//         // ⚠️ d’après le schéma, domaineId est NON NULL → si absent, on skip
//         const domaineIdRaw = sd.domaineId;
//         if (domaineIdRaw == null) {
//           skipped.push(id);
//           return this.prisma.$executeRawUnsafe('SELECT 1;') as any; // no-op
//         }
//         const domaineId = Number(domaineIdRaw);

//         return this.prisma.sousDomaine.upsert({
//           where: { id },
//           create: { id, nom, code, domaineId, ...(created_at ? { created_at } : {}), ...(updated_at ? { updated_at } : {}) },
//           update: { nom, code, domaineId, ...(updated_at ? { updated_at } : {}) },
//         });
//       });

//       await this.prisma.$transaction(ops);
//       await this.sleep(BATCH_SLEEP_MS);
//     }

//     if (skipped.length) {
//       this.logger.warn(`SousDomaines ignorés (domaineId manquant): ${skipped.join(', ')}`);
//     }
//   }

//   private async upsertCompetences(competences: any[]) {
//     if (!competences.length) return;

//     for (let i = 0; i < competences.length; i += UPSERT_CHUNK_SIZE) {
//       const chunk = competences.slice(i, i + UPSERT_CHUNK_SIZE);

//       const ops = chunk.map((c) => {
//         const id: number = Number(c.id);
//         const { created_at, updated_at } = this.pickDates(c);
//         const name = c.name ?? c.nom ?? '';
//         // dans ton modèle, sousDomaineId peut être null
//         const sousDomaineId =
//           c.sousdomaineId != null ? Number(c.sousdomaineId) :
//           c.sousDomaineId != null ? Number(c.sousDomaineId) :
//           null;

//         return this.prisma.competence.upsert({
//           where: { id },
//           create: {
//             id,
//             name,
//             ...(sousDomaineId !== null ? { sousDomaineId } : {}),
//             ...(created_at ? { created_at } : {}),
//             ...(updated_at ? { updated_at } : {}),
//           },
//           update: {
//             name,
//             ...(sousDomaineId !== null ? { sousDomaineId } : {}),
//             ...(updated_at ? { updated_at } : {}),
//           },
//         });
//       });

//       await this.prisma.$transaction(ops);
//       await this.sleep(BATCH_SLEEP_MS);
//     }
//   }

//   // ───────────────────────────── Run public ──────────────────────────

//   async runOnce() {
//     this.logger.log('Démarrage sync refs (domaines/sous-domaines/competences)…');

//     return await this.withAdvisoryLock(LOCK_SYNC_MAIN, async () => {
//       const refs = await this.fetchAllRefs();
//       this.logger.log(
//         `Reçus (generatedAt=${refs.generatedAt}) — domaines=${refs.domaines.length}, sousDomaines=${refs.sousDomaines.length}, competences=${refs.competences.length}`,
//       );

//       await this.upsertDomaines(refs.domaines);
//       await this.upsertSousDomaines(refs.sousDomaines);
//       await this.upsertCompetences(refs.competences);

//       this.logger.log('Sync refs terminée ✅');
//       return {
//         ok: true,
//         counts: {
//           domaines: refs.domaines.length,
//           sousDomaines: refs.sousDomaines.length,
//           competences: refs.competences.length,
//         },
//       };
//     });
//   }

//   // ───────── Cron: TOUS LES JOURS à 10:00
// @Cron('23 20 * * *', { timeZone: TZ })
// async scheduled() {
//   try {
//     // bornes (override possibles par env si tu veux)
//     const MIN_MS = Number(process.env.SYNC_MIN_DELAY_MS ?? 5 * 60 * 1000);     // 5 min
//     const MAX_MS = Number(process.env.SYNC_MAX_DELAY_MS ?? 3 * 60 * 60 * 1000); // 3 h
//     const min = Math.max(60_000, MIN_MS);               // sécurité (>=1 min)
//     const max = Math.max(min + 60_000, MAX_MS);         // sécurité (max > min)

//     // délai aléatoire uniforme [min, max]
//     const delay = Math.floor(min + Math.random() * (max - min + 1));

//     // annuler un précédent timer éventuel
//     if (this.pendingTimeout) {
//       clearTimeout(this.pendingTimeout);
//       this.pendingTimeout = undefined;
//     }

//     const eta = new Date(Date.now() + delay);
//     const fmt = new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
//     const human = (ms: number) => {
//       const m = Math.floor(ms / 60000);
//       const h = Math.floor(m / 60);
//       const mm = String(m % 60).padStart(2, '0');
//       return h ? `${h}h${mm}` : `${m}min`;
//     };

//     this.logger.log(
//       `Planification quotidienne: exécution dans ${human(delay)} (ETA ~ ${fmt.format(eta)} ${TZ}).`,
//     );

//     // programmer l’exécution
//     this.pendingTimeout = setTimeout(async () => {
//       this.pendingTimeout = undefined;
//       try {
//         await this.runOnce();
//       } catch (e: any) {
//         this.logger.error(`Échec runOnce après délai: ${e?.message ?? e}`, e?.stack);
//       }
//     }, delay);

//     // ne pas garder le process éveillé à cause du timer
//     this.pendingTimeout.unref?.();
//   } catch (e: any) {
//     this.logger.error(`Échec de la planification différée: ${e?.message ?? e}`, e?.stack);
//   }
// }

// }
// src/sync-domaine-sousdomaine-competence/sync-domaine-sousdomaine-competence.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Sync Domaines / SousDomaines / Competences (COMMUNAL)
 * - Source CENTRAL (pas de bearer): GET /sync/refs/all
 * - Upsert by id, en respectant l'ordre FK: domaines → sousDomaines → competences
 * - Sécurité FK: vérif/skip/retry, compétences orphelines => sousDomaineId=NULL
 * - Anti-concurrence: advisory lock PostgreSQL
 * - Anti-surcharge: chunk + sleep + déclenchement différé aléatoire chaque jour
 */

const TZ = process.env.APP_TIMEZONE || 'Africa/Douala';

// Identifiant 64-bits pour le lock : arbitraire mais constant pour ce flux
const LOCK_SYNC_MAIN = 0xD05D0D11n;

// Paramètres de perf
const UPSERT_CHUNK_SIZE = Number(process.env.SYNC_REFS_CHUNK_SIZE || 200);     // taille des lots
const BATCH_SLEEP_MS    = Number(process.env.SYNC_REFS_BATCH_SLEEP_MS || 150); // pause entre lots

type CentralRefsPayload = {
  generatedAt: string;
  domaines: any[];
  sousDomaines: any[];
  competences: any[];
};

@Injectable()
export class RefsSyncService {
  private readonly logger = new Logger(RefsSyncService.name);
  private pendingTimeout?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly http: HttpService,
  ) {}

  // ───────────────────────────── Helpers ─────────────────────────────

  private async sleep(ms: number) {
    return new Promise((res) => setTimeout(res, ms));
  }

  /** Normalise created/updated d’un item venant du central */
  private pickDates(row: any): { created_at?: Date; updated_at?: Date } {
    const ca = row?.created_at ?? row?.createdAt;
    const ua = row?.updated_at ?? row?.updatedAt;
    const created_at = ca ? new Date(ca) : undefined;
    const updated_at = ua ? new Date(ua) : undefined;
    return {
      created_at: created_at && !isNaN(+created_at) ? created_at : undefined,
      updated_at: updated_at && !isNaN(+updated_at) ? updated_at : undefined,
    };
  }

  /** Concat propre baseURL + path (gère le / final) */
  private joinUrl(base: string, path: string) {
    const b = (base || '').replace(/\/+$/, '');
    const p = path.startsWith('/') ? path : `/${path}`;
    return `${b}${p}`;
  }

  /** URL du central depuis Setting.centralServerUrl */
  private async getCentralUrl(): Promise<string | null> {
    const setting = await this.prisma.setting.findFirst();
    if (!setting) {
      // bootstrap
      await this.prisma.setting.create({ data: { id: 1, centralServerUrl: null } });
      return null;
    }
    const url = (setting.centralServerUrl ?? '').toString().trim();
    return url || null;
  }

  /** Advisory lock Postgres pour empêcher les exécutions concurrentes */
  private async withAdvisoryLock<T>(key: bigint, run: () => Promise<T>): Promise<T | undefined> {
    // acquire
    try {
      const got = await this.prisma.$queryRaw<{ pg_try_advisory_lock: boolean }[]>`
        SELECT pg_try_advisory_lock(${key}) AS pg_try_advisory_lock;
      `;
      if (!got?.[0]?.pg_try_advisory_lock) {
        this.logger.warn('Lock déjà détenu ailleurs — exécution ignorée.');
        return undefined;
      }
    } catch (e: any) {
      this.logger.error(`Impossible d’acquérir le lock: ${e?.message ?? e}`);
      throw e;
    }

    try {
      return await run();
    } finally {
      // release (ne jette pas si échec)
      try {
        await this.prisma.$executeRaw`
          SELECT pg_advisory_unlock(${key});
        `;
      } catch (e: any) {
        this.logger.error(`Impossible de libérer le lock: ${e?.message ?? e}`);
      }
    }
  }

  /** Set des IDs existants (FK checks) */
  private async existingDomaineIds(): Promise<Set<number>> {
    const rows = await this.prisma.domaine.findMany({ select: { id: true } });
    return new Set(rows.map(r => r.id));
  }
  private async existingSousDomaineIds(): Promise<Set<number>> {
    const rows = await this.prisma.sousDomaine.findMany({ select: { id: true } });
    return new Set(rows.map(r => r.id));
  }

  // ─────────────────────────── Fetch central ─────────────────────────

  private async fetchAllRefs(): Promise<CentralRefsPayload> {
    const base = await this.getCentralUrl();
    if (!base) throw new Error(`Setting.centralServerUrl est vide — impossible de synchroniser.`);

    const url = this.joinUrl(base, '/sync/refs/all');
    const resp = await firstValueFrom(
      this.http.get(url, {
        headers: { 'Content-Type': 'application/json' }, // pas de bearer
        timeout: 20_000,
        maxBodyLength: Infinity,
      }),
    );
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`/sync/refs/all a renvoyé ${resp.status}`);
    }

    const data = (resp.data ?? {}) as CentralRefsPayload;
    data.domaines ??= [];
    data.sousDomaines ??= [];
    data.competences ??= [];
    return data;
  }

  // ─────────────────────────── Upserts ───────────────────────────────
  // Ordre FK-safe : domaines → sousDomaines (+retry) → competences (NULL si parent absent)

  private async upsertDomaines(domaines: any[]) {
    if (!domaines.length) return;

    for (let i = 0; i < domaines.length; i += UPSERT_CHUNK_SIZE) {
      const chunk = domaines.slice(i, i + UPSERT_CHUNK_SIZE);

      const ops = chunk.map((d) => {
        const id: number = Number(d.id);
        const { created_at, updated_at } = this.pickDates(d);
        const nom  = d.nom ?? d.name ?? '';
        const code = d.code ?? null;

        return this.prisma.domaine.upsert({
          where: { id },
          create: {
            id, nom, code,
            ...(created_at ? { created_at } : {}),
            ...(updated_at ? { updated_at } : {}),
          },
          update: {
            nom, code,
            ...(updated_at ? { updated_at } : {}),
          },
        });
      });

      await this.prisma.$transaction(ops);
      await this.sleep(BATCH_SLEEP_MS);
    }
  }

  private async upsertSousDomaines(sousDomaines: any[]) {
    if (!sousDomaines.length) return;

    const runBatch = async (batch: any[], domainesSet: Set<number>, skipped: number[]) => {
      const ops = batch.map((sd) => {
        const id: number = Number(sd.id);
        const { created_at, updated_at } = this.pickDates(sd);
        const nom  = sd.nom ?? sd.name ?? '';
        const code = sd.code ?? null;

        // domaineId obligatoire (FK not null côté local)
        const rawParent = sd.domaineId ?? sd.domaine_id;
        if (rawParent == null) {
          skipped.push(id);
          return this.prisma.$executeRawUnsafe('SELECT 1;') as any; // no-op
        }
        const domaineId = Number(rawParent);
        if (!domainesSet.has(domaineId)) {
          skipped.push(id);
          return this.prisma.$executeRawUnsafe('SELECT 1;') as any; // no-op
        }

        return this.prisma.sousDomaine.upsert({
          where: { id },
          create: {
            id, nom, code, domaineId,
            ...(created_at ? { created_at } : {}),
            ...(updated_at ? { updated_at } : {}),
          },
          update: {
            nom, code, domaineId,
            ...(updated_at ? { updated_at } : {}),
          },
        });
      });

      await this.prisma.$transaction(ops);
    };

    // 1ère passe
    let domainesSet = await this.existingDomaineIds();
    const firstSkipped: number[] = [];

    for (let i = 0; i < sousDomaines.length; i += UPSERT_CHUNK_SIZE) {
      await runBatch(sousDomaines.slice(i, i + UPSERT_CHUNK_SIZE), domainesSet, firstSkipped);
      await this.sleep(BATCH_SLEEP_MS);
    }

    // Retry unique pour les items dont le parent n'était pas encore présent
    if (firstSkipped.length) {
      domainesSet = await this.existingDomaineIds();
      const retryItems = sousDomaines.filter(sd => firstSkipped.includes(Number(sd.id)));
      const finalSkipped: number[] = [];

      for (let i = 0; i < retryItems.length; i += UPSERT_CHUNK_SIZE) {
        await runBatch(retryItems.slice(i, i + UPSERT_CHUNK_SIZE), domainesSet, finalSkipped);
        await this.sleep(BATCH_SLEEP_MS);
      }

      if (finalSkipped.length) {
        this.logger.warn(`SousDomaines ignorés (domaine inexistant) après retry: ${finalSkipped.length} id(s).`);
      }
    }
  }

  private async upsertCompetences(competences: any[]) {
    if (!competences.length) return;

    let sousSet = await this.existingSousDomaineIds();
    let detached = 0;

    for (let i = 0; i < competences.length; i += UPSERT_CHUNK_SIZE) {
      const chunk = competences.slice(i, i + UPSERT_CHUNK_SIZE);

      const ops = chunk.map((c) => {
        const id: number = Number(c.id);
        const { created_at, updated_at } = this.pickDates(c);
        const name = c.name ?? c.nom ?? '';

        const raw = c.sousdomaineId ?? c.sousDomaineId ?? null;
        const sdId = raw != null ? Number(raw) : null;

        // parent absent => on passe la FK à NULL, pour ne pas casser la transaction
        const createRel =
          sdId != null && sousSet.has(sdId) ? { sousDomaineId: sdId } : {};
        const updateRel =
          sdId == null ? { sousDomaineId: null } :
          sousSet.has(sdId) ? { sousDomaineId: sdId } :
          (detached++, { sousDomaineId: null });

        return this.prisma.competence.upsert({
          where: { id },
          create: {
            id,
            name,
            ...createRel,
            ...(created_at ? { created_at } : {}),
            ...(updated_at ? { updated_at } : {}),
          },
          update: {
            name,
            ...updateRel,
            ...(updated_at ? { updated_at } : {}),
          },
        });
      });

      await this.prisma.$transaction(ops);
      await this.sleep(BATCH_SLEEP_MS);
    }

    if (detached) {
      this.logger.warn(
        `Compétences liées à des sousDomaines absents: ${detached} → sousDomaineId mis à NULL (FK-safe).`,
      );
    }
  }

  // ───────────────────────────── Run public ──────────────────────────

  async runOnce() {
    this.logger.log('Démarrage sync refs (domaines / sous-domaines / competences)…');

    return await this.withAdvisoryLock(LOCK_SYNC_MAIN, async () => {
      const refs = await this.fetchAllRefs();
      this.logger.log(
        `Reçus (generatedAt=${refs.generatedAt}) — domaines=${refs.domaines.length}, sousDomaines=${refs.sousDomaines.length}, competences=${refs.competences.length}`,
      );

      await this.upsertDomaines(refs.domaines);
      await this.upsertSousDomaines(refs.sousDomaines);
      await this.upsertCompetences(refs.competences);

      this.logger.log('Sync refs terminée ✅');
      return {
        ok: true,
        counts: {
          domaines: refs.domaines.length,
          sousDomaines: refs.sousDomaines.length,
          competences: refs.competences.length,
        },
      };
    });
  }

  // ───────── Planification: TOUS LES JOURS à 10:00 (décalage aléatoire pour lisser la charge) ─────────
  @Cron('0 10 * * *', { timeZone: TZ })
  async scheduled() {
    try {
      // bornes (overridables via env)
      const MIN_MS = Number(process.env.SYNC_MIN_DELAY_MS ?? 5 * 60 * 1000);      // 5 min
      const MAX_MS = Number(process.env.SYNC_MAX_DELAY_MS ?? 3 * 60 * 60 * 1000); // 3 h
      const min = Math.max(60_000, MIN_MS);               // >= 1 min
      const max = Math.max(min + 60_000, MAX_MS);         // > min

      // délai aléatoire uniforme [min, max]
      const delay = Math.floor(min + Math.random() * (max - min + 1));

      // annule un timer précédent éventuel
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

      this.logger.log(
        `Planification quotidienne: exécution dans ${human(delay)} (ETA ~ ${fmt.format(eta)} ${TZ}).`,
      );

      // programme l’exécution
      this.pendingTimeout = setTimeout(async () => {
        this.pendingTimeout = undefined;
        try {
          await this.runOnce();
        } catch (e: any) {
          this.logger.error(`Échec runOnce après délai: ${e?.message ?? e}`, e?.stack);
        }
      }, delay);

      // ne pas garder le process éveillé à cause du timer
      this.pendingTimeout.unref?.();
    } catch (e: any) {
      this.logger.error(`Échec de la planification différée: ${e?.message ?? e}`, e?.stack);
    }
  }
}
