// L'aiguillage des RPC des posts (15/12/2026) : le seul point de passage vers « la base étendue ».
//
// La base des posts peut vivre hors de Supabase (Postgres + PostgREST, servi à la racine : POST <base>/rpc/<nom>).
// Supabase garde l'auth et les données d'utilisateur, garde aussi ses posts et sert de repli. Tant qu'aucune adresse
// de base étendue n'est donnée, ce module ne fait rien : tout part vers Supabase, comme avant.
//
// Il se pose sous le client supabase-js (son `fetch`), pas dans les outils : base.ts, plan.ts et strategie.ts
// continuent d'écrire `c.rpc("posts_page", …)` et `c.from("favoris")…` sans savoir où ça part. Aucun `if` par outil,
// et rien de Node ici (le connecteur distant embarque ce fichier tel quel).
//
//   - Aiguillage : un POST vers <supabase>/rest/v1/rpc/<nom>, avec <nom> dans RPC_ETENDUES, part vers la base étendue
//     avec le jeton d'accès Supabase de la session et l'en-tête x-viraldar-produit (pas de clé `apikey`). Les deux
//     côtés sont du PostgREST : la réponse revient telle quelle à supabase-js.
//   - Repli : délai de 3 s, erreur réseau ou réponse 5xx → le même appel part vers Supabase, et tout y reste 5 minutes
//     (le « disjoncteur ») avant un nouvel essai. Une erreur métier (4xx : paramètre, droit) se rend telle quelle.
//     Deux exceptions, rejouées sur Supabase sans ouvrir le disjoncteur : 401 (Supabase fait foi sur la session) et
//     404 (une fonction que la base étendue n'a pas encore).
//   - Carnet : la base étendue lit le produit actif, ses mots-clés et ses posts triés dans un « carnet » que Supabase
//     signe (mon_carnet) et que le client dépose (carnet_deposer). Erreur VD001 → on dépose, on rejoue une fois. Après
//     une écriture que le carnet porte (favoris, Mes mots-clés, produit actif), il est marqué « à redéposer » et
//     repart avant le prochain appel à la base étendue (ou aussitôt : `aussitot`, pour le connecteur sans état).
//     Rien de tout cela ne remonte à l'utilisateur : si le carnet ne passe pas, l'appel part vers Supabase.
//   - Garder un post : avant une écriture « a_reproduire » dans favoris, la base étendue atteste que le post a été
//     servi à ce compte (servis_preuve) et Supabase l'inscrit (servis_prouver). Preuve vide ou base muette : on écrit
//     comme avant, le déclencheur de Supabase juge.

/** Les RPC que la base étendue sert : celles qu'elle ouvre aux comptes connectés (son schéma, § 8 « Les droits »),
 *  sauf carnet_deposer et servis_preuve, qui n'existent que chez elle. `npm run verifier` du connecteur les compare. */
export const RPC_ETENDUES: ReadonlySet<string> = new Set([
  "posts_page", "posts_infos", "posts_modeles", "mes_gardes", "mes_mots_cles", "mots_suggerer", "mots_chercher",
  "mots_connus", "mots_voisins", "strategie_reperes", "produit_courant",
]);

const DELAI_MS = 3_000;            // au-delà, la base étendue est tenue pour muette
const REPLI_MS = 5 * 60_000;       // le temps passé sur Supabase après une panne
const DELAI_SUPABASE_MS = 10_000;  // mon_carnet, servis_prouver : jamais bloquant
const CARNET_REQUIS = "VD001";

/** Ce qui se garde entre deux appels : en mémoire du processus (MCP local) ou de l'isolat (connecteur). */
export interface EtatAiguillage {
  /** Le disjoncteur : jusqu'à cette heure (ms), tout part vers Supabase. */
  repliJusqua: number;
  /** Les carnets à redéposer avant le prochain appel à la base étendue (clé : compte|produit → compteur de changements). */
  aDeposer: Map<string, number>;
  /** Les dépôts en cours, pour que des appels simultanés n'en fassent qu'un. */
  depots: Map<string, Promise<boolean>>;
}
export const etatNeuf = (): EtatAiguillage => ({ repliJusqua: 0, aDeposer: new Map(), depots: new Map() });
const ETATS = new Map<string, EtatAiguillage>();

export interface OptionsAiguillage {
  /** L'adresse de la base étendue ; vide ou absente : tout passe par Supabase. */
  baseUrl: string | null | undefined;
  supabaseUrl: string;
  /** Le compte de la session (sépare les carnets de deux comptes dans un même isolat). */
  qui?: () => string | null;
  /** Redépose le carnet dès la fin d'une écriture, sans attendre le prochain appel (connecteur : pas d'état sûr). */
  aussitot?: boolean;
  /** Pour les essais. */
  fetch?: typeof fetch;
  etat?: EtatAiguillage;
  maintenant?: () => number;
  delaiMs?: number;
}
export interface Aiguillage {
  /** Le `fetch` à donner à supabase-js (en dernier : après la pose d'Authorization et de x-viraldar-produit). */
  fetch: typeof fetch;
  /** Le produit actif vient de changer (son id). */
  produitChange: (produit: string | null) => Promise<void>;
  /** Faux : aucune base étendue, `fetch` est le fetch ordinaire. */
  actif: boolean;
}

type Reponse = { statut: number; texte: string; entetes: Headers };

export function creerAiguillage(o: OptionsAiguillage): Aiguillage {
  const f: typeof fetch = o.fetch ?? ((entree, init) => fetch(entree, init));
  const brute = (o.baseUrl ?? "").trim().replace(/\/+$/, "");
  const base = /^https?:\/\/[^/]/.test(brute) ? brute : "";
  if (!base) return { fetch: f, produitChange: async () => {}, actif: false };

  const rest = o.supabaseUrl.replace(/\/+$/, "") + "/rest/v1/";
  const maintenant = o.maintenant ?? Date.now;
  const delai = o.delaiMs ?? DELAI_MS;
  const etat = o.etat ?? ETATS.get(base) ?? etatNeuf();
  if (!o.etat) ETATS.set(base, etat);
  let vus: Headers | null = null;   // les derniers en-têtes partis vers Supabase (pour produitChange)

  const enRepli = () => maintenant() < etat.repliJusqua;
  const ouvrir = (pourquoi: string) => {
    if (!enRepli()) console.error(`viraldar : base étendue en repli sur Supabase pour ${REPLI_MS / 60_000} min (${pourquoi}).`);
    etat.repliJusqua = maintenant() + REPLI_MS;
  };
  const cleDe = (h: Headers) => `${o.qui?.() ?? ""}|${h.get("x-viraldar-produit") ?? ""}`;
  const marquer = (cle: string) => { etat.aDeposer.set(cle, (etat.aDeposer.get(cle) ?? 0) + 1); };

  /** Les en-têtes d'un appel annexe à Supabase, repris de la requête interceptée. */
  function versSupabase(h: Headers): Headers {
    const n = new Headers({ "Content-Type": "application/json" });
    for (const k of ["apikey", "Authorization", "x-viraldar-produit"]) { const v = h.get(k); if (v) n.set(k, v); }
    return n;
  }
  /** Un appel à la base étendue ; null = panne (délai, réseau, 5xx). */
  async function appeler(chemin: string, h: Headers, corps: string): Promise<Reponse | null> {
    const n = new Headers({ "Content-Type": "application/json", Authorization: h.get("Authorization") ?? "" });
    const produit = h.get("x-viraldar-produit");
    if (produit) n.set("x-viraldar-produit", produit);
    try {
      const r = await f(`${base}/${chemin}`, { method: "POST", headers: n, body: corps, signal: AbortSignal.timeout(delai) });
      const texte = await r.text();
      return r.status >= 500 ? null : { statut: r.status, texte, entetes: r.headers };
    } catch { return null; }
  }
  const codeDe = (r: Reponse): string | null => {
    if (r.statut < 400) return null;
    try { return String(JSON.parse(r.texte)?.code ?? "") || null; } catch { return null; }
  };

  /** Demande le carnet à Supabase et le dépose à la base étendue. Faux : pas déposé (l'appel ira vers Supabase). */
  function deposer(h: Headers): Promise<boolean> {
    const cle = cleDe(h);
    const enCours = etat.depots.get(cle);
    if (enCours) return enCours;
    const p = (async () => {
      const version = etat.aDeposer.get(cle);
      let recu: unknown;
      try {
        const r = await f(rest + "rpc/mon_carnet", { method: "POST", headers: versSupabase(h), body: "{}", signal: AbortSignal.timeout(DELAI_SUPABASE_MS) });
        if (r.status === 401) return false;   // la session : Supabase le dira lui-même à l'appel rejoué chez lui
        if (!r.ok) { ouvrir(`mon_carnet ${r.status}`); return false; }
        recu = await r.json();
      } catch { ouvrir("mon_carnet injoignable"); return false; }
      const carnet = (recu ?? {}) as { carnet?: unknown; signature?: unknown };
      if (typeof carnet.carnet !== "string" || typeof carnet.signature !== "string") { ouvrir("mon_carnet sans carnet"); return false; }
      const d = await appeler("rpc/carnet_deposer", h, JSON.stringify({ p_carnet: carnet.carnet, p_signature: carnet.signature }));
      if (!d) { ouvrir("carnet_deposer muet"); return false; }
      if (d.statut >= 400) {   // refusé pour ce compte (signature, taille, horloge) : pas une panne de la base
        console.error(`viraldar : carnet refusé par la base étendue (${d.statut} ${codeDe(d) ?? ""}).`);
        return false;
      }
      if (etat.aDeposer.get(cle) === version) etat.aDeposer.delete(cle);
      return true;
    })().finally(() => { etat.depots.delete(cle); });
    etat.depots.set(cle, p);
    return p;
  }

  /** Une RPC des posts vers la base étendue ; null = à envoyer à Supabase. */
  async function versBase(chemin: string, h: Headers, corps: string): Promise<Response | null> {
    if (enRepli() || !h.get("Authorization")) return null;
    const cle = cleDe(h);
    for (let i = 0; i < 2 && etat.aDeposer.has(cle); i++) if (!(await deposer(h))) return null;
    if (etat.aDeposer.has(cle)) return null;
    let r = await appeler(chemin, h, corps);
    if (r && codeDe(r) === CARNET_REQUIS) {
      if (!(await deposer(h))) return null;
      r = await appeler(chemin, h, corps);
      if (r && codeDe(r) === CARNET_REQUIS) return null;   // toujours pas : jamais montré, Supabase répond
    }
    if (!r) { ouvrir("délai, réseau ou 5xx"); return null; }
    if (r.statut === 401 || r.statut === 404) return null;
    const entetes = new Headers();
    for (const k of ["content-type", "content-range"]) { const v = r.entetes.get(k); if (v) entetes.set(k, v); }
    const sansCorps = r.statut === 204 || r.statut === 205 || r.statut === 304;
    return new Response(sansCorps ? null : r.texte, { status: r.statut, headers: entetes });
  }

  /** Avant de garder un post : la base étendue atteste qu'elle l'a servi, Supabase l'inscrit. Jamais bloquant. */
  async function prouver(h: Headers, corps: string): Promise<void> {
    if (enRepli() || !h.get("Authorization")) return;
    try {
      const x = JSON.parse(corps);
      const ids = (Array.isArray(x) ? x : [x]).filter((l) => l?.statut === "a_reproduire" && typeof l.post_id === "string").map((l) => l.post_id as string);
      if (!ids.length) return;
      const r = await appeler("rpc/servis_preuve", h, JSON.stringify({ p_ids: ids }));
      if (!r) { ouvrir("servis_preuve muet"); return; }
      if (r.statut !== 200) return;
      const preuve = JSON.parse(r.texte);
      if (!preuve?.signature || !Array.isArray(preuve.ids) || !preuve.ids.length) return;
      // p_preuve : ce que la base étendue a rendu, tel quel.
      await f(rest + "rpc/servis_prouver", { method: "POST", headers: versSupabase(h), body: `{"p_preuve":${r.texte}}`, signal: AbortSignal.timeout(DELAI_SUPABASE_MS) });
    } catch { /* on écrit comme avant */ }
  }

  const aiguiller: typeof fetch = async (entree, init) => {
    const url = typeof entree === "string" ? entree : entree instanceof URL ? entree.href : null;
    if (url === null || !url.startsWith(rest)) return f(entree, init);
    const h = new Headers(init?.headers);
    vus = h;
    const methode = (init?.method ?? "GET").toUpperCase();
    const suite = url.slice(rest.length), q = suite.indexOf("?");
    const chemin = q < 0 ? suite : suite.slice(0, q);
    const rpc = chemin.startsWith("rpc/") ? chemin.slice(4) : null;
    const corps = typeof init?.body === "string" ? init.body : init?.body == null ? "{}" : null;

    if (rpc && RPC_ETENDUES.has(rpc)) {
      const r = methode === "POST" && corps !== null ? await versBase(suite, h, corps) : null;
      return r ?? f(entree, init);
    }
    // Ce que le carnet porte : les posts triés (favoris) et Mes mots-clés.
    const ecrit = (chemin === "favoris" && methode !== "GET" && methode !== "HEAD") || rpc === "mes_mots_cles_modifier";
    if (!ecrit) return f(entree, init);
    if (chemin === "favoris" && methode === "POST" && corps !== null) await prouver(h, corps);
    const r = await f(entree, init);
    if (r.ok) {
      marquer(cleDe(h));
      if (o.aussitot && !enRepli()) await deposer(h);
    }
    return r;
  };

  return {
    fetch: aiguiller,
    actif: true,
    produitChange: async (produit) => {
      const h = new Headers(vus ?? undefined);
      if (produit) h.set("x-viraldar-produit", produit); else h.delete("x-viraldar-produit");
      marquer(cleDe(h));
      if (o.aussitot && !enRepli() && h.get("Authorization")) await deposer(h);
    },
  };
}
