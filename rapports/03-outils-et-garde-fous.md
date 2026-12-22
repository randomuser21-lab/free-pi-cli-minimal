# 03 — Exécution des outils et garde-fous

État audité : arbre de travail courant (4 fichiers modifiés non commités compris), SDK pi 1.2.0. Bun 1.5.0 et Node 24.18.
Statuts : **MESURÉ**, **ESTIMÉ**, **LU** (dans le code). Sauf mention contraire, les temps sont des médianes.

## 1. Résumé

1. **`edit` fige l'application sur les gros blocs** : le diff est quadratique et calculé trois fois. Remplacer 600 lignes coûte 702 ms + 354 ms d'aperçu sous Bun ; 1 000 lignes, 1,75 s + 0,88 s (MESURÉ). Un diff borné tombe à environ 20 ms par calcul.
2. **Un bash très bavard fait exploser la RAM sous Bun** : 835 Mo de pic pour 500 Mo de sortie, 1,67 Go pour 1 Go. Avec contre-pression : 67 Mo (MESURÉ).
3. **Chaque appel bash laisse jusqu'à 1 Mo de `structuredContent` en RAM dans l'interface**, sans lecteur. 60 appels de 0,7 Mo : +54 Mo sous Bun, +5 Mo après retrait (MESURÉ).
4. **Les garde-fous et les expressions de secrets ne sont pas un goulot** : moins de 1 ms par appel courant, coût linéaire sur les 18 motifs testés. `buffered.slice(nl + 1)` dans fast-grep **n'est pas quadratique**.
5. Pour la latence côté modèle, le levier est la **taille des résultats** (jusqu'à 50 Ko par appel, repayés à chaque tour), à arbitrer par le propriétaire.

## 2. Fonctionnement actuel

- **Parallélisme** (LU) : préparation des appels en séquence, puis exécution en parallèle sans plafond (`agent-loop.js`, `executeToolCallsParallel` ; mode par défaut `parallel`, `agent.js:145`). Les modifications d'un même fichier sont sérialisées (`file-mutation-queue.js`).
- **Avant l'appel** : `tool-guard.ts:496` lance `credentialAccessReason`, puis `destructiveOsCommandReason` pour bash. Tout est synchrone.
- **Après l'appel** : `tool-guard.ts:463` filtre le texte et `structuredContent` pour 8 outils.
- **bash** : un seul processus direct, `/bin/bash -c`. `OutputAccumulator` garde une fenêtre glissante d'environ 100 à 200 Ko et écrit le reste dans `/tmp/pi-bash-*.log`.
- **Sandbox : jamais active.** `shell-sandbox.ts:791` fixe `enabled: false` et rien dans `src/` ne l'active ni n'appelle `prepare`/`mark` (LU). Son coût actuel par appel est donc nul.
- **Expressions de secrets** (LU) : `redactSecrets` ne sert qu'au contexte publicitaire, sur 20 000 caractères au plus par texte (`pi-ads/api.ts:113`) ; `hasCredential` et `scanCryptoSpans` ne servent qu'à `skill-tool.ts:343`. **Aucune ne parcourt les sorties d'outils.**

### Coût par appel (MESURÉ)

| Étape | Bun | Node |
|---|---|---|
| Lancement nu `bash -c true` | 2,4 ms | 2,8 ms |
| Outil bash complet, `true` | 4,1 ms | 4,9 ms |
| Outil bash, `seq 20000` (109 Ko) | 9,8 ms | 12,1 ms |
| Garde avant, commande courte (identifiants + commandes OS) | 0,6 ms | 0,26 ms |
| Garde avant, heredoc de 300 lignes (25 Ko) | 15 + 3,4 ms | 13 + 2,5 ms |
| Garde avant, heredoc de 1 500 lignes (129 Ko) | 56 + 18 ms | 82 + 13 ms |
| Garde après, bash 50 Ko | 0,10 ms | 0,10 ms |
| Garde après, bash 1 Mo | 0,37 ms | 0,53 ms |
| Garde après, `bg_list` avec 32 jobs | 4,3 ms | 4,6 ms |

### Tailles maximales renvoyées au modèle (LU ; tokens ESTIMÉS à 4 caractères par token)

| Outil | Plafond | Tokens au pire |
|---|---|---|
| read, bash | 2 000 lignes ou 50 Ko | ~12 800 |
| grep | 100 résultats, 500 caractères par ligne, 50 Ko | ~12 800 |
| find, ls | 1 000 / 500 entrées, 50 Ko | ~12 800 |
| bg_output | 32 Ko | ~8 200 |
| web_search, docs_lookup | **aucun plafond côté client** (`web-tools.ts:155`, `:190`) | dépend du serveur |

## 3. Constats classés par gain

### O1 — `edit` : diff quadratique, calculé trois fois
- **Où** : `core/tools/edit.js:128-129` (`generateDiffString` puis `generateUnifiedPatch`) ; `renderers/edit.js:128` (`computeEditsDiff`, aperçu TUI).
- **Problème** : `diffLines` (Myers) coûte environ le carré du nombre de lignes changées. L'appel est synchrone : l'interface gèle et le modèle attend.
- **Fréquence** : chaque `edit` ; sensible à partir d'environ 200 lignes remplacées.
- **Preuve (MESURÉ**, 5 répétitions, fichier de 2 000 lignes, un bloc entièrement réécrit) :

| Bloc | Bun : exécution + aperçu | Node : exécution + aperçu |
|---|---|---|
| 100 lignes | 23 + 11 ms | 20 + 14 ms |
| 300 lignes | 193 + 96 ms | 108 + 52 ms |
| 600 lignes | 702 + 354 ms | 379 + 186 ms |
| 1 000 lignes | 1 754 + 882 ms | 1 050 + 551 ms |

- **`details.patch` n'est lu nulle part** dans `src/` ni dans le SDK (LU). Il ajoute pourtant environ 80 % de la taille de `details.diff` aux données de session (40 Ko contre 50 Ko pour 1 000 lignes).
- **Correction** (patch du SDK au build, `install.sh`) :
  1. ne plus calculer `patch` ;
  2. borner le diff, avec repli « bloc retiré / bloc ajouté » entre préfixe et suffixe communs.

```js
const parts = Diff.diffLines(a, b, { maxEditLength: 300 }) ?? blockParts(a, b);
```
- **Gain** : prototype à 20-24 ms par diff sous Bun pour 500 et 1 000 lignes, contre 270 et 1 081 ms (MESURÉ, fichier de 5 000 lignes). Total pour 600 lignes : ~1 050 ms → ~50 ms (ESTIMÉ).
- **Effort** M. **Risque** : le contenu écrit ne change pas. L'affichage reste identique pour un bloc réécrit en entier ; si une ligne sur deux change au-delà du seuil, il devient un seul bloc retiré/ajouté. `patch` fait partie du type public `EditToolDetails` : une extension tierce pourrait le lire.
- **Test** : reconstruire l'ancien et le nouveau texte depuis les parties (vérifié : vrai dans les 8 cas du prototype) ; test de durée sur un bloc de 1 000 lignes.

### O2 — bash : aucune contre-pression vers le fichier temporaire
- **Où** : `core/tools/output-accumulator.js:47` (retour de `write` ignoré) ; `core/tools/bash.js:92-93`.
- **Problème** : si le disque suit moins vite que le tube, les blocs s'empilent en mémoire. Fort sous Bun, faible sous Node.
- **Fréquence** : sorties de plusieurs dizaines de Mo (journaux, `cat` d'un gros fichier, boucle folle) ; rare mais brutal.
- **Preuve (MESURÉ**, une exécution par cas) :

| Sortie | Bun actuel | Bun avec pause | Node actuel |
|---|---|---|---|
| 100 Mo | 198 Mo, 0,73 s | 65 Mo, 0,75 s | 98 Mo |
| 500 Mo | 835 Mo, 3,3 s | 67 Mo, 4,0 s | 133 Mo |
| 1 000 Mo (outil réel) | 1 665 Mo, 7,2 s | non mesuré | 151 Mo |

- **Correction** (patch du SDK au build) : mettre stdout et stderr en pause quand `tempFileStream.writableNeedDrain`, reprendre sur `drain`.
- **Gain** : pic RAM constant autour de 65 Mo ; durée +3 % (100 Mo) à +20 % (500 Mo).
- **Effort** M. **Risque réel** : `waitForChildProcess` détruit les flux après 100 ms sans données suivant la sortie du processus. Une pause plus longue à ce moment **perdrait la fin de la sortie**. Il faut suspendre ce délai pendant une pause, et reprendre aussi sur `error` et `close`. Mon prototype attendait `close` et ne couvre pas ce cas.
- **Test** : 200 Mo avec disque ralenti, taille du fichier égale à la sortie et dernière ligne présente ; annulation et délai dépassé pendant une pause.
- **Lié (LU)** : le fichier temporaire n'a pas de taille maximale et le SDK ne le supprime jamais. Une boucle `yes` sans délai remplit `/tmp`.

### O3 — bash : `structuredContent` retenu sans lecteur
- **Où** : `core/tools/bash.js:285-294` (relit jusqu'à 1 Mo) ; `interactive-mode.js:2947` et `tool-execution.js:135` (l'interface garde l'objet entier).
- **Problème** : seuls les scripts codemode le lisent, par appel imbriqué (`parentToolCallId` présent). Pour un appel du modèle, rien ne l'utilise ; il n'entre pas dans le message de session.
- **Preuve (MESURÉ**, 60 appels de ~0,7 Mo, une exécution par cas) : +54 Mo contre +5 Mo sous Bun ; +161 Mo contre +63 Mo sous Node.
- **Correction** (`src/tool-guard.ts`, avant l'examen de `structuredContent`) :

```ts
if (e.toolName === "bash" && e.structuredContent !== undefined && !event.parentToolCallId)
  return { content }; // contenu déjà filtré ; structuredContent abandonné
```
- **Gain** : la RAM ci-dessus ; garde après l'appel de 0,37 à 0,02 ms pour 1 Mo.
- **Effort** S. **Risque** faible : `src/` n'expose pas de mode JSON ou RPC qui publierait ce champ.
- **Détection inchangée** : le texte vu par le modèle passe par le même filtre et les appels imbriqués gardent l'examen complet. Prouvé par `test/tool-guard.test.ts:134` et `test/bg-shell.test.ts:417`, qui passent avec le prototype. **À ajouter** : un appel imbriqué contenant un secret perd bien `structuredContent`.

### O4 — Taille des résultats : le levier côté modèle
- **Où** : `core/tools/truncate.js:10-11`, `src/web-tools.ts:155` et `:190`, `src/bg-shell.ts:21`.
- **Problème** : un résultat de 50 Ko (~12 800 tokens, ESTIMÉ) reste dans le contexte à tous les tours suivants. Dix résultats pleins font ~128 000 tokens et avancent le compactage.
- **Corrections, à décider par le propriétaire** :
  1. plafonner web_search et docs_lookup côté client (par exemple 24 Ko, avec mention de coupe et **sans toucher à la ligne sponsorisée**, ajoutée après) ;
  2. ramener bash de 50 à 20-24 Ko, le chemin de la sortie complète étant déjà fourni ;
  3. grouper grep par fichier : **-13 à -17 %** de caractères sur les recherches à 100 résultats, ~0 à -7 % sur les petites (MESURÉ sur `src/`, 6 motifs, faux rg).
- **Gain** : jusqu'à ~6 000 tokens par gros résultat bash (ESTIMÉ). Effet sur la latence non mesuré.
- **Effort** S à M. **Risque** : une coupe trop basse provoque des appels supplémentaires. À valider sur des sessions réelles. Les descriptions d'outils citent 50 Ko et doivent suivre.

### O5 — fast-grep : une ligne géante coûte un temps quadratique
- **Où** : `src/fast-grep.ts:150-154`.
- **Problème** : tant que le `\n` n'arrive pas, chaque bloc est recollé et toute la ligne rebalayée. Le défaut existait déjà avant le diff non commité.
- **Fréquence** : grep touchant un fichier minifié ou un JSON sur une ligne.
- **Preuve (MESURÉ**, outil réel avec faux rg, une exécution par taille) :

| Ligne unique | Bun avant → après | Node avant → après |
|---|---|---|
| 8 Mo | 236 → 92 ms | 708 → 112 ms |
| 24 Mo | 800 → 166 ms, 288 → 107 Mo | 4 437 → 232 ms, 641 → 174 Mo |

- **Correction** : au-delà de 64 Ko sans fin de ligne, enregistrer tout de suite les 500 premiers caractères et ignorer la suite jusqu'au `\n`. Code dans `proto.diff`.
- **Effort** S. **Risque** faible : sortie identique sur 150 cas aléatoires, dont 98 avec lignes tronquées, sous Bun et Node.
- **Test** : intégrer ce test aléatoire à `test/fast-grep.test.ts`.

### O6 — Jobs d'arrière-plan : blocs morts retenus
- **Où** : `src/bg-shell.ts:84-89` et `:129`.
- **Problème** : `head++` laisse les blocs évincés référencés jusqu'à 65 entrées. Avec des blocs de 64 Ko, le pire cas est ~4 Mo par job au lieu de 0,5 Mo, soit ~134 Mo pour 32 jobs (ESTIMÉ par calcul).
- **Preuve (MESURÉ)** : job réel de 19,7 Mo, 1,85 Mo morts retenus sous Bun et 1,44 Mo sous Node ; 0 après correction.
- **Correction** : `this.chunks[this.head++] = EMPTY;`
- **Effort** S. **Risque** très faible : `test/bg-shell.test.ts` passe.

### O7 — `edit` : normalisation complète répétée pour chaque remplacement
- **Où** : `core/tools/edit-diff.js`, `countOccurrences`, appelée une fois par élément de `edits[]`.
- **Problème** : tout le fichier est normalisé (NFKC, découpe, 4 remplacements) à chaque élément.
- **Preuve (MESURÉ**, Bun) : 342 Ko, 1 remplacement 2,0 ms, 10 remplacements 22 ms ; 1,4 Mo, 10 remplacements 100 ms.
- **Correction** (patch du SDK au build) : normaliser le contenu une fois et le passer en paramètre. **Gain** ~90 % de ce poste pour 10 remplacements (ESTIMÉ). **Effort** S. **Risque** faible, même calcul.

### O8 — `read` charge tout le fichier pour en rendre 50 lignes
- **Où** : `core/tools/read.js` (`readFile`, puis `split("\n")`), même avec `offset` et `limit`.
- **Preuve (MESURÉ**, 3 lectures successives) : fichier de 105 Mo, 165 à 328 ms et 673 Mo de RSS max sous Bun ; 351 à 743 ms et 399 Mo sous Node. Fichier de 1 Mo : ~5 ms.
- **Correction** : au-delà de ~8 Mo, lecture par flux avec arrêt après la fenêtre. Le total de lignes affiché impose un comptage par blocs ou une mention approchée.
- **Effort** M. **Risque** moyen (UTF-8 en bord de bloc, messages). Rare : priorité basse.

### O9 — Garde avant bash : un `lstat` par mot distinct
- **Où** : `src/tool-guard.ts:208`.
- **Preuve (MESURÉ)** : heredoc de 1 500 lignes, 56 ms sous Bun. Les 4 558 `lstat` seuls : 9,0 ms, contre 1,7 ms avec un `readdir` par dossier et un ensemble des liens. Au profil Node, `lstat` pèse 37 %, le reste vient du découpage et des regex.
- **Gain** : ~7 ms sur 56 sous Bun. **Faible**, car générer 129 Ko prend bien plus longtemps au modèle.
- **Effort** M. **Risque** : c'est un garde-fou. À limiter à Linux (casse et normalisation Unicode ailleurs), avec repli sur `lstat` si le dossier est illisible. **Preuve exigée** : tests de liens symboliques de `test/tool-guard.test.ts` et comparaison aléatoire ancien/nouveau. Je déconseille de commencer par là.

### O10 — Garde après l'appel : `statSync` répétés
- **Où** : `src/tool-guard.ts:374` et `:448`.
- **Problème** : chaque chaîne filtrée relance 2 `statSync`. Le diff non commité ajoute un passage par **clé** : corriger la détection des clés était juste, mais cela multiplie ces appels.
- **Preuve (MESURÉ)** : `bg_list` avec 32 jobs, 4,3 → 0,08 ms sous Bun, en lisant les secrets une fois par résultat.
- **Effort** S. **Détection inchangée** : mêmes valeurs, même expression, relecture à chaque résultat ; le test de rotation des jetons (`tool-guard.test.ts:134`) passe. Placer la lecture après le test `searchOrShell` (le prototype la place avant).

### O11 — Windows : `where` relancé à chaque commande
- **Où** : `utils/shell.js`, `getPowerShellConfig` et `getShellConfig`, appelés à chaque exécution.
- **Problème (LU, non mesurable ici)** : 1 à 2 `spawnSync("where")` bloquants par commande avec PowerShell ; 1 si bash n'est trouvé que par le PATH.
- **Correction** : mémoriser le chemin trouvé au démarrage par `detectShell`. **Effort** S.

### O12 — Sandbox : coût à prévoir si elle est activée un jour
- **MESURÉ** (Linux, bwrap présent), par commande :

| Projet | Préparation + relecture + nettoyage, Bun | Node |
|---|---|---|
| 500 fichiers | 6,9 ms | 8,1 ms |
| 5 000 fichiers | 41 ms | 60 ms |
| 19 000 fichiers | 145 ms | 202 ms |

- S'y ajoute bwrap : 17 ms contre 1,8 ms pour bash seul (Bun). Le parcours est synchrone et fait deux fois.
- **Aucune action maintenant.** Ne pas supprimer la seconde analyse : elle réduit volontairement la fenêtre de course (`shell-sandbox.ts:863`).

## 4. Pistes écartées

- **`buffered = buffered.slice(nl + 1)` par enregistrement : linéaire, pas quadratique.** MESURÉ sur 160 000 enregistrements (14,6 Mo) en blocs de 64 Ko : Bun 24,3 ms (HEAD 19,4 ; index glissant 14,1), Node 16,9 ms (HEAD 19,5 ; index 15,1). De 40 000 à 160 000 enregistrements, le temps est multiplié par 4,7 sous Bun et 3,6 sous Node. La limite par défaut est de 100 résultats : rien à gagner.
- **Expressions de secrets** : 18 motifs, dont des entrées hostiles, à 20 000 et 200 000 caractères. Coût proportionnel à la taille ; pire cas à 200 000 : 7,4 ms (Bun), 8,2 ms (Node). À la taille réelle (20 000) : moins de 1 ms. Ne pas y toucher.
- **Filtre d'identifiants sur 1 Mo** : 0,2 à 3 ms, entrées défavorables comprises.
- **Instantanés bash pendant l'exécution** : 0,3 à 0,8 ms, au plus 10 par seconde (hors rendu, autre rapport).
- **Recréer la définition de l'outil bash à chaque appel** : compris dans les ~1,7 ms d'écart avec le lancement nu.
- **+100 ms quand une commande laisse un fils en arrière-plan** (105 ms MESURÉ) : protection voulue contre la perte de sortie ; `background: true` l'évite.
- **choice-tool, managed-tools** : rien de notable ; l'attente vient de l'utilisateur ou de quelques accès disque.

## 5. Méthode et limites

- Scripts : `/tmp/pi-sdk-MHgxqx/bench/outils/` (`a` à `r`), lancés sous `bench.lock` sauf `k-ringreal` (mémoire) et `q-fuzz` (exactitude).
- Prototype O3, O5, O6, O10 : `bench/outils/proto/`, diff dans `bench/outils/proto.diff`. **168 tests passés, 0 échec** sur les 5 fichiers concernés, `tsc` sans erreur. La suite complète n'a pas été relancée. O1 et O2 ne sont que des scripts isolés, non intégrés au SDK.
- **rg et fd absents** : un faux rg en Python (`fake/bin/rg`) émet le format attendu. Les temps de O5 incluent son démarrage ; `find` n'a pas été mesuré.
- Mémoire : une exécution par cas, RSS sensible au ramasse-miettes ; retenir les ordres de grandeur.
- O1 et O2 sont mesurés avec le SDK JS sous Bun et Node, pas dans le binaire compilé. Aucune session réelle : la fréquence des gros `edit` et des sorties massives reste inconnue.
- macOS et Windows non mesurés.
- 258 fichiers `/tmp/pi-bash-*` (230 Mo, datés de 00:22) sont présents. Mes scripts suppriment les leurs, l'origine n'est donc pas établie ; je n'y ai pas touché.

## Ordre conseillé

O3, O6, O10 et O5 (petits, dans `src/`, déjà prototypés), puis O1 et O7, puis O2 avec son test de fin de sortie, et enfin O4 après décision du propriétaire.
