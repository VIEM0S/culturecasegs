import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, act, renderHook } from "@testing-library/react";
import { shouldApplyRemote, ECHO_WINDOW_MS } from "../syncGuard.js";
import { useSaveTracker, SLOW_MS } from "../useSaveTracker.js";
import UnsentBanner from "../UnsentBanner.jsx";

afterEach(() => vi.useRealTimers());

describe("shouldApplyRemote — que fait-on d'une mise à jour reçue du serveur ?", () => {
  const now = 1_000_000;
  it("changement d'un autre appareil, aucune écriture locale récente : appliqué", () => {
    expect(shouldApplyRemote({ pendingWrites: false, lastLocalWriteAt: 0, now })).toBe(true);
    expect(shouldApplyRemote({ pendingWrites: false, lastLocalWriteAt: now - ECHO_WINDOW_MS - 1, now })).toBe(true);
  });
  it("écho de nos propres écritures pas encore confirmées : ignoré (l'écran est déjà à jour)", () => {
    expect(shouldApplyRemote({ pendingWrites: true, lastLocalWriteAt: 0, now })).toBe(false);
  });
  it("juste après une sauvegarde : ignoré (évite de réafficher l'état précédent)", () => {
    expect(shouldApplyRemote({ pendingWrites: false, lastLocalWriteAt: now - 500, now })).toBe(false);
  });
  it("CAS DU BUG : sauvegarde bloquée depuis longtemps — on n'ignore plus tout, seulement l'écho en attente", () => {
    // Avant : ignoré indéfiniment tant que la sauvegarde n'était pas terminée.
    expect(shouldApplyRemote({ pendingWrites: false, lastLocalWriteAt: now - 10 * 60_000, now })).toBe(true);
  });
});

describe("useSaveTracker", () => {
  it("sauvegarde rapide : aucun bandeau", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useSaveTracker());
    let done;
    act(() => { result.current.track(new Promise((r) => { done = r; })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(SLOW_MS - 100); });
    expect(result.current.unsent).toBe(0);
    await act(async () => { done(); await vi.advanceTimersByTimeAsync(SLOW_MS * 2); });
    expect(result.current.unsent).toBe(0);
  });

  it("sauvegarde bloquée : compte les opérations en attente, puis revient à 0 quand le serveur confirme", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useSaveTracker());
    const resolvers = [];
    act(() => { result.current.track(new Promise((r) => resolvers.push(r))); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    act(() => { result.current.track(new Promise((r) => resolvers.push(r))); });
    await act(async () => { await vi.advanceTimersByTimeAsync(SLOW_MS - 500); }); // t = 3,5 s : la 1re a dépassé 3 s, la 2e (posée à 1 s) pas encore
    expect(result.current.unsent).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });  // t = 4,5 s
    expect(result.current.unsent).toBe(2);
    await act(async () => { resolvers[0](); await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.unsent).toBe(1);
    await act(async () => { resolvers[1](); await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.unsent).toBe(0);
  });

  it("échec : le compteur redescend aussi (pas de bandeau fantôme)", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useSaveTracker());
    let fail;
    act(() => { result.current.track(new Promise((_, rej) => { fail = rej; })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(SLOW_MS + 10); });
    expect(result.current.unsent).toBe(1);
    await act(async () => { fail(new Error("x")); await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.unsent).toBe(0);
  });
});

describe("UnsentBanner", () => {
  it("rien à 0", () => {
    const { container } = render(<UnsentBanner count={0} />);
    expect(container.firstChild).toBeNull();
  });
  it("singulier et pluriel, avec la consigne", () => {
    const { rerender } = render(<UnsentBanner count={1} />);
    expect(screen.getByRole("alert").textContent).toMatch(/1 opération pas encore envoyée/);
    expect(screen.getByRole("alert").textContent).toMatch(/Ne ferme pas l'appli/);
    rerender(<UnsentBanner count={3} />);
    expect(screen.getByRole("alert").textContent).toMatch(/3 opérations pas encore envoyées/);
  });
});
