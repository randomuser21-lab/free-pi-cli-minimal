# 05 — Mémoire de session, persistance et compaction

## 1. Résumé

1. **RAM** : rien n'est libéré après une compaction. Sur 5 000 entrées (49 Mo sur disque), l'historique occupe 113 Mo de RSS sous Bun, contre environ 20 Mo une fois les entrées compactées vidées (MESURÉ, prototype).
2. **RAM** : chaque commande `bash` bavarde laisse jusqu'à 1 Mo dans son composant d'écran, sans lecteur (MESURÉ : 38 Mo pour 40 commandes de 900 Ko).
3. **CPU** : chaque tour d'outil reconstruit 8,3 fois la projection de la session et 5,2 fois son index, en O(session entière). Le prototype fait passer un tour local de 36–42 ms à 17–24 ms à 5 000 entrées (MESURÉ).
4. **Reprise** : `--session` et `--continue` lisent et décodent toutes les sessions du dossier, `--continue` deux fois : 3,0 s pour 200 Mo, contre 1 à 2 ms en lisant les en-têtes (MESURÉ).
5. Écritures, estimation des tokens et clonage du contexte sous Bun sont déjà peu coûteux : pas de gain à y chercher.

## 2. Fonctionnement actuel

Chemins abrégés : `SM` = `pi-coding-agent/dist/core/session-manager.js`, `AS` = `.../core/agent-session.js`, `CP` = `.../core/compaction/compaction.js`.

- **Stockage** : `fileEntries` (tableau) et `byId` (Map) gardent toutes les entrées, branches abandonnées et historique compacté compris. Le fichier JSONL est en ajout seul.
- **Écriture** : `_persist` (SM:794) fait un `appendFileSync` par entrée. Aucune réécriture complète en régime normal ; `_rewriteFile` (SM:754) ne sert qu'aux migrations et aux branches. `session-resilience.ts:156` ajoute un `existsSync` par ajout.
- **Contexte** : `buildSessionProjection` (SM:256) copie toutes les entrées (`getEntries`, SM:1107), remonte deux fois la chaîne des parents (SM:124), puis sélectionne ce qui suit la dernière compaction.
- **Compaction** : seuil = fenêtre − 16 384 tokens, 20 000 tokens récents conservés (`settings-defaults.js`). Avec la fenêtre de 850 000 tokens du modèle par défaut (`src/provider.ts`), elle part vers 834 000 tokens. Elle est attendue (`await`) avant la requête suivante : la boucle est bloquée pendant les appels de résumé.

### Copies de l'historique

| Détenteur | Nature | Poids réel |
|---|---|---|
| `fileEntries` + `byId` | objets d'origine | la copie de référence, jamais allégée |
| `agent.state.messages`, contexte de la boucle, `newMessages` | tableaux distincts, mêmes objets | quelques octets par message |
| Images base64 | même chaîne dans l'entrée et le contexte | comptée une fois ; ré-encodée dans chaque requête |
| `details.truncation.content` | doublon du texte tronqué | 15 % du fichier synthétique ; −13 Mo de RSS sans lui |
| `structuredContent` (bash) | sortie complète jusqu'à 1 Mo, gardée par le composant | jusqu'à 1 Mo par commande |
| Clone de `emitContext` | temporaire, à chaque requête | négligeable sous Bun ; 3 à 6 Mo sous Node |

Après compaction, l'écran est vidé (`chatContainer.clear()`) et `agent.state.messages` est remplacé. Seul `SessionManager` conserve l'ancien contenu ; `newMessages` le retient aussi jusqu'à la fin de l'exécution en cours.

### Mémoire après chargement (MESURÉ, processus neuf, GC forcé)

| Session | Disque | RSS Bun | Pic RSS Bun | Chargement Bun | RSS Node | Chargement Node |
|---|---|---|---|---|---|---|
| 200 entrées | 1,9 Mo | 10 Mo | 13 Mo | 27 ms | — | — |
| 1 000 entrées | 10 Mo | 29 Mo | 47 Mo | 97 ms | 26 Mo | 151 ms |
| 1 000 avec images | 15,5 Mo | 39 Mo | 69 Mo | 127 ms | — | — |
| 5 000 entrées | 49 Mo | 113 Mo | 212 Mo | 368 ms | 115 Mo | 688 ms |

Médiane de 3 processus sous Bun, 1 seul sous Node.

## 3. Constats classés par gain

### M1 — L'historique compacté reste en mémoire pour toujours

- **Où** : SM:732 (`_buildIndex`), SM:880 (`appendCompaction`), AS:2491.
- **Problème** : après compaction, les entrées résumées ne servent plus au modèle, mais leurs textes restent dans `fileEntries`. La mémoire croît avec la durée totale de la session, pas avec le contexte.
- **Preuve (MESURÉ, 5 000 entrées)** : en vidant les messages situés avant `firstKeptEntryId`, le RSS sous Bun passe de 113 à 19–21 Mo. Sous Node, le tas passe de 63 à 4 Mo, mais le RSS ne redescend pas (environ 115 Mo).
- **Correction** (monkey-patch à l'exécution, à côté de `session-resilience.ts`) : noter la position de chaque ligne dans le fichier ; après compaction, remplacer `content` et `details` des anciens messages par des accesseurs qui relisent la ligne à la demande. Garder en mémoire `role`, `usage`, `timestamp`, `stopReason` et `toolCallId`, lus à chaque tour.

```ts
Object.defineProperty(entry.message, "content", {
  enumerable: true, configurable: true,
  get: () => readLine(file, off, len).message.content,
});
```

- **Gain attendu** : −90 Mo de RSS à 5 000 entrées ; nul avant la première compaction. **Effort** : L. **Risque** : moyen à élevé.
- **Points à traiter** : `/tree`, `/fork`, l'export HTML et `createBranchedSession` (SM:1205) relisent tout. Si le fichier est supprimé en cours de session, `session-resilience.ts` le réécrit depuis la mémoire : avec des entrées vidées, l'ancien contenu serait perdu. Il faut garder un descripteur ouvert ou renoncer au vidage dans ce cas.
- **Tests** : compaction puis `/fork`, `/tree` et export identiques octet pour octet ; suppression du fichier après compaction ; session non persistée (aucun vidage).
- **Statut** : gain mémoire mesuré sur un prototype qui vide les entrées ; la relecture à la demande n'a pas été prototypée.

### M2 — La reprise charge tout, avec un pic au double du nécessaire

- **Où** : `loadEntriesFromFile` (SM:325, décodage en SM:339).
- **Problème** : tout le fichier est décodé, y compris l'historique compacté. De plus, le décodage se fait par blocs de 1 Mo ; l'hypothèse la plus probable est qu'un seul caractère hors Latin-1 (`…`, `•`, emoji) fait passer tout le bloc en UTF-16, donc doubler ses chaînes sous Bun. Le gain du décodage ligne par ligne est mesuré ; cette cause est déduite, non vérifiée isolément.
- **Preuve (MESURÉ, 5 000 entrées, Bun, 3 répétitions)** :

| Chargeur | Temps | Tas | RSS | Pic RSS |
|---|---|---|---|---|
| Actuel | 360 ms | 93,7 Mo | 105 Mo | 207 Mo |
| Décodage ligne par ligne | 209 ms | 62,4 Mo | 74 Mo | 95 Mo |
| Paresseux (entrées compactées en souches) | 64 ms | 4,1 Mo | 10 Mo | 13 Mo |

- **Correction** (patch du SDK au build : la fonction est appelée en interne par le module) : (a) chercher `\n` dans le tampon d'octets et décoder chaque ligne séparément ; (b) ensuite, avec M1, ne créer que des souches avant `firstKeptEntryId`.
- **Gain** : (a) −30 Mo de RSS, −110 Mo de pic, −150 ms ; (b) environ −95 Mo et −300 ms. **Effort** : (a) S, (b) L avec M1. **Risque** : (a) faible, (b) celui de M1.
- **Tests** : lignes vides, malformées, sans `\n` final ; caractères multi-octets à cheval sur deux blocs ; versions v1 et v2.
- Sous Node, (a) réduit le temps (692 → 367 ms) mais pas la mémoire.

### M3 — `structuredContent` de bash conservé par l'écran

- **Où** : `core/tools/bash.js:286` (jusqu'à 1 Mo) ; `interactive-mode.js:2947` copie `event.result` entier dans le composant.
- **Problème** : ce champ sert aux scripts codemode. Il n'est ni persisté ni envoyé au modèle, et `ToolExecutionComponent` ne lit que `content`, `details`, `isError` et `durationMs`. Il reste pourtant en mémoire jusqu'à la compaction ou à `/new`.
- **Preuve (MESURÉ, vrai composant, 40 commandes)** : sortie de 900 Ko, 45–47 Mo conservés contre 7–12 Mo sans le champ sous Bun ; 124 contre 50 Mo sous Node. Sortie de 40 Ko : 9 contre 4 Mo.
- **Correction** (monkey-patch à l'exécution, une ligne) :

```ts
const orig = ToolExecutionComponent.prototype.updateResult;
ToolExecutionComponent.prototype.updateResult = function (r, partial) {
  if (r && "structuredContent" in r) { const { structuredContent: _, ...rest } = r; r = rest; }
  return orig.call(this, r, partial);
};
```

- **Gain** : jusqu'à 1 Mo par commande bavarde. **Effort** : S. **Risque** : faible ; l'objet d'origine n'est pas modifié, donc codemode et le tool-guard ne changent pas.
- **Test** : le composant n'a plus le champ, l'objet de l'événement l'a toujours.

### M4 — Projection de session reconstruite 8 fois par tour

- **Où** : `_buildBoundaryContext` (AS:616), `_createBoundaryPreviewManager` (AS:605), `emitBoundary` (`extensions/runner.js:759`), `buildSessionProjection` (SM:1084).
- **Problème** : à chaque `turn_end`, pi prépare un contexte pour les extensions : une fois au départ, puis une fois après chaque gestionnaire. Chaque préparation crée un `SessionManager` temporaire et réindexe toute la session. **Aucun gestionnaire de `src/` ne lit ce contexte** (recherche de `event.context`, `contextMessages`, `llmMessages`, `canContinue`).
- **Fréquence** : 8,3 projections, 6,5 `getBranch` et 5,2 réindexations par tour (MESURÉ sur une vraie `AgentSession` avec les extensions du projet). Coût en O(entrées totales), donc quadratique sur la durée de la session.
- **Preuve (MESURÉ, Bun, 21 tours par exécution, 2 exécutions chacun)** :

| Entrées | Fin de tour, actuel | Prototype | Tour complet, actuel | Prototype | CPU, actuel | Prototype |
|---|---|---|---|---|---|---|
| ~1 000 | 4,9 / 4,5 ms | 1,2 / 2,0 ms | 27,2 / 27,2 ms | 19,4 / 22,9 ms | 37,9 / 33,8 ms | 29,7 / 29,9 ms |
| ~5 000 | 15,4 / 17,7 ms | 4,0 / 2,6 ms | 36,5 / 42,5 ms | 24,3 / 16,6 ms | 42,3 / 49,0 ms | 30,3 / 22,3 ms |

Les tailles des 42 requêtes reçues par le serveur factice sont identiques avec et sans le prototype (le contenu n'a pas été comparé).

- **Correction** (monkey-patch à l'exécution, prototype dans `patch-turn.mjs`) : (a) quand il n'y a pas de brouillon, renvoyer un objet dont les champs sont calculés à la première lecture ; (b) mémoriser la projection selon la feuille et le nombre d'entrées, en renvoyant des copies superficielles, car la boucle ajoute des messages au tableau reçu.
- **Gain** : 12 à 26 ms de CPU par tour à 5 000 entrées, 4 à 8 ms à 1 000. C'est peu face aux secondes d'attente du modèle : le gain est du CPU, pas une latence perceptible. **Effort** : S. **Risque** : faible à moyen (une extension lisant le contexte plus tard verrait un état plus récent).
- **Tests** : projection mémorisée égale à la projection recalculée après ajout, `branch()`, `context_edit` et compaction ; mutation du tableau renvoyé sans effet sur la mémoire.

### M5 — Reprise : toutes les sessions du dossier sont lues en entier

- **Où** : `src/pi-launch.ts:711` (`findLatestSession`) et `:737` (`createSessionManager`) ; SM:492 et SM:1449.
- **Réponse à la question** : oui, `list()` lit et décode chaque ligne de chaque session. `--continue` le fait deux fois (`src/run.ts:717`, puis `createSessionManager`), avant de charger la session choisie.
- **Preuve (MESURÉ, 20 sessions de 10 Mo, 3 répétitions, médianes Bun)** : `list()` 1 649 ms et 2,5 s de CPU ; double passage 3 043 ms et 4,6 s de CPU, pic +63 Mo. `findById` (pire cas, identifiant absent) 1,5 ms ; `findMostRecentSession` 1,2 ms. Fichiers en cache disque : à froid, l'écart serait plus grand.
- **Correction** (`src/`) : le SDK fournit déjà la lecture limitée aux en-têtes.

```ts
const path = api.findById(cwd, sessionId, sessionDir);
if (!path) throw new Error(`No session found matching '${sessionId}' in this directory`);
return api.open(path, sessionDir);
```

Pour `findLatestSession`, `run.ts` n'utilise que l'`id` : trier par date de fichier et lire l'en-tête du plus récent suffit.

- **Gain** : de 1,5 à 3 s sur un dossier de 200 Mo ; proportionnel à la taille du dossier. **Effort** : S. **Risque** : faible. La date du fichier peut différer de la date du dernier message si une session a été rouverte sans écrire de message.
- **Tests** : adapter `test/firstrun.test.ts:449-469`, qui exige l'appel à `list` ; identifiant absent ; dossier vide ; en-tête corrompu.

### M6 — `details.truncation.content` : texte tronqué stocké deux fois

- **Où** : `core/tools/bash.js:238`, `read.js:140,153`, `grep.js`, `find.js`, `ls.js`, `src/fast-grep.ts:217`.
- **Problème** : un résultat tronqué (50 Ko) est écrit dans `content` puis dans `details`. Les seuls lecteurs trouvés sont les outils eux-mêmes, avant l'envoi du résultat.
- **Preuve (MESURÉ)** : 14,6 à 15,8 % de la taille des fichiers synthétiques ; RSS de 113 à 100 Mo sous Bun à 5 000 entrées. Cette part dépend de la proportion de gros résultats que j'ai choisie.
- **Correction** : dans `fast-grep.ts`, et dans un gestionnaire `tool_result` pour les autres outils, retirer `content` de `details.truncation` en gardant les compteurs (`tool-outcomes.ts` lit `truncated`).
- **Gain** : environ 10 % de RAM et 15 % de disque sur les longues sessions. **Effort** : S. **Risque** : faible. **Test** : bandeau de troncature inchangé à l'écran et après reprise.

### M7 — Deux résumés envoyés l'un après l'autre

- **Où** : CP:694 et CP:698.
- **Problème** : quand la coupe tombe au milieu d'un tour (cas des 4 sessions testées), la compaction fait deux appels LLM successifs, sans lien entre eux, pendant que la boucle attend.
- **Preuve** : 2 appels dans 4 cas sur 4 (MESURÉ sur sessions synthétiques) ; 123 000 et 1 800 tokens d'entrée au seuil de 834 000 tokens. Durée réelle non mesurée, faute de serveur.
- **Correction** (patch du SDK au build) : `Promise.all` sur les deux appels.
- **Gain** : la durée du second appel, quelques secondes par compaction (ESTIMÉ). **Effort** : S. **Risque** : moyen. **À vérifier d'abord** : le serveur free-pi peut limiter une session à une requête à la fois ; dans ce cas, abandonner la piste.

### M8 — Seuil de compaction très haut : décision de produit

- **Où** : `src/pi-launch.ts` (`buildSettingsManager`, aucun réglage `compaction`) et `src/provider.ts`.
- **Constat** : avec 850 000 tokens de fenêtre, le contexte peut atteindre environ 3,3 Mo de texte, renvoyé en entier à chaque tour. Le corps de requête mesuré est de 1,6 à 2,0 Mo vers 400 000 tokens.
- **Option** : un `reserveTokens` plus grand ferait compacter plus tôt : requêtes plus petites, moins de sérialisation, M1 utile plus tôt.
- **Contrepartie** : plus d'appels de résumé, préfixe du cache de prompt perdu à chaque compaction, perte d'information. Effet sur la qualité **non mesuré** : à tester avant d'adopter, je ne le recommande pas d'office.

### Ordre conseillé

M5, M3, M6 et M2(a), tous d'effort S et à risque faible, puis M4. M1 avec M2(b) ensuite : c'est le plus gros gain de RAM, mais aussi le chantier le plus délicat.

## 4. Pistes écartées

- **Écritures synchrones** : 0,2 à 0,4 ms par tour pour 2 ajouts, `existsSync` compris, sans croissance avec la session (MESURÉ). Pas de `fsync`. Les rendre asynchrones risquerait des pertes pour un gain nul.
- **Estimation des tokens** : elle part de l'usage du dernier message et n'estime que la suite. Recalculée en entier sur 391 messages (834 000 tokens), elle prend 0,3 ms (MESURÉ).
- **Coût local de la compaction** : préparation 1 ms, sérialisation 1,5 ms (MESURÉ). Le coût est celui des appels LLM. Les résultats d'outils y sont déjà coupés à 2 000 caractères.
- **Clonage du contexte** : `skill-tool.ts:412` enregistre un gestionnaire `context`, donc le raccourci de `session-resilience.ts:200` ne s'applique jamais. Mais sous Bun le clone coûte 0,1 ms et presque aucune mémoire ; sous Node, 4 à 8 ms par requête (MESURÉ). Utile seulement pour `dist/` sous Node.
- **Statistiques du pied de page** : déjà mises en cache par feuille et nombre d'entrées.
- **Réchauffement du cache (`cache-warmer`)** : le catalogue ne déclare pas `promptCache`, il s'arrête donc sans retenir le contexte (LU DANS LE CODE).
- **`chat-cache`** : clés faibles (`WeakMap`), pas de rétention des lignes. **`saved-credits`** : un petit `Set`. **`resume-line`** : deux recherches de texte par écriture à l'écran. **`atomic-rename`** : absent de la boucle (LU DANS LE CODE).

## 5. Méthode et limites

- **Scripts** : `/tmp/pi-sdk-MHgxqx/bench/m-sessions/` — `gen.mjs` (sessions), `mem.mjs`, `loader.mjs`, `list.mjs`, `clone.mjs`, `structured.mjs`, `compaction.mjs`, `turn.mjs` et `stub.mjs` (vraie `AgentSession` contre un serveur factice local), `patch-turn.mjs` (prototype M4).
- **Environnement** : Bun 1.5.0 et Node 24, mesures sous `flock`, un processus neuf par mesure de mémoire, GC forcé, `HOME` jetable. Aucun accès au serveur free-pi.
- **Sessions synthétiques** : résultats de 2 à 50 Ko (répartition logarithmique), 15 % d'éditions, compactions placées selon la fenêtre de 850 000 ou 200 000 tokens. Les gains de M1, M2 et M6 dépendent de ce profil.
- **Limites** :
  - Le banc par tour tourne sans interface : le rendu n'y figure pas.
  - Les mesures de M4 n'ont que 2 exécutions par cas, avec une dispersion visible.
  - Le binaire compilé n'a pas été mesuré, seulement Bun exécutant les sources.
  - Le premier jet de `mem.mjs` compte deux fois la mémoire externe du tas sous Bun ; je n'utilise donc que son RSS. Les tas cités sous Bun viennent de `loader.mjs`.
  - M1 à M3 et M6 n'ont pas été mesurés ensemble : leurs gains ne s'additionnent pas simplement.
