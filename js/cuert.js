/**
 * cuert.js — Points de mix depuis la base communautaire CueRT.
 * Doc de l'API : https://cuert.radiotools.be/developpeurs/
 *
 * Les appels partent du navigateur de l'utilisateur : le quota (60 requêtes par
 * minute et par IP) est donc propre à chacun. L'audio n'est jamais envoyé, seuls
 * l'artiste, le titre, l'ISRC et la durée le sont.
 *
 *  - Cuert.surveiller(items) : à chaque rendu de la file. Interroge les titres
 *    encore inconnus (par lots) et rafraîchit celui qui passe en tête de file.
 *    Les requêtes sont comptées : l'hébergeur de CueRT bloque vite les appels
 *    répétés. Chaque lot est donc complété avec d'autres titres des dossiers,
 *    pour que les prochains tirages aléatoires aient déjà leurs points.
 *  - Cuert.auDemarrage(file) : quand un titre passe à l'antenne.
 *
 * Résultat, posé sur l'objet fichier :
 *   file._cuert = { intro, refrain, outro, next, suggestion } en secondes DANS le
 *                 fichier (null = point inconnu), ou null si absent de la base ;
 *   file._mix   = points appliqués, sauf ceux réglés à la main (introPerso /
 *                 nextPerso), qui restent prioritaires.
 * Chaque changement émet l'événement « cuertupdated » { file }.
 * Un échec (hors-ligne, quota) ne bloque jamais la lecture : on réessaie plus tard.
 */

import { getDecodeCtx } from "./waveform.js";
import { lireTags, lireNomFichier } from "./tags.js";

const API = "https://cuert.radiotools.be/api/v1/correspondance";
const LOT = 25;                    // fichiers par requête (2 éléments max chacun, 50 permis)
const TOLERANCE_MS = 3000;         // écart de durée admis, comme l'API
const SILENCE_MAX_MS = 30000;      // silence (début + fin) au-delà duquel c'est une autre version
const FRAIS_MS = 10 * 60e3;        // âge maximal des points en tête de file et à l'antenne
const REESSAI_MS = [5e3, 15e3, 60e3]; // attentes successives après un échec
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

// Décodage complet (coûteux) : ancre + durée réelle du son. Mémorisé.
async function mesurerSon(file) {
    if (file._sonMs != null) return;
    try {
        const buf = await decoder(file);
        const canaux = canauxDe(buf);
        file._ancreMs = ancreMs(canaux, buf.sampleRate) ?? 0;
        let fin = buf.length - 1;
        while (fin > 0 && !canaux.some(c => Math.abs(c[fin]) > SEUIL)) fin--;
        file._sonMs = fin / buf.sampleRate * 1000 - file._ancreMs;
    } catch (_) {
        file._ancreMs ??= 0;
        file._sonMs = 0;
    }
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
    // Fichier plus long : même version avec du silence autour, ou autre version ?
    await mesurerSon(file);
    return Math.abs(file._sonMs - morceau.duree_ms) <= TOLERANCE_MS;
}

async function choisir(file, reponses) {
    for (const { element, resultat } of reponses) {
        if (!resultat) continue;
        const candidats = [];
        if (resultat.morceau) candidats.push({ m: resultat.morceau, sur: resultat.methode !== "titre_duree" });
        (resultat.autres || []).forEach(m => candidats.push({ m, sur: false }));
        for (const { m, sur } of candidats) {
            if (!sur && !memeArtiste(element.artiste || "", m.artiste)) continue;
            if (await dureeCompatible(file, m)) return m;
        }
    }
    return null;
}

// ── Requête ─────────────────────────────────────────────────────────────────

async function elementsDe(file) {
    const d = await duree(file);
    if (!d) return [];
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

async function interroger(elements) {
    const rep = await fetch(API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ elements }),
        signal: AbortSignal.timeout(DELAI_MS)
    });
    if (!rep.ok) {
        const err = new Error("CueRT HTTP " + rep.status);
        err.attente = (+rep.headers.get("Retry-After") || 0) * 1000;
        // Requête refusée telle quelle : inutile de la renvoyer à l'identique.
        err.definitif = [400, 413, 415].includes(rep.status);
        throw err;
    }
    const json = await rep.json();
    if (!json.ok) throw new Error("CueRT " + json.erreur?.code);
    return json.donnees.resultats;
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

async function traiter(files) {
    const parFichier = await Promise.all(files.map(async file => ({ file, elements: await elementsDe(file) })));
    const envoi = [];
    parFichier.forEach(({ elements }) => elements.forEach(el => { el.ref = "p" + envoi.length; envoi.push(el); }));
    let resultats = {};
    if (envoi.length) {
        try {
            resultats = await interroger(envoi);
        } catch (err) {
            if (!err.definitif) throw err;
            console.warn(err.message);
        }
    }
    // L'un après l'autre : le décodage audio est gourmand en mémoire.
    for (const { file, elements } of parFichier) {
        const morceau = await choisir(file, elements.map(element => ({ element, resultat: resultats[element.ref] })));
        if (morceau) await mesurerAncre(file, file._tags.debutAudio);
        appliquer(file, morceau);
    }
}

// ── File de vérification ────────────────────────────────────────────────────

const enAttente = new Set();
let enCours = false, minuterie = null, pauseJusqua = 0, echecs = 0;
let antenne = null; // titre en cours de lecture
let reserve = [];   // autres titres des dossiers en file, pour compléter les lots

function noterEchec(err) {
    const attente = err.attente || REESSAI_MS[Math.min(echecs++, REESSAI_MS.length - 1)];
    pauseJusqua = Date.now() + attente;
    console.warn(`CueRT indisponible (${err.message}), nouvel essai dans ${Math.round(attente / 1000)} s`);
}

function planifier(delai) {
    if (minuterie || enCours) return;
    minuterie = setTimeout(vider, Math.max(delai, pauseJusqua - Date.now()));
}

async function vider() {
    minuterie = null;
    enCours = true;
    const lot = [...enAttente].slice(0, LOT);
    for (const f of reserve) {
        if (!lot.length || lot.length >= LOT) break;
        if (!f._cuertLe && !lot.includes(f)) lot.push(f);
    }
    try {
        await traiter(lot);
        lot.forEach(f => enAttente.delete(f));
        echecs = 0;
    } catch (err) {
        noterEchec(err);
    }
    enCours = false;
    if (enAttente.size) planifier(200);
}

const age = file => Date.now() - (file._cuertLe || 0);
// Fichier réellement jouable derrière un élément de la file (null : flux, à recharger).
const fichierDe = item => {
    const f = item?._isFolder ? item._picked : item;
    return f instanceof Blob ? f : null;
};

export const Cuert = {
    surveiller(items) {
        const presents = new Set(items.map(fichierDe).filter(Boolean));
        // Un titre retiré de la file avant d'avoir été vérifié n'est plus à chercher.
        if (!enCours) enAttente.forEach(f => { if (!presents.has(f) && f !== antenne) enAttente.delete(f); });
        reserve = items.flatMap(it => it._isFolder ? it._files : []);
        const suivant = fichierDe(items[0]);
        presents.forEach(f => {
            if (!f._cuertLe || (f === suivant && age(f) > FRAIS_MS)) enAttente.add(f);
        });
        if (enAttente.size) planifier(150);
    },
    // À l'antenne : prioritaire, sans attendre le tour des autres titres.
    async auDemarrage(file) {
        antenne = file;
        if (!(file instanceof Blob) || age(file) < FRAIS_MS) return;
        if (Date.now() >= pauseJusqua) {
            enAttente.delete(file); // évite de le demander deux fois
            try {
                return await traiter([file]);
            } catch (err) {
                noterEchec(err);
            }
        }
        // Service indisponible : réessayé avec les autres, s'il est encore à l'antenne.
        if (file === antenne) enAttente.add(file);
        if (enAttente.size) planifier(200);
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
