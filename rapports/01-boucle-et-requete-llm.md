# 01 — Cœur de la boucle agentique et requête LLM

Chemins abrégés : `core/` = `pi-agent-core/dist`, `ai/` = `pi-ai/dist`, `ca/` = `pi-coding-agent/dist/core` (SDK pi 1.2.0) ; `src/` = le projet.
Statuts : **MESURÉ**, **ESTIMÉ**, **LU** (dans le code).

## 1. Résumé

1. **B1, le gain le plus sûr** : chaque tour attend la réponse de `GET /me` (compteur de crédits) avant d'envoyer la requête LLM suivante. Coût : un aller-retour réseau par tour, 6,5 s au pire. MESURÉ. Le fichier est dans la liste protégée d'`AGENTS.md` : **accord du propriétaire nécessaire**.
2. **B2** : si le serveur termine la réponse HTTP ne serait-ce que 1 ms après `[DONE]`, la connexion est jetée et rouverte à chaque tour. MESURÉ sur serveur local ; comportement du vrai serveur inconnu.
3. **B3** : l'analyse des arguments d'outils pendant le streaming est quadratique : 0,6 s de CPU pour un `write` de 20 Ko, 3,7 s pour 40 Ko. MESURÉ.
4. Le reste du CPU local est faible : environ 10 ms par tour en début de session, 35 ms avec 2,4 Mo d'historique. Le préfixe de prompt est stable.
5. Au-delà, la latence dépend surtout du nombre de tours et du volume envoyé (B4, B5).

## 2. Fonctionnement actuel

- **Boucle** : `core/agent-loop.js`, `runLoop`. Un tour enchaîne `prepareNextTurn` → `prepareRequest` → `streamAssistantResponse` → `executeToolCalls` → `finishTurn` → `turn_end`. Chaque étape est attendue, et chaque écouteur aussi (`core/agent.js`, `processEvents`).
- **Outils** : exécution parallèle par défaut. Les préparations (validation, garde-fous) sont séquentielles, puis les exécutions partent ensemble. Un seul outil `sequential` rend tout le lot séquentiel ; dans le projet, seul `ask_user` l'est (`src/choice-tool.ts:200`).
- **Fournisseur** : `src/provider.ts` déclare `openai-completions`, soit `ai/api/openai-completions.js` par-dessus le SDK `openai` 7.19.0, qui fait l'analyse SSE.
- **Par tour** : tout l'historique est reprojeté, converti, sérialisé et renvoyé. C'est O(n), inhérent à l'API Chat Completions.
- **Par delta** : une copie superficielle du message et un événement attendu ; pas de copie de l'historique.
- **Taille fixe du prompt** (MESURÉ, sans MCP ni AGENTS.md utilisateur) : prompt système 7 934 caractères, 15 outils 11 990 caractères, soit environ 5 000 tokens (ESTIMÉ à 4 caractères par token).

## 3. Constats classés par gain

### B1 — `/me` bloque chaque tour

- **Où** : `src/vendor/pi-ads/index.ts:252-256`, `await renderMeter(deps, ctx)` dans `turn_end`. Ce gestionnaire est attendu par `finishTurn` (`ca/agent-session.js`, `_dispatchTurnEndBoundary`), donc avant la requête suivante. Délai maximal : `REQUEST_TIMEOUT_MS = 6_500` (`src/vendor/pi-ads/api.ts:42`).
- **Fréquence** : chaque tour, y compris entre deux appels d'outils.
- **Preuve (MESURÉ)** : vraie `AgentSession`, 19 extensions, serveur simulé local, Bun 1.5.0, 8 tours, une exécution par cas, 7 écarts par exécution.

| Délai simulé de `/me` | Écart fin de réponse → requête suivante, actuel | Prototype | Durée totale actuelle | Prototype |
|---|---|---|---|---|
| 100 ms | 116 à 147 ms | 6 à 8 ms (42 au 1er tour) | 1 149 ms | 236 ms |
| 300 ms | 316 à 350 ms | 8 à 15 ms (48 au 1er tour) | 2 733 ms | 286 ms |

- **Correction (`src/`)** : ne plus attendre, avec une seule requête en vol et au plus une en attente.

```ts
let meterRun: Promise<void> | undefined;
let meterAgain: ExtensionContext | undefined;
const refreshMeter = (ctx: ExtensionContext): void => {
  if (meterRun) { meterAgain = ctx; return; }
  meterRun = renderMeter(deps, ctx).catch(() => {}).finally(() => {
    meterRun = undefined;
    const next = meterAgain; meterAgain = undefined;
    if (next && !stopped) refreshMeter(next);
  });
};
pi.on("turn_end", (_event, ctx) => { /* bannière inchangée */ refreshMeter(ctx); });
```

- **Gain** : un aller-retour `/me` par tour. Sur 30 tours à 150 ms, environ 4,5 s (ESTIMÉ).
- **Effort** S. **Risque** faible : `/me` alimente l'affichage et le cache d'allocation local ; les en-têtes publicitaires, `/ads/next` et les impressions ne changent pas.
- **À valider** : si les tours sont plus rapides que `/me`, des lectures sont regroupées (2 au lieu de 8 dans l'essai). Si le serveur s'appuie sur la fréquence de `/me`, retirer le regroupement. Le compteur peut aussi s'afficher un instant après la fin du tour.
- **Tests** : 184 réussis, 2 ignorés, 0 échec sur les suites pi-ads, `pi-patches-contract` et `allowance-counter` avec le prototype. À ajouter : `turn_end` rend la main alors que `/me` ne répond pas ; pas d'écriture après `session_shutdown`.

### B2 — Connexion HTTP jetée après `[DONE]`

- **Où** : `openai/core/streaming.mjs`. À `[DONE]`, le SDK sort de la boucle et appelle `reader.cancel()` sur un corps pas encore terminé ; le client HTTP ferme alors la socket.
- **Preuve (MESURÉ)** : vrai `stream()` de pi-ai, HTTP/1.1 local, 8 requêtes successives, une exécution par cas.

| Fin HTTP après `[DONE]` | Bun actuel | Bun prototype | Node 24 actuel | Node 24 prototype |
|---|---|---|---|---|
| même envoi | 1 connexion | — | 2 | — |
| 1 ms | 8 | 2 | — | 2 |
| 5 ms | 8 | 2 | — | 2 |
| 30 ms, sans pause | 8 | 6 | 9 | 5 |
| 30 ms, 100 ms entre requêtes | 8 | 1 | — | 1 |

- **Correction (`src/model-runtime.ts`)** : passer un `fetch` enveloppé dans les options de `streamSimple`, pour les fournisseurs free-pi seulement. Quand le corps SSE est annulé sans que le signal soit interrompu, lire la fin en arrière-plan pendant 1 s au plus, puis annuler. Prototype : `drainingFetch` dans `conn.mts`.
- **Gain** : TCP + TLS par tour, soit 2 à 3 allers-retours, 100 à 300 ms à 50-100 ms de RTT (ESTIMÉ). **Nul si le serveur envoie `[DONE]` et la fin dans le même paquet.**
- **Effort** S/M. **Risque** faible ; l'annulation par l'utilisateur doit rester immédiate.
- **À vérifier d'abord** : compter les connexions vers le serveur pendant une vraie session (`ss -tnp` à chaque tour, ou journaux serveur).
- **Tests** : réutilisation avec fin retardée ; annulation en cours de flux ; serveur qui ne ferme jamais.

### B3 — Analyse quadratique des arguments d'outils

- **Où** : `ai/api/openai-completions.js:441`. À chaque delta, `parseStreamingJson(block.partialArgs)` relit tout depuis le début (`ai/utils/json-parse.js`) : `JSON.parse` échoue, `repairJson` parcourt caractère par caractère, puis `partial-json` recommence.
- **Preuve (MESURÉ)** : `write` simulé, 12 caractères par delta ; 3 répétitions, médiane.

| Arguments | Deltas | Bun actuel | Bun borné | Node actuel | Node borné |
|---|---|---|---|---|---|
| 5 Ko | 441 | 36 ms | 5,7 ms | 77 ms | 9,6 ms |
| 20 Ko | 1 743 | 630 ms | 31 ms | 825 ms | 43 ms |
| 40 Ko | 3 483 | 3 680 ms | 87 ms | — | — |

  À 60 Ko, le script n'a pas fini dans sa limite de 60 s (attente du verrou comprise) : pas de chiffre. Des deltas de 4 caractères tripleraient environ le nombre d'analyses (ESTIMÉ).
- **Correction (patch SDK dans `install.sh`)** : n'analyser que si 80 ms se sont écoulées **et** que le texte a grandi de 2 %. L'analyse finale complète existe déjà dans `finishBlock` (ligne 261) : les arguments exécutés ne changent pas.

```js
const now = performance.now(), len = block.partialArgs.length;
if (now - (block.parsedAt ?? -Infinity) >= 80 && len >= (block.parsedLen ?? 0) * 1.02) {
  block.arguments = parseStreamingJson(block.partialArgs);
  block.parsedAt = now; block.parsedLen = len;
}
```

  Supprimer `parsedAt` et `parsedLen` dans `finishBlock` **et** dans le `catch`, comme `partialArgs`, sinon ils finissent dans la session.
- **Gain** : CPU divisé par 6 à 42 selon la taille, et interface plus fluide pendant les gros `write`. Peu de temps réel gagné : 20 Ko représentent environ 5 000 tokens, donc des dizaines de secondes de génération.
- **Effort** S. **Risque** faible : l'aperçu de l'outil se met à jour par paliers. La cible `dist/` sous Node ne passe pas par `install.sh` : appliquer aussi le patch dans `scripts/build.ts`.
- **Tests** : arguments finaux identiques ; flux coupé au milieu ; aucun champ temporaire persisté.

### B4 — Réduire le nombre de tours

- **Où** : `src/agent-rules.ts` et consignes des outils. Aucune règle ne demande de grouper les appels directs indépendants ; seule la consigne `codemode` en parle, alors que la boucle les exécute déjà en parallèle.
- **Coût** : chaque tour évitable ajoute l'attente du premier token, l'aller-retour de B1 et le renvoi de tout l'historique.
- **Correction (`src/`)** : ajouter une règle d'environ 35 tokens :
  « When several reads, searches or checks do not depend on each other, issue them as separate tool calls in the same turn. »
  Demander aussi que `find_skill` parte avec les premières lectures : aujourd'hui il est demandé « before specialized work », ce qui peut coûter un tour entier.
- **Gain** : potentiellement le premier levier de latence, **non mesuré** : il dépend du modèle. À évaluer en A/B sur le nombre de tours par tâche.
- **Effort** S. **Risque** faible à moyen (comportement du modèle).

### B5 — Volume envoyé à chaque tour

- **Où** : `src/provider.ts:22-44`. Fenêtre annoncée de 850 000 tokens pour les modèles principaux ; compaction seulement à fenêtre − 16 384.
- **Conséquence** : le corps peut atteindre environ 3,4 Mo par requête, sans compression. MESURÉ : 2,46 Mo pour 1 000 messages. À 20 Mbit/s montants, 2,46 Mo prennent environ 1 s par tour (ESTIMÉ), en plus du traitement du prompt côté serveur.
- **Corrections possibles** :
  1. compacter plus tôt, par exemple vers 200 000 à 300 000 tokens, en option. Compromis réel : perte de détails et cache de prompt à reconstruire. À coordonner avec le rapport sur la compaction ;
  2. compresser le corps (`Content-Encoding: gzip`) **si le serveur l'accepte**. gzip niveau 1 prend environ 5 ms pour 2,4 Mo (MESURÉ) ; mon texte de test est trop répétitif pour donner un ratio utile.
- **Effort** S (seuil) ou M (compression, avec le serveur). **Risque** moyen.

### B6 — Reprises et délais d'attente

- **LU** : première reprise après 2 s, puis 4 s et 8 s (`ca/settings-defaults.js`) ; aucune reprise au niveau HTTP. Une coupure brève coûte donc au moins 2 s.
- **LU** : `HTTP_IDLE_TIMEOUT_MS = 900_000` (`src/provider.ts`) vise Savant 1.4 mais s'applique à tous les modèles. Un serveur muet peut bloquer un tour jusqu'à 15 min avant les en-têtes. Le délai effectif sur le corps sous Bun n'a pas été vérifié.
- **Correction (`src/`)** : `retry.baseDelayMs` vers 750 ms avec 4 essais ; passer `timeoutMs` par modèle dans `src/model-runtime.ts` (300 s hors Savant, par exemple).
- **À ne pas faire** : activer `retry.provider.maxRetries`. Il relancerait aussi les 429 de limite, que `src/error-notice.ts` évite volontairement de renvoyer.
- **Gain** : environ 1,25 s par incident passager ; borne les blocages rares. **Effort** S. **Risque** : un peu plus de charge serveur en cas de panne.

### B7 — Prompt fixe allégeable

- Section `docs` de pi : 1 331 caractères, avec des chemins vers la documentation de pi, alors que les règles disent « This CLI is Freepi, not pi ».
- `codemode` et `tool_search` : 2 088 caractères de définitions, surtout utiles avec un serveur MCP. `codemode` sert aussi à grouper des appels : à peser avec B4.
- **Gain** : environ 330 tokens pour `docs`, 520 pour les deux outils, sur 5 000 (ESTIMÉ). Faible si le cache de prompt fonctionne.
- **Effort** S (`docs`) à M (outils). **Risque** : ne pas faire varier la liste d'outils en cours de session, cela casserait le cache.

### B8 — Travail O(n) répété par tour

MESURÉ sous Bun, 14 tours par exécution :

| Historique | Corps | Écart médian entre tours | `finishTurn` | Projections de session |
|---|---|---|---|---|
| 20 messages | 0,07 Mo | 9,7 ms | 2,8 ms | 8,5 par tour |
| 400 messages | 0,99 Mo | 23,8 ms | 8,0 ms | 8,5 par tour |
| 1 000 messages | 2,46 Mo | 35,4 ms | 9,9 ms | 8,5 par tour |

- **`emitBoundary`** (`ca/extensions/runner.js:759`) reconstruit un gestionnaire de session en mémoire et tout le contexte avant le premier gestionnaire `turn_end`, puis après chacun : 5,4 fois par tour, 6,75 ms à 1 000 messages. Correction (monkey-patch) : contexte calculé à la demande, recalculé seulement si `entries` change. Gain d'environ 5 ms par tour (ESTIMÉ). Effort M.
- **`sanitizeSurrogates`** (`ai/utils/sanitize-unicode.js`) : l'expression régulière est lente sous Bun. Patch SDK : `if (text.isWellFormed()) return text;`. MESURÉ : 5,9 → 0,03 ms pour 2,1 M de caractères ASCII, 7,8 → 0,45 ms avec accents et emoji. Effort S, résultat identique.
- **Priorité basse** : quelques millisecondes face à des secondes de réseau.

## 4. Pistes écartées

- **Cache de prompt cassé par le client** : non. MESURÉ sur 8 tours : chaque requête reprend la précédente à l'identique, outils compris. Ce qui varie (`x-turn-id`, `x-freepi-tool-meta`) est dans les en-têtes. Aucune date dans le prompt ; `cwd` est en dernier.
- **`structuredClone` de l'historique** : le contournement de `src/session-resilience.ts` est inactif, car `src/skill-tool.ts:412` écoute `context`. Mais le clonage ne coûte que 1,6 ms par tour à 2,46 Mo sous Bun. Le supprimer donne 331 contre 345 Mo de RSS sur une seule exécution : non concluant. Sous Node, 5,9 ms à 2,4 Mo.
- **Coût par delta de texte** : 54 µs de CPU par delta, serveur simulé compris (5 000 deltas, médiane de 5). Négligeable à 100 tokens/s.
- **Conversion et sérialisation** : 8,8 ms et 2,2 ms pour 2,4 Mo sous Bun (médianes de 15). Une mise en cache par message ajouterait de la RAM pour quelques millisecondes.
- **Inactivité entre deux tours** : la connexion survit à 5,5 s de pause sous Bun et Node.
- **Réchauffage de cache (`CacheWarmer`)** : s'arrête aussitôt, les modèles free-pi ne déclarent pas `promptCache`. Aucune requête cachée (LU).
- **Exécuter les outils pendant le streaming** : risqué (garde-fous, arguments tronqués) pour des lectures de quelques millisecondes.

## 5. Méthode et limites

Scripts dans `/tmp/pi-sdk-MHgxqx/bench/boucle/`, lancés sous `flock`, `HOME` jetable, trafic uniquement vers `127.0.0.1` :

- `e2e.ts` (B1, stabilité du préfixe), `long.ts` (B8), `deltas.ts` (coût par delta) : vraie session, avec `session.ts` et `mock.ts` ;
- `args.ts` (B3), `conn.mts` (B2), `convert.mts` et `sane.ts` (conversion, B8) ;
- `repo-p/` : copie des sources avec le prototype de B1.

Limites :

- interface terminal absente : les coûts d'affichage s'ajoutent ;
- serveur simulé dans le même processus : les chiffres de CPU par tour l'incluent ;
- mesures sous Bun non compilé, pas avec le binaire final ;
- B1 et B2 : une exécution par cas. Le sens est net, les millisecondes sont indicatives ;
- latence réelle de `/me`, fin HTTP du vrai serveur, prise en charge de gzip et taux de cache réel : inconnus depuis ce dépôt ;
- B3 et B8 prototypés dans les scripts, pas intégrés au SDK ; B4 à B7 non prototypés.
