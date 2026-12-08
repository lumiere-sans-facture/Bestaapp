/* Stockage local saturé (bandeau « Enregistrement impossible sur cet
   appareil ») : l'état déborde dans IndexedDB au lieu d'être perdu.
   On remplit localStorage jusqu'à son plafond réel (≈ 5 Mo dans Chromium)
   avec des données que l'app ne peut pas effacer, puis on crée un client :
   pas de bandeau, l'état est dans IndexedDB, un marqueur le remplace dans
   localStorage, et après rechargement le client est toujours là. Le journal
   des erreurs reçoit les tailles (jamais de donnée client). Sans IndexedDB,
   le bandeau reste l'alerte honnête d'avant. Lancer `npm run dev` à côté. */
import { chromium } from '@playwright/test';
const nav = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1194/chrome-linux/chrome' });
const R = []; const ok = (c, m) => { R.push(`${c ? '✓ ' : '❌'} ${m}`); return c; };
const B = 'http://localhost:3000';
const GERANT = { id: 'u1', email: 'adam@bestasolar.bj', name: 'Adam', role: 'gerant', phone: '+229', avatar: 'A' };

/** Remplit localStorage jusqu'au plafond (recherche dichotomique). */
const saturer = (page) => page.evaluate(() => {
  let bas = 0; let haut = 12e6;
  while (bas < haut) {
    const milieu = Math.ceil((bas + haut) / 2);
    try { localStorage.setItem('remplissage', 'x'.repeat(milieu)); bas = milieu; } catch { haut = milieu - 1; }
  }
  localStorage.setItem('remplissage', 'x'.repeat(bas));
  return bas;
});
const creerClient = async (page, nom) => {
  await page.goto(B + '/clients'); await page.waitForSelector('.page', { timeout: 15000 }); await page.waitForTimeout(600);
  await page.locator('button:has-text("Nouveau client")').click(); await page.waitForTimeout(400);
  await page.locator('.sheet input[placeholder="Ex : Kossi Agboka"]').fill(nom);
  await page.locator('.sheet button[type="submit"]').click();
  await page.waitForTimeout(1800); // enregistrement débattu (400 ms) + IndexedDB
};
const lireIdb = (page) => page.evaluate(() => new Promise((resolve) => {
  const d = indexedDB.open('bestasolar');
  d.onsuccess = () => {
    const base = d.result;
    if (!base.objectStoreNames.contains('etat')) { resolve(null); return; }
    const g = base.transaction('etat').objectStore('etat').get('bestasolar_data');
    g.onsuccess = () => resolve(g.result ? JSON.parse(g.result) : null);
    g.onerror = () => resolve(null);
  };
  d.onerror = () => resolve(null);
}));

const ouvrir = async ({ sansIdb = false } = {}) => {
  const ctx = await nav.newContext({ viewport: { width: 412, height: 900 }, isMobile: true, hasTouch: true });
  if (sansIdb) await ctx.addInitScript(() => { delete window.indexedDB; window.indexedDB = undefined; });
  const rapports = [];
  await ctx.route('**/api/erreur**', async (route) => {
    try { rapports.push(...(JSON.parse(route.request().postData() || '{}').rapports || [])); } catch { /* corps illisible */ }
    await route.fulfill({ status: 204, body: '' });
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => R.push('❌ ERREUR JS : ' + e));
  await page.goto(B + '/privacy.html');
  await page.evaluate((u) => {
    localStorage.setItem('bestasolar_user', JSON.stringify(u));
    localStorage.setItem(`bestasolar_guide_accueil_v1:${u.id}`, 'termine');
  }, GERANT);
  await page.goto(B + '/dashboard'); await page.locator('.tab-bar').waitFor({ timeout: 15000 }); await page.waitForTimeout(1200);
  return { ctx, page, rapports };
};

// ---- 1. Mémoire pleine : l'état déborde dans IndexedDB ----
{
  const { ctx, page, rapports } = await ouvrir();
  const rempli = await saturer(page);
  ok(rempli > 4e6, `localStorage rempli jusqu’à son plafond (${(rempli / 1e6).toFixed(1)} M caractères)`);
  await creerClient(page, 'Client Mémoire Pleine');
  ok(await page.locator('.storage-alert').count() === 0, 'pas de bandeau « Enregistrement impossible »');
  const marqueur = await page.evaluate(() => JSON.parse(localStorage.getItem('bestasolar_data')));
  ok(marqueur?.__indexedDB === true, 'localStorage ne garde qu’un marqueur à la place de l’état');
  const idb = await lireIdb(page);
  ok(!!idb?.leads?.some((l) => l.name === 'Client Mémoire Pleine'), 'l’état, avec le nouveau client, est dans IndexedDB');
  const rapport = rapports.find((r) => /Stockage local saturé/.test(r?.message || ''));
  const texte = JSON.stringify(rapport || '');
  ok(/rangé dans IndexedDB — état \d+ k caractères : \w+ \d+ k/.test(rapport?.message || ''),
    `journal : la saturation est signalée avec les tailles [${rapport?.message}]`);
  ok(!/Client Mémoire Pleine/.test(texte), 'journal : aucun nom de client dans le rapport');

  // Rechargement : relu depuis IndexedDB, rien n'est perdu.
  await page.goto(B + '/clients'); await page.waitForSelector('.page', { timeout: 15000 }); await page.waitForTimeout(800);
  ok(await page.locator('.client-card', { hasText: 'Client Mémoire Pleine' }).count() === 1, 'après rechargement, le client est toujours là');
  ok(await page.locator('.storage-alert').count() === 0, 'après rechargement, toujours pas de bandeau');

  // Et la session suivante continue d'enregistrer.
  await creerClient(page, 'Second Client');
  await page.reload(); await page.waitForSelector('.page', { timeout: 15000 }); await page.waitForTimeout(800);
  const noms = await page.locator('.client-card').allInnerTexts();
  ok(noms.some((t) => t.includes('Client Mémoire Pleine')) && noms.some((t) => t.includes('Second Client')),
    'un client ajouté après rechargement est lui aussi conservé');
  await page.screenshot({ path: (process.env.CAPTURES || '/tmp') + '/stockage-sature.png' });
  await ctx.close();
}

// ---- 2. Sans IndexedDB (navigateur qui le refuse) : l'alerte d'avant ----
{
  const { ctx, page } = await ouvrir({ sansIdb: true });
  await saturer(page);
  await creerClient(page, 'Client Sans Secours');
  ok(await page.locator('.storage-alert').count() === 1, 'sans IndexedDB, le bandeau prévient toujours que rien n’est enregistré');
  await ctx.close();
}

console.log(R.join('\n'));
await nav.close();
process.exit(R.some((l) => l.startsWith('❌')) ? 1 : 0);
