/**
 * loudness.js — Normalisation audio : même niveau sonore entre les titres.
 *
 * Mesure le niveau perçu (LUFS, ITU-R BS.1770-4 / EBU R128, même calcul que
 * CartWall) et en déduit le gain qui amène chaque titre au même niveau.
 * Un titre faible n'est amplifié que jusqu'à CRETE_MAX_DB : jamais de saturation.
 */

const CIBLE_LUFS = -14;
const CRETE_MAX_DB = -1;
const BOOST_MAX_DB = 12; // au-delà, on remonterait surtout le souffle
const CLE = "volumeAuto";

let actif = localStorage.getItem(CLE) !== "0";

export const Loudness = {
    isActif: () => actif,
    setActif(v) { actif = v; localStorage.setItem(CLE, v ? "1" : "0"); },
    // Gain linéaire à appliquer (1 si désactivé, pas encore mesuré ou silencieux).
    gain(file) {
        if (!actif || !file || !isFinite(file._lufs ?? NaN)) return 1;
        const g = 10 ** ((CIBLE_LUFS - file._lufs) / 20);
        if (g <= 1) return g;
        return Math.max(1, Math.min(g, 10 ** (BOOST_MAX_DB / 20), 10 ** (CRETE_MAX_DB / 20) / file._crete));
    }
};

// Rend la main au navigateur (setTimeout serait ralenti en arrière-plan).
const respirer = () => new Promise(res => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); res(); };
    port2.postMessage(0);
});

export async function measureLoudness(buf) {
  const rate = buf.sampleRate;
  const nCh  = buf.numberOfChannels;

  // Coefficients du filtre K (formules de libebur128, valables à tout taux)
  let f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
  let K  = Math.tan(Math.PI * f0 / rate);
  const Vh = Math.pow(10, G / 20), Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const pb0 = (Vh + Vb * K / Q + K * K) / a0, pb1 = 2 * (K * K - Vh) / a0,
        pb2 = (Vh - Vb * K / Q + K * K) / a0;
  const pa1 = 2 * (K * K - 1) / a0, pa2 = (1 - K / Q + K * K) / a0;
  f0 = 38.13547087602444; Q = 0.5003270373238773;
  K  = Math.tan(Math.PI * f0 / rate);
  a0 = 1 + K / Q + K * K;
  const ra1 = 2 * (K * K - 1) / a0, ra2 = (1 - K / Q + K * K) / a0;

  // Pondération des canaux (5.1 : LFE exclu, surround +1.5 dB)
  const weights = Array.from({ length: nCh }, (_, c) =>
    nCh === 1 ? 2 // mono : diffusé sur les deux enceintes
      : nCh >= 6 ? (c === 3 ? 0 : c >= 4 ? 1.41 : 1) : 1);

  // Énergie filtrée par segments de 100 ms (un bloc = 4 segments)
  const seg   = Math.max(1, Math.round(rate * 0.1));
  const nSeg  = Math.ceil(buf.length / seg);
  const segE  = new Float64Array(nSeg); // somme pondérée des carrés
  let peak = 0;
  const pause = seg * 200; // rend la main toutes les 20 s de son

  for (let c = 0; c < nCh; c++) {
    const x = buf.getChannelData(c);
    const w = weights[c];
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0;
    for (let i = 0; i < x.length; i++) {
      if (i % pause === 0 && i) await respirer();
      const xi = x[i];
      const a = xi < 0 ? -xi : xi;
      if (a > peak) peak = a;
      if (!w) continue;
      // Étage 1 : high-shelf
      const y = pb0 * xi + pb1 * x1 + pb2 * x2 - pa1 * y1 - pa2 * y2;
      x2 = x1; x1 = xi;
      // Étage 2 : high-pass (b = 1, -2, 1)
      const z = y - 2 * y1 + y2 - ra1 * z1 - ra2 * z2;
      y2 = y1; y1 = y;
      z2 = z1; z1 = z;
      segE[(i / seg) | 0] += w * z * z;
    }
  }

  const toLufs = ms => -0.691 + 10 * Math.log10(ms);
  const blocks = [];
  if (nSeg < 4) {
    // Fichier < 400 ms : un seul bloc sur toute la durée
    let sum = 0; for (let i = 0; i < nSeg; i++) sum += segE[i];
    blocks.push(sum / buf.length);
  } else {
    for (let j = 0; j + 4 <= nSeg; j++) {
      const len = Math.min(4 * seg, buf.length - j * seg);
      blocks.push((segE[j] + segE[j + 1] + segE[j + 2] + segE[j + 3]) / len);
    }
  }

  const gated = (arr, thr) => arr.filter(ms => ms > 0 && toLufs(ms) > thr);
  const mean  = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
  const abs   = gated(blocks, -70);
  if (!abs.length) return { lufs: -Infinity, peak };
  const rel   = gated(abs, toLufs(mean(abs)) - 10);
  return { lufs: toLufs(mean(rel.length ? rel : abs)), peak };
}
