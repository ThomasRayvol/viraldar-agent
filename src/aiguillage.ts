// L'aiguillage des RPC des posts (15/12/2026 ; sans repli depuis le 16/12/2026) : le seul point de passage vers
// « la base étendue », la base des posts.
//
// Les posts et leur vocabulaire vivent hors de Supabase (Postgres + PostgREST, servi à la racine : POST
// <base>/rpc/<nom>). Supabase ne garde que l'auth et les données d'utilisateur : il n'a plus les posts et ne sert plus
// de repli (arbitré par le propriétaire le 16/12/2026). Si la base étendue ne répond pas, l'appel rend une erreur
// claire (VD503), que les outils montrent comme les autres.
//
// Il se pose sous le client supabase-js (son `fetch`), pas dans les outils : base.ts, plan.ts et strategie.ts
// continuent d'écrire `c.rpc("posts_page", …)` et `c.from("favoris")…` sans savoir où ça part. Aucun `if` par outil,
// et rien de Node ici (le connecteur distant embarque ce fichier tel quel).
//
//   - Aiguillage : un POST vers <supabase>/rest/v1/rpc/<nom>, avec <nom> dans RPC_ETENDUES, part vers la base étendue
//     avec le jeton d'accès Supabase de la session et l'en-tête x-viraldar-produit (pas de clé `apikey`). Les deux
//     côtés sont du PostgREST : la réponse revient telle quelle à supabase-js, erreurs comprises (4xx : paramètre,
//     quota, session). Délai dépassé, erreur réseau ou 5xx : une réponse 503 fabriquée ici (VD503).
//   - Carnet : la base étendue lit le produit actif, ses mots-clés et ses posts triés dans un « carnet » que Supabase
//     signe (mon_carnet) et que le client dépose (carnet_deposer). Erreur VD001 → on dépose, on rejoue une fois. Après
//     une écriture que le carnet porte (favoris, Mes mots-clés, produit actif), il est marqué « à redéposer » et
//     repart avant le prochain appel à la base étendue (ou aussitôt : `aussitot`, pour le connecteur sans état).
//     Un carnet que Supabase refuse de signer (session) : sa réponse revient telle quelle.
//   - Garder un post : avant une écriture « a_reproduire » dans favoris, la base étendue atteste que le post a été
//     servi à ce compte (servis_preuve) et Supabase l'inscrit (servis_prouver). Preuve vide ou base muette : on écrit
//     quand même, le déclencheur de Supabase juge.

/** Les RPC que la base étendue sert : celles qu'elle ouvre aux comptes connectés (son schéma, § 8 « Les droits »),
 *  sauf carnet_deposer et servis_preuve, qui n'existent que chez elle. `npm run verifier` du connecteur les compare. */
export const RPC_ETENDUES: ReadonlySet<string> = new Set([
  "posts_page", "posts_infos", "posts_modeles", "mes_gardes", "mes_mots_cles", "mots_suggerer", "mots_chercher",
  "mots_connus", "mots_voisins", "strategie_reperes", "produit_courant",
]);

const DELAI_MS = 15_000;           // au-delà, la base étendue est tenue pour muette
const DELAI_SUPABASE_MS = 10_000;  // mon_carnet, servis_prouver
const CARNET_REQUIS = "VD001";
export const BASE_MUETTE = "VD503";
const MESSAGE_MUETTE = "La base des posts de viraldar ne répond pas pour le moment. Réessaie dans quelques minutes.";

/** Ce qui se garde entre deux appels : en mémoire du processus (MCP local) ou de l'isolat (connecteur). */
export interface EtatAiguillage {
  /** Les carnets à redéposer avant le prochain appel à la base étendue (clé : compte|produit → compteur de changements). */
  aDeposer: Map<string, number>;
  /** Les dépôts en cours, pour que des appels simultanés n'en fassent qu'un. */
  depots: Map<string, Promise<Response | null>>;
}
export const etatNeuf = (): EtatAiguillage => ({ aDeposer: new Map(), depots: new Map() });
const ETATS = new Map<string, EtatAiguillage>();

export interface OptionsAiguillage {
  /** L'adresse de la base étendue ; vide ou absente : rien n'est aiguillé (les RPC des posts échouent sur Supabase). */
  baseUrl: string | null | undefined;
  supabaseUrl: string;
  /** Le compte de la session (sépare les carnets de deux comptes dans un même isolat). */
  qui?: () => string | null;
  /** Redépose le carnet dès la fin d'une écriture, sans attendre le prochain appel (connecteur : pas d'état sûr). */
  aussitot?: boolean;
  /** Pour les essais. */
  fetch?: typeof fetch;
  etat?: EtatAiguillage;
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
const json = (statut: number, corps: unknown) => new Response(JSON.stringify(corps), { status: statut, headers: { "content-type": "application/json" } });
const muette = (pourquoi: string) => {
  console.error(`viraldar : la base des posts ne répond pas (${pourquoi}).`);
  return json(503, { code: BASE_MUETTE, message: MESSAGE_MUETTE });
};

export function creerAiguillage(o: OptionsAiguillage): Aiguillage {
  const f: typeof fetch = o.fetch ?? ((entree, init) => fetch(entree, init));
  const brute = (o.baseUrl ?? "").trim().replace(/\/+$/, "");
  const base = /^https?:\/\/[^/]/.test(brute) ? brute : "";
  if (!base) return { fetch: f, produitChange: async () => {}, actif: false };

  const rest = o.supabaseUrl.replace(/\/+$/, "") + "/rest/v1/";
  const delai = o.delaiMs ?? DELAI_MS;
  const etat = o.etat ?? ETATS.get(base) ?? etatNeuf();
  if (!o.etat) ETATS.set(base, etat);
  let vus: Headers | null = null;   // les derniers en-têtes partis vers Supabase (pour produitChange)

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
  const rendre = (r: Reponse): Response => {
    const entetes = new Headers();
    for (const k of ["content-type", "content-range"]) { const v = r.entetes.get(k); if (v) entetes.set(k, v); }
    const sansCorps = r.statut === 204 || r.statut === 205 || r.statut === 304;
    return new Response(sansCorps ? null : r.texte, { status: r.statut, headers: entetes });
  };

  /** Demande le carnet à Supabase et le dépose à la base étendue. null : déposé ; sinon la réponse d'erreur à rendre. */
  function deposer(h: Headers): Promise<Response | null> {
    const cle = cleDe(h);
    const enCours = etat.depots.get(cle);
    if (enCours) return enCours.then((r) => r?.clone() ?? null);
    const p = (async (): Promise<Response | null> => {
      const version = etat.aDeposer.get(cle);
      let recu: unknown;
      try {
        const r = await f(rest + "rpc/mon_carnet", { method: "POST", headers: versSupabase(h), body: "{}", signal: AbortSignal.timeout(DELAI_SUPABASE_MS) });
        if (!r.ok) return new Response(await r.text(), { status: r.status, headers: { "content-type": "application/json" } });   // la session : Supabase le dit
        recu = await r.json();
      } catch { return muette("mon_carnet injoignable"); }
      const carnet = (recu ?? {}) as { carnet?: unknown; signature?: unknown };
      if (typeof carnet.carnet !== "string" || typeof carnet.signature !== "string") return muette("mon_carnet sans carnet");
      const d = await appeler("rpc/carnet_deposer", h, JSON.stringify({ p_carnet: carnet.carnet, p_signature: carnet.signature }));
      if (!d) return muette("carnet_deposer muet");
      if (d.statut >= 400) {   // refusé pour ce compte (signature, taille, horloge)
        console.error(`viraldar : carnet refusé par la base des posts (${d.statut} ${codeDe(d) ?? ""}).`);
        return rendre(d);
      }
      if (etat.aDeposer.get(cle) === version) etat.aDeposer.delete(cle);
      return null;
    })().finally(() => { etat.depots.delete(cle); });
    etat.depots.set(cle, p);
    return p.then((r) => r?.clone() ?? null);
  }

  /** Une RPC des posts vers la base étendue. */
  async function versBase(chemin: string, h: Headers, corps: string): Promise<Response> {
    if (!h.get("Authorization")) return json(401, { code: "42501", message: "connexion requise" });
    const cle = cleDe(h);
    for (let i = 0; i < 2 && etat.aDeposer.has(cle); i++) { const e = await deposer(h); if (e) return e; }
    let r = await appeler(chemin, h, corps);
    if (r && codeDe(r) === CARNET_REQUIS) {
      const e = await deposer(h);
      if (e) return e;
      r = await appeler(chemin, h, corps);
    }
    return r ? rendre(r) : muette("délai, réseau ou 5xx");
  }

  /** Avant de garder un post : la base étendue atteste qu'elle l'a servi, Supabase l'inscrit. Jamais bloquant. */
  async function prouver(h: Headers, corps: string): Promise<void> {
    if (!h.get("Authorization")) return;
    try {
      const x = JSON.parse(corps);
      const ids = (Array.isArray(x) ? x : [x]).filter((l) => l?.statut === "a_reproduire" && typeof l.post_id === "string").map((l) => l.post_id as string);
      if (!ids.length) return;
      const r = await appeler("rpc/servis_preuve", h, JSON.stringify({ p_ids: ids }));
      if (!r || r.statut !== 200) return;
      const preuve = JSON.parse(r.texte);
      if (!preuve?.signature || !Array.isArray(preuve.ids) || !preuve.ids.length) return;
      // p_preuve : ce que la base étendue a rendu, tel quel.
      await f(rest + "rpc/servis_prouver", { method: "POST", headers: versSupabase(h), body: `{"p_preuve":${r.texte}}`, signal: AbortSignal.timeout(DELAI_SUPABASE_MS) });
    } catch { /* on écrit quand même */ }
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
      if (methode !== "POST" || corps === null) return json(400, { code: "VD400", message: `${rpc} : un POST en JSON seulement.` });
      return versBase(suite, h, corps);
    }
    // Ce que le carnet porte : les posts triés (favoris) et Mes mots-clés.
    const ecrit = (chemin === "favoris" && methode !== "GET" && methode !== "HEAD") || rpc === "mes_mots_cles_modifier";
    if (!ecrit) return f(entree, init);
    if (chemin === "favoris" && methode === "POST" && corps !== null) await prouver(h, corps);
    const r = await f(entree, init);
    if (r.ok) {
      marquer(cleDe(h));
      if (o.aussitot) await deposer(h);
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
      if (o.aussitot && h.get("Authorization")) await deposer(h);
    },
  };
}
