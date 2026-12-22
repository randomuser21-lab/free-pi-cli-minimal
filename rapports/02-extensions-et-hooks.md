# 02 — Extensions et hooks

## 1. Résumé

- **Le coût dominant est un appel réseau, pas du CPU.** À chaque tour d'outil, la boucle attend `GET /me` (compteur de crédits du pied de page) avant de relancer le modèle : +1 aller-retour par tour, et jusqu'à 6,5 s si `/me` ne répond pas (H1, mesuré).
- Au démarrage et après `/new`, `/resume` ou `/clear`, tout attend la publicité de lancement, y compris le premier message et la connexion des serveurs MCP (H2, mesuré).
- À l'envoi d'un message, un modèle premium coûte 2 `/me` identiques en série (H3, mesuré).
- Côté CPU, le seul poste notable est la frontière `turn_end`, qui reconstruit 5 fois le contexte complet : 2 à 4 ms par tour à 1 000 messages, 9 ms à 4 000 (H4).
- Le reste (émission par delta, clone, en-têtes) est sous la milliseconde ou de quelques ms par tour. Aucun `setInterval` du périmètre ne tourne au repos.

## 2. Fonctionnement actuel

Chemins abrégés : `SDK` = `node_modules/@earendil-works/pi-coding-agent/dist`, `ads` = `src/vendor/pi-ads`.

**Émission** (`SDK/core/extensions/runner.js`). `emit()` (l. 813) crée à chaque événement un nouvel objet `ctx` (`createContext()`, l. 613 : une vingtaine d'accesseurs et de fermetures) et un instantané des handlers des 19 extensions (`snapshotEventHandlers`, l. 87), même si aucun handler n'existe. Les handlers s'exécutent **en série**, chacun avec `await`. Un handler lent retarde donc tous les suivants et la boucle.

**Clone profond** : un seul, `structuredClone(messages)` dans `emitContext` (l. 1008), une fois par requête LLM, même sans handler `context` (`SDK/core/sdk.js:278`).

**Fin de tour** : `agent-loop.js:179` attend `finishTurn` → `_dispatchTurnEndBoundary` (`agent-session.js:488`) → `emitBoundary` (`runner.js:759`) → handlers `turn_end`. La requête LLM suivante ne part qu'ensuite.

### Tableau des événements

Ordre relevé à l'exécution sur la vraie session (`list.ts`), compte connecté, sans `ask_user`. « Coût » = médiane mesurée de l'émission complète, historique de 1 000 messages, `/me` à 0 ms, instrumentation comprise. n = nombre de messages, u = octets de texte utilisateur.

| Événement | Handlers, dans l'ordre | Synchrone / attendu | Complexité | Coût |
|---|---|---|---|---|
| **message_update** (par delta) | header (tool-view) | synchrone | O(19) | 2,6 µs (micro-banc) ; handler 0,7 µs |
| **tool_execution_update** | header (tool-view) | synchrone | O(1) | même chemin que ci-dessus, non mesuré à part |
| **context** (par requête) | skill-tool (inactif sauf reprise après débordement) | asynchrone ; réseau ≤ 4 s par recherche en reprise seulement | O(n) à cause du clone | 0,91 ms |
| **before_provider_request** | skill-tool → header | synchrone | O(1) | 0,06 ms |
| **before_provider_headers** | provider (JWT) → ads → tool-outcomes | synchrone | O(n + u) : SHA-256 de tous les messages utilisateur | 0,48 ms |
| after_provider_response | skill-tool | synchrone | O(1) | 0,05 ms |
| message_start | skill-tool → loop-guard | synchrone | O(1) | 0,03 ms |
| message_end | error-notice → output-limit → tool-outcomes → skill-tool | synchrone | O(blocs du message) | 0,04 ms |
| tool_execution_start / end | header / tool-outcomes → header | synchrone | O(1), O(sortie) si bash en échec | 0,03 / 0,04 ms |
| tool_call | tool-guard → loop-guard → mcp → ads-tool-gate | mcp attend la connexion du serveur visé | O(outils) | 0,30 ms |
| tool_result | tool-guard → header | synchrone | O(sortie) | 0,12 ms |
| turn_start | mcp | attendu, réseau seulement après une connexion OAuth externe | O(1) | 0,03 ms |
| **turn_end** (par tour) | **ads (`await GET /me`)** → error-notice → loop-guard → header [→ guest-login si invité] | **réseau attendu** ; error-notice et loop-guard peuvent ouvrir un dialogue (voulu) | O(n × (handlers + 1)) | **1 aller-retour réseau** + 3,8 ms |
| agent_before_settle | error-notice → reasoning-stall → loop-guard | attendu | O(n × 4) au moins | même mécanisme que turn_end |
| agent_start / end / settled | loop-guard, header×2 / skill-tool, header [, guest-login, guest-notes] / ads, compact-fallback, header | synchrone | O(1), O(messages du run) pour les invités | 0,06 / 0,07 / 0,29 ms |
| **input** (par message) | ads → **commands (saved-credits, big-turn : `/me` attendus)** → skill-tool → loop-guard | **réseau attendu** : 0, 1 ou 2 `/me` | O(n) (estimation du contexte) | 0 à 2 allers-retours |
| before_agent_start | ads → skill-tool (réseau après une compaction, si un skill est épinglé) → compact-fallback → mcp (attend ≤ 10 s, une fois, les serveurs à outils directs) | attendu | O(n) si BYO | < 1 ms hors réseau |
| **session_start** | **ads (pub + impression + `/me` attendus)** → upgrade-notice → skill-tool → compact-fallback → loop-guard → header×2 → tool-aliases → mcp | **réseau attendu** | O(n) | durée de `/ads/next` |
| model_select | commands → skill-tool | synchrone | O(n) | non mesuré |
| session_before_compact, compact, compact_failed | tool-outcomes, loop-guard, skill-tool, compact-fallback, header (+ big-turn) | loop-guard peut ouvrir un dialogue | O(1) | non mesuré |
| session_shutdown | ads → compact-fallback → header×2 → tool-aliases → mcp [, choice-tool borné] | attendu | O(serveurs) | non mesuré |

`codemode` et `tool-search` n'enregistrent **aucun** hook, seulement un outil inactif. `upgrade-notice` agit surtout en enveloppant `globalThis.fetch` (voir § 4).

## 3. Constats classés par gain

### H1 — La boucle attend `GET /me` à la fin de chaque tour (gain majeur, latence)

- **Où** : `ads/index.ts:255`, `await renderMeter(deps, ctx)` dans `turn_end`. Délai maximal : `ads/api.ts:42`, 6 500 ms.
- **Fréquence** : chaque tour, y compris chaque tour d'outil. Le commentaire juste au-dessus évite déjà d'attendre la publicité pour cette raison ; le compteur, lui, est attendu.
- **Preuve (MESURÉ, vraie session, serveur factice local, 16 requêtes LLM instantanées)** :

| Latence `/me` | Médiane par tour, actuel | Médiane par tour, non attendu | Total actuel → non attendu |
|---|---|---|---|
| 0 ms | 5,5 ms | 4,6 ms | 200 → 75 ms |
| 50 ms | 60,9 ms | 5,7 ms | 1 009 → 99 ms |
| 150 ms | 162,3 ms | 5,5 ms | 2 628 → 95 ms |
| 300 ms | 310,4 ms | 5,5 ms | 4 992 → 94 ms |
| bloqué (20 s) | **6 531 ms** | non mesuré | — |

- **Correction (src/)** : lancer la requête au même instant, ne plus l'attendre, appliquer les rendus dans l'ordre.

```ts
let meterTail: Promise<void> = Promise.resolve();
pi.on("turn_end", (_event, ctx) => {
  const me = fetchMe(deps); // même appel, même moment
  meterTail = meterTail
    .then(async () => { const m = await me; if (!stopped) await renderMeter(deps, ctx, { fetched: m }); })
    .catch(() => {}); // ctx périmé après /new : accès à ctx.ui lève
});
```

  `renderMeter` doit accepter un résultat déjà obtenu **même vide** (`fetched: undefined` = échec, sans relancer `/me` ni rappeler `onMe`) : l'option `me` actuelle ne le permet pas.
- **Comportement conservé (MESURÉ, `proto.ts`)** : 11 appels `/me` et 22 écritures de statut dans les deux cas ; à 150 ms, 2 025 → 92 ms. L'ordre des rendus préserve la confirmation d'achat (`CONFIRM_TURNS`). Rien de compté côté serveur n'est retiré.
- **Gain attendu** : un aller-retour `/me` par tour. Avec 50 à 300 ms (ESTIMÉ, latence réelle non mesurée), une tâche de 40 tours gagne 2 à 12 s. CPU et RAM inchangés.
- **Effort** S. **Risque** faible : le pied de page se met à jour un aller-retour après la fin du tour.
- **Tests** : `ads/index.test.ts` attend aujourd'hui le rendu à la fin du handler, à adapter ; ajouter `/me` lent (handler rendu aussitôt), deux `/me` répondant dans le désordre, session fermée avant la réponse.

### H2 — `session_start` attend la publicité de lancement (gain majeur au démarrage et sur /new)

- **Où** : `ads/index.ts:186`, `await Promise.all([renderBanner(ctx, "launch", true), renderMeter(...)])`. `renderBanner` attend le chargement du SDK Gravity, `/ads/next`, puis `POST /ads/impression`.
- **Conséquence** : ads est la 2e extension. Les 8 handlers suivants, **dont la connexion MCP**, démarrent après. `InteractiveMode.init()` attend `bindExtensions()`, et la boucle de saisie commence après `init()` : un message tapé tôt attend aussi.
- **Preuve (MESURÉ)** : `/ads/next` à 500 ms → `session_start` 508 ms ; à 2 000 ms → 2 009 ms, handler MCP démarré à 2 008 ms. Prototype à 1 000 ms : 1re requête LLM à 1 020 → 7 ms, toujours 1 appel publicitaire.
- **Correction (src/)** : garder `await getToken()` (nécessaire à `launchToken`), ne plus attendre l'affichage.

```ts
launchToken = await Promise.resolve(deps.getToken()).catch(() => undefined);
void renderBanner(ctx, "launch", true).catch(() => {});
void renderMeter(deps, ctx, { me: opts.initialMe?.() }).catch(() => {});
```

- **Gain** : la durée de `/ads/next` + impression, à chaque lancement et changement de session. Le code prévoit jusqu'à 4 s d'attente Gravity côté serveur (`ads/api.ts:41`).
- **Effort** S. **Risque** faible à moyen, **à valider par le propriétaire** : si le premier message part avant l'arrivée de la publicité, `x-freepi-ad-token` (`AD_TOKEN_HEADER`) part avec la requête suivante au lieu de la première. C'est déjà le cas pour toutes les publicités `user_message`, non attendues. L'impression et le nombre d'appels ne changent pas.
- **Tests** : publicité lente et handlers suivants démarrés aussitôt ; `/new` pendant une publicité en vol ; jeton transmis exactement une fois.

### H3 — Deux `GET /me` identiques en série avant un message sur modèle premium

- **Où** : `src/commands.ts` (hooks `input`), `src/saved-credits.ts` (délai 3 s), `src/big-turn.ts` (délai 5 s), câblage `src/pi-launch.ts:1042` et `:1049`.
- **Fréquence** : chaque message utilisateur, pas chaque tour.
- **Preuve (MESURÉ, `/me` = 150 ms, 7 répétitions, Entrée → requête LLM)** : `premium_only` 313 ms (2 appels) ; `free` 162 ms (1 appel) ; `free_unlimited` 8 ms (0 appel). Pire cas LU DANS LE CODE : 3 + 5 = 8 s si `/me` est bloqué.
- **Correction (src/, dans `pi-launch.ts`)** : une promesse `/me` partagée entre les deux gardes, valable 2 s et invalidée au changement de jeton ; chaque garde garde son propre délai.
- **Gain (MESURÉ, prototype)** : 313 → 159 ms sur premium. Rien sur `free` : ce contrôle doit précéder l'envoi.
- **Effort** S. **Risque** faible : si un dialogue s'ouvre entre les deux contrôles, la durée de 2 s force une relecture. Un `/me` de moins par message ; l'effet serveur connu de `/me` (`return_bonus_card_shown`, une fois par utilisateur, `run.ts:363`) a déjà eu lieu au démarrage.
- **Tests** : un seul `/me` par envoi ; relecture après un dialogue long ; échec de `/me` = envoi, comme aujourd'hui.

### H4 — `turn_end` reconstruit le contexte complet 5 fois par tour (CPU, déchets mémoire)

- **Où** : `runner.js:759` (`emitBoundary`) appelle `buildContext` une fois au départ, puis **après chaque handler**, même sans modification. Chaque appel (`agent-session.js:616`, `:605`) crée un `SessionManager` en mémoire, réindexe toute la branche, projette et convertit.
- **Complexité** : O(n × (handlers + 1)), soit 5 constructions (6 pour un invité). Même mécanisme pour `agent_before_settle`. Aucun handler du projet ne lit `event.context`.
- **Preuve (MESURÉ, 25 répétitions, deux séries)** :

| Messages | Actuel | Avec mémo |
|---|---|---|
| 200 | 0,7 à 1,2 ms | 0,2 à 0,3 ms |
| 1 000 | 2,3 à 4,0 ms | 0,5 à 0,6 ms |
| 4 000 | 8,9 à 9,4 ms | 1,7 à 1,8 ms |

- **Correction (monkey-patch à l'exécution)** sur `AgentSession.prototype._buildBoundaryContext` : renvoyer le résultat précédent si `drafts` est vide et si rien n'a changé.

```js
const key = `${boundary}|${sm.getLeafId()}|${sm.getEntries().length}|${this._pendingCustomMessages.length}|${this.agent.peekQueuedMessages().length}`;
if (drafts.length === 0 && this.__bk === key) return this.__bv;
```

- **Gain** : environ 80 % de ce poste, soit 2 à 7 ms par tour en longue session, et 4 index complets de moins à collecter. Invisible face au réseau, utile en CPU cumulé.
- **Effort** S. **Risque** faible à moyen : méthode privée du SDK ; vider le mémo après la frontière pour ne pas retenir l'historique. Une extension utilisateur qui modifierait `event.context` en place verrait un objet partagé.
- **Tests** : `reasoning-stall`, `loop-guard`, `error-notice` (brouillons et `continue`) ; ajout d'entrée par un handler → reconstruction.

### H5 — `before_provider_headers` hache tous les messages utilisateur à chaque requête

- **Où** : `ads/index.ts:157` → `latestPairIsPrivate` → `privateMessageIndexes` (`ads/api.ts:158`), SHA-256 du texte de **chaque** message utilisateur de la branche.
- **Preuve (MESURÉ, 25 répétitions)** : 0,2 ms (200 messages), 0,2 à 0,4 ms (1 000), 0,7 à 1,0 ms (4 000). Avec 50 messages utilisateur de 50 Ko (gros collages) : 8,4 à 9,8 ms.
- **Correction (src/)** : mémoriser l'empreinte et le nom de skill par objet message (`WeakMap`). La règle de confidentialité ne change pas.
- **Gain (MESURÉ)** : 0,36 → 0,13 ms à 1 000 messages ; 9,8 → 0,01 ms avec les gros collages.
- **Effort** S. **Risque** faible, si un message persisté n'est jamais modifié en place. `_replaceMessageInPlace` le fait à `message_end`, avant persistance : à couvrir par un test.

### H6 — Émission : `ctx` et instantané créés même sans handler

- **Où** : `runner.js:813`, `:87`, `:613`.
- **Preuve (MESURÉ, 15 × 20 000 émissions)** : `message_update` 2,55 → 1,24 µs ; événement sans handler 2,71 → 0,41 µs.
- **Correction (patch SDK au build, ou monkey-patch de `ExtensionRunner.prototype.emit`)** : sortir avant toute allocation si aucun handler ; ne parcourir que les extensions concernées ; `await` seulement si le handler renvoie une promesse.
- **Gain** : 1,3 ms pour 1 000 deltas. **Marginal**, à faire seulement avec d'autres patchs du SDK. **Effort** S. **Risque** : supprimer l'`await` change l'ordre des microtâches ; le conserver si un test bouge.

### H7 — Clone profond du contexte à chaque requête

- **Où** : `runner.js:1008`. Le seul handler `context` du projet (`skill-tool.ts:412`) ne modifie pas les messages et ne sert qu'en reprise après débordement.
- **Preuve (MESURÉ)** : Bun, 0,4 ms et +0,20 Mo de tas à 1 000 messages (1,9 Mo de JSON), 2,0 ms et +0,79 Mo à 4 000. Node 24, 5,7 ms et +2,1 Mo, puis 29 ms et +8,4 Mo.
- **Correction** : n'enregistrer le handler de skill-tool que pendant la reprise (`pi.on` renvoie une fonction de désinscription), et patcher `emitContext` pour renvoyer `messages` s'il n'y a ni `context` ni `context_with_system`.
- **Gain** : faible sous Bun (cible principale), réel sous Node en longue session.
- **Effort** M. **Risque moyen** : le clone protège l'historique d'une mutation en aval. Je n'ai pas prouvé que `pi-ai` ne modifie jamais ses messages d'entrée : à vérifier (gel profond en test) avant tout changement.

### H8 — Recherche de skill après compaction, attendue avant le message

- **Où** : `skill-tool.ts:396`, `revalidateLatest`. Seulement si un skill est épinglé et après une compaction ou une reprise de session compactée. 1 requête, parfois 2, avec 4 s de délai maximal chacune (LU DANS LE CODE, non mesuré).
- **Correction possible** : la lancer dès `session_compact` et la consommer à `before_agent_start`.
- **Gain** : un aller-retour, rarement. **Effort** M. **Risque** : la validation contre les rappels serait un peu plus ancienne. Priorité basse.

## Intervalles et minuteurs au repos

| Minuteur | Où | Au repos |
|---|---|---|
| Phase de travail, 1 s | `src/tool-view.ts:462` | arrêté à `agent_end`, `agent_settled` et `session_shutdown` ; actif seulement pendant un run, et n'écrit que si le texte change |
| Envoi des compteurs `ask_user` | `src/choice-tool.ts:159` | ponctuel, `unref`, seulement s'il y a des compteurs |
| Alerte « réponse lente », 16 s | `src/upgrade-notice.ts:64` | annulé dès les en-têtes reçus |
| Note de compaction, 250 ms | `src/header.ts:224` | ponctuel |
| Maintien du cache de prompt | `SDK/core/cache-warmer.js:200` | inactif pour les modèles free-pi (aucun `promptCache` déclaré) |
| Pixel Gravity | `@gravity-ai/api` | aucun `setInterval` dans le module |
| Surveillance de la branche git | `SDK/core/footer-data-provider.js` | `fs.watch` ; interrogation (1 s, 250 ms) seulement dans les cas prévus par `shouldPollGitHead` ou pour les dépôts reftable |

**Aucun `setInterval` du périmètre n'est actif au repos** (LU DANS LE CODE ; CPU au repos du binaire non mesuré).

## 4. Pistes écartées

- **Relais SSE d'upgrade-notice** : 0,87 µs par morceau (5 000 morceaux, 15 répétitions), soit environ 1 ms pour 1 000 deltas.
- **Handler `message_update`** : 0,7 µs, déjà minimal.
- **Lecture de `.git/HEAD` à chaque `turn_end`** (`header.ts:248`) : E/S synchrone, mais 0,06 à 0,08 ms. Redondante avec la surveillance du pied de page, sans gain visible.
- **MCP sur `tool_call`** (`getAllTools()` reconstruit la liste) : 0,05 à 0,08 ms par appel.
- **tool-outcomes, output-limit, loop-guard, reasoning-stall, compact-fallback, guest-notes** : quelques µs ou exécution rare.
- **Attentes des dialogues** (loop-guard à 40 tours, offres d'error-notice, commandes destructrices) : voulues.
- **Publicité `user_message`** : déjà non attendue. Rien à gagner.
- **Second `/me` par tour des invités** (`commands.ts:470`, variante « treatment ») : non attendu. Le fusionner avec celui de H1 économiserait une requête, pas de temps.
- **Réutiliser le dernier `/me` du pied de page pour les gardes de crédits** : gagnerait un aller-retour sur `free`, mais le solde pourrait avoir changé dans une autre session. Ce n'est pas un comportement identique.

## 5. Méthode et limites

Scripts dans `/tmp/pi-sdk-MHgxqx/bench/extensions/`, lancés sous `flock` avec le HOME jetable et Bun 1.5.0 :

- `harness.ts` : vraie `AgentSession` et toutes les extensions de `buildRuntimeOptions()`, serveur factice sur 127.0.0.1.
- `list.ts` (ordre des handlers), `handlers.ts` et `handlers.log` (coût par handler), `e2e-me.ts` (H1), `e2e-start.ts` (H2, H3, `/me` bloqué), `proto.ts` (prototypes H1 à H3), `micro.ts` et `api-cached.ts` (H4 à H7), `clone-node.mjs` (Node 24).

Limites :

- **La latence réelle de `/me` et `/ads/next` n'est pas mesurée** (interdit par le brief). Les gains H1 à H3 sont exprimés en fonction de cette latence.
- Session sans TUI : le coût des redessins déclenchés par `setStatus` et `setWidget` n'est pas compté. Un thème est chargé dans le harnais ; sans lui, `renderMeter` lève une exception et `session_start` paraît plus rapide qu'en réalité.
- Le parcours `InteractiveMode` de H2 est lu dans le code ; la mesure porte sur `bindExtensions()` puis `prompt()`.
- Hors H7, mesures sous Bun uniquement, code source non minifié, sans persistance sur disque.
- Machine partagée : le verrou protège des autres mesures, pas de toute activité. Les écarts entre deux séries atteignent 40 % sur les micro-bancs (fourchettes données).
- Historiques synthétiques : résultats d'outils de 3 Ko, un message utilisateur tous les 10 tours, sans image.
