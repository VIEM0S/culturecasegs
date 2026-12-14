import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import StockPage from "../StockPage.jsx";

const movements = Array.from({ length: 250 }, (_, i) => ({
  id: "m" + i, productId: "p1", type: i % 2 ? "in" : "out", qty: 1, reason: i % 2 ? "Approvisionnement" : "Vente",
  date: new Date(2026, 0, 1, 0, i).toISOString(), note: "",
}));
const data = {
  products: [{ id: "p1", model: "iPhone 12", design: "Afro", stock: 5, price: 3500 }],
  movements, sales: [], settings: { models: ["iPhone 12"], designs: [] },
};
const rows = () => document.querySelectorAll("tbody tr").length;

describe("Mouvements de stock — historique long", () => {
  it("affiche les 100 plus récents, puis « Afficher plus » en ajoute 100", () => {
    render(<StockPage data={data} onMove={() => {}} />);
    expect(rows()).toBe(100);
    fireEvent.click(screen.getByRole("button", { name: /Afficher plus \(150 mouvements restants\)/ }));
    expect(rows()).toBe(200);
    fireEvent.click(screen.getByRole("button", { name: /Afficher plus \(50 mouvements restants\)/ }));
    expect(rows()).toBe(250);
    expect(screen.queryByRole("button", { name: /Afficher plus/ })).toBeNull();
  });

  it("changer le filtre repart à 100 lignes", () => {
    render(<StockPage data={data} onMove={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /Afficher plus/ }));
    expect(rows()).toBe(200);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "in" } }); // 125 entrées
    expect(rows()).toBe(100);
    expect(screen.getByRole("button", { name: /25 mouvements restants/ })).toBeTruthy();
  });

  it("le plus récent est en premier", () => {
    render(<StockPage data={data} onMove={() => {}} />);
    const first = document.querySelector("tbody tr");
    expect(first.textContent).toMatch(/Entrée/); // m249 (impair) = le plus récent
  });
});
