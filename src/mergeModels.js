// Fusion de deux modèles de téléphone qui prennent la même coque
// (ex. iPhone 12 et iPhone 12 Pro) en un seul modèle, avec un seul stock.
//
// Pourquoi une fonction dédiée : à la main (renommer l'un, supprimer l'autre)
// les produits supprimés emportent leur stock, et les anciennes ventes
// pointent vers des produits disparus (nom affiché « — »).
//
// Ce que fait la fusion, sans rien perdre :
//  - un design présent dans les deux modèles → un seul produit, stocks ADDITIONNÉS ;
//  - un design présent d'un seul côté → le produit change simplement de modèle ;
//  - ventes, livraisons en attente et mouvements du produit absorbé sont
//    re-pointés vers le produit conservé (l'historique reste lisible) ;
//  - les deux anciens noms deviennent des alias du nouveau (une commande passée
//    depuis le site avec l'ancien nom est encore reconnue — voir useWebOrders).
//
// Aucun mouvement de stock n'est créé : le stock total ne change pas, il est
// seulement regroupé.

const norm = (s) => (s || "").toUpperCase().trim().replace(/\s+/g, " ");

const sameDesign = (p, q) =>
  (p.designId && q.designId && p.designId === q.designId) || norm(p.design) === norm(q.design);

/** Nom proposé par défaut : « iPhone 12 » + « iPhone 12 Pro » → « iPhone 12 / 12 Pro ». */
export function suggestMergedName(a, b) {
  const A = (a || "").trim();
  const B = (b || "").trim();
  if (!A || !B) return A || B;
  const wa = A.split(/\s+/);
  const wb = B.split(/\s+/);
  if (wa.length > 1 && wb.length > 1 && wa[0].toLowerCase() === wb[0].toLowerCase()) {
    return `${A} / ${wb.slice(1).join(" ")}`;
  }
  return `${A} / ${B}`;
}

/** Aperçu : quels produits seront regroupés / déplacés. */
export function planMerge(products, keep, absorb) {
  const keepProds = products.filter((p) => p.model === keep);
  const absorbProds = products.filter((p) => p.model === absorb);
  const used = new Set();
  const shared = [];
  const moved = [];
  for (const q of absorbProds) {
    const match = keepProds.find((p) => !used.has(p.id) && sameDesign(p, q));
    if (match) { used.add(match.id); shared.push({ keep: match, absorb: q }); }
    else moved.push(q);
  }
  return { shared, moved, keepCount: keepProds.length, absorbCount: absorbProds.length };
}

/**
 * @param data   { products, sales, pendingSales, movements, settings, ... }
 * @param opts   { keep, absorb, newName, price }
 *               price (entier > 0, optionnel) : appliqué au modèle fusionné ET à tous
 *               ses produits, mais seulement si les deux modèles avaient des prix différents.
 * @returns { error } ou { data, summary }
 */
export function mergeModelsInData(data, { keep, absorb, newName, price } = {}) {
  const settings = data.settings || {};
  const models = settings.models || [];
  const name = (newName || "").trim().slice(0, 60);

  if (!keep || !absorb || keep === absorb) return { error: "Choisis deux modèles différents." };
  if (!models.includes(keep) || !models.includes(absorb)) return { error: "Modèle introuvable." };
  if (!name) return { error: "Donne un nom au modèle fusionné." };
  if (name !== keep && name !== absorb && models.includes(name)) {
    return { error: `Un modèle « ${name} » existe déjà.` };
  }
  if (price != null && !(Number.isInteger(price) && price > 0)) return { error: "Prix invalide." };

  const { shared } = planMerge(data.products || [], keep, absorb);
  const idMap = new Map(shared.map((s) => [s.absorb.id, s.keep.id]));
  const keepByAbsorbed = new Map(shared.map((s) => [s.keep.id, s.absorb]));

  const modelPrices = settings.priceSettings?.modelPrices || {};
  const pricesDiffer = (modelPrices[keep] || 0) !== (modelPrices[absorb] || 0);
  const applyPrice = pricesDiffer && price != null;

  let stockMerged = 0;
  const products = (data.products || [])
    .filter((p) => !idMap.has(p.id))
    .map((p) => {
      if (p.model !== keep && p.model !== absorb) return p;
      const np = { ...p, model: name };
      const absorbed = keepByAbsorbed.get(p.id);
      if (absorbed) {
        np.stock = (p.stock || 0) + (absorbed.stock || 0);
        stockMerged += absorbed.stock || 0;
        if (!np.imageUrl && absorbed.imageUrl) np.imageUrl = absorbed.imageUrl;
      }
      if (applyPrice) np.price = price;
      return np;
    });

  const remap = (list) => (list || []).map((x) => {
    let y = x;
    if (idMap.has(x.productId)) y = { ...y, productId: idMap.get(x.productId) };
    if (x.exchangedFrom && idMap.has(x.exchangedFrom)) y = { ...y, exchangedFrom: idMap.get(x.exchangedFrom) };
    return y;
  });

  const aliases = { ...(settings.modelAliases || {}) };
  const merged = Array.from(new Set([
    ...(aliases[keep] || []), ...(aliases[absorb] || []), ...(aliases[name] || []), keep, absorb,
  ])).filter((n) => n !== name).slice(-10);
  delete aliases[keep];
  delete aliases[absorb];
  aliases[name] = merged;

  const newPrices = { ...modelPrices };
  delete newPrices[keep];
  delete newPrices[absorb];
  const finalPrice = applyPrice ? price : (modelPrices[keep] || modelPrices[absorb] || 0);
  if (finalPrice > 0) newPrices[name] = finalPrice;

  // Anciens ids de produits absorbés → id conservé : l'archive (ventes rangées avant la fusion)
  // garde les anciens ids, ce tableau permet de les rattacher au bon produit dans les totaux.
  const productAliases = Object.fromEntries(
    Object.entries(settings.productAliases || {}).map(([from, to]) => [from, idMap.get(to) ?? to]),
  );
  idMap.forEach((to, from) => { productAliases[from] = to; });

  const newSettings = {
    ...settings,
    productAliases,
    models: Array.from(new Set([...models.filter((m) => m !== keep && m !== absorb), name])).sort(),
    modelAliases: aliases,
    priceSettings: { ...(settings.priceSettings || {}), modelPrices: newPrices },
  };

  return {
    data: {
      ...data,
      products,
      sales: remap(data.sales),
      pendingSales: remap(data.pendingSales),
      movements: remap(data.movements),
      settings: newSettings,
    },
    summary: { shared: shared.length, moved: planMerge(data.products || [], keep, absorb).moved.length, stockMerged, name },
  };
}
