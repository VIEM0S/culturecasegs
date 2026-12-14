import { describe, it, expect, vi } from "vitest";

vi.mock("../firebase.js", () => ({
  getDB: () => ({}), doc: vi.fn(), getDocFromServer: vi.fn(), getDocs: vi.fn(), setDoc: vi.fn(), collection: vi.fn(),
}));

import { runArchive, loadArchiveDerived, withTimeout } from "../archiveStore.js";
import { planArchive } from "../archive.js";

const NOW = Date.parse("2027-06-14T10:00:00Z");
const sale = (id, date, o = {}) => ({ id, groupId: o.groupId || id, date, productId: "p1", qty: 1, price: 3500, total: 3500, totalAfterDiscount: 3500, client: "Fatou", phone: "+22376000001", quartier: "ACI", ...o });
const mov = (id, date) => ({ id, productId: "p1", type: "out", qty: 1, reason: "Vente", date });
const baseData = () => ({
  products: [{ id: "p1", model: "iPhone 12", design: "Afro" }],
  sales: [sale("a", "2025-01-10T00:00:00Z"), sale("b", "2025-02-10T00:00:00Z"), sale("live", "2027-12-01T00:00:00Z")],
  movements: [mov("m1", "2025-01-10T00:00:00Z"), mov("m2", "2027-12-01T00:00:00Z")],
  payments: [], pendingSales: [], settings: {},
});

// Faux Firestore en mémoire (même comportement : écrire = remplacer le document)
function fakeIo({ failWriteOn, dropOnWrite, failList } = {}) {
  const store = new Map();
  const writes = [];
  return {
    store, writes,
    readMonth: async (m) => (store.has(m) ? structuredClone(store.get(m)) : null),
    writeDoc: async (id, obj) => {
      if (failWriteOn === id) throw new Error("write refused");
      writes.push(id);
      const copy = structuredClone(obj);
      if (dropOnWrite && id === dropOnWrite) copy.sales = []; // le serveur « perd » des données
      store.set(id, copy);
    },
    listMonthDocs: async () => {
      if (failList) throw new Error("list failed");
      return [...store.entries()].filter(([k]) => /^\d{4}-\d{2}$/.test(k)).map(([, v]) => structuredClone(v));
    },
    readDerived: async () => ({ summary: store.get("_summary") || null, clients: store.get("_clients") || null }),
  };
}

function setup(io, data = baseData()) {
  let current = data;
  const persist = vi.fn((d) => { current = d; });
  return { run: () => runArchive({ getData: () => current, persist, io, now: NOW }), persist, get: () => current };
}

describe("runArchive — chemin heureux", () => {
  it("écrit, vérifie, résume, puis seulement ensuite allège les données vivantes", async () => {
    const io = fakeIo();
    const t = setup(io);
    const r = await t.run();
    expect(r.ok).toBe(true);
    expect([...io.store.keys()].sort()).toEqual(["2025-01", "2025-02", "_clients", "_summary"]);
    expect(io.store.get("2025-01").sales.map((s) => s.id)).toEqual(["a"]);
    expect(io.store.get("_summary").totals).toMatchObject({ sales: 2, revenue: 7000 });
    expect(t.persist).toHaveBeenCalledTimes(1);
    expect(t.get().sales.map((s) => s.id)).toEqual(["live"]);
    expect(t.get().movements.map((m) => m.id)).toEqual(["m2"]);
    // l'ordre compte : les mois et les résumés sont écrits AVANT l'allègement
    expect(io.writes.indexOf("_clients")).toBeGreaterThan(io.writes.indexOf("2025-02"));
  });

  it("relancer ne duplique rien et n'a plus rien à faire", async () => {
    const io = fakeIo();
    const t = setup(io);
    await t.run();
    const again = await t.run();
    expect(again.empty).toBe(true);
    expect(io.store.get("2025-01").sales).toHaveLength(1);
  });

  it("rien à archiver : aucune écriture", async () => {
    const io = fakeIo();
    const t = setup(io, { ...baseData(), sales: [sale("live", "2027-12-01T00:00:00Z")], movements: [] });
    const r = await t.run();
    expect(r.empty).toBe(true);
    expect(io.writes).toEqual([]);
    expect(t.persist).not.toHaveBeenCalled();
  });

  it("une clôture interrompue puis relancée (document déjà présent) fusionne sans doublon", async () => {
    const io = fakeIo();
    const t = setup(io);
    await io.writeDoc("2025-01", { month: "2025-01", sales: [sale("a", "2025-01-10T00:00:00Z")], movements: [], payments: [], labels: {} });
    await t.run();
    expect(io.store.get("2025-01").sales).toHaveLength(1);
    expect(io.store.get("2025-01").movements).toHaveLength(1);
  });

  it("une vente faite PENDANT la clôture n'est pas perdue (retrait par id sur les données actuelles)", async () => {
    const io = fakeIo();
    let current = baseData();
    const persist = vi.fn((d) => { current = d; });
    const slowIo = { ...io, writeDoc: async (id, o) => { await io.writeDoc(id, o); if (id === "2025-01") current = { ...current, sales: [...current.sales, sale("during", "2027-12-14T09:00:00Z")] }; } };
    const r = await runArchive({ getData: () => current, persist, io: slowIo, now: NOW });
    expect(r.ok).toBe(true);
    expect(current.sales.map((s) => s.id).sort()).toEqual(["during", "live"]);
  });
});

describe("runArchive — pannes : jamais de perte de données", () => {
  it("écriture refusée → rien n'est retiré du vivant", async () => {
    const io = fakeIo({ failWriteOn: "2025-02" });
    const t = setup(io);
    const r = await t.run();
    expect(r).toMatchObject({ ok: false, step: "write" });
    expect(t.persist).not.toHaveBeenCalled();
    expect(t.get().sales).toHaveLength(3);
  });

  it("le serveur ne contient pas tout à la relecture → rien n'est retiré", async () => {
    const io = fakeIo({ dropOnWrite: "2025-01" });
    const t = setup(io);
    const r = await t.run();
    expect(r).toMatchObject({ ok: false, step: "verify" });
    expect(r.error).toMatch(/2025-01/);
    expect(t.persist).not.toHaveBeenCalled();
  });

  it("résumés impossibles à écrire → rien n'est retiré (l'archive des mois reste, sans danger)", async () => {
    const io = fakeIo({ failWriteOn: "_summary" });
    const t = setup(io);
    const r = await t.run();
    expect(r).toMatchObject({ ok: false, step: "derived" });
    expect(t.persist).not.toHaveBeenCalled();
    expect(t.get().sales).toHaveLength(3);
  });

  it("lecture de la liste impossible → rien n'est retiré", async () => {
    const io = fakeIo({ failList: true });
    const t = setup(io);
    expect(await t.run()).toMatchObject({ ok: false, step: "derived" });
    expect(t.persist).not.toHaveBeenCalled();
  });

  it("hors ligne → refus immédiat, aucune écriture", async () => {
    const io = fakeIo();
    const t = setup(io);
    const spy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const r = await t.run();
    spy.mockRestore();
    expect(r).toMatchObject({ ok: false, step: "offline" });
    expect(io.writes).toEqual([]);
  });

  it("un mois trop gros pour un document → refus clair avant toute écriture", async () => {
    const io = fakeIo();
    const huge = baseData();
    huge.sales = Array.from({ length: 4000 }, (_, i) => sale("h" + i, "2025-01-10T00:00:00Z", { remarque: "x".repeat(300) }));
    const t = setup(io, huge);
    const r = await t.run();
    expect(r).toMatchObject({ ok: false, step: "prepare" });
    expect(io.writes).toEqual([]);
  });
});

describe("loadArchiveDerived", () => {
  it("ne bloque jamais : refus de lecture → null", async () => {
    const r = await loadArchiveDerived({ readDerived: async () => { throw new Error("permission-denied"); } });
    expect(r).toEqual({ summary: null, clients: null });
  });
});

describe("cohérence plan / exécution", () => {
  it("ce qui est retiré = exactement ce qui était dans le plan", async () => {
    const io = fakeIo();
    const data = baseData();
    const plan = planArchive(data, NOW);
    const t = setup(io, data);
    await t.run();
    expect(data.sales.length - t.get().sales.length).toBe(plan.sales.length);
    expect(data.movements.length - t.get().movements.length).toBe(plan.movements.length);
  });
});

describe("connexion morte (réponse qui ne vient jamais)", () => {
  it("withTimeout : échoue au bout du délai avec un message clair", async () => {
    vi.useFakeTimers();
    const p = withTimeout(new Promise(() => {}), "écriture 2025-01", 1000);
    const caught = p.catch((e) => e.message);
    await vi.advanceTimersByTimeAsync(1001);
    expect(await caught).toMatch(/Le serveur ne répond pas \(écriture 2025-01\)/);
    vi.useRealTimers();
  });

  it("une écriture suspendue ne bloque pas la clôture et rien n'est retiré", async () => {
    vi.useFakeTimers();
    const io = fakeIo();
    io.writeDoc = () => new Promise(() => {});     // le serveur ne répond jamais
    const t = setup(io);
    const run = t.run();
    await vi.advanceTimersByTimeAsync(31_000);
    const r = await run;
    vi.useRealTimers();
    expect(r).toMatchObject({ ok: false, step: "write" });
    expect(r.error).toMatch(/ne répond pas/);
    expect(t.persist).not.toHaveBeenCalled();
    expect(t.get().sales).toHaveLength(3);
  });
});
