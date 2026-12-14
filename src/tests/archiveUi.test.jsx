import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";

vi.mock("../firebase.js", () => ({
  getDB: () => ({}), doc: vi.fn(), getDocFromServer: vi.fn(), getDocs: vi.fn(), setDoc: vi.fn(), collection: vi.fn(),
  getDoc: vi.fn(), onSnapshot: vi.fn(), writeBatch: vi.fn(), addDoc: vi.fn(),
}));
vi.mock("../data.js", async (orig) => ({ ...(await orig()), exportData: vi.fn() }));
const runArchive = vi.fn();
vi.mock("../archiveStore.js", () => ({ runArchive: (...a) => runArchive(...a), loadArchiveDerived: vi.fn() }));
vi.mock("recharts", () => {
  const Null = () => null;
  return { Area: Null, AreaChart: Null, Bar: Null, BarChart: Null, CartesianGrid: Null, ResponsiveContainer: Null, Tooltip: Null, XAxis: Null, YAxis: Null };
});

import ArchiveCard from "../ArchiveCard.jsx";
import HistoryPage from "../HistoryPage.jsx";
import { exportData } from "../data.js";
import { rebuildDerived } from "../archive.js";

const sale = (id, date, o = {}) => ({ id, groupId: id, date, productId: "p1", qty: 1, price: 3500, total: 3500, totalAfterDiscount: 3500, client: "Fatou", phone: "+22376000001", quartier: "ACI", ...o });
const products = [{ id: "p1", model: "iPhone 12", design: "Afro", stock: 3, price: 3500 }];
const withOld = { products, sales: [sale("a", "2020-01-10T00:00:00Z"), sale("b", new Date().toISOString())], movements: [], payments: [], pendingSales: [], settings: {} };
const noOld = { ...withOld, sales: [sale("b", new Date().toISOString())] };

beforeEach(() => { runArchive.mockReset(); vi.mocked(exportData).mockReset(); });

describe("ArchiveCard", () => {
  it("rien à ranger : bouton désactivé et message rassurant", () => {
    render(<ArchiveCard data={noOld} archive={null} getData={() => noOld} onPersist={() => {}} confirm={async () => true} />);
    expect(screen.getByText(/Rien à ranger/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Clôturer/ }).disabled).toBe(true);
  });

  it("refus dans la confirmation : aucune sauvegarde, aucune clôture", async () => {
    render(<ArchiveCard data={withOld} archive={null} getData={() => withOld} onPersist={() => {}} confirm={async () => false} />);
    fireEvent.click(screen.getByRole("button", { name: /Clôturer/ }));
    expect(runArchive).not.toHaveBeenCalled();
    expect(exportData).not.toHaveBeenCalled();
  });

  it("confirmation : télécharge d'abord la sauvegarde, puis clôture, puis recharge les totaux", async () => {
    runArchive.mockResolvedValue({ ok: true, plan: { sales: [1] } });
    const onArchived = vi.fn();
    const order = [];
    vi.mocked(exportData).mockImplementation(() => order.push("backup"));
    runArchive.mockImplementation(async () => { order.push("archive"); return { ok: true, plan: { sales: [1] } }; });
    render(<ArchiveCard data={withOld} archive={null} getData={() => withOld} onPersist={() => {}} onArchived={onArchived} confirm={async () => true} />);
    fireEvent.click(screen.getByRole("button", { name: /Clôturer/ }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/Terminé/));
    expect(order).toEqual(["backup", "archive"]);
    expect(onArchived).toHaveBeenCalled();
  });

  it("échec : message clair, et on dit que rien n'a été retiré", async () => {
    runArchive.mockResolvedValue({ ok: false, step: "verify", error: "Vérification échouée : 2025-01 : 1 sales" });
    render(<ArchiveCard data={withOld} archive={null} getData={() => withOld} onPersist={() => {}} confirm={async () => true} />);
    fireEvent.click(screen.getByRole("button", { name: /Clôturer/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/rien n'a été retiré/);
    expect(alert.textContent).toMatch(/Vérification échouée/);
  });

  it("crédit ancien impayé : signalé, jamais rangé", () => {
    const credit = { ...withOld, sales: [sale("c", "2020-01-10T00:00:00Z", { groupId: "gc", paid: false, total: 7000, totalAfterDiscount: 7000 })] };
    render(<ArchiveCard data={credit} archive={null} getData={() => credit} onPersist={() => {}} confirm={async () => true} />);
    expect(screen.getByText(/restent dans la liste active/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Clôturer/ }).disabled).toBe(true);
  });
});

describe("HistoryPage avec archive", () => {
  const archivedDocs = [{ month: "2020-01", sales: [sale("o1", "2020-01-10T00:00:00Z", { client: "Awa", phone: "+22370000009", quartier: "Badalabougou", total: 30000, totalAfterDiscount: 30000 })], movements: [], payments: [] }];
  const archive = { summary: null, clients: rebuildDerived(archivedDocs).clients };

  it("un client dont tout est archivé reste visible, avec son total et son segment VIP", () => {
    render(<HistoryPage data={{ ...noOld }} archive={archive} />);
    expect(screen.getByText("Awa")).toBeTruthy();
    expect(screen.getByText(/⭐ VIP/, { selector: "span" })).toBeTruthy(); // 30 000 FCFA ≥ 25 000
  });

  it("un client avec ventes vivantes ET archivées : achats et totaux additionnés", () => {
    const arch = { summary: null, clients: rebuildDerived([{ month: "2020-01", sales: [sale("o2", "2020-01-10T00:00:00Z", { total: 3500, totalAfterDiscount: 3500 })], movements: [], payments: [] }]).clients };
    render(<HistoryPage data={{ ...noOld }} archive={arch} />);
    expect(screen.getByText(/2 achats · 2 articles/)).toBeTruthy();
  });

  it("sans archive : comportement inchangé", () => {
    render(<HistoryPage data={{ ...noOld }} />);
    expect(screen.getByText(/1 achat · 1 article/)).toBeTruthy();
  });
});

import Reports from "../Reports.jsx";

describe("Reports avec archive", () => {
  const live = [sale("b", new Date().toISOString(), { total: 3500, totalAfterDiscount: 3500 })];
  const summary = { totals: { sales: 24, revenue: 100000, units: 30, discounts: 500 }, byProduct: { p1: [30, 100000] }, months: { "2020-01": { revenue: 100000 } } };

  it("Nb ventes = vivantes + archivées ; sans archive = seulement les vivantes", () => {
    const { unmount } = render(<Reports data={{ ...noOld, sales: live }} archive={{ summary, clients: null }} />);
    const stat = (label) => screen.getByText(label).nextSibling.textContent;
    expect(stat("Nb ventes")).toBe("25");
    expect(stat("Unités vendues")).toBe("31");
    expect(stat("CA net total").replace(/\D/g, "")).toBe("103500");
    unmount();
    render(<Reports data={{ ...noOld, sales: live }} />);
    expect(stat("Nb ventes")).toBe("1");
    expect(stat("CA net total").replace(/\D/g, "")).toBe("3500");
  });
});

describe("ArchiveCard — libellé de la période", () => {
  const two = { ...withOld, sales: [sale("a", "2020-01-10T00:00:00Z"), sale("c", "2020-03-10T00:00:00Z")] };
  it("un seul mois : « mai », sans flèche ni « de … à »", async () => {
    const confirm = vi.fn(async () => false);
    render(<ArchiveCard data={withOld} archive={null} getData={() => withOld} onPersist={() => {}} confirm={confirm} />);
    expect(screen.getByText(/paiement\(s\) — janv\. 2020\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Clôturer/ }));
    expect(confirm.mock.calls[0][0]).toMatch(/\(janv\. 2020\) \?/);
    expect(confirm.mock.calls[0][0]).not.toMatch(/→/);
  });
  it("plusieurs mois : début → fin", () => {
    const confirm = vi.fn(async () => false);
    render(<ArchiveCard data={two} archive={null} getData={() => two} onPersist={() => {}} confirm={confirm} />);
    expect(screen.getByText(/de janv\. 2020 à mars 2020/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Clôturer/ }));
    expect(confirm.mock.calls[0][0]).toMatch(/\(janv\. 2020 → mars 2020\) \?/);
  });
});
