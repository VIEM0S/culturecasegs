import { useCallback, useEffect, useState } from "react";
import { loadArchiveDerived } from "./archiveStore.js";

/** Charge (admin uniquement) les résumés de l'archive : totaux par mois / produit / client. */
export function useArchive(enabled) {
  const [archive, setArchive] = useState(null);
  const reload = useCallback(async () => setArchive(await loadArchiveDerived()), []);
  useEffect(() => {
    if (enabled) reload();
  }, [enabled, reload]);
  return { archive, reloadArchive: reload };
}
