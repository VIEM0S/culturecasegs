import { describe, it, expect, vi } from "vitest";
import { renderHook } from "@testing-library/react";

vi.mock("../googleSheets.js", () => ({
  sheetAddSales: vi.fn(), sheetCancelSales: vi.fn(), sheetAddMovements: vi.fn(),
  sheetSyncProducts: vi.fn(), sheetSyncHistory: vi.fn(), setSheetsProductsCache: vi.fn(),
}));

// useWebOrders.js importe ./firebase.js (plante sans vraies clés) → on l'isole.
vi.mock("../firebase.js", () => ({ getDB: () => ({}) }));

import { mergeModelsInData, planMerge, suggestMergedName } from "../mergeModels.js";
import { useStockActions } from "../useStockActions.js";
import { resolveOrderItems } from "../useWebOrders.js";

const P = (id, model, design, stock, extra = {}) => ({ id, model, design, designId: design === "Afro" ? "D1" : design === "Wax" ? "D2" : "D3", stock, price: 3500, ...extra });

const base = () => ({
  products: [
    P("a1", "iPhone 12", "Afro", 3),
    P("a2", "iPhone 12", "Wax", 2),
    P("b1", "iPhone 12 Pro", "Afro", 4),
    P("b3", "iPhone 12 Pro", "Mali", 5),
    P("c1", "iPhone 13", "Afro", 7),
  ],
  sales: [
    { id: "s1", groupId: "g1", productId: "b1", qty: 1, total: 3500, totalAfterDiscount: 3500, client: "Fatou" },
    { id: "s2", groupId: "g2", productId: "a1", qty: 2, total: 7000, totalAfterDiscount: 7000, exchangedFrom: "b1" },
  ],
  pendingSales: [{ id: "p1", groupId: "g3", productId: "b1", qty: 1 }],
  movements: [{ id: "m1", productId: "b1", type: "out", qty: 1 }, { id: "m2", productId: "c1", type: "in", qty: 1 }],
  payments: [],
  settings: {
    models: ["iPhone 12", "iPhone 12 Pro", "iPhone 13"],
    designs: [],
    priceSettings: { modelPrices: { "iPhone 12": 3500, "iPhone 12 Pro": 3500, "iPhone 13": 4000 } },
    modelAliases: { "iPhone 12 Pro": ["iPhone 12 Pro Old"] },
  },
});

const merge = (o = {}, data = base()) => mergeModelsInData(data, { keep: "iPhone 12", absorb: "iPhone 12 Pro", newName: "iPhone 12 / 12 Pro", ...o });
const totalStock = (d) => d.products.reduce((s, p) => s + p.stock, 0);

describe("suggestMergedName", () => {
  it("nom par défaut : marque partagée une seule fois", () => {
    expect(suggestMergedName("iPhone 12", "iPhone 12 Pro")).toBe("iPhone 12 / 12 Pro");
    expect(suggestMergedName("iPhone 17 Pro", "iPhone 18 Pro")).toBe("iPhone 17 Pro / 18 Pro");
    expect(suggestMergedName("iPhone 17 Pro Max", "iPhone 18 Pro Max")).toBe("iPhone 17 Pro Max / 18 Pro Max");
    expect(suggestMergedName("iPhone 12", "Samsung S21")).toBe("iPhone 12 / Samsung S21");
  });
});

describe("planMerge", () => {
  it("sépare designs en commun et designs déplacés", () => {
    const plan = planMerge(base().products, "iPhone 12", "iPhone 12 Pro");
    expect(plan.shared.map((s) => [s.keep.id, s.absorb.id])).toEqual([["a1", "b1"]]);
    expect(plan.moved.map((p) => p.id)).toEqual(["b3"]);
  });
});

describe("mergeModelsInData", () => {
  it("additionne les stocks des designs communs, déplace les autres, ne perd aucune unité", () => {
    const before = base();
    const { data, summary } = merge();
    expect(totalStock(data)).toBe(totalStock(before)); // 3+2+4+5+7 inchangé
    const m = data.products.filter((p) => p.model === "iPhone 12 / 12 Pro");
    expect(m).toHaveLength(3); // Afro (fusionné), Wax, Mali
    expect(m.find((p) => p.design === "Afro").stock).toBe(7); // 3 + 4
    expect(m.find((p) => p.design === "Mali").stock).toBe(5);
    expect(data.products.find((p) => p.id === "b1")).toBeUndefined(); // produit absorbé disparu
    expect(data.products.find((p) => p.id === "c1").model).toBe("iPhone 13"); // les autres modèles intacts
    expect(summary).toMatchObject({ shared: 1, moved: 1, stockMerged: 4, name: "iPhone 12 / 12 Pro" });
  });

  it("re-pointe ventes, livraisons en attente, mouvements et échanges vers le produit conservé", () => {
    const { data } = merge();
    expect(data.sales.find((s) => s.id === "s1").productId).toBe("a1");
    expect(data.sales.find((s) => s.id === "s2").exchangedFrom).toBe("a1");
    expect(data.pendingSales[0].productId).toBe("a1");
    expect(data.movements.find((m) => m.id === "m1").productId).toBe("a1");
    expect(data.movements.find((m) => m.id === "m2").productId).toBe("c1"); // autre produit : intact
    // chaque vente pointe vers un produit qui existe
    const ids = new Set(data.products.map((p) => p.id));
    [...data.sales, ...data.pendingSales, ...data.movements].forEach((x) => expect(ids.has(x.productId)).toBe(true));
    expect(data.sales).toHaveLength(2);
  });

  it("réglages : modèles, alias des deux anciens noms, prix", () => {
    const { data } = merge();
    expect(data.settings.models).toEqual(["iPhone 12 / 12 Pro", "iPhone 13"]);
    expect(data.settings.modelAliases["iPhone 12 / 12 Pro"].sort()).toEqual(["iPhone 12", "iPhone 12 Pro", "iPhone 12 Pro Old"].sort());
    expect(data.settings.modelAliases["iPhone 12 Pro"]).toBeUndefined();
    expect(data.settings.priceSettings.modelPrices).toEqual({ "iPhone 12 / 12 Pro": 3500, "iPhone 13": 4000 });
  });

  it("une commande du site passée avec l'ancien nom est encore reconnue", () => {
    const { data } = merge();
    const order = { items: [{ designName: "Wax", model: "iPhone 12", qty: 1 }, { designName: "Mali", model: "iPhone 12 Pro", qty: 1 }] };
    const r = resolveOrderItems(order, data.products, [], data.settings.modelAliases);
    expect(r.error).toBeUndefined();
    expect(r.items.map((i) => i.prod.model)).toEqual(["iPhone 12 / 12 Pro", "iPhone 12 / 12 Pro"]);
  });

  it("prix différents : le prix choisi est appliqué à tous les produits du modèle", () => {
    const d = base();
    d.settings.priceSettings.modelPrices["iPhone 12 Pro"] = 4500;
    const { data } = merge({ price: 4500 }, d);
    expect(data.settings.priceSettings.modelPrices["iPhone 12 / 12 Pro"]).toBe(4500);
    data.products.filter((p) => p.model === "iPhone 12 / 12 Pro").forEach((p) => expect(p.price).toBe(4500));
    expect(data.products.find((p) => p.id === "c1").price).toBe(3500); // autre modèle intact
  });

  it("mêmes prix : les prix par produit ne sont pas écrasés", () => {
    const d = base();
    d.products[1] = { ...d.products[1], price: 3000 }; // prix perso sur un produit
    const { data } = merge({ price: 9999 }, d);
    expect(data.products.find((p) => p.id === "a2").price).toBe(3000);
  });

  it("peut garder le nom d'un des deux modèles", () => {
    const { data } = merge({ newName: "iPhone 12" });
    expect(data.settings.models).toEqual(["iPhone 12", "iPhone 13"]);
    expect(data.settings.modelAliases["iPhone 12"]).toContain("iPhone 12 Pro");
    expect(data.settings.modelAliases["iPhone 12"]).not.toContain("iPhone 12"); // pas d'alias vers lui-même
  });

  it("garde l'image si seul le produit absorbé en avait une", () => {
    const d = base();
    d.products[2] = { ...d.products[2], imageUrl: "https://img/x.jpg" };
    const { data } = merge({}, d);
    expect(data.products.find((p) => p.id === "a1").imageUrl).toBe("https://img/x.jpg");
  });

  it("refuse les cas invalides sans rien modifier", () => {
    expect(merge({ absorb: "iPhone 12" }).error).toMatch(/différents/);
    expect(merge({ absorb: "Inconnu" }).error).toMatch(/introuvable/i);
    expect(merge({ newName: "  " }).error).toMatch(/nom/i);
    expect(merge({ newName: "iPhone 13" }).error).toMatch(/existe déjà/);
    expect(merge({ price: -5 }).error).toMatch(/Prix/);
  });

  it("n'altère pas les données d'origine (pas de mutation)", () => {
    const d = base();
    const copy = JSON.parse(JSON.stringify(d));
    merge({}, d);
    expect(d).toEqual(copy);
  });
});

describe("hook mergeModels", () => {
  it("persiste le résultat et utilise les réglages en cours d'édition", () => {
    const persist = vi.fn();
    const data = base();
    const { result } = renderHook(() => useStockActions({ data, persist, confirm: async () => true }));
    const editing = { ...data.settings, priceSettings: { modelPrices: { ...data.settings.priceSettings.modelPrices, "iPhone 13": 4100 } } };
    const r = result.current.mergeModels({ keep: "iPhone 12", absorb: "iPhone 12 Pro", newName: "iPhone 12 / 12 Pro", settings: editing });
    expect(r.error).toBeNull();
    const saved = persist.mock.calls[0][0];
    expect(saved.settings.priceSettings.modelPrices["iPhone 13"]).toBe(4100); // modif non enregistrée conservée
    expect(r.settings).toBe(saved.settings);
    expect(totalStock(saved)).toBe(totalStock(data));
  });

  it("n'enregistre rien si la fusion est refusée", () => {
    const persist = vi.fn();
    const { result } = renderHook(() => useStockActions({ data: base(), persist, confirm: async () => true }));
    const r = result.current.mergeModels({ keep: "iPhone 12", absorb: "iPhone 12", newName: "x" });
    expect(r.error).toBeTruthy();
    expect(persist).not.toHaveBeenCalled();
  });
});

describe("mergeModelsInData — alias des produits absorbés (pour l'archive)", () => {
  it("enregistre ancien id → id conservé, et suit les chaînes", () => {
    const products = [
      { id: "k1", model: "iPhone 12", design: "Afro", stock: 1, price: 3500 },
      { id: "a1", model: "iPhone 12 Pro", design: "Afro", stock: 2, price: 3500 },
    ];
    const base = { products, sales: [], pendingSales: [], movements: [], settings: { models: ["iPhone 12", "iPhone 12 Pro"], productAliases: { old0: "a1" } } };
    const res = mergeModelsInData(base, { keep: "iPhone 12", absorb: "iPhone 12 Pro", newName: "iPhone 12 / 12 Pro" });
    expect(res.error).toBeFalsy();
    expect(res.data.settings.productAliases).toEqual({ a1: "k1", old0: "k1" });
  });
});
