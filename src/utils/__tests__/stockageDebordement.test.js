// Stockage local saturé : l'état déborde dans IndexedDB au lieu d'être perdu.
// localStorage simulé avec un quota (il refuse au-delà, comme un téléphone),
// IndexedDB simulé — et capable d'échouer.
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../lib/supabase', () => ({ isSupabaseConfigured: true, supabase: {} }));

let QUOTA = 2000;
const store = new Map();
const utilise = () => [...store].reduce((t, [k, v]) => t + k.length + v.length, 0);
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => {
    const texte = String(v);
    const apres = utilise() - (store.has(k) ? k.length + store.get(k).length : 0) + k.length + texte.length;
    if (apres > QUOTA) throw new DOMException('quota', 'QuotaExceededError');
    store.set(k, texte);
  },
  removeItem: (k) => store.delete(k),
  key: (i) => [...store.keys()][i] ?? null,
  get length() { return store.size; },
};

const {
  enregistrerEtat, lireEtatLocal, chargerEtatDebordement, copiesEffacables, mesurerEtat,
  reinitialiserDebordement, loadState, MARQUEUR_DEBORDEMENT, buildInitialState,
} = await import('../../context/dataState');
const { executerConsignePurge, poserConsignePurge } = await import('../suppressionCompte');

const idbSimule = () => {
  const base = new Map();
  return {
    base,
    panne: false,
    lire(cle) { return this.panne ? Promise.reject(new Error('panne')) : Promise.resolve(base.get(cle)); },
    ecrire(cle, v) { if (this.panne) return Promise.reject(new Error('panne')); base.set(cle, v); return Promise.resolve(); },
  };
};
// Un état « réel » (bonne version du seed) gonflé de leads pour dépasser le quota.
const etat = (n) => ({ ...buildInitialState(), leads: Array.from({ length: n }, (_, i) => ({ id: `l${i}`, name: 'x'.repeat(40) })) });

beforeEach(() => {
  store.clear();
  reinitialiserDebordement();
  QUOTA = 2000;
});

describe('enregistrement : localStorage d’abord', () => {
  it('l’état tient : il est écrit comme avant', async () => {
    QUOTA = 1e7;
    const idb = idbSimule();
    expect((await enregistrerEtat(etat(3), 'org-1', idb)).ou).toBe('local');
    expect(lireEtatLocal('org-1').etat.leads).toHaveLength(3);
    expect(idb.base.size).toBe(0);
  });
});

describe('saturé : on fait d’abord de la place', () => {
  it('une copie périmée d’une autre organisation, sans envoi en attente, est effacée', async () => {
    const e = etat(3);
    QUOTA = JSON.stringify(e).length + 200;
    store.set('bestasolar_data_ancienne-org', 'y'.repeat(400)); // assez pour saturer
    const idb = idbSimule();
    const r = await enregistrerEtat(e, 'org-1', idb);
    expect(r).toEqual({ ou: 'local', effacees: ['bestasolar_data_ancienne-org'] });
    expect(store.has('bestasolar_data_ancienne-org')).toBe(false);
    expect(idb.base.size).toBe(0);
  });

  it('une copie avec des envois en attente n’est jamais effacée', () => {
    store.set('bestasolar_data_a', '{}');
    store.set('bestasolar_file_sync_a', '{"leads":{"l1":{}}}');
    store.set('bestasolar_data_b', '{}');
    store.set('bestasolar_file_sync_b', '{}');
    store.set('bestasolar_data_org-1', '{}');
    const lire = (k) => store.get(k) ?? null;
    expect(copiesEffacables([...store.keys()], 'org-1', lire)).toEqual(['bestasolar_data_b']);
  });

  it('mode local (sans serveur) : rien n’est effacé, il n’y a pas d’autre copie', () => {
    store.set('bestasolar_data_b', '{}');
    expect(copiesEffacables([...store.keys()], null, (k) => store.get(k) ?? null)).toEqual([]);
  });

  it('une copie déjà débordée (simple marqueur) est laissée', () => {
    store.set('bestasolar_data_b', JSON.stringify({ [MARQUEUR_DEBORDEMENT]: true }));
    expect(copiesEffacables([...store.keys()], 'org-1', (k) => store.get(k) ?? null)).toEqual([]);
  });
});

describe('toujours saturé : débordement vers IndexedDB', () => {
  it('l’état part dans IndexedDB et un marqueur le remplace dans localStorage', async () => {
    store.set('bestasolar_data_org-1', JSON.stringify(etat(2)));
    QUOTA = JSON.stringify(etat(2)).length + 100;
    const idb = idbSimule();
    const gros = etat(200);
    expect((await enregistrerEtat(gros, 'org-1', idb)).ou).toBe('debordement');
    expect(JSON.parse(idb.base.get('bestasolar_data_org-1')).leads).toHaveLength(200);
    // La vieille copie de 2 leads n'est plus là pour être relue au lancement.
    expect(JSON.parse(store.get('bestasolar_data_org-1'))[MARQUEUR_DEBORDEMENT]).toBe(true);
  });

  it('au lancement : le marqueur renvoie vers IndexedDB, qui rend l’état complet', async () => {
    const idb = idbSimule();
    await enregistrerEtat(etat(200), 'org-1', idb);
    reinitialiserDebordement();
    expect(lireEtatLocal('org-1')).toEqual({ debordement: true });
    const { etat: relu, lu } = await chargerEtatDebordement('org-1', idb);
    expect(lu).toBe(true);
    expect(relu.leads).toHaveLength(200);
  });

  it('une fois débordé, la session écrit directement dans IndexedDB', async () => {
    const idb = idbSimule();
    await enregistrerEtat(etat(200), 'org-1', idb);
    QUOTA = 1e7; // même si de la place se libère : pas de va-et-vient
    expect((await enregistrerEtat(etat(201), 'org-1', idb)).ou).toBe('debordement');
    expect(JSON.parse(idb.base.get('bestasolar_data_org-1')).leads).toHaveLength(201);
    expect(JSON.parse(store.get('bestasolar_data_org-1'))[MARQUEUR_DEBORDEMENT]).toBe(true);
  });

  it('une ancienne version de l’app qui relirait le marqueur repart de l’état initial, jamais d’un état tronqué', () => {
    store.set('bestasolar_data_org-1', JSON.stringify({ [MARQUEUR_DEBORDEMENT]: true, le: 'x' }));
    expect(loadState('org-1')).toEqual(buildInitialState());
  });
});

describe('IndexedDB en panne', () => {
  it('à l’écriture : échec signalé, et l’ancienne copie locale n’est pas détruite', async () => {
    store.set('bestasolar_data_org-1', JSON.stringify(etat(2)));
    QUOTA = JSON.stringify(etat(2)).length + 100;
    const idb = idbSimule();
    idb.panne = true;
    expect((await enregistrerEtat(etat(200), 'org-1', idb)).ou).toBe(false);
    expect(JSON.parse(store.get('bestasolar_data_org-1')).leads).toHaveLength(2);
  });

  it('à la lecture : « lu: false », pour que l’app n’écrive pas un état vide par-dessus', async () => {
    const idb = idbSimule();
    await enregistrerEtat(etat(200), 'org-1', idb);
    idb.panne = true;
    const r = await chargerEtatDebordement('org-1', idb);
    expect(r.lu).toBe(false);
    expect(idb.base.has('bestasolar_data_org-1')).toBe(true);
  });
});

describe('mesure de ce qui pèse (rapport, sans donnée client)', () => {
  it('taille de chaque collection et images rangées en texte', () => {
    const photo = `data:image/jpeg;base64,${'A'.repeat(5000)}`;
    const m = mesurerEtat({ products: [{ id: 'p1', image: photo }, { id: 'p2', image: photo }], leads: [{ id: 'l1' }] });
    expect(m.collections[0]).toMatchObject({ nom: 'products', images: 2, caracteresImages: 2 * photo.length });
    expect(m.collections[1]).toMatchObject({ nom: 'leads', images: 0 });
    expect(m.caracteres).toBe(m.collections.reduce((t, c) => t + c.caracteres, 0));
  });
});

describe('suppression de compte', () => {
  it('les clés effacées sont remises à l’appelant, qui efface aussi leur copie IndexedDB', () => {
    QUOTA = 1e7;
    store.set('bestasolar_data_org-1', JSON.stringify({ [MARQUEUR_DEBORDEMENT]: true }));
    poserConsignePurge({ scope: 'org-1', userId: 'u1' });
    const vues = [];
    executerConsignePurge(globalThis.localStorage, (cles) => vues.push(...cles));
    expect(vues).toContain('bestasolar_data_org-1');
  });
});
