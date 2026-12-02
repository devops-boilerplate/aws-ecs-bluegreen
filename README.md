# aws-ecs-bluegreen

API Node.js stateful (TypeScript, Fastify) déployée sur **AWS ECS Fargate
(ARM64)** derrière un Application Load Balancer, adossée à **Aurora PostgreSQL
Serverless v2** via **RDS Proxy** avec authentification IAM de bout en bout. Les
déploiements sont des **blue/green CodeDeploy**, les migrations Drizzle sont
appliquées par une tâche ECS one-off avant chaque rollout, et la chaîne CI/CD
complète tourne sur GitHub Actions. L'infrastructure est entièrement décrite
dans `infra/`.

## Sommaire

- [Architecture](#architecture)
- [Points d'entrée](#points-dentrée)
- [Développement local](#développement-local)
- [Tests](#tests)
- [Migrations](#migrations)
- [Chaîne CI/CD](#chaîne-cicd)
- [Environnements](#environnements)
- [Mise en route](#mise-en-route)
- [Structure du dépôt](#structure-du-dépôt)
- [Documentation](#documentation)
- [Limites connues](#limites-connues)

## Architecture

```mermaid
flowchart TB
  Client[Client] --> ALB[Application Load Balancer<br/>HTTP :80]
  ALB --> Blue[Target group blue]
  ALB -. canary puis bascule .-> Green[Target group green]
  Blue --> ECS[Service ECS Fargate ARM64]
  Green --> ECS
  ECR[(ECR<br/>tags immuables)] --> ECS
  ECS --> Proxy[RDS Proxy<br/>IAM auth, TLS]
  Proxy --> Aurora[(Aurora PostgreSQL<br/>Serverless v2)]
  GHA[GitHub Actions] -->|OIDC, sans clé statique| AWS[AWS]
  GHA -->|push ECR, déploiement par digest| ECR
  GHA -. run-task .-> Migrate[Tâche ECS db-migrate]
  Migrate --> Aurora
  GHA -->|CodeDeploy| CD[CodeDeploy blue/green]
  CD --> ECS
  ECS --> CW[CloudWatch<br/>logs, alarmes, dashboard]
  CW --> SNS[SNS]
```

- Compte AWS : `682227955413`, région `eu-north-1`.
- VPC dédié, deux sous-réseaux publics (ALB) et deux privés (tâches, proxy,
  base), un NAT gateway.
- ECS Fargate ARM64, autoscaling sur le CPU.
- ECR avec scan à l'envoi, tags immuables, cycle de vie 10 images taguées et
  7 jours pour les images non taguées.
- Deux target groups (blue/green) pilotés par CodeDeploy.
- Aurora PostgreSQL 17 Serverless v2 dans les sous-réseaux privés : un writer
  de 0,5 à 2 ACU en `dev`, un writer et un reader de 0,5 à 4 ACU en `prod`.
  Version 17.x épinglée (`auto_minor_version_upgrade = false`), stockage
  chiffré, sauvegardes 7 jours, logs PostgreSQL dans CloudWatch.
- RDS Proxy en `IAM_AUTH`, TLS requis. Aucun mot de passe applicatif : l'app
  génère un token IAM pour chaque nouvelle connexion.
- Migrations Drizzle versionnées dans `drizzle/`, appliquées par la tâche
  `db-migrate` avant le rollout. L'application ne migre jamais au démarrage.
- CloudWatch : logs, alarmes ALB, Aurora et proxy, dashboards, sujet SNS.
- Rôles IAM dédiés : ECS (exécution et tâche), CodeDeploy, GitHub Actions
  (application, Terraform, plan), RDS Proxy et tâche de migration.

## Points d'entrée

| Méthode | Chemin | Réponse |
| --- | --- | --- |
| `GET` | `/health` | liveness : `200 {"status":"ok","version":"...","uptimeSeconds":...}`, sans accès DB |
| `GET` | `/ready` | readiness : `SELECT 1` sur la base, `200 {"status":"ready",...}` ou `503 {"status":"not_ready",...}` |
| `GET` | `/` | `Hello from ECS on Fargate!` en texte brut |
| `POST` | `/items` | body `{"name":"..."}`, `201 {"item":{...}}` ; `400 {"error":"bad_request"}` si le nom est vide ou dépasse 200 caractères |
| `GET` | `/items?limit=50` | `200 {"items":[...]}` ; `limit` vaut 50 par défaut et 100 au maximum ; `400` si la valeur est hors bornes |
| `GET` | `/items/:id` | `200 {"item":{...}}`, `400` si l'UUID est invalide, ou `404 {"error":"not_found"}` |
| `DELETE` | `/items/:id` | `204` sans corps, `400` si l'UUID est invalide, ou `404 {"error":"not_found"}` |
| autre | chemin inconnu | `404 {"error":"not_found"}` |
| autre | méthode non autorisée | `405 {"error":"method_not_allowed"}` |

Les identifiants sont des UUID générés par PostgreSQL. Un item contient `id`,
`name` et `createdAt` (timestamptz sérialisé en ISO 8601). Chaque réponse
contient un en-tête `x-request-id`, repris de la requête entrante s'il existe.
Les logs sont émis en JSON sur stdout et collectés par CloudWatch.

## Développement local

Prérequis : Node.js 24 LTS, npm, Docker et le plugin Docker Compose.

```bash
docker compose up -d --wait db
cp .env.example .env
npm ci
npm run db:migrate:dev
npm run dev
```

Dans un autre terminal :

```bash
curl -s localhost:8080/ready
curl -s -X POST localhost:8080/items \
  -H 'content-type: application/json' \
  -d '{"name":"first"}'
curl -s localhost:8080/items
```

`compose.yaml` lance PostgreSQL 17 et publie le port hôte **5433** (5432 est
souvent déjà occupé), avec un volume `db-data`. `.env.example` pointe dessus avec
`DATABASE_URL=postgres://postgres:postgres@localhost:5433/app` et
`DB_SSL=false`. `npm run dev` charge `.env` automatiquement quand le fichier
existe, puis compile et surveille les sources avec `tsx`.

Pour arrêter la base en conservant les données :

```bash
docker compose down
```

Pour supprimer aussi le volume :

```bash
docker compose down -v
```

L'image conteneur peut être construite localement :

```bash
docker build -t aws-ecs-bluegreen:local .
```

Pour l'exécuter, fournir une configuration DB accessible depuis le conteneur
(les valeurs de `.env.example` visent `localhost`, pas l'hôte Docker).

## Tests

```bash
npm test
DATABASE_URL=postgres://postgres:postgres@localhost:5433/app npm run test:db
```

`npm test` exécute les tests unitaires et de routes avec `node:test` et
`fastify.inject()`, sans base de données. `npm run test:db` exécute le test
d'intégration Drizzle contre la base locale : il faut avoir démarré le service
`db` et appliqué les migrations. Le test vide la table `items`.

## Migrations

```bash
npm run db:generate
npm run db:migrate:dev
```

`db:generate` compare `src/db/schema.ts` aux migrations présentes dans
`drizzle/` et génère un nouveau fichier SQL et ses métadonnées. Les fichiers
générés sont commités. `db:migrate:dev` applique les migrations en attente avec
la configuration de `.env` ; il ne s'exécute jamais au démarrage de
l'application.

Les migrations doivent rester compatibles blue/green : ajouter une colonne ou
une table d'abord, supprimer l'ancien schéma dans une release ultérieure
(expand/contract). En AWS, la tâche `db-migrate` applique les mêmes migrations
avant CodeDeploy.

## Chaîne CI/CD

| Workflow | Déclencheur | Rôle |
| --- | --- | --- |
| `ci.yml` | pull request vers `main`, ou appelé par `deploy.yml` | lint, tests unitaires, tests DB, drift Drizzle, audit, secrets, Trivy, Terraform fmt/validate/plan |
| `deploy.yml` | push sur `main`, push d'un tag `v*`, ou manuel | orchestration : CI, apply Terraform dev, déploiement dev, release prod |
| `deploy-env.yml` | workflow réutilisable | build ARM64, scan image, SBOM, attestation, ECR, migration, CodeDeploy, smoke test |
| `infra.yml` | appelé par `deploy.yml`, ou manuel | `terraform plan`/`apply` pour `dev` ou `prod` |
| `rollback.yml` | manuel | redéploiement d'une révision de tâche existante |

Sur une pull request, les contrôles bloquants sont : actionlint, hadolint,
ESLint, tests Node (`App quality`), `npm audit` (dépendances de production),
gitleaks, Trivy (vulnérabilités et secrets), `terraform fmt`, `terraform
validate` (bootstrap, `dev` et `prod`), `Terraform plan (dev)`, ainsi que les
jobs `Database` et `Database schema drift` décrits dans
[`docs/ci-cd.md`](docs/ci-cd.md).

Sur `main`, chaque fusion lance le déploiement de `dev` : apply Terraform,
build, migration de la base, puis rollout CodeDeploy et smoke test. La
production est déployée uniquement lors du push d'un tag `vX.Y.Z`, après
approbation manuelle de l'environnement GitHub `prod` : le job protégé applique
le plan Terraform revu, exécute la migration, puis déploie en canary.

## Environnements

| | `dev` | `prod` |
| --- | --- | --- |
| Tâches (désirées / min / max) | 1 / 1 / 2 | 2 / 2 / 6 |
| CPU / mémoire | 256 / 512 | 256 / 512 |
| Déploiement CodeDeploy | all-at-once | canary 10 %, 5 minutes |
| Rétention des logs | 30 jours | 90 jours |
| Protection contre la suppression de l'ALB | non | oui |
| Approbation GitHub | non | oui |
| ECR | `aws-ecs-bluegreen-dev` | `aws-ecs-bluegreen-prod` |
| Instances Aurora | 1 writer | writer + reader |
| Capacité Aurora (ACU) | 0,5 à 2 | 0,5 à 4 |
| RDS Proxy | oui | oui |

Les deux environnements vivent dans le même compte AWS. L'isolation repose sur
des rôles IAM et des environnements GitHub distincts.

## Mise en route

L'ordre importe : le backend Terraform et le fournisseur OIDC doivent exister
avant les environnements, et les variables GitHub avant le premier déploiement.
Les étapes 1 à 3 se font avant la fusion de la pull request : sur `main`, le push
déclenche le premier déploiement. Un lancement manuel de `deploy.yml` n'est
accepté que depuis `main`.

```bash
# 1. Backend S3 et fournisseur OIDC GitHub (une seule fois)
cd infra/bootstrap
terraform init
terraform apply

# 2. Environnement dev (VPC, ALB, ECS, Aurora, proxy)
cd ../live/dev
terraform init
terraform apply -var-file=dev.tfvars

# 3. Variables et environnements GitHub pour dev
cd ../../..
AWS_PROFILE=dev-admin ./scripts/setup-github-env.sh dev

# 4. Fusionner la pull request, puis relancer si besoin
git switch main
git pull
gh workflow run deploy.yml --ref main
```

Pour la production, appliquer d'abord l'infrastructure, puis configurer GitHub,
puis créer un tag de release :

```bash
cd infra/live/prod
terraform init
terraform apply -var-file=prod.tfvars
cd ../../..

AWS_PROFILE=dev-admin ./scripts/setup-github-env.sh prod

git switch main
git pull
git tag -a v2.2.0 -m "v2.2.0"
git push origin v2.2.0
gh release create v2.2.0 --generate-notes --verify-tag
```

Le push du tag déclenche `deploy.yml`, qui exécute la CI, vérifie que le tag est
semver et ancêtre de `main`, puis produit le plan Terraform de `prod`. Le job
`Deploy prod` reste en attente jusqu'à l'approbation de l'environnement `prod`
dans l'onglet **Actions**. Après approbation, il construit et scanne l'image,
applique le plan revu à l'identique, exécute la migration, puis déploie en
canary 10 % pendant 5 minutes. Le premier apply de chaque environnement reste
manuel, car il crée les rôles OIDC que la CI assume ensuite.

Après la fusion de la pull request d'infrastructure, activer la protection de
`main` :

```bash
./scripts/protect-main.sh
```

Le dépôt public autorise la protection de branche, le ruleset `release-tags` et
le reviewer obligatoire de l'environnement `prod`. Un push direct sur `main` ou
un tag `v*` modifié est refusé.

## Structure du dépôt

```text
.
├── .github/workflows/     # CI, déploiement, infrastructure, rollback
├── docs/ci-cd.md          # fonctionnement détaillé, base, release, rollback
├── infra/
│   ├── bootstrap/         # bucket de state S3 et provider OIDC GitHub
│   ├── modules/app/       # VPC, ALB, ECR, ECS, Aurora, proxy, CodeDeploy, IAM
│   └── live/dev|prod/     # paramétrage et backend de chaque environnement
├── drizzle/               # migrations SQL générées par Drizzle Kit
├── scripts/
│   ├── setup-github-env.sh
│   ├── protect-main.sh
│   └── smoke-test.sh
├── src/                   # Fastify, routes, accès Aurora, migration
├── test/                  # tests node:test, dont test/db
├── compose.yaml           # PostgreSQL 17 local sur le port 5433
├── .env.example
├── drizzle.config.ts
└── Dockerfile
```

## Documentation

- [`docs/ci-cd.md`](docs/ci-cd.md) : workflows, base de données et migrations,
  rôles OIDC, variables GitHub, release, rollback, failover et dépannage.
- [`infra/README.md`](infra/README.md) : Terraform, bootstrap, Aurora et RDS
  Proxy, état, variables, exploitation et destruction.

## Limites connues

- HTTP uniquement, sans TLS, nom de domaine personnalisé ni WAF.
- Un seul NAT gateway pour les deux zones de disponibilité.
- Configuration de test pour la base : `deletion_protection = false`,
  `skip_final_snapshot = true`, clés AWS-managed et sauvegardes 7 jours. Une
  vraie production utiliserait une CMK, la protection contre la suppression, un
  snapshot final et une rétention plus longue.
- Pas d'endpoint read-only sur le proxy : le reader de `prod` sert au failover,
  pas au read scaling.
- Pas d'authentification utilisateur sur l'API.
- Le premier apply de chaque environnement est manuel, car les rôles OIDC sont
  créés par le stack applicatif. Ensuite, `dev` est appliqué sur `main` et
  `prod` est appliqué par le job protégé du tag, à partir du plan revu.
- Les notifications email des alarmes ne sont pas encore configurées
  (`alarm_emails = []`). Les alarmes restent actives pour CodeDeploy.
- Les actions GitHub sont épinglées par version majeure, pas par empreinte de
  commit.
- Le state du bootstrap est local et doit être sauvegardé séparément.
- Coût estimé : environ 150-170 $/mois tant que `dev` et `prod` tournent.
