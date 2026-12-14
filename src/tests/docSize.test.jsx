import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { valueBytes, docBytes, measureDataDocs, fmtMonthsLeft, FIRESTORE_DOC_LIMIT } from "../docSize.js";
import DbSizeCard from "../DbSizeCard.jsx";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const sale = (i, o = {}) => ({
  id: "s" + i, groupId: "g" + i, date: new Date(NOW - i * 3600_000).toISOString(), productId: "p1", qty: 1, price: 3500,
  total: 3500, totalAfterDiscount: 3500, client: "Fatoumata Diallo", phone: "+22376123456", quartier: "Hamdallaye", remarque: "", ...o,
});
const mov = (i) => ({ id: "m" + i, productId: "p1", type: "out", qty: 1, reason: "Vente", date: new Date(NOW - i * 3600_000).toISOString(), note: "Fatoumata Diallo" });
const base = (o = {}) => ({ products: [], sales: [], pendingSales: [], movements: [], payments: [], settings: { models: ["iPhone 12"] }, ...o });

describe("valueBytes — règle de calcul de Firestore", () => {
  it("chaîne = octets UTF-8 + 1, nombre = 8, booléen/null = 1", () => {
    expect(valueBytes("abc")).toBe(4);
    expect(valueBytes("é")).toBe(3);        // 2 octets UTF-8 + 1
    expect(valueBytes(12345)).toBe(8);
    expect(valueBytes(true)).toBe(1);
    expect(valueBytes(null)).toBe(1);
  });
  it("objet = somme (nom du champ + 1 + valeur) ; tableau = somme des éléments ; undefined ignoré", () => {
    expect(valueBytes({ ab: "x" })).toBe((2 + 1) + 2);          // nom 3 + valeur 2
    expect(valueBytes([1, 2, 3])).toBe(24);
    expect(valueBytes({ a: 1, b: undefined })).toBe(2 + 8);
    expect(valueBytes({ list: [{ q: 1 }] })).toBe((4 + 1) + (1 + 1 + 8));
  });
  it("document = champs + nom du chemin + 32", () => {
    expect(docBytes("data/main", { a: 1 })).toBe(10 + 9 + 32);
  });
});

describe("measureDataDocs", () => {
  it("base vide : quasi vide, niveau ok, aucune croissance", () => {
    const m = measureDataDocs(base(), NOW);
    expect(m.level).toBe("ok");
    expect(m.pct).toBeLessThan(0.01);
    expect(m.monthsLeft).toBe(Infinity);
    expect(fmtMonthsLeft(m.monthsLeft)).toBe("plus de 5 ans");
  });

  it("le document privé (avec noms/téléphones) est plus gros que le public", () => {
    const d = base({ sales: Array.from({ length: 50 }, (_, i) => sale(i)), movements: Array.from({ length: 50 }, (_, i) => mov(i)) });
    const m = measureDataDocs(d, NOW);
    expect(m.private.bytes).toBeGreaterThan(m.public.bytes);
  });

  it("les produits ne comptent pas (ils sont dans d'autres documents)", () => {
    const withProducts = base({ products: Array.from({ length: 2000 }, (_, i) => ({ id: "p" + i, model: "iPhone 12", design: "Afro", stock: 1, price: 3500 })) });
    expect(measureDataDocs(withProducts, NOW).private.bytes).toBe(measureDataDocs(base(), NOW).private.bytes);
  });

  it("seuils : ok < 70 %, warn ≥ 70 %, critical ≥ 90 %", () => {
    const fill = (target) => {
      // une vente avec une remarque géante pour viser un pourcentage précis du document privé
      const empty = measureDataDocs(base({ sales: [sale(1, { remarque: "" })] }), NOW).private.bytes;
      const extra = Math.round(FIRESTORE_DOC_LIMIT * target - empty);
      return measureDataDocs(base({ sales: [sale(1, { remarque: "x".repeat(extra) })] }), NOW);
    };
    expect(fill(0.50).level).toBe("ok");
    expect(fill(0.72).level).toBe("warn");
    expect(fill(0.93).level).toBe("critical");
    expect(fill(0.72).pct).toBeGreaterThan(0.7);
    expect(fill(0.72).pct).toBeLessThan(0.74);
  });

  it("mois restants : d'après le rythme des 90 derniers jours seulement", () => {
    const recent = Array.from({ length: 300 }, (_, i) => sale(i, { date: new Date(NOW - (i % 80) * 86_400_000).toISOString() })); // 300 ventes en < 90 j
    const old = Array.from({ length: 300 }, (_, i) => sale(1000 + i, { date: "2025-01-01T00:00:00Z" }));          // anciennes : ne comptent pas
    const m = measureDataDocs(base({ sales: [...recent, ...old] }), NOW);
    expect(m.private.perMonth).toBeGreaterThan(0);
    const onlyOld = measureDataDocs(base({ sales: old }), NOW);
    expect(onlyOld.private.perMonth).toBe(0);
    expect(onlyOld.monthsLeft).toBe(Infinity);
    // cohérence : octets restants / rythme mensuel
    expect(m.private.monthsLeft).toBeCloseTo((FIRESTORE_DOC_LIMIT - m.private.bytes) / m.private.perMonth, 5);
  });
});

describe("fmtMonthsLeft", () => {
  it("formats lisibles", () => {
    expect(fmtMonthsLeft(0.4)).toBe("moins d'un mois");
    expect(fmtMonthsLeft(7.4)).toBe("environ 7 mois");
    expect(fmtMonthsLeft(30)).toBe("environ 2,5 ans");
    expect(fmtMonthsLeft(200)).toBe("plus de 5 ans");
    expect(fmtMonthsLeft(Infinity)).toBe("plus de 5 ans");
  });
});

describe("DbSizeCard (onglet Backup)", () => {
  it("base saine : deux jauges, message rassurant", () => {
    render(<DbSizeCard data={base({ sales: [sale(1)] })} />);
    expect(screen.getAllByRole("progressbar")).toHaveLength(2);
    expect(screen.getByText(/Tout va bien/)).toBeTruthy();
  });

  it("base presque pleine : alerte visible avec le pourcentage", () => {
    const empty = measureDataDocs(base({ sales: [sale(1)] }), NOW).private.bytes;
    const big = base({ sales: [sale(1, { remarque: "x".repeat(Math.round(FIRESTORE_DOC_LIMIT * 0.75 - empty)) })] });
    render(<DbSizeCard data={big} />);
    expect(screen.getByText(/il sera bientôt temps d'archiver/)).toBeTruthy();
    expect(screen.queryByText(/Tout va bien/)).toBeNull();
    const bar = screen.getByRole("progressbar", { name: /Document privé/ });
    expect(Number(bar.getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(74);
  });

  it("niveau critique : message d'urgence", () => {
    const empty = measureDataDocs(base({ sales: [sale(1)] }), NOW).private.bytes;
    render(<DbSizeCard data={base({ sales: [sale(1, { remarque: "x".repeat(Math.round(FIRESTORE_DOC_LIMIT * 0.95 - empty)) })] })} />);
    expect(screen.getByText(/presque pleine/)).toBeTruthy();
  });
});
