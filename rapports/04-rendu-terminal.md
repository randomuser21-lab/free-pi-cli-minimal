# 04 — Rendu du terminal pendant la boucle

## 1. Résumé

- **La limitation à 80 ms ne limite pas les images.** Elle espace les mises à jour du composant, mais chaque delta redemande une image : environ 64 images/s au lieu de 25. Pendant le streaming, cela coûte 46 % d'un cœur à 50 messages, 84 % à 2 000 et 94 à 106 % quand la réponse en cours dépasse 40 à 90 Ko (MESURÉ).
- **Correctif principal : fusionner les `message_update` à 80 ms dans `tui-perf.ts` (R1, effort S).** Avec R2 à R5, le CPU tombe à 24–32 % dans tous les cas mesurés, à écran identique sur la séquence de contrôle.
- **Bug visible (R1) :** si le modèle fait une pause, le dernier texte reçu n'est pas affiché tant qu'aucun autre événement n'arrive (constaté pendant 4,85 s).
- **Un simple clic dans l'historique désactive la fenêtre d'affichage** : 157 ms de gel à 500 messages, 547 ms à 2 000 (R6).
- **RAM : peu à gagner ici.** Les composants retiennent 0,9 Mo à 500 messages et 3,5 Mo à 2 000.

## 2. Fonctionnement actuel

Abréviations : `SDK` = `node_modules/@earendil-works/pi-coding-agent/dist`, `TUI` = `node_modules/@earendil-works/pi-tui/dist`, les autres fichiers sont dans `src/`. Le CLI tourne par défaut en plein écran (`pi-launch.ts:341`), donc avec `TuiAltScreen`.

**Par delta** : `handleEvent` (`SDK/modes/interactive/interactive-mode.js:2843-2870`) appelle `updateContent`, met à jour les arguments des outils, puis appelle `ui.requestRender()` sans condition. `stream-perf.ts:399-430` retient `updateContent` à 80 ms, mais pas le `requestRender()`.

**Par image** : `requestRender` → `scheduleRender` (`TUI/tui.js:633-668`, 16 ms minimum entre deux images) → `doRender` (`TUI/tui-alt-screen.js:1439`) → mise en page → rendu du chat (`retry-failed-line.ts:232-422`) → comparaison ligne à ligne → une seule écriture synchronisée.

**Image propre ou sale** : seul le spinner laisse le chat « propre » (`tui-perf.ts:68-107`). Toute autre demande, frappe clavier comprise, le marque « sale » : la clé de cache de **tous** les enfants est alors recalculée.

**Ce qui dépend encore d'une taille totale**

| Travail | Proportionnel à | Quand |
|---|---|---|
| Clés de cache, plan de repli, `Map`, `Set` (`retry-failed-line.ts:254-336`) | nombre de messages | chaque image sale |
| Tableau des lignes du chat, concaténation du document | nombre de lignes | chaque image (0,1 à 0,25 ms à 10 500 lignes) |
| `stripTerminalSequences` sur le message (`thinking-fold.ts:109-121`) | taille du message en cours | chaque image sale |
| Mémo de largeur vidé (`retry-failed-line.ts:412`) | taille du message en cours | presque chaque image sale |
| Découpage en blocs, analyse mermaid | taille du message en cours | chaque mise à jour (80 ms) |

**Efficacité des caches (MESURÉ)**
- Image du spinner : 0,4 à 0,6 ms quel que soit l'historique. Ce cache est efficace.
- Lignes des anciens messages : elles sont bien réutilisées. Le coût restant est le calcul des clés, pas le dessin.
- Blocs Markdown : efficace jusqu'à environ 90 Ko, puis effondrement (R5).

## 3. Constats classés par gain

Conditions communes : Bun 1.5.0, terminal factice 120×40, vrai `InteractiveMode` et vrais patches du projet. « CPU » = part d'un cœur, pour tout le processus, sur 6 s de streaming à 100 deltas/s de 12 caractères. Une exécution par cas : l'écart entre deux exécutions proches atteint 3 à 4 points. Ces deltas arrivent plus vite que chez beaucoup de modèles ; le gain de R1 diminue avec le débit et s'annule sous environ 12 deltas/s.

### Bilan cumulé (MESURÉ)

| Cas | Actuel | R1 seul | R1 à R5 |
|---|---|---|---|
| 50 messages, réponse courte | 46,5 % | 31,4 % | 30,3 % |
| 500 messages, réponse courte | 63,5 % | 31,3 % | non mesuré avec la version finale (25,8 % avec R1 + R2) |
| 2 000 messages, réponse courte | 83,9 % | 46,5 % | 23,8 à 27,1 % |
| 500 messages, réponse déjà à 40 Ko | 89,9 à 94,1 % | non mesuré | 24,5 à 30,8 % |
| 500 messages, réponse déjà à 90 Ko | 106,4 % (43 images/s) | non mesuré | 32,4 % |
| 500 messages, réflexion masquée | 45,8 à 47,0 % | 19,6 % | 20,3 % |

Le banc sans aucun `message_update`, spinner actif, consomme déjà 8 %.

Dans la dernière colonne, seuls 27,1 % (2 000 messages) et 30,8 % (40 Ko) viennent de la version finale du prototype. Les autres valeurs viennent de versions précédentes, qui incluaient aussi R8 ; celle de la réflexion masquée n'avait pas encore R4. L'écart entre versions est du même ordre que le bruit.

### R1 — Chaque delta déclenche une image, et le dernier texte peut rester invisible

- **Où** : `tui-perf.ts:157-173` (point d'insertion), `stream-perf.ts:421-429`, `SDK/modes/interactive/interactive-mode.js:2843-2870`.
- **Problème** : (a) environ 64 images/s, dont la plupart n'ont rien de nouveau à montrer ; (b) le minuteur de `stream-perf` met le composant à jour sans appeler `requestRender()`. Le spinner, lui, réaffiche l'ancien chat en cache.
- **Fréquence** : chaque delta.
- **Preuve (MESURÉ)** : tableau ci-dessus (`live.ts`). Pour (b), `perdu.ts` envoie trois deltas puis plus rien : l'écran montre « DEBUT » pendant les 4,85 s observées, alors que le composant contient « DEBUT MILIEU FIN ».
- **Correction (`src/`, dans l'enveloppe de `handleEvent`)** :

```ts
if (e.type !== "message_update") { if (pend) flush(); return orig(e); }
pend = e;
const el = performance.now() - last;
if (el >= 80) return flush();
timer ??= setTimeout(flush, 80 - el);   // flush → orig(pend) → requestRender()
```

- **Gain attendu** : CPU de 63,5 à 31,3 % (500 messages) et de 83,9 à 46,5 % (2 000). Le texte apparaît au plus 80 ms après réception, au lieu d'un délai non borné.
- **Effort** : S. **Risque** : faible. Vider l'événement en attente avant tout autre événement, sans céder la main entre les deux ; annuler le minuteur à l'arrêt. Le prototype utilisait `await flush()` : préférer l'appel synchrone ci-dessus, non testé tel quel.
- **Test** : trois deltas puis silence, le texte complet doit être à l'écran sous 100 ms ; ordre conservé avec `message_end` et `tool_execution_start` ; nombre d'images borné pour 100 deltas.
- **Repli minimal** si R1 est refusé : appeler `requestRender()` à la fin de la mise à jour différée. Cela corrige (b) sans gain de CPU.

### R2 — Chaque image sale recalcule les clés de tout l'historique

- **Où** : `retry-failed-line.ts:254-336`, `chat-cache.ts:40-115`.
- **Problème** : O(nombre d'enfants) par image, alors que seule la fin de la conversation change pendant le streaming.
- **Preuve (MESURÉ, 200 images, médiane)** :

| Messages (enfants) | Image sale sans changement | Streaming, actuel | Streaming, prototype |
|---|---|---|---|
| 50 (68) | 0,5 à 0,6 ms | 1,5 ms | 1,7 ms |
| 500 (628) | 1,8 à 1,95 ms | 1,7 à 2,7 ms | 1,6 à 1,7 ms |
| 2 000 (2 503) | 4,9 à 5,8 ms | 6,1 à 7,0 ms | 1,6 à 2,2 ms |

  Au profil, `walk`, `chatCacheKey` et la comparaison des clés dominent.
- **Correction (`src/`)** : distinguer « sale en fin de liste » de « tout sale ». Pour `message_update` et `tool_execution_update`, réutiliser les hauteurs du préfixe hors écran et ne parcourir que la suite. `invalidate`, `removeChild`, `clear` et un changement de largeur ou de défilement forcent le parcours complet.

```ts
const skip = !fullDirty && sameViewport
  ? Math.min(firstVisible, prevLayout.length, all.length - 32) : 0;
```

- **Gain attendu** : avec R1, de 46,5 à 27,7 % de CPU à 2 000 messages. Rien à 50 messages.
- **Limite** : une frappe clavier reste en parcours complet (environ 5 à 6 ms à 2 000 messages), sauf à traiter aussi ce cas.
- **Effort** : M. **Risque** : moyen, une modification hors écran sans invalidation serait affichée en retard.
- **Test** : comparer écran et hauteur avec un rendu complet sur une séquence mêlant streaming, outils, défilement, ctrl+t et compaction.

### R3 — Le message en cours est décodé caractère par caractère à chaque image

- **Où** : `thinking-fold.ts:110`, `:115`, `:188`, `:192`.
- **Problème** : `stripTerminalSequences` est appliqué à toutes les lignes du message pour trouver le libellé « Thinking… ».
- **Preuve (MESURÉ)** : à 60 Ko, environ 94 % du temps d'une image sans nouveau contenu, qui coûte 7,4 à 9,2 ms.
- **Correction (`src/`)** :

```ts
const isLabel = (l: string) =>
  l.includes(THINKING_LABEL) && stripTerminalSequences(l).trim() === THINKING_LABEL;
```

- **Gain attendu** : image sans nouveau contenu à 60 Ko, de 7,4–9,2 à 1,7 ms (mesuré avec R2).
- **Effort** : S. **Risque** : très faible, tant que le libellé n'est jamais coupé par une séquence de couleur. **Test** : les tests actuels de `thinking-fold`, plus un libellé stylé.

### R4 — Le mémo de largeur est vidé à presque chaque image sale

- **Où** : `retry-failed-line.ts:396-412`.
- **Problème** : `evicted = true` est posé pour tout enfant hors écran parmi les 32 derniers, même si aucune ligne mémorisée n'est libérée. `clearClamp()` efface alors les largeurs de tout le message en cours, remesurées à l'image suivante.
- **Preuve (MESURÉ)** : 86 passages dans cette branche pour 40 images, dus à une ligne d'une seule rangée (`evict2.ts`). Image sans nouveau contenu à 90 Ko, R3 déjà appliqué : 15,1 à 22,5 ms avant, 1,9 à 2,1 ms après.
- **Correction (`src/`)** :

```ts
const had = drawn.has(child) || renderedChildren.has(child);  // avant les delete
if (had) evicted = true;
```

- **Gain attendu** : nul sous 60 Ko environ, décisif au-delà. **Effort** : S.
- **Risque** : le mémo vit plus longtemps ; il reste borné à 20 000 entrées (`footer-align.ts:382`). **Test** : compter les vidages sur des images identiques.

### R5 — Le Markdown en streaming refait un travail proportionnel au message

Trois causes, indépendantes de R1 à R4.

**a) Analyse mermaid sans mermaid.** `SDK/modes/interactive/components/mermaid.js:46-75` analyse tout le texte à chaque mise à jour, puis le reconstitue. Correction par patch à l'exécution dans `installPiPatches` (`pi-launch.ts:972`) :

```ts
mode.mermaidMarkdownTransformer = (md, c) => (/mermaid/i.test(md) ? orig(md, c) : md);
```

**b) Cache de blocs trop petit.** `stream-perf.ts:315` évince le plus ancien au-delà de 800 blocs. Un message plus long relit tout dans l'ordre, donc chaque bloc est évincé juste avant d'être relu. Porter la limite à 8 000 et celle des lignes de code (`:239`) à 20 000. Le cache est vidé à la fin du message.

**c) Réflexion affichée (ctrl+t) non couverte.** `wrapChildren` (`stream-perf.ts:377-384`) ignore le Markdown placé dans une `MouseRegion`. Il faut l'envelopper aussi, avec un cache par enfant, car `cache.last` n'a qu'une place.

**Preuve (MESURÉ, médiane ; a et b : image complète avec mise à jour ; c : composant seul)** :

| Taille | a + b, actuel | a + b, avec R2 à R5 | c, actuel | c, corrigé |
|---|---|---|---|---|
| 4 Ko | 2,7 à 3,0 ms | 1,6 ms | 4,1 ms | 3,5 ms |
| 20 Ko (c : 30 Ko) | 5,9 à 7,4 ms | 1,5 ms | 30 ms | 0,6 ms |
| 60 Ko | 15,7 à 19,6 ms | 2,6 ms | 68 ms | 1,0 ms |
| 120 Ko | **142 ms** | 4,2 ms | non mesuré | non mesuré |

À 120 Ko, une mise à jour dure plus que l'intervalle de 80 ms : le CLI ne suit plus.

- **Effort** : S pour a et b, S à M pour c.
- **Risque** : a) sans mermaid, la reconstitution peut normaliser certains caractères (fins de ligne) ; à vérifier sur du CRLF. b) mémoire temporaire pour les très longs messages, non mesurée. c) clics sur la zone de réflexion à retester.
- **Test** : rendu final identique ; coût d'une mise à jour à 120 Ko inférieur à 3 fois celui à 20 Ko.

### R6 — Un clic simple rend tout l'historique et désactive la fenêtre

- **Où** : `retry-failed-line.ts:209`, `TUI/tui-alt-screen.js:1140-1165`.
- **Problème** : un appui pose `selectionAnchor` et `selectionFocus` au même point. Après un clic sans glisser qu'aucun composant ne traite, ils restent posés. `readViewport()` y voit une sélection et repasse en rendu complet, jusqu'à ce que la sélection soit effacée.
- **Preuve (MESURÉ, vraies séquences souris, `clic.ts`)** :

| Messages | Image avant | Image après l'appui | Images suivantes |
|---|---|---|---|
| 50 | 1,5 ms | 23 ms | 1,0 ms |
| 500 | 2,8 ms | **157 ms** | 3,6 ms |
| 2 000 | 6,3 ms | **547 ms** | 11,4 ms |

  Le tas JS passe de 30,1 à 34,0 Mo à 2 000 messages, de 24,8 à 26,0 Mo à 500.
- **Correction (`src/`, NON PROTOTYPÉE)** : dans `readViewport()`, ne considérer la sélection comme active que si l'ancre et le focus diffèrent.
- **Gain attendu (ESTIMÉ)** : plus de gel sur un clic simple. Un vrai glisser paie toujours le rendu complet.
- **Effort** : S. **Risque** : moyen, la copie d'une sélection qui sort de l'écran doit rester exacte. **Test** : clic seul, glisser avec défilement automatique, double et triple clic, copie.

### R7 — Le spinner consomme 4 points de CPU pendant l'attente du modèle

- **Où** : `SDK/modes/interactive/components/status-indicator.js`, `TUI/components/loader.js` (80 ms).
- **Preuve (MESURÉ, 500 messages, 12 s, `wait.ts`)** :

| État | CPU | Images/s | Octets/s |
|---|---|---|---|
| Repos, sans agent | 1,2 % | — | — |
| Spinner actuel | 5,4 % | 13,4 | 5 600 |
| Spinner, rendu neutralisé | 1,6 % | — | — |
| Spinner à 240 ms | 3,3 % | 5,2 | 2 200 |

- **Correction (`src/`)** : `ctx.ui.setWorkingIndicator({ …, intervalMs: 160 })` ou 240. Le changement est **visible**, donc à faire valider.
- **Gain attendu** : environ 2 points à 240 ms, utile surtout sur batterie ou en SSH. **Effort** : S. **Risque** : esthétique. **Test** : nombre d'images par seconde en attente.

### R8 — Les lignes terminées du tour en cours sont redessinées à chaque image

- **Où** : `chat-cache.ts:109-111`, `thinking-fold.ts:162`, `retry-failed-line.ts:304`.
- **Problème** : tant que le tour est ouvert, ses lignes n'ont pas de clé de cache.
- **Preuve (MESURÉ, tour de 50 outils)** : 2,4 à 2,5 ms par image, 1,0 ms avec des clés pour les lignes terminées. Sans cette partie, R2 à R5 donnent déjà 1,9 ms.
- **Statut : à ne pas reprendre tel quel.** Mon prototype casse un test (`chat-cache.test.ts:167`, « the running turn is never cached ») et 7 images sur 242 diffèrent du rendu actuel. Le gain restant, environ 0,9 ms par image, ne justifie pas ce risque maintenant.
- **Effort** : M. **Risque** : élevé.

### Ordre conseillé

1. R1, R3, R4, R5a et R5b : petits changements, l'essentiel du gain sur les sessions courantes.
2. R6 : à prototyper, gain très perceptible.
3. R2 et R5c : pour les longues sessions et la réflexion affichée.
4. R7 si le changement visuel est accepté. R8 : laisser de côté.

## 4. Pistes écartées

- **Porter l'intervalle minimal entre images de 16 à 40 ms** : aucun gain une fois R1 appliqué (32,4 contre 31,3 %).
- **Mémoire des composants** : 0,9 Mo à 500 messages, 3,5 Mo à 2 000.
- **Cache de la carte publicitaire et du pied de page** : 33 à 36 µs et 31 à 37 µs par image, soit au plus 0,45 % de CPU. Ne pas toucher au code publicitaire pour cela. Aucune animation permanente n'y a été trouvée.
- **Minuteur de phase à 1 s** (`tool-view.ts:462`) : une image par seconde, seulement pendant un tour.
- **Statistiques du pied de page** : déjà en cache dans le SDK.
- **Rendu final avec coloration syntaxique** : 45 à 80 ms pour 60 Ko, une fois par message.
- **Coloration des messages de moins de 4 000 caractères** à chaque mise à jour : au plus 4,6 ms toutes les 80 ms. Changer le seuil modifierait l'affichage.
- **Octets écrits** : 66 à 71 Ko/s en streaming. R1 ne les réduit que d'environ 15 % (59 Ko/s), car le défilement réécrit presque tout l'écran. Des régions de défilement aideraient en SSH, mais l'effort est L et la compatibilité incertaine.
- **Grosses sorties d'outils** (2 000 lignes) : pas plus chères par image (2,1 ms).
- **`tool-render-perf`, `paste-polish`, `choice-columns`, `header`** : aucun coût récurrent notable à la lecture.
- **Changement de largeur** : 24, 112 et 393 ms à 50, 500 et 2 000 messages. Réel, mais rare et hors boucle.

## 5. Méthode et limites des mesures

**Scripts** : `/tmp/pi-sdk-MHgxqx/bench/render/`, journaux `run1.log` à `run11.log`.

| Script | Mesure |
|---|---|
| `harness.ts` | vrai `InteractiveMode`, vrais patches, terminal factice, réseau neutralisé |
| `live.ts`, `wait.ts` | CPU, images et octets en temps réel |
| `framesq.ts`, `prof.ts`, `tour.ts`, `dock.ts` | coût d'une image selon l'historique, le message, le tour, la zone |
| `md.ts` | composant Markdown seul (35 mises à jour, 5 rendus finaux) |
| `perdu.ts`, `clic.ts`, `clicmem.ts`, `resize.ts`, `evict.ts`, `evict2.ts` | texte non affiché, clic, redimensionnement, mémo |
| `eq.ts` | empreinte de 242 écrans, à comparer entre versions |

**Prototype** : `correctifs-prototype.diff` contient R2 à R5. R1 est dans `live.ts`, R6 et R7 n'y sont pas. C'est du code d'essai, à réécrire proprement.

**Validation du prototype R2 à R5** : 242 écrans identiques à la version actuelle sur 242 (streaming, outils, défilement), et 88 tests réussis sur 88 dans les 8 fichiers de tests liés au rendu. **Non couverts** : la suite complète, R1 dans les tests, et `eq.ts` avec redimensionnement, réflexion affichée ou compaction.

**Limites**
- Terminal factice : le coût de l'émulateur réel et la contre-pression de `stdout` ne sont pas mesurés. À la lecture, `doRender` ignore la valeur de retour de l'écriture.
- Machine partagée : les mesures de temps passaient par le verrou commun, sauf `evict.ts`, `evict2.ts`, `eq.ts` et `prof120.ts`. Pour R4, retenir l'ordre de grandeur.
- Images mesurées en boucle serrée : plus rapides qu'en temps réel (4 à 10 ms par image dans `live.ts`).
- Sessions synthétiques, exécutées par Bun depuis les sources et non depuis le binaire compilé.
- `run1.log` contient des mesures Markdown invalides (horloge factice sans effet) : non utilisées.
