// Guardian Fox sprite resolution. Spec assets win, then the reference
// PNGs shipped earlier; null means the caller shows the inline SVG.
// Probing failures are handled here and never logged to the console.
import { MOODS, isMood } from "./stateMachine.mjs";

export function foxSpriteCandidates(mood) {
  const safe = isMood(mood) ? mood : "idle";
  return [
    `assets/fox/${safe}.webp`,
    `assets/fox/${safe}.png`,
    `assets/fox-${safe}.png`,
  ];
}

function browserProbe(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth > 0);
    img.onerror = () => resolve(false);
    img.src = src;
  });
}

export function createFoxSpriteLoader({ probe = browserProbe } = {}) {
  const cache = new Map();
  async function resolve(mood) {
    const safe = isMood(mood) ? mood : "idle";
    if (!cache.has(safe)) {
      cache.set(safe, (async () => {
        for (const src of foxSpriteCandidates(safe)) {
          try {
            if (await probe(src)) return src;
          } catch { /* handled fallback: try the next candidate */ }
        }
        return null;
      })());
    }
    return cache.get(safe);
  }
  async function preload() {
    const entries = await Promise.all(MOODS.map(async (mood) => [mood, await resolve(mood)]));
    return Object.fromEntries(entries);
  }
  return { resolve, preload };
}

/** Bind a loader to the <img> + inline-SVG fallback pair. Mood swaps are
 * race-guarded; a null resolution shows the SVG, never a broken image. */
export function createFoxView({ img, fallback, loader = createFoxSpriteLoader() }) {
  let mood = null, request = 0;
  function set(next) {
    if (mood === next) return;
    mood = next;
    const mine = ++request;
    loader.resolve(next).then((src) => {
      if (mine !== request) return;
      img.hidden = !src;
      fallback.hidden = !!src;
      if (src && img.getAttribute("src") !== src) img.src = src;
    });
  }
  loader.preload().then(() => { if (mood) { const m = mood; mood = null; set(m); } });
  return { set };
}
