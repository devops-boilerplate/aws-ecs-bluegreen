# CI/CD

Ce document décrit le fonctionnement de la chaîne CI/CD, la base Aurora et les
migrations, les rôles AWS, les variables GitHub, les procédures de release, de
failover et de rollback, et les points de dépannage.

## Vue d'ensemble

```mermaid
flowchart LR
  PR[Pull request] --> CIPlan[CI + plan dev read-only]
  CIPlan -->|squash merge| Main[main]
  Main --> InfraDev[Terraform apply dev]
  InfraDev --> MigrateDev[Migration DB]
  MigrateDev --> DeployDev[Deploy dev]
  DeployDev --> SmokeDev[Smoke test]

  Tag[Tag vX.Y.Z] --> CI[CI]
  Tag --> Verify[Verify release tag]
  CI --> PlanProd[Terraform plan prod read-only]
  Verify --> PlanProd
  PlanProd --> Approval{Approbation prod}
  Approval --> BuildProd[Build, push ECR, scan]
  BuildProd --> ApplyProd[Apply du plan exact]
  ApplyProd --> MigrateProd[Migration DB]
  MigrateProd --> CDProd[CodeDeploy canary 10% / 5 min]
  CDProd --> SmokeProd[Smoke test]
```

Principes :

- aucun secret AWS statique : GitHub Actions obtient des identifiants
  temporaires via OpenID Connect ;
- une image construite une seule fois par déploiement, poussée avec un tag
  immuable, puis déployée par digest ;
- un tag semver produit un plan prod read-only, puis une approbation unique
  déclenche le build, l'apply exact de ce plan et le déploiement ;
- CodeDeploy bascule le trafic entre deux target groups, via un listener de
  production et un listener de test, et peut annuler un déploiement sur alarme ;
- les target groups ALB sondent `/ready` : le cutover n'a lieu que si la chaîne
  app → proxy → Aurora répond ; le health check du conteneur ECS reste
  `/health` (liveness) ;
- une tâche `db-migrate` applique les migrations Drizzle avant le rollout, avec
  un échec bloquant avant CodeDeploy ;
- l'application se connecte à Aurora via RDS Proxy en IAM auth ; aucun mot de
  passe de base n'est stocké pour l'application ;
- l'infrastructure est décrite dans Terraform et contrôlée par le même pipeline.

## Workflows et déclencheurs

| Workflow | Déclencheur | Rôle assumé | Rôle du workflow |
| --- | --- | --- | --- |
| `ci.yml` | pull request vers `main`, `workflow_dispatch` ; appelé par `deploy.yml` | `TERRAFORM_PLAN_ROLE_ARN_DEV` (variable de dépôt) pour le plan dev | contrôles de qualité, de sécurité et de base de données |
| `deploy.yml` | push sur `main`, push d'un tag `v*`, `workflow_dispatch` | aucun directement | orchestre CI, infrastructure dev, plan prod et déploiements |
| `deploy-env.yml` | workflow réutilisable | `AWS_ROLE_ARN` de l'environnement ; `TERRAFORM_ROLE_ARN` pour l'apply du plan revu | build et push ECR, scan, SBOM, attestation, apply éventuel, migration, CodeDeploy, smoke test |
| `infra.yml` | appelé par `deploy.yml` pour `dev` ; `workflow_dispatch` | `TERRAFORM_ROLE_ARN` de l'environnement | `terraform plan`, puis `apply` si demandé ; voie de secours pour `prod` |
| `rollback.yml` | `workflow_dispatch` | `AWS_ROLE_ARN` de l'environnement | redéploiement d'une révision de tâche existante |

### Sur une pull request

`ci.yml` exécute les contrôles. Le job `Terraform plan (dev)` assume le rôle
read-only `aws-ecs-bluegreen-dev-gha-plan` via la variable de dépôt
`TERRAFORM_PLAN_ROLE_ARN_DEV`, sans environnement GitHub, et publie le plan
dans le résumé du job. Il affiche `Terraform plan skipped` et se termine sans
plan si la variable de dépôt est absente. Il est ignoré pour les pull requests
issues d'un fork.

### Sur `main`

`deploy.yml` exécute `ci.yml`, puis `infra.yml` en mode `apply` pour `dev`, puis
`deploy-env.yml` pour `dev` avec le tag `sha-<commit>`. Le déploiement construit
l'image, applique la migration sur Aurora, puis crée le déploiement CodeDeploy.
Un push sur `main` ne touche jamais `prod`.

Les jobs `dev` de `deploy.yml` et de `infra.yml`, ainsi que `rollback.yml`, sont
refusés hors de `main` : un lancement manuel depuis une branche de travail est
ignoré. Il faut fusionner la branche avant de déployer ou de modifier `dev`.

### Sur un tag `v*`

`deploy.yml` exécute `ci.yml`, vérifie que le tag est au format `vX.Y.Z` et
qu'il pointe vers un commit ancêtre de `main`. Le job `Terraform plan (prod)`
produit ensuite le plan prod avec le rôle read-only `gha-plan`, sans
approbation, et dépose l'artefact `tfplan-prod`. Le job `Deploy prod` est bloqué
tant que l'environnement `prod` n'a pas été approuvé ; après approbation, il
construit et pousse l'image, la scanne, applique ce plan exact, exécute la
migration de la base, puis déploie.

## Contrôles

| Nom du check | Outil | Bloquant |
| --- | --- | --- |
| `Workflow lint` | actionlint | oui |
| `Dockerfile lint` | hadolint (seuil `warning`) | oui |
| `App quality` | ESLint, `node --test`, `npm audit --omit=dev` | oui |
| `Database` | PostgreSQL 17, `db:migrate`, `test:db` | oui |
| `Database schema drift` | `drizzle-kit generate` sans modification de `drizzle/` | oui |
| `Secret scan` | gitleaks | oui |
| `Dependency and IaC scan` | Trivy `fs` (vulnérabilités, secrets) | oui |
| `Dependency and IaC scan` | Trivy `config` (mauvaise configuration IaC) | non, rapport seulement |
| `Terraform format` | `terraform fmt -check -recursive infra` | oui |
| `Terraform validate (bootstrap)` | `terraform validate` | oui |
| `Terraform validate (dev)` | `terraform validate` | oui |
| `Terraform validate (prod)` | `terraform validate` | oui |
| `Terraform plan (dev)` | `terraform plan` avec le rôle read-only `gha-plan` | oui, une fois configuré |
| `Terraform plan (prod)` | `terraform plan` avec le rôle read-only `gha-plan`, sur tag uniquement | non, jamais requis sur main ; conditionne le déploiement prod |

Les jobs `Database` et `Database schema drift` figurent dans les checks requis
de `main` définis par `scripts/protect-main.sh`. Le check `Terraform plan (dev)`
garde son nom et reste le plan de référence des pull requests.

Le plan Terraform est volontairement limité à `dev` sur les pull requests. Il
affiche un avertissement et se termine sans plan tant que la variable de dépôt
`TERRAFORM_PLAN_ROLE_ARN_DEV` n'est pas configurée, ce qui permet d'ouvrir la
première pull request avant le bootstrap AWS. Aucun plan `prod` n'est produit sur
une pull request : `Terraform plan (prod)` ne s'exécute que sur un tag `v*`,
avec le rôle read-only de `prod`, et conditionne le déploiement.

Le job `Secret scan` installe le binaire gitleaks épinglé (`8.30.1`) depuis la
release officielle et vérifie sa somme SHA-256. L'action `gitleaks-action`
exige une licence pour les organisations, alors que le binaire reste libre.

Pendant un déploiement, les contrôles supplémentaires sont :

- scan de l'image avec Trivy, bloquant sur les vulnérabilités
  `HIGH`/`CRITICAL` corrigeables ;
- génération d'un SBOM SPDX, conservé comme artefact du workflow ;
- attestation de provenance BuildKit attachée à l'image (`provenance: mode=max`) ;
  `actions/attest-build-provenance` est exécuté en plus lorsque le dépôt est
  public, car GitHub ne propose pas cette fonctionnalité pour les dépôts privés
  appartenant à un utilisateur ;
- smoke test HTTP à travers l'ALB (`/health`, `/ready`, `/`).

## Base de données et migrations

L'application utilise Aurora PostgreSQL 17 Serverless v2. Toutes les connexions
applicatives passent par l'endpoint du RDS Proxy, jamais par l'endpoint du
cluster. `deploy-env.yml` applique les migrations avant de créer le déploiement
CodeDeploy.

### Authentification IAM de bout en bout

- La task definition de l'app contient `DB_HOST` (endpoint du proxy),
  `DB_PORT=5432`, `DB_NAME=app`, `DB_USER=app`, `DB_IAM_AUTH=true` et
  `DB_SSL=true`. Elle ne contient **aucun** `DB_PASSWORD` ni secret de base.
- `@aws-sdk/rds-signer` génère un token IAM à chaque nouvelle connexion du pool
  `pg`. Une connexion existante reste authentifiée ; une reconnexion obtient un
  token frais.
- Le task role de l'application possède `rds-db:connect` sur la ressource du
  proxy pour l'utilisateur `app`.
- Le rôle IAM du proxy possède `rds-db:connect` sur la ressource du cluster
  Aurora pour `app`. Le proxy utilise `IAM_AUTH` par défaut et exige TLS.
- Le rôle PostgreSQL `app` est créé par la migration, reçoit `rds_iam`,
  `CONNECT` sur la base, les droits DML sur les tables et `USAGE, SELECT` sur
  les séquences. Il ne peut pas modifier le schéma.

Aucun mot de passe applicatif n'existe dans Terraform, dans la task definition
ou dans GitHub. Le seul secret de base est le secret master géré par RDS,
utilisé uniquement par la tâche de migration.

### Tâche `db-migrate`

Le module Terraform crée une task definition `<app>-<env>-migrate`, avec la
même image que l'application et la commande `node dist/db/migrate.js` :

- elle se connecte directement à l'endpoint du writer Aurora, avec le security
  group de migration, et non via le proxy ;
- elle lit `MIGRATION_DB_USER` et `MIGRATION_DB_PASSWORD` depuis le secret
  master RDS-managed, exposé par ECS `secrets` ; le rôle d'exécution a
  `secretsmanager:GetSecretValue` sur ce secret ;
- `ENSURE_APP_ROLE=true` crée ou met à jour le rôle `app`, lui accorde
  `rds_iam`, puis les droits DML sur les tables, `USAGE, SELECT` sur les
  séquences et les privilèges par défaut correspondants ;
- `pg_advisory_lock` sérialise deux migrations concurrentes ;
- `DB_SSL=true` et le bundle CA RDS sont utilisés pour la connexion TLS.

`deploy-env.yml` suit cet ordre :

1. build et push ARM64, résolution du digest, scan Trivy, SBOM et attestation ;
2. en `prod` uniquement, apply du plan Terraform revu ;
3. récupération de la task definition de migration, remplacement de l'image
   par le digest déployé et enregistrement d'une nouvelle révision ;
4. `ecs:run-task` dans les sous-réseaux privés du service, avec le security
   group de migration, puis attente de l'arrêt de la tâche ;
5. vérification du code de sortie ; en cas d'échec, les derniers logs
   `/ecs/<cluster>-migrate` sont publiés et le job échoue ;
6. création de l'alias ECR `bootstrap` s'il manque, une fois la migration
   réussie ;
7. récupération de la task definition applicative, remplacement de l'image et
   déploiement CodeDeploy.

Une migration en échec arrête donc le pipeline **avant** CodeDeploy : l'ancienne
version continue de servir. Les migrations doivent rester additives
(expand/contract) pour qu'une ancienne et une nouvelle version coexistent
pendant un canary.

### Routes de santé et smoke test

- `GET /health` est la liveness : elle ne touche pas la base.
- `GET /ready` exécute `SELECT 1` via le pool connecté au proxy et renvoie
  `503 {"status":"not_ready",...}` si la requête échoue.
- Les target groups ALB `blue` et `green` sondent `/ready` avec un timeout de
  10 secondes, un intervalle de 30 secondes, 2 succès pour passer sain et
  3 échecs pour passer malsain. CodeDeploy ne bascule donc le trafic que vers
  une cible capable d'atteindre Aurora via le proxy. Le health check du
  conteneur ECS reste `/health` (liveness).
- Transition d'un stack existant : ce dépôt est appliqué en greenfield. Si
  l'apply vise une application déjà live dont les target groups sondent encore
  `/health`, conserver l'ancien chemin jusqu'à ce qu'un task set `/ready`-capable
  soit sain, puis basculer les deux target groups (ou déployer l'application
  d'abord). L'E2E de ce dépôt est greenfield et utilise l'alias `bootstrap`.
- Le smoke test post-déploiement vérifie `/health`, `/ready` et `/`. Un `/ready`
  en échec pointe vers la chaîne app → proxy → Aurora : security groups,
  migration, rôle `app`, token IAM ou disponibilité de la base.

## Authentification AWS sans secret

### Rôles

La CI et CodeDeploy utilisent quatre rôles créés par Terraform :

| Rôle | Utilisation | Droits principaux |
| --- | --- | --- |
| `aws-ecs-bluegreen-<env>-gha-app` | `deploy-env.yml`, `rollback.yml` | ECR push/pull, enregistrement de définitions de tâche, création de déploiements CodeDeploy, lecture des logs |
| `aws-ecs-bluegreen-<env>-gha-terraform` | `infra.yml` et apply du plan revu dans `deploy-env.yml` | state S3 de l'environnement, ressources Terraform de la région, rôles IAM préfixés |
| `aws-ecs-bluegreen-<env>-gha-plan` | `ci.yml` (plan dev), `deploy.yml` (plan prod) | state S3 en lecture, verrou `terraform.tfstate.tflock` en écriture, describe read-only |
| `aws-ecs-bluegreen-<env>-codedeploy` | service CodeDeploy | rôle managé `AWSCodeDeployRoleForECS` |

Le rôle `gha-terraform` n'est plus utilisé par `ci.yml` : seul `gha-plan` y
produit le plan. `gha-terraform` reste utilisé par `infra.yml` et par l'apply du
plan revu dans le job protégé `Deploy prod`.

Les rôles ECS d'exécution et de tâche sont également créés par Terraform, ainsi
que le rôle du RDS Proxy et les rôles d'exécution et de tâche de la migration.
Le rôle GitHub de déploiement ne peut transmettre que les rôles d'exécution et
de tâche (application et migration) à `ecs-tasks.amazonaws.com`. Le rôle de
tâche applicatif ne porte que `rds-db:connect` sur le proxy ; le rôle du proxy
ne porte que `rds-db:connect` sur le cluster pour l'utilisateur `app`.

### Conditions de confiance OIDC

Le fournisseur OIDC GitHub est créé une seule fois dans `infra/bootstrap`. Les
rôles de chaque environnement n'acceptent que les sujets suivants :

| Environnement | Rôle | Sujets autorisés |
| --- | --- | --- |
| `dev` | `gha-app`, `gha-terraform` | `repo:devops-boilerplate@360516626/aws-ecs-bluegreen@1467806025:ref:refs/heads/main` et `repo:devops-boilerplate@360516626/aws-ecs-bluegreen@1467806025:environment:dev` |
| `dev` | `gha-plan` | `repo:devops-boilerplate@360516626/aws-ecs-bluegreen@1467806025:pull_request` |
| `prod` | `gha-app`, `gha-terraform` | `repo:devops-boilerplate@360516626/aws-ecs-bluegreen@1467806025:environment:prod` |
| `prod` | `gha-plan` | `repo:devops-boilerplate@360516626/aws-ecs-bluegreen@1467806025:ref:refs/tags/v*` |

Conséquences :

- renommer le dépôt, l'environnement GitHub ou changer de compte propriétaire
  casse l'authentification et impose de mettre à jour `github_subject_claims` et
  `github_plan_subject_claims` dans `infra/live/<env>/main.tf` ;
- un job qui n'est pas rattaché à l'environnement `prod` ne peut pas assumer le
  rôle Terraform d'écriture de production ;
- le rôle de plan `prod` n'accepte que les tags `v*` : une pull request ne peut
  ni l'assumer ni lire le state de production ;
- aucun access key ou secret AWS n'est stocké dans GitHub.

## Environnements GitHub

Le script `scripts/setup-github-env.sh` crée les environnements, renseigne les
14 variables d'environnement et les variables de dépôt à partir des sorties
Terraform. Il doit être lancé après le premier `terraform apply` de
l'environnement concerné, car les rôles OIDC sont créés par ce premier apply.

Ordre de bootstrap :

1. appliquer `dev` en local ;
2. lancer `./scripts/setup-github-env.sh dev` ;
3. merger sur `main` : la CI applique `dev` et déploie ;
4. appliquer `prod` en local ;
5. lancer `./scripts/setup-github-env.sh prod` ;
6. pousser un tag `vX.Y.Z` : la CI produit le plan prod, l'applique après
   approbation, puis déploie.

```bash
# après le premier apply de dev
AWS_PROFILE=dev-admin ./scripts/setup-github-env.sh dev

# après le premier apply de prod
AWS_PROFILE=dev-admin ./scripts/setup-github-env.sh prod
```

### Variables

#### Variables d'environnement

| Variable | Sortie Terraform | Utilisée par |
| --- | --- | --- |
| `AWS_REGION` | `aws_region` | tous les workflows AWS |
| `AWS_ROLE_ARN` | `github_app_role_arn` | `deploy-env.yml`, `rollback.yml` |
| `TERRAFORM_ROLE_ARN` | `github_terraform_role_arn` | `infra.yml`, apply du plan revu dans `deploy-env.yml` |
| `ECR_REPOSITORY` | `ecr_repository_name` | `deploy-env.yml` |
| `ECS_CLUSTER` | `ecs_cluster_name` | `deploy-env.yml`, `rollback.yml` |
| `ECS_SERVICE` | `ecs_service_name` | `deploy-env.yml`, `rollback.yml` |
| `TASK_DEFINITION_FAMILY` | `task_definition_family` | `deploy-env.yml`, `rollback.yml` |
| `CODEDEPLOY_APPLICATION` | `codedeploy_application` | `deploy-env.yml`, `rollback.yml` |
| `CODEDEPLOY_DEPLOYMENT_GROUP` | `codedeploy_deployment_group` | `deploy-env.yml`, `rollback.yml` |
| `ALB_NAME` | `alb_name` | `deploy-env.yml`, `rollback.yml` |
| `CONTAINER_NAME` | `container_name` | `deploy-env.yml`, `rollback.yml` |
| `CONTAINER_PORT` | `container_port` | `deploy-env.yml`, `rollback.yml` |
| `DB_MIGRATION_TASK_DEFINITION` | `db_migration_task_definition_family` | `deploy-env.yml` |
| `DB_MIGRATION_SECURITY_GROUP` | `db_migration_security_group_id` | `deploy-env.yml` |

Ces 14 variables sont des variables d'environnement, pas des secrets : aucune
valeur sensible n'y figure. `DB_MIGRATION_TASK_DEFINITION` porte la famille de
la task definition de migration ; `DB_MIGRATION_SECURITY_GROUP` porte le
security group qui donne à la tâche l'accès réseau direct au writer Aurora et à
Secrets Manager.

#### Variables de dépôt

| Variable | Sortie Terraform | Utilisée par |
| --- | --- | --- |
| `TERRAFORM_PLAN_ROLE_ARN_DEV` | `github_plan_role_arn` de `dev` | `ci.yml` |
| `TERRAFORM_PLAN_ROLE_ARN_PROD` | `github_plan_role_arn` de `prod` | `deploy.yml` (`plan-prod`) |
| `AWS_REGION` | `aws_region` | jobs de plan, qui n'ont pas d'environnement |

`AWS_REGION` est écrit à la fois comme variable d'environnement et comme
variable de dépôt : les jobs `Terraform plan (dev)` et `Terraform plan (prod)`
ne référencent aucun environnement GitHub et lisent donc la valeur de dépôt.

### Protection de `prod`

L'environnement `prod` est configuré avec :

- une politique de branches autorisant `main` et les tags `v*` ;
- un reviewer obligatoire, par défaut `ebouther` ;
- `prevent_self_review = false`, car il n'y a qu'un mainteneur ; sinon personne
  ne pourrait approuver ;
- un déploiement automatique sur push d'un tag `vX.Y.Z`, bloqué jusqu'à
  l'approbation.

La politique de branches empêche un job issu d'une branche arbitraire de
déployer en production, même si son workflow référence l'environnement `prod`.
L'approbation manuelle est obligatoire pour chaque déploiement prod. Le plan
prod est produit avant l'approbation par un job séparé, sans environnement :
l'approbation couvre le build, l'apply du plan revu et le déploiement
applicatif.

## Flux de développement

1. Une branche est poussée et une pull request vers `main` est ouverte.
2. `ci.yml` exécute les contrôles, y compris les jobs `Database` et
   `Database schema drift`. Le plan Terraform de `dev` utilise le rôle
   read-only `gha-plan` et n'a pas besoin de l'environnement GitHub `dev` ; il
   est publié dans le résumé du job.
3. La pull request est fusionnée en squash. La protection de `main` impose une
   branche à jour, tous les checks verts et un historique linéaire.
4. `deploy.yml` démarre sur `main` :
   - `ci` rejoue les contrôles ;
   - `infra-dev` exécute `terraform apply` pour `dev` ;
   - `deploy-dev` construit et déploie l'image.
5. `deploy-env.yml` :
   - assume le rôle d'application `dev` ;
   - se connecte à ECR et construit l'image `linux/arm64` ;
   - pousse le tag `sha-<commit>` ; l'index OCI contient le manifeste ARM64 et
     l'attestation de provenance BuildKit ;
   - résout le digest du manifeste `linux/arm64` dans cet index ;
   - scanne cette image ;
   - génère le SBOM et l'attestation de provenance ;
   - exécute la tâche `db-migrate` sur la nouvelle image, attend son arrêt et
     vérifie son code de sortie ;
   - crée l'alias ECR `bootstrap` s'il manque, vers l'image qui vient d'être
     publiée : la task definition initiale peut ainsi devenir saine avec
     `/ready` seulement après la migration, avant le premier CodeDeploy ;
   - récupère la définition de tâche courante, remplace l'image par
     `<repo>@<digest>` et enregistre une nouvelle révision ;
   - crée un déploiement CodeDeploy all-at-once et attend son succès ;
   - teste `/health`, `/ready` et `/` à travers l'ALB.

   Pour `dev`, `terraform_apply` reste faux : l'apply a déjà eu lieu dans
   `infra-dev`, et `deploy-env.yml` ne télécharge ni n'applique de plan.
6. En cas d'échec, le job publie le déploiement CodeDeploy, l'état du service
   ECS et les derniers logs du conteneur.

Le service ECS est créé avec `deployment_controller = CODE_DEPLOY` et ignore
`task_definition`, `desired_count` et `load_balancer`. Terraform ne réécrit donc
pas la révision déployée par CodeDeploy.

## Flux de production et release

1. La version validée sur `main` et `dev` est prête.
2. Créer un tag semver annoté sur `main` :

   ```bash
   git switch main
   git pull
   git tag -a v2.1.0 -m "v2.1.0"
   git push origin v2.1.0
   ```

3. `deploy.yml` vérifie le format du tag et son appartenance à `main`.
4. `Terraform plan (prod)` s'exécute sans approbation avec le rôle read-only
   `gha-plan` de `prod`. Il publie le plan dans le résumé du run et dépose
   l'artefact `tfplan-prod`. Si la variable de dépôt
   `TERRAFORM_PLAN_ROLE_ARN_PROD` est absente, le job échoue avec
   `Terraform plan role missing`.
5. Le job `Deploy prod` attend l'approbation de l'environnement `prod` dans
   l'onglet **Actions**. Le reviewer lit le résumé du job
   `Terraform plan (prod)`, ou télécharge l'artefact `tfplan-prod`, avant
   d'approuver.
6. Après approbation, dans le même job protégé : l'image est construite et
   poussée avec le tag `v2.1.0`, puis scannée ; l'artefact `tfplan-prod` est
   téléchargé, l'empreinte SHA-256 de son fichier `tfplan` est comparée à celle
   enregistrée par `Terraform plan (prod)`, puis le fichier est appliqué tel
   quel avec le rôle `gha-terraform` ; la tâche `db-migrate` applique ensuite
   les migrations sur la nouvelle image ; CodeDeploy déploie en canary 10 %
   pendant 5 minutes ; le smoke test final valide le service.
7. Les cinq alarmes ALB/target groups sont branchées au deployment group. Une
   alarme ou un échec déclenche le rollback automatique de CodeDeploy.
8. Une nouvelle tentative de `Deploy prod` redemande une approbation. Le choix
   du bouton de relance compte :
   - **Re-run all jobs** recalcule le plan, redemande l'approbation puis
     réapplique un plan neuf ; c'est la voie à suivre après un apply réussi,
     un artefact expiré ou un plan devenu inapplicable ;
   - **Re-run failed jobs** réutilise l'artefact enregistré et son empreinte.
     Si l'apply a réussi, ce plan est désormais obsolète et l'apply échoue ;
     ce bouton n'est correct que lorsque l'apply lui-même n'a pas abouti ;
   - les tags étant immuables, créer un tag patch est l'autre option après un
     apply réussi.

Créer la release GitHub avec des notes générées. Le push du tag déclenche le
workflow ; il suffit ensuite d'approuver le déploiement :

```bash
gh release create v2.1.0 --generate-notes --verify-tag
```

L'infrastructure de `prod` est appliquée par le job protégé à partir du plan
revu ; `infra.yml` reste la voie de secours. Pour un changement d'infrastructure
hors release, lancer le workflow **Infrastructure** avec `environment = prod` et
`operation = apply`. Le job attend l'approbation de l'environnement `prod`,
calcule un plan et l'applique dans le même job.

### Artefact de plan

L'action composite `.github/actions/terraform-plan/action.yml` produit et
archive le plan :

- nom `tfplan-<env>` (`tfplan-dev`, `tfplan-prod`) ;
- contenu : le fichier binaire `tfplan` et sa sortie lisible `plan.txt` ;
- empreinte SHA-256 du fichier `tfplan`, exposée par le job de plan
  (`tfplan_sha256`) et vérifiée avant l'apply ;
- rétention 7 jours ;
- publication de `plan.txt` dans le résumé du job, tronqué à 200 000 octets ;
  l'artefact contient le fichier complet.

L'artefact peut contenir des valeurs sensibles en clair, y compris des valeurs
que Terraform masque dans la sortie. Il reste dans le dépôt privé, accessible
aux membres du dépôt, avec une rétention de 7 jours ; c'est un risque accepté.

`Deploy prod` télécharge `tfplan-prod`, vérifie que le fichier `tfplan`
correspond à l'empreinte SHA-256 publiée par le job de plan, puis applique ce
fichier exact avec `terraform apply tfplan` : le plan n'est pas recalculé. La
vérification lie le fichier appliqué au plan revu, même si l'artefact a été
remplacé par une relance du job de plan. Si l'artefact a expiré, le
téléchargement échoue avec `Unable to download artifact(s)` ; il faut relancer
le workflow et obtenir une nouvelle approbation, ou créer un tag patch. Un plan
devenu obsolète, parce que le state a changé entre le plan et l'apply, échoue
proprement sans apply partiel ; il faut également un nouveau run.

Après un apply réussi, **Re-run failed jobs** rejoue l'apply avec le même plan
enregistré, désormais obsolète : l'apply échoue. Utiliser **Re-run all jobs**
(nouveau plan, nouvelle approbation) ou un tag patch. **Re-run failed jobs**
n'est correct que lorsque l'apply lui-même n'a pas abouti.

## Tags, digests et rétention ECR

- `dev` pousse `sha-<commit>` à chaque déploiement de `main`.
- `prod` pousse `vX.Y.Z` une seule fois par release.
- Les tags ECR sont immuables. Repousser un tag existant échoue.
- Lorsqu'un workflow est relancé, le job détecte que le tag existe déjà,
  réutilise son digest et ne reconstruit pas l'image. Les scans, le SBOM et
  l'attestation sont tout de même rejoués.
- Au premier déploiement, le workflow crée l'alias `bootstrap` vers l'image
  publiée s'il n'existe pas, après la migration. Il ne le réécrit jamais : le
  tag reste immuable et le task set blue initial peut devenir sain avec `/ready`
  avant d'être remplacé par CodeDeploy. Sur un premier déploiement greenfield,
  le task set blue initial ne peut pas tirer `:bootstrap` tant que la migration
  n'a pas terminé et créé l'alias : l'ALB peut donc renvoyer 503 pendant cette
  fenêtre, attendue et bornée par la durée de la migration.
- Le build produit un index OCI (manifeste `linux/arm64` + manifeste
  d'attestation). Le workflow extrait le digest du manifeste `linux/arm64` et
  l'utilise pour le scan, le SBOM, l'attestation et la définition de tâche.
  Cela évite que Trivy, exécuté sur un runner AMD64, cherche un manifeste
  `linux/amd64` absent de l'index.
- La définition de tâche référence l'image par digest, pas par tag. Le tag sert
  uniquement à publier et à identifier la version.
- La politique de cycle de vie supprime les images non taguées après 7 jours et
  conserve les 10 images taguées les plus récentes.
- Un rollback réutilise une définition de tâche existante. Si l'image associée a
  été supprimée par la politique de rétention, le rollback échoue.

## Exploitation de la base

### Restart drill en dev

`dev` possède un seul writer, donc il ne peut pas démontrer un failover de zone
de disponibilité. Le drill redémarre l'instance ; le proxy réachemine les
nouvelles connexions et `/health` reste `200` (liveness) ; `/ready` peut
renvoyer `503` pendant la reprise.

```bash
set -euo pipefail
export AWS_PROFILE=dev-admin
aws rds reboot-db-instance --db-instance-identifier aws-ecs-bluegreen-dev-1
aws rds wait db-instance-available --db-instance-identifier aws-ecs-bluegreen-dev-1
ALB=$(terraform -chdir=infra/live/dev output -raw alb_dns_name)
curl -fsS "http://${ALB}/ready"; echo
./scripts/smoke-test.sh "http://${ALB}"
```

Attendu : `/ready` revient à `ready` après le redémarrage et le smoke test
passe, sans redéploiement. Ce n'est pas un test de failover AZ. Si le service
reste `not_ready`, consulter
les événements RDS
(`aws rds describe-events --source-identifier aws-ecs-bluegreen-dev --source-type db-cluster`)
et les logs de l'application avant de relancer.

### Failover en prod

`prod` possède un writer et un reader sur deux zones. Le failover promeut le
reader et le proxy réachemine les nouvelles connexions ; `/ready` peut renvoyer
`503` pendant la reprise.

```bash
set -euo pipefail
export AWS_PROFILE=dev-admin
aws rds failover-db-cluster \
  --db-cluster-identifier aws-ecs-bluegreen-prod \
  --target-db-instance-identifier aws-ecs-bluegreen-prod-2
aws rds wait db-cluster-available --db-cluster-identifier aws-ecs-bluegreen-prod
ALB=$(terraform -chdir=infra/live/prod output -raw alb_dns_name)
curl -fsS "http://${ALB}/ready"; echo
./scripts/smoke-test.sh "http://${ALB}"
```

Attendu : `/ready` revient à `ready` après le failover et le smoke test passe,
sans redéploiement. La cible `aws-ecs-bluegreen-prod-2` est le reader ; ne pas
utiliser l'identifiant du writer comme cible.

### Destruction du test

Les deux environnements de test sont configurés avec
`db_deletion_protection = false` et `db_skip_final_snapshot = true`. La
destruction ne demande donc ni snapshot final ni modification préalable de la
base. Un `terraform destroy` supprime, dans l'ordre des dépendances :

- le service ECS, les task definitions applicative et `db-migrate` ;
- l'application CodeDeploy et le deployment group ;
- la cible, le target group par défaut et le RDS Proxy ;
- les instances Aurora, puis le cluster, le groupe de paramètres et le DB
  subnet group ;
- les security groups, les rôles IAM (proxy, migration, ECS, CI) et les logs.

```bash
cd infra/live/dev
terraform destroy -var-file=dev.tfvars

cd ../prod
terraform destroy -var-file=prod.tfvars
```

Pour `prod`, désactiver d'abord la protection de l'ALB et vider l'ECR ou passer
`ecr_force_delete = true`, comme décrit dans `infra/README.md`. Les deux
environnements peuvent aussi être détruits séparément.

Le secret master est géré par RDS et suit le cycle de vie du cluster. Après le
destroy, vérifier qu'aucun secret `rds!` ne subsiste :

```bash
aws secretsmanager list-secrets --include-planned-deletion \
  --query "SecretList[?starts_with(Name, 'rds!')].[Name,DeletedDate]" \
  --output table
```

Supprimer un éventuel secret orphelin avec
`aws secretsmanager delete-secret --secret-id <arn> --force-delete-without-recovery`,
après avoir confirmé qu'il appartenait bien au cluster détruit.

Ne pas détruire `infra/bootstrap` : il contient le bucket de state et le
fournisseur OIDC GitHub. Ces deux ressources account-wide sont conservées pour
les prochains environnements.

Coût de l'ensemble : environ 150-170 $/mois tant que `dev` et `prod` tournent.

## Rollback

### Automatique

CodeDeploy annule le déploiement sur :

- échec du déploiement ;
- alarme CloudWatch déclenchée pendant le déploiement.

Les alarmes branchées sont : 5xx ALB, 5xx cible, latence p95, tâches unhealthy
dans le target group blue et tâches unhealthy dans le target group green.

En production, le trafic reste à 10 % sur la nouvelle version pendant 5 minutes.
C'est la fenêtre pendant laquelle une alarme provoque le retour à la version
précédente.

### Manuel

1. Lister les révisions disponibles :

   ```bash
   aws ecs list-task-definitions \
     --family-prefix aws-ecs-bluegreen-prod \
     --status ACTIVE \
     --sort DESC \
     --max-items 10 \
     --query 'taskDefinitionArns' \
     --output table
   ```

2. Vérifier l'image d'une révision :

   ```bash
   aws ecs describe-task-definition \
     --task-definition aws-ecs-bluegreen-prod:12 \
     --query 'taskDefinition.containerDefinitions[0].image' \
     --output text
   ```

3. Lancer le workflow **Rollback** avec l'environnement et le numéro de
   révision. Pour `prod`, le lancement manuel du workflow constitue la
   validation.
4. Le workflow crée un déploiement CodeDeploy vers cette révision, attend la
   fin, puis exécute le smoke test.

Pour arrêter un déploiement en cours et revenir à la version précédente :

```bash
aws deploy stop-deployment \
  --deployment-id d-XXXXXXXXX \
  --auto-rollback-enabled
```

## Dépannage

| Symptôme | Cause probable | Action |
| --- | --- | --- |
| `Not authorized to perform sts:AssumeRoleWithWebIdentity` | sujet OIDC, environnement ou dépôt différent | vérifier `github_subject_claims`, `github_plan_subject_claims`, le nom de l'environnement et le rôle demandé |
| `Terraform plan skipped` dans la CI | variable de dépôt `TERRAFORM_PLAN_ROLE_ARN_DEV` absente | lancer `scripts/setup-github-env.sh dev` après le premier apply |
| `Terraform plan role missing` | variable de dépôt `TERRAFORM_PLAN_ROLE_ARN_<ENV>` absente alors que le plan est requis | lancer `scripts/setup-github-env.sh <env>` après le premier apply |
| `Database schema drift` en échec | le schéma Drizzle a changé sans migration commitée | lancer `npm run db:generate`, committer `drizzle/` et pousser |
| `Database` en échec | migration ou test Drizzle cassé | lire le log du job, reproduire avec `DATABASE_URL=postgres://postgres:postgres@localhost:5433/app npm run test:db` sur PostgreSQL 17 local |
| Tâche `db-migrate` en échec | secret master illisible, sécurité réseau ou SQL invalide | lire `/ecs/<cluster>-migrate` dans CloudWatch, vérifier le rôle d'exécution et le security group de migration |
| `/ready` renvoie 503 | base, proxy, token IAM, migration ou security group | vérifier `/health`, les logs de l'app (`readiness check failed`), `aws rds describe-db-proxies` et la cible du proxy ; si l'erreur est `0A000 ... statement_timeout`, retirer cette option du pool et utiliser `query_timeout` (client-side) |
| Failover plus long que prévu | reprise Aurora ou proxy | consulter `aws rds describe-events`, puis retester `/ready` sans redéployer |
| `Unable to download artifact(s)` dans `Deploy prod` | artefact `tfplan-prod` expiré (7 jours) ou nom incorrect | relancer le run et approuver, ou créer un tag patch |
| `Error acquiring the state lock` | verrou orphelin `terraform.tfstate.tflock` | vérifier qu'aucun job ne travaille sur le state, puis `terraform force-unlock <lock-id>` |
| `Saved plan is stale` ou sérial de state différent | le state a changé entre le plan et l'apply | ne pas forcer le déverrouillage ; utiliser **Re-run all jobs** (nouveau plan et approbation) ou un tag patch |
| `tag is immutable` dans ECR | push manuel d'un tag déjà publié | incrémenter la version ou utiliser un rollback |
| `Deploy prod` reste en attente | approbation de l'environnement | approuver dans **Actions**, vérifier le reviewer configuré |
| `Failed to create the environment protection rule` | dépôt privé sur un plan sans reviewers | rendre le dépôt public ou passer à GitHub Pro, puis relancer `setup-github-env.sh prod` |
| CodeDeploy revient à la version précédente | alarme ou échec de santé | consulter `aws deploy get-deployment` et les alarmes CloudWatch |
| Smoke test en échec | cibles unhealthy, DNS ou démarrage trop lent | vérifier le target group, `aws ecs describe-services`, les logs CloudWatch |
| `ResourceInUseException` à la destruction | images ECR restantes ou protection ALB | vider l'ECR ou activer `force_delete`, désactiver la protection ALB |
| `gh: Not Found` dans les scripts | token sans accès admin au dépôt | `gh auth login` avec le scope `repo` |

## Maintenance

- **Node.js** : mettre à jour `engines.node` dans `package.json`, l'image du
  `Dockerfile` et `node-version` dans `ci.yml`.
- **Terraform** : la CI épingle `1.15.5`. Mettre à jour cette valeur et
  `required_version` ensemble.
- **Provider AWS** : contrainte `~> 6.74` dans les trois racines Terraform et
  dans le module `app`.
- **Aurora** : la version du moteur est épinglée par `db_engine_version`
  (`17.11` par défaut) dans `infra/modules/app/variables.tf`, et les instances
  ont `auto_minor_version_upgrade = false`. RDS ne monte donc pas les versions
  mineures automatiquement : une mise à jour est un changement explicite de
  `db_engine_version`, revu puis appliqué avec Terraform, suivi d'une
  vérification de `/ready`.
- **Schéma de base** : après une modification de `src/db/schema.ts`, lancer
  `npm run db:generate`, committer `drizzle/`, puis laisser le job
  `Database schema drift` valider l'absence d'écart.
- **Actions GitHub** : les versions majeures sont épinglées (`@v8`, `@v7`,
  `@v4`, `@v3`). Elles doivent rester compatibles avec le runtime Node 24 des
  runners, qui a remplacé Node 20 en 2026. Pour durcir la chaîne
  d'approvisionnement, les épingler par SHA de commit.
- **Action de plan** : le plan `dev` et le plan `prod` passent par l'action
  composite `.github/actions/terraform-plan/action.yml`. Le job
  `Terraform plan (dev)` de `ci.yml` conserve ce nom de check pour la protection
  de `main` ; si l'action change de nom d'artefact ou de rôle, mettre à jour
  `deploy.yml` (`tfplan-prod`) et les variables de dépôt.
- **Checks requis** : si un job de `ci.yml` est renommé, mettre à jour
  `scripts/protect-main.sh` et relancer le script.
- **Alarmes** : renseigner `alarm_emails` dans `infra/live/<env>/<env>.tfvars`,
  appliquer, puis confirmer l'abonnement reçu par email.

## Limites connues

- HTTP uniquement : pas de TLS, de nom de domaine personnalisé ni de WAF.
- Un seul NAT gateway pour les deux zones de disponibilité. Les tâches sont
  réparties sur deux zones, mais la sortie internet n'est pas redondante.
- La base de test désactive la protection contre la suppression
  (`db_deletion_protection = false`) et le snapshot final
  (`db_skip_final_snapshot = true`), avec des clés AWS-managed et 7 jours de
  sauvegardes. Une vraie production utiliserait une CMK, la protection contre la
  suppression, un snapshot final et une rétention plus longue.
- Pas d'endpoint read-only sur le proxy : le reader de `prod` sert au failover,
  pas au read scaling.
- Le premier apply de chaque environnement est manuel, car les rôles OIDC sont
  créés par le stack applicatif. Ensuite, la CI prend le relais : pour `dev`,
  `infra-dev` calcule et applique le plan sur `main` ; pour `prod`, le job
  protégé applique le plan revu du tag après approbation.
- L'artefact `tfplan-<env>` est conservé 7 jours et peut contenir des valeurs
  sensibles en clair. Il reste dans le dépôt privé ; au-delà de la rétention, un
  nouveau plan est nécessaire. En `prod`, ce nouveau plan exige aussi une
  nouvelle approbation.
- Les emails d'alarme ne sont pas configurés. Les alarmes restent actives pour
  CodeDeploy, mais aucune notification n'est envoyée.
- Le plan `dev` n'utilise plus l'environnement GitHub, mais le rôle `gha-plan`
  de `dev` reste assumable par tout sujet `pull_request`, y compris une pull
  request de fork dès qu'un mainteneur approuve l'exécution de son workflow. Le
  rôle est limité à la lecture du state `dev` et à l'écriture/suppression du
  verrou `dev` ; `prod` n'est pas affecté. La condition du job réduit
  l'exposition, mais la frontière de sécurité est la confiance IAM, qui ne
  distingue pas une PR de fork d'une PR de branche.
- Un seul compte AWS pour `dev` et `prod`. L'isolation repose sur IAM et les
  environnements GitHub, pas sur des comptes séparés.
- Pas de signature d'image (cosign) : la provenance est attachée à l'image par
  BuildKit et le SBOM est produit comme artefact. Les attestations GitHub
  (`actions/attest-build-provenance`) ne sont disponibles que pour un dépôt
  public ; l'étape est donc conditionnelle.
- Pas d'ECS Exec ni d'accès SSH. Le diagnostic passe par les logs CloudWatch.
- Le state du bootstrap est local et n'est pas versionné. Il doit être sauvegardé
  séparément.
