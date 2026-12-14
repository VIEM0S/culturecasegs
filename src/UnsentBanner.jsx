// Bandeau permanent tant qu'au moins une opération n'est pas confirmée par le serveur.
export default function UnsentBanner({ count }) {
  if (!count) return null;
  return (
    <div
      role="alert"
      style={{
        background: "rgba(245,158,11,0.14)", border: "1px solid var(--warn)", color: "var(--warn)",
        borderRadius: 10, padding: "10px 14px", margin: "0 0 12px", fontSize: 13, lineHeight: 1.5, fontWeight: 600,
      }}
    >
      ⏳ {count} opération{count > 1 ? "s" : ""} pas encore envoyée{count > 1 ? "s" : ""} au serveur.
      <span style={{ display: "block", fontWeight: 400, color: "var(--text)" }}>
        Elle{count > 1 ? "s sont" : " est"} gardée{count > 1 ? "s" : ""} sur ce téléphone et part dès que la connexion repart.
        Ne ferme pas l'appli, et ne la modifie pas depuis un autre appareil tant que ce message est affiché.
      </span>
    </div>
  );
}
