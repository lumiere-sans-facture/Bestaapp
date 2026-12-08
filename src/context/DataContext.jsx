import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import * as seed from '../data/seed';
import { consumeRefClick, memeCode } from '../utils/referral';
import { useAuth } from './AuthContext';
import { isSupabaseConfigured } from '../lib/supabase';
import { fetchTeamProfiles, syncGoogleContact } from '../lib/remoteSync';
import { lireEtatLocal, chargerEtatDebordement, enregistrerEtat, mesurerEtat, STORAGE_KEY } from './dataState';
import { signalerErreur } from '../lib/rapportErreur';
import { createActions, newReferral, COMMISSION_RATES } from './dataActions';
import { useRemoteSync } from './useRemoteSync';
import { contactsGoogleAEnvoyer, issueSyncGoogle, prochaineRepriseGoogle } from '../utils/contactsGoogle';
import { useReseau } from './useReseau';
import { produitsPublies } from '../utils/publication';
import { joindrePaiements } from '../utils/facturePaiements';

// Équipe du mode local : les utilisateurs du seed, SANS leurs mots de passe
// (le contexte est lisible depuis tous les écrans).
const LOCAL_TEAM = seed.users.map(({ password: _pw, ...u }) => u);

// Taux de commission ré-exporté : conservé sur l'API publique du contexte
// (consommé par l'écran Plus pour estimer les commissions).
export { COMMISSION_RATES };

const DataContext = createContext(null);

// Composition root du domaine : assemble l'état (dataState), les actions
// (dataActions), la réplication (useRemoteSync) et les sélecteurs, puis les
// expose via useData(). Aucune logique métier ici — uniquement le câblage.
/**
 * @param {React.ReactNode} [chargement]  écran affiché pendant la relecture
 *   d'un état débordé dans IndexedDB (le contexte n'importe pas de composant :
 *   App.jsx lui passe le sien).
 */
export function DataProvider({ children, chargement: ecranChargement = null }) {
  const { user } = useAuth();
  // Périmètre du cache local : par ORGANISATION en mode SaaS (deux comptes sur
  // le même appareil ne partagent jamais leurs données), clé historique en
  // mode local. Stable pendant toute la vie du Provider (remonté au login).
  const scopeRef = useRef(isSupabaseConfigured ? (user.org?.id || user.org_id || user.id) : null);
  const scope = scopeRef.current;
  // L'état se relit d'ordinaire d'un coup dans localStorage. S'il a débordé
  // dans IndexedDB (stockage local saturé, voir dataState.js), la lecture est
  // asynchrone : l'écran de chargement reste affiché le temps de la relire —
  // ni la synchronisation ni les écrans ne démarrent sur un état vide.
  const [chargement, setChargement] = useState(() => {
    const lu = lireEtatLocal(scope);
    return lu.debordement ? null : { etat: lu.etat, lu: true };
  });
  useEffect(() => {
    if (chargement) return undefined;
    let actif = true;
    chargerEtatDebordement(scope).then((resultat) => { if (actif) setChargement(resultat); });
    return () => { actif = false; };
  }, [chargement, scope]);
  if (!chargement) return ecranChargement;
  return (
    <DataProviderCharge scope={scope} etatInitial={chargement.etat} ecritureBloquee={!chargement.lu}>
      {children}
    </DataProviderCharge>
  );
}

// Un seul rapport de saturation par session : les tailles suffisent à savoir
// ce qui remplit l'appareil, inutile de les renvoyer à chaque enregistrement.
let saturationSignalee = false;
const taille = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1).replace('.', ',')} M` : `${Math.round(n / 1e3)} k`);
const signalerSaturation = (state, { ou, effacees }) => {
  if (saturationSignalee) return;
  saturationSignalee = true;
  const { caracteres, collections } = mesurerEtat(state);
  const detail = collections.slice(0, 4).map((c) => `${c.nom} ${taille(c.caracteres)}`
    + (c.images ? ` (${c.images} images, ${taille(c.caracteresImages)})` : '')).join(' · ');
  const issue = ou === 'debordement' ? 'état rangé dans IndexedDB' : 'IndexedDB indisponible, rien n’est enregistré';
  signalerErreur(new Error(`Stockage local saturé : ${issue} — état ${taille(caracteres)} caractères : ${detail}`
    + ` — copies périmées effacées : ${effacees.length}`), { origine: 'stockage-local' });
};

function DataProviderCharge({ children, scope, etatInitial, ecritureBloquee }) {
  const { user } = useAuth();
  const [state, setState] = useState(etatInitial);

  // Durcissement : en mode SaaS, on efface l'ancien tiroir PARTAGÉ de
  // l'appareil (clés historiques non préfixées). Même si un navigateur
  // ressert une vieille version de l'app depuis son cache, elle n'y
  // trouvera plus les données d'un autre compte à re-pousser.
  useEffect(() => {
    if (!isSupabaseConfigured) return;
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem('bestasolar_cart');
    } catch { /* stockage indisponible */ }
  }, []);

  const stateRef = useRef(state);
  stateRef.current = state;

  // Comptabilise le clic d'affiliation capturé à l'ouverture de l'app (?ref=…)
  // — en mode local seulement. Avec le serveur, le clic est compté dès
  // l'arrivée sur le lien, visiteur anonyme compris, au nom du parrain (voir
  // App.jsx) : le compter ici le noterait chez le visiteur, une fois connecté.
  useEffect(() => {
    if (isSupabaseConfigured) return;
    const code = consumeRefClick();
    if (!code) return;
    setState((s) =>
      s.partners.some((p) => memeCode(p.code, code) && p.status === 'actif')
        ? { ...s, referrals: [newReferral(code, 'clic'), ...(s.referrals || [])] }
        : s
    );
  }, []);

  // Échec d'enregistrement local : signalé à l'utilisateur, jamais avalé —
  // sinon il travaille sur des données qui disparaîtront à la fermeture de
  // l'app. Un stockage local saturé n'en est plus un (débordement vers
  // IndexedDB) : il reste l'absence d'IndexedDB, ou une copie débordée
  // illisible au lancement (on n'écrit alors pas par-dessus).
  const [storageError, setStorageError] = useState(ecritureBloquee);

  // Enregistre et rend compte : bandeau si rien n'a pu être écrit, rapport
  // de saturation (tailles seulement) dès que localStorage ne suffit plus.
  const enregistrer = useCallback((etat) => {
    if (ecritureBloquee) return;
    enregistrerEtat(etat, scope).then((resultat) => {
      setStorageError(resultat.ou === false);
      if (resultat.ou !== 'local') signalerSaturation(etat, resultat);
    });
  }, [scope, ecritureBloquee]);

  // Persistance locale débattue : éviter de sérialiser tout l'état (coût
  // O(taille des données) sur le thread principal) à chaque micro-mutation.
  useEffect(() => {
    const id = setTimeout(() => enregistrer(state), 400);
    return () => clearTimeout(id);
  }, [state, enregistrer]);

  // Flush immédiat de la dernière valeur avant fermeture ou passage en
  // arrière-plan (crucial sur mobile) — garantit zéro perte malgré le débat.
  useEffect(() => {
    const flush = () => enregistrer(stateRef.current);
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      flush();
    };
  }, [enregistrer]);

  // Répare les brouillons créés avec une version antérieure : leur auteur
  // manquait, donc la politique RLS refusait leur première synchronisation.
  // Le brouillon appartient nécessairement à la session qui le reprend.
  useEffect(() => {
    if (!isSupabaseConfigured || !user?.id) return;
    setState((current) => {
      const partner = (current.partners || []).find((item) => item.userId === user.id);
      let repaired = false;
      const leads = (current.leads || []).map((lead) => {
        if (lead.assignedTo || lead.registeredByUserId) return lead;
        repaired = true;
        return {
          ...lead,
          assignedTo: user.id,
          registeredByUserId: user.id,
          registeredByPartnerId: partner?.id || null,
          registeredByPartnerName: partner?.name || null,
          registeredByPartnerCode: partner?.code || null,
        };
      });
      return repaired ? { ...current, leads } : current;
    });
  }, [user.id]);

  // Réplication Supabase (optionnelle, auto-détectée)
  const { syncStatus, syncError, enAttente, synchroniserMaintenant, premiereReception } = useRemoteSync(state, setState, stateRef, scope);

  // Équipe : profils de MON organisation quand le backend est configuré,
  // utilisateurs du seed sinon (mode local / démo).
  // En mode SaaS on part d'une équipe réduite à l'utilisateur courant : les
  // utilisateurs du seed appartiennent à une entreprise de démonstration et
  // leur « gérant » ferait croire à tort que l'espace en a un — l'utilisateur
  // seul dans son espace perdrait alors le droit de faire avancer ses clients.
  const [team, setTeam] = useState(() =>
    (isSupabaseConfigured ? [{ id: user.id, name: user.name, role: user.role, phone: user.phone || '', avatar: user.avatar }] : LOCAL_TEAM));
  // L'annuaire de départ ne contient que l'utilisateur : tant que le serveur
  // n'a pas répondu, on ne peut RIEN conclure sur la présence d'un gérant.
  // (En mode local, l'équipe de démonstration est connue d'emblée.)
  const [teamChargee, setTeamChargee] = useState(!isSupabaseConfigured);
  useEffect(() => {
    if (!isSupabaseConfigured) return;
    let on = true;
    fetchTeamProfiles(user.org?.id || user.org_id)
      .then((t) => { if (on && t.length) { setTeam(t); setTeamChargee(true); } })
      .catch(() => {}); // hors-ligne : équipe inconnue, aucun pouvoir déduit
    return () => { on = false; };
  }, [user.id, user.org?.id, user.org_id]);

  // Actions métier (stables : créées une fois sur setState)
  const actions = useMemo(() => createActions(setState), []);

  // Une tentative ratée ne nécessite aucune action manuelle : tant que l'app
  // est ouverte, on réveille la file chaque minute et immédiatement au retour
  // du réseau. Le planificateur serveur documenté complète ce filet quand
  // aucun appareil n'est ouvert.
  const [googleRetryTick, setGoogleRetryTick] = useState(0);
  useEffect(() => {
    const wake = () => setGoogleRetryTick((n) => n + 1);
    const interval = setInterval(wake, 60 * 1000);
    window.addEventListener('online', wake);
    return () => { clearInterval(interval); window.removeEventListener('online', wake); };
  }, []);

  // Reprise asynchrone de Google Contacts. La mutation locale ne dépend jamais
  // de ce réseau : partenaires et clients PUBLICS arrivés à échéance sont
  // tentés, un seul essai par contact à la fois.
  const googleSyncInFlight = useRef(new Set());
  useEffect(() => {
    if (!isSupabaseConfigured) return undefined;
    // Pas avant la première lecture du serveur : l'issue de l'envoi serait
    // notée sur la copie locale, peut-être périmée (un contact modifié depuis
    // sur un autre appareil). Cette copie passerait alors pour une
    // modification d'ici et l'emporterait sur celle du serveur.
    if (!premiereReception) return undefined;
    // La règle vit dans utils/contactsGoogle.js : partenaires et clients du
    // côté PUBLIC seulement. Les clients de l'espace Devis Pro n'y vont pas —
    // c'est l'entreprise personnelle de l'abonné.
    const due = contactsGoogleAEnvoyer({
      partners: state.partners,
      leads: state.leads,
      enCours: googleSyncInFlight.current,
    });
    if (!due.length) return undefined;
    let active = true;
    due.forEach(({ contact, contactType }) => {
      const key = `${contactType}:${contact.id}`;
      const setSyncStatus = contactType === 'lead'
        ? actions.setLeadGoogleContactSync
        : actions.setPartnerGoogleContactSync;
      // L'auteur de la fiche est figé à la création. Ce repli couvre les
      // anciens clients créés avant l'ajout du champ de traçabilité.
      const estClient = contactType === 'lead';
      const enregistrant = estClient
        ? (state.partners || []).find((partner) => partner.id === contact.registeredByPartnerId
          || partner.userId === contact.registeredByUserId
          || partner.userId === contact.assignedTo || partner.userId === contact.userId)
        : null;
      const membre = estClient
        ? team.find((member) => member.id === contact.registeredByUserId || member.id === contact.assignedTo || member.id === contact.userId)
        : null;
      const contactToSync = estClient ? {
        ...contact,
        registeredByName: contact.registeredByName || contact.registeredByPartnerName || enregistrant?.name || membre?.name || '',
        registeredByCode: contact.registeredByCode || contact.registeredByPartnerCode || enregistrant?.code || '',
        registeredByUserId: contact.registeredByUserId || contact.assignedTo || contact.userId || null,
      } : contact;
      googleSyncInFlight.current.add(key);
      // L'issue fixe TOUJOURS le prochain essai (15 s, 30 s, 1 min…) : jamais
      // de renvoi en boucle, jamais 5 minutes d'attente pour un raté passager.
      syncGoogleContact(contactToSync, contactType)
        .then((result) => { if (active) setSyncStatus(contact.id, issueSyncGoogle(contact, result)); })
        .catch((error) => {
          if (active) {
            setSyncStatus(contact.id, issueSyncGoogle(contact, {
              status: 'failed', error: error.message || 'Synchronisation Google impossible.',
            }));
          }
        })
        .finally(() => googleSyncInFlight.current.delete(key));
    });
    return () => { active = false; };
  }, [state.partners, state.leads, state.proClients, actions, team, googleRetryTick, premiereReception]);

  // Réveil À L'HEURE du prochain essai : la minuterie d'une minute ci-dessus
  // ferait attendre jusqu'à 60 s un contact repris au bout de 15.
  useEffect(() => {
    if (!isSupabaseConfigured) return undefined;
    const delai = prochaineRepriseGoogle({ partners: state.partners, leads: state.leads });
    if (delai === null) return undefined;
    const reveil = setTimeout(() => setGoogleRetryTick((n) => n + 1), Math.max(500, delai + 50));
    return () => clearTimeout(reveil);
  }, [state.partners, state.leads]);

  // Profil partenaire de l'utilisateur garanti dès l'ouverture de l'app.
  // C'est lui qui porte les commissions : sans profil, une affaire gagnée
  // n'a aucun apporteur à rémunérer et la commission n'est jamais créée —
  // silencieusement. L'action est idempotente (id déterministe p-user-<id>).
  //
  // Avec le serveur : pas avant sa première lecture. Sur un appareil neuf,
  // le profil n'est pas encore là ; créé trop tôt, ce profil vierge passait
  // pour une modification d'ici, l'emportait à la réception et écrasait le
  // vrai sur le serveur — numéro Mobile Money effacé, CODE PARTENAIRE changé
  // (celui des liens de parrainage déjà diffusés).
  useEffect(() => {
    if (isSupabaseConfigured && !premiereReception) return;
    if (user?.id) actions.ensurePartnerForUser(user);
  }, [user?.id, actions, premiereReception]); // eslint-disable-line react-hooks/exhaustive-deps

  // Le réseau reste une lecture serveur distincte de l'état local.
  const reseau = useReseau();

  // Sélecteurs dérivés de l'état courant
  const helpers = useMemo(() => ({
    getPartnerById: (id) => state.partners.find((p) => p.id === id),
    getPartnerByUserId: (userId) => state.partners.find((p) => p.userId === userId),
    getSubscriptionForUser: (userId) => (state.subscriptions || []).find((x) => x.userId === userId),
    getCompanyForUser: (userId) => (state.companies || []).find((c) => c.userId === userId),
    getLeadById: (id) => state.leads.find((l) => l.id === id),
    getUserById: (id) => team.find((u) => u.id === id),
    proClientsForUser: (userId) => (state.proClients || []).filter((c) => c.userId === userId),
    getProClientById: (id) => (state.proClients || []).find((c) => c.id === id),
    leadsForUser: (user) =>
      user.role === 'gerant' ? state.leads : state.leads.filter((l) => l.assignedTo === user.id),
  }), [state, team]);

  // Chaque point d'entrée de l'espace Devis Pro passe par cette action. Elle
  // fige donc l'auteur immédiatement, quels que soient son mode d'inscription
  // (email, téléphone, Google ou parrainage) et l'écran utilisé pour créer le
  // client. Le partenaire correspondant n'est qu'un complément de traçabilité.
  const clientActions = useMemo(() => ({
    // L'auteur doit être présent avant la persistance distante : les règles RLS
    // n'autorisent un partenaire qu'à créer les clients qui lui appartiennent.
    addLead: (lead) => actions.addLead({
      ...lead,
      assignedTo: lead.assignedTo || user.id,
    }),
    addProClient: (client) => {
      const partner = (state.partners || []).find((item) => item.userId === user.id);
      return actions.addProClient({
        ...client,
        registeredByUserId: client.registeredByUserId || user.id,
        registeredByName: client.registeredByName || user.name || '',
        registeredByPartnerId: client.registeredByPartnerId || partner?.id || null,
        registeredByPartnerName: client.registeredByPartnerName || partner?.name || null,
        registeredByPartnerCode: client.registeredByPartnerCode || partner?.code || null,
        registeredByPartner: partner || null,
      });
    },
  }), [actions, state.partners, user.id, user.name]);

  // Catalogue : `products` ne contient que les produits PUBLIÉS — devis,
  // dimensionnement, kits et panier ignorent ainsi les brouillons sans le
  // savoir. La boutique lit `catalogueComplet` pour les montrer au gérant.
  const produitsVisibles = useMemo(() => produitsPublies(state.products), [state.products]);
  // Factures : chacune porte ses paiements (`paiements`), lus dans leur
  // collection — les écrans n'ont pas à savoir où ils sont rangés.
  const facturesJointes = useMemo(
    () => joindrePaiements(state.factures || [], state.facturePaiements || []),
    [state.factures, state.facturePaiements],
  );

  return (
    <DataContext.Provider value={{ ...state, products: produitsVisibles, catalogueComplet: state.products, factures: facturesJointes, ...actions, ...helpers, ...reseau, ...clientActions, syncStatus, syncError, enAttente, synchroniserMaintenant, stages: seed.stages, lostStage: seed.LOST_STAGE, productCategories: seed.productCategories, monthlyData: seed.monthlyData, team, teamChargee, storageError }}>
      {children}
    </DataContext.Provider>
  );
}

export function useData() {
  const ctx = useContext(DataContext);
  if (!ctx) throw new Error('useData doit être utilisé dans <DataProvider>');
  return ctx;
}
