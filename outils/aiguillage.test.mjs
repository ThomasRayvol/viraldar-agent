// Essais de l'aiguillage vers la base étendue (src/aiguillage.ts), avec un fetch simulé : `npm run tester`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { creerAiguillage, etatNeuf, RPC_ETENDUES } from "../src/aiguillage.ts";

const SUPA = "https://projet.supabase.co", BASE = "https://base.exemple";
const json = (corps, status = 200) => new Response(JSON.stringify(corps), { status, headers: { "content-type": "application/json" } });
const EN_TETES = { apikey: "cle-publique", Authorization: "Bearer jeton", "x-viraldar-produit": "prod-1", "Content-Type": "application/json" };

/** Un fetch simulé : `routes` = { "<hôte>/<chemin>": (requête) => Response | Promise<Response> } ; garde le journal. */
function monde(routes) {
  const journal = [];
  const f = async (url, init = {}) => {
    const u = String(url).split("?")[0];
    const h = new Headers(init.headers);
    journal.push({ url: u, h, corps: init.body });
    const r = routes[u];
    if (!r) throw new TypeError("fetch failed : " + u);
    return r({ url: u, h, corps: init.body, signal: init.signal });
  };
  return { f, journal, vers: (prefixe) => journal.filter((j) => j.url.startsWith(prefixe)).map((j) => j.url.slice(prefixe.length)) };
}
const jamais = ({ signal }) => new Promise((_, rejeter) => signal.addEventListener("abort", () => rejeter(signal.reason)));
function monter(routes, plus = {}) {
  const m = monde(routes);
  let heure = 1_000_000;
  const a = creerAiguillage({ baseUrl: BASE, supabaseUrl: SUPA, fetch: m.f, etat: etatNeuf(), maintenant: () => heure, delaiMs: 40, qui: () => "u1", ...plus });
  const rpc = (nom, args = {}) => a.fetch(`${SUPA}/rest/v1/rpc/${nom}`, { method: "POST", headers: EN_TETES, body: JSON.stringify(args) });
  return { ...m, a, rpc, avancer: (ms) => { heure += ms; } };
}

test("sans adresse de base étendue, rien ne change", async () => {
  const m = monde({ [`${SUPA}/rest/v1/rpc/posts_page`]: () => json({ posts: [] }) });
  for (const baseUrl of ["", undefined, null, "   ", "pas-une-adresse"]) {
    const a = creerAiguillage({ baseUrl, supabaseUrl: SUPA, fetch: m.f });
    assert.equal(a.actif, false);
    assert.equal(a.fetch, m.f);
    await a.produitChange("p");
  }
});

test("aiguillage : les RPC des posts vers la base étendue, le reste vers Supabase", async () => {
  const t = monter({
    [`${BASE}/rpc/posts_page`]: () => json({ posts: [{ id: "1" }] }),
    [`${SUPA}/rest/v1/rpc/plan_signalements`]: () => json([]),
    [`${SUPA}/rest/v1/favoris`]: () => json([]),
    [`${SUPA}/auth/v1/user`]: () => json({}),
  });
  const r = await t.rpc("posts_page", { p_mode: "recherche" });
  assert.deepEqual(await r.json(), { posts: [{ id: "1" }] });
  const j = t.journal[0];
  assert.equal(j.url, `${BASE}/rpc/posts_page`);
  assert.equal(j.h.get("Authorization"), "Bearer jeton");
  assert.equal(j.h.get("x-viraldar-produit"), "prod-1");
  assert.equal(j.h.get("apikey"), null);
  assert.equal(j.corps, JSON.stringify({ p_mode: "recherche" }));
  await t.rpc("plan_signalements");
  await t.a.fetch(`${SUPA}/rest/v1/favoris?select=post_id`, { headers: EN_TETES });
  await t.a.fetch(`${SUPA}/auth/v1/user`, { headers: EN_TETES });
  assert.deepEqual(t.vers(BASE), ["/rpc/posts_page"]);
  assert.ok(RPC_ETENDUES.has("strategie_reperes") && !RPC_ETENDUES.has("mes_mots_cles_modifier") && !RPC_ETENDUES.has("carnet_deposer"));
});

test("repli après le délai, puis 5 minutes sur Supabase, puis nouvel essai", async () => {
  let panne = true;
  const t = monter({
    [`${BASE}/rpc/posts_infos`]: (q) => panne ? jamais(q) : json({ d: "base" }),
    [`${SUPA}/rest/v1/rpc/posts_infos`]: () => json({ d: "supabase" }),
  });
  assert.deepEqual(await (await t.rpc("posts_infos")).json(), { d: "supabase" });
  assert.equal(t.vers(BASE).length, 1);
  panne = false;
  t.avancer(4 * 60_000);
  assert.deepEqual(await (await t.rpc("posts_infos")).json(), { d: "supabase" });
  assert.equal(t.vers(BASE).length, 1, "pendant le repli, la base étendue n'est pas appelée");
  t.avancer(61_000);
  assert.deepEqual(await (await t.rpc("posts_infos")).json(), { d: "base" });
});

test("repli sur erreur réseau et sur 5xx ; une erreur métier (4xx) se rend telle quelle", async () => {
  const reseau = monter({ [`${SUPA}/rest/v1/rpc/mes_gardes`]: () => json({ posts: [] }) });
  assert.equal((await reseau.rpc("mes_gardes")).status, 200);
  assert.equal(reseau.journal.length, 2);
  const cinq = monter({ [`${BASE}/rpc/mes_gardes`]: () => json({ message: "bad gateway" }, 502), [`${SUPA}/rest/v1/rpc/mes_gardes`]: () => json({ posts: [] }) });
  assert.equal((await cinq.rpc("mes_gardes")).status, 200);
  await cinq.rpc("mes_gardes");
  assert.equal(cinq.vers(BASE).length, 1);
  const metier = monter({ [`${BASE}/rpc/mots_chercher`]: () => json({ code: "22023", message: "texte trop court" }, 400) });
  const r = await metier.rpc("mots_chercher", { p_texte: "a" });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).message, "texte trop court");
  assert.equal(metier.vers(SUPA).length, 0);
});

test("401 et 404 de la base étendue : rejoués sur Supabase, sans ouvrir le disjoncteur", async () => {
  let statut = 401;
  const t = monter({
    [`${BASE}/rpc/posts_modeles`]: () => json({ code: "PGRST301", message: "JWT" }, statut),
    [`${SUPA}/rest/v1/rpc/posts_modeles`]: () => json([]),
  });
  assert.equal((await t.rpc("posts_modeles")).status, 200);
  statut = 404;
  assert.equal((await t.rpc("posts_modeles")).status, 200);
  assert.equal(t.vers(BASE).length, 2);
});

test("VD001 : le carnet est demandé à Supabase, déposé, et l'appel rejoué une fois", async () => {
  let depose = false;
  const t = monter({
    [`${BASE}/rpc/posts_page`]: () => depose ? json({ posts: [] }) : json({ code: "VD001", message: "carnet requis" }, 400),
    [`${SUPA}/rest/v1/rpc/mon_carnet`]: () => json({ carnet: "{\"uid\":\"u1\"}", signature: "abcd" }),
    [`${BASE}/rpc/carnet_deposer`]: () => { depose = true; return json({ depose: true }); },
  });
  const r = await t.rpc("posts_page");
  assert.equal(r.status, 200);
  assert.deepEqual(t.journal.map((j) => j.url), [`${BASE}/rpc/posts_page`, `${SUPA}/rest/v1/rpc/mon_carnet`, `${BASE}/rpc/carnet_deposer`, `${BASE}/rpc/posts_page`]);
  assert.equal(t.journal[1].h.get("apikey"), "cle-publique");
  assert.equal(t.journal[1].h.get("x-viraldar-produit"), "prod-1");
  assert.deepEqual(JSON.parse(t.journal[2].corps), { p_carnet: "{\"uid\":\"u1\"}", p_signature: "abcd" });
});

test("VD001 simultanés : un seul dépôt", async () => {
  let depose = false;
  const t = monter({
    [`${BASE}/rpc/mes_mots_cles`]: () => depose ? json([]) : json({ code: "VD001" }, 400),
    [`${BASE}/rpc/mes_gardes`]: () => depose ? json({ posts: [] }) : json({ code: "VD001" }, 400),
    [`${SUPA}/rest/v1/rpc/mon_carnet`]: () => json({ carnet: "{}", signature: "ab" }),
    [`${BASE}/rpc/carnet_deposer`]: () => { depose = true; return json({ depose: true }); },
  });
  const [a, b] = await Promise.all([t.rpc("mes_mots_cles"), t.rpc("mes_gardes")]);
  assert.equal(a.status + b.status, 400);
  assert.equal(t.vers(BASE).filter((u) => u === "/rpc/carnet_deposer").length, 1);
});

test("le carnet ne remonte jamais : sans mon_carnet, refusé ou encore VD001, Supabase répond", async () => {
  const sans = monter({
    [`${BASE}/rpc/posts_page`]: () => json({ code: "VD001", message: "carnet requis" }, 400),
    [`${SUPA}/rest/v1/rpc/mon_carnet`]: () => json({ code: "PGRST202" }, 404),
    [`${SUPA}/rest/v1/rpc/posts_page`]: () => json({ posts: [], d: "supabase" }),
  });
  assert.equal((await (await sans.rpc("posts_page")).json()).d, "supabase");
  await sans.rpc("posts_page");
  assert.equal(sans.vers(BASE).length, 1, "sans mon_carnet, la base étendue est inutilisable : disjoncteur");
  const refuse = monter({
    [`${BASE}/rpc/posts_page`]: () => json({ code: "VD001" }, 400),
    [`${SUPA}/rest/v1/rpc/mon_carnet`]: () => json({ carnet: "{}", signature: "ab" }),
    [`${BASE}/rpc/carnet_deposer`]: () => json({ code: "42501", message: "carnet refusé : signature" }, 403),
    [`${SUPA}/rest/v1/rpc/posts_page`]: () => json({ d: "supabase" }),
  });
  assert.equal((await (await refuse.rpc("posts_page")).json()).d, "supabase");
  const encore = monter({
    [`${BASE}/rpc/posts_page`]: () => json({ code: "VD001" }, 400),
    [`${SUPA}/rest/v1/rpc/mon_carnet`]: () => json({ carnet: "{}", signature: "ab" }),
    [`${BASE}/rpc/carnet_deposer`]: () => json({ depose: false }),
    [`${SUPA}/rest/v1/rpc/posts_page`]: () => json({ d: "supabase" }),
  });
  assert.equal((await (await encore.rpc("posts_page")).json()).d, "supabase");
  assert.equal(encore.vers(BASE).filter((u) => u === "/rpc/posts_page").length, 2, "rejoué une seule fois");
});

const carnet = { [`${SUPA}/rest/v1/rpc/mon_carnet`]: () => json({ carnet: "{}", signature: "ab" }), [`${BASE}/rpc/carnet_deposer`]: () => json({ depose: true }) };

test("après une écriture que le carnet porte, il repart avant le prochain appel à la base étendue (drapeau)", async () => {
  const t = monter({ ...carnet,
    [`${SUPA}/rest/v1/favoris`]: () => new Response(null, { status: 204 }),
    [`${SUPA}/rest/v1/rpc/mes_mots_cles_modifier`]: () => json([]),
    [`${SUPA}/rest/v1/rpc/plan_signalements`]: () => json([]),
    [`${BASE}/rpc/posts_page`]: () => json({ posts: [] }),
  });
  const depots = () => t.vers(BASE).filter((u) => u === "/rpc/carnet_deposer").length;
  await t.a.fetch(`${SUPA}/rest/v1/favoris?post_id=eq.1`, { method: "PATCH", headers: EN_TETES, body: "{\"reprendre\":\"x\"}" });
  await t.a.fetch(`${SUPA}/rest/v1/favoris?post_id=eq.1`, { method: "DELETE", headers: EN_TETES });
  await t.rpc("plan_signalements");
  assert.equal(depots(), 0, "pas d'appel de plus tant que la base étendue ne sert pas");
  await t.rpc("posts_page");
  assert.equal(depots(), 1);
  assert.equal(t.journal.at(-1).url, `${BASE}/rpc/posts_page`);
  await t.rpc("posts_page");
  assert.equal(depots(), 1);
  await t.rpc("mes_mots_cles_modifier", { p_ajouter: ["x"] });
  await t.a.produitChange("prod-2");
  await t.rpc("posts_page");
  assert.equal(depots(), 2, "le carnet de prod-1 ; celui de prod-2 partira à son premier appel");
  await t.a.fetch(`${SUPA}/rest/v1/rpc/posts_page`, { method: "POST", headers: { ...EN_TETES, "x-viraldar-produit": "prod-2" }, body: "{}" });
  assert.equal(depots(), 3);
  assert.equal(t.journal.at(-2).h.get("x-viraldar-produit"), "prod-2");
});

test("connecteur (aussitot) : le carnet repart dès la fin de l'écriture", async () => {
  const t = monter({ ...carnet, [`${SUPA}/rest/v1/favoris`]: () => new Response(null, { status: 204 }), [`${SUPA}/rest/v1/produits`]: () => json([]) }, { aussitot: true });
  await t.a.fetch(`${SUPA}/rest/v1/favoris?post_id=eq.1`, { method: "DELETE", headers: EN_TETES });
  assert.deepEqual(t.journal.map((j) => j.url).slice(1), [`${SUPA}/rest/v1/rpc/mon_carnet`, `${BASE}/rpc/carnet_deposer`]);
  await t.a.produitChange("prod-9");
  assert.equal(t.journal.at(-1).h.get("x-viraldar-produit"), "prod-9");
  assert.equal(t.journal.length, 5);
});

test("une écriture refusée par Supabase ne marque rien", async () => {
  const t = monter({ ...carnet, [`${SUPA}/rest/v1/favoris`]: () => json({ message: "pas servi" }, 400), [`${BASE}/rpc/posts_page`]: () => json({ posts: [] }) });
  await t.a.fetch(`${SUPA}/rest/v1/favoris?post_id=eq.1`, { method: "PATCH", headers: EN_TETES, body: "{}" });
  await t.rpc("posts_page");
  assert.deepEqual(t.vers(BASE), ["/rpc/posts_page"]);
});

test("garder un post : la preuve de la base étendue va à Supabase avant l'écriture", async () => {
  const preuve = { uid: "u1", jour: "2026-12-15", ids: ["77"], signature: "f00d" };
  const t = monter({
    [`${BASE}/rpc/servis_preuve`]: () => new Response(JSON.stringify(preuve), { status: 200 }),
    [`${SUPA}/rest/v1/rpc/servis_prouver`]: () => json(1),
    [`${SUPA}/rest/v1/favoris`]: () => new Response(null, { status: 201 }),
  });
  const garder = (m, statut = "a_reproduire") => m.a.fetch(`${SUPA}/rest/v1/favoris?on_conflict=produit_id%2Cpost_id`,
    { method: "POST", headers: EN_TETES, body: JSON.stringify({ post_id: "77", statut, reprendre: null }) });
  assert.equal((await garder(t)).status, 201);
  assert.deepEqual(t.journal.map((j) => j.url), [`${BASE}/rpc/servis_preuve`, `${SUPA}/rest/v1/rpc/servis_prouver`, `${SUPA}/rest/v1/favoris`]);
  assert.deepEqual(JSON.parse(t.journal[0].corps), { p_ids: ["77"] });
  assert.deepEqual(JSON.parse(t.journal[1].corps), { p_preuve: preuve });

  const vide = monter({ [`${BASE}/rpc/servis_preuve`]: () => json({ ids: [] }), [`${SUPA}/rest/v1/favoris`]: () => new Response(null, { status: 201 }) });
  assert.equal((await garder(vide)).status, 201);
  assert.deepEqual(vide.journal.map((j) => j.url), [`${BASE}/rpc/servis_preuve`, `${SUPA}/rest/v1/favoris`]);

  const muette = monter({ [`${BASE}/rpc/servis_preuve`]: jamais, [`${SUPA}/rest/v1/favoris`]: () => new Response(null, { status: 201 }) });
  assert.equal((await garder(muette)).status, 201, "base muette : on écrit comme avant");

  const passer = monter({ [`${SUPA}/rest/v1/favoris`]: () => new Response(null, { status: 201 }) });
  await garder(passer, "ecarte");
  assert.deepEqual(passer.vers(BASE), [], "« passer » ne demande pas de preuve");
});
