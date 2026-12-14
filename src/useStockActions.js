import { useCallback, useEffect } from "react";
import { uid } from "./utils.js";
import { mergeModelsInData } from "./mergeModels.js";
import {
  sheetAddSales, sheetCancelSales,
  sheetAddMovements, sheetSyncProducts,
  sheetSyncHistory, setSheetsProductsCache,
} from "./googleSheets.js";

// ── Hook : toutes les actions métier sur les données ─────────────────────────
// (produits, ventes, mouvements, paramètres, migration)
export function useStockActions({ data, persist, confirm }) {

  // Garder le cache produits à jour pour enrichir les données Sheets
  useEffect(() => {
    if (data?.products) setSheetsProductsCache(data.products);
  }, [data?.products]);

  // ── Produits ──────────────────────────────────────────────────────────────
  const saveProduct = useCallback((product) => {
    const list = Array.isArray(product) ? product : [product];
    let products = [...data.products];
    list.forEach((p) => {
      const exists = products.find((x) => x.id === p.id);
      if (exists) products = products.map((x) => (x.id === p.id ? p : x));
      else products = [...products, p];
    });
    persist({ ...data, products });
    sheetSyncProducts(products); // Sync Google Sheets
  }, [data, persist]);

  const deleteProduct = useCallback(async (id) => {
    const ok = await confirm("Supprimer ce produit ?");
    if (!ok) return;
    const products = data.products.filter((p) => p.id !== id);
    persist({ ...data, products });
    sheetSyncProducts(products); // Sync Google Sheets
  }, [data, persist, confirm]);

  // ── Mouvements ────────────────────────────────────────────────────────────
  const addMovement = useCallback((movs) => {
    const list = Array.isArray(movs) ? movs : [movs];
    let products = [...data.products];
    for (const mov of list) {
      products = products.map((p) => {
        if (p.id !== mov.productId) return p;
        return {
          ...p,
          stock: mov.type === "in"
            ? p.stock + mov.qty
            : Math.max(0, p.stock - mov.qty),
        };
      });
    }
    persist({ ...data, products, movements: [...data.movements, ...list] });
    sheetAddMovements(list);   // Sync Google Sheets
    sheetSyncProducts(products);
  }, [data, persist]);

  // ── Ventes ────────────────────────────────────────────────────────────────
  //
  // Cas particulier : livraison à domicile, OU vente pas encore payée
  // (commande site à retirer en magasin — l'argent n'est encaissé qu'à la
  // remise en main propre, pas à l'acceptation de la commande).
  // Le stock part immédiatement (on le déduit tout de suite), mais la vente
  // n'est PAS comptée dans `data.sales` tant qu'elle n'est pas confirmée —
  // elle attend dans `data.pendingSales`.
  // → Plus besoin d'annuler après coup si le client ne se présente pas ou
  //   refuse à la livraison : il suffit de rejeter l'attente (le stock revient).
  // → Le CA / l'historique / les rapports ne voient la vente qu'une fois
  //   confirmée, donc aucun autre écran n'a besoin de filtrer un statut.
  const addSale = useCallback((sales) => {
    const list = Array.isArray(sales) ? sales : [sales];
    const isDelivery = !!list[0]?.delivery;
    const isPending = isDelivery || !!list[0]?.pendingPayment;

    let products = [...data.products];
    const newMovements = [];
    for (const sale of list) {
      products = products.map((p) =>
        p.id === sale.productId ? { ...p, stock: Math.max(0, p.stock - sale.qty) } : p
      );
      newMovements.push({
        id: uid(),
        productId: sale.productId,
        type: "out",
        qty: sale.qty,
        reason: isDelivery ? "Vente (livraison en attente)" : isPending ? "Vente (retrait en attente de paiement)" : "Vente",
        date: sale.date,
        note: sale.client || "",
      });
    }

    if (isPending) {
      // En attente de confirmation (livraison ou retrait/paiement) — pas
      // encore une vente "réelle".
      const pendingSales = [...(data.pendingSales || []), ...list];
      persist({
        ...data,
        products,
        pendingSales,
        movements: [...data.movements, ...newMovements],
      });
      return;
    }

    const allSales = [...data.sales, ...list];
    persist({
      ...data,
      products,
      sales: allSales,
      movements: [...data.movements, ...newMovements],
    });
    sheetAddSales(list);                              // Sync Google Sheets
    sheetSyncProducts(products);
    sheetSyncHistory(allSales, products);
  }, [data, persist]);

  // ── Livraisons en attente : confirmation / rejet ──────────────────────────
  //
  // Confirmer : le livreur a remis la commande → la vente devient réelle
  // (passe dans data.sales, sync Sheets). Le stock a déjà été déduit à la
  // création, donc aucun mouvement de stock supplémentaire ici.
  const confirmDelivery = useCallback((pendingGroup) => {
    const list = Array.isArray(pendingGroup) ? pendingGroup : [pendingGroup];
    const confirmedIds = new Set(list.map(s => s.id));
    const remainingPending = (data.pendingSales || []).filter(s => !confirmedIds.has(s.id));
    const allSales = [...data.sales, ...list];

    persist({
      ...data,
      sales: allSales,
      pendingSales: remainingPending,
    });
    sheetAddSales(list);                              // Sync Google Sheets
    sheetSyncProducts(data.products);
    sheetSyncHistory(allSales, data.products);
  }, [data, persist]);

  // Rejeter : le client n'a pas reçu / a refusé la commande → le stock
  // revient, et la vente disparaît sans jamais avoir compté nulle part.
  const cancelPendingDelivery = useCallback((pendingGroup) => {
    const list = Array.isArray(pendingGroup) ? pendingGroup : [pendingGroup];
    const cancelledIds = new Set(list.map(s => s.id));
    let products = [...data.products];
    const newMovements = [];
    for (const sale of list) {
      products = products.map(p =>
        p.id === sale.productId ? { ...p, stock: p.stock + sale.qty } : p
      );
      newMovements.push({
        id: uid(),
        productId: sale.productId,
        type: "in",
        qty: sale.qty,
        reason: "Livraison annulée",
        date: new Date().toISOString(),
        note: sale.client ? `Non reçu — ${sale.client}` : "Livraison non reçue",
      });
    }
    const remainingPending = (data.pendingSales || []).filter(s => !cancelledIds.has(s.id));
    persist({
      ...data,
      products,
      pendingSales: remainingPending,
      movements: [...data.movements, ...newMovements],
    });
    sheetSyncProducts(products);
  }, [data, persist]);

  // Modifier une livraison en attente : le client a pris plusieurs produits et
  // en change un (ou la quantité) avant la livraison. On redonne le stock de
  // TOUS les anciens articles du groupe, on vérifie la dispo pour les
  // nouveaux, puis on déduit — jamais de persist() si la dispo manque, pour
  // ne jamais laisser le stock dans un état intermédiaire incohérent.
  const editPendingDelivery = useCallback((oldGroup, newLines) => {
    let products = [...data.products];
    for (const old of oldGroup) {
      products = products.map(p =>
        p.id === old.productId ? { ...p, stock: p.stock + old.qty } : p
      );
    }
    for (const line of newLines) {
      const prod = products.find(p => p.id === line.productId);
      if (!prod) return { error: "Produit introuvable." };
      if (prod.stock < line.qty) {
        return { error: `Stock insuffisant pour ${prod.model} — ${prod.design} (${prod.stock} dispo, ${line.qty} demandé).` };
      }
    }

    const newMovements = [];
    for (const old of oldGroup) {
      newMovements.push({
        id: uid(), productId: old.productId, type: "in", qty: old.qty,
        reason: "Modification livraison en attente",
        date: new Date().toISOString(), note: oldGroup[0]?.client || "",
      });
    }
    for (const line of newLines) {
      products = products.map(p =>
        p.id === line.productId ? { ...p, stock: p.stock - line.qty } : p
      );
      newMovements.push({
        id: uid(), productId: line.productId, type: "out", qty: line.qty,
        reason: "Vente (livraison en attente, modifiée)",
        date: oldGroup[0]?.date, note: oldGroup[0]?.client || "",
      });
    }

    const groupId = oldGroup[0]?.groupId || oldGroup[0]?.id;
    // Préserve la remise d'origine (le % réellement appliqué avant la
    // modif, quel que soit son type de départ "volume"/"custom") plutôt que
    // de la remettre à 0 en silence — sinon corriger un simple design avant
    // livraison efface une remise négociée avec le client.
    const origPct = oldGroup[0]?.discountPercent || 0;
    const origType = oldGroup[0]?.discountType || "none";
    const origReason = oldGroup[0]?.discountReason || "";
    const newGroupItems = newLines.map(line => {
      const prod = products.find(p => p.id === line.productId);
      const total = prod.price * line.qty;
      const discountAmount = Math.round(total * origPct / 100);
      return {
        id: uid(), groupId, date: oldGroup[0]?.date,
        webOrderId: oldGroup[0]?.webOrderId, // préserve le lien vers la commande
        // site d'origine (voir cancelWebOrderStatus dans useWebOrders.js) —
        // sinon une livraison modifiée puis annulée ne reporterait plus
        // l'annulation sur le suivi client.
        productId: line.productId, qty: line.qty,
        price: prod.price, total,
        discountType: origType, discountPercent: origPct, discountAmount,
        totalAfterDiscount: total - discountAmount, discountReason: origReason,
        client: oldGroup[0]?.client || "", phone: oldGroup[0]?.phone || "",
        quartier: oldGroup[0]?.quartier || "",
        delivery: !!oldGroup[0]?.delivery,
        pendingPayment: !!oldGroup[0]?.pendingPayment,
        // Vente à crédit (paid:false) : sans ça, modifier la livraison
        // effaçait le flag et la dette disparaissait des créances à la
        // confirmation (computeCreances ne compte que paid === false).
        ...(oldGroup[0]?.paid === false ? { paid: false } : {}),
        remarque: oldGroup[0]?.remarque || "",
      };
    });

    const oldIds = new Set(oldGroup.map(s => s.id));
    const remainingPending = (data.pendingSales || []).filter(s => !oldIds.has(s.id));
    persist({
      ...data,
      products,
      pendingSales: [...remainingPending, ...newGroupItems],
      movements: [...data.movements, ...newMovements],
    });
    sheetSyncProducts(products);
    return { error: null };
  }, [data, persist]);

  const cancelSale = useCallback((saleGroup) => {
    const list = Array.isArray(saleGroup) ? saleGroup : [saleGroup];
    const cancelledIds = new Set(list.map(s => s.id));
    let products = [...data.products];
    const newMovements = [];
    for (const sale of list) {
      products = products.map(p =>
        p.id === sale.productId ? { ...p, stock: p.stock + sale.qty } : p
      );
      newMovements.push({
        id: uid(),
        productId: sale.productId,
        type: "in",
        qty: sale.qty,
        reason: "Annulation vente",
        date: new Date().toISOString(),
        note: sale.client ? `Remboursement ${sale.client}` : "Vente annulée",
      });
    }
    const allSales = data.sales.filter(s => !cancelledIds.has(s.id));
    persist({
      ...data,
      products,
      sales: allSales,
      movements: [...data.movements, ...newMovements],
    });
    sheetCancelSales(list);                           // Sync Google Sheets
    sheetSyncProducts(products);
    sheetSyncHistory(allSales, products);
  }, [data, persist]);

  // ── Échange (vente déjà livrée, produit remplacé par un autre) ───────────
  // Différent d'une annulation : le client a déjà payé et repart avec un
  // autre produit, donc le CA ne doit PAS bouger — seul le stock (ancien
  // produit repris, nouveau déduit) et la ligne de vente elle-même
  // changent, prix/remise d'origine conservés (échange gratuit, politique
  // affichée sur le site : "échange sans frais sous 48h").
  const exchangeSale = useCallback((sale, newProductId) => {
    const newProd = data.products.find(p => p.id === newProductId);
    if (!newProd) return { error: "Produit introuvable." };
    if (newProd.id === sale.productId) return { error: "C'est déjà ce produit." };
    if (newProd.stock < sale.qty) {
      return { error: `Stock insuffisant pour ${newProd.model} — ${newProd.design} (${newProd.stock} dispo, ${sale.qty} demandé).` };
    }
    const oldProd = data.products.find(p => p.id === sale.productId);

    const products = data.products.map(p => {
      if (p.id === sale.productId) return { ...p, stock: p.stock + sale.qty };
      if (p.id === newProductId)   return { ...p, stock: p.stock - sale.qty };
      return p;
    });
    const newMovements = [
      {
        id: uid(), productId: sale.productId, type: "in", qty: sale.qty,
        reason: "Échange — reprise", date: new Date().toISOString(),
        note: sale.client ? `Échange ${sale.client}` : "Échange",
      },
      {
        id: uid(), productId: newProductId, type: "out", qty: sale.qty,
        reason: "Échange — remplacement", date: new Date().toISOString(),
        note: sale.client ? `Échange ${sale.client}` : "Échange",
      },
    ];
    const sales = data.sales.map(s => s.id === sale.id
      ? { ...s, productId: newProductId, exchangedFrom: oldProd?.id || sale.productId, exchangedAt: new Date().toISOString() }
      : s
    );
    persist({ ...data, products, sales, movements: [...data.movements, ...newMovements] });
    sheetSyncProducts(products);
    sheetSyncHistory(sales, products);
    return { error: null };
  }, [data, persist]);

  // ── Paramètres ────────────────────────────────────────────────────────────
  const saveSettings = useCallback(async (newSettings) => {
    const oldSettings = data.settings;
    let products = [...data.products];

    // Renommage de modèles
    const oldModels = oldSettings.models || [];
    const newModels = newSettings.models || [];
    // Un renommage ne se devine par position que si la liste a la même taille
    // ET que l'ancien nom a disparu / le nouveau est inédit. Sans ça, supprimer
    // un modèle au milieu de la liste décalait les positions et renommait les
    // produits du modèle supprimé en celui d'à côté (doublons de designs).
    // (Renommer depuis les Réglages propage déjà aux produits via onSaveProduct.)
    if (oldModels.length === newModels.length) {
      oldModels.forEach((oldName, i) => {
        const newName = newModels[i];
        if (newName && newName !== oldName && !newModels.includes(oldName) && !oldModels.includes(newName)) {
          products = products.map((p) => p.model === oldName ? { ...p, model: newName } : p);
        }
      });
    }
    const deletedModels = oldModels.filter((m) => !newModels.includes(m));
    if (deletedModels.length > 0) {
      const nb = products.filter((p) => deletedModels.includes(p.model)).length;
      const ok = await confirm(`Supprimer aussi les ${nb} produit${nb > 1 ? "s" : ""} liés aux modèles supprimés ?`);
      if (ok) products = products.filter((p) => !deletedModels.includes(p.model));
    }

    // Renommage de designs
    const oldDesigns = oldSettings.designs || [];
    const newDesigns = newSettings.designs || [];
    oldDesigns.forEach((oldD) => {
      const newD = newDesigns.find((d) => d.id === oldD.id);
      if (newD && newD.name !== oldD.name) {
        products = products.map((p) => p.design === oldD.name ? { ...p, design: newD.name } : p);
      }
    });
    const deletedDesignNames = oldDesigns
      .filter((d) => !newDesigns.find((nd) => nd.id === d.id))
      .map((d) => d.name);
    if (deletedDesignNames.length > 0) {
      const nb = products.filter((p) => deletedDesignNames.includes(p.design)).length;
      const ok = await confirm(`Supprimer aussi les ${nb} produit${nb > 1 ? "s" : ""} liés aux designs supprimés ?`);
      if (ok) products = products.filter((p) => !deletedDesignNames.includes(p.design));
    }

    persist({ ...data, settings: newSettings, products });
  }, [data, persist, confirm]);

  // ── Fusion de deux modèles (même coque, un seul stock) ────────────────────
  // `opts.settings` : les réglages en cours d'édition dans la page Réglages
  // (modifs pas encore enregistrées) — ils servent de base pour ne rien perdre.
  const mergeModels = useCallback((opts) => {
    const base = opts?.settings ? { ...data, settings: opts.settings } : data;
    const res = mergeModelsInData(base, opts);
    if (res.error) return { error: res.error };
    persist(res.data);
    sheetSyncProducts(res.data.products);
    return { error: null, settings: res.data.settings, summary: res.summary };
  }, [data, persist]);

  // ── Migration one-shot : groupId sur les anciennes ventes ─────────────────
  useEffect(() => {
    if (!data?.sales) return;
    const needsMigration = data.sales.some(s => !s.groupId);
    if (!needsMigration) return;

    const genId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    const migratedSales = [...data.sales];
    const groups = new Map();

    migratedSales.forEach((s, idx) => {
      if (s.groupId) return;
      const phone = (s.phone || "").trim();
      const name  = (s.client || "").trim();
      const clientKey = phone || name;
      if (!clientKey) return;
      const dateKey = (s.date || "").slice(0, 10);
      const key = `${clientKey}__${dateKey}`;
      if (!groups.has(key)) groups.set(key, { groupId: genId(), indices: [] });
      groups.get(key).indices.push(idx);
    });

    let changed = false;
    groups.forEach(({ groupId, indices }) => {
      const gid = indices.length >= 2 ? groupId : migratedSales[indices[0]].id;
      indices.forEach(idx => { migratedSales[idx] = { ...migratedSales[idx], groupId: gid }; changed = true; });
    });
    migratedSales.forEach((s, idx) => {
      if (!s.groupId) { migratedSales[idx] = { ...s, groupId: s.id }; changed = true; }
    });

    if (changed) {
      console.log("[Migration] groupId ajouté sur les anciennes ventes.");
      persist({ ...data, sales: migratedSales });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.sales?.length, !!data]);

  // ── Créances : règlement (total ou partiel) d'une vente à crédit ─────────
  // Un événement par règlement réel, jamais réécrit ni fusionné — voir
  // computeCreances (utils.js) pour pourquoi ça vit à part de data.sales.
  const addPayment = useCallback((groupId, amount) => {
    // Garde-fou : un montant nul, négatif ou non entier fausserait les créances.
    if (!groupId || !Number.isInteger(amount) || amount < 1) return;
    const payment = { id: uid(), groupId, amount, date: new Date().toISOString() };
    persist({ ...data, payments: [...(data.payments || []), payment] });
  }, [data, persist]);

  return {
    saveProduct, deleteProduct, addMovement,
    addSale, cancelSale, exchangeSale,
    confirmDelivery, cancelPendingDelivery, editPendingDelivery,
    saveSettings, addPayment, mergeModels,
  };
}
