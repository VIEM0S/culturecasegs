import { describe, it, expect } from "vitest";
import {
  cutoffMonth, clientKeyOf, planArchive, buildMonthDocs, mergeMonthDoc, findMissing,
  rebuildDerived, removeArchived, productTotals, grandTotals, resolveProductId,
} from "../archive.js";
import { computeCreances } from "../utils.js";

const NOW = Date.parse("2027-06-14T10:00:00Z");   // fenêtre vivante de 6 mois : à partir de 2026-12
const sale = (id, date, o = {}) => ({
  id, groupId: o.groupId || id, date, productId: "p1", qty: 1, price: 3500, total: 3500, totalAfterDiscount: 3500,
  client: "Fatou", phone: "+22376000001", quartier: "ACI", ...o,
});
const mov = (id, date) => ({ id, productId: "p1", type: "out", qty: 1, reason: "Vente", date, note: "Fatou" });
const pay = (id, groupId, date, amount) => ({ id, groupId, amount, date });
const products = [{ id: "p1", model: "iPhone 12", design: "Afro" }, { id: "p2", model: "iPhone 13", design: "Wax" }];

const data = (o = {}) => ({ products, sales: [], pendingSales: [], movements: [], payments: [], settings: {}, ...o });

describe("cutoffMonth", () => {
  it("N mois avant le mois courant (UTC) ; 6 par défaut", () => {
    expect(cutoffMonth(NOW)).toBe("2026-12");
    expect(cutoffMonth(Date.parse("2027-12-14T10:00:00Z"), 12)).toBe("2026-12");
    expect(cutoffMonth(Date.parse("2027-01-05T00:00:00Z"), 12)).toBe("2026-01");
    expect(cutoffMonth(Date.parse("2027-12-31T23:59:59Z"), 12)).toBe("2026-12");
    expect(cutoffMonth(Date.parse("2027-03-01T00:00:00Z"), 12)).toBe("2026-03");
  });
});

describe("clientKeyOf", () => {
  it("téléphone > nom+quartier > anonyme", () => {
    expect(clientKeyOf({ phone: " +223 1 ", client: "A" })).toBe("phone::+223 1");
    expect(clientKeyOf({ client: " Oumou ", quartier: " ACI " })).toBe("name::Oumou::aci");
    expect(clientKeyOf({})).toBeNull();
  });
});

describe("planArchive — quoi archiver", () => {
  it("ne prend que les mois ENTIERS plus vieux que la fenêtre", () => {
    const d = data({
      sales: [sale("a", "2026-11-30T23:59:59Z"), sale("b", "2026-12-01T00:00:00Z"), sale("c", "2027-12-01T00:00:00Z")],
      movements: [mov("m1", "2026-11-15T00:00:00Z"), mov("m2", "2026-12-02T00:00:00Z")],
    });
    const p = planArchive(d, NOW);
    expect(p.sales.map((s) => s.id)).toEqual(["a"]);
    expect(p.movements.map((m) => m.id)).toEqual(["m1"]);
    expect(p.months).toEqual(["2026-11"]);
    expect(p.cutoff).toBe("2026-12");
  });

  it("un achat multi-lignes dont une ligne est récente reste ENTIER dans le vivant", () => {
    const d = data({ sales: [sale("a1", "2026-11-30T10:00:00Z", { groupId: "g" }), sale("a2", "2026-12-01T10:00:00Z", { groupId: "g" })] });
    expect(planArchive(d, NOW).sales).toHaveLength(0);
  });

  it("une vente à crédit pas entièrement réglée n'est JAMAIS archivée (la dette reste visible)", () => {
    const credit = sale("c1", "2025-03-10T10:00:00Z", { groupId: "gc", paid: false, total: 7000, totalAfterDiscount: 7000 });
    const d = data({ sales: [credit], payments: [pay("p1", "gc", "2025-04-01T00:00:00Z", 2000)] });
    const p = planArchive(d, NOW);
    expect(p.sales).toHaveLength(0);
    expect(p.payments).toHaveLength(0);
    expect(p.blockedCredits).toBe(1);
    expect(p.blockedAmount).toBe(5000);
  });

  it("crédit entièrement réglé : archivé AVEC ses paiements, même récents", () => {
    const credit = sale("c1", "2025-03-10T10:00:00Z", { groupId: "gc", paid: false, total: 7000, totalAfterDiscount: 7000 });
    const d = data({ sales: [credit], payments: [pay("p1", "gc", "2025-04-01T00:00:00Z", 2000), pay("p2", "gc", "2027-12-10T00:00:00Z", 5000)] });
    const p = planArchive(d, NOW);
    expect(p.sales).toHaveLength(1);
    expect(p.payments.map((x) => x.id).sort()).toEqual(["p1", "p2"]);
    expect(p.blockedCredits).toBe(0);
  });

  it("les livraisons en attente (pendingSales) ne sont jamais touchées", () => {
    const d = data({ pendingSales: [sale("x", "2025-01-01T00:00:00Z")] });
    expect(planArchive(d, NOW).isEmpty).toBe(true);
  });

  it("vieux paiement orphelin (vente annulée) : archivé ; paiement d'une vente vivante : gardé", () => {
    const d = data({
      sales: [sale("live", "2027-11-01T00:00:00Z", { groupId: "glive", paid: false, total: 5000, totalAfterDiscount: 5000 })],
      payments: [pay("o1", "gone", "2025-05-01T00:00:00Z", 1000), pay("l1", "glive", "2025-05-01T00:00:00Z", 500)],
    });
    expect(planArchive(d, NOW).payments.map((x) => x.id)).toEqual(["o1"]);
  });

  it("date absente ou invalide : jamais archivée (on ne devine pas)", () => {
    const d = data({ sales: [sale("a", undefined), sale("b", "n'importe quoi")], movements: [mov("m", "")] });
    expect(planArchive(d, NOW).isEmpty).toBe(true);
  });
});

describe("buildMonthDocs / mergeMonthDoc / findMissing", () => {
  const d = data({
    sales: [sale("a", "2025-01-10T00:00:00Z"), sale("b", "2025-02-10T00:00:00Z", { productId: "p2" })],
    movements: [mov("m1", "2025-01-11T00:00:00Z")],
  });
  const plan = planArchive(d, NOW);
  const docs = buildMonthDocs(plan, products, NOW);

  it("un document par mois, avec le nom des produits", () => {
    expect(Object.keys(docs).sort()).toEqual(["2025-01", "2025-02"]);
    expect(docs["2025-01"].sales).toHaveLength(1);
    expect(docs["2025-01"].movements).toHaveLength(1);
    expect(docs["2025-01"].labels).toEqual({ p1: "iPhone 12 — Afro" });
    expect(docs["2025-02"].labels).toEqual({ p2: "iPhone 13 — Wax" });
  });

  it("fusionner deux fois ne duplique rien (relancer une clôture est sans danger)", () => {
    const once = mergeMonthDoc(docs["2025-01"], docs["2025-01"]);
    expect(once.sales).toHaveLength(1);
    expect(once.movements).toHaveLength(1);
    const extra = { ...docs["2025-01"], sales: [sale("z", "2025-01-20T00:00:00Z")], movements: [], payments: [] };
    expect(mergeMonthDoc(docs["2025-01"], extra).sales.map((s) => s.id)).toEqual(["a", "z"]);
  });

  it("détecte ce qui manque à la relecture du serveur", () => {
    expect(findMissing(docs, docs)).toEqual([]);
    expect(findMissing(docs, { "2025-01": docs["2025-01"] })).toEqual(["2025-02 (document absent)"]);
    const lossy = { ...docs, "2025-01": { ...docs["2025-01"], sales: [] } };
    expect(findMissing(docs, lossy)).toEqual(["2025-01 : 1 sales"]);
  });
});

describe("rebuildDerived — résumés reconstruits depuis l'archive", () => {
  const docs = [
    { month: "2025-01", sales: [sale("a", "2025-01-10", { qty: 2, total: 7000, totalAfterDiscount: 6000, discountAmount: 1000 }), sale("b", "2025-01-12", { groupId: "g2", client: "Awa", phone: "", quartier: "Hamdallaye" })], movements: [mov("m", "2025-01-10")], payments: [] },
    { month: "2025-02", sales: [sale("c", "2025-02-01"), sale("d", "2025-02-02", { client: "", phone: "", quartier: "" })], movements: [], payments: [pay("p", "g", "2025-02-05", 100)] },
  ];
  const { summary, clients } = rebuildDerived(docs);

  it("totaux par mois et généraux", () => {
    expect(summary.months["2025-01"]).toMatchObject({ sales: 2, units: 3, revenue: 9500, discounts: 1000, groups: 2 });
    expect(summary.totals).toMatchObject({ sales: 4, units: 5, revenue: 9500 + 7000, discounts: 1000, movements: 1, payments: 1 });
    expect(summary.byProduct.p1).toEqual([5, 16500]);
  });

  it("clients : regroupés par téléphone ; anonymes ignorés ; nb d'achats = nb de groupes", () => {
    expect(Object.keys(clients.clients).sort()).toEqual(["name::Awa::hamdallaye", "phone::+22376000001"]);
    const fatou = clients.clients["phone::+22376000001"];
    // ventes a (2 unités, 6 000 après remise) et c (1 unité, 3 500) : deux achats distincts
    expect(fatou).toMatchObject({ n: "Fatou", a: 3, t: 9500, c: 2 });
    expect(fatou.d).toBe("2025-02-01");
  });

  it("reconstruire donne toujours le même résultat (aucun double comptage)", () => {
    const again = rebuildDerived(docs);
    expect(again.summary.totals).toEqual(summary.totals);
    expect(again.clients.clients).toEqual(clients.clients);
  });
});

describe("invariants : vivant + archive = avant", () => {
  const many = Array.from({ length: 200 }, (_, i) => sale("s" + i, new Date(Date.UTC(2025, i % 24, 1 + (i % 27))).toISOString(), { qty: 1 + (i % 3), total: 3500 * (1 + (i % 3)), totalAfterDiscount: 3000 * (1 + (i % 3)), productId: i % 2 ? "p1" : "p2", phone: "+2237600" + (i % 17) }));
  const movs = Array.from({ length: 300 }, (_, i) => mov("m" + i, new Date(Date.UTC(2025, i % 24, 1 + (i % 27))).toISOString()));
  const before = data({ sales: many, movements: movs });
  const plan = planArchive(before, NOW);
  const docs = buildMonthDocs(plan, products, NOW);
  const after = removeArchived(before, plan);
  const { summary } = rebuildDerived(Object.values(docs));

  it("rien ne se perd, rien ne se duplique", () => {
    expect(after.sales.length + plan.sales.length).toBe(before.sales.length);
    expect(after.movements.length + plan.movements.length).toBe(before.movements.length);
    const archivedIds = new Set(Object.values(docs).flatMap((d) => d.sales.map((s) => s.id)));
    after.sales.forEach((s) => expect(archivedIds.has(s.id)).toBe(false));
    expect(plan.sales.length).toBeGreaterThan(0);
    expect(after.sales.length).toBeGreaterThan(0);
  });

  it("CA, unités et remises identiques avant / après (vivant + résumé)", () => {
    const b = grandTotals(before.sales, null);
    const a = grandTotals(after.sales, summary);
    expect(a).toEqual(b);
  });

  it("top produits identique avant / après", () => {
    expect(productTotals(after.sales, summary, {})).toEqual(productTotals(before.sales, null, {}));
  });

  it("créances : aucune dette ne disparaît", () => {
    expect(computeCreances(after.sales, after.payments)).toEqual(computeCreances(before.sales, before.payments));
  });

  it("removeArchived retire par id : une vente ajoutée entre-temps est conservée", () => {
    const newer = sale("fresh", "2027-12-14T09:00:00Z");
    const out = removeArchived({ ...before, sales: [...before.sales, newer] }, plan);
    expect(out.sales.some((s) => s.id === "fresh")).toBe(true);
  });
});

describe("lecture : alias de produits fusionnés", () => {
  it("l'archive d'un produit absorbé est comptée sur le produit conservé", () => {
    const summary = { byProduct: { old: [3, 9000], p1: [1, 3000] }, totals: {} };
    const t = productTotals([sale("a", "2027-12-01", { productId: "p1" })], summary, { old: "p1" });
    expect(t.p1).toEqual({ qty: 5, revenue: 3500 + 9000 + 3000 });
    expect(t.old).toBeUndefined();
    expect(resolveProductId({ old: "p1" }, "old")).toBe("p1");
    expect(resolveProductId(undefined, "x")).toBe("x");
  });
});
