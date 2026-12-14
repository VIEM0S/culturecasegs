import { useCallback, useState } from "react";

// Combien d'opérations ne sont PAS encore confirmées par le serveur ?
//
// Sur un réseau mobile instable, une sauvegarde peut rester en attente
// longtemps sans erreur (la connexion est « ouverte » mais ne transmet rien).
// On ne compte que celles qui dépassent SLOW_MS, pour ne rien afficher lors
// d'une sauvegarde normale (< 1 s).
export const SLOW_MS = 3000;

export function useSaveTracker() {
  const [unsent, setUnsent] = useState(0);

  const track = useCallback((promise) => {
    let counted = false;
    const timer = setTimeout(() => { counted = true; setUnsent((n) => n + 1); }, SLOW_MS);
    const done = () => {
      clearTimeout(timer);
      if (counted) setUnsent((n) => Math.max(0, n - 1));
    };
    promise.then(done, done);
  }, []);

  return { unsent, track };
}
