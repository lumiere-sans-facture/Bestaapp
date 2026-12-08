# CLAUDE.md — Guide de l'agent

Contexte pour Claude Code travaillant sur **BestaSolar Pro** : CRM solaire local-first
(React 18 + Vite 5 + Supabase) pour BestaSolar, Lomé (Togo). Web responsive + apps
natives Android/iOS (Capacitor) depuis une seule base de code.

> Pour la carte complète du système (flux de données, schéma BDD, paliers de montée en
> charge), voir **`ARCHITECTURE.md`**. Ce fichier-ci ne liste que les règles à respecter.

## Commandes

```bash
npm install
npm run dev       # http://localhost:3000 (mode local, sans backend)
npm run build     # bundle de production -> dist/  (À LANCER avant tout commit)
npm run preview   # prévisualiser le build
npm run test      # tests unitaires (Vitest) sur la logique métier pure
npm run lint      # ESLint — doit sortir 0 problème
npm run e2e       # parcours de bout en bout (nécessite `npm run dev` à côté)
```

**La vérification, c'est `npm run test`, `npm run lint` ET `npm run build` qui
passent sans erreur**, plus une relecture du diff. Les tests couvrent les
utilitaires purs de `src/utils/` (devis solaire, totaux facture, affiliation, dates,
abonnement, format, puissance) — y ajouter un test quand on touche à cette logique.

Le linter est volontairement étroit : il ne juge pas le style, il attrape ce qui
casse en production (`no-undef` — une variable supprimée mais encore référencée
dans du JSX a déjà blanchi un écran). Deux réglages à connaître avant de
« corriger » un signalement : `api/`, `e2e/` et les `.mjs` tournent sous **Node**
(`process` y est légitime), et l'espace fine insécable des unités (« 4,96 kWc »)
est une convention du projet, pas un caractère collé par accident.

Un changement qui se voit à l'écran se vérifie **dans un navigateur** : les tests
ne voient ni un bouton masqué par un rôle, ni une fenêtre bloquée, ni un CSS sans
effet. Procédures détaillées dans `.claude/skills/` (`publier`,
`verifier-au-navigateur`), appliquées automatiquement par les sessions Claude.

## Invariants à préserver (ne pas casser)

1. **Local-first.** L'app doit rester 100 % fonctionnelle sans backend. `localStorage`
   est la source de vérité ; Supabase est une réplication *optionnelle*, auto-détectée
   via `isSupabaseConfigured`. Ne jamais rendre un écran dépendant de Supabase.
   Plein (≈ 5 Mo), l'état déborde dans IndexedDB, toujours sur l'appareil
   (`enregistrerEtat`, `context/dataState.js`) : ne jamais écrire l'état dans
   `localStorage` en direct.
2. **Accès backend uniquement via `src/lib/remoteSync.js`.** Aucun composant ni contexte
   n'appelle `supabase.from(...)` directement (sauf `lib/supabase.js` et l'auth dans
   `context/AuthContext.jsx`). Toute nouvelle I/O distante passe par ce module.
3. **Sync non-destructive.** Les suppressions passent par les *tombstones*
   (`pushTombstone`), jamais par un delete-par-absence. Le merge à la réception
   (`applyRemote`) conserve les items créés hors-ligne. Ne pas « simplifier » ça.
4. **Mode public / Pro étanche.** Une seule arborescence de routes est montée à la fois
   (`App.jsx` → `ModeSwitch`). Aucune donnée publique ne doit fuiter en mode Pro et
   inversement. La bascule Pro est réservée aux abonnés actifs (`ModeContext`).
5. **Identifiants** : `crypto.randomUUID()` pour toute nouvelle entité — jamais
   `Date.now()` ni de compteur global comme id.
6. **Mutations d'état** : toujours via les actions de `context/DataContext.jsx`
   (`useData()`), jamais en mutant `state` directement. La réplication Supabase est
   automatique sur tout changement d'état.

## Où vit quoi (loi de dépendance)

`screens → components → context → lib → (data | utils)` — jamais l'inverse.

- `src/utils/` : **logique métier pure**, sans React. Y mettre tout calcul réutilisable
  (dates → `utils/date.js`, totaux facture → `utils/facture.js`, dimensionnement solaire
  → `utils/solarSizing.js`, affiliation → `utils/referral.js`). C'est le code le plus
  testable : le privilégier.
- `src/context/` : état global (Auth, Data, Mode, Cart). `DataContext` est un
  *composition root* mince qui assemble `dataState.js` (forme/migration/persistance),
  `dataActions.js` (assemble les actions par domaine dans `context/actions/` :
  leads, partners, catalogue, devis, formations, pro) et `useRemoteSync.js`
  (moteur de réplication). Ajouter une action → le module de domaine concerné
  dans `context/actions/`, pas le Provider.
- `src/lib/` : accès Supabase (client + réplication).
- `src/data/` : données de référence (seed, catalogue, ensoleillement).
- `src/screens/` : une page par route ; sous-dossiers `devis/`, `plus/`, `pro/`.
- `src/components/` : UI partagée (`AppLayout`, `Sheet`, `Ring`, `PageHeader`…).

## Conventions

- **Constantes plutôt que littéraux dupliqués** : taux TVA → `config/company.js`
  (`TVA_RATE`), durées en jours → `utils/date.js` (`DAY_MS`), taux de commission →
  `DataContext` (`COMMISSION_RATES`). Réutiliser, ne pas recopier une valeur.
- **Helpers de date** : utiliser `utils/date.js` (`isSameMonth`, `ageInDays`,
  `daysSince`…), ne pas réécrire de calcul de mois/d'âge dans un écran.
- **Styles** : CSS natif dans `src/index.css` (variables `--primary`, `--accent`,
  `--radius`… + primitives `card`, `stat-pill`, `ring`, `sheet`, `alert-feed`).
  Pas de Tailwind, pas de librairie de graphiques — les charts sont faits main en
  SVG/CSS. Réutiliser les primitives existantes avant d'en créer.
- **Messages d'erreur** : ne JAMAIS y interpoler une donnée client (nom,
  téléphone, adresse). Les rapports de plantage partent vers Sentry et le
  journal serveur ; le nettoyage (`utils/journalErreurs.js`) attrape les
  numéros et les e-mails, mais un nom propre est indétectable. Citer
  l'identifiant (`client c-4f2a introuvable`), jamais le nom.
- **Langue** : UI, libellés et commentaires en **français**. Montants en F CFA via
  `formatCFA` (`utils/format.js`).
- **Numérotation métier** : devis `BS-AAAAMMJJ-0001`, commandes `CMD-…`,
  factures `FAC-AAAA-001` (compteur par entreprise dans `companies`).

## Backend (optionnel)

Créer `.env` depuis `.env.example` (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`), puis
exécuter `supabase/schema.sql` dans le SQL Editor Supabase — **y compris le bloc
`tombstones`**, requis avant toute synchronisation multi-appareils.

## Git / déploiement

**Deux branches, deux environnements complets** — chacun avec son projet Vercel
ET son projet Supabase :

| Branche | Vercel | Supabase | Rôle |
|---|---|---|---|
| `claude/kit-selection-preconfigured-ixj6o0` | projet *test* | base de recette | tout le développement |
| `main` | projet *production* | base réelle | ce que voient les clients |

- **Développer sur la branche de travail**, jamais directement sur `main`.
- Pousser sur la branche redéploie l'app de **test**, et **rien d'autre** : la
  production ne bouge pas tant que personne n'a fusionné. La fusion est le
  bouton « go », délibéré, jamais automatique.
- **Mettre en production** = fusionner la branche dans `main` et pousser ; Vercel
  déploie tout seul. La marche complète est dans la procédure `publier`
  (`.claude/skills/publier/`), et la liste de contrôle dans `RECETTE.md`.
- **Correctif d'urgence** fait sur `main` : le répercuter aussitôt dans la
  branche (`git merge main`), sinon la fusion suivante l'écraserait.
- Ne pas créer de PR sans demande explicite.

⚠️ **Plusieurs agents travaillent sur ce dépôt** (sessions Claude, Codex).
La branche de travail est leur point de RENCONTRE : c'est là que les chantiers
se croisent et se testent ensemble, sur l'app de recette. Une poussée refusée
(`non-fast-forward`) est donc normale — on fusionne, on relance tests, lint,
build et parcours navigateur sur l'ENSEMBLE, et on publie.

Ce qui ne se fait pas, en revanche : **modifier le chantier d'un autre**.
Fusionner son code, oui ; le réécrire, non — sauf demande explicite, ou erreur
grave qui bloque tout le monde (une suite de tests rouge, par exemple), et
dans ce cas le dire clairement plutôt que de le corriger en silence. Si la
fusion casse quelque chose chez lui, le signaler ; ne pas l'arranger d'office.

Seule `main` est protégée : n'y arrive qu'une version finale validée.

⚠️ **Le code n'est que la moitié du déploiement.** Les scripts SQL de
`supabase/` et les réglages d'authentification (SMTP, *Redirect URLs*,
« Confirm email ») doivent être passés **dans les DEUX projets Supabase**.
Du code neuf devant une base restée en arrière, c'est une table manquante et
une synchronisation en échec. Détail dans `supabase/DEPLOIEMENT.md`.

*Note d'historique* : la branche de travail est née d'un dépôt neuf le 3 août,
sans ancêtre commun avec `main`. Les deux historiques ont été reliés le
17 août par une fusion sans changement de contenu — les fusions suivantes sont
donc des avances rapides ordinaires. Si un jour `git merge` réclame
`--allow-unrelated-histories`, c'est que quelque chose a été recréé de zéro :
s'arrêter et comprendre avant de forcer.
