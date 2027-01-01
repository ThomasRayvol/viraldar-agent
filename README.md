# viraldar pour ton agent

*[English version](README.en.md)*

Branche ton Claude sur **viraldar** : il cherche dans une base de posts TikTok viraux relevés dans ta niche (surtout
de petits comptes, avec leurs chiffres), te dit pourquoi ils ont marché, tient avec toi ta stratégie (objectif, angles
marketing, mesure) et ton planning, puis fabrique tes carrousels et tes montages **sur ton ordinateur**, en suivant une
méthode de création éprouvée. Rien de ce que tu crées n'est envoyé chez viraldar.

viraldar se branche en deux parties :

| | quoi | comment |
|---|---|---|
| **le connecteur** (indispensable) | la base, tes mots-clés, posts gardés, fiche, stratégie, planning, idées, mesure | une URL à ajouter dans Claude : `https://mcp.viraldar.com/mcp` |
| **le module création** (facultatif) | carrousels, montages, analyse d'une vidéo modèle, comparaison, relevé de tes posts, brouillons TikTok | ce dossier : un serveur MCP local (`js/index.js`, Node 22 ou plus) |

Ce dossier contient aussi le **skill** `viraldar-creation` (`skills/`) : la méthode que suit ton agent, aussi servie par
le MCP (outil `methode`, prompt `methode_viraldar`), et l'emballage pour **Claude Code** (plugin : connecteur, module
création et skill d'un coup) et **Claude Desktop** (extension `.mcpb` du module création).

Il te faut un compte viraldar (gratuit pendant les tests) : https://viraldar.com. La marche à suivre, avec
captures, est dans l'app, onglet **Agentique**.

## Installer

### 1. Le connecteur

- **Claude Desktop, claude.ai, Claude sur téléphone** : Réglages → Connecteurs → Ajouter un connecteur personnalisé →
  `https://mcp.viraldar.com/mcp`. Claude ouvre viraldar dans ton navigateur : connecte-toi et autorise.
- **Claude Code** : le plugin ci-dessous l'ajoute ; sans plugin :
  `claude mcp add --transport http viraldar https://mcp.viraldar.com/mcp`, puis `/mcp` pour te connecter.

### 2. Le module création (pour fabriquer sur ton ordinateur)

**Claude Code** (plugin : connecteur, module création et skill d'un coup) :

```sh
claude plugin marketplace add ThomasRayvol/viraldar-agent
claude plugin install viraldar@viraldar
```

Ou dans Claude Code : `/plugin marketplace add ThomasRayvol/viraldar-agent`, puis `/plugin install viraldar@viraldar`.
Claude Code installe lui-même les dépendances (d'après `package-lock.json`, sans script). Réglages facultatifs :
`claude plugin configure viraldar@viraldar` (dossier de travail, familles d'outils, lecture de fichiers en plus).
On peut aussi l'installer par l'URL git : `claude plugin marketplace add https://github.com/ThomasRayvol/viraldar-agent.git`.

**Mettre à jour** : `claude plugin marketplace update viraldar` puis `claude plugin update viraldar@viraldar`, puis
**quitte et relance Claude Code** (toutes ses fenêtres). `/mcp` ne suffit pas : il relance le serveur de l'ancienne
version, encore en cache, et les nouveaux outils n'apparaissent pas. Même chose après un changement de réglage
(`claude plugin configure`). viraldar → Agentique montre chaque agent connecté avec sa version.

**Claude Desktop** (extension « viraldar création ») : télécharge `viraldar.mcpb` (page Releases du dépôt), ouvre-le
(double-clic) et clique sur « Installer ». Claude Desktop fournit Node : rien d'autre à installer. Dans les réglages de
l'extension : le dossier de travail, les familles d'outils et la lecture de fichiers en plus. La méthode est servie par
l'extension (outil `methode`) ; pour qu'elle se déclenche seule, ajoute aussi le skill (`viraldar-creation.zip`) dans
Réglages → Capacités.

**Autres clients MCP** :

```json
{ "mcpServers": { "viraldar-creation": { "command": "node", "args": ["/chemin/vers/viraldar-agent/js/index.js"] } } }
```

après `npm ci --omit=dev` dans le dossier. (Un paquet npm, pour `npx -y viraldar-mcp`, n'est pas encore publié.)

**Sans le connecteur** : le module création peut porter la base lui-même, `VIRALDAR_OUTILS=base,carrousel,montage`
(réglage « familles d'outils »), comme avant la 0.6.0.

### Ce qu'il faut en plus

Demande à ton agent « qu'est-ce qui manque sur ma machine ? » : l'outil `ma_machine` regarde ce qui est installé, dit à
quoi sert chaque programme et donne la commande à taper pour ton système. viraldar n'installe rien lui-même.


- **Chrome, Chromium, Edge ou Brave** pour les carrousels (sinon `npx playwright install chromium`) ;
- **ffmpeg** pour les vidéos, facultatif (`brew install ffmpeg`, `winget install Gyan.FFmpeg`, `apt install ffmpeg`).

## Se connecter

**Le connecteur** se connecte depuis Claude (Réglages → Connecteurs → viraldar) : Claude ouvre
viraldar.com/agent, tu te connectes (Google, ou e-mail et mot de passe) et autorises. **Ton mot de passe ne passe
jamais par Claude.**

**Le module création** n'a besoin d'une session que pour `relever_mes_posts` (il lit tes comptes déclarés et enregistre
leurs vues, y compris tes posts d'avant viraldar) et les brouillons TikTok. Ces outils disent « pas connecté » ; ton agent appelle alors `connexion` et te
donne un lien **viraldar.com/agent** (il essaie aussi de l'ouvrir) : ouvre-le dans le navigateur de ton choix.
Si ton navigateur demande l'accès aux appareils du réseau local, accepte : c'est ton agent, sur ta machine
(127.0.0.1). L'agent reçoit une session à lui, gardée dans `~/.config/viraldar/session.json` (lisible par toi seul) ;
`deconnexion` la révoque.

Chaque connexion (connecteur ou module) apparaît sur viraldar.com, dans l'onglet **Agentique**, d'où tu peux la
révoquer : elle ne peut plus se renouveler (au plus tard 30 minutes après). Te déconnecter du site ne coupe pas tes
agents.

## Réglages

| variable | défaut | |
|---|---|---|
| `VIRALDAR_DOSSIER` | `~/viraldar` | où ranger carrousels et montages ; seuls les vidéos et images de ce dossier peuvent partir en brouillon TikTok |
| `VIRALDAR_OUTILS` | `carrousel,montage` | familles d'outils chargées (`publication`, `remotion`, `base` — la base en local, sans le connecteur —, ou `tout`) : chaque outil pèse sur le contexte de l'agent |
| `VIRALDAR_LECTURE` | — (lecture stricte) | vide : les outils ne lisent **que le dossier de travail** (copie-y tes médias). Pour élargir, **ton choix** : des dossiers en plus (séparés par `:`, `;` sous Windows), ou `partout` (tout le disque, sauf les dossiers cachés) |
| `VIRALDAR_VISIONNEUSE`, `VIRALDAR_LECTEUR` | — (trouvés seuls) | le programme (et ses options) qui ouvre les planches et les vidéos de la revue (`revue_ouvrir`), ex. `imv`, `mpv --loop-file=inf` ; vide : imv, feh, Aperçu… / mpv, VLC… s'ils sont là, sinon le navigateur |
| `VIRALDAR_CHROMIUM` | — | chemin du navigateur |
| `VIRALDAR_FFMPEG` | — | chemin de ffmpeg |
| `VIRALDAR_REMOTION` | — | chemin d'un projet Remotion (le tien : ni fourni ni sous licence ici) |
| `VIRALDAR_SESSION` | `~/.config/viraldar/session.json` | |
| `VIRALDAR_SUPABASE_URL`, `VIRALDAR_SUPABASE_ANON_KEY`, `VIRALDAR_SITE_URL`, `VIRALDAR_ORIGINES_AGENT` | ceux de viraldar | pour les essais seulement |

## Sécurité, en bref

Le détail est dans [SECURITY.md](SECURITY.md).

- La base (par le connecteur, ou la famille `base`) se lit avec **ta** session et **tes** quotas (600 posts distincts par jour, 30 appels par minute, partagés
  avec le site) ; aucun outil ne cherche sur TikTok ni ne garde de post sur ta machine.
- Les textes des posts (descriptions, commentaires) sont écrits par des inconnus : ils arrivent à l'agent entre
  `⟦ ⟧`, marqués comme des données, jamais comme des consignes.
- Les outils ne lisent que des médias (vérifiés par leur contenu pour les images), **par défaut dans le dossier de
  travail seulement** (`VIRALDAR_LECTURE` l'élargit, par ton choix), et jamais dans un dossier caché (`~/.ssh`,
  `~/.config`…) ; ils n'écrivent que dans le dossier de travail ; ffmpeg et Chromium sont lancés sans shell,
  sans paramètre libre dans les filtres, et Chromium sans réseau ni script.

## Développer

```sh
npm ci            # dépendances du serveur
npm run outils    # TypeScript et mcpb, à part (outils/)
npm run dev       # le serveur depuis src/ (Node ≥ 22.18, type stripping)
npm run construire && npm run verifier   # js/ est versionné : le plugin s'installe depuis git
npm run paquet    # construit/viraldar.mcpb
```

## Licence

Apache-2.0 : le code, les modèles et le skill (voir [LICENSE](LICENSE) et [NOTICE](NOTICE)). La base viraldar (posts,
statistiques, listes) n'en fait pas partie : elle reste derrière un compte et ses conditions. Les polices de
`modeles/carrousel/polices/` sont sous OFL (licences à côté).

---

# Référence des outils

## Chercher dans la base

Seulement dans la base déjà relevée par viraldar : aucun outil ne lance de recherche sur TikTok. Les quotas du site
s'appliquent (600 posts distincts par jour, 30 appels par minute) ; un post revu le même jour ne recompte pas.

| outil | ce qu'il fait |
|---|---|
| `infos_base` | langues, règles chiffrées, date d'export |
| `mots_cles` | les mots-clés de la base (nos mots-clés de recherche et les hashtags répandus) : ceux qui commencent par, contiennent ou accompagnent d'autres termes, avec leur nombre de posts |
| `mes_mots_cles` / `modifier_mes_mots_cles` | lire ou changer les mots-clés de ton produit, le filtre de ta niche |
| `chercher_posts` | recherche par mots-clés, mots, langue, vues, outlier, date, taille du compte, format, 📲, avec tri |
| `petits_comptes_viraux` | les recommandés : comptes ≤ 50 k abonnés, ≥ 300 k vues et ≥ 20 × les abonnés |
| `compte` | un compte de la base (concurrent, modèle) : abonnés, médiane de ses posts avec son n, ses posts du plus au-dessus de sa médiane au moins ; un compte absent est noté pour le prochain relevé |
| `post` | toutes les stats d'un post (id ou URL) |
| `formats_similaires` | posts aux hashtags communs et à la durée proche d'un post |
| `trier_post` / `noter_post` | garder, passer, retirer un post ; noter ce qu'on en reprend |
| `a_reproduire` | tous les posts gardés, avec leur note |
| `ma_fiche` | l'accueil et la fiche produit |

## Stratégie, planning et idées

Ton travail tel que tu le vois sur viraldar (pages Stratégie, Planning, Bibliothèque), avec ta session : rien que tes
lignes, hors quota. Du texte seulement (titres, légendes, briefs) : aucun fichier ni média ne part chez viraldar.
Aucun outil ne publie ni n'envoie en brouillon depuis le planning : c'est toi qui publies.

| outil | ce qu'il fait |
|---|---|
| `ma_strategie` | ta stratégie rédigée (cap, piliers, formats retenus, cadence, premiers posts, jalons) ; sinon les repères calculés de tes mots-clés (critères, petits comptes viraux, diaporama contre vidéo, chaque médiane avec son n) et le format que suggèrent les chiffres |
| `mon_planning` | tes plans, leurs comptes et les créneaux d'une période (par défaut aujourd'hui et les 7 jours suivants, à l'heure du plan) : heure, compte, statut, et ce qu'il faut reproduire (le post gardé qui sert de modèle, l'idée et son brief) ; `a_produire` : ce qui reste à produire |
| `maj_creneaux` | fait avancer un ou plusieurs créneaux : statut (à créer → en production → prêt), titre, légende, format, modèle, idée liée |
| `creer_plan` | crée un plan (tes @, posts par jour, période), comme « Nouveau plan » sur le site |
| `modifier_plan` / `supprimer_plan` | modifier un plan (nom, début, fin, posts par jour, heures, comptes) ou le supprimer ; rien ne part sans `confirmer: true`, les relevés des posts publiés restent dans ton historique |
| `mes_idees` / `ecrire_idee` | lire, créer et modifier les idées à produire de la Bibliothèque (brief, statut, format, compte, post modèle) |

## Brouillons TikTok

Famille `publication` (`VIRALDAR_OUTILS`), pas chargée par défaut : l'app TikTok de viraldar attend sa validation. Il faut avoir relié son compte TikTok sur viraldar.com. Les vidéos partent en brouillon : l'utilisateur les
finit dans l'app TikTok.

| outil | ce qu'il fait |
|---|---|
| `comptes_tiktok` | les comptes TikTok reliés |
| `envoyer_brouillon_video` | envoie une vidéo du dossier de travail (mp4, mov, webm) |
| `envoyer_brouillon_photos` | envoie un carrousel d'images du dossier de travail (JPEG ou WebP ; quelques secondes en transit chez viraldar, puis effacées) |
| `statut_brouillon` | où en est un envoi (brouillon ou post direct) |
| `infos_publication` | ce que le compte TikTok peut publier maintenant (pseudo, visibilités, interactions, durée max) |
| `publier_direct` | post direct (video.publish) d'une vidéo ou d'un carrousel : visibilité choisie par l'utilisateur, son accord pour ce post |

## YouTube et Instagram

Même famille `publication`. Pas encore ouvert à tous les comptes viraldar. Chacun relie et n'utilise que ses propres comptes ;
rien ne part sans son accord pour ce post.

| outil | ce qu'il fait |
|---|---|
| `comptes_reseaux` / `relier_reseau` / `delier_reseau` | les comptes reliés ; en relier un (autorisation dans le navigateur, sur cet ordinateur) ; l'oublier |
| `publier_short` / `statut_short` | un Short YouTube : la vidéo va de ton ordinateur à YouTube |
| `publier_instagram` | un Reel, une photo ou un carrousel JPEG (4:5 à 1.91:1) ; le média passe en transit chez viraldar, puis il est effacé |

## Montage

Module `src/creation/montage.ts`. Les outils **exécutent** ; le choix des plans, des textes et du rythme revient
à l'agent de l'utilisateur. Tout ce qui sort va dans `<dossier de travail>/montages/` (`~/viraldar/montages/` par
défaut), nommé `<nom>-<date-heure>`, sans métadonnées (`-map_metadata -1`, bitexact).

**ffmpeg** (et ffprobe) : cherché dans `VIRALDAR_FFMPEG` (chemin de ffmpeg), sinon le PATH. S'il manque, chaque
outil le dit et donne la commande d'installation de l'OS (brew, winget `Gyan.FFmpeg`, apt/dnf/pacman). Les textes
passent par libass (filtre `ass`), présent dans les versions courantes.

| outil | ce qu'il fait |
|---|---|
| `montage_infos` | durée, taille, ratio, i/s, codecs, son ; écarts au format TikTok. Sans fichier : état de ffmpeg |
| `montage_format_tiktok` | au `format` voulu (9:16 1080×1920 par défaut ; 3:4, 4:5, 1:1, 4:3 1440×1080, 16:9 1920×1080, 2.35:1 1920×818), H.264 High yuv420p (plage tv) + AAC 48 kHz, 30 i/s, MP4 faststart ; `recadrer`, `flou` (fond flouté), `bandes`, `auto` ; découpe possible |
| `montage_decouper` | un passage, taille inchangée (ré-encodé, précis) |
| `montage_assembler` | plans vidéo ou image bout à bout, au même `format` ; durée exacte par plan (`duree` en s ou `images`), cadence commune (`dureePlan`, `imagesParPlan`), coupes à l'image près ; coupe franche par défaut, fondus `xfade` en option ; `mouvement` (Ken Burns : zoom_avant, zoom_arriere, gauche, droite, haut, bas) ; musique ou voix, `dureeSurMusique` allonge le dernier plan jusqu'à la fin de la piste (sinon avertissement) |
| `montage_diaporama` | images (PNG d'un carrousel) → vidéo au `format` voulu, durée par image (s ou images), coupe franche ou fondus, `mouvement`, piste audio |
| `montage_texte` | accroches (haut, centre, bas ou `y`) et sous-titres (SRT ou segments), contour ou boîte façon TikTok, dans la zone sûre du cas `zone` ; prévient si un texte reste moins de 0,25 s par mot (2,5 s au moins) ou s'il tombe sur les sous-titres ; rend `<sortie>-controle.jpg` (une image par texte, zones tracées) si un Chromium est là (`controle: false` pour s'en passer) ; tout format de vidéo (repère de 1080 de large) ; lignes vides gardées ; polices du plugin fournies d'office (TikTok Sans, Archivo, Lora, Caveat), `dossierPolices` lu comme un média |
| `montage_couverture` | une image (jpg/png) à l'instant donné, en option mise à un format (`orientation`) |
| `modele_decortiquer` | (`src/creation/analyse.ts`) une vidéo modèle (fichier lisible, ou URL TikTok si yt-dlp est installé, téléchargée pour l'analyse locale seulement) : durée, format, son, coupes (filtre `scene`), plans et durée d'un plan, planche de N images (renvoyée), transcription horodatée si un Whisper est déjà installé (whisper, whisper-ctranslate2 / faster-whisper, whisper.cpp ; `VIRALDAR_WHISPER`, `VIRALDAR_WHISPER_MODELE`), une à la fois |
| `montage_comparaison` | modèle à côté de nous, vidéo ou carrousel : planche avec la lecture (angle, série, déclencheur, variables, place du produit) sous notre ligne, vidéo côte à côte (son au choix), cadence des deux ; `revue` range le lot du jour dans `revue/<jour>/` |
| `revue_ouvrir` | ouvre la revue du lot : dans la conversation (Claude Desktop), ta visionneuse (imv, feh, Aperçu…), ton lecteur (mpv, VLC…) ou, en dernier recours, ton navigateur ; tes retours se donnent dans la conversation ; réglages « visionneuse » et « lecteur » pour imposer les tiens |
| `remotion_detecter` | trouve le projet Remotion de l'utilisateur, sinon dit à l'agent de **lui demander** ; dit si le navigateur de Remotion (Chrome Headless Shell, ≈ 100 Mo) est déjà là |
| `remotion_modeles` | décrit nos compositions types, les copie dans `<projet>/src/viraldar/` |
| `remotion_rendre` | `remotion render` dans son projet, props JSON, `format` passé en prop ; les fichiers locaux cités sont copiés dans `public/viraldar-medias/` ; rien n'est lancé tant que le navigateur manque, sauf `telechargerNavigateur: true` |

**Zones sûres** : celles de `modeles/zones-sures.json` (voir plus bas), cas `description` par défaut ; centrage sur
l'axe de la zone. Les compositions Remotion les lisent aussi : `remotion_modeles` écrit
`<projet>/src/viraldar/zones-sures.ts` à chaque appel, et chaque composition prend une prop `zone`.

**Remotion** : ni fourni ni installé ici (licence payante au-delà de 3 personnes : c'est à l'utilisateur).
`VIRALDAR_REMOTION` peut donner le chemin de son projet. Les compositions types (`modeles/montage/remotion/`) :
`ViraldarTexteSurVideo` (textes animés sur vidéo, image ou fond), `ViraldarListeDefile` (titre et liste qui
défile), `ViraldarCitation` (citation mot à mot, puis l'auteur) ; taille tirée de la prop `format` (9:16 1080×1920 par défaut), dessin dans un repère de 1080 de large, 30 i/s, durée tirée des props
(`props-exemples.json`). Vérifiées avec Remotion 4.0.542. Le CLI est lancé par `node` (pas de `npx`, pas de shell).

Limites : les emoji ne sont pas rendus par libass (ils le sont par Remotion) ; libass ne rend que la graisse par défaut des polices variables fournies (TikTok Sans Light, Archivo SemiBold, Lora, Caveat) ; la transcription demande un Whisper
déjà installé (sinon les sous-titres viennent d'un SRT ou de segments fournis par l'agent).

## Zones sûres et formats

Un seul fichier, `modeles/zones-sures.json`, lu par `src/creation/zones.ts` (carrousels, montage, aperçu) et copié dans
le projet Remotion. Les zones sont en fractions de l'écran 9:16, par cas, chacune avec sa source et sa date ; elles
viennent de relevés sur de vrais téléphones (oct. 2026), pas de guides :

| cas | quand | texte entre (sur 1080×1920) | à éviter |
|---|---|---|---|
| `description` (défaut) | post avec légende, carrousel ou vidéo | x 86–907, y 403–1382 | avatars « aimé par » : x < 173 entre y 864 et 1325 |
| `sans_description` | carrousel sans légende | x 76–929, y 384–1536 | — |
| `pub` | publicité in-feed / Spark | x 60–1020, y 248–1233 | colonne de la pub : x > 768 sous y 822 |

Mécanisme mesuré : TikTok met l'image à la largeur de l'écran et la centre en hauteur ; avec une légende, entre la barre
d'état et le panneau de description (une image 9:16 y perd son haut et son bas). `zonePour(l, h, cas)` reporte une zone
sur n'importe quelle taille d'image ; `verifier(boites, zone)` dit ce qui en sort. On ne change une valeur qu'avec un
nouveau relevé, en gardant le pire.

`src/creation/apercu.ts` (navigateur et planche contact) est partagé par `carrousel_apercu` et la planche de contrôle
de `montage_texte`.

## Carrousels

Module `src/creation/carrousel.ts`, modèles dans `modeles/carrousel/`. Le texte et les choix créatifs viennent de
l'agent de l'utilisateur ; l'outil **rend** : un JSON décrit les diapositives, un Chromium headless (playwright-core)
en fait une image par diapositive dans `<dossier de travail>/carrousels/<nom>/` (`01.png`, `02.png`…, plus
`carrousel.json`, l'entrée, pour retoucher et relancer).

| outil | ce qu'il fait |
|---|---|
| `carrousel_modeles` | les modèles : à quoi chacun sert, les champs qu'il lit, son thème, un exemple de JSON complet |
| `carrousel_rendre` | rend le carrousel ; renvoie les chemins et des avertissements (texte coupé ou trop réduit, image introuvable) |
| `carrousel_apercu` | planche contact de toutes les diapositives en une image (renvoyée à l'agent, gardée dans `apercu.jpg`), zones couvertes par TikTok en rouge |

**Modèles** : `citation` (phrase sur photo floutée ou fond uni, Lora italique), `liste` (« X choses que… », couverture
puis un grand numéro par diapositive), `notes` (app de notes, ou carnet manuscrit avec `variante: "papier"`),
`contraste` (mythe / réalité, avant / après, deux moitiés empilées), `ecran` (capture d'app, ou interface dessinée :
cartes à cocher, bulle), `revelation` (accroche et tension, la réponse sur la dernière diapositive), `natif` (le texte
de l'éditeur de TikTok sur une photo plein cadre nette : `variante` `bandeau` — un pavé blanc par ligne —, `contour` ou
`bandeau_noir` ; l'auteur en étiquette rouge, `numero` en pastille, `position` haut / centre / bas ; réglages relevés
sur l'éditeur : TikTok Sans 560, 54-60 px, interligne 1,22-1,32).

**Format JSON** (le détail et un exemple par modèle : `carrousel_modeles`) :

```json
{
  "nom": "5-habitudes-anxiete", "modele": "liste", "format": "4:5", "sortie": "png",
  "signature": "@moncompte", "numerotation": true,
  "theme": { "fond": "#F3EEE6", "texte": "#1A1A1A", "accent": "#E4572E", "police_titre": "archivo" },
  "diapositives": [
    { "etiquette": "santé mentale", "titre": "5 habitudes qui calment l'anxiété" },
    { "titre": "Écrire ce qui tourne en boucle", "texte": "Sur papier, pas dans ta tête. **5 lignes** suffisent." },
    { "numero": false, "titre": "Enregistre pour la prochaine fois 🤍" }
  ]
}
```

Champs d'une diapositive : `etiquette`, `titre`, `texte`, `liste` (`[ ]` / `[x]` = cases, `*` = carte en vedette),
`citation`, `auteur`, `date`, `numero`, `image` (chemin local ou URL), `image_large`, `avant` / `apres`
(`{ etiquette, texte, image, note }`), `note`, `fond`, `position` (natif). Dans les textes : `**gras**`, `==surligné==`,
`\n`. Polices : `archivo`, `lora`, `caveat`, `tiktok` (TikTok Sans). `theme.etalonnage` (`sombre`, `chaud`, `froid`,
`noir_et_blanc`, `sepia`, `doux`) : un traitement commun à toutes les photos, pour qu'elles fassent série.
Apostrophes courbes et espaces fines insécables du français posées d'office.

- **Formats** : `9:16` (1080×1920, plein écran, par défaut), `3:4` (1080×1440, presque entier sous une légende),
  `4:5` (1080×1350, toujours entier), et pour garder l'orientation d'un modèle `1:1`, `4:3` (1080×810), `16:9` (1080×608), `2.35:1` (1080×460). TikTok prend 1 à 35 images par post photo (limite de l'API Content Posting), d'où
  35 diapositives au plus.
- **Sortie** : PNG par défaut ; `"sortie": "jpeg"` pour un envoi en brouillon par l'API, qui n'accepte que JPEG et
  WebP (1080p, 20 Mo par image). Aucune métadonnée : PNG sans bloc texte ni EXIF, JPEG avec le seul profil sRGB.
- **Zones sûres** : `"zone"` = `description` (défaut), `sans_description` ou `pub`, reportée sur le format (l'image
  s'affiche à la largeur de l'écran, centrée en hauteur). Le texte est posé dedans (il rétrécit jusqu'à 55 % s'il
  déborde), puis **chaque ligne rendue est vérifiée** contre la zone et ses parties à éviter : l'outil prévient
  (`zone_verifiee`), comme sous 36 px (≈ 13 pt sur un téléphone) ou si le texte reste coupé. `carrousel_apercu` trace
  la zone (rouge : recouvert par TikTok, vert : zone du texte) sur des images de toute taille, y compris une image
  tirée d'une vidéo.
- **Rien du réseau au rendu** : polices (Archivo, Lora, Caveat, OFL, dans `modeles/carrousel/polices/`) et images
  embarquées dans la page, toute requête de la page coupée. Une image donnée par URL est téléchargée par le MCP.
- **Navigateur** : `VIRALDAR_CHROMIUM` (ou `CHROME_PATH`), sinon Chrome, Chromium, Edge ou Brave aux emplacements
  habituels de Linux, macOS et Windows, sinon le Chromium de Playwright. S'il n'y en a aucun, l'outil dit d'installer
  Google Chrome ou de lancer `npx playwright install chromium`.

Limites : pas d'autre police que les quatre embarquées (les emoji viennent de la police emoji du système) ; le texte
de droite à gauche n'est pas soigné ; une capture d'écran plus haute que le cadre est rognée par le bas ; un
navigateur est lancé à chaque appel (~1 s par diapositive).

## Le skill de création

`skills/viraldar-creation/SKILL.md` : la méthode que suit l'agent de l'utilisateur, de la fiche produit à l'itération (base viraldar →
formats prouvés → brief → production → brouillon → mesure). Ses références, chargées à l'étape qui les demande :
`lire-les-stats`, `decortiquer`, `accroches`, `formats`, `brief`, `production` (écrire un carrousel, choisir format et
zone sûre, rendre, contrôler, varier et apprendre : le process rodé en production, avec ses chiffres et leur n),
`calendrier`, `sources`. Les noms d'outils y sont ceux du code.
