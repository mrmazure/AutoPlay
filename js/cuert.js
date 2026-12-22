/**
 * cuert.js — Points de mix depuis la base communautaire CueRT.
 * Doc de l'API : https://cuert.radiotools.be/developpeurs/
 *
 * Les appels partent du navigateur de l'utilisateur : le quota (60 requêtes par
 * minute et par IP) est donc propre à chacun. L'audio n'est jamais envoyé, seuls
 * l'artiste, le titre, l'ISRC et la durée le sont.
 *
 *  - Cuert.surveiller(items) : à chaque rendu de la file.
 *  - Cuert.auDemarrage(file) : quand un titre passe à l'antenne (prioritaire).
 *
 * Les titres sont demandés un par un, dans l'ordre de la file, avec CADENCE_MS
 * entre deux appels. Pour un dossier, seul le titre tiré est demandé.
 *
 * Résultat, posé sur l'objet fichier :
 *   file._cuert = { intro, refrain, outro, next, suggestion } en secondes DANS le
 *                 fichier (null = point inconnu), ou null si absent de la base ;
 *   file._mix   = points appliqués, sauf ceux réglés à la main (introPerso /
 *                 nextPerso), qui restent prioritaires.
 * Chaque changement émet l'événement « cuertupdated » { file }.
 * Un échec (hors-ligne, quota, fichier illisible) ne bloque jamais la lecture et
 * n'est jamais pris pour une absence de la base : le titre est redemandé plus tard.
 */

import { getDecodeCtx } from "./waveform.js";
import { lireTags, lireNomFichier } from "./tags.js";

const API = "https://cuert.radiotools.be/api/v1/";
const CADENCE_MS = 1500;           // entre deux appels (quota : 60 par minute)
const TOLERANCE_MS = 3000;         // écart de durée admis, comme l'API
const FIN_COUPEE_MS = 20000;       // les titres « suggestion » sont chronométrés sans leur toute fin
const SILENCE_MAX_MS = 30000;      // silence (début + fin) au-delà duquel c'est une autre version
const FRAIS_MS = 10 * 60e3;        // âge maximal des points en tête de file et à l'antenne
const REESSAI_MS = [5e3, 15e3, 60e3, 10 * 60e3]; // attentes successives après un échec
const DELAI_MS = 10e3;
const POINTS = ["intro", "refrain", "outro", "next"];

// ── Mesures sur le fichier ──────────────────────────────────────────────────

function duree(file) {
    if (file._dur && isFinite(file._dur)) return Promise.resolve(file._dur);
    return new Promise(res => {
        const au = new Audio();
        const url = URL.createObjectURL(file);
        const fin = d => {
            clearTimeout(secours);
            au.onloadedmetadata = au.onerror = null;
            au.removeAttribute("src"); au.load(); // libère le lecteur (nombre limité par page)
            URL.revokeObjectURL(url);
            res(d);
        };
        const secours = setTimeout(() => fin(0), 15e3); // ne jamais bloquer les autres titres
        au.preload = "metadata";
        au.onloadedmetadata = () => {
            if (isFinite(au.duration)) file._dur = au.duration;
            fin(isFinite(au.duration) ? au.duration : 0);
        };
        au.onerror = () => fin(0);
        au.src = url;
    });
}

const SEUIL = 10 ** (-45 / 20);

// Ancre CueRT : premier son réel, en ms (algorithme de la doc de l'API).
function ancreMs(canaux, frequence) {
    const tranche = Math.round(frequence / 1000), longueur = canaux[0].length;
    const sonore = (a, b) => canaux.some(c => {
        for (let i = a; i < b; i++) if (Math.abs(c[i]) > SEUIL) return true;
        return false;
    });
    for (let i = 0; i < longueur; i++) {
        if (!canaux.some(c => Math.abs(c[i]) > SEUIL)) continue;
        let confirmees = 0;
        for (let k = 0; k < 20 && i + (k + 1) * tranche <= longueur; k++) {
            if (sonore(i + k * tranche, i + (k + 1) * tranche)) confirmees++;
        }
        if (confirmees >= 10) return i / frequence * 1000;
        i += tranche - 1; // faux départ : on reprend 1 ms plus loin
    }
    return null;
}

const canauxDe = buf => Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
const decoder = async blob => getDecodeCtx().decodeAudioData(await blob.arrayBuffer());

// Décodage complet (coûteux) : ancre + durée réelle du son. Mémorisé si réussi.
async function mesurerSon(file) {
    if (file._sonMs != null) return;
    const buf = await decoder(file);
    const canaux = canauxDe(buf);
    file._ancreMs = ancreMs(canaux, buf.sampleRate) ?? 0;
    let fin = buf.length - 1;
    while (fin > 0 && !canaux.some(c => Math.abs(c[fin]) > SEUIL)) fin--;
    file._sonMs = fin / buf.sampleRate * 1000 - file._ancreMs;
}

// L'ancre est au début : le premier Mo d'audio suffit presque toujours.
async function mesurerAncre(file, debutAudio) {
    if (file._ancreMs != null) return;
    try {
        // En mp3 on saute les tags ; ailleurs l'en-tête du fichier est nécessaire.
        const mp3 = /\.mp3$/i.test(file.name);
        const buf = await decoder(file.slice(mp3 ? debutAudio : 0, debutAudio + 1024 * 1024));
        file._ancreMs = ancreMs(canauxDe(buf), buf.sampleRate);
    } catch (_) { /* format non décodable en partie */ }
    if (file._ancreMs == null) await mesurerSon(file);
}

// ── Choix du morceau ────────────────────────────────────────────────────────

const mots = s => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .split(/[^\p{L}\p{N}]+/u).filter(m => m && !/^(the|les?|la|and|et|feat|ft|dj)$/.test(m));

// « titre_duree » ignore l'artiste : on vérifie ici qu'il correspond, pour ne pas
// appliquer à l'antenne les points d'un homonyme.
function memeArtiste(a, b) {
    const ma = mots(a);
    return mots(b).some(m => ma.includes(m));
}

async function dureeCompatible(file, morceau) {
    const ecart = file._dur * 1000 - morceau.duree_ms;
    if (Math.abs(ecart) <= TOLERANCE_MS) return true;
    if (ecart < 0 || ecart > SILENCE_MAX_MS) return false;
    if (morceau.source === "suggestion" && ecart <= FIN_COUPEE_MS) return true;
    // Fichier plus long : même version avec du silence autour, ou autre version ?
    await mesurerSon(file);
    return Math.abs(file._sonMs - morceau.duree_ms) <= TOLERANCE_MS;
}

async function choisir(file, element, resultat) {
    const candidats = [];
    if (resultat.morceau) candidats.push({ m: resultat.morceau, sur: resultat.methode !== "titre_duree" });
    (resultat.autres || []).forEach(m => candidats.push({ m, sur: false }));
    for (const { m, sur } of candidats) {
        if (!sur && !memeArtiste(element.artiste || "", m.artiste)) continue;
        if (await dureeCompatible(file, m)) return m;
    }
    return null;
}

// ── Recherche libre (secours) ───────────────────────────────────────────────
// « correspondance » exige le même artiste à la lettre près : « ACDC » n'y trouve
// pas « AC DC », ni « Alex Germys » « Alex Germys & KLIL ». On compare donc ici.

const titreNu = t => t.replace(/[([].*?[)\]]/g, " ").replace(/\s(feat|ft)\b.*$/i, "");
const sansAnnee = t => t.replace(/(\S)\s+(19|20)\d\d\s*$/, "$1"); // « Darkside 2018 »
const colle = t => mots(t).join("");
const versionDe = t => (t.match(/\b(live|remix|acoustic|acoustique|karaoke|instrumental|cover)\b/i)?.[1] || "").toLowerCase();

function artisteProche(a, b) {
    const ma = mots(a), mb = mots(b), ca = ma.join(""), cb = mb.join("");
    if (!ca || !cb) return false;
    return ca === cb || ma.every(m => mb.includes(m)) || mb.every(m => ma.includes(m));
}

async function rechercher(file, { artiste, titre }) {
    const nu = titreNu(titre), court = sansAnnee(nu);
    const q = mots(court).join(" ");
    if (!artiste || q.length < 2) return null;
    let rep = await interroger("recherche", { q: q.slice(0, 200) });
    if (rep.total > rep.par_page) { // titre trop courant : on précise l'artiste
        rep = await interroger("recherche", { q: (mots(artiste).join(" ") + " " + q).slice(0, 200) });
    }
    const ecart = m => Math.abs(file._dur * 1000 - m.duree_ms);
    const candidats = (rep.resultats || []).filter(m =>
        [colle(nu), colle(court)].includes(colle(titreNu(m.titre)))
        && versionDe(titre) === versionDe(m.titre + " " + (m.version || ""))
        && artisteProche(artiste, m.artiste)).sort((a, b) => ecart(a) - ecart(b));
    for (const m of candidats) if (await dureeCompatible(file, m)) return m;
    return null;
}

// ── Requête ─────────────────────────────────────────────────────────────────

// Recherches possibles pour un fichier : d'après ses tags, puis d'après son nom.
async function elementsDe(file) {
    const d = await duree(file);
    if (!d) throw new Error("durée illisible");
    const tags = file._tags ||= await lireTags(file);
    const duree_ms = Math.round(d * 1000);
    const elements = [];
    const isrc = tags.isrc.replace(/[\s-]/g, "").toUpperCase();
    if (tags.titre) {
        const el = { artiste: tags.artiste.slice(0, 255), titre: tags.titre.slice(0, 255), duree_ms };
        if (/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc)) el.isrc = isrc;
        elements.push(el);
    }
    const nom = lireNomFichier(file.name);
    if (nom) {
        const el = { artiste: nom.artiste.slice(0, 255), titre: nom.titre.slice(0, 255), duree_ms };
        const cle = e => mots(e.artiste + " " + e.titre).join(" ");
        if (!elements.length || cle(elements[0]) !== cle(el)) elements.push(el);
    }
    return elements;
}

const pause = ms => new Promise(res => setTimeout(res, ms));
let dernierAppel = 0;

async function interroger(adresse, parametres) {
    await pause(Math.max(0, dernierAppel + CADENCE_MS - Date.now()));
    dernierAppel = Date.now();
    try {
        const rep = await fetch(API + adresse + "?" + new URLSearchParams(parametres), { signal: AbortSignal.timeout(DELAI_MS) });
        if (rep.status === 400) return {}; // recherche refusée telle quelle : inutile d'insister
        if (!rep.ok) {
            const err = new Error("HTTP " + rep.status);
            err.attente = (+rep.headers.get("Retry-After") || 0) * 1000;
            throw err;
        }
        const json = await rep.json();
        if (!json.ok) throw new Error(json.erreur?.code);
        return json.donnees;
    } catch (err) {
        err.service = true; // panne du service, et non du fichier
        throw err;
    }
}

function appliquer(file, morceau) {
    file._cuertLe = Date.now();
    const avant = JSON.stringify(file._cuert || null);
    if (!morceau) {
        file._cuert = null;
    } else {
        const cue = { suggestion: morceau.source === "suggestion" };
        for (const nom of POINTS) {
            const p = morceau.points?.[nom];
            const s = p ? (file._ancreMs + p.position_ms) / 1000 : null;
            cue[nom] = s != null && s >= 0 && s <= file._dur ? s : null;
        }
        file._cuert = cue;
        const mix = file._mix ||= { intro: null, next: null };
        if (cue.intro != null && !mix.introPerso) mix.intro = cue.intro;
        if (cue.next != null && !mix.nextPerso) mix.next = cue.next;
    }
    if (JSON.stringify(file._cuert) !== avant) {
        document.dispatchEvent(new CustomEvent("cuertupdated", { detail: { file } }));
    }
}

async function traiter(file) {
    let morceau = null;
    const elements = await elementsDe(file);
    for (const element of elements) {
        morceau = await choisir(file, element, await interroger("correspondance", element));
        if (morceau) break;
    }
    for (const element of elements) {
        if (morceau) break;
        morceau = await rechercher(file, element);
    }
    if (morceau) await mesurerAncre(file, file._tags.debutAudio);
    appliquer(file, morceau);
}

// ── File de vérification ────────────────────────────────────────────────────

let titres = [];    // fichiers de la playlist, dans l'ordre
let antenne = null; // titre en cours de lecture
let enCours = false, minuterie = null, pauseJusqua = 0, echecs = 0;

const age = file => Date.now() - (file._cuertLe || 0);
const attenteApres = n => REESSAI_MS[Math.min(n, REESSAI_MS.length) - 1];

// Titres à demander : jamais vérifiés, ou points trop vieux pour l'antenne et le suivant.
function aVerifier() {
    return [...new Set([antenne, ...titres])].filter(f => f instanceof Blob
        && (!f._cuertLe || ((f === antenne || f === titres[0]) && age(f) > FRAIS_MS)));
}

function planifier() {
    clearTimeout(minuterie);
    const files = aVerifier();
    if (enCours || !files.length) return;
    const pret = Math.min(...files.map(f => f._cuertApres || 0));
    minuterie = setTimeout(verifierSuivant, Math.max(150, pret - Date.now(), pauseJusqua - Date.now()));
}

async function verifierSuivant() {
    const file = aVerifier().find(f => (f._cuertApres || 0) <= Date.now());
    if (file) {
        enCours = true;
        try {
            await traiter(file);
            echecs = file._cuertEchecs = 0;
        } catch (err) {
            // Service en panne : tout attend. Fichier en cause : lui seul attend.
            let attente;
            if (err.service) {
                attente = err.attente || attenteApres(Math.min(++echecs, 3));
                pauseJusqua = Date.now() + attente;
            } else {
                attente = attenteApres(file._cuertEchecs = (file._cuertEchecs || 0) + 1);
                file._cuertApres = Date.now() + attente;
            }
            console.warn(`CueRT : ${file.name} (${err.message}), nouvel essai dans ${Math.round(attente / 1000)} s`);
        }
        enCours = false;
    }
    planifier();
}

// Fichier réellement jouable derrière un élément de la file (null : flux, à recharger).
const fichierDe = item => {
    const f = item?._isFolder ? item._picked : item;
    return f instanceof Blob ? f : null;
};

export const Cuert = {
    surveiller(items) {
        titres = items.map(fichierDe).filter(Boolean);
        planifier();
    },
    auDemarrage(file) {
        antenne = file;
        planifier();
    },
    // Icône ✓ de la playlist (null si le titre n'est pas dans la base).
    badge(item) {
        const cue = fichierDe(item)?._cuert;
        if (!cue) return null;
        const el = document.createElement("span");
        el.className = "cuert-badge";
        el.textContent = "✓";
        const connus = POINTS.filter(p => cue[p] != null).join(", ");
        el.title = `CueRT : ${connus || "aucun point utilisable"}${cue.suggestion ? " (à la seconde près)" : ""}`;
        return el;
    }
};
