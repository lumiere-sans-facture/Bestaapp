// État applicatif : forme initiale, chargement depuis localStorage (avec
// migrations de seed) et persistance. Aucune dépendance React — logique pure.
import * as seed from '../data/seed';
import { SOLAR_KITS, KITS_DOTES_AVANT_REGISTRE } from '../data/kits';
import { INVERTER_MODELS } from '../data/inverters';
import { completerTensions } from '../utils/tension';
import { completerExtensions } from '../utils/extensionBatterie';
import { completerElectrique } from '../utils/inverters';
import { POMPE_KITS } from '../data/pompeKits';
import { isSupabaseConfigured } from '../lib/supabase';
import { generatePartnerCode, normaliseCode } from '../utils/referral';
import { paiementsARecopier } from '../utils/facturePaiements';
import { lireIdb, ecrireIdb } from './stockageIdb';

export const STORAGE_KEY = 'bestasolar_data';

/**
 * Champs de référence des kits officiels (tension batterie, extension par
 * modules) recomplétés quand ils manquent — au chargement ET à chaque
 * réception du serveur. Les kits sont une table PARTAGÉE : la copie reçue
 * remplace la copie locale, et une copie enregistrée avant l'apparition de
 * ces champs les effaçait. Le kit 60 kWh perdait ainsi son extension
 * (jusqu'à 120 kWh) et le 128 kWh était proposé dès 61 kWh. Une valeur
 * présente, même modifiée par le gérant, n'est jamais écrasée.
 */
export const completerKits = (kits) => completerExtensions(completerTensions(kits, SOLAR_KITS), SOLAR_KITS);

// Clé de stockage par PÉRIMÈTRE de compte. En mode SaaS (backend configuré),
// le cache local est séparé par organisation : sans cela, deux comptes
// utilisés sur le même appareil partageraient leurs données — et la sync
// pousserait celles du premier dans l'entreprise du second (fuite croisée).
// En mode local (démo, sans backend), la clé historique est conservée.
const keyFor = (scope) => (scope ? `${STORAGE_KEY}_${scope}` : STORAGE_KEY);

export const buildInitialState = () => ({
  version: seed.SEED_VERSION,
  // Backend configuré (mode SaaS) : une nouvelle entreprise démarre SANS
  // données de démonstration ni catalogue — le catalogue est l'actif interne
  // BestaSolar, reçu du serveur en lecture partagée (jamais copié).
  // Mode local (sans backend) : jeu de démonstration complet, comme avant.
  leads: isSupabaseConfigured ? [] : seed.leads,
  products: isSupabaseConfigured ? [] : seed.products,
  partners: isSupabaseConfigured ? [] : seed.partners,
  commissions: isSupabaseConfigured ? [] : seed.commissions,
  devis: [],
  referrals: [],
  orders: [],
  // Les kits sont dotés partout, y compris en SaaS — contrairement au
  // catalogue boutique. L'assistant de devis solaire ne propose QUE des kits :
  // démarrer à zéro le rendrait inutilisable. Ils appartiennent ensuite à
  // l'entreprise, qui les modifie depuis « Mes kits ».
  kits: SOLAR_KITS,
  // Kits officiels déjà dotés : mémorisé pour ne doter chaque kit qu'UNE FOIS
  // — un kit supprimé par le gérant ne doit jamais réapparaître.
  kitsDotes: SOLAR_KITS.map((k) => k.id),
  // Onduleurs proposés en alternative quand celui d'un kit ne prend pas assez
  // de panneaux pour le besoin calculé — même logique de dotation que les kits.
  inverters: INVERTER_MODELS,
  // Kits pompage suggérés par l'assistant Pompe solaire — même logique :
  // dotés partout (l'assistant ne propose QUE des kits), puis modifiables
  // dans « Kits pompage ». Propres à chaque entreprise, comme les kits.
  pompeKits: POMPE_KITS,
  // Cours de formation : actif de l'organisation interne, PARTAGÉ en lecture
  // (policy « formations lecture partagee ») — même modèle que le catalogue.
  // En SaaS, AUCUNE copie locale : doter chaque entreprise d'un double des
  // mêmes cours (mêmes ids) faisait ressurgir la copie périmée dès que la
  // version partagée était masquée ou supprimée par son propriétaire.
  formations: isSupabaseConfigured ? [] : seed.formations,
  // Cours du seed déjà dotés (mode local) : mémorisé pour ne doter chaque
  // cours qu'UNE FOIS — un cours supprimé ne doit jamais réapparaître.
  formationsDotees: isSupabaseConfigured ? [] : seed.formations.map((f) => f.id),
  formationProgress: [],
  subscriptions: [],
  subscriptionPayments: [],
  companies: [],
  // Agrégateurs de paiement configurés par BestaSolar (clés PUBLIQUES et mode
  // seulement — les secrets vivent en variables d'environnement serveur).
  paiementConfigs: [],
  factures: [],
  // Paiements des factures Pro : une fiche par paiement (utils/facturePaiements.js).
  facturePaiements: [],
  proClients: [],
  // Demandes de paiement des commissions : vide au départ, alimentée par
  // les partenaires eux-mêmes.
  payoutRequests: [],
  // Codes d'essai Devis Pro du MODE LOCAL uniquement. Jamais répliqués (hors
  // SYNCED_COLLECTIONS) : avec un backend, les codes vivent côté serveur
  // (supabase/codes-promo.sql), illisibles depuis l'app.
  codesPromo: [],
  devisCounter: 0,
  orderCounter: 0,
});

// Corrections du catalogue : si l'appareil a encore l'ancienne valeur erronée,
// le produit est remplacé par sa version corrigée (les modifications locales
// volontaires, elles, ne correspondent plus à l'ancienne valeur et sont gardées).
const CATALOGUE_FIXES = { 'cat-p14r4': 65000, 'cat-p14r5': 70000 };

/**
 * Un état relu — de localStorage ou, en débordement, d'IndexedDB — migré vers
 * la forme courante ; l'état initial s'il est absent, illisible ou d'une
 * autre version du seed.
 */
export const preparerEtat = (saved) => {
  try {
    if (saved && saved.version === seed.SEED_VERSION) {
      // Injecte les nouveaux produits du catalogue officiel sans toucher
      // aux données locales (modifications de prix, photos, pistes, devis…)
      const knownIds = new Set((saved.products || []).map((p) => p.id));
      const newOfficial = seed.products.filter((p) => !knownIds.has(p.id));
      if (newOfficial.length) saved.products = [...newOfficial, ...saved.products];
      saved.products = saved.products.map((p) =>
        CATALOGUE_FIXES[p.id] === p.basePrice
          ? seed.products.find((sp) => sp.id === p.id) || p
          : p
      );
      // Migration affiliation : registre des parrainages + codes basés sur le nom.
      // Les anciens codes (BESTA-XXXX) perdent leur préfixe ou sont régénérés,
      // et le registre des parrainages est remappé vers les nouveaux codes.
      if (!saved.referrals) saved.referrals = [];
      if (!saved.orders) saved.orders = [];
      // Migration « Mes kits » : les kits vivaient dans le code, ils passent
      // dans l'état pour devenir modifiables. Dotation UNE SEULE FOIS — ne
      // jamais réinjecter ensuite, sinon un kit supprimé par le gérant
      // reviendrait à chaque ouverture de l'application.
      if (!Array.isArray(saved.kits)) saved.kits = SOLAR_KITS;
      // Dotation des NOUVEAUX kits officiels (même principe que les cours) :
      // un kit ajouté par une mise à jour rejoint les états existants, une
      // seule fois — sans quoi il resterait invisible pour tous ceux qui ont
      // déjà ouvert l'application, et sans ressusciter un kit supprimé.
      const kitsDotes = new Set(saved.kitsDotes || KITS_DOTES_AVANT_REGISTRE);
      const nouveauxKits = SOLAR_KITS.filter(
        (k) => !kitsDotes.has(k.id) && !(saved.kits || []).some((x) => x.id === k.id)
      );
      if (nouveauxKits.length) saved.kits = [...(saved.kits || []), ...nouveauxKits];
      saved.kitsDotes = [...new Set([...kitsDotes, ...SOLAR_KITS.map((k) => k.id)])];
      // Migration « Onduleurs » : même principe, dotation une seule fois.
      if (!Array.isArray(saved.inverters)) saved.inverters = INVERTER_MODELS;
      // Migration « tension batterie » : les kits et onduleurs officiels
      // enregistrés avant l'existence du champ reçoivent leur tension (12,
      // 24, 48 V). Une valeur saisie n'est jamais écrasée.
      saved.inverters = completerTensions(saved.inverters, INVERTER_MODELS);
      // Migration « caractéristiques électriques » : les onduleurs officiels
      // déjà enregistrés reçoivent celles de leur fiche (calcul des chaînes).
      saved.inverters = completerElectrique(saved.inverters, INVERTER_MODELS);
      // Migration « extension batterie » : le kit 60 kWh enregistré avant la
      // règle des modules ajoutés (jusqu'à 120 kWh) la reçoit.
      saved.kits = completerKits(saved.kits);
      // Migration « Kits pompage » : même principe, dotation une seule fois.
      if (!Array.isArray(saved.pompeKits)) saved.pompeKits = POMPE_KITS;
      if (!saved.payoutRequests) saved.payoutRequests = [];
      // Paiements des factures : une fiche par paiement. Ceux encore rangés
      // DANS une facture (versions précédentes) sont recopiés une fois, avec
      // leur identifiant — la facture n'est pas modifiée.
      if (!Array.isArray(saved.facturePaiements)) saved.facturePaiements = [];
      const aRecopier = paiementsARecopier(saved.factures || [], saved.facturePaiements);
      if (aRecopier.length) saved.facturePaiements = [...aRecopier, ...saved.facturePaiements];
      if (!Array.isArray(saved.codesPromo)) saved.codesPromo = [];
      if (!saved.formations) saved.formations = isSupabaseConfigured ? [] : seed.formations;
      if (!saved.formationProgress) saved.formationProgress = [];
      // Migration formation : structure « école » (cours → modules → leçons).
      // Les anciens modules plats ajoutés par le gérant sont conservés dans un
      // cours dédié ; ceux du seed sont remplacés par les nouveaux cours.
      if ((saved.formations || []).some((f) => !Array.isArray(f.modules))) {
        const seedIds = new Set(seed.formations.map((c) => c.id));
        const custom = saved.formations.filter((f) => !Array.isArray(f.modules) && !seedIds.has(f.id));
        const customCourse = custom.length ? [{
          id: 'fperso',
          title: 'Modules ajoutés',
          description: 'Vos modules créés avant la mise à jour de l’espace formation.',
          modules: [{
            id: 'fperso-m1', title: 'Modules',
            lecons: custom.map((f) => ({ id: f.id, title: f.title, type: f.type === 'pdf' ? 'pdf' : 'video', url: f.url, duration: f.duration || '' })),
          }],
        }] : [];
        saved.formations = [...(isSupabaseConfigured ? [] : seed.formations), ...customCourse, ...saved.formations.filter((f) => Array.isArray(f.modules))];
        // L'avancement par module n'a pas d'équivalent leçon : on ne garde que les lignes par leçon.
        saved.formationProgress = (saved.formationProgress || []).filter((p) => p.leconId);
      }
      // Dotation des NOUVEAUX cours du seed — MODE LOCAL UNIQUEMENT. En SaaS,
      // les cours arrivent du serveur, partagés par l'organisation interne :
      // en injecter une copie locale ici recréerait les doublons (mêmes ids
      // sous chaque org) qui faisaient ressurgir une version périmée dès que
      // la version partagée était masquée ou supprimée. UNE SEULE FOIS par
      // cours (comme les kits) : re-doter à chaque ouverture ressusciterait
      // un cours supprimé par le gérant.
      if (!isSupabaseConfigured) {
        const cursDotes = new Set(saved.formationsDotees || (saved.formations || []).map((f) => f.id));
        const nouveauxCours = seed.formations.filter(
          (f) => !cursDotes.has(f.id) && !(saved.formations || []).some((x) => x.id === f.id)
        );
        if (nouveauxCours.length) saved.formations = [...(saved.formations || []), ...nouveauxCours];
        saved.formationsDotees = [...new Set([...cursDotes, ...seed.formations.map((f) => f.id)])];
      }
      if (!saved.subscriptions) saved.subscriptions = [];
      if (!saved.subscriptionPayments) saved.subscriptionPayments = [];
      if (!saved.companies) saved.companies = [];
      if (!saved.paiementConfigs) saved.paiementConfigs = [];
      if (!saved.factures) saved.factures = [];
      if (!saved.proClients) saved.proClients = [];
      // Format courant : NOM-XXXXXX. Un ancien BESTA-NOM-XXXXXX perd son
      // préfixe et GARDE son suffixe — exactement ce que fait la migration SQL
      // (20260831_partner_code_format.sql). Lui en régénérer un autre ici
      // ferait diverger l'appareil et le serveur : le dernier à pousser
      // gagnerait, et la carte déjà distribuée par le partenaire cesserait de
      // le désigner. Seuls les codes sans suffixe exploitable sont régénérés.
      const FORMAT_COURANT = /^[A-Z]{1,10}-[A-Z2-9]{6}$/;
      const auFormat = (code) => FORMAT_COURANT.test(String(code || '').trim().toUpperCase());
      const remap = {};
      const codes = [];
      // 1re passe : retirer le préfixe et réserver les codes déjà conformes.
      // Deux codes peuvent devenir identiques une fois raccourcis : le premier
      // garde le sien, l'autre passe en régénération.
      const nettoyes = saved.partners.map((p) => {
        const code = normaliseCode(p.code);
        const garde = auFormat(code) && !codes.includes(code);
        if (garde) codes.push(code);
        return { partenaire: p, ancien: p.code, code, garde };
      });
      // 2e passe : régénérer ceux qui n'ont pas gardé le leur.
      saved.partners = nettoyes.map(({ partenaire, ancien, code, garde }) => {
        const final = garde ? code : generatePartnerCode(partenaire.name, codes, partenaire.id);
        if (!garde) codes.push(final);
        if (ancien && ancien !== final) remap[ancien] = final;
        return final === partenaire.code ? partenaire : { ...partenaire, code: final };
      });
      if (Object.keys(remap).length) {
        saved.partners = saved.partners.map((p) =>
          remap[p.sponsorCode] ? { ...p, sponsorCode: remap[p.sponsorCode] } : p
        );
        saved.referrals = saved.referrals.map((r) =>
          remap[r.partnerCode] ? { ...r, partnerCode: remap[r.partnerCode] } : r
        );
        saved.devis = (saved.devis || []).map((d) =>
          remap[d.partnerCode] ? { ...d, partnerCode: remap[d.partnerCode] } : d
        );
        saved.commissions = (saved.commissions || []).map((c) =>
          remap[c.partnerCode] ? { ...c, partnerCode: remap[c.partnerCode] } : c
        );
        saved.payoutRequests = (saved.payoutRequests || []).map((p) =>
          remap[p.partnerCode] ? { ...p, partnerCode: remap[p.partnerCode] } : p
        );
      }
      return saved;
    }
  } catch {
    // données corrompues : on repart du seed
  }
  return buildInitialState();
};

/** État rangé dans localStorage (lecture synchrone). */
export const loadState = (scope = null) => {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(keyFor(scope))); } catch { saved = null; }
  return preparerEtat(saved);
};

// ---- File d'attente de synchronisation ----
// Ce qui a été modifié sur cet appareil et n'est pas encore confirmé par le
// serveur. Rangée à PART de l'état : ce n'est pas une donnée métier, elle ne
// doit ni être répliquée ni voyager dans une sauvegarde. Même découpage par
// périmètre que l'état, pour la même raison (deux comptes sur un appareil).
const FILE_SYNC_KEY = 'bestasolar_file_sync';
const fileKeyFor = (scope) => (scope ? `${FILE_SYNC_KEY}_${scope}` : FILE_SYNC_KEY);

/** File relue au lancement — `{}` si absente, illisible ou stockage refusé. */
export const loadFileSync = (scope = null) => {
  try {
    const brut = JSON.parse(localStorage.getItem(fileKeyFor(scope)));
    return brut && typeof brut === 'object' && !Array.isArray(brut) ? brut : {};
  } catch {
    return {};
  }
};

/** Écrit la file (et l'efface quand plus rien n'attend). */
export const persistFileSync = (file, scope = null) => {
  try {
    const cle = fileKeyFor(scope);
    if (!file || !Object.keys(file).length) localStorage.removeItem(cle);
    else localStorage.setItem(cle, JSON.stringify(file));
    return true;
  } catch {
    return false; // quota dépassé / navigation privée : la session en cours reste juste
  }
};

/**
 * Écrit l'état dans localStorage. Retourne `false` si l'écriture a échoué
 * (quota dépassé — typiquement des photos produits volumineuses — ou
 * navigation privée). L'appelant DOIT en avertir l'utilisateur : sans cela,
 * l'app continue de fonctionner à l'écran alors que plus rien n'est
 * enregistré, et tout est perdu à la fermeture.
 */
export const persist = (state, scope = null) => {
  try {
    localStorage.setItem(keyFor(scope), JSON.stringify(state));
    return true;
  } catch {
    return false; // quota dépassé / navigation privée
  }
};

// ---- Débordement vers IndexedDB ----
// localStorage plafonne à ~5 Mo par application. L'état — catalogue partagé
// et ses photos compris — peut le dépasser : plus rien ne s'enregistrait sur
// l'appareil (bandeau « Enregistrement impossible »), pas même la file des
// envois en attente. Quand l'état ne tient plus, il est rangé dans IndexedDB
// (stockageIdb.js), qui dispose d'une part de l'espace libre du téléphone, et
// localStorage ne garde qu'un MARQUEUR à sa place. Toujours sur l'appareil.
//
// Le marqueur n'a pas de `version` : relu par une version antérieure de
// l'app, il donne l'état initial (resynchronisé du serveur), jamais un état
// tronqué.
export const MARQUEUR_DEBORDEMENT = '__indexedDB';

const IDB_PAR_DEFAUT = { lire: lireIdb, ecrire: ecrireIdb };

// Clés dont l'état vit dans IndexedDB, pour cette session.
const enDebordement = new Set();

const estMarqueur = (v) => !!v && typeof v === 'object' && v[MARQUEUR_DEBORDEMENT] === true;

const ecrireLocal = (cle, texte) => {
  try {
    localStorage.setItem(cle, texte);
    return true;
  } catch {
    return false;
  }
};

const toutesLesCles = () => {
  try {
    return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(Boolean);
  } catch {
    return [];
  }
};

/**
 * Lecture synchrone au lancement : l'état, ou l'indication qu'il est rangé
 * dans IndexedDB (à relire avec `chargerEtatDebordement`).
 * @returns {{etat: object} | {debordement: true}}
 */
export const lireEtatLocal = (scope = null) => {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(keyFor(scope))); } catch { saved = null; }
  if (estMarqueur(saved)) {
    enDebordement.add(keyFor(scope));
    return { debordement: true };
  }
  return { etat: preparerEtat(saved) };
};

/**
 * Relit l'état rangé dans IndexedDB. `lu: false` si la lecture a échoué :
 * l'appelant ne doit alors PAS réécrire par-dessus (il effacerait la vraie
 * copie avec un état initial).
 * @returns {Promise<{etat: object, lu: boolean}>}
 */
export const chargerEtatDebordement = async (scope = null, idb = IDB_PAR_DEFAUT) => {
  for (let essai = 0; essai < 2; essai += 1) {
    try {
      const texte = await idb.lire(keyFor(scope));
      return { etat: preparerEtat(texte ? JSON.parse(texte) : null), lu: true };
    } catch { /* un second essai, puis on renonce */ }
  }
  return { etat: buildInitialState(), lu: false };
};

/**
 * Copies d'AUTRES périmètres (ancien compte, ancienne organisation sur cet
 * appareil) qu'on peut effacer pour faire de la place : seulement en mode
 * SaaS, et seulement celles dont la file d'envoi est vide — le serveur a
 * tout, rien ne s'y perd. Une copie déjà en débordement (simple marqueur) ne
 * libère rien : elle est laissée.
 * @param {string[]} cles   toutes les clés du stockage
 * @param {string|null} scope  périmètre courant
 * @param {(cle: string) => string|null} lire
 */
export const copiesEffacables = (cles, scope, lire) => {
  if (!scope) return [];
  return cles.filter((cle) => {
    if (!cle.startsWith(`${STORAGE_KEY}_`) || cle === keyFor(scope)) return false;
    const autre = cle.slice(STORAGE_KEY.length + 1);
    const file = lire(fileKeyFor(autre));
    if (file && file !== '{}') return false;
    try {
      if (estMarqueur(JSON.parse(lire(cle)))) return false;
    } catch { /* copie illisible : effaçable */ }
    return true;
  });
};

/**
 * Enregistre l'état sur l'appareil :
 *  1. dans localStorage, comme toujours ;
 *  2. plein : on efface les copies périmées d'autres périmètres, et on réessaie ;
 *  3. toujours plein : dans IndexedDB, et un marqueur à sa place dans localStorage.
 * Une fois en débordement, la session continue d'écrire dans IndexedDB.
 * @returns {Promise<{ou: 'local'|'debordement'|false, effacees: string[]}>}
 */
export const enregistrerEtat = async (state, scope = null, idb = IDB_PAR_DEFAUT) => {
  const cle = keyFor(scope);
  let texte;
  try { texte = JSON.stringify(state); } catch { return { ou: false, effacees: [] }; }
  let effacees = [];
  if (!enDebordement.has(cle)) {
    if (ecrireLocal(cle, texte)) return { ou: 'local', effacees };
    effacees = copiesEffacables(toutesLesCles(), scope, (k) => {
      try { return localStorage.getItem(k); } catch { return null; }
    });
    effacees.forEach((k) => { try { localStorage.removeItem(k); } catch { /* rien à faire */ } });
    if (effacees.length && ecrireLocal(cle, texte)) return { ou: 'local', effacees };
  }
  try {
    await idb.ecrire(cle, texte);
  } catch {
    return { ou: false, effacees };
  }
  if (!enDebordement.has(cle)) {
    // Le marqueur REMPLACE la grosse copie : laissée, elle serait relue au
    // prochain lancement à la place de celle d'IndexedDB.
    const marqueur = JSON.stringify({ [MARQUEUR_DEBORDEMENT]: true, le: new Date().toISOString() });
    if (!ecrireLocal(cle, marqueur)) {
      try { localStorage.removeItem(cle); } catch { /* rien à faire */ }
      if (!ecrireLocal(cle, marqueur)) return { ou: false, effacees };
    }
    enDebordement.add(cle);
  }
  return { ou: 'debordement', effacees };
};

/** Oublie les débordements de la session (tests). */
export const reinitialiserDebordement = () => enDebordement.clear();

const DATA_URL_IMAGE = /data:image\/[a-z+.-]+;base64,[A-Za-z0-9+/=]+/g;

/**
 * Ce qui pèse dans l'état, pour le rapport d'un stockage saturé : la taille
 * de chaque collection (en caractères, ce que compte le quota) et ses images
 * rangées en texte. Aucune donnée client — des tailles et des noms de
 * collection seulement.
 */
export const mesurerEtat = (state = {}) => {
  const collections = Object.entries(state).map(([nom, valeur]) => {
    const texte = JSON.stringify(valeur ?? null);
    const images = texte.match(DATA_URL_IMAGE) || [];
    return {
      nom,
      caracteres: texte.length,
      images: images.length,
      caracteresImages: images.reduce((t, i) => t + i.length, 0),
    };
  }).sort((a, b) => b.caracteres - a.caracteres);
  return { caracteres: collections.reduce((t, c) => t + c.caracteres, 0), collections };
};

