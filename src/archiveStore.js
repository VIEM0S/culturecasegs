// Accès à la base pour l'archivage (Phase 1). La logique pure est dans archive.js ;
// ici, uniquement l'enchaînement des écritures, avec une règle d'or :
//
//   on ne retire RIEN des données vivantes tant que tout n'est pas écrit,
//   relu DEPUIS LE SERVEUR et vérifié id par id.
//
// `io` est injectable pour tester les pannes (voir tests/archiveStore.test.js).

import { getDB, doc, getDocFromServer, getDocs, setDoc, collection } from "./firebase.js";
import { docBytes, FIRESTORE_DOC_LIMIT } from "./docSize.js";
import {
  planArchive, buildMonthDocs, mergeMonthDoc, findMissing, rebuildDerived, removeArchived,
  isMonthId, MAX_ARCHIVE_DOC_BYTES,
} from "./archive.js";

// Une écriture Firestore sur une connexion « ouverte mais morte » ne se termine
// jamais (ni succès ni erreur) : sans limite de temps la clôture resterait suspendue.
// Rien n'est retiré tant que tout n'est pas vérifié, donc s'arrêter est sans danger.
export const IO_TIMEOUT_MS = 30_000;
export function withTimeout(promise, label, ms = IO_TIMEOUT_MS) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Le serveur ne répond pas (${label}) — vérifie ta connexion et réessaie.`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** Accès réel à Firestore (collection `archive`). */
export function firestoreIo() {
  const db = getDB();
  return {
    readMonth: async (month) => {
      const s = await getDocFromServer(doc(db, "archive", month));
      return s.exists() ? s.data() : null;
    },
    writeDoc: (id, obj) => setDoc(doc(db, "archive", id), obj),
    listMonthDocs: async () => {
      const snap = await getDocs(collection(db, "archive"));
      return snap.docs.filter((d) => isMonthId(d.id)).map((d) => d.data());
    },
    readDerived: async () => {
      const [s, c] = await Promise.all([
        getDocFromServer(doc(db, "archive", "_summary")).catch(() => null),
        getDocFromServer(doc(db, "archive", "_clients")).catch(() => null),
      ]);
      return { summary: s?.exists() ? s.data() : null, clients: c?.exists() ? c.data() : null };
    },
  };
}

/** Résumés d'archive (pour les rapports et l'historique clients). Jamais bloquant : null si absent / refusé. */
export async function loadArchiveDerived(io = firestoreIo()) {
  try { return await io.readDerived(); } catch { return { summary: null, clients: null }; }
}

/**
 * Clôture : écrit → relit → vérifie → reconstruit les résumés → seulement alors retire du vivant.
 * @param {() => object} getData  toujours les données ACTUELLES (la clôture est longue, l'utilisateur peut vendre entre-temps)
 * @param {(newData: object) => void} persist  enregistre les données allégées
 * @returns {{ok: true, archived: object, derived: object} | {ok: false, step: string, error: string}}
 */
export async function runArchive({ getData, persist, io = firestoreIo(), now = Date.now(), onStep = () => {} }) {
  const fail = (step, error) => ({ ok: false, step, error: String(error?.message || error) });

  // Hors ligne, une écriture Firestore ne se termine jamais : on refuse plutôt que de rester bloqué.
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return fail("offline", "Pas de connexion internet : la clôture doit être faite en ligne.");
  }

  const before = getData();
  const plan = planArchive(before, now);
  if (plan.isEmpty) return { ok: true, empty: true, plan };

  const built = buildMonthDocs(plan, before.products || [], now);

  // 1. Fusion avec ce qui existe déjà sur le serveur (relancer une clôture ne duplique rien)
  onStep("Préparation…");
  const target = {};
  try {
    for (const [month, d] of Object.entries(built)) {
      target[month] = mergeMonthDoc(await withTimeout(io.readMonth(month), `lecture ${month}`), d);
      const size = docBytes(`archive/${month}`, target[month]);
      if (size > MAX_ARCHIVE_DOC_BYTES || size > FIRESTORE_DOC_LIMIT) {
        return fail("prepare", `Le mois ${month} est trop gros pour un seul document (${Math.round(size / 1024)} Ko).`);
      }
    }
  } catch (e) { return fail("prepare", e); }

  // 2. Écriture
  try {
    let n = 0;
    for (const [month, d] of Object.entries(target)) {
      onStep(`Écriture ${++n}/${Object.keys(target).length}…`);
      await withTimeout(io.writeDoc(month, d), `écriture ${month}`);
    }
  } catch (e) { return fail("write", e); }

  // 3. Relecture depuis le serveur + vérification id par id
  onStep("Vérification…");
  try {
    const readBack = {};
    for (const month of Object.keys(target)) readBack[month] = await withTimeout(io.readMonth(month), `relecture ${month}`);
    const missing = findMissing(target, readBack);
    if (missing.length) return fail("verify", "Vérification échouée : " + missing.slice(0, 3).join(" ; "));
  } catch (e) { return fail("verify", e); }

  // 4. Résumés reconstruits depuis TOUTE l'archive (source de vérité)
  onStep("Mise à jour des totaux…");
  let derived;
  try {
    derived = rebuildDerived(await withTimeout(io.listMonthDocs(), "liste de l'archive"));
    await withTimeout(io.writeDoc("_summary", derived.summary), "écriture des totaux");
    await withTimeout(io.writeDoc("_clients", derived.clients), "écriture des clients");
  } catch (e) { return fail("derived", e); }

  // 5. Seulement maintenant : retirer du vivant (par id, sur les données les plus récentes)
  onStep("Allègement de la base…");
  try {
    persist(removeArchived(getData(), plan));
  } catch (e) { return fail("remove", e); }

  return { ok: true, plan, derived };
}
