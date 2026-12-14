import { useMemo } from "react";
import { measureDataDocs, fmtMonthsLeft } from "./docSize.js";

// Jauge « espace de la base de données » (onglet Backup des Réglages).
// Firestore limite chaque document à 1 Mo : voir src/docSize.js.

const COLORS = { ok: "var(--success)", warn: "var(--warn)", critical: "var(--danger)" };
const levelOf = (pct) => (pct >= 0.9 ? "critical" : pct >= 0.7 ? "warn" : "ok");
const fmtKo = (b) => `${Math.round(b / 1024).toLocaleString("fr-FR")} Ko`;

function Bar({ label, hint, doc }) {
  const lvl = levelOf(doc.pct);
  const width = Math.min(100, Math.max(1, doc.pct * 100));
  return (
    <div style={{ marginBottom: 14 }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 6, gap: 8 }}>
        <span style={{ fontWeight: 600 }}>{label}</span>
        <span style={{ color: COLORS[lvl], fontWeight: 700 }}>{(doc.pct * 100).toFixed(0)} % · {fmtKo(doc.bytes)} / 1 024 Ko</span>
      </div>
      <div
        role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(doc.pct * 100)}
        style={{ height: 10, borderRadius: 6, background: "var(--bg3)", overflow: "hidden" }}
      >
        <div style={{ width: `${width}%`, height: "100%", background: COLORS[lvl], transition: "width .3s" }} />
      </div>
      <p style={{ fontSize: 11.5, color: "var(--text2)", marginTop: 6 }}>
        {hint} Au rythme des 3 derniers mois (+{fmtKo(doc.perMonth)} par mois) : limite atteinte dans {fmtMonthsLeft(doc.monthsLeft)}.
      </p>
    </div>
  );
}

export default function DbSizeCard({ data }) {
  const m = useMemo(() => measureDataDocs(data), [data]);
  const lvl = m.level;
  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <p className="section-label" style={{ marginBottom: 8 }}>🗄️ Espace de la base de données</p>
      <p style={{ fontSize: 13, color: "var(--text2)", marginBottom: 14, lineHeight: 1.6 }}>
        Les ventes et les mouvements de stock sont enregistrés dans deux documents. Chacun est limité à 1 Mo : quand l'un est plein,
        les nouvelles ventes ne se sauvegardent plus en ligne. Cette jauge te prévient bien avant.
      </p>
      <Bar label="Document privé (ventes avec noms et téléphones)" hint="" doc={m.private} />
      <Bar label="Document public (ventes sans identité)" hint="" doc={m.public} />
      {lvl === "ok" && (
        <p style={{ fontSize: 12.5, color: "var(--success)" }}>✓ Tout va bien — pas d'action à faire pour le moment.</p>
      )}
      {lvl === "warn" && (
        <div className="alert" style={{ fontSize: 12.5, lineHeight: 1.6 }}>
          ⚠️ La base se remplit : il sera bientôt temps d'archiver les anciennes ventes. Fais un backup régulièrement.
        </div>
      )}
      {lvl === "critical" && (
        <div className="alert" style={{ fontSize: 12.5, lineHeight: 1.6, borderColor: "var(--danger)" }}>
          🚨 La base est presque pleine : archive les anciennes ventes maintenant et télécharge un backup, sinon les nouvelles ventes risquent de ne plus se sauvegarder en ligne.
        </div>
      )}
    </div>
  );
}
