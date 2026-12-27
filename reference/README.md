# Reference : code TypeScript FreePi (worktree ads)

Ce dossier contient le code source TypeScript de référence de l'implémentation
FreePi actuelle, pour porter la partie publicité/metering en Zig :

- `pi-ads-ts/`       : toute la partie pub (bannière ANSI, pixel Gravity, meter, config)
- `shared-ts/`       : protocole API partagé (endpoints, credits, erreurs)
- `*.ts`             : intégration côté CLI (gravity-pixel, telemetry, refill-card,
                       upgrade-notice, allowance-counter, auth/session/provider)

Cible : réimplémenter l'équivalent en Zig dans le worktree `ads`, à fusionner
ensuite dans `core`.
