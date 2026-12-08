// Débordement du stockage local vers IndexedDB.
//
// localStorage plafonne à ~5 Mo par application, et l'état de l'app (catalogue
// partagé et ses photos compris) peut le dépasser : plus rien ne s'enregistrait
// alors sur l'appareil (bandeau « Enregistrement impossible sur cet appareil »).
// IndexedDB, lui, dispose d'une part de l'espace libre du téléphone. L'état y
// est rangé quand il ne tient plus dans localStorage (voir dataState.js,
// `enregistrerEtat`) — toujours sur l'appareil : l'app reste local-first.
//
// Petite enveloppe à promesses, sans dépendance. Toute indisponibilité
// (navigation privée, API absente, base bloquée) se traduit par un rejet : à
// l'appelant de retomber sur le comportement d'avant.

const BASE = 'bestasolar';
const MAGASIN = 'etat';
const VERSION = 1;

let ouverture = null;

/** Ouvre (une seule fois) la base de l'application. */
const ouvrir = () => {
  if (ouverture) return ouverture;
  ouverture = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB indisponible'));
      return;
    }
    const demande = indexedDB.open(BASE, VERSION);
    demande.onupgradeneeded = () => {
      if (!demande.result.objectStoreNames.contains(MAGASIN)) demande.result.createObjectStore(MAGASIN);
    };
    demande.onsuccess = () => resolve(demande.result);
    demande.onerror = () => reject(demande.error || new Error('IndexedDB : ouverture refusée'));
    demande.onblocked = () => reject(new Error('IndexedDB : ouverture bloquée'));
  });
  // Un échec n'est pas définitif (onglet qui bloquait la mise à niveau…) :
  // la prochaine demande retentera.
  ouverture.catch(() => { ouverture = null; });
  return ouverture;
};

/** Une opération sur le magasin, résolue à la fin de SA transaction. */
const operation = async (mode, action) => {
  const base = await ouvrir();
  return new Promise((resolve, reject) => {
    const transaction = base.transaction(MAGASIN, mode);
    const demande = action(transaction.objectStore(MAGASIN));
    transaction.oncomplete = () => resolve(demande?.result);
    transaction.onerror = () => reject(transaction.error || new Error('IndexedDB : transaction refusée'));
    transaction.onabort = () => reject(transaction.error || new Error('IndexedDB : transaction annulée'));
  });
};

/** Valeur rangée sous `cle` — `undefined` si absente. */
export const lireIdb = (cle) => operation('readonly', (magasin) => magasin.get(cle));

/** Range `valeur` sous `cle` (écrase la précédente). */
export const ecrireIdb = (cle, valeur) => operation('readwrite', (magasin) => magasin.put(valeur, cle));

/** Efface `cle`. */
export const supprimerIdb = (cle) => operation('readwrite', (magasin) => magasin.delete(cle));
