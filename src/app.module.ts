import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from './prisma/prisma.module';
import { UsersModule } from './users/users.module';
import { RegionsModule } from './regions/regions.module';
import { DepartementsModule } from './departements/departements.module';
import { ArrondissementsModule } from './arrondissements/arrondissements.module';
import { CommunesModule } from './communes/communes.module';
import { TypesModule } from './types/types.module';
import { DomainesModule } from './domaines/domaines.module';
import { SousDomainesModule } from './sousdomaines/sousdomaines.module';
import { InfrastructuresModule } from './infrastructures/infrastructures.module';
import { GeoModule } from './geo/geo.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { AuthModule } from './auth/auth.module';
import { RolesModule } from './roles/roles.module';
import { PermissionsModule } from './permissions/permissions.module';
import { UserRolesModule } from './user-roles/user-roles.module';
import { RolePermissionsModule } from './role-permissions/role-permissions.module';
import { ParcoursModule } from './parcours/parcours.module';
import { CompetencesModule } from './competences/competences.module';
import { TypeCommunesModule } from './type-communes/type-communes.module';
import { ExportsModule } from './exports/exports.module';
import { PortailsModule } from './portails/portails.module';
import { HealthModule } from './health/health.module';
import { SettingsModule } from './settings/settings.module';
import { SyncModule } from './sync/sync.module';
import { ScheduleModule } from '@nestjs/schedule';
import { SyncDomaineSousdomaineCompetenceModule } from './sync-domaine-sousdomaine-competence/sync-domaine-sousdomaine-competence.module';
import { SyncTypesModule } from './sync-types/sync-types.module';
import { SyncGeoModule } from './sync-geo/sync-geo.module';
import { SyncAuthModule } from './sync-auth/sync-auth.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }), // rend ConfigService dispo partout
     ScheduleModule.forRoot(),
    PrismaModule,
    UsersModule,
    RegionsModule,
    DepartementsModule,
    ArrondissementsModule,
    CommunesModule,
    TypesModule,
    DomainesModule,
    SousDomainesModule,
    InfrastructuresModule,
    GeoModule,
    AnalyticsModule,
    AuthModule,
    RolesModule,
    PermissionsModule,
    UserRolesModule,
    RolePermissionsModule,
    ParcoursModule,
    CompetencesModule,
    TypeCommunesModule,
    ExportsModule,
    PortailsModule,
    HealthModule,
    SettingsModule,
    SyncModule,
    SyncDomaineSousdomaineCompetenceModule,
    SyncTypesModule,
    SyncGeoModule,
    SyncAuthModule
  ],
})
export class AppModule {}
