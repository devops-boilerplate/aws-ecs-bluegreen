# Application stateful Node.js sur Aurora PostgreSQL

- **Date** : 2026-12-02
- **Statut** : approuvé le 2026-12-02
- **Portée** : évolution de `aws-ecs-bluegreen` vers une application CRUD
  stateful, avec Aurora PostgreSQL haute disponibilité, RDS Proxy, migrations
  versionnées et pipeline CI/CD associé.
- **Contexte** : projet portfolio, environnement de test temporaire destiné à
  être détruit. Les choix privilégient les bonnes pratiques démontrables, avec
  un mode de protection adapté à un test.

## Intention

Passer d'un service sans état (`Hello from ECS on Fargate!`) à une application
réellement stateful, tout en conservant les garanties du pipeline existant :
dev sur `main`, prod sur tag avec une approbation unique, plan Terraform revu
et appliqué à l'identique, build et scan avant apply, smoke test après
déploiement.

L'application reste volontairement simple : un CRUD `items`, une base Aurora
PostgreSQL Serverless v2, des migrations SQL versionnées avec Drizzle Kit.

## Application

| Élément | Décision |
| --- | --- |
| Langage | TypeScript strict, Node.js 24 |
| Framework HTTP | Fastify 5 |
| Validation | Zod via `fastify-type-provider-zod` |
| Sécurité HTTP | `@fastify/helmet` |
| Logs | pino intégré à Fastify, `x-request-id` conservé |
| Accès données | Drizzle ORM + driver `pg` |
| Build | `tsc` vers `dist/`, runtime `node dist/server.js` |
| Dev/tests | `tsx`, `node:test` avec `fastify.inject()` |
| Conteneur | image ARM64, utilisateur non-root, `dist/` + `drizzle/` |

### API

| Route | Comportement |
| --- | --- |
| `GET /health` | liveness : `{status:"ok", version, uptimeSeconds}` |
| `GET /ready` | readiness : `SELECT 1` sur la DB, 200 `ready` ou 503 `not_ready` |
| `GET /` | `Hello from ECS on Fargate!` conservé pour le smoke test |
| `POST /items` | body `{name}` (1-200 caractères), 201 `{item}` |
| `GET /items?limit=50` | 200 `{items}`, limite par défaut 50, maximum 100 |
| `GET /items/:id` | 200 `{item}` ou 404 `{error:"not_found"}` |
| `DELETE /items/:id` | 204, ou 404 |
| Erreurs | `{"error":"bad_request"}` / `{"error":"not_found"}` / `{"error":"method_not_allowed"}` |

- `id` : UUID v4 généré par PostgreSQL (`gen_random_uuid()`).
- `created_at` : `timestamptz` par défaut `now()`.
- `items_created_at_idx` sur `(created_at, id)`, utilisé en scan arrière pour
  `ORDER BY created_at DESC, id DESC`.
- Contrainte SQL `char_length(name) BETWEEN 1 AND 200`, en plus de Zod.

## Base de données

| Élément | Décision |
| --- | --- |
| Moteur | Aurora PostgreSQL, engine mode `provisioned`, Serverless v2 |
| Version | dernière 17.x disponible dans `eu-north-1`, épinglée ; `auto_minor_version_upgrade = false`, montée manuelle par changement de `db_engine_version`, apply Terraform puis vérification de `/ready` |
| Capacité dev | writer unique, 0,5-2 ACU |
| Capacité prod | writer + reader, 0,5-4 ACU, writer en AZ0, reader en AZ1 |
| Réseau | subnets privés, DB subnet group sur 2 AZ, aucun accès public |
| Chiffrement | stockage chiffré, clé AWS-managed pour le test |
| Sauvegardes | 7 jours, copie des tags, logs PostgreSQL dans CloudWatch |
| Performance Insights | activé, rétention 7 jours |
| Protection | `deletion_protection = false`, `skip_final_snapshot = true` (test) |
| Fenêtres | backup 02:00-03:00 UTC, maintenance dimanche 03:00-04:00 UTC |
| Paramètres | `rds.force_ssl = 1`, groupe `aurora-postgresql17` |

### RDS Proxy et authentification

- RDS Proxy dans dev et prod, `default_auth_scheme = IAM_AUTH`, TLS requis.
- Endpoint par défaut du proxy pour tout le trafic applicatif : il route vers
  le writer et survit au failover.
- Pas d'endpoint read-only : le reader sert au failover, pas au read scaling.
- Auth IAM de bout en bout : aucun mot de passe applicatif, aucun secret pour
  le proxy.
- Rôle DB `app` avec `rds_iam`, grants DML sur les tables et `USAGE, SELECT`
  sur les séquences.
- Le rôle du proxy reçoit `rds-db:connect` sur la ressource cluster pour `app`.
- Le task role de l'app reçoit `rds-db:connect` sur la ressource proxy pour
  `app`.
- La migration se connecte directement au writer avec le secret master
  RDS-managed ; elle crée le rôle `app`, applique les migrations et les grants.

### Réseau et security groups

```text
app SG --5432--> proxy SG --5432--> DB SG
migration SG --5432---------------> DB SG
migration SG --443/53--------------> internet (Secrets Manager, DNS)
```

- Aucun accès public à la DB ni au proxy.
- Le proxy et les tâches de migration utilisent les subnets privés.
- Le proxy est déployé sur les deux AZ.

## Migrations

- Drizzle Kit génère les migrations SQL versionnées dans `drizzle/`.
- Le migrator `drizzle-orm/node-postgres/migrator` les applique au runtime.
- Tâche ECS one-off `db-migrate`, même image que l'app, commande
  `node dist/db/migrate.js`.
- La tâche tourne avant le rollout applicatif, dans `deploy-env.yml`.
- En prod, elle tourne dans le job déjà approuvé ; en dev, après `infra-dev`.
- Verrou PostgreSQL `pg_advisory_lock` pour empêcher deux migrations
  concurrentes.
- Les migrations doivent être compatibles blue/green : ajout additif d'abord,
  suppression dans une release ultérieure (expand/contract).
- Un échec de migration arrête le déploiement avant CodeDeploy.

## CI/CD

- Modèle conservé : dev sur `main`, prod sur tag `vX.Y.Z`, approbation unique.
- `ci.yml` ajoute un job `db` : PostgreSQL 17 en service container, migrations,
  tests d'intégration Drizzle.
- Un job `db-schema-drift` vérifie que `drizzle-kit generate` ne produit aucun
  diff.
- `deploy-env.yml` exécute la migration après le build/scan et, en prod, après
  l'apply Terraform, avant la mise à jour de la task definition applicative.
- `setup-github-env.sh` publie `DB_MIGRATION_TASK_DEFINITION` et
  `DB_MIGRATION_SECURITY_GROUP` au niveau de l'environnement.
- Les target groups ALB sondent `/ready` (timeout 10 s) : CodeDeploy ne bascule
  le trafic que vers une cible capable d'atteindre Aurora via le proxy. Le
  health check du conteneur ECS reste `/health` (liveness).
- Le smoke test vérifie `/health`, `/ready` et `/`, dont `/ready` pour la chaîne
  app → proxy → Aurora.

## Infrastructure Terraform

- Les ressources DB sont ajoutées dans `db.tf` du module `app`, qui possède
  déjà le VPC, les subnets privés et les security groups. Pas de refactor
  `network` pour ce test.
- Le module expose les endpoints DB, l'ARN du secret master, le security group
  de migration, la famille de task definition de migration et l'endpoint du
  proxy.
- Les rôles GitHub `gha-plan` et `gha-terraform` sont étendus aux actions
  RDS/Secrets/KMS nécessaires.
- Le rôle `gha-app` reçoit `ecs:RunTask`, `ecs:DescribeTasks`, `iam:PassRole`
  pour les rôles de migration et l'accès aux logs de migration.
- Le task role de l'app reçoit `rds-db:connect` sur le proxy.

## Exploitation

- Runbook de restart en dev : `aws rds reboot-db-instance
  --db-instance-identifier aws-ecs-bluegreen-dev-1` (redémarrage simple, sans
  forcer un failover), attente `db-instance-available`, vérification de
  `/ready` et du proxy, puis smoke test. Avec un seul writer, ce n'est pas un
  test de failover AZ.
- Runbook de failover en prod : `aws rds failover-db-cluster
  --db-cluster-identifier aws-ecs-bluegreen-prod
  --target-db-instance-identifier aws-ecs-bluegreen-prod-2`, attente
  `db-cluster-available`, vérification de `/ready` et du proxy, puis smoke test.
  Pas de workflow automatique.
- Alarmes Aurora sur chaque instance (CPUUtilization, ACUUtilization,
  DatabaseConnections), avec le nom de l'instance plutôt qu'une revendication
  de rôle writer qui change au failover, et au niveau cluster (VolumeBytesUsed).
- Alarmes proxy : ClientConnections et DatabaseConnections sur une période de
  60 secondes, DatabaseConnectionsBorrowLatency sur 300 secondes (seuil
  1 seconde), dashboard DB, réutilisation du topic SNS existant.
- Destruction : `deletion_protection = false` et `skip_final_snapshot = true`
  pour le test ; supprimer le proxy, les instances, le cluster et les rôles.
- Coût estimé : 150-170 $/mois tant que le test tourne.

## Limites et durcissement futur

- Un seul compte AWS (`682227955413`) pour dev et prod ; l'isolation repose sur
  IAM et les environnements GitHub.
- Clés AWS-managed pour le test ; CMK, deletion protection, final snapshot et
  backups 14 jours pour une vraie prod.
- Pas de read-only endpoint proxy ni de read/write splitting.
- Pas d'auth utilisateur sur l'API ; ajout d'un authorizer devant l'ALB ou
  d'une auth applicative pour une vraie prod.
- Un seul NAT gateway ; la sortie internet n'est pas redondée entre AZ.
