# CI/CD production : plan revu, gate unique, apply exact

- **Date** : 2026-11-29
- **Statut** : approuvé le 2026-11-29
- **Portée** : pipeline de déploiement de la production du dépôt
  `aws-ecs-bluegreen`
- **Décision** : approche A, « plan pré-approuvé + gate unique »

## Intention

Faire gérer la production par la CI de bout en bout, avec les garanties
attendues d'un pipeline sérieux :

- un plan Terraform est produit et visible **avant** l'approbation ;
- l'approbation est **unique** par release ;
- le plan appliqué est **exactement** celui qui a été revu ;
- le job de plan ne peut pas modifier l'infrastructure ;
- le déploiement applicatif (build, ECR, CodeDeploy, smoke test) reste
  inchangé et suit l'apply dans le même job protégé.

Aujourd'hui, le déploiement applicatif prod est déjà dans la CI
(`deploy-prod` sur tag). Ce qui manque, c'est l'apply Terraform prod dans
la CI, avec un plan revu avant approbation.

## État actuel

- `deploy.yml`
  - push sur `main` : CI → `infra-dev` (Terraform apply dev) → `deploy-dev` ;
  - tag `vX.Y.Z` : CI → `verify-tag` → `deploy-prod` (`deploy-env.yml`).
- `infra.yml` : workflow réutilisable, plan + apply dans le même job,
  assume `TERRAFORM_ROLE_ARN` de l'environnement.
- `deploy-env.yml` : workflow réutilisable, `environment: <env>`, build
  ARM64, ECR, CodeDeploy, smoke test.
- `ci.yml` : contrôles PR + `Terraform plan (dev)` avec l'environnement
  `dev` et le rôle Terraform d'écriture.
- `iam.tf` : rôles `gha-app` et `gha-terraform` par environnement. Le rôle
  Terraform prod n'est assumable que via le sujet
  `environment:prod`, donc tout job qui l'utilise déclenche l'approbation.
- Environnement `prod` : reviewer obligatoire (`ebouther`,
  `prevent_self_review: false`), branches `main` + tags `v*`.
- `main` : 10 checks requis, dont `Terraform plan (dev)`. Le nom du check
  est celui du job dans `ci.yml`.
- Le premier apply de chaque environnement est manuel : le rôle OIDC que
  la CI assume est créé par cet apply (chicken-and-egg).
- Les tags `v*` sont immuables (ruleset `release-tags`).

## Objectifs

1. Ajouter un job `plan prod` déclenché **uniquement par un tag**, sans
   approbation, avec un rôle read-only, qui publie le plan + un artefact
   `tfplan`.
2. Ajouter un job `deploy-prod` **unique et protégé** par l'environnement
   `prod`, qui construit d'abord l'image, puis télécharge ce plan,
   l'applique, et déploie l'application.
3. Faire produire le plan de PR `dev` avec le rôle read-only, sans
   approbation, en conservant le nom du check requis.
4. Garder le pipeline dev actuel (apply + deploy sur `main`).
5. Documenter le bootstrap manuel restant et le fonctionnement du plan.

## Non-objectifs

- Ajouter un environnement `stage`.
- Déplacer les rôles OIDC dans `infra/bootstrap` (travail futur).
- Changer le runtime, le Dockerfile, la stratégie CodeDeploy ou le DNS.
- Supprimer le workflow `infra.yml` ou son dispatch manuel.
- Gérer plusieurs comptes AWS ou plusieurs régions.
- Planifier la production sur les pull requests.

## Anti-objectifs

- Deux approbations pour une seule release.
- Approuver sans avoir vu le plan.
- Appliquer un plan différent de celui qui a été revu.
- Donner au job de plan des permissions d'écriture sur l'infrastructure.
- Donner à une pull request un accès en lecture au state de production.
- Stocker des credentials AWS statiques.
- Rendre le déploiement prod manuel en dehors du bootstrap initial.

## Contraintes

- GitHub demande **une approbation par job** qui référence un
  environnement protégé. Deux jobs avec `environment: prod` = deux
  approbations.
- Le rôle Terraform d'écriture n'est assumable que via
  `environment:prod`. Un job de plan qui l'utilise déclenche donc
  l'approbation avant de produire le plan.
- Un job qui appelle un workflow réutilisable expose un check nommé
  `<job appelant> / <job appelé>`. Passer `Terraform plan (dev)` dans un
  workflow réutilisable renommerait le check et casserait la protection
  de `main`.
- Le backend S3 utilise `use_lockfile = true` : un plan acquiert le verrou
  `live/<env>/terraform.tfstate.tflock`. Le rôle de plan doit pouvoir
  écrire/supprimer **ce seul objet**, pas le state.
- Le premier apply reste manuel : les rôles OIDC sont créés par le stack
  applicatif.
- Les tags `v*` sont immuables : un plan obsolète ne se corrige pas en
  déplaçant le tag, il faut un nouveau tag patch.

## Approches considérées

### A. Plan pré-approuvé + gate unique (retenue)

- Job `plan prod` sans environnement, rôle read-only, artefact `tfplan`,
  déclenché uniquement par un tag.
- Job unique `deploy-prod` avec `environment: prod` : build + scan, puis
  apply du plan exact, puis déploiement applicatif.
- Plan de PR `dev` avec le rôle read-only.

**Avantages** : une approbation, plan visible avant, plan exact appliqué,
moindre privilège, aucun accès au state prod depuis une PR, trail d'audit
complet.

**Coût** : nouveau rôle IAM `gha-plan`, variables
`TERRAFORM_PLAN_ROLE_ARN_DEV/PROD`, extension de `deploy-env.yml`, action
composite `terraform-plan`, docs.

### B. Deux jobs protégés

- `infra-prod` (`environment: prod`) puis `deploy-prod`
  (`environment: prod`).

**Avantages** : peu de changements, réutilise l'existant.

**Inconvénients** : deux approbations ; le reviewer approuve avant que le
plan soit exécuté ; pas d'artefact de plan exact.

### C. Plan en PR, apply au tag

- PR : plan dev read-only, éventuellement plan prod read-only.
- Tag : `infra-prod` (plan frais + apply) puis `deploy-prod`, deux gates.

**Avantages** : plan revu en PR.

**Inconvénients** : plan potentiellement obsolète au tag ; deux
approbations ; accès au state prod depuis les PR.

### Décision

Approche A. C'est la seule qui combine les cinq garanties : plan avant
approbation, une seule approbation, plan exact appliqué, moindre
privilège, state prod inaccessible depuis une PR.

## Conception détaillée

### Flux cible

```mermaid
flowchart LR
  PR[Pull request] --> CIPlan[CI + plan dev read-only]
  CIPlan --> Merge[Merge sur main]
  Merge --> DevApply[Terraform apply dev]
  DevApply --> DevDeploy[Deploy dev]
  Tag[Tag vX.Y.Z] --> CI[CI]
  CI --> Verify[Verify tag]
  Verify --> PlanProd[Terraform plan prod read-only]
  PlanProd --> Artifact[Artefact tfplan + résumé]
  Artifact --> Approval{Approbation prod}
  Approval --> Build[Build + scan + push de l'image]
  Build --> Apply[Apply du plan exact]
  Apply --> Deploy[CodeDeploy + smoke test]
```

### Rôle IAM de plan

Nouveau rôle par environnement : `<prefix>-gha-plan`.

**Trust** : nouveau variable `github_plan_subject_claims`.

- `dev` : `${prefix}:pull_request`
- `prod` : `${prefix}:ref:refs/tags/v*`

Le rôle prod n'est **jamais** assumable par une pull request ni par un
job d'environnement. Le rôle n'est jamais assumable via `environment:*`.
Il ne peut donc pas être utilisé par le job protégé, et inversement.

**Politique** (read-only + verrou) :

- `s3:GetBucketLocation`, `s3:GetBucketVersioning`, `s3:ListBucket` sur le
  bucket de state ;
- `s3:GetObject` sur `live/<env>/*` (state et verrou en lecture) ;
- `s3:PutObject`, `s3:DeleteObject` sur
  `live/<env>/terraform.tfstate.tflock` uniquement ;
- la liste `ReadOnlyDescribe` existante (EC2, ECR, ECS, ELB, IAM,
  CloudWatch, Logs, SNS, CodeDeploy, Application Auto Scaling) ;
- `sts:GetCallerIdentity`.

La liste `ReadOnlyDescribe` est extraite dans un local partagé pour être
utilisée par `gha-terraform` et `gha-plan`, sans duplication.

**Sorties** : `github_plan_role_arn` (module + racines live).

### Action composite `terraform-plan`

Chemin : `.github/actions/terraform-plan/action.yml`.

Une action composite plutôt qu'un workflow réutilisable, pour que le job
`Terraform plan (dev)` de `ci.yml` garde exactement le même nom de check.

Entrées :

- `environment` (`dev`/`prod`) ;
- `role_arn` (ARN du rôle de plan, passé par l'appelant) ;
- `aws_region` ;
- `required` (`"true"`/`"false"`, défaut `"false"`).

Comportement :

1. Si `role_arn` est vide :
   - `required: true` → échec avec un message expliquant le bootstrap ;
   - `required: false` → notice et arrêt propre (`planned=false`).
2. Configure AWS credentials (OIDC, `role_arn`).
3. Installe Terraform 1.15.5.
4. `terraform init` dans `infra/live/<env>`.
5. `terraform plan -input=false -no-color -lock-timeout=5m
   -var-file=<env>.tfvars -out=tfplan`, sortie dans `plan.txt`.
6. Publie `plan.txt` dans `$GITHUB_STEP_SUMMARY`.
7. Upload de l'artefact `tfplan-<env>` contenant `tfplan` et `plan.txt`,
   **rétention 7 jours**.

Sortie : `planned`.

L'action ne définit aucun `environment` : aucune approbation.

### Extension de `deploy-env.yml`

Nouvelles entrées :

- `terraform_apply` (booléen, défaut `false`) ;
- `terraform_plan_artifact` (string, défaut vide).

Le job `deploy` garde `environment: ${{ inputs.environment }}` :
l'approbation unique couvre le build, l'apply et le déploiement.

Ordre des étapes dans le job :

1. Checkout.
2. Rôle applicatif (`vars.AWS_ROLE_ARN`), login ECR, build ARM64, scan
   Trivy, SBOM, attestation. **Un échec ici arrête le job avant tout
   changement d'infrastructure.**
3. Si `terraform_apply` :
   - télécharge l'artefact `tfplan-<env>` dans `infra/live/<env>` ;
   - bascule sur `vars.TERRAFORM_ROLE_ARN` ;
   - `terraform init` puis
     `terraform apply -input=false -no-color -lock-timeout=5m tfplan` ;
   - rebascule sur `vars.AWS_ROLE_ARN`.
4. Télécharge la task definition, enregistre la révision, crée le
   déploiement CodeDeploy, smoke test.

Pour `dev`, `terraform_apply` reste `false` : `infra-dev` a déjà appliqué.

### `deploy.yml`

Sur tag `v*` :

```yaml
plan-prod:
  name: Terraform plan (prod)
  needs: [ci, verify-tag]
  if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')
  runs-on: ubuntu-latest
  timeout-minutes: 15
  permissions:
    contents: read
    id-token: write
  steps:
    - uses: actions/checkout@v7
    - uses: ./.github/actions/terraform-plan
      with:
        environment: prod
        role_arn: ${{ vars.TERRAFORM_PLAN_ROLE_ARN_PROD }}
        aws_region: ${{ vars.AWS_REGION }}
        required: "true"

deploy-prod:
  name: Deploy prod
  needs: [ci, verify-tag, plan-prod]
  if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')
  uses: ./.github/workflows/deploy-env.yml
  with:
    environment: prod
    image_tag: ${{ github.ref_name }}
    terraform_apply: true
    terraform_plan_artifact: tfplan-prod
```

Sur `main`, `infra-dev` et `deploy-dev` restent inchangés.

### `ci.yml`

Le job `Terraform plan (dev)` reste un job inline (nom de check
inchangé). Il perd `environment: dev` et appelle l'action composite :

```yaml
terraform-plan:
  name: Terraform plan (dev)
  if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository
  runs-on: ubuntu-latest
  timeout-minutes: 15
  permissions:
    contents: read
    id-token: write
  steps:
    - uses: actions/checkout@v7
    - uses: ./.github/actions/terraform-plan
      with:
        environment: dev
        role_arn: ${{ vars.TERRAFORM_PLAN_ROLE_ARN_DEV }}
        aws_region: ${{ vars.AWS_REGION }}
        required: "false"
```

`required: false` : avant le premier apply, le rôle n'existe pas et le job
se termine proprement avec un notice. Aucun plan prod n'est produit sur
les PR.

### `setup-github-env.sh`

- Lit `github_plan_role_arn` dans les outputs Terraform.
- Écrit des variables **de dépôt** :
  - `TERRAFORM_PLAN_ROLE_ARN_DEV` ou `TERRAFORM_PLAN_ROLE_ARN_PROD` ;
  - `AWS_REGION`, nécessaire aux jobs de plan qui n'ont pas
    d'environnement.
- Échoue clairement si un output est vide.
- Les 12 variables d'environnement existantes ne changent pas.

### Bootstrap et premier apply

Le premier apply de chaque environnement reste manuel :

1. `terraform apply` dev en local.
2. `./scripts/setup-github-env.sh dev`.
3. `terraform apply` prod en local.
4. `./scripts/setup-github-env.sh prod`.
5. Tag → plan prod → approbation → build → apply → deploy.

Après cette séquence, la CI gère l'infrastructure prod à chaque tag. Un
`destroy` complet supprime les rôles OIDC : il faut refaire le premier
apply local. Le déplacement des rôles vers `infra/bootstrap` est un
travail futur qui supprimerait cette exception.

### Expérience d'approbation

1. Le tag pousse le run.
2. `plan-prod` s'exécute sans approbation et publie le plan.
3. `deploy-prod` passe en attente `prod`.
4. Le reviewer ouvre le run, lit le résumé du plan (et peut télécharger
   l'artefact), puis approuve.
5. Le job construit et scanne l'image, applique le plan, déploie, smoke
   test.

Une seule approbation. `prevent_self_review: false` reste en place : le
mainteneur unique peut approuver sa propre release.

### Sécurité

- Le rôle de plan est read-only, à l'exception du verrou de state.
- Le job de plan ne peut pas créer, modifier ou supprimer de ressource.
- Une PR ne peut pas assumer le rôle de plan prod : son trust est limité
  aux tags `v*`. Le state prod n'est donc pas lisible depuis une PR.
- Le rôle de plan dev est assumable par `pull_request` : une PR du dépôt
  peut lire le state dev et supprimer le verrou dev. Risque accepté, dev
  uniquement ; les PR de fork sont exclues.
- L'artefact `tfplan` peut contenir des valeurs sensibles en clair. Il
  reste dans le dépôt privé, accessible aux membres du dépôt, avec une
  rétention de 7 jours. Risque accepté.
- Le rôle d'écriture reste inaccessible sans l'environnement `prod`.
- Les tags `v*` sont immuables et protégés contre la suppression.

### Modes de défaillance

- Plan en échec → pas d'approbation, pas d'apply.
- Build ou scan en échec → le job protégé s'arrête avant l'apply ;
  l'infrastructure est inchangée.
- État modifié entre plan et apply → `terraform apply tfplan` échoue
  proprement (state serial), pas d'apply partiel silencieux.
- Artefact expiré (7 jours) → le téléchargement échoue avec un message
  explicite ; il faut un nouveau plan, donc une nouvelle approbation, ou
  un tag patch.
- Apply en échec → le déploiement applicatif ne démarre pas ; l'ECS reste
  sur la révision précédente.
- Déploiement en échec après apply → rollback CodeDeploy sur alarme ; le
  rollback applicatif manuel reste disponible via `rollback.yml`.
- Retry de `deploy-prod` → GitHub réévalue la protection : une nouvelle
  approbation est demandée. C'est une nouvelle tentative, pas une
  violation du gate unique.
- Tag déjà utilisé → le ruleset l'interdit ; créer un tag patch.

### Coût

Aucune ressource AWS supplémentaire : le rôle de plan est un rôle IAM. Le
coût du test complet reste celui du stack dev + prod (ALB, NAT, Fargate),
de l'ordre de 20 à 25 $/semaine s'il tourne en continu.

## Décisions actées

1. **Artefact `tfplan`** : accepté, rétention 7 jours, dépôt privé.
2. **Plan prod** : uniquement au tag, jamais sur PR. Rôle de plan prod
   limité à `ref:refs/tags/v*`. Le plan dev reste sur PR.
3. **Rôles OIDC dans `infra/bootstrap`** : plus tard, chantier séparé. Le
   bootstrap manuel reste documenté.
4. **`infra.yml` avec `prod`/`apply`** : conservé comme break-glass
   documenté, avec l'approbation `prod`.
5. **`prevent_self_review`** : reste `false` sur `prod` (mainteneur
   unique).
6. **Ordre du job protégé** : build + scan + push avant l'apply.
7. **Retry** : nouvelle approbation requise.
8. **`Terraform plan (prod)`** : informatif, jamais requis sur `main`.
9. **Nom du check dev** : conservé via une action composite.

## Fichiers touchés

| Fichier | Changement |
| --- | --- |
| `infra/modules/app/variables.tf` | `github_plan_subject_claims` |
| `infra/modules/app/iam.tf` | rôle `gha-plan`, politique read-only, local partagé |
| `infra/modules/app/outputs.tf` | `github_plan_role_arn` |
| `infra/live/dev/main.tf` | claims de plan dev |
| `infra/live/prod/main.tf` | claims de plan prod |
| `infra/live/dev/outputs.tf` | output du rôle de plan |
| `infra/live/prod/outputs.tf` | output du rôle de plan |
| `.github/actions/terraform-plan/action.yml` | nouvelle action composite |
| `.github/workflows/deploy-env.yml` | build avant apply, apply optionnel du plan |
| `.github/workflows/deploy.yml` | `plan-prod` + `deploy-prod` |
| `.github/workflows/ci.yml` | plan dev via l'action, sans environnement |
| `scripts/setup-github-env.sh` | variables de dépôt du rôle de plan et de région |
| `docs/ci-cd.md` | flux, rôles, variables, bootstrap |
| `infra/README.md` | bootstrap, outputs, premier apply |

## Validation

- `terraform fmt -check -recursive infra`.
- `terraform validate` pour `bootstrap`, `dev`, `prod`.
- `actionlint` sur les workflows (déjà dans la CI).
- `terraform plan` dev/prod avec le rôle de plan (après le premier apply).
- Test PR : le plan dev s'exécute et publie son résumé, sans approbation,
  et le check `Terraform plan (dev)` apparaît sous le même nom.
- Test tag : plan prod → approbation → build → apply → deploy → smoke
  test. Coût à confirmer avant.

## Travaux futurs

- Déplacer les rôles OIDC (plan, terraform, app) dans `infra/bootstrap`
  pour un cycle 100 % CI après `destroy`.
- Ajouter un environnement `stage` avec le même modèle.
- Ajouter un job de destruction protégé (si nécessaire).
