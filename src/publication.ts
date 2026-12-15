// Les brouillons TikTok, par la fonction Supabase `tiktok` (supabase/functions/tiktok), qui garde les jetons TikTok :
// le MCP n'en voit jamais un. Contrat de la fonction (POST JSON, session de l'utilisateur) :
//   {action:"comptes"}                                          → {comptes: [{open_id, username, display_name, scopes, produit_id}]}
//   (produit_id : multi-produits, 15/11/2026 ; un compte TikTok est rangé dans un seul produit. Sans précision, un
//   brouillon part vers un compte du produit actif ; un compte nommé explicitement peut être d'un autre produit.)
//   {action:"brouillon_video_init", open_id, taille_octets}     → {publish_id, upload_url, morceau_octets, nb_morceaux}
//   {action:"brouillon_photos", open_id, urls, titre?, description?} → {publish_id}
//   {action:"transit_photos", open_id, photos:[{type,taille}]}  → {lot, envois:[{envoi, entetes, url}], expire_s}
//   {action:"transit_vider", lot}                                → {supprimes}
//   {action:"brouillon_statut", open_id, publish_id}            → {statut, raison?}
//   Le post direct (25/11/2026, scope video.publish) :
//   {action:"createur_info", open_id}                           → {peut_publier, raison?, message?, pseudo, nom, visibilites, …}
//   {action:"post_direct_video_init", open_id, taille_octets, publication} → comme brouillon_video_init
//   {action:"post_direct_photos", open_id, urls, publication}   → {publish_id}   (transit_photos avec mode "direct")
//   {action:"statut", open_id, publish_id}                      → {statut, raison?, post_ids?}  (brouillon ou direct)
//   publication = {privacy_level (choisi par l'utilisateur), title?, description?, disable_comment/duet/stitch,
//   brand_organic_toggle, brand_content_toggle, is_aigc, auto_add_music?}
// La vidéo, elle, part directement d'ici vers upload_url (Content Posting API, « Media transfer guide ») : morceaux
// envoyés dans l'ordre par PUT, Content-Range `bytes a-b/total`, le dernier morceau absorbe le reste ; 206 tant qu'il
// en manque, 201 à la fin. Rien n'est gardé en local.
// Les photos (19/11/2026) : TikTok ne les prend qu'en les tirant d'un préfixe vérifié (PULL_FROM_URL). La fonction
// signe des adresses d'envoi R2 sous transit/ (PUT, 15 min, type et taille signés) ; on y envoie les images d'ici, on
// passe leurs adresses publiques à brouillon_photos, puis on vide le lot dès que TikTok les a téléchargées (filet :
// le bucket efface transit/ après 24 h). Les octets ne passent jamais par viraldar.
import type { SupabaseClient } from "@supabase/supabase-js";
import { open, readFile, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { cheminDuTravail } from "./chemins.ts";
import { z } from "zod";
import type { Contexte, Module } from "./contexte.ts";

const texte = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const erreur = (t: string) => ({ content: [{ type: "text" as const, text: t }], isError: true });
const TYPES: Record<string, string> = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm" };
const STATUTS: Record<string, string> = {
  PROCESSING_UPLOAD: "TikTok reçoit encore la vidéo",
  PROCESSING_DOWNLOAD: "TikTok télécharge encore les images",
  SEND_TO_USER_INBOX: "prêt : le brouillon attend dans la boîte de réception TikTok de l'utilisateur (notification dans l'app), à finir et publier là",
  PUBLISH_COMPLETE: "publié (ou finalisé dans l'app)",
  FAILED: "échec",
};
// Les raisons d'échec les plus courantes (fail_reason de TikTok), dites clairement ; les autres telles quelles.
const RAISONS: Record<string, string> = {
  picture_size_check_failed: "image refusée : dimensions hors des limites de TikTok (1080 × 1920 conseillé)",
  file_format_check_failed: "format refusé (JPEG ou WebP pour les images, MP4/MOV/WebM pour une vidéo)",
  photo_pull_failed: "TikTok n'a pas pu télécharger les images",
  video_pull_failed: "TikTok n'a pas pu télécharger la vidéo",
  auth_removed: "l'utilisateur a retiré l'accès de viraldar à ce compte TikTok",
  spam_risk_too_many_posts: "trop d'envois sur 24 h pour ce compte",
  publish_cancelled: "envoi annulé",
};
const etatLisible = (statut: string, raison?: string) => `${statut}${STATUTS[statut] ? ` — ${STATUTS[statut]}` : ""}`
  + (raison ? ` (raison : ${RAISONS[raison] ? `${RAISONS[raison]} — ${raison}` : raison})` : "");
const TYPES_PHOTO: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
const PHOTOS_MAX = 35, PHOTO_MAX_OCTETS = 20 * 1024 * 1024;
const SUIVI_PAUSE_MS = 4000, SUIVI_MAX_MS = 90_000; // statut : 30 appels par minute et par jeton chez TikTok
/** Les premiers octets disent le vrai type (une extension se renomme). */
async function signatureImage(chemin: string, type: string): Promise<boolean> {
  const f = await open(chemin, "r");
  try {
    const b = Buffer.alloc(12);
    await f.read(b, 0, 12, 0);
    return type === "image/jpeg" ? b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
      : b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP";
  } finally { await f.close(); }
}
type Compte = { open_id: string; username: string; display_name?: string; scopes?: string; produit_id?: string };

export const outilsPublication: Module = (serveur, ctx: Contexte) => {
  async function tiktok(corps: Record<string, unknown>): Promise<any> {
    const c: SupabaseClient | null = await ctx.supabase();
    if (!c) throw new Error(ctx.pasConnecte());
    // invoke pose Authorization (jeton de session) et apikey, comme fonctionTiktok dans site/js/commun.js.
    const { data, error } = await c.functions.invoke("tiktok", { body: corps });
    if (!error) return data;
    let r: any = {};
    try { r = await (error as any).context.json(); } catch { /* corps illisible */ }
    throw new Error((r.erreur || error.message) + (r.reconnecter
      ? " — le compte TikTok doit être relié à nouveau sur viraldar.rayvol.net (Mon produit → Mon TikTok)." : ""));
  }
  /** Les comptes reliés, et ceux du produit actif (tous si la fonction ne dit pas encore le produit de chacun). */
  async function lesComptes(): Promise<{ tous: Compte[]; duProduit: Compte[]; produit: { id: string; nom: string } | null }> {
    const { comptes } = await tiktok({ action: "comptes" }) as { comptes: Compte[] };
    const tous = comptes || [];
    let produit: { id: string; nom: string } | null = null;
    try { produit = (await ctx.produits())?.actif ?? null; } catch { /* base pas encore multi-produits */ }
    const range = tous.some(x => x.produit_id);
    return { tous, produit, duProduit: produit && range ? tous.filter(x => x.produit_id === produit!.id) : tous };
  }
  async function compte(choix?: string): Promise<Compte> {
    const { tous: comptes, duProduit, produit } = await lesComptes();
    if (!comptes?.length) throw new Error("Aucun compte TikTok relié : l'utilisateur doit relier le sien sur viraldar.rayvol.net (Continuer avec TikTok).");
    if (!choix) {
      if (duProduit.length === 1) return duProduit[0];
      if (!duProduit.length) throw new Error(`Aucun compte TikTok relié au produit ${produit?.nom ?? "actif"} : précise \`compte\` `
        + `(reliés : ${comptes.map(x => "@" + x.username).join(", ")}), ou range un compte dans ce produit sur viraldar.rayvol.net (Mon produit).`);
      throw new Error(`Plusieurs comptes TikTok pour ce produit : précise \`compte\` (${duProduit.map(x => "@" + x.username).join(", ")}).`);
    }
    const c = choix.replace(/^@/, "");
    const t = comptes.find(x => x.open_id === c || x.username.toLowerCase() === c.toLowerCase());
    if (!t) throw new Error(`Compte inconnu : ${choix}. Reliés : ${comptes.map(x => "@" + x.username).join(", ")}.`);
    return t;
  }
  const outil = <A,>(fn: (a: A) => Promise<ReturnType<typeof texte>>) => async (a: A) => {
    try { return await fn(a); } catch (e) { return erreur(ctx.expliquer((e as Error).message)); }
  };
  const champCompte = z.string().optional().describe("@username ou open_id du compte TikTok (facultatif si le produit actif n'en a qu'un ; voir `comptes_tiktok`).");

  serveur.registerTool("comptes_tiktok", {
    title: "Comptes TikTok reliés",
    description: "Les comptes TikTok que l'utilisateur a reliés à viraldar (@username, open_id, droits accordés), ceux "
      + "du produit actif d'abord (chaque compte est rangé dans un produit). Un brouillon part vers l'un d'eux ; il faut "
      + "le droit `video.upload`. `tous: true` montre aussi ceux des autres produits.",
    inputSchema: { tous: z.boolean().optional().describe("Aussi les comptes rangés dans les autres produits.") },
  }, outil<{ tous?: boolean }>(async ({ tous: voirTous }) => {
    const { tous, duProduit, produit } = await lesComptes();
    if (!tous.length) return texte("Aucun compte TikTok relié : à faire sur viraldar.rayvol.net (Continuer avec TikTok).");
    const ligne = (x: Compte) => `@${x.username}${x.display_name ? ` (${x.display_name})` : ""} · open_id ${x.open_id} · droits : ${x.scopes || "?"}`;
    const autres = tous.filter(x => !duProduit.includes(x));
    const l = [produit ? `Produit actif : ${produit.nom}` : null,
      ...(duProduit.length ? duProduit.map(ligne) : ["(aucun compte TikTok rangé dans ce produit)"])];
    if (autres.length) l.push(voirTous ? "Autres produits :" : `+ ${autres.length} compte(s) d'autres produits (\`tous: true\`).`,
      ...(voirTous ? autres.map(ligne) : []));
    return texte(l.filter(Boolean).join("\n"));
  }));

  serveur.registerTool("envoyer_brouillon_video", {
    title: "Envoyer une vidéo en brouillon TikTok",
    description: "Envoie un fichier vidéo local (mp4, mov ou webm, 4 Go au plus) dans les brouillons TikTok de "
      + "l'utilisateur : il reçoit une notification dans l'app TikTok et finit la publication lui-même (texte, son, "
      + "visibilité). Rien n'est publié directement. Rend un publish_id à suivre avec `statut_brouillon`.",
    inputSchema: {
      fichier: z.string().describe("Chemin de la vidéo, dans le dossier de travail (sortie de montage_*)."),
      compte: champCompte,
    },
  }, outil<{ fichier: string; compte?: string }>(async ({ fichier, compte: choix }) => {
    // Ce fichier quitte la machine : seulement depuis le dossier de travail (une injection de prompt ne doit pas
    // pouvoir envoyer une vidéo privée de l'utilisateur, même dans ses propres brouillons).
    const chemin = await cheminDuTravail(fichier, ctx.dossierTravail, Object.keys(TYPES));
    const type = TYPES[extname(chemin).toLowerCase()]!;
    const s = await stat(chemin);
    if (s.size > 4 * 1024 ** 3) throw new Error("Vidéo trop lourde : 4 Go au plus.");
    const t = await compte(choix);
    const init = await tiktok({ action: "brouillon_video_init", open_id: t.open_id, taille_octets: s.size }) as Init;
    const n = await envoyerVideo(chemin, type, s.size, init);
    return texte(`Vidéo envoyée vers @${t.username} (${(s.size / 1e6).toFixed(1)} Mo, ${n} morceau${n > 1 ? "x" : ""}). `
      + `publish_id : ${init.publish_id}. TikTok la traite : vérifie avec \`statut_brouillon\` ; une fois prête, l'utilisateur `
      + "la retrouve dans les notifications de son app TikTok pour la finir.");
  }));

  /** Le fichier part de la machine vers l'upload_url de TikTok, morceau par morceau (Media transfer guide). */
  async function envoyerVideo(chemin: string, type: string, taille: number, init: Init): Promise<number> {
    const { upload_url, morceau_octets: m, nb_morceaux: n } = init;
    if (!upload_url || !m || !n) throw new Error("Réponse inattendue de la fonction tiktok : " + JSON.stringify(init));
    // La vidéo ne part que vers TikTok, en https, quoi que rende la fonction.
    const dest = new URL(upload_url);
    if (dest.protocol !== "https:" || !/(^|\.)tiktokapis\.com$/.test(dest.hostname))
      throw new Error(`Adresse d'envoi inattendue (${dest.hostname}) : envoi annulé.`);
    const f = await open(chemin, "r");
    try {
      for (let i = 0; i < n; i++) {
        const debut = i * m, fin = i === n - 1 ? taille - 1 : debut + m - 1;   // le dernier morceau absorbe le reste
        const morceau = Buffer.alloc(fin - debut + 1);
        await f.read(morceau, 0, morceau.length, debut);
        let rep: Response | null = null;
        for (let essai = 0; essai < 3; essai++) {
          rep = await fetch(upload_url, { method: "PUT", body: morceau,
            headers: { "Content-Type": type, "Content-Range": `bytes ${debut}-${fin}/${taille}` } }).catch(() => null);
          if (rep && rep.status < 500) break;
          await new Promise(r => setTimeout(r, 2000 * (essai + 1)));
        }
        if (!rep) throw new Error(`Morceau ${i + 1}/${n} : TikTok injoignable.`);
        const attendu = i === n - 1 ? [201, 200] : [206, 200, 201];
        if (!attendu.includes(rep.status)) {
          const raison = rep.status === 403 ? "l'adresse d'envoi a expiré, recommence"
            : rep.status === 416 ? "plage refusée (envoi désynchronisé), recommence" : await rep.text().catch(() => "");
          throw new Error(`Morceau ${i + 1}/${n} refusé par TikTok (HTTP ${rep.status}) : ${raison}`);
        }
      }
    } finally { await f.close(); }
    return n;
  }

  /** Les images du dossier de travail, vérifiées (type lu dans les premiers octets, 20 Mo au plus, pas de PNG). */
  async function imagesDuTravail(fichiers: string[]) {
    const images: { chemin: string; type: string; taille: number }[] = [];
    for (const f of fichiers) {
      const ext = extname(f).toLowerCase();
      if (ext === ".png") throw new Error(`${f} : TikTok refuse le PNG. Rends le carrousel avec \`sortie: "jpeg"\` (carrousel_rendre).`);
      const chemin = await cheminDuTravail(f, ctx.dossierTravail, Object.keys(TYPES_PHOTO),
        `Rends le carrousel avec carrousel_rendre (sortie dans ${join(ctx.dossierTravail, "carrousels")}), ou demande à l'utilisateur d'y copier ses images.`);
      const type = TYPES_PHOTO[extname(chemin).toLowerCase()]!;
      if (!(await signatureImage(chemin, type))) throw new Error(`${f} : ce n'est pas une image ${type === "image/webp" ? "WebP" : "JPEG"}.`);
      const taille = (await stat(chemin)).size;
      if (taille > PHOTO_MAX_OCTETS) throw new Error(`${f} : plus de 20 Mo, TikTok la refusera.`);
      images.push({ chemin, type, taille });
    }
    return images;
  }

  /** Les images passent par le transit R2 le temps que TikTok les tire (PULL_FROM_URL) ; `init` reçoit leurs adresses
   *  publiques et rend le publish_id. Le lot est vidé dès que TikTok a fini de télécharger (filet : 24 h). */
  async function viaTransit(t: Compte, images: { chemin: string; type: string; taille: number }[], mode: "brouillon" | "direct",
    init: (urls: string[]) => Promise<string>) {
    const tr = await tiktok({ action: "transit_photos", open_id: t.open_id, mode,
      photos: images.map(({ type, taille }) => ({ type, taille })) }) as
      { lot: string; envois: { envoi: string; entetes: Record<string, string>; url: string }[] };
    if (!tr?.lot || tr.envois?.length !== images.length) throw new Error("Réponse inattendue de la fonction tiktok (transit).");
    let garder = false; // vrai seulement si TikTok n'a pas fini de télécharger : on laisse alors le filet de 24 h
    try {
      await Promise.all(images.map(async (im, k) => {
        const { envoi, entetes } = tr.envois[k]!;
        const dest = new URL(envoi); // les images ne partent que vers le stockage R2 de viraldar, en https
        if (dest.protocol !== "https:" || !dest.hostname.endsWith(".r2.cloudflarestorage.com"))
          throw new Error("Adresse d'envoi inattendue : rien n'a été envoyé.");
        const corps = await readFile(im.chemin);
        let rep: Response | null = null;
        for (let essai = 0; essai < 3; essai++) {
          rep = await fetch(envoi, { method: "PUT", body: corps, headers: entetes }).catch(() => null);
          if (rep && rep.status < 500) break;
          await new Promise(r => setTimeout(r, 2000 * (essai + 1)));
        }
        if (!rep?.ok) throw new Error(`Image ${k + 1} : envoi refusé (HTTP ${rep?.status ?? "injoignable"}).`);
      }));
      const publish_id = await init(tr.envois.map(e => e.url));
      // TikTok tire les images en quelques secondes d'ordinaire ; on attend qu'il ait fini avant de vider le lot.
      let statut = "PROCESSING_DOWNLOAD", raison: string | undefined;
      const debut = Date.now();
      while (statut === "PROCESSING_DOWNLOAD" && Date.now() - debut < SUIVI_MAX_MS) {
        await new Promise(r => setTimeout(r, SUIVI_PAUSE_MS));
        ({ statut, raison } = await statutEnvoi(t.open_id, publish_id));
      }
      garder = statut === "PROCESSING_DOWNLOAD";
      return { publish_id, statut, raison, garder };
    } finally {
      if (!garder) await tiktok({ action: "transit_vider", lot: tr.lot }).catch(() => { /* le filet de 24 h */ });
    }
  }

  /** Le statut d'un envoi (brouillon ou post direct) ; `brouillon_statut` pour une fonction pas encore redéployée. */
  async function statutEnvoi(openId: string, publishId: string): Promise<{ statut: string; raison?: string; post_ids?: string[] }> {
    try { return await tiktok({ action: "statut", open_id: openId, publish_id: publishId }); }
    catch (e) {
      if (!/action inconnue/.test((e as Error).message)) throw e;
      return await tiktok({ action: "brouillon_statut", open_id: openId, publish_id: publishId });
    }
  }

  serveur.registerTool("envoyer_brouillon_photos", {
    title: "Envoyer un carrousel en brouillon TikTok",
    description: "Envoie un carrousel de photos dans les brouillons TikTok de l'utilisateur (il le finit dans l'app : "
      + "son, visibilité, publication). Donne `fichiers` : les images locales du dossier de travail, dans l'ordre "
      + "(JPEG ou WebP, 35 au plus, 20 Mo chacune ; TikTok refuse le PNG : rends le carrousel avec `sortie: \"jpeg\"`). "
      + "Elles passent quelques secondes en transit sur le stockage de viraldar, le temps que TikTok les télécharge, "
      + "puis sont effacées. Rend un publish_id à suivre avec `statut_brouillon`. (`urls` : seulement des images déjà en "
      + "ligne sur un domaine vérifié par l'app viraldar chez TikTok.)",
    inputSchema: {
      fichiers: z.array(z.string()).min(1).max(PHOTOS_MAX).optional()
        .describe("Chemins des images, dans l'ordre du carrousel (ex. carrousels/<nom>/01.jpg…)."),
      urls: z.array(z.string().url()).min(1).max(PHOTOS_MAX).optional().describe("À la place de `fichiers`, rarement utile."),
      titre: z.string().max(90).optional().describe("Titre du post (90 caractères au plus)."),
      description: z.string().max(4000).optional().describe("Texte du post (hashtags compris)."),
      compte: champCompte,
    },
  }, outil<{ fichiers?: string[]; urls?: string[]; titre?: string; description?: string; compte?: string }>(
    async ({ fichiers, urls, titre, description, compte: choix }) => {
      if (!!fichiers === !!urls) throw new Error("Donne `fichiers` (les images locales) ou `urls`, pas les deux.");
      if (!fichiers) {
        const t = await compte(choix);
        const { publish_id } = await tiktok({ action: "brouillon_photos", open_id: t.open_id, urls, titre, description }) as { publish_id: string };
        return texte(`Carrousel de ${urls!.length} images envoyé vers @${t.username}. publish_id : ${publish_id}. `
          + "Vérifie avec `statut_brouillon` (TikTok télécharge les images).");
      }
      // Ces fichiers quittent la machine : seulement du dossier de travail, et seulement des images (signature lue).
      const images = await imagesDuTravail(fichiers);
      const t = await compte(choix);
      const { publish_id, statut, raison, garder } = await viaTransit(t, images, "brouillon", async urls =>
        (await tiktok({ action: "brouillon_photos", open_id: t.open_id, urls, titre, description }) as { publish_id: string }).publish_id);
      const etat = etatLisible(statut, raison);
      return texte(`Carrousel de ${images.length} images envoyé vers @${t.username}. publish_id : ${publish_id}. État : ${etat}. `
        + (garder ? "TikTok télécharge encore : les images restent en transit 24 h au plus, puis sont effacées ; vérifie plus tard avec `statut_brouillon`."
          : statut === "FAILED" ? "Images effacées du transit."
            : "Images effacées du transit. Si ce n'est pas encore dans la boîte de réception TikTok, `statut_brouillon` le dira (parfois plusieurs minutes)."));
    }));

  serveur.registerTool("statut_brouillon", {
    title: "Où en est un envoi TikTok",
    description: "L'état d'un envoi (publish_id rendu par `envoyer_brouillon_video`, `envoyer_brouillon_photos` ou "
      + "`publier_direct`) : en cours, prêt dans la boîte de réception TikTok, publié, ou échec avec sa raison.",
    inputSchema: { publish_id: z.string(), compte: champCompte },
  }, outil<{ publish_id: string; compte?: string }>(async ({ publish_id, compte: choix }) => {
    const t = await compte(choix);
    const { statut, raison, post_ids } = await statutEnvoi(t.open_id, publish_id);
    return texte(etatLisible(statut, raison) + (post_ids?.length ? ` · post public : https://www.tiktok.com/@${t.username}/video/${post_ids[0]}` : ""));
  }));

  // ---------- le post direct (25/11/2026, scope video.publish) ----------
  // Règles de TikTok (Content Sharing Guidelines, lues le 25/11/2026) que l'agent ne contourne pas : il relit le compte
  // (`infos_publication`) juste avant, montre à l'utilisateur le pseudo et les visibilités possibles, et lui fait
  // CHOISIR la visibilité (jamais de valeur par défaut, jamais choisie par l'agent) ; les interactions sont désactivées
  // sauf si l'utilisateur les demande ; rien ne part sans son accord explicite pour ce post (Music Usage Confirmation,
  // et Branded Content Policy pour un contenu de marque). Tant que l'app n'est pas auditée par TikTok : SELF_ONLY,
  // compte privé, 5 créateurs par 24 h.
  const VISIBILITES: Record<string, string> = {
    PUBLIC_TO_EVERYONE: "tout le monde", MUTUAL_FOLLOW_FRIENDS: "amis", FOLLOWER_OF_CREATOR: "abonnés", SELF_ONLY: "moi uniquement",
  };
  type Info = { peut_publier: boolean; raison?: string; message?: string; pseudo?: string; nom?: string; visibilites?: string[];
    commentaire_interdit?: boolean; duo_interdit?: boolean; collage_interdit?: boolean; duree_max_s?: number | null };

  serveur.registerTool("infos_publication", {
    title: "Ce que ce compte TikTok peut publier",
    description: "Lit chez TikTok (creator_info) le compte qui recevrait un post direct : son pseudo, s'il peut publier "
      + "maintenant, les visibilités qu'il permet, les interactions interdites et la durée maximale d'une vidéo. À appeler "
      + "juste avant `publier_direct`, et à montrer à l'utilisateur pour qu'il choisisse lui-même la visibilité.",
    inputSchema: { compte: champCompte },
  }, outil<{ compte?: string }>(async ({ compte: choix }) => {
    const t = await compte(choix);
    const i = await tiktok({ action: "createur_info", open_id: t.open_id }) as Info;
    if (!i.peut_publier) return texte(`@${t.username} ne peut pas publier directement maintenant : ${i.message ?? i.raison ?? "?"} Réessayer plus tard (un brouillon reste possible).`);
    return texte([
      `Le post partirait sur : ${i.nom ?? "?"} (@${i.pseudo ?? t.username}).`,
      `Visibilités possibles (l'utilisateur choisit, aucune par défaut) : ${(i.visibilites ?? []).map(v => `${v} (${VISIBILITES[v] ?? v})`).join(", ")}.`,
      `Interactions interdites par le créateur : ${[i.commentaire_interdit && "commentaires", i.duo_interdit && "duo", i.collage_interdit && "collage"].filter(Boolean).join(", ") || "aucune"}.`,
      i.duree_max_s ? `Vidéo de ${i.duree_max_s} s au plus.` : "",
      "Avant de publier, l'utilisateur doit accepter la Music Usage Confirmation de TikTok (https://www.tiktok.com/legal/page/global/music-usage-confirmation/en)"
        + " et, pour un contenu de marque, la Branded Content Policy (https://www.tiktok.com/legal/page/global/bc-policy/en).",
    ].filter(Boolean).join("\n"));
  }));

  serveur.registerTool("publier_direct", {
    title: "Publier directement sur TikTok",
    description: "Publie une vidéo ou un carrousel du dossier de travail directement sur le compte TikTok de l'utilisateur "
      + "(post direct, scope video.publish). STRICT : appelle d'abord `infos_publication`, montre à l'utilisateur le compte, "
      + "le texte et les réglages, et ne publie qu'après son accord explicite pour CE post. `visibilite` est celle qu'IL a "
      + "choisie parmi celles du compte : ne la choisis jamais à sa place, ne la déduis pas. Commentaires, duo et collage "
      + "restent désactivés sauf s'il demande de les autoriser. `consentement: true` seulement après qu'il a accepté la "
      + "Music Usage Confirmation de TikTok (et la Branded Content Policy pour un contenu de marque). Tant que l'app viraldar "
      + "n'est pas auditée par TikTok, seule la visibilité SELF_ONLY et un compte privé passent. Rend un publish_id à suivre "
      + "avec `statut_brouillon`.",
    inputSchema: {
      fichier: z.string().optional().describe("Une vidéo (mp4, mov, webm) du dossier de travail."),
      fichiers: z.array(z.string()).min(1).max(PHOTOS_MAX).optional().describe("Ou les images d'un carrousel (JPEG ou WebP), dans l'ordre ; la première est la couverture."),
      visibilite: z.enum(["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"])
        .describe("Choisie par l'utilisateur lui-même, parmi celles que rend `infos_publication`. Jamais de valeur par défaut."),
      texte: z.string().max(2200).optional().describe("Vidéo : la légende (2 200 caractères). Carrousel : la description (4 000)."),
      titre: z.string().max(90).optional().describe("Carrousel seulement : le titre (90 caractères)."),
      autoriser_commentaires: z.boolean().optional().describe("Seulement si l'utilisateur le demande (désactivé sinon)."),
      autoriser_duo: z.boolean().optional().describe("Vidéo, seulement si l'utilisateur le demande."),
      autoriser_collage: z.boolean().optional().describe("Vidéo (Stitch), seulement si l'utilisateur le demande."),
      ma_marque: z.boolean().optional().describe("« Your brand » : il fait la promotion de lui-même ou de son entreprise (étiquette « Promotional content »)."),
      contenu_de_marque: z.boolean().optional().describe("« Branded content » : partenariat rémunéré pour un tiers (étiquette « Paid partnership » ; jamais en SELF_ONLY)."),
      genere_par_ia: z.boolean().optional().describe("Contenu généré par IA (étiquette chez TikTok)."),
      musique_auto: z.boolean().optional().describe("Carrousel : ajouter une musique recommandée."),
      consentement: z.literal(true).describe("L'utilisateur a explicitement accepté de publier CE post, la Music Usage Confirmation (et la Branded Content Policy pour un contenu de marque)."),
      compte: champCompte,
    },
  }, outil<{ fichier?: string; fichiers?: string[]; visibilite: string; texte?: string; titre?: string; autoriser_commentaires?: boolean;
    autoriser_duo?: boolean; autoriser_collage?: boolean; ma_marque?: boolean; contenu_de_marque?: boolean; genere_par_ia?: boolean;
    musique_auto?: boolean; consentement: true; compte?: string }>(async (a) => {
    if (!!a.fichier === !!a.fichiers) throw new Error("Donne `fichier` (une vidéo) ou `fichiers` (les images d'un carrousel), pas les deux.");
    if (a.consentement !== true) throw new Error("Il faut l'accord explicite de l'utilisateur pour ce post (`consentement: true`).");
    if (a.contenu_de_marque && a.visibilite === "SELF_ONLY") throw new Error("Un contenu de marque ne peut pas être en SELF_ONLY : demande à l'utilisateur une autre visibilité.");
    const t = await compte(a.compte);
    const i = await tiktok({ action: "createur_info", open_id: t.open_id }) as Info;   // relu juste avant, comme le veut TikTok
    if (!i.peut_publier) throw new Error(`@${t.username} ne peut pas publier directement maintenant : ${i.message ?? i.raison ?? "?"} Réessayer plus tard.`);
    if (!(i.visibilites ?? []).includes(a.visibilite))
      throw new Error(`Visibilité ${a.visibilite} indisponible pour @${t.username} : ${(i.visibilites ?? []).join(", ")}. Demande à l'utilisateur de choisir.`);
    const commun = { privacy_level: a.visibilite, disable_comment: !a.autoriser_commentaires, brand_organic_toggle: !!a.ma_marque,
      brand_content_toggle: !!a.contenu_de_marque, is_aigc: !!a.genere_par_ia };
    if (a.fichier) {
      const chemin = await cheminDuTravail(a.fichier, ctx.dossierTravail, Object.keys(TYPES));
      const type = TYPES[extname(chemin).toLowerCase()]!;
      const s = await stat(chemin);
      if (s.size > 4 * 1024 ** 3) throw new Error("Vidéo trop lourde : 4 Go au plus.");
      const init = await tiktok({ action: "post_direct_video_init", open_id: t.open_id, taille_octets: s.size, publication: {
        ...commun, title: a.texte || undefined, disable_duet: !a.autoriser_duo, disable_stitch: !a.autoriser_collage } }) as Init;
      const n = await envoyerVideo(chemin, type, s.size, init);
      return texte(`Vidéo envoyée en post direct vers @${t.username} (${VISIBILITES[a.visibilite]}, ${n} morceau${n > 1 ? "x" : ""}). `
        + `publish_id : ${init.publish_id}. Le traitement peut prendre quelques minutes avant que le post soit visible sur son `
        + "profil : suis-le avec `statut_brouillon`.");
    }
    if (a.texte && a.texte.length > 4000) throw new Error("Description d'un carrousel : 4 000 caractères au plus.");
    const images = await imagesDuTravail(a.fichiers!);
    const { publish_id, statut, raison, garder } = await viaTransit(t, images, "direct", async urls =>
      (await tiktok({ action: "post_direct_photos", open_id: t.open_id, urls, publication: {
        ...commun, title: a.titre || undefined, description: a.texte || undefined, auto_add_music: !!a.musique_auto } }) as { publish_id: string }).publish_id);
    return texte(`Carrousel de ${images.length} images envoyé en post direct vers @${t.username} (${VISIBILITES[a.visibilite]}). `
      + `publish_id : ${publish_id}. État : ${etatLisible(statut, raison)}. `
      + (garder ? "TikTok télécharge encore les images (en transit 24 h au plus)." : "Images effacées du transit.")
      + " Le traitement peut prendre quelques minutes avant que le post soit visible sur son profil.");
  }));
};
type Init = { publish_id: string; upload_url: string; morceau_octets: number; nb_morceaux: number };
