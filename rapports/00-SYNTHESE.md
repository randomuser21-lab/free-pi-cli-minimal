# Synthèse : optimiser la boucle agentique de free-pi-cli

Audit en lecture seule du 22 décembre 2026, sur l'état courant du dépôt (4 fichiers non commités compris). Le projet n'a pas été modifié.

## L'essentiel

1. **Vitesse** : à chaque tour, la boucle attend un appel réseau `GET /me` qui ne sert qu'à l'affichage du compteur. C'est le gain de latence le plus sûr.
2. **CPU et RAM** : compiler avec `--aot` au lieu de `--minify` réduit le CPU de lancement de 87 % et la RAM au repos de 28 %, sans toucher au code.
3. **CPU pendant la réponse** : l'affichage consomme 46 à 106 % d'un cœur ; cinq petits correctifs le ramènent vers 24 à 32 %.
4. **Sécurité, à traiter avant tout le reste** : le binaire actuel exécute du code présent dans le dossier où on le lance.

## Rapports détaillés

| Fichier | Sujet | Identifiants |
|---|---|---|
| `01-boucle-et-requete-llm.md` | Cœur de la boucle, requête au modèle | B1 à B8 |
| `02-extensions-et-hooks.md` | Extensions, publicités, compteur | H1 à H8 |
| `03-outils-et-garde-fous.md` | bash, edit, grep, garde-fous | O1 à O12 |
| `04-rendu-terminal.md` | Affichage pendant la boucle | R1 à R8 |
| `05-memoire-sessions-compaction.md` | Historique, reprise, compaction | M1 à M8 |
| `06-demarrage-build-empreinte.md` | Lancement, build, installation | D1 à D9 |

`prototypes/` contient les correctifs d'essai. C'est du code de démonstration, à réécrire proprement.

## Étape 0 : la faille de sécurité (D3)

Le binaire compilé avec `--minify` lit le `bunfig.toml` du dossier courant. Un dépôt piégé peut donc exécuter son code dès `free-pi-cli --version`, avant la question de confiance. **Reproduit une seconde fois pour cette synthèse**, avec une charge inoffensive.

- **Correction** : ajouter `--no-compile-autoload-bunfig --no-compile-autoload-dotenv` à toutes les commandes de compilation d'`install.sh`. Avec ces options, le code piégé ne s'exécute plus (vérifié sur le vrai binaire).
- **Second point** : au redimensionnement d'une image, le binaire peut exécuter `./src/utils/image-resize-worker.ts` du dossier courant. Les deux options ne le corrigent pas ; il faut patcher le SDK. Le build `--aot` n'a montré aucun des deux comportements.

## Étape 1 : gros gains, petit effort

| Id | Correctif | Gain mesuré | Risque |
|---|---|---|---|
| **H1 = B1** | Ne plus attendre `/me` en fin de tour (`src/vendor/pi-ads/index.ts:255`) | Un aller-retour réseau par tour : 162 → 5,5 ms si `/me` répond en 150 ms ; 6,5 s de blocage par tour s'il ne répond pas | Faible |
| **D1** | `--aot` par défaut dans `install.sh` | Interface prête : 702 → 111 ms ; CPU de lancement : 1 013 → 132 ms ; RAM au repos : 87 → 62 Mo ; RAM en travail soutenu : 117 → 61 Mo | Moyen |
| **R1** | Regrouper les mises à jour d'affichage toutes les 80 ms | CPU 63 → 31 % (500 messages), 84 → 46 % (2 000) ; corrige aussi un bug visible | Faible |
| **R3, R4, R5a, R5b** | Supprimer les relectures inutiles du message en cours | Avec R2, image de 142 → 4,2 ms sur une réponse de 120 Ko | Faible |
| **O3 = M3** | Supprimer `structuredContent` des résultats bash | Environ 35 à 50 Mo de moins après 40 à 60 commandes très bavardes | Faible |
| **M5** | Utiliser `findById` et `findMostRecentSession` | Reprise avec 20 sessions de 10 Mo : 1,6 à 3 s → 1 à 2 ms | Faible |
| **O5, O6, O10** | fast-grep sur ligne géante, jobs d'arrière-plan | 800 → 166 ms sur une ligne de 24 Mo ; 1,85 Mo libérés | Faible |

Précisions :

- **H1** : le nombre d'appels `/me` et le comptage côté serveur ne changent pas. Préférer la version du rapport 02 à celle du rapport 01, qui peut regrouper des appels. `AGENTS.md` protège ces fichiers : **votre accord est nécessaire**.
- **R1, le bug** : si le modèle marque une pause, le dernier texte reçu reste invisible jusqu'à l'événement suivant. Le minuteur de `src/stream-perf.ts:421-429` met à jour le composant sans demander d'affichage.
- **D1** : le build passe de 0,7 à 14,5 s, avec un pic de 599 Mo. Bun présente `--aot` comme expérimental, et seul Linux x64 a été testé. Le mieux est de publier des binaires précompilés par la CI.

## Étape 2 : gains réels, plus de travail ou à confirmer

| Id | Correctif | Gain | À savoir |
|---|---|---|---|
| **B3** | Espacer l'analyse JSON des arguments d'outils | CPU 3 680 → 87 ms pour écrire un fichier de 40 Ko | Quadratique, revérifié. Patch du SDK |
| **B2** | Garder la connexion HTTP ouverte entre les tours | 100 à 300 ms par tour, **estimé** | Nul si le vrai serveur termine le flux d'un bloc : vérifier d'abord |
| **H2** | Ne plus attendre la publicité de lancement | Première requête : 1 020 → 7 ms si la publicité met 1 s | La publicité peut accompagner la requête suivante : **votre accord est nécessaire** |
| **H3** | Partager les deux `/me` avant un message premium | 313 → 159 ms à 150 ms de latence | Un appel `/me` de moins par message |
| **O1** | Borner le diff de l'outil `edit` | Environ 1 s → 50 ms pour 600 lignes remplacées (total **estimé**) | Patch du SDK |
| **R2, R5c** | Ne plus parcourir tout l'historique à chaque image | 6 à 7 → 1,6 à 2,2 ms par image à 2 000 messages | Rien sur les sessions courtes |
| **R6** | Ne plus tout redessiner sur un simple clic | Gel de 157 ms (500 messages) à 547 ms (2 000) évité, **estimé** | Non prototypé |
| **M2a, M6** | Lire la session ligne par ligne, ne plus stocker deux fois le texte tronqué | Pic de reprise 207 → 95 Mo ; 13 Mo de moins à 5 000 entrées | Patch du SDK |
| **M4 = H4** | Ne plus reconstruire le contexte plusieurs fois par tour | 12 à 26 ms de CPU par tour à 5 000 entrées | Peu perceptible |

## Étape 3 : chantiers de fond

- **M1 avec M2b** : libérer l'historique déjà compacté et le relire à la demande. C'est le plus gros gain de RAM sur les longues sessions (113 → environ 20 Mo à 5 000 entrées), mais aussi le plus délicat : `/fork`, `/tree` et l'export en dépendent. La relecture n'est pas prototypée.
- **O2** : une commande qui produit 500 Mo fait monter la RAM à 835 Mo, contre 67 Mo avec une pause du flux. Le correctif doit éviter de perdre la fin de la sortie.
- **D4** : regrouper le SDK dans `dist/` si vous utilisez encore la version Node (1 647 → 579 ms, 158 → 118 Mo).

## Décisions qui vous reviennent

Ces réglages agissent sur le nombre de tours et la taille des requêtes. Ils peuvent peser plus que tout le reste, mais leur effet sur la qualité **n'a pas été mesuré**.

1. **Regrouper les appels d'outils (B4)** : la boucle sait les exécuter en parallèle, mais le prompt ne le demande pas. Une phrase dans `src/agent-rules.ts` suffit ; à comparer en A/B sur le nombre de tours.
2. **Compacter plus tôt (B5, M8)** : avec le modèle par défaut, la compaction part vers 834 000 tokens, soit jusqu'à 3,4 Mo renvoyés à chaque tour. Un seuil de 200 000 à 300 000 allège les requêtes, au prix d'une perte de détails.
3. **Réduire les résultats d'outils (O4)** : un résultat peut atteindre 50 Ko et il est renvoyé à tous les tours suivants. 20 à 24 Ko pour bash est une piste.
4. **Ralentir l'animation d'attente (R7)** : 5,4 → 3,3 % de CPU, changement visible.

## Ce qui n'est pas un problème

- Le préfixe du prompt est stable d'un tour à l'autre : le client ne casse pas le cache de prompt.
- Les garde-fous coûtent moins de 1 ms par appel courant.
- Le découpage du tampon dans `src/fast-grep.ts` (diff non commité) n'est pas quadratique sur des lignes normales.
- Les écritures de session et l'estimation des tokens coûtent moins de 0,5 ms par tour.
- `--smol` n'apporte rien d'utile.

## Autres défauts trouvés en chemin

- **`bun.lock` est périmé** : `bun install --frozen-lockfile`, utilisé par la CI, échoue. Il manque `@dennisonbertram/agent-drive` et `tweetnacl` (D8).
- **`install.sh` modifie le cache global de Bun**, donc le SDK d'autres projets de la même machine (D8).
- **codemode (outils MCP) semble cassé dans le binaire** : worker introuvable, à confirmer avec un vrai serveur MCP (D9).
- **La sandbox bash n'est jamais activée** : `src/shell-sandbox.ts:791` la met à `false` et rien ne la rallume. À vérifier si c'est voulu.
- **Les fichiers `/tmp/pi-bash-*.log`** des sorties tronquées ne sont jamais supprimés par le SDK (lu dans le code des outils).

## Fiabilité des résultats

- **Revérifié pour cette synthèse** : la faille `bunfig.toml` et son correctif ; `--version` à 283 ms en `--minify` contre 11 ms en AOT ; l'attente de `/me` et le bug R1 dans le code ; le caractère quadratique de B3 (avec des deltas de 4 caractères : 222 ms pour 5 Ko, 795 ms pour 10 Ko, 5,2 s pour 20 Ko).
- **Tests** : R2 à R5, O3, O5, O6 et O10 appliqués ensemble donnent 1 901 tests réussis, 2 ignorés, 0 échec, et un typage correct. R1 et H1 ne sont pas dans ce lot : H1 n'a passé que des tests ciblés et demande d'adapter `index.test.ts` ; R1 n'a pas été testé par la suite.
- **Jamais mesuré** : la latence réelle du serveur free-pi. Les gains réseau dépendent d'elle. Aucune vraie session n'a été lancée.
- **Les gains ne s'additionnent pas** : l'affichage et les tours ont été mesurés sous Bun depuis les sources, pas dans le binaire AOT.
- **Portée des patchs** : ceux qu'`install.sh` applique au SDK ne concernent que le binaire compilé, pas la version Node.

## Ordre conseillé

1. D3 (sécurité), puis `bun.lock` pour retrouver une CI valide.
2. H1, après votre accord.
3. D1, avec repli automatique si `--aot` échoue.
4. R1, puis R3, R4, R5a et R5b.
5. O3, M5, O5, O6, O10.
6. Mesurer `/me` et la fin du flux HTTP sur une vraie session, puis décider de B2 et H2.
7. B3, O1, M2a, M6, R2, R6.
8. A/B sur B4, puis sur le seuil de compaction.
9. M1 en dernier.
