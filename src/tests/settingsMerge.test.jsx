import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

// SettingsPage importe data.js → firebase.js (plante sans vraies clés) et
// googleSheets.js (réseau) : on les isole, on teste l'écran lui-même.
vi.mock("../firebase.js", () => ({
  getDB: () => ({}), doc: vi.fn(), getDocFromServer: vi.fn(), onSnapshot: vi.fn(), writeBatch: vi.fn(),
}));
vi.mock("../googleSheets.js", () => ({ getLocalSnapshot: () => null }));

import SettingsPage from "../SettingsPage.jsx";

const makeData = (prices) => ({
  products: [
    { id: "a1", model: "iPhone 12", design: "Afro", designId: "D1", stock: 3, price: 3500 },
    { id: "b1", model: "iPhone 12 Pro", design: "Afro", designId: "D1", stock: 4, price: 3500 },
    { id: "b2", model: "iPhone 12 Pro", design: "Mali", designId: "D2", stock: 1, price: 3500 },
  ],
  sales: [], pendingSales: [], movements: [], payments: [],
  settings: {
    models: ["iPhone 12", "iPhone 12 Pro"],
    designs: [{ id: "D1", name: "Afro", image: "" }, { id: "D2", name: "Mali", image: "" }],
    priceSettings: { modelPrices: prices, volumeDiscounts: [] },
  },
});

function open(prices, onMergeModels) {
  render(<SettingsPage data={makeData(prices)} onSave={() => {}} onPersist={() => {}} onSaveProduct={() => {}} onMergeModels={onMergeModels} confirm={async () => true} />);
  fireEvent.click(screen.getByRole("button", { name: /Modèles/ }));
  fireEvent.click(screen.getByRole("button", { name: /Fusionner deux modèles/ }));
}

describe("Réglages → Fusionner deux modèles", () => {
  it("propose le nom par défaut, montre l'aperçu et envoie la fusion (mêmes prix : pas de champ prix)", () => {
    const onMerge = vi.fn(() => ({ error: null, settings: makeData({}).settings, summary: { name: "iPhone 12 / 12 Pro", shared: 1, moved: 1, stockMerged: 4 } }));
    open({ "iPhone 12": 3500, "iPhone 12 Pro": 3500 }, onMerge);

    expect(screen.getByDisplayValue("iPhone 12 / 12 Pro")).toBeTruthy();
    expect(screen.queryByText(/n'avaient pas le même prix/)).toBeNull();
    expect(screen.getByText(/design\(s\) en commun/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Fusionner" }));
    expect(onMerge).toHaveBeenCalledTimes(1);
    expect(onMerge.mock.calls[0][0]).toMatchObject({ keep: "iPhone 12", absorb: "iPhone 12 Pro", newName: "iPhone 12 / 12 Pro", price: null });
    expect(screen.getByText(/regroupé/)).toBeTruthy(); // message de réussite
  });

  it("prix différents : demande le prix (pré-rempli avec le plus élevé) et le transmet", () => {
    const onMerge = vi.fn(() => ({ error: null, settings: makeData({}).settings, summary: { name: "x", shared: 1, moved: 1, stockMerged: 4 } }));
    open({ "iPhone 12": 3500, "iPhone 12 Pro": 4500 }, onMerge);

    const price = screen.getByDisplayValue("4500");
    expect(price).toBeTruthy();
    fireEvent.change(price, { target: { value: "4000" } });
    fireEvent.click(screen.getByRole("button", { name: "Fusionner" }));
    expect(onMerge.mock.calls[0][0].price).toBe(4000);
  });

  it("bouton désactivé si le nom est vide ; erreur du moteur affichée sans fermer la fenêtre", () => {
    const onMerge = vi.fn(() => ({ error: "Un modèle « X » existe déjà." }));
    open({ "iPhone 12": 3500, "iPhone 12 Pro": 3500 }, onMerge);

    const nameInput = screen.getByDisplayValue("iPhone 12 / 12 Pro");
    fireEvent.change(nameInput, { target: { value: "  " } });
    expect(screen.getByRole("button", { name: "Fusionner" }).disabled).toBe(true);

    fireEvent.change(nameInput, { target: { value: "X" } });
    fireEvent.click(screen.getByRole("button", { name: "Fusionner" }));
    expect(screen.getByText("Un modèle « X » existe déjà.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fusionner" })).toBeTruthy(); // fenêtre toujours ouverte
  });
});
