// Jauge de remplissage de la base : Firestore limite un document à 1 Mo
// (1 048 576 octets). Toutes les ventes / mouvements / paiements vivent dans
// deux documents (public `data/main` anonymisé, privé `private/main` complet) :
// quand l'un atteint la limite, la sauvegarde échoue et les nouvelles ventes
// ne restent que sur l'appareil. Cette jauge dit où on en est.
//
// Taille calculée comme Firestore le fait (cf. « Storage size calculation » de
// la doc Firestore) : nom de champ = octets UTF-8 + 1, chaîne = octets UTF-8 + 1,
// nombre = 8, booléen / null = 1, tableau = somme de ses éléments,
// objet = somme (nom du champ + valeur), + ~32 octets de surcoût par document.

import { toPublicData, toPrivateDoc } from "./privateSplit.js";

export const FIRESTORE_DOC_LIMIT = 1_048_576;
export const WARN_AT = 0.7;
export const CRITICAL_AT = 0.9;

const encoder = new TextEncoder();
const u8 = (s) => encoder.encode(s).length;

/** Taille Firestore (octets) d'une valeur JSON. Les `undefined` sont ignorés. */
export function valueBytes(v) {
  if (v === null) return 1;
  switch (typeof v) {
    case "string": return u8(v) + 1;
    case "number": return 8;
    case "boolean": return 1;
    case "object":
      if (Array.isArray(v)) return v.reduce((s, x) => s + (x === undefined ? 1 : valueBytes(x)), 0);
      return Object.entries(v).reduce((s, [k, x]) => (x === undefined ? s : s + u8(k) + 1 + valueBytes(x)), 0);
    default: return 0;
  }
}

/** Taille d'un document : champs + nom (`collection/id`) + surcoût fixe. */
export function docBytes(path, fields) {
  return valueBytes(fields) + u8(path) + 32;
}

const ARRAYS = ["sales", "pendingSales", "movements", "payments"];
const DAY = 24 * 60 * 60 * 1000;

// Octets ajoutés par mois, d'après ce qui a été enregistré sur les 90 derniers jours.
function monthlyGrowth(doc, now) {
  const cutoff = now - 90 * DAY;
  let recent = 0;
  for (const f of ARRAYS) {
    for (const item of doc[f] || []) {
      const t = Date.parse(item?.date);
      if (t >= cutoff && t <= now + DAY) recent += valueBytes(item);
    }
  }
  return recent / 3;
}

function describe(path, doc, now) {
  const bytes = docBytes(path, doc);
  const perMonth = monthlyGrowth(doc, now);
  const left = FIRESTORE_DOC_LIMIT - bytes;
  return {
    bytes,
    pct: bytes / FIRESTORE_DOC_LIMIT,
    perMonth,
    monthsLeft: perMonth > 0 ? Math.max(0, left / perMonth) : Infinity,
  };
}

/**
 * Mesure les deux documents tels qu'ils seraient écrits par saveData().
 * @returns { public, private, pct, level: "ok"|"warn"|"critical", monthsLeft }
 *   pct / monthsLeft = le pire des deux documents (le premier qui atteindra la limite).
 */
export function measureDataDocs(data, now = Date.now()) {
  const stamp = "0000000000000-xxxxxx";
  const pub = { ...toPublicData(data || {}), products: [], _chunkCount: 0, _privSavedAt: stamp };
  delete pub.auth;
  const priv = toPrivateDoc(data || {}, stamp);

  const publicDoc = describe("data/main", pub, now);
  const privateDoc = describe("private/main", priv, now);

  const pct = Math.max(publicDoc.pct, privateDoc.pct);
  const monthsLeft = Math.min(publicDoc.monthsLeft, privateDoc.monthsLeft);
  const level = pct >= CRITICAL_AT ? "critical" : pct >= WARN_AT ? "warn" : "ok";
  return { public: publicDoc, private: privateDoc, pct, level, monthsLeft };
}

/** « environ 19 mois », « plus de 5 ans », « moins d'un mois »… */
export function fmtMonthsLeft(m) {
  if (!Number.isFinite(m) || m > 60) return "plus de 5 ans";
  if (m < 1) return "moins d'un mois";
  if (m < 24) return `environ ${Math.round(m)} mois`;
  return `environ ${(m / 12).toFixed(1).replace(".", ",")} ans`;
}
