# 06 — Démarrage, build, dépendances et empreinte au repos

Statuts : **[MESURÉ]**, **[LU]** (dans le code), **[ESTIMÉ]**. Machine : 4 cœurs, 7,6 Go, Linux x64, Bun 1.5.0, Node 24.18. Médianes, mesures de temps et de RSS sous verrou.

## 1. Résumé

1. **Le mode de build est le premier levier.** Passer de `--minify` (défaut d'install.sh) à `--aot` : TUI prête en 111 ms au lieu de 702, CPU de lancement 132 ms au lieu de 1 013, RSS au repos 62 Mo au lieu de 87, et environ 40 % de CPU en moins sur un travail soutenu. **[MESURÉ]** Les 1 901 tests passent sous `bun test --aot`.
2. **Repli sans AOT** : `--minify --bytecode --splitting --format=esm` donne 237 ms, 494 ms de CPU et 75 Mo, pour 5 s de build. **[MESURÉ]**
3. **Deux failles de sécurité dans le binaire actuel** (D3) : un dépôt cloné peut faire exécuter son code au lancement (`bunfig.toml`) ou au redimensionnement d'une image. **[MESURÉ]** Les options de build en corrigent l'essentiel.
4. Ensuite : catalogues de fournisseurs inutilisés (5 à 10 Mo), préchargement du SDK pendant l'attente réseau, `dist/` Node à regrouper (1 647 → 579 ms).
5. Rien à gagner au repos : aucun minuteur du projet ou du SDK ne se déclenche. **[MESURÉ]**

## 2. Fonctionnement actuel

Chronologie d'un lancement avec identifiants enregistrés **[LU]** :

| Étape | Référence | Nature |
|---|---|---|
| Garde zstd, chemin rapide `--version`/`--help` | src/index.ts:29-37 | local |
| Import de `./main`, liens rg/fd | src/index.ts:61, src/main.ts:58 | local |
| `GET /client-version` (3 s max, 2 essais si aucune liste enregistrée) | src/run.ts:356 ; src/model-list-cache.ts, `run` | **réseau, attendu** |
| `GET /me`, lancé seulement après la vérification de version | src/run.ts:362-368 | **réseau, attendu** |
| Import de `./pi-launch` (tout le SDK) | src/main.ts:68 | local, CPU |
| Confiance du dossier, `ModelRuntime`, services, session | src/pi-launch.ts, `launchPi` | local |
| `InteractiveMode.init()` : TUI, couleurs du terminal (100 ms max), rg/fd, extensions | SDK interactive-mode.js:656-808 | local |
| Gravity (différé), catalogues pi.dev, vérification des paquets | src/pi-launch.ts (fin), interactive-mode.js:828-860 | réseau, non bloquant |

Décomposition par phase (ms / RSS en fin de phase), un passage par build **[MESURÉ]** :

| Phase | `--minify` | bytecode + splitting | `--aot` |
|---|---|---|---|
| Début du script | 46 Mo (tout le bundle déjà analysé) | 12 Mo | 17 Mo |
| `run.ts` | 2 / 46 | 9 / 18 | 6 / 26 |
| Import de `pi-launch` | 226 / 75 | 114 / 64 | 40 / 51 |
| `buildRuntimeOptions` | 6 / 76 | 3 / 66 | 1 / 52 |
| `ModelRuntime.create` | 35 / 82 | 23 / 71 | 12 / 57 |
| Services + session | 43 / 90 | 31 / 78 | 15 / 61 |

Bun nu : 13 ms, 11 Mo. Node nu : 51 ms, 44 Mo.

Mémoire du processus une fois la session construite (`smaps_rollup`, un passage) **[MESURÉ]** : la part anonyme, celle que le noyau ne peut pas reprendre, est de 46 Mo (`--minify`), 29 Mo (bytecode) et 11 Mo (AOT). Le reste est surtout le binaire mappé.

Bundle : 6,4 Mo minifiés, dont 3,2 Mo chargés statiquement par `pi-launch` : pi-ai 933 Ko (surtout des catalogues JSON), pi-coding-agent 933, typebox 331, src 319, pi-tui 246, yaml 114, highlight.js 89. jiti (1,6 Mo) et les SDK openai, anthropic et google sont en import dynamique. **[MESURÉ]**

## 3. Constats classés par gain

### D1 — Livrer le binaire en `--aot`

- **Où** : install.sh (choix de `build_kind`, `FREEPI_AOT` à 0 par défaut).
- **Problème** : le défaut économise environ 14 s, une fois par commit, et les fait payer à chaque lancement puis pendant toute la session.
- **Preuves [MESURÉ]** :

| | `--minify` (actuel) | bytecode + splitting | `--aot` |
|---|---|---|---|
| `--version` (n=10) | 302 ms, 49 Mo | 16 ms, 20 Mo | 15 ms, 27 Mo |
| Session construite, sans TUI (n=10) : temps / CPU / RSS max | 521 / 770 ms / 90 Mo | 175 / 414 ms / 79 Mo | 77 / 80 ms / 61 Mo |
| TUI prête (n=5), depuis la création du processus | 702 ms | 237 ms | 111 ms |
| CPU total, lancement + 1,5 s (n=5) | 1 013 ms | 494 ms | 132 ms |
| RSS 1,5 s après « prêt » (n=5) | 86,5 Mo | 75 Mo | 62,5 Mo |
| Travail soutenu synthétique (n=3) : temps / CPU / RSS | 2 538 / 3 667 ms / 117 Mo | 2 310 / 3 470 ms / 119 Mo | 2 146 / 2 127 ms / 61 Mo |
| Taille du binaire | 168 Mo | 187 Mo | 131 Mo |
| Build (n=1) : temps / CPU / RAM max | 0,7 s / 1,3 s / 264 Mo | 5,0 s / 5,8 s / 321 Mo | 14,5 s / 47 s / 599 Mo |

  Le travail soutenu enchaîne 60 tours de rendu Markdown du SDK, de coloration et de JSON. L'écart de CPU correspond au CPU consommé hors du fil principal avec le JIT.
- **Compatibilité [MESURÉ]** : 1 901 tests passés, 2 ignorés, 0 échec avec `bun test --aot`. Dans le binaire AOT : extension `.ts` chargée depuis le disque, redimensionnement d'image, coloration, import du client openai, de la CLI `mcp` et de Gravity : tout fonctionne. `Function.toString` contient toujours `shutdownSync`, dont dépend src/gravity-pixel.ts.
- **Correction** : AOT par défaut, avec repli automatique :

```bash
common=(--compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig)
bun build src/index.ts "${common[@]}" --aot --outfile "$out" \
  || bun build src/index.ts "${common[@]}" --minify --bytecode --splitting --format=esm --outfile "$out" \
  || bun build src/index.ts "${common[@]}" --minify --splitting --outfile "$out"
```

  Mieux encore : publier des binaires AOT précompilés par la CI, pour supprimer aussi le pic de 599 Mo chez l'utilisateur.
- **Gain** : RAM −24 Mo au repos et −56 Mo en travail soutenu ; CPU −87 % au lancement et environ −40 % en travail soutenu ; −590 ms avant la TUI.
- **Effort** S (M avec la CI). **Risque** moyen : `--aot` est marqué EXPÉRIMENTAL par Bun ; seul Linux x64 est testé.
- **Tests à prévoir** : `bun test --aot` en CI, macOS et arm64, presse-papiers X11 (module `.node`), connexions OAuth de fournisseurs tiers.

### D2 — À défaut d'AOT : `--bytecode --splitting --format=esm`

- **Où** : install.sh, branche « fast ».
- **Problème** : sans `--splitting`, Bun produit un seul fichier. Les imports paresseux de src/index.ts et src/main.ts ne servent alors à rien : même `--version` analyse 6,4 Mo de code. L'affirmation du CHANGELOG (« logout, mcp, consent… stay light ») est donc fausse pour le binaire par défaut.
- **Preuve [MESURÉ]** : `--version` passe de 302 à 20 ms et de 49 à 19 Mo avec `--splitting` seul, sans allonger le build. Le bytecode seul échoue (« Top-level await is not supported with cjs »), d'où `--format=esm`.
- **Gain** : voir le tableau de D1. Aucun gain net en travail soutenu.
- **Effort** S. **Risque** faible. **Test** : lancer `--version`, `mcp list` et `logout` sur le binaire produit.

### D3 — Sécurité : le binaire exécute du code du dossier courant

Hors performance, mais corrigé par les mêmes lignes de build ; à traiter en premier.

- **a. `bunfig.toml`** : Bun le lit au démarrage du binaire compilé. Un dépôt contenant `preload = ["./p.ts"]` fait exécuter `p.ts` dès `free-pi-cli --version`, avant toute question de confiance. **[MESURÉ]** sur le binaire de référence, `--minify` et bytecode ; pas en AOT. Le `.env` du dossier est aussi chargé (il peut fixer `FREEPI_BASE_URL`, lu par src/env.ts). Correction : `--no-compile-autoload-bunfig --no-compile-autoload-dotenv`, comme le fait le build officiel de pi. Effet des deux options vérifié sur un petit programme compilé. **[MESURÉ]**
- **b. Worker d'image** : le SDK tente `new Worker("./src/utils/image-resize-worker.ts")` (image-resize.js:66-80). install.sh n'embarque pas ce worker, donc le chemin est résolu **dans le dossier courant**. Un fichier de ce nom dans un dépôt est exécuté au redimensionnement d'une image, hors sandbox et hors tool-guard. **[MESURÉ]** en `--minify` et bytecode, par appel direct à `resizeImage` ; pas en AOT.
  - Ajouter le worker en point d'entrée du build n'a **pas** suffi dans mon essai en bytecode : le fichier local était encore exécuté.
  - Correction pour les builds non AOT : retirer du SDK, dans install.sh, la tentative par chemin relatif.
- **Effort** S. **Test** : lancer le binaire dans un dossier piégé et vérifier qu'aucun marqueur n'est écrit.

### D4 — `dist/` sous Node : regrouper le SDK et activer le cache de compilation

- **Où** : scripts/build.ts (`external: [pi-coding-agent, pi-tui, pi-ai]`), src/index.ts.
- **Problème** : Node charge le SDK fichier par fichier à chaque lancement.
- **Preuve [MESURÉ]** (n=7, session construite, sans TUI) :

| Variante | Temps | CPU | RSS max |
|---|---|---|---|
| `dist/` actuel | 1 647 ms | 2 112 ms | 158 Mo |
| `dist/` actuel + cache de compilation | 1 563 ms | 2 025 ms | 169 Mo |
| Tout regroupé et minifié | 690 ms | 930 ms | 137 Mo |
| Tout regroupé + cache de compilation | 579 ms | 818 ms | 118 Mo |

- **Correction** : ne plus externaliser les trois paquets pi et appeler `module.enableCompileCache?.()` au début d'index.ts. Il faut adapter `verifySdkInstall` et fournir les fichiers du SDK (thème, assets) via `PI_PACKAGE_DIR`.
- **Gain** : −1,07 s, −61 % de CPU, −40 Mo. **Effort** M. **Risque** moyen (fichiers lus par chemin, workers).
- **Test** : la TUI complète sous Node depuis un paquet `npm pack`.

### D5 — Catalogues de 42 fournisseurs chargés d'office

- **Où** : pi-ai/dist/providers/all.js et providers/data/*.json ; SDK model-runtime.js, `ModelRuntime.create`.
- **Problème** : 1 566 modèles intégrés sont chargés et recomposés à chaque lancement, alors que le sélecteur est limité aux modèles free-pi (src/provider-lock.ts).
- **Preuve [MESURÉ]** (n=10), catalogues vidés, soit la **borne haute** du gain : AOT 77 → 65 ms et 60,6 → 55,8 Mo ; bytecode 175 → 137 ms, CPU 414 → 318 ms, 78,9 → 68,9 Mo.
- **Correction** : patch du SDK au build : ne charger le catalogue d'un fournisseur que s'il a des identifiants (auth.json ou variable d'environnement). Ne pas supprimer les données : `/login` avec sa propre clé et `FREEPI_KEEP_ENV_PROVIDERS` en dépendent.
- **Gain** : au plus −5 Mo (AOT) ou −10 Mo (bytecode). **Effort** M. **Risque** moyen, car `getModels()` est synchrone. **Test** : fournisseur tiers avec clé, puis sélecteur en mode `FREEPI_KEEP_ENV_PROVIDERS`.

### D6 — Précharger `pi-launch` pendant l'attente réseau

- **Où** : src/main.ts:68 ; src/run.ts:356.
- **Problème** : l'import du SDK n'a lieu qu'après les deux requêtes en série.
- **Correction** (src/), seulement si un jeton est enregistré :

```ts
if (jwt) void deps.preloadPi?.(); // () => import("./pi-launch").catch(() => {})
let versionCheck = await checkVersion(jwt);
```

- **Gain [ESTIMÉ]** : la durée de l'import, soit au plus 45 ms en AOT ou 130 ms en bytecode, si le réseau est plus lent que lui.
- **À ne pas faire** : paralléliser `/me` et `/client-version`. Le commentaire de run.ts explique que `/me` enregistre une seule fois `return_bonus_card_shown` : l'appeler avant le blocage de version fausserait ce comptage.
- **Effort** S. **Risque** faible : pi-launch modifie `process.stdout.write` à l'import ; un utilisateur bloqué par la version aura chargé le SDK pour rien. **Test** : startup-matrix.test.ts avec un `preloadPi` espionné.

### D7 — CHANGELOG du SDK (637 Ko) analysé à chaque lancement pour rien

- **Où** : SDK interactive-mode.js:988-1009, `getChangelogForDisplay`.
- **Problème** : les réglages free-pi sont en mémoire, donc `lastChangelogVersion` est toujours vide : le fichier est lu, découpé en 288 entrées, puis ignoré.
- **Preuve [MESURÉ]** : 8 ms à froid pour la fonction isolée (n=3). Dans la TUI (n=5), avec un fichier réduit au titre : pic de RSS −2 à −3 Mo ; temps −9 à −13 ms en non-AOT, nul en AOT.
- **Correction** : monkey-patch `getChangelogForDisplay = () => undefined`, sans toucher au fichier que lit `/changelog`.
- **Effort** S. **Risque** très faible. **Test** : pi-patches-contract.test.ts.

### D8 — Installation : verrou périmé, dépendances de test, cache Bun modifié

- **bun.lock périmé [MESURÉ]** : `bun install --frozen-lockfile` échoue (« @dennisonbertram/agent-drive was added »). `tweetnacl` manque aussi. La CI (.github/workflows/ci.yml) utilise cette commande, donc elle échoue. install.sh lance un `bun install` non figé : deux installations du même commit peuvent différer, alors que le cache de build est indexé par commit.
- **Dépendances inutiles [MESURÉ]** : agent-drive ne sert qu'à test/tool-guard.test.ts ; aucun usage de `tweetnacl` trouvé dans src, test ou scripts. Avec un verrou à jour, `bun install --frozen-lockfile --production` suffit à construire un binaire qui répond à `--version` ; node_modules passe de 242 à 196 Mo.
- **Cache Bun global modifié [MESURÉ]** : Bun installe par liens physiques et install.sh patche quatre fichiers avec `writeFileSync`, sur place. Le patch se retrouve donc dans `~/.bun/install/cache`, et tout autre projet utilisant ces versions reçoit un SDK modifié. Reproduit dans un cache jetable ; le cache réel de cette machine n'est pas touché.
- **Correction** : régénérer et committer bun.lock ; dans install.sh, `bun install --frozen-lockfile --production --backend=copyfile`, ou écrire dans un fichier temporaire puis `rename`. L'option `--backend=copyfile` n'a pas été essayée.
- **Gain** : aucun à l'exécution ; installation reproductible. **Effort** S. **Risque** faible.

### D9 — Codemode semble cassé dans le binaire

- **Constat [MESURÉ]**, en reproduisant à la main le chargement fait par le SDK, pas par un vrai appel d'outil : « Cannot find module './src/extensions/codemode/worker.ts' » dans tous les modes de build. Sans node_modules sur le disque, `quickjs.wasm` est lui aussi introuvable en `--minify` et bytecode.
- **Conséquence probable** : les serveurs MCP exposés par codemode sont inutilisables avec le binaire installé.
- **Piste** : reprendre ce que fait le SDK dans dist/bun/runtime-setup.js (`setEmbeddedQuickJSWasmPath`, `registerBunOAuthFlows`) et embarquer le worker. À confirmer avec un vrai serveur MCP. **Effort** M.

## 4. Pistes écartées

- **`--smol`** : AOT −3 Mo mais +15 ms de CPU au lancement ; bytecode : aucun effet mesurable en travail soutenu.
- **`--compile-jit-policy=4`** : CPU de lancement −27 %, mais environ +10 % de CPU en travail soutenu.
- **`--aot --trim`** et **`--no-optimize-bytecode`** : pas de gain mesurable au lancement.
- **`refreshOnCreate: false`** pour éviter le double rafraîchissement des modèles : plus lent à froid (AOT 19 → 34 ms, bytecode 46 → 61 ms, n=3).
- **Activité au repos** : entre 4 et 13,5 s après le lancement, aucun minuteur JS ni écriture à l'écran. Les 33 à 87 ms de CPU par 10 s viennent du runtime (46 ms pour un Bun vide).
- **Node `--max-semi-space-size=1`** : en travail soutenu, RSS 226 → 170 Mo sans surcoût CPU, mais lancement plus lent (579 → 673 ms). Un seul passage en travail soutenu : à confirmer. `--optimize-for-size` coûte +21 % de CPU, `--lite-mode` multiplie le temps par 2,7.
- **skill-helper-data, stack-skills, experiment-telemetry, install-check** : déjà paresseux, ponctuels ou négligeables. **[LU]**

## 5. Méthode et limites

- Scripts dans /tmp/pi-sdk-MHgxqx/bench/demarrage/ : meas.py (mesure par `wait4`), build.sh, meta.py (composition du bundle), zz/zz-graph.ts (phases), zz/zz-tui.ts (TUI), zz/zz-idle.ts (minuteurs), zz/zz-churn.ts (travail soutenu), zz/zz-func.ts (parité entre builds), zz/zz-mr.ts (ModelRuntime). Les mesures ont été faites sur une copie privée du projet avec les patchs d'install.sh ; cette copie et les binaires (plusieurs Go) ont été supprimés. Pour rejouer : recopier `repo/` dans `patched/`, lancer apply-patches.sh, puis copier zz/*.ts dans `patched/src/`.
- La TUI a été initialisée dans un pseudo-terminal, hors ligne : jeton factice, adresse 127.0.0.1:9, sans Gravity ni boucle `run()`. Aucun contact avec free-pi. **Les temps réseau réels ne sont donc pas mesurés** : les 111 et 702 ms ne comprennent ni `/client-version` ni `/me`.
- Le travail soutenu est synthétique : l'ordre de grandeur est fiable, pas le pourcentage exact pour une vraie session.
- D'autres agents travaillaient sur la machine ; le verrou n'écarte que leurs mesures, pas toute leur activité.
- Non testé : macOS, arm64, versions de Bun antérieures à 1.5.0 (la CI utilise 1.3.14).
