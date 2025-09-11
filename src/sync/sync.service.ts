// src/sync/sync.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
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
  composant: any; // JSON[] arborescente côté parent
};

@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly http: HttpService,
  ) {}

  /** Petit helper d’attente non bloquante */
  private sleep(ms: number) { return new Promise(res => setTimeout(res, ms)); }

  /** Sanitize du tree "composant": on supprime les champs DB (id, id_parent, etc.) et on force les booléens */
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
      // récursif si des enfants existent
      if (Array.isArray(c?.composant) && c.composant.length) {
        node.composant = this.sanitizeComponents(c.composant);
      }
      out.push(node);
    }
    return out;
  }

  /** Construit le payload attendu par le "create infrastructure" du serveur central */
  private buildCentralCreatePayload(root: InfraRow) {
    return {
      // champs du parent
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
      utilisateurId: root.utilisateurId ?? null,

      location: root.location ?? {},
      images: Array.isArray(root.images) ? root.images : [],
      attribus: root.attribus ?? {},

      // tout l’arbre
      composant: this.sanitizeComponents(root.composant),

      // on tente d’indiquer au central de marquer la création comme synchronisée
      is_synchronized: true, // si le central ignore ce champ, aucun souci
    };
  }

  /** Récupère le Setting (crée s’il n’existe pas) */
  private async getCentralUrl(): Promise<string | null> {
    const setting = await this.prisma.setting.findFirst();
    if (!setting) {
      await this.prisma.setting.create({ data: { id: 1, centralServerUrl: null } });
      return null;
    }
    const url = (setting.centralServerUrl ?? '').toString().trim();
    return url || null;
  }

  /** Liste des parents non synchronisés (id_parent IS NULL AND is_synchronized=false) */
  private async getUnsyncedParents(limit = 100): Promise<InfraRow[]> {
    const rows = await this.prisma.infrastructure.findMany({
      where: { id_parent: null as any, is_synchronized: false },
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

  /** Collecte tous les ids du sous-arbre d’un parent (BFS en niveaux) */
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

  /** Envoie la création au central (HTTP POST). Laisse un timeout court pour ne pas bloquer */
  private async postToCentral(centralBaseUrl: string, payload: any) {
    // on accepte / finalise l’URL
    const base = centralBaseUrl.replace(/\/+$/, '');
    const url = `${base}/api/v1/infrastructures`; // ← adapte si ton central a un autre chemin

    const obs$ = this.http.post(url, payload, {
      // Si auth requise, ajoute un header ici (ex: Authorization)
      headers: {
        'Content-Type': 'application/json',
        'X-Sync-From': 'edge',   // utile si tu veux différencier côté central
        'X-Force-Synchronized': 'true',
      },
      timeout: 20_000,
      maxBodyLength: Infinity,
    });
    return await firstValueFrom(obs$);
  }

  /** Marque localement tout le sous-arbre comme synchronisé = true */
  private async markSubtreeSynchronized(ids: bigint[]) {
    await this.prisma.$transaction(async (tx) => {
      await tx.infrastructure.updateMany({
        where: { id: { in: ids } },
        data: { is_synchronized: true },
      });
    }, { maxWait: 20_000, timeout: 60_000 });
  }

  /** Traite un parent (envoie, puis marque les flags) */
  private async processOneParent(centralUrl: string, parent: InfraRow) {
    const payload = this.buildCentralCreatePayload(parent);

    // 1) POST au central
    const resp = await this.postToCentral(centralUrl, payload);
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`Central responded ${resp.status}`);
    }

    // 2) Récupère tous les ids du sous-arbre (parent + enfants)
    const subtreeIds = await this.collectSubtreeIds(parent.id);

    // 3) Marque le sous-arbre comme synchronisé (transaction locale).
    await this.markSubtreeSynchronized(subtreeIds);
  }

  // ─────────────────────────────────────────────────────────────────────────────

  /** Cron: tous les jours à 1h du matin */
  @Cron(CronExpression.EVERY_DAY_AT_1AM)
  async syncJobDailyAt1AM() {
    // guard de concurrence
    if (this.running) {
      this.logger.warn('Synchronisation déjà en cours — skip ce tick.');
      return;
    }
    this.running = true;
    try {
      const centralUrl = await this.getCentralUrl();
      if (!centralUrl) {
        this.logger.warn('Aucun centralServerUrl défini dans Setting — abort.');
        return;
      }

      const parents = await this.getUnsyncedParents(1000);
      if (!parents.length) {
        this.logger.log('Aucun parent à synchroniser.');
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
          // on n’a rien modifié localement => on passe au parent suivant
        }

        // **Pause 2 minutes** entre deux parents (non bloquant côté event loop)
        await this.sleep(120_000);
      }

      this.logger.log('Synchronisation terminée.');
    } catch (e: any) {
      this.logger.error(`Sync job fatal error: ${e?.message ?? e}`, e?.stack);
    } finally {
      this.running = false;
    }
  }

  /** Optionnel: trigger manuel (pour tests) */
  async syncNowOnce() {
    await this.syncJobDailyAt1AM();
  }
}
