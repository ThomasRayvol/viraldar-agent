// YouTube (Shorts) et Instagram (Reels, photo, carrousel), par la fonction Supabase `reseaux` (supabase/functions/reseaux),
// qui garde les jetons : le MCP n'en voit jamais un. TikTok a son module (publication.ts). Famille `publication`.
//
// Relier un compte (`relier_reseau`) : la fonction rend l'adresse d'autorisation ; YouTube ou Instagram renvoie vers elle, et
// elle renvoie le code ici, sur 127.0.0.1. C'est ce MCP, avec la session de l'utilisateur, qui finit la liaison : un lien
// ouvert sur une autre machine n'aboutit pas.
//
// Publier : une vidéo YouTube va de la machine à Google (session d'envoi reprenable) ; Instagram ne prend que des adresses
// publiques, ses médias passent par le transit R2, effacés dès qu'il les a lus. Il n'existe de brouillon ni chez l'un ni chez
// l'autre par l'API : tout part avec l'accord explicite de l'utilisateur pour ce post-là.
//
// Jamais deux fois le même post : un envoi peut durer plus que la patience du client MCP, et l'agent rappelle alors l'outil.
// Chaque envoi est un travail gardé en mémoire (`Travaux`), reconnu au compte, au contenu des fichiers et à ses réglages : le
// même appel retrouve le travail en cours ou son résultat, il n'en lance pas un second.
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, openAsBlob } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, extname } from "node:path";
import { z } from "zod";
import { memeState, ouvrirNavigateur, page } from "./auth.js";
import { cheminDuTravail } from "./chemins.js";
import { sonder } from "./creation/montage.js";
import { dimensionsImage } from "./creation/zones.js";
const NOMS = { youtube: "YouTube", instagram: "Instagram" };
const MO = 1024 * 1024;
const VIDEOS_YT = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm" };
const VIDEOS_IG = { ".mp4": "video/mp4", ".mov": "video/quicktime" };
const MORCEAU = 16 * MO; // YouTube : un multiple de 256 Ko
const ATTENTE_OUTIL_MS = 50_000, VIE_LIAISON_MS = 10 * 60_000;
const IG_PAUSE_MS = 10_000, IG_MAX_MS = 15 * 60_000;
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const texte = (t) => ({ content: [{ type: "text", text: t }] });
const erreur = (t) => ({ content: [{ type: "text", text: t }], isError: true });
// ---------- ce que chaque réseau accepte (docs lues le 01/01/2027) ----------
/** Ce qui empêche YouTube de classer la vidéo en Short : 3 minutes au plus, verticale ou carrée. */
export function refusShort(s) {
    if (!s.video)
        return "pas d'image dans ce fichier.";
    if (s.duree > 180)
        return `${Math.round(s.duree)} s : un Short fait 3 minutes au plus.`;
    if (s.video.largeur > s.video.hauteur)
        return `${s.video.largeur}×${s.video.hauteur} : un Short est vertical ou carré.`;
    return null;
}
export function refusReel(s) {
    if (!s.video)
        return "pas d'image dans ce fichier.";
    if (s.octets > 300 * MO)
        return "plus de 300 Mo.";
    if (s.duree < 3 || s.duree > 900)
        return `${Math.round(s.duree * 10) / 10} s : un Reel fait de 3 secondes à 15 minutes.`;
    if (!["h264", "hevc"].includes(s.video.codec))
        return `codec ${s.video.codec} : Instagram veut du H.264 ou du HEVC.`;
    if (s.video.fps < 23 || s.video.fps > 60)
        return `${s.video.fps} images par seconde : Instagram en veut de 23 à 60.`;
    if (s.video.largeur > 1920)
        return `${s.video.largeur} px de large : 1920 au plus.`;
    if (s.audio && s.audio.codec !== "aac")
        return `son en ${s.audio.codec} : Instagram veut de l'AAC.`;
    return null;
}
/** Un post du fil va de 4:5 à 1.91:1, et un carrousel est rogné au format de sa première image. */
export function refusImages(images) {
    for (const { nom, l, h } of images) {
        const r = l / h;
        if (r < 0.795 || r > 1.915)
            return `${nom} (${l}×${h}) : Instagram prend des images de 4:5 à 1.91:1. Un carrousel TikTok en 9:16 `
                + "n'y entre pas : rends-le à nouveau avec `format: \"4:5\"` (carrousel_rendre), ou fais-en un Reel (montage_diaporama).";
    }
    const r0 = images[0].l / images[0].h, autre = images.find((i) => Math.abs(i.l / i.h - r0) > 0.01);
    return autre ? `${autre.nom} n'a pas le format de la première image : Instagram rognerait. Rends toutes les images au même format.` : null;
}
export class Travaux {
    en = new Map();
    /** Lance `fn`, ou retrouve le même envoi ; attend `attenteMs` au plus. Un échec s'oublie : il se réessaie. */
    async faire(cle, fn, attenteMs = ATTENTE_OUTIL_MS) {
        let t = this.en.get(cle);
        if (t?.fini)
            return "Déjà publié pendant cette session, rien n'est reparti. " + await t.promesse;
        if (!t) {
            const neuf = { etape: "préparation", fini: false, promesse: Promise.resolve("") };
            neuf.promesse = fn((e) => { neuf.etape = e; }).then((r) => { neuf.fini = true; return r; }, (e) => { this.en.delete(cle); throw e; });
            neuf.promesse.catch(() => { });
            this.en.set(cle, neuf);
            t = neuf;
        }
        let minuterie;
        const delai = new Promise((ok) => { minuterie = setTimeout(() => ok(null), attenteMs); });
        try {
            return await Promise.race([t.promesse, delai])
                ?? `Envoi en cours (${t.etape}) : il continue. Rappelle le même outil avec EXACTEMENT les mêmes réglages pour la suite ; rien ne partira deux fois.`;
        }
        finally {
            clearTimeout(minuterie);
        }
    }
}
async function empreinte(chemins, reglages) {
    const h = createHash("sha256").update(JSON.stringify(reglages));
    for (const c of chemins)
        for await (const m of createReadStream(c))
            h.update(m);
    return h.digest("hex");
}
/** Le fichier vers la session d'envoi de Google, morceau par morceau. Après une coupure, on demande où il en est : c'est
 *  aussi ce qui évite un doublon quand seule la dernière réponse s'est perdue. Rend l'id de la vidéo. */
export async function envoyerYoutube(chemin, type, taille, envoi, suivre = () => { }, attendre = pause) {
    const dest = new URL(envoi);
    if (dest.protocol !== "https:" || !dest.hostname.endsWith(".googleapis.com"))
        throw new Error(`Adresse d'envoi inattendue (${dest.hostname}) : rien n'a été envoyé.`);
    const f = await open(chemin, "r");
    try {
        let debut = 0, echecs = 0, demander = false;
        for (;;) {
            let rep;
            if (demander) {
                rep = await fetch(envoi, { method: "PUT", redirect: "manual", headers: { "Content-Range": `bytes */${taille}` } }).catch(() => null);
            }
            else {
                const fin = Math.min(debut + MORCEAU, taille) - 1, m = Buffer.alloc(fin - debut + 1);
                const { bytesRead } = await f.read(m, 0, m.length, debut);
                if (bytesRead !== m.length)
                    throw new Error("Le fichier a changé pendant l'envoi : recommence.");
                rep = await fetch(envoi, { method: "PUT", redirect: "manual", body: m,
                    headers: { "Content-Type": type, "Content-Range": `bytes ${debut}-${fin}/${taille}` } }).catch(() => null);
            }
            if (rep?.status === 200 || rep?.status === 201) {
                const v = await rep.json().catch(() => ({}));
                if (!v.id)
                    throw new Error("YouTube a reçu la vidéo sans rendre son identifiant : vérifie dans YouTube Studio avant de réessayer.");
                return v.id;
            }
            if (rep?.status === 308) { // « Resume Incomplete » : Range dit ce qui est arrivé
                const recu = /bytes=0-(\d+)/.exec(rep.headers.get("range") ?? "");
                const suite = recu ? Number(recu[1]) + 1 : 0;
                if (suite > debut)
                    echecs = 0;
                else if (!demander && ++echecs > 5)
                    throw new Error("YouTube ne reçoit plus rien : réessaie plus tard.");
                debut = suite;
                demander = false;
                suivre(Math.round(debut / taille * 100));
                continue;
            }
            if (rep && rep.status < 500 && rep.status !== 429) {
                const d = await rep.json().catch(() => ({}));
                throw new Error(`YouTube refuse la vidéo (HTTP ${rep.status}) : ${d.error?.message ?? "sans détail"}`);
            }
            if (++echecs > 5)
                throw new Error("YouTube est injoignable. L'envoi s'est arrêté : vérifie dans YouTube Studio que la vidéo n'y est pas avant de réessayer.");
            await attendre(1000 * 2 ** echecs);
            demander = true;
        }
    }
    finally {
        await f.close();
    }
}
export const outilsReseaux = (serveur, ctx) => {
    const travaux = new Travaux();
    async function reseaux(corps) {
        const c = await ctx.supabase();
        if (!c)
            throw new Error(ctx.pasConnecte());
        const { data, error } = await c.functions.invoke("reseaux", { body: corps });
        if (!error)
            return data;
        let r = {};
        try {
            r = await error.context.json();
        }
        catch { /* corps illisible */ }
        throw new Error((r.erreur || error.message) + (r.reconnecter ? ` (outil \`relier_reseau\`, reseau: "${r.reconnecter}")` : ""));
    }
    const outil = (fn) => async (a) => {
        try {
            return texte(await fn(a));
        }
        catch (e) {
            return erreur(ctx.expliquer(e.message));
        }
    };
    async function lesComptes() {
        const { comptes } = await reseaux({ action: "comptes" });
        const p = await ctx.produits();
        return { comptes, actif: p?.actif ?? null, nomProduit: (id) => p?.liste.find((x) => x.id === id)?.nom ?? "autre produit" };
    }
    /** Le compte nommé, ou le seul du produit actif. Jamais deviné entre plusieurs, ni pris dans un autre produit. */
    async function compte(r, choix) {
        const { comptes, actif } = await lesComptes();
        const tous = comptes.filter((c) => c.reseau === r);
        if (!tous.length)
            throw new Error(`Aucun compte ${NOMS[r]} relié : \`relier_reseau\` avec reseau: "${r}".`);
        const nom = choix?.replace(/^@/, "").toLowerCase();
        const bons = nom ? tous.filter((c) => c.id.toLowerCase() === nom || c.pseudo.toLowerCase() === nom) : tous.filter((c) => c.produit_id === actif?.id);
        if (bons.length !== 1)
            throw new Error(`${bons.length ? "Plusieurs comptes" : nom ? "Compte inconnu" : `Aucun compte ${NOMS[r]} dans le produit ${actif?.nom ?? "actif"}`} : précise \`compte\` `
                + `(${NOMS[r]} reliés : ${tous.map((c) => "@" + c.pseudo).join(", ")}).`);
        if (!bons[0].connecte)
            throw new Error(`La connexion de @${bons[0].pseudo} a expiré : \`relier_reseau\` avec reseau: "${r}".`);
        return bons[0];
    }
    const zReseau = z.enum(["youtube", "instagram"]);
    const zCompte = z.string().optional().describe("@pseudo ou id du compte (facultatif si le produit actif n'en a qu'un ; voir `comptes_reseaux`).");
    const zConsentement = z.literal(true).describe("L'utilisateur a vu le fichier, le texte, le compte et les réglages, et a dit oui pour CE post sur CE réseau.");
    // ---------- les comptes ----------
    serveur.registerTool("comptes_reseaux", {
        title: "Comptes YouTube et Instagram reliés",
        description: "Les comptes YouTube et Instagram que l'utilisateur a reliés à viraldar, avec leur produit (TikTok : `comptes_tiktok`).",
        inputSchema: {},
    }, outil(async () => {
        const { comptes, actif, nomProduit } = await lesComptes();
        if (!comptes.length)
            return "Aucun compte YouTube ni Instagram relié : `relier_reseau`.";
        return [`Produit actif : ${actif?.nom ?? "?"}`, ...comptes.map((c) => `${NOMS[c.reseau]} · @${c.pseudo}${c.nom && c.nom !== c.pseudo ? ` (${c.nom})` : ""} · `
                + `produit ${nomProduit(c.produit_id)}${c.connecte ? "" : " · connexion expirée, à relier"}`)].join("\n");
    }));
    let liaison = null;
    function fermer(l) {
        if (!l)
            return;
        clearTimeout(l.minuterie);
        l.serveur.close();
        if (liaison === l)
            liaison = null;
    }
    async function demarrer(r) {
        fermer(liaison);
        let port = 0, state = "", pris = false, moi = null;
        let ok, ko;
        const fin = new Promise((a, b) => { ok = a; ko = b; });
        fin.catch(() => { });
        const s = createServer(async (req, res) => {
            const rendre = (code, titre, m) => {
                res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
                res.end(page(titre, m));
            };
            const u = new URL(req.url ?? "/", "http://127.0.0.1");
            // L'hôte contre le DNS rebinding ; le state (256 bits, une fois) contre une page tierce.
            if (req.method !== "GET" || req.headers.host !== `127.0.0.1:${port}` || u.pathname !== "/reseaux")
                return rendre(404, "Introuvable", "Rien ici.");
            if (!state || !memeState(u.searchParams.get("state") ?? "", state) || pris)
                return rendre(403, "Lien expiré", "Relance la liaison depuis ton agent.");
            pris = true;
            try {
                const code = u.searchParams.get("code");
                if (!code)
                    throw new Error(`autorisation refusée sur ${NOMS[r]}`);
                const { compte: c } = await reseaux({ action: "retour", code, state });
                rendre(200, "Compte relié", `${NOMS[r]} : @${c.pseudo}. Tu peux fermer cet onglet et revenir à ton agent.`);
                ok(`${NOMS[r]} relié : @${c.pseudo}${c.nom ? ` (${c.nom})` : ""}. Vérifie avec l'utilisateur que c'est bien le compte voulu.`);
            }
            catch (e) {
                rendre(400, "Liaison refusée", e.message);
                ko(e);
            }
            finally {
                fermer(moi);
            }
        });
        await new Promise((a, b) => { s.once("error", b); s.listen(0, "127.0.0.1", () => a()); });
        port = s.address().port;
        try {
            const d = await reseaux({ action: "debut", reseau: r, port, produit: (await ctx.produits())?.actif.id });
            state = d.state;
            const minuterie = setTimeout(() => { ko(new Error("délai dépassé")); fermer(moi); }, VIE_LIAISON_MS);
            minuterie.unref();
            moi = { reseau: r, url: d.url, fin, serveur: s, minuterie };
        }
        catch (e) {
            s.close();
            throw e;
        }
        return (liaison = moi);
    }
    serveur.registerTool("relier_reseau", {
        title: "Relier un compte YouTube ou Instagram",
        description: "Relie le compte YouTube ou Instagram de l'utilisateur au produit actif, en deux temps. 1) Rend un lien (10 minutes) à lui montrer : "
            + "il l'ouvre SUR CET ORDINATEUR, se connecte à SON compte et autorise. 2) Rappelle l'outil avec `attendre: true`. Instagram : un compte "
            + "professionnel (créateur ou entreprise) rangé dans un portefeuille business Meta, un seul compte coché. YouTube : choisir la bonne chaîne et cocher toutes les cases. Ne demande jamais ses mots de passe.",
        inputSchema: { reseau: zReseau, attendre: z.boolean().optional().describe("Attendre l'autorisation (50 s au plus), une fois le lien donné.") },
    }, outil(async ({ reseau: r, attendre }) => {
        if (!attendre || liaison?.reseau !== r) {
            if (attendre)
                return `Aucune liaison ${NOMS[r]} en attente : elle est finie ou a expiré. Vérifie avec \`comptes_reseaux\`, sinon relance sans \`attendre\`.`;
            const l = await demarrer(r);
            ouvrirNavigateur(l.url);
            return `Lien pour relier ${NOMS[r]} (10 minutes, à ouvrir sur cet ordinateur ; j'ai essayé de l'ouvrir dans le navigateur) :\n${l.url}\nEnsuite : \`relier_reseau\` avec \`attendre: true\`.`;
        }
        const delai = new Promise((a) => { setTimeout(() => a(null), ATTENTE_OUTIL_MS).unref(); });
        return await Promise.race([liaison.fin, delai]) ?? "Toujours en attente de l'autorisation : rappelle avec `attendre: true` quand l'utilisateur a fini.";
    }));
    serveur.registerTool("delier_reseau", {
        title: "Délier un compte YouTube ou Instagram",
        description: "Oublie un compte YouTube ou Instagram : viraldar ne peut plus y publier. Les posts restent en ligne. Seulement si l'utilisateur le demande.",
        inputSchema: { reseau: zReseau, compte: z.string().describe("@pseudo ou id du compte.") },
    }, outil(async ({ reseau: r, compte: choix }) => {
        const nom = choix.replace(/^@/, "").toLowerCase();
        const c = (await lesComptes()).comptes.find((x) => x.reseau === r && (x.id.toLowerCase() === nom || x.pseudo.toLowerCase() === nom));
        if (!c)
            throw new Error(`Compte inconnu : ${choix}.`);
        const { revoque } = await reseaux({ action: "delier", reseau: r, id: c.id });
        return `@${c.pseudo} (${NOMS[r]}) est délié.` + (revoque ? " L'accès est aussi révoqué chez Google."
            : r === "instagram" ? " Pour retirer aussi l'autorisation chez Instagram : Paramètres → Applications et sites web."
                : " Google n'a pas confirmé la révocation : à vérifier sur myaccount.google.com/permissions.");
    }));
    // ---------- YouTube ----------
    serveur.registerTool("publier_short", {
        title: "Publier un Short YouTube",
        description: "Publie une vidéo du dossier de travail en Short sur la chaîne YouTube de l'utilisateur (verticale ou carrée, 3 minutes au plus). STRICT : "
            + "montre-lui la chaîne, le titre, la description et les réglages, et ne publie qu'après son oui pour CE post. C'est LUI qui choisit `visibilite` "
            + "et dit si la vidéo est `pour_enfants`. `publier_le` programme la mise en ligne. Si l'outil répond « envoi en cours », rappelle-le avec les mêmes réglages.",
        inputSchema: {
            fichier: z.string().describe("La vidéo (mp4, mov, webm), dans le dossier de travail."),
            titre: z.string().min(1).max(100).describe("Titre, 100 caractères au plus, sans < ni >."),
            description: z.string().max(5000).optional(),
            mots_cles: z.array(z.string()).optional().describe("Tags (500 caractères en tout)."),
            visibilite: z.enum(["public", "unlisted", "private"]).describe("Choisie par l'utilisateur : tout le monde, avec le lien, lui seul."),
            publier_le: z.string().datetime({ offset: true }).optional().describe("Mise en ligne programmée (ISO 8601 avec fuseau), avec visibilite public."),
            pour_enfants: z.boolean().describe("Conçue pour les enfants ? Réponse de l'utilisateur : YouTube l'exige."),
            contenu_synthetique: z.boolean().optional().describe("Contenu réaliste modifié ou généré par IA, à déclarer."),
            partenariat_remunere: z.boolean().optional().describe("Placement de produit ou partenariat payé par un tiers."),
            consentement: zConsentement, compte: zCompte,
        },
    }, outil(async ({ fichier, compte: choix, consentement: _, ...publication }) => {
        const chemin = await cheminDuTravail(fichier, ctx.dossierTravail, Object.keys(VIDEOS_YT));
        const non = refusShort(await sonder(chemin));
        if (non)
            throw new Error(`Pas un Short, rien n'est parti : ${non}`);
        const c = await compte("youtube", choix);
        return travaux.faire(await empreinte([chemin], { c: c.id, publication }), async (etape) => {
            const type = VIDEOS_YT[extname(chemin).toLowerCase()], { size: taille } = await stat(chemin);
            const { envoi } = await reseaux({ action: "youtube_init", id: c.id, taille, type, publication });
            const id = await envoyerYoutube(chemin, type, taille, envoi, (p) => { etape(`YouTube a reçu ${p} %`); });
            return `Short envoyé sur @${c.pseudo} : https://www.youtube.com/shorts/${id} (${publication.publier_le ? `en ligne le ${publication.publier_le}` : publication.visibilite}). `
                + `YouTube le traite encore quelques minutes : \`statut_short\`, video: "${id}".`;
        });
    }));
    serveur.registerTool("statut_short", {
        title: "Où en est un Short",
        description: "L'état chez YouTube d'une vidéo envoyée par `publier_short` : traitement, visibilité, refus.",
        inputSchema: { video: z.string().describe("L'identifiant rendu par `publier_short`."), compte: zCompte },
    }, outil(async ({ video, compte: choix }) => {
        const c = await compte("youtube", choix);
        const e = await reseaux({ action: "youtube_etat", id: c.id, video });
        return `https://www.youtube.com/shorts/${video} · envoi : ${e.envoi} · traitement : ${e.traitement ?? "?"} · visibilité : ${e.visibilite}`
            + (e.prevu_le ? ` · programmé pour le ${e.prevu_le}` : "") + (e.raison ? ` · raison : ${e.raison}` : "");
    }));
    // ---------- Instagram ----------
    serveur.registerTool("publier_instagram", {
        title: "Publier sur Instagram",
        description: "Publie sur le compte Instagram de l'utilisateur, tout de suite et en public (Instagram n'a ni brouillon ni visibilité par l'API) : `fichier`, une vidéo, "
            + "devient un Reel ; `fichiers`, des images JPEG de 4:5 à 1.91:1, une photo ou un carrousel (20 au plus). Un carrousel TikTok en 9:16 est à rendre en 4:5. STRICT : "
            + "montre le compte, le média et la légende, et ne publie qu'après son oui pour CE post. Si l'outil répond « envoi en cours », rappelle-le avec les mêmes réglages.",
        inputSchema: {
            fichier: z.string().optional().describe("Une vidéo (mp4, mov ; 3 s à 15 min, 300 Mo) du dossier de travail."),
            fichiers: z.array(z.string()).min(1).max(20).optional().describe("Ou les images JPEG, dans l'ordre (8 Mo chacune, toutes au même format)."),
            legende: z.string().max(2200).optional().describe("Légende : 2 200 caractères, 30 hashtags, 20 mentions au plus."),
            dans_le_fil: z.boolean().optional().describe("Reel : aussi dans le fil du profil (oui par défaut)."),
            genere_par_ia: z.boolean().optional().describe("Déclarer un contenu généré par IA."),
            consentement: zConsentement, compte: zCompte,
        },
    }, outil(async (a) => {
        if (!!a.fichier === !!a.fichiers)
            throw new Error("Donne `fichier` (une vidéo) ou `fichiers` (des images), pas les deux.");
        const medias = [];
        if (a.fichier) {
            const chemin = await cheminDuTravail(a.fichier, ctx.dossierTravail, Object.keys(VIDEOS_IG));
            const non = refusReel(await sonder(chemin));
            if (non)
                throw new Error(`Instagram refuserait ce Reel, rien n'est parti : ${non}`);
            medias.push({ chemin, type: VIDEOS_IG[extname(chemin).toLowerCase()], taille: (await stat(chemin)).size });
        }
        else {
            const dims = [];
            for (const f of a.fichiers) {
                const chemin = await cheminDuTravail(f, ctx.dossierTravail, [".jpg", ".jpeg"], "Rends le carrousel avec carrousel_rendre (`sortie: \"jpeg\"`, `format: \"4:5\"`).");
                const octets = await readFile(chemin), d = octets[0] === 0xff && octets[1] === 0xd8 ? dimensionsImage(octets) : undefined;
                if (!d)
                    throw new Error(`${f} : ce n'est pas une image JPEG.`);
                if (octets.length > 8 * MO)
                    throw new Error(`${f} : plus de 8 Mo, Instagram la refuserait.`);
                medias.push({ chemin, type: "image/jpeg", taille: octets.length });
                dims.push({ nom: basename(f), ...d });
            }
            const non = refusImages(dims);
            if (non)
                throw new Error(`Rien n'est parti : ${non}`);
        }
        const c = await compte("instagram", a.compte);
        const reglages = { legende: a.legende, dans_le_fil: a.dans_le_fil, genere_par_ia: a.genere_par_ia };
        return travaux.faire(await empreinte(medias.map((m) => m.chemin), { c: c.id, reglages }), async (etape) => {
            const tr = await reseaux({ action: "instagram_transit", id: c.id,
                medias: medias.map(({ type, taille }) => ({ type, taille })) });
            try {
                etape("dépôt du média");
                await Promise.all(medias.map(async (m, k) => {
                    const { envoi, entetes } = tr.envois[k], dest = new URL(envoi);
                    if (dest.protocol !== "https:" || !dest.hostname.endsWith(".r2.cloudflarestorage.com"))
                        throw new Error("Adresse d'envoi inattendue : rien n'a été envoyé.");
                    let rep = null;
                    for (let essai = 1; essai <= 3; essai++) {
                        rep = await fetch(envoi, { method: "PUT", body: await openAsBlob(m.chemin), headers: entetes }).catch(() => null);
                        if (rep && rep.status < 500)
                            break;
                        await pause(2000 * essai);
                    }
                    if (!rep?.ok)
                        throw new Error(`Dépôt du média refusé (HTTP ${rep?.status ?? "injoignable"}) : rien n'a été publié.`);
                }));
                etape("Instagram lit le média");
                const { conteneur } = await reseaux({ action: "instagram_creer", id: c.id, lot: tr.lot, urls: tr.envois.map((e) => e.url), ...reglages });
                const etat = () => reseaux({ action: "instagram_etat", id: c.id, conteneur });
                for (const debut = Date.now();;) {
                    const e = await etat();
                    if (e.statut === "FINISHED")
                        break;
                    if (e.statut !== "IN_PROGRESS")
                        throw new Error(`Instagram refuse ce média (${e.statut}) : ${e.detail ?? "sans détail"}. Rien n'a été publié.`);
                    if (Date.now() - debut > IG_MAX_MS)
                        throw new Error("Instagram n'a pas fini de lire le média en 15 minutes. Rien n'a été publié : réessaie plus tard.");
                    await pause(IG_PAUSE_MS);
                }
                etape("publication");
                let lien;
                try {
                    ({ lien } = await reseaux({ action: "instagram_publier", id: c.id, conteneur }));
                }
                catch (e) {
                    // Réponse perdue ou refus ? Le conteneur le dit ; dans le doute, l'utilisateur vérifie avant tout nouvel essai.
                    const s = await etat().catch(() => null);
                    if (!s)
                        throw new Error(`Publication incertaine (${e.message}) : regarde le profil Instagram avant de réessayer.`);
                    if (s.statut !== "PUBLISHED")
                        throw e;
                }
                return `Publié sur Instagram, @${c.pseudo} : ${lien ?? `https://www.instagram.com/${c.pseudo}/`}`;
            }
            finally {
                await reseaux({ action: "transit_vider", lot: tr.lot }).catch(() => { });
            }
        });
    }));
};
