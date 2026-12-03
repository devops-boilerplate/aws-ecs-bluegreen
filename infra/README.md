# Infrastructure Terraform

L'infrastructure de `aws-ecs-bluegreen` est décrite avec Terraform dans ce
répertoire. Elle crée un environnement complet et isolé par valeur de
`environment` : réseau, ALB, ECR, ECS Fargate, Aurora PostgreSQL Serverless v2,
RDS Proxy, CodeDeploy, IAM et monitoring.

## Arborescence

```text
infra/
├── bootstrap/            # bucket de state S3 + provider OIDC GitHub
│   ├── main.tf
│   ├── outputs.tf
│   ├── variables.tf
│   └── versions.tf
├── modules/app/          # module applicatif réutilisable
│   ├── alb.tf            # ALB, deux target groups, listeners prod/test, logs
│   ├── codedeploy.tf     # application et deployment group blue/green
│   ├── db.tf             # Aurora, RDS Proxy, tâche de migration, alarmes DB
│   ├── ecr.tf            # dépôt immuable, scan, cycle de vie
│   ├── ecs.tf            # cluster, task definition, service, autoscaling
│   ├── iam.tf            # rôles ECS, CodeDeploy, GitHub Actions
│   ├── main.tf           # données et locals partagés
│   ├── monitoring.tf     # SNS, alarmes, dashboard
│   ├── network.tf        # VPC, subnets, NAT, routes, security groups
│   ├── outputs.tf
│   └── variables.tf
└── live/
    ├── dev/
    │   ├── main.tf
    │   ├── outputs.tf
    │   ├── providers.tf
    │   ├── variables.tf
    │   ├── versions.tf
    │   └── dev.tfvars
    └── prod/
        └── ... (même structure, prod.tfvars)
```

## Prérequis

- Terraform `>= 1.10` (le code utilise le verrouillage natif S3
  `use_lockfile = true`).
- AWS CLI authentifié sur le compte `682227955413`, région `eu-north-1`.
- Profil local utilisé dans les exemples : `dev-admin`
  (`aws sso login --profile dev-admin`).
- `jq` pour les scripts d'exploitation.

## Bootstrap

Le bootstrap crée deux ressources account-wide :

- le bucket S3 `aws-ecs-bluegreen-tfstate-682227955413`, versionné, chiffré,
  avec accès public bloqué et un verrou de state natif ;
- le fournisseur OIDC `token.actions.githubusercontent.com`.

```bash
cd infra/bootstrap
terraform init
terraform plan -out=bootstrap.tfplan
terraform apply bootstrap.tfplan
```

Le state du bootstrap est **local** (`infra/bootstrap/terraform.tfstate`). Il
n'est pas versionné. Sauvegarder ce fichier après l'application.

Le nom du bucket est dérivé du compte AWS. Si le nom est déjà pris, passer
`-var state_bucket_name=<nom>` et reporter ce nom dans les backends des
environnements.

## Environnements

Les environnements `dev` et `prod` utilisent le même module avec des paramètres
différents et deux clés de state distinctes :

| | `dev` | `prod` |
| --- | --- | --- |
| State S3 | `live/dev/terraform.tfstate` | `live/prod/terraform.tfstate` |
| Tâches | 1 à 2 | 2 à 6 |
| CodeDeploy | `ECSAllAtOnce` | `ECSCanary10Percent5Minutes` |
| Rétention blue | 0 minute | 15 minutes |
| Logs | 30 jours | 90 jours |
| Protection ALB | non | oui |
| Suppression ECR avec images | autorisée | refusée |
| Instances Aurora | 1 writer | writer + reader |
| Capacité Aurora | 0,5 à 2 ACU | 0,5 à 4 ACU |
| RDS Proxy | oui, `IAM_AUTH` | oui, `IAM_AUTH` |

Les backends S3 sont écrits en dur dans `infra/live/<env>/versions.tf` :

```hcl
backend "s3" {
  bucket       = "aws-ecs-bluegreen-tfstate-682227955413"
  key          = "live/dev/terraform.tfstate"
  region       = "eu-north-1"
  encrypt      = true
  use_lockfile = true
}
```

Si le compte ou le bucket change, mettre à jour les deux fichiers `versions.tf`.

## Bootstrap d'un environnement et activation de la CI

L'ordre est important : **apply → setup script → tag** (ou fusion sur `main`
pour `dev`). Le premier apply crée les rôles OIDC que la CI assume ensuite,
ainsi que les sorties Aurora, proxy et migration que le script publie.

1. appliquer l'environnement en local ;
2. lancer `scripts/setup-github-env.sh <env>` pour créer l'environnement GitHub,
   les 14 variables d'environnement et les variables de dépôt ;
3. laisser la CI prendre le relais : fusion sur `main` pour `dev`, tag
   `vX.Y.Z` pour `prod`.

```bash
cd infra/live/dev

terraform init
terraform fmt -check -recursive ../..
terraform validate

terraform plan -var-file=dev.tfvars -out=dev.tfplan
terraform apply dev.tfplan

cd ../../..
AWS_PROFILE=dev-admin ./scripts/setup-github-env.sh dev
```

Pour `prod`, remplacer `dev` par `prod` et `dev.tfvars` par `prod.tfvars`, puis
pousser un tag après le setup :

```bash
cd infra/live/prod
terraform init
terraform plan -var-file=prod.tfvars -out=prod.tfplan
terraform apply prod.tfplan
cd ../../..

AWS_PROFILE=dev-admin ./scripts/setup-github-env.sh prod

git tag -a v2.2.0 -m "v2.2.0"
git push origin v2.2.0
```

Après le premier apply, la CI prend le relais. Sur `main`, elle applique `dev`,
exécute la migration, puis déploie. Sur un tag, elle produit le plan prod,
attend l'approbation de l'environnement GitHub `prod`, applique ce plan exact,
exécute la migration, puis déploie en canary. Le premier apply reste manuel,
car les rôles OIDC n'existent pas avant lui.

Commandes utiles ensuite :

```bash
cd infra/live/dev
terraform output
terraform state list
```

La CI exécute les mêmes contrôles avec Terraform `1.15.5`. En local, une version
plus récente conforme à `required_version` fonctionne.

## Verrouillage du state

Le backend S3 utilise `use_lockfile = true` : Terraform écrit un objet de verrou
à côté du state, sans table DynamoDB. En cas de verrou orphelin après un arrêt
brutal :

```bash
terraform force-unlock <lock-id>
```

Vérifier qu'aucun autre processus ne travaille sur le même state avant de forcer
le déverrouillage.

## Variables du module

Les variables sont définies dans `infra/modules/app/variables.tf`.

| Variable | Rôle | Défaut |
| --- | --- | --- |
| `app_name` | préfixe de toutes les ressources | requis |
| `environment` | `dev` ou `prod` | requis |
| `state_bucket_name` | bucket de state, pour cadrer le rôle Terraform | requis |
| `vpc_cidr` | CIDR du VPC | `10.0.0.0/16` |
| `container_port` | port du conteneur | `8080` |
| `task_cpu` / `task_memory` | dimensionnement Fargate | `256` / `512` |
| `desired_count` | tâches au premier apply | `1` |
| `min_count` / `max_count` | bornes de l'autoscaling | `1` / `2` |
| `image_tag` | image de bootstrap avant le premier déploiement | `bootstrap` |
| `log_retention_days` | rétention CloudWatch Logs | `30` |
| `deployment_config_name` | configuration CodeDeploy ECS | `ECSAllAtOnce` |
| `blue_termination_wait_minutes` | délai avant suppression de l'ancien task set | `0` |
| `enable_deletion_protection` | protection de l'ALB | `false` |
| `ecr_force_delete` | suppression de l'ECR avec images | `false` |
| `db_engine_version` | version d'Aurora PostgreSQL | `17.11` |
| `db_min_acu` / `db_max_acu` | capacité Serverless v2 | `0.5` / `2` |
| `db_instance_count` | nombre d'instances Aurora | `1` |
| `db_backup_retention_days` | rétention des sauvegardes | `7` |
| `db_deletion_protection` | protection contre la suppression du cluster | `false` |
| `db_skip_final_snapshot` | snapshot final à la suppression | `true` |
| `db_name` | nom de la base applicative | `app` |
| `db_master_username` | utilisateur master Aurora | `appadmin` |
| `db_app_username` | rôle applicatif en IAM auth | `app` |
| `db_port` | port PostgreSQL | `5432` |
| `alarm_emails` | abonnements email SNS | `[]` |
| `alarm_5xx_threshold` | seuil 5xx par minute | `5` |
| `alarm_latency_p95_seconds` | seuil p95 | `1` |
| `github_oidc_provider_arn` | provider OIDC créé par le bootstrap | requis |
| `github_subject_claims` | sujets OIDC autorisés pour les rôles CI | requis |
| `github_plan_subject_claims` | sujets OIDC autorisés pour le rôle de plan read-only | requis |
| `tags` | tags supplémentaires | `{}` |

Les fichiers `dev.tfvars` et `prod.tfvars` ne contiennent que `aws_region` et
`alarm_emails`. Les paramètres propres à l'environnement sont dans
`infra/live/<env>/main.tf`.

## Sorties

Chaque environnement expose les sorties du module, notamment :

- `aws_region`, `alb_name`, `alb_dns_name` ;
- `ecr_repository_name`, `ecs_cluster_name`, `ecs_service_name` ;
- `task_definition_family`, `codedeploy_application`,
  `codedeploy_deployment_group` ;
- `github_app_role_arn`, `github_terraform_role_arn`, `github_plan_role_arn` ;
- `container_name`, `container_port` ;
- `db_cluster_identifier`, `db_cluster_endpoint`, `db_reader_endpoint`,
  `db_port`, `db_name` ;
- `db_master_secret_arn`, `db_security_group_id`, `db_resource_id` ;
- `db_proxy_endpoint` ;
- `db_migration_task_definition_family`, `db_migration_security_group_id`,
  `db_migration_log_group`.

`scripts/setup-github-env.sh` publie `db_migration_task_definition_family` et
`db_migration_security_group_id` dans les variables GitHub
`DB_MIGRATION_TASK_DEFINITION` et `DB_MIGRATION_SECURITY_GROUP`.

Exemple :

```bash
terraform output -raw alb_dns_name
```

## IAM

Chaque environnement crée :

- `aws-ecs-bluegreen-<env>-ecs-execution` : récupération de l'image et
  écriture des logs ;
- `aws-ecs-bluegreen-<env>-ecs-task` : rôle applicatif avec `rds-db:connect`
  sur le proxy pour l'utilisateur `app` ;
- `aws-ecs-bluegreen-<env>-codedeploy` : rôle de service CodeDeploy ;
- `aws-ecs-bluegreen-<env>-db-proxy` : rôle du RDS Proxy, avec
  `rds-db:connect` sur le cluster pour `app` ;
- `aws-ecs-bluegreen-<env>-migrate-execution` : récupération de l'image,
  écriture des logs et lecture du secret master ;
- `aws-ecs-bluegreen-<env>-migrate-task` : rôle de la tâche de migration,
  volontairement vide ;
- `aws-ecs-bluegreen-<env>-gha-app` : rôle GitHub Actions de déploiement ;
- `aws-ecs-bluegreen-<env>-gha-terraform` : rôle GitHub Actions Terraform ;
- `aws-ecs-bluegreen-<env>-gha-plan` : rôle GitHub Actions de plan read-only.

Le rôle Terraform peut gérer les ressources régionales nécessaires, le state de
son environnement et les rôles IAM préfixés par
`aws-ecs-bluegreen-<env>-`. Il ne peut pas modifier les rôles de l'autre
environnement.

Le rôle de plan peut uniquement lire le state et les métadonnées du bucket,
écrire et supprimer l'objet de verrou `terraform.tfstate.tflock`, et appeler les
API de description en lecture seule. Il ne peut pas modifier l'infrastructure.

Le rôle GitHub de déploiement ne peut transmettre que les rôles d'exécution et
de tâche de l'application et de la migration à `ecs-tasks.amazonaws.com`.

## Aurora, RDS Proxy et migrations

### Cluster Aurora

- Moteur `aurora-postgresql` en mode `provisioned` avec Serverless v2, version
  épinglée par `db_engine_version` (`17.11` par défaut). Les instances ont
  `auto_minor_version_upgrade = false` : une montée de version est un
  changement explicite de `db_engine_version`, appliqué avec Terraform puis
  vérifié via `/ready`.
- `dev` : un writer, 0,5 à 2 ACU. `prod` : un writer et un reader, 0,5 à 4 ACU.
  Les instances sont réparties sur deux zones et `promotion_tier` suit l'index.
- Base `app`, utilisateur master `appadmin`. Le mot de passe master est géré par
  RDS (`manage_master_user_password = true`) et stocké dans un secret
  Secrets Manager créé par le service. Terraform n'écrit aucun mot de passe.
- Stockage chiffré avec une clé AWS-managed, sauvegardes 7 jours, copie des
  tags, logs PostgreSQL exportés dans CloudWatch.
- Performance Insights activé avec 7 jours de rétention ; instances non
  publiques.
- Groupe de paramètres `aurora-postgresql17` avec `rds.force_ssl = 1`.
- Pour le test : `db_deletion_protection = false` et
  `db_skip_final_snapshot = true` dans les deux environnements.

### RDS Proxy

- Proxy `<app>-<env>` dans les sous-réseaux privés, `engine_family =
  POSTGRESQL`, `default_auth_scheme = IAM_AUTH`, `require_tls = true`.
- Target group par défaut avec 100 % de connexions maximum, 50 % de connexions
  inactives et un borrow timeout de 120 secondes.
- Le rôle `<app>-<env>-db-proxy` porte `rds-db:connect` sur la ressource du
  cluster pour l'utilisateur `app`. Le task role de l'application porte
  `rds-db:connect` sur la ressource du proxy pour le même utilisateur.
- L'application utilise l'endpoint du proxy ; elle ne connaît jamais l'endpoint
  du writer. Le proxy route vers le writer et survit au failover.
- Aucun endpoint read-only : le reader de `prod` sert au failover, pas au read
  scaling.

### Chaîne de security groups

```text
ALB SG --8080--> ecs_tasks SG --5432--> proxy SG --5432--> db SG
migrate SG --5432--> db SG
migrate SG --443/53--> internet (Secrets Manager, DNS)
ecs_tasks SG --443/53--> internet (AWS APIs, DNS)
```

- `db SG` n'accepte PostgreSQL que depuis `proxy SG` et `migrate SG`.
- `proxy SG` n'accepte PostgreSQL que depuis `ecs_tasks SG`, et ne sort que
  vers `db SG`.
- `migrate SG` n'est attaché qu'à la tâche one-off de migration.

### Tâche de migration

Le module crée une task definition `<app>-<env>-migrate`, avec la même image que
l'application et la commande `node dist/db/migrate.js` :

- elle se connecte directement au writer Aurora, avec `migrate SG` ;
- `MIGRATION_DB_USER` et `MIGRATION_DB_PASSWORD` viennent du secret master
  RDS-managed ; le rôle d'exécution de migration peut le lire ;
- `ENSURE_APP_ROLE=true` crée le rôle `app`, accorde `rds_iam`, `CONNECT`,
  `USAGE` sur le schéma, les droits DML sur les tables et `USAGE, SELECT` sur
  les séquences ;
- `pg_advisory_lock` sérialise deux migrations concurrentes ;
- les logs partent dans `/ecs/<app>-<env>-migrate`.

La task definition initiale pointe vers l'image `:<image_tag>` (par défaut
`bootstrap`). `deploy-env.yml` la récupère, remplace l'image par le digest
déployé, enregistre une révision, lance `ecs:run-task`, attend l'arrêt et exige
un code de sortie nul avant de toucher à la task definition applicative.

## CodeDeploy et ECS

- Le service ECS est créé avec `deployment_controller = CODE_DEPLOY`.
- Le listener de production (port 80) et le listener de test (port 8080)
  pointent initialement vers le target group `blue`.
- Les target groups `blue` et `green` sondent `/ready` (timeout 10 s,
  intervalle 30 s, 2 succès / 3 échecs, matcher 200) : CodeDeploy ne bascule le
  trafic que vers une cible capable d'atteindre Aurora via le proxy. Le health
  check du conteneur ECS reste `/health` (liveness).
- Transition d'un stack existant : ce dépôt est greenfield. Sur une application
  déjà live dont les target groups sondent encore `/health`, conserver l'ancien
  chemin jusqu'à ce qu'un task set `/ready`-capable soit sain, puis basculer les
  deux target groups (ou déployer l'application d'abord).
- CodeDeploy utilise la paire `blue`/`green`. Il bascule d'abord le listener de
  test vers le target group de remplacement, puis le listener de production.
  Les deux listeners doivent pointer vers le target group primaire au début du
  déploiement. Si le listener de test est ajouté à un environnement existant,
  aligner son action par défaut sur celle du listener de production avant de
  déployer.
- Terraform ignore `default_action` sur les deux listeners : CodeDeploy en est
  propriétaire après le premier déploiement.
- Terraform ignore `task_definition`, `desired_count` et `load_balancer` sur le
  service : CodeDeploy et l'autoscaling en sont propriétaires après le premier
  apply.
- La task definition initiale utilise l'image `:<image_tag>`, par défaut
  `bootstrap`. Au premier déploiement, `deploy-env.yml` crée l'alias ECR
  `bootstrap` vers l'image publiée s'il manque, après la migration, sans jamais
  le réécrire : le task set blue initial peut donc devenir sain avec `/ready`
  avant que CodeDeploy ne le remplace. Sur un premier déploiement greenfield, le
  task set blue initial attend la fin de la migration avant de pouvoir tirer
  `:bootstrap` ; l'ALB peut donc renvoyer 503 pendant cette fenêtre, attendue et
  bornée par la durée de la migration. Si l'alias existe déjà, il est conservé
  (tag immuable).
- Le premier déploiement enregistre une révision avec l'image réelle par digest.
- Le deployment group bascule le trafic automatiquement dès que le task set de
  remplacement est sain. Un échec ou une alarme déclenche le rollback. Pour
  imposer une validation manuelle, utiliser `action_on_timeout =
  "STOP_DEPLOYMENT"` et appeler `aws deploy continue-deployment`.

## Monitoring

Chaque environnement crée :

- un sujet SNS `<app>-<env>-alarms` ;
- cinq alarmes ALB/target groups : 5xx ALB, 5xx cible, latence p95, unhealthy
  blue, unhealthy green ;
- une alarme CPU sur le service ECS ;
- trois alarmes par instance Aurora (`CPUUtilization`, `ACUUtilization` et
  `DatabaseConnections`), soit trois en `dev` et six en `prod` ;
- une alarme cluster `VolumeBytesUsed` ;
- trois alarmes proxy : `ClientConnections` et `DatabaseConnections` sur une
  période de 60 secondes, et `DatabaseConnectionsBorrowLatency` sur 300 secondes
  (seuil 1 seconde) ;
- deux dashboards : `<app>-<env>-overview` et `<app>-<env>-db`.

Les cinq alarmes ALB/target groups sont branchées au deployment group
CodeDeploy. Les alarmes Aurora et proxy publient sur le même sujet SNS mais ne
déclenchent pas de rollback CodeDeploy. Pour recevoir les notifications,
renseigner `alarm_emails` puis appliquer :

```hcl
alarm_emails = ["ops@example.com"]
```

L'abonnement doit être confirmé par email avant de recevoir les notifications.

## Restart drill et failover

En `dev`, le cluster n'a qu'un writer : le drill redémarre l'instance, il ne
démontre pas un failover de zone de disponibilité. Le proxy réachemine les
nouvelles connexions ; `/health` reste disponible et `/ready` peut renvoyer
`503` pendant la reprise.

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
passe, sans redéploiement. En `prod`, le writer est `<app>-<env>-1` et le reader
`<app>-<env>-2` : le failover promeut le reader.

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

Attendu : `/ready` revient à `ready` après la promotion du reader et le smoke
test passe, sans redéploiement. Si la reprise dépasse quelques minutes, consulter
`aws rds describe-events`, la cible du proxy
(`aws rds describe-db-proxy-targets --db-proxy-name <app>-<env>`) et les logs de
l'application avant toute autre action.

## Destruction

Les deux environnements de test sont configurés avec
`db_deletion_protection = false` et `db_skip_final_snapshot = true`. Le cluster
Aurora est donc détruit sans snapshot final. Un `terraform destroy` supprime,
dans l'ordre des dépendances :

- le service ECS et désenregistre les task definitions applicative et
  `db-migrate` ;
- l'application CodeDeploy et le deployment group ;
- la cible, le target group par défaut et le RDS Proxy ;
- les instances Aurora, le cluster, le groupe de paramètres et le DB subnet
  group ;
- les security groups, les rôles IAM et les logs CloudWatch.

### `dev`

```bash
cd infra/live/dev
terraform destroy -var-file=dev.tfvars
```

`ecr_force_delete = true` pour `dev`, le dépôt ECR peut donc être supprimé avec
ses images. La suppression du service ECS, du proxy et du deployment group peut
prendre plusieurs minutes.

### `prod`

La protection de l'ALB et du dépôt ECR empêche une destruction directe. Pour
détruire volontairement `prod` :

1. Dans `infra/live/prod/main.tf`, passer temporairement
   `enable_deletion_protection = false` et, si les images doivent être perdues,
   `ecr_force_delete = true`.
2. Appliquer la configuration pour mettre à jour les ressources :

   ```bash
   terraform apply -var-file=prod.tfvars
   ```

3. Détruire :

   ```bash
   terraform destroy -var-file=prod.tfvars
   ```

4. Remettre les valeurs de production si l'environnement est recréé.

Le secret master est géré par RDS et suit le cycle de vie du cluster. Après la
destruction, vérifier qu'aucun secret `rds!` ne subsiste :

```bash
aws secretsmanager list-secrets --include-planned-deletion \
  --query "SecretList[?starts_with(Name, 'rds!')].[Name,DeletedDate]" \
  --output table
```

Supprimer un éventuel secret orphelin avec
`aws secretsmanager delete-secret --secret-id <arn> --force-delete-without-recovery`,
après avoir confirmé qu'il appartenait bien au cluster détruit.

Ne pas détruire `infra/bootstrap` sans avoir supprimé les environnements : le
bucket contient leur state. La suppression d'un bucket versionné exige de
supprimer toutes les versions des objets. Le bucket de state et le fournisseur
OIDC GitHub sont conservés après la destruction des environnements de test.

Un `destroy` complet de `infra/bootstrap` supprime aussi les rôles OIDC ; il faut
alors refaire le premier apply local, puis `scripts/setup-github-env.sh <env>`,
avant de réutiliser la CI.

## Dépannage

| Symptôme | Action |
| --- | --- |
| `Error: Failed to get existing workspaces` | vérifier les credentials AWS et le nom du bucket dans `versions.tf` |
| `Error acquiring the state lock` | vérifier les jobs en cours, puis `terraform force-unlock` |
| `BucketAlreadyExists` au bootstrap | changer `state_bucket_name` et reporter le nom dans les backends |
| `DeleteConflict` sur l'ALB | désactiver `enable_deletion_protection` et appliquer avant la destruction |
| `RepositoryNotEmptyException` | vider l'ECR ou passer `ecr_force_delete = true` |
| `InvalidParameterException` sur CodeDeploy | vérifier que les deux target groups existent et que les listeners 80 et 8080 pointent vers le target group primaire |
| Les tâches ne démarrent pas | vérifier les subnets privés, le NAT gateway, le rôle d'exécution et les logs CloudWatch |
| `db-migrate` sort avec un code non nul | lire `/ecs/<app>-<env>-migrate`, vérifier le secret master, `migrate SG` et la connectivité au writer |
| `/ready` renvoie 503 | vérifier `/health`, les logs de l'app, la cible du proxy et `rds-db:connect` sur le proxy et le cluster |
| `Database schema drift` en échec | lancer `npm run db:generate`, committer `drizzle/` et relancer la CI |
| Le failover ne rend pas `/ready` | consulter `aws rds describe-events` et `aws rds describe-db-proxy-targets` |

## Coûts

Les principaux postes sont le NAT gateway, l'ALB, les tâches Fargate, Aurora
Serverless v2 (0,5 ACU minimum par instance), le RDS Proxy, le stockage ECR et
les logs CloudWatch. `dev` et `prod` sont deux stacks distinctes : détruire
`dev` lorsqu'il n'est pas utilisé réduit la facture, au prix d'une recréation
complète et d'un nouveau premier déploiement.

Coût estimé de l'ensemble : environ 150-170 $/mois tant que `dev` et `prod`
tournent.
