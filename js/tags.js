/**
 * tags.js — Lecture légère des tags (artiste, titre, ISRC) d'un fichier audio.
 *
 * Seuls les en-têtes sont lus (file.slice), jamais le fichier entier.
 * Formats : ID3v2 / ID3v1 (mp3), Vorbis Comment (flac, ogg), iTunes (m4a).
 * Renvoie { artiste, titre, isrc, debutAudio } ; debutAudio = octet où finissent
 * les tags de tête (une pochette peut peser plusieurs Mo).
 */

const octets = async (file, debut, fin) => new Uint8Array(await file.slice(debut, fin).arrayBuffer());
const ascii = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n));
const u32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const u32le = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const synchsafe = (b, i) => (b[i] << 21) | (b[i + 1] << 14) | (b[i + 2] << 7) | b[i + 3];
const utf8 = b => new TextDecoder("utf-8").decode(b);

const TAGS_MAX = 16 * 1024 * 1024; // garde-fou : au-delà, tag considéré corrompu

// ── ID3 (mp3) ───────────────────────────────────────────────────────────────

function texteId3(b) {
    const enc = b[0], corps = b.subarray(1);
    let label = "windows-1252";
    if (enc === 1) label = corps[0] === 0xfe && corps[1] === 0xff ? "utf-16be" : "utf-16le";
    else if (enc === 2) label = "utf-16be";
    else if (enc === 3) label = "utf-8";
    // Plusieurs valeurs possibles, séparées par un caractère nul : on garde la 1re.
    return new TextDecoder(label).decode(corps).split("\0")[0].trim();
}

async function lireId3v2(file, tete) {
    const version = tete[3];
    const taille = synchsafe(tete, 6);
    const debutAudio = 10 + taille;
    const res = { debutAudio };
    if (taille > TAGS_MAX) return res;
    const b = await octets(file, 10, debutAudio);
    const v2 = version === 2;
    const entete = v2 ? 6 : 10;
    const champs = v2
        ? { TP1: "artiste", TT2: "titre", TRC: "isrc" }
        : { TPE1: "artiste", TIT2: "titre", TSRC: "isrc" };
    let i = 0;
    if (tete[5] & 0x40 && !v2) i = version === 4 ? synchsafe(b, 0) : u32(b, 0) + 4; // en-tête étendu
    while (i + entete <= b.length && b[i] !== 0) {
        const id = ascii(b, i, v2 ? 3 : 4);
        const n = v2 ? (b[i + 3] << 16) | (b[i + 4] << 8) | b[i + 5]
            : version === 4 ? synchsafe(b, i + 4) : u32(b, i + 4);
        const debut = i + entete;
        if (n <= 0 || debut + n > b.length) break;
        if (champs[id]) {
            // v2.4 : indicateur de longueur (4 octets) éventuel avant le contenu
            const saut = version === 4 && b[i + 9] & 0x01 ? 4 : 0;
            res[champs[id]] = texteId3(b.subarray(debut + saut, debut + n));
        }
        i = debut + n;
    }
    return res;
}

async function lireId3v1(file) {
    if (file.size < 128) return {};
    const b = await octets(file, file.size - 128, file.size);
    if (ascii(b, 0, 3) !== "TAG") return {};
    const champ = (i, n) => new TextDecoder("windows-1252").decode(b.subarray(i, i + n)).split("\0")[0].trim();
    return { titre: champ(3, 30), artiste: champ(33, 30) };
}

// ── Vorbis Comment (flac, ogg) ──────────────────────────────────────────────

function lireVorbis(b, i) {
    const res = {};
    i += 4 + u32le(b, i); // nom de l'encodeur
    let nb = u32le(b, i); i += 4;
    while (nb-- > 0 && i + 4 <= b.length) {
        const n = u32le(b, i); i += 4;
        if (i + n > b.length) break;
        const egal = b.subarray(i, i + Math.min(n, 32)).indexOf(0x3d);
        if (egal > 0) {
            const cle = { ARTIST: "artiste", TITLE: "titre", ISRC: "isrc" }[ascii(b, i, egal).toUpperCase()];
            if (cle && !res[cle]) res[cle] = utf8(b.subarray(i + egal + 1, i + n)).trim();
        }
        i += n;
    }
    return res;
}

async function lireFlac(file) {
    let pos = 4, res = {};
    for (let k = 0; k < 64; k++) {
        const h = await octets(file, pos, pos + 4);
        if (h.length < 4) break;
        const n = (h[1] << 16) | (h[2] << 8) | h[3];
        if ((h[0] & 0x7f) === 4) res = lireVorbis(await octets(file, pos + 4, pos + 4 + n), 0);
        pos += 4 + n;
        if (h[0] & 0x80) break; // dernier bloc
    }
    return { ...res, debutAudio: pos };
}

async function lireOgg(file) {
    const b = await octets(file, 0, 65536);
    const brut = new TextDecoder("latin1").decode(b);
    let i = brut.indexOf("\x03vorbis");
    if (i >= 0) return lireVorbis(b, i + 7);
    i = brut.indexOf("OpusTags");
    return i >= 0 ? lireVorbis(b, i + 8) : {};
}

// ── Atomes MP4 (m4a) ────────────────────────────────────────────────────────

function* atomes(b, i, fin) {
    while (i + 8 <= fin) {
        const n = u32(b, i);
        if (n < 8 || i + n > fin) return;
        yield { type: ascii(b, i + 4, 4), debut: i + 8, fin: i + n };
        i += n;
    }
}

async function lireMp4(file) {
    let pos = 0;
    while (pos + 8 <= file.size) {
        const h = await octets(file, pos, pos + 16);
        let n = u32(h, 0);
        if (n === 1) n = u32(h, 8) * 2 ** 32 + u32(h, 12);
        else if (n === 0) n = file.size - pos;
        if (n < 8) break;
        if (ascii(h, 4, 4) === "moov") {
            if (n > TAGS_MAX) break;
            const b = await octets(file, pos, pos + n);
            const trouver = (zone, type) => zone && [...atomes(b, zone.debut, zone.fin)].find(a => a.type === type);
            const meta = trouver(trouver({ debut: 8, fin: b.length }, "udta"), "meta");
            const ilst = meta && trouver({ debut: meta.debut + 4, fin: meta.fin }, "ilst");
            const texte = type => {
                const data = trouver(trouver(ilst, type), "data");
                return data ? utf8(b.subarray(data.debut + 8, data.fin)).trim() : "";
            };
            return { artiste: texte("\xa9ART"), titre: texte("\xa9nam") };
        }
        pos += n;
    }
    return {};
}

// ── Entrées publiques ───────────────────────────────────────────────────────

export async function lireTags(file) {
    let res = {};
    try {
        const tete = await octets(file, 0, 12);
        if (ascii(tete, 0, 3) === "ID3") res = await lireId3v2(file, tete);
        else if (ascii(tete, 0, 4) === "fLaC") res = await lireFlac(file);
        else if (ascii(tete, 0, 4) === "OggS") res = await lireOgg(file);
        else if (ascii(tete, 4, 4) === "ftyp") res = await lireMp4(file);
        if (!res.titre) res = { ...res, ...(await lireId3v1(file)) };
    } catch (err) {
        console.warn("Tags illisibles", file.name, err);
    }
    return { artiste: res.artiste || "", titre: res.titre || "", isrc: res.isrc || "", debutAudio: res.debutAudio || 0 };
}

// « 01 - 1982 - Artiste - Titre.mp3 » → { artiste, titre } (n° et année facultatifs) ; null si le nom n'a pas cette forme.
export function lireNomFichier(nom) {
    const parts = nom.replace(/\.[^.]+$/, "").replace(/_/g, " ").split(/\s+(?:[-–—]\s+)+/).map(s => s.trim()).filter(Boolean);
    if (parts.length > 2 && /^\d{1,3}$/.test(parts[0])) parts.shift();
    if (parts.length > 2 && /^(19|20)\d\d$/.test(parts[0])) parts.shift();
    if (parts.length < 2) return null;
    const artiste = parts[0].replace(/^\d{1,3}\s*[.)]\s*/, "");
    return { artiste, titre: parts.slice(1).join(" - ") };
}
