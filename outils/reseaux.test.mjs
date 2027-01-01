// Essais de la publication YouTube et Instagram (src/reseaux.ts), sans réseau : `npm run tester`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { envoyerYoutube, refusImages, refusReel, refusShort, Travaux } from "../src/reseaux.ts";

const dossier = mkdtempSync(join(tmpdir(), "viraldar-reseaux-")), vrai = globalThis.fetch;
after(() => { globalThis.fetch = vrai; rmSync(dossier, { recursive: true, force: true }); });
const MO = 1024 * 1024, ENVOI = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=x";
const sonde = (v = {}, s = {}) => ({ duree: 20, conteneur: "mp4", octets: 5 * MO, audio: { codec: "aac" },
  video: { codec: "h264", largeur: 1080, hauteur: 1920, fps: 30, ...v }, ...s });
function video(octets) { const p = join(dossier, `${octets}.mp4`); writeFileSync(p, Buffer.alloc(octets, 7)); return p; }
/** Un faux YouTube : garde ce qui arrive ; `pannes` = { numéro d'appel: "avant" | "après" } (après = reçu, réponse perdue). */
function youtube(taille, pannes = {}) {
  const e = { recu: 0, appels: [], creees: 0 };
  globalThis.fetch = async (_url, init) => {
    const n = e.appels.push(init.headers["Content-Range"]), panne = pannes[n];
    if (panne === "avant") throw new TypeError("coupé");
    const m = /bytes (\d+)-(\d+)\//.exec(init.headers["Content-Range"]);
    if (m) { assert.equal(Number(m[1]), e.recu); e.recu = Number(m[2]) + 1; if (e.recu === taille) e.creees++; }
    if (panne === "après") throw new TypeError("coupé");
    return e.recu === taille ? new Response('{"id":"abc123"}', { status: 200 })
      : new Response(null, { status: 308, headers: e.recu ? { range: `bytes=0-${e.recu - 1}` } : {} });
  };
  return e;
}
const vite = async () => {};

test("YouTube : les morceaux se suivent et l'id revient", async () => {
  const t = 40 * MO, y = youtube(t);
  assert.equal(await envoyerYoutube(video(t), "video/mp4", t, ENVOI, undefined, vite), "abc123");
  assert.equal(y.appels.length, 3);
});
test("YouTube : reprise après une coupure, sans renvoyer ce qui est arrivé", async () => {
  const t = 40 * MO, y = youtube(t, { 2: "avant" });
  assert.equal(await envoyerYoutube(video(t), "video/mp4", t, ENVOI, undefined, vite), "abc123");
  assert.equal(y.appels[2], `bytes */${t}`);
});
test("YouTube : dernière réponse perdue, une seule vidéo", async () => {
  const t = 3 * MO, y = youtube(t, { 1: "après" });
  assert.equal(await envoyerYoutube(video(t), "video/mp4", t, ENVOI, undefined, vite), "abc123");
  assert.equal(y.creees, 1);
});
test("YouTube : injoignable, l'envoi s'arrête", async () => {
  globalThis.fetch = async () => { throw new TypeError("coupé"); };
  await assert.rejects(envoyerYoutube(video(MO), "video/mp4", MO, ENVOI, undefined, vite), /injoignable/);
});
test("YouTube : jamais vers un autre hôte", async () => {
  globalThis.fetch = async () => assert.fail("rien ne doit partir");
  for (const u of ["https://googleapis.com.exemple.net/x", "http://www.googleapis.com/x"])
    await assert.rejects(envoyerYoutube(video(MO), "video/mp4", MO, u, undefined, vite), /inattendue/);
});

test("le même envoi ne part qu'une fois, même rappelé en cours de route", async () => {
  const t = new Travaux(); let departs = 0, finir;
  const fn = () => { departs++; return new Promise((ok) => { finir = ok; }); };
  assert.match(await t.faire("a", fn, 5), /en cours/);
  const suite = t.faire("a", fn, 1000);
  finir("lien");
  assert.equal(await suite, "lien");
  assert.match(await t.faire("a", fn, 5), /Déjà publié.*lien/);
  assert.equal(departs, 1);
});
test("un envoi raté se réessaie", async () => {
  const t = new Travaux();
  await assert.rejects(t.faire("a", async () => { throw new Error("non"); }), /non/);
  assert.equal(await t.faire("a", async () => "oui"), "oui");
});

test("formats acceptés et refusés", () => {
  assert.equal(refusShort(sonde()), null);
  assert.match(refusShort(sonde({}, { duree: 181 })), /3 minutes/);
  assert.match(refusShort(sonde({ largeur: 1920, hauteur: 1080 })), /vertical/);
  assert.equal(refusReel(sonde()), null);
  assert.match(refusReel(sonde({}, { duree: 2 })), /3 secondes/);
  assert.match(refusReel(sonde({ codec: "vp9" })), /H\.264/);
  const im = (l, h) => ({ nom: "i.jpg", l, h });
  assert.equal(refusImages([im(1080, 1350), im(1080, 1350)]), null);
  assert.match(refusImages([im(1080, 1920)]), /4:5/);
  assert.match(refusImages([im(1080, 1080), im(1080, 1350)]), /même format/);
});
