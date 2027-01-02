# Sync / provenance

Ce dépôt est **indépendant** : il ne suit plus le projet d’origine automatiquement
(pas de remote `upstream`, pas de rebase — les historiques sont disjoints, TS vs Zig).
Ce fichier est la trace du dernier sync manuel. Pour re-synchroniser : mettre à jour
le tableau ci-dessous et le commit de sync, puis re-vérifier le périmètre porté.

## Dernier sync — projet d’origine (client TS)

| | |
|---|---|
| Projet | [dennisonbertram/free-pi-cli](https://github.com/dennisonbertram/free-pi-cli) (miroir public du monorepo FreePi) |
| Version synchronisée | **0.6.55** |
| Commit upstream | `172e4e486dca9618237074b1617f6810412f76d6` (`main`, 2027-01-02) — tag `v0.6.55` = `6ebcabea0ab8558e49f72efb31ffa6bd6d77c0fc` |
| Notre commit de sync | `d312eaf` (catalogue 0.6.55) ; parent `cdf1404` = dernier commit avant ce sync |
| Snapshot initial | 0.6.46, depuis un worktree du monorepo (dossier `reference/` supprimé depuis) — pas identique au miroir public (4/43 fichiers identiques), d’où des syncs sélectifs, jamais de rebase |

Porté lors de ce sync : version `0.6.55`, limites par modèle du catalogue
(`max_output_tokens`, `context_window`), accès effectif des promos
(`promo_until`/`promo_then`).

Non porté (volontaire, périmètre minimal) : auto-guides, `/private-tools off`,
Ultra Private / TIMP wallet direct, 3D générative, `capture_screenshot`,
picker redesign (groupes promo, maker/intelligence, crédits par modèle),
attente 429 `concurrent`, `/remote` reconnect.

## Base Zig d’origine (pi-zig / piz)

| | |
|---|---|
| Projet | [telagod/pi-zig](https://github.com/telagod/pi-zig) |
| Dernier commit synchronisé | `d67a619ff793b2bebbdca3b5ff936d765fcbcefc` (2026-09-12) — ancêtre direct de ce dépôt |
| Divergence locale | commence à `308dee1` (2026-12-27) ; aucun commit pi-zig après `d67a619` au 2027-01-02 |

## Dissociation

2027-01-02 : remotes `upstream`/`piz` et tags TS récupérés pour l’audit retirés.
`origin` reste le dépôt de publication de ce projet. Les mentions de provenance
légale restent dans `NOTICE` (pi, MIT) et le copyright dans `README.md`.
