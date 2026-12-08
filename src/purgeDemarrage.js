// Importé EN PREMIER par main.jsx : les modules s'évaluent dans l'ordre de
// leurs imports, donc ce nettoyage passe avant que le client Supabase ou
// l'app ne relisent le stockage (voir utils/suppressionCompte.js).
import { executerConsignePurge } from './utils/suppressionCompte';
import { supprimerIdb } from './context/stockageIdb';

// Les données d'un compte supprimé peuvent aussi être rangées dans IndexedDB
// (débordement d'un stockage local saturé, voir context/dataState.js) : leur
// copie y est effacée avec la clé.
executerConsignePurge(globalThis.localStorage, (cles) => {
  cles.filter((cle) => cle.startsWith('bestasolar_data')).forEach((cle) => supprimerIdb(cle).catch(() => {}));
});
