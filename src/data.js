import { getDB, doc, getDocFromServer, onSnapshot, writeBatch as fbWriteBatch } from "./firebase.js";
import { CHUNK_SIZE } from "./constants.js";
import { saveLocalSnapshot } from "./googleSheets.js";
import { toPublicData, toPrivateDoc, mergeAdminData, newStamp } from "./privateSplit.js";

// ── Logique images ────────────────────────────────────────────────────────────
// "https://res.cloudinary.com/..." → URL Cloudinary → visible partout ✅
// "https://images.unsplash.com/..." → URL Unsplash → visible partout ✅
// "data:..."  → base64 brut (ancien format) → on vide pour ne pas bloquer Firestore
// "idb:..."   → ancien format IndexedDB → on vide

async function stripImages(data) {
  const slim = JSON.parse(JSON.stringify(data));
  for (const d of slim.settings?.designs || []) {
    if (d.image && (d.image.startsWith("data:") || d.image.startsWith("idb:"))) d.image = "";
  }
  for (const p of slim.products || []) {
    for (const d of p.designs || []) {
      if (d.image && (d.image.startsWith("data:") || d.image.startsWith("idb:"))) d.image = "";
    }
  }
  return slim;
}

// rehydrateImages : no-op — les URLs Cloudinary sont déjà des https://
export async function rehydrateImages(data) {
  return data;
}

// ── Sauvegarde Firestore ──────────────────────────────────────────────────────
// NOTE (20/07/2026) : une détection de conflit basée sur un compteur de
// version a été essayée ici, puis retirée — elle bloquait/perdait des
// écritures légitimes en solo (imports, sauvegardes rapprochées) plus
// souvent qu'elle ne protégeait contre un vrai conflit multi-appareil. Avec
// un seul opérateur principal, le compromis n'en valait pas la peine. Le
// snapshot localStorage (saveLocalSnapshot ci-dessous) reste la protection
// principale contre la perte de données.
export async function saveData(data) {
  // Snapshot local immédiat — protection contre toute perte de données
  saveLocalSnapshot(data);

  const slim = await stripImages(data);
  delete slim.auth;
  delete slim._privSavedAt; // tampon de la lecture précédente, remplacé ci-dessous
  const db = getDB();

  const chunks = [];
  for (let i = 0; i < slim.products.length; i += CHUNK_SIZE) {
    chunks.push(slim.products.slice(i, i + CHUNK_SIZE));
  }

  // Un seul batch atomique : écriture des nouveaux chunks + suppression des
  // anciens chunks orphelins en même temps. Avant, ces deux opérations étaient
  // deux commits Firestore séparés — une coupure réseau entre les deux pouvait
  // laisser des chunks "products_N" obsolètes en orphelins.
  const batch = fbWriteBatch(db);
  // data/main est lisible sans connexion : on n'y met que la version
  // anonymisée. Les ventes complètes (nom, téléphone, quartier…) vont dans
  // private/main (admin uniquement), dans le même batch avec le même tampon.
  const stamp = newStamp();
  batch.set(doc(db, "data", "main"), {
    ...toPublicData(slim), products: [], _chunkCount: chunks.length, _privSavedAt: stamp,
  });
  batch.set(doc(db, "private", "main"), toPrivateDoc(slim, stamp));
  chunks.forEach((chunk, i) => {
    batch.set(doc(db, "data", `products_${i}`), { items: chunk });
  });

  const prevCount = data._chunkCount ?? 10;
  for (let i = chunks.length; i < prevCount; i++) {
    batch.delete(doc(db, "data", `products_${i}`));
  }

  await batch.commit();
}

// ── Souscription temps réel optimisée ────────────────────────────────────────
//
// AVANT : à chaque snap sur "main", on faisait getDoc() sur chaque chunk.
//         → N lectures Firestore à chaque sauvegarde, même si les produits n'ont pas changé.
//
// APRÈS : on pose un onSnapshot sur "main" ET un onSnapshot sur chaque chunk.
//         → Les chunks ne sont rechargés que s'ils ont vraiment changé.
//         → Quand le nombre de chunks change (ajout/suppression produit), on repose
//           les listeners automatiquement.
//
//
// `admin: true` ajoute un listener sur private/main (ventes complètes). Sans
// ça (mode partenaire "viewer"), on ne reçoit et n'affiche que la version
// anonymisée — et on ré-anonymise côté client par précaution, au cas où
// data/main contiendrait encore l'ancien format complet.
export function subscribeToData(onUpdate, { admin = false } = {}) {
  const db = getDB();
  // includeMetadataChanges : être aussi prévenu quand le serveur CONFIRME nos écritures
  // (hasPendingWrites repasse à false) — sans ça l'indicateur « écriture en attente »
  // resterait coincé et une modification venue d'un autre appareil serait ignorée à tort.
  const META = { includeMetadataChanges: true };

  // Cache local des chunks déjà reçus
  const chunkCache = new Map(); // index → items[]
  let mainCache = null;
  let privCache; // undefined = pas encore reçu · null = document absent
  let chunkUnsubs = [];
  let currentChunkCount = 0;
  // Sources dont l'état affiché contient des écritures locales pas encore
  // confirmées par le serveur (snap.metadata.hasPendingWrites).
  const pendingSrc = new Set();
  const track = (key, snap) => { if (snap.metadata?.hasPendingWrites) pendingSrc.add(key); else pendingSrc.delete(key); };

  // Recomposer et émettre la donnée complète dès qu'un chunk ou main change
  function emit() {
    if (!mainCache) return;
    // Ne jamais émettre avec des produits incomplets (un snapshot du doc
    // privé peut arriver avant les chunks produits).
    if (chunkCache.size < currentChunkCount) return;
    const allProducts = Array.from(
      { length: currentChunkCount },
      (_, i) => chunkCache.get(i) ?? []
    ).flat();

    let base;
    if (admin) {
      if (privCache === undefined) return; // on attend le 1er snapshot du privé
      const merged = mergeAdminData(mainCache, privCache);
      if (merged.status === "wait") return;
      base = merged.data;
    } else {
      base = toPublicData(mainCache);
    }
    const meta = { pendingWrites: pendingSrc.size > 0 };
    rehydrateImages({ ...base, products: allProducts }).then((full) => onUpdate(full, meta));
  }

  // (Re)poser les listeners sur les chunks quand chunkCount change
  function subscribeChunks(count) {
    // Nettoyer les anciens listeners
    chunkUnsubs.forEach(u => u());
    chunkUnsubs = [];
    chunkCache.clear();
    [...pendingSrc].filter((k) => k.startsWith("chunk")).forEach((k) => pendingSrc.delete(k));
    currentChunkCount = count;

    if (count === 0) {
      emit();
      return;
    }

    for (let i = 0; i < count; i++) {
      const idx = i;
      const unsub = onSnapshot(doc(db, "data", `products_${idx}`), META, snap => {
        track("chunk" + idx, snap);
        chunkCache.set(idx, snap.exists() ? snap.data().items : []);
        // N'émettre que si tous les chunks sont arrivés (premier chargement)
        if (chunkCache.size === count) emit();
      }, err => {
        console.error(`Erreur chunk products_${idx} :`, err);
      });
      chunkUnsubs.push(unsub);
    }
  }

  // Listener principal sur "main"
  const unsubMain = onSnapshot(doc(db, "data", "main"), META, snap => {
    if (!snap.exists()) return;
    track("main", snap);
    const data = snap.data();
    const newCount = data._chunkCount ?? 0;
    mainCache = data;

    // Si le nombre de chunks a changé → reposer les listeners de chunks
    if (newCount !== currentChunkCount) {
      subscribeChunks(newCount);
    } else {
      // main a changé (settings, sales, movements) mais pas les produits → émettre directement
      emit();
    }
  }, err => {
    console.error("Erreur listener main :", err);
  });

  // Listener sur le document privé (admin uniquement)
  const unsubPriv = admin
    ? onSnapshot(doc(db, "private", "main"), META, snap => {
        track("private", snap);
        privCache = snap.exists() ? snap.data() : null;
        emit();
      }, err => {
        console.error("Erreur listener private :", err);
        privCache = null; // → traité comme "ancien format", jamais bloquant
        emit();
      })
    : null;

  // Retourner une fonction de nettoyage complète
  return () => {
    unsubMain();
    unsubPriv?.();
    chunkUnsubs.forEach(u => u());
  };
}

// ── Migration unique : ancien format → data/main anonymisé + private/main ───
// Tant que l'admin n'a pas ouvert l'appli après la mise à jour, data/main
// contient encore les ventes complètes. Cette fonction relit les documents
// DEPUIS LE SERVEUR (pas le cache local, qui pourrait être périmé), et si
// data/main est encore en ancien format, réécrit tout via saveData (qui
// sépare public / privé). Renvoie true si une migration a eu lieu.
export async function migrateLegacyIfNeeded() {
  const db = getDB();
  const [mainSnap, privSnap] = await Promise.all([
    getDocFromServer(doc(db, "data", "main")),
    getDocFromServer(doc(db, "private", "main")).catch(() => null),
  ]);
  if (!mainSnap.exists()) return false;

  const main = mainSnap.data();
  const priv = privSnap && privSnap.exists() ? privSnap.data() : null;
  const merged = mergeAdminData(main, priv);
  if (merged.status !== "legacy") return false;

  const count = main._chunkCount ?? 0;
  const chunks = await Promise.all(
    Array.from({ length: count }, (_, i) => getDocFromServer(doc(db, "data", `products_${i}`)))
  );
  const products = chunks.flatMap(c => (c.exists() ? c.data().items : []));
  if (products.length === 0 && count > 0) return false; // lecture incomplète → on n'écrit rien

  await saveData({ ...merged.data, products });
  return true;
}

// ── Export JSON ───────────────────────────────────────────────────────────────
export function exportData(data) {
  const date = new Date().toISOString().slice(0, 10);
  const backup = JSON.parse(JSON.stringify(data));
  delete backup.auth;

  const imageUrls = [];
  for (const d of backup.settings?.designs || []) {
    if (d.image?.startsWith("https://")) imageUrls.push({ type: "design", name: d.name, url: d.image });
  }
  for (const p of backup.products || []) {
    for (const d of p.designs || []) {
      if (d.image?.startsWith("https://")) imageUrls.push({ type: "product", name: `${p.model} — ${d.name}`, url: d.image });
    }
  }

  const blob = new Blob(
    [JSON.stringify({
      version: 2,
      exportDate: date,
      imageCount: imageUrls.length,
      imageNote: "Les images sont stockées sur Cloudinary. Les URLs ci-dessous permettent de les retrouver en cas de perte.",
      images: imageUrls,
      data: backup,
    }, null, 2)],
    { type: "application/json" }
  );
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `culturecase_backup_${date}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ── Import JSON ───────────────────────────────────────────────────────────────
function validateBackup(parsed) {
  const errors = [];
  if (!parsed || typeof parsed !== "object") return ["Le fichier n'est pas un objet JSON valide."];
  if (!Array.isArray(parsed.products))  errors.push("Champ 'products' manquant ou invalide.");
  if (!Array.isArray(parsed.sales))     errors.push("Champ 'sales' manquant ou invalide.");
  if (!Array.isArray(parsed.movements)) errors.push("Champ 'movements' manquant (sera vide).");
  if (typeof parsed.settings !== "object" || parsed.settings === null) errors.push("Champ 'settings' manquant ou invalide.");
  if (errors.length) return errors;

  parsed.products.forEach((p, i) => {
    if (!p.id)    errors.push(`Produit #${i+1} : champ 'id' manquant.`);
    if (!p.model) errors.push(`Produit #${i+1} : champ 'model' manquant.`);
    if (typeof p.stock !== "number" || p.stock < 0) errors.push(`Produit #${i+1} : stock invalide (${p.stock}).`);
  });
  parsed.sales.forEach((s, i) => {
    if (!s.id)        errors.push(`Vente #${i+1} : champ 'id' manquant.`);
    if (!s.productId) errors.push(`Vente #${i+1} : champ 'productId' manquant.`);
    if (!s.date)      errors.push(`Vente #${i+1} : champ 'date' manquant.`);
    if (typeof s.qty !== "number" || s.qty < 1) errors.push(`Vente #${i+1} : quantité invalide (${s.qty}).`);
  });
  parsed.movements.forEach((m, i) => {
    if (!m.id)        errors.push(`Mouvement #${i+1} : champ 'id' manquant.`);
    if (!m.productId) errors.push(`Mouvement #${i+1} : champ 'productId' manquant.`);
    if (!["in", "out"].includes(m.type)) errors.push(`Mouvement #${i+1} : type invalide (${m.type}).`);
  });

  const productIds = new Set(parsed.products.map(p => p.id));
  const orphanSales = parsed.sales.filter(s => !productIds.has(s.productId));
  if (orphanSales.length > 0) {
    errors.push(`${orphanSales.length} vente(s) référencent des produits inexistants.`);
  }
  return errors.slice(0, 5);
}

export function importData(file, setData, persist, onMsg) {
  onMsg("⏳ Import en cours...");
  const reader = new FileReader();
  reader.onload = e => {
    try {
      const raw = JSON.parse(e.target.result);
      const parsed = raw.version === 2 ? raw.data : raw;
      const errors = validateBackup(parsed);
      if (errors.length > 0) {
        onMsg("❌ Fichier invalide : " + errors[0] + (errors.length > 1 ? ` (+ ${errors.length - 1} autre(s) erreur(s))` : ""));
        console.error("Erreurs d'import :", errors);
        return;
      }
      const sanitized = {
        products:    parsed.products     || [],
        sales:       parsed.sales        || [],
        pendingSales: parsed.pendingSales || [],
        movements:   parsed.movements    || [],
        payments:    parsed.payments     || [],
        settings:    parsed.settings     || {},
        _chunkCount: parsed._chunkCount ?? 0,
      };
      persist(sanitized);
      onMsg(`✅ Import réussi — ${sanitized.products.length} produits, ${sanitized.sales.length} ventes, ${sanitized.movements.length} mouvements.`);
    } catch (err) {
      console.error("Import error:", err);
      onMsg("❌ Erreur de lecture du fichier — vérifie qu'il s'agit d'un JSON valide.");
    }
  };
  reader.onerror = () => onMsg("❌ Impossible de lire le fichier. Vérifie qu'il n'est pas corrompu.");
  reader.readAsText(file);
}
