/* Stockage local saturé, mode connecté : la place prise par la copie d'une
   AUTRE organisation (ancien compte, ancienne organisation sur ce téléphone)
   est rendue si rien n'y attend d'envoi — le serveur a tout. Une copie qui a
   encore des envois en attente, elle, est gardée, et l'état déborde alors
   dans IndexedDB. Dans les deux cas : pas de bandeau, rien de perdu.

   Lancer avec un Supabase simulé :
     VITE_SUPABASE_URL=http://127.0.0.1:54321 VITE_SUPABASE_ANON_KEY=x npm run dev */
import { chromium } from '@playwright/test';
const nav = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1194/chrome-linux/chrome' });
const R = []; const ok = (c, m) => { R.push(`${c ? '✓ ' : '❌'} ${m}`); return c; };
const B = 'http://localhost:3000';
const UID = '00000000-0000-0000-0000-000000000001';
const P = { id: 'p1', email: 'gerant@x.tg', name: 'Kofi Gérant', role: 'gerant', org_id: 'org-1', phone: '', avatar: 'KG', is_platform_admin: false };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url'); const exp = Math.floor(Date.now() / 1000) + 86400;
const JETON = `${b64({ alg: 'HS256' })}.${b64({ email: P.email, exp, sub: UID })}.x`;

const ouvrir = async () => {
  const ctx = await nav.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.route('**/api/erreur**', (route) => route.fulfill({ status: 204, body: '' }));
  const db = {};
  await ctx.route('http://127.0.0.1:54321/**', async (route) => {
    const req = route.request(); const c = new URL(req.url()).pathname;
    const json = (b, s = 200) => route.fulfill({ status: s, contentType: 'application/json', body: JSON.stringify(b) });
    const unique = (req.headers().accept || '').includes('vnd.pgrst.object');
    if (c === '/auth/v1/token') return json({ access_token: JETON, refresh_token: 'r', token_type: 'bearer', expires_in: 86400, expires_at: exp, user: { id: UID, email: P.email, aud: 'authenticated', app_metadata: {}, user_metadata: {} } });
    if (c.startsWith('/auth/v1/user')) return json({ id: UID, email: P.email });
    if (c === '/rest/v1/profiles') return json(unique ? P : [P]);
    if (c === '/rest/v1/orgs') { const o = { id: 'org-1', name: 'BestaSolar', kind: 'interne' }; return json(unique ? o : [o]); }
    if (c.startsWith('/functions/') || c.startsWith('/rest/v1/rpc/')) return json(null);
    const table = decodeURIComponent(c.replace('/rest/v1/', ''));
    const lignes = db[table] || (db[table] = new Map());
    if (req.method() === 'GET') return json([...lignes.values()].map((l) => (table === 'tombstones' ? l.data : l)));
    if (req.method() === 'POST') {
      const corps = JSON.parse(req.postData() || '[]');
      for (const r of (Array.isArray(corps) ? corps : [corps])) lignes.set(r.id, { id: r.id, org_id: r.org_id, data: r.data ?? r });
      return route.fulfill({ status: 201, body: '' });
    }
    return json([]);
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => R.push('❌ ERREUR JS : ' + e));
  await page.goto(B + '/login'); await page.waitForSelector('.login-form');
  await page.fill('input[type="email"]', P.email);
  await page.fill('input[type="password"]', 'motdepasse123');
  await page.click('button[type="submit"]');
  await page.locator('.sidebar').waitFor({ timeout: 30000 });
  await page.waitForTimeout(1500);
  return { ctx, page };
};

/** Remplit le stockage avec la copie d'une autre organisation, jusqu'au plafond. */
const remplirAvecAutreCopie = (page, { enAttente }) => page.evaluate(({ enAttente }) => {
  if (enAttente) localStorage.setItem('bestasolar_file_sync_org-ancienne', JSON.stringify({ leads: { l9: { op: 'upsert' } } }));
  let bas = 0; let haut = 12e6;
  while (bas < haut) {
    const milieu = Math.ceil((bas + haut) / 2);
    try { localStorage.setItem('bestasolar_data_org-ancienne', 'x'.repeat(milieu)); bas = milieu; } catch { haut = milieu - 1; }
  }
  localStorage.setItem('bestasolar_data_org-ancienne', 'x'.repeat(bas));
  return bas;
}, { enAttente });
// Le client est créé SANS recharger la page : stockage plein, la session de
// connexion (rangée elle aussi dans localStorage) ne pourrait pas se
// réécrire au rechargement. Sur un vrai téléphone, c'est l'état de l'app qui
// remplit le stockage, et c'est son enregistrement qui libère la place.
const allerAuxClients = async (page) => {
  await page.goto(B + '/clients'); await page.waitForSelector('.page', { timeout: 15000 }); await page.waitForTimeout(600);
};
const creerClient = async (page, nom) => {
  await page.locator('button:has-text("Nouveau client")').first().click(); await page.waitForTimeout(400);
  await page.locator('.sheet input[placeholder="Ex : Kossi Agboka"]').fill(nom);
  await page.locator('.sheet button[type="submit"]').click();
  await page.waitForTimeout(1800);
};
const cles = (page) => page.evaluate(() => Object.keys(localStorage));
const etatLocal = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('bestasolar_data_org-1') || 'null'));

// ---- 1. Copie périmée sans envoi en attente : effacée, l'état reste dans localStorage ----
{
  const { ctx, page } = await ouvrir();
  await allerAuxClients(page);
  const rempli = await remplirAvecAutreCopie(page, { enAttente: false });
  ok(rempli > 4e6, `copie d’une ancienne organisation : ${(rempli / 1e6).toFixed(1)} M caractères, stockage plein`);
  await creerClient(page, 'Client Place Rendue');
  ok(await page.locator('.storage-alert').count() === 0, 'pas de bandeau');
  ok(!(await cles(page)).includes('bestasolar_data_org-ancienne'), 'la copie périmée a été effacée');
  const e = await etatLocal(page);
  ok(!!e?.leads?.some((l) => l.name === 'Client Place Rendue') && !e.__indexedDB, 'l’état est de nouveau enregistré dans localStorage, client compris');
  await ctx.close();
}

// ---- 2. Copie avec envois en attente : gardée, l'état déborde dans IndexedDB ----
{
  const { ctx, page } = await ouvrir();
  await allerAuxClients(page);
  await remplirAvecAutreCopie(page, { enAttente: true });
  await creerClient(page, 'Client Débordé');
  ok(await page.locator('.storage-alert').count() === 0, 'pas de bandeau');
  ok((await cles(page)).includes('bestasolar_data_org-ancienne'), 'la copie qui attend des envois est gardée');
  ok((await etatLocal(page))?.__indexedDB === true, 'l’état de l’organisation courante a débordé dans IndexedDB');
  await page.reload(); await page.locator('.sidebar').waitFor({ timeout: 30000 });
  await page.goto(B + '/clients'); await page.waitForSelector('.page', { timeout: 15000 }); await page.waitForTimeout(800);
  ok(await page.locator('.client-card', { hasText: 'Client Débordé' }).count() === 1, 'après rechargement, le client est là (relu d’IndexedDB)');
  await ctx.close();
}

console.log(R.join('\n'));
await nav.close();
process.exit(R.some((l) => l.startsWith('❌')) ? 1 : 0);
