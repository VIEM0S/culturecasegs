import { useMemo, useState } from "react";
import { planArchive, ARCHIVE_MONTHS_LIVE } from "./archive.js";
import { runArchive } from "./archiveStore.js";
import { exportData } from "./data.js";
import { fmtMoney } from "./utils.js";

// « Clôturer les anciennes ventes » (onglet Backup des Réglages) — Phase 1 du plan d'archivage.
// Les ventes de plus de 6 mois sont rangées mois par mois dans un espace réservé à l'admin
// (collection `archive`) ; leurs totaux restent comptés dans les rapports et l'historique clients.

const MONTHS_FR = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
const monthLabel = (m) => `${MONTHS_FR[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
// « mai 2026 » s'il n'y a qu'un mois, sinon « mai 2026 → juil. 2026 »
const monthRange = (months) =>
  months.length === 1 ? monthLabel(months[0]) : `${monthLabel(months[0])} → ${monthLabel(months[months.length - 1])}`;

export default function ArchiveCard({ data, archive, getData, onPersist, onArchived, confirm }) {
  const [busy, setBusy] = useState("");
  const [result, setResult] = useState(null);
  const plan = useMemo(() => planArchive(data), [data]);
  const stored = archive?.summary?.totals;

  const run = async () => {
    const ok = await confirm(
      `Ranger dans l'archive ${plan.sales.length} vente(s), ${plan.movements.length} mouvement(s) et ${plan.payments.length} paiement(s) `
      + `(${monthRange(plan.months)}) ?\n\n`
      + "Une sauvegarde complète va d'abord être téléchargée. Rien n'est supprimé : tout est copié, vérifié, puis seulement ensuite retiré de la liste active. "
      + "Les totaux (CA, top produits, clients) restent comptés.",
    );
    if (!ok) return;
    setResult(null);
    setBusy("Sauvegarde…");
    try { exportData(getData()); } catch { /* le téléchargement ne doit pas bloquer la vérification qui suit */ }
    const r = await runArchive({ getData, persist: onPersist, onStep: setBusy });
    setBusy("");
    setResult(r);
    if (r.ok) await onArchived?.();
  };

  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <p className="section-label" style={{ marginBottom: 8 }}>📦 Clôturer les anciennes ventes</p>
      <p style={{ fontSize: 13, color: "var(--text2)", marginBottom: 12, lineHeight: 1.6 }}>
        Garde les {ARCHIVE_MONTHS_LIVE} derniers mois de ventes dans l'appli et range les plus anciennes dans un espace
        réservé à toi, pour libérer de la place. Le chiffre d'affaires, le top produits et les clients (VIP, inactifs…) continuent de compter ces ventes.
        Une vente à crédit pas entièrement payée n'est jamais rangée.
      </p>

      {plan.isEmpty ? (
        <p style={{ fontSize: 13, color: "var(--success)", fontWeight: 600 }}>
          ✓ Rien à ranger pour l'instant : toutes tes ventes ont moins de {ARCHIVE_MONTHS_LIVE} mois.
        </p>
      ) : (
        <p style={{ fontSize: 13, marginBottom: 12 }}>
          Prêt à ranger : <strong>{plan.sales.length}</strong> vente(s), <strong>{plan.movements.length}</strong> mouvement(s),{" "}
          <strong>{plan.payments.length}</strong> paiement(s) — {plan.months.length === 1 ? monthLabel(plan.months[0]) : `de ${monthLabel(plan.months[0])} à ${monthLabel(plan.months[plan.months.length - 1])}`}.
        </p>
      )}

      {plan.blockedCredits > 0 && (
        <p style={{ fontSize: 12, color: "var(--warn)", marginBottom: 12 }}>
          {plan.blockedCredits} vente(s) à crédit ancienne(s) encore impayée(s) ({fmtMoney(plan.blockedAmount)}) restent dans la liste active.
        </p>
      )}

      {stored && stored.sales > 0 && (
        <p style={{ fontSize: 12, color: "var(--text2)", marginBottom: 12 }}>
          Déjà dans l'archive : {stored.sales} vente(s), {fmtMoney(stored.revenue)} de chiffre d'affaires.
        </p>
      )}

      <button className="btn btn-primary" disabled={plan.isEmpty || !!busy} onClick={run}>
        {busy || "📦 Clôturer les anciennes ventes"}
      </button>

      {result?.ok && !result.empty && (
        <p role="status" style={{ fontSize: 13, color: "var(--success)", marginTop: 12, fontWeight: 600 }}>
          ✅ Terminé : {result.plan.sales.length} vente(s) rangée(s) et vérifiée(s). Ta sauvegarde est dans tes téléchargements — garde-la.
        </p>
      )}
      {result && !result.ok && (
        <p role="alert" style={{ fontSize: 13, color: "var(--danger)", marginTop: 12, lineHeight: 1.5 }}>
          ❌ Clôture arrêtée ({result.step}) : {result.error} — rien n'a été retiré de tes données. Tu peux réessayer.
        </p>
      )}
    </div>
  );
}
