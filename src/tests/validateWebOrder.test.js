import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

// Firestore est simulé : on teste la logique de validation d'une commande du
// site (doublons de vente, nouvelle tentative), pas Firebase.
const updateDoc = vi.fn();
vi.mock("firebase/firestore", () => ({
  collection: vi.fn(), query: vi.fn(), where: vi.fn(), orderBy: vi.fn(), onSnapshot: vi.fn(() => () => {}),
  updateDoc: (...a) => updateDoc(...a), doc: vi.fn(() => ({})), serverTimestamp: vi.fn(() => "TS"),
  getDocs: vi.fn(async () => ({ docs: [] })), addDoc: vi.fn(), deleteDoc: vi.fn(),
}));
vi.mock("../firebase.js", () => ({ getDB: () => ({}) }));

import { useWebOrders } from "../useWebOrders.js";

const data = {
  products: [{ id: "p1", model: "iPhone 12", design: "Afro", stock: 5, price: 3500 }],
  settings: { designs: [], modelAliases: {} },
};
const order = { id: "o1", delivery: false, client: { nom: "Awa", tel: "76123456" }, items: [{ designName: "Afro", model: "iPhone 12", qty: 1 }] };

function setup() {
  const addSale = vi.fn();
  const toast = vi.fn();
  const { result } = renderHook(() => useWebOrders({ data, addSale, toast, enabled: false }));
  return { result, addSale, toast };
}

beforeEach(() => { updateDoc.mockReset(); });

describe("validateWebOrder", () => {
  it("cas normal : une vente enregistrée, commande marquée acceptée", async () => {
    updateDoc.mockResolvedValue();
    const { result, addSale } = setup();
    let ok; await act(async () => { ok = await result.current.validateWebOrder(order); });
    expect(ok).toBe(true);
    expect(addSale).toHaveBeenCalledTimes(1);
    expect(addSale.mock.calls[0][0][0]).toMatchObject({ productId: "p1", qty: 1, webOrderId: "o1", pendingPayment: true });
    expect(updateDoc.mock.calls[0][1]).toMatchObject({ status: "accepted" });
  });

  it("double clic (2 appels dans la même frame) : la vente n'est enregistrée qu'UNE fois", async () => {
    let release; updateDoc.mockReturnValue(new Promise((r) => { release = r; }));
    const { result, addSale } = setup();
    let a, b;
    await act(async () => {
      const p1 = result.current.validateWebOrder(order);
      const p2 = result.current.validateWebOrder(order);
      b = await p2;           // le second appel est refusé tout de suite
      release();
      a = await p1;
    });
    expect(a).toBe(true);
    expect(b).toBe(false);
    expect(addSale).toHaveBeenCalledTimes(1);
  });

  it("échec réseau APRÈS l'enregistrement : « réessaie » ne crée pas de vente en double", async () => {
    updateDoc.mockRejectedValueOnce(new Error("permission-denied")).mockResolvedValue();
    const { result, addSale, toast } = setup();

    let first; await act(async () => { first = await result.current.validateWebOrder(order); });
    expect(first).toBe(false);
    expect(toast.mock.calls.at(-1)[0]).toMatch(/Erreur lors de la validation/);
    expect(addSale).toHaveBeenCalledTimes(1); // vente déjà enregistrée, stock déjà déduit

    let second; await act(async () => { second = await result.current.validateWebOrder(order); });
    expect(second).toBe(true);
    expect(addSale).toHaveBeenCalledTimes(1);     // toujours UNE seule vente
    expect(updateDoc).toHaveBeenCalledTimes(2);   // mais la commande est bien marquée la 2e fois
  });

  it("commande qui ne se résout pas (stock insuffisant) : rien n'est enregistré", async () => {
    const { result, addSale, toast } = setup();
    const big = { ...order, items: [{ designName: "Afro", model: "iPhone 12", qty: 99 }] };
    let ok; await act(async () => { ok = await result.current.validateWebOrder(big); });
    expect(ok).toBe(false);
    expect(addSale).not.toHaveBeenCalled();
    expect(updateDoc).not.toHaveBeenCalled();
    expect(toast.mock.calls.at(-1)[0]).toMatch(/Stock insuffisant/);
  });
});
