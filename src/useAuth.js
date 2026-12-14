import { useState, useEffect, useRef, useCallback } from "react";
import { onAuthChange, signOut, signInAsViewer } from "./firebase.js";
import { subscribeToData, migrateLegacyIfNeeded } from "./data.js";
import { shouldApplyRemote } from "./syncGuard.js";

// ── Hook : gestion de l'authentification + mode viewer ──────────────────────
export function useAuth({ toast, setSyncStatus, setData, setLoading }) {
  const [authUser,    setAuthUser]    = useState(undefined);
  const [authError,   setAuthError]   = useState(null);
  const [isViewer,    setIsViewer]    = useState(() => localStorage.getItem("cc_mode") === "viewer");

  const unsubData      = useRef(null);
  const isFirstLoad    = useRef(true);
  const _localUpdate   = useRef(0); // horodatage de la dernière sauvegarde locale (0 = aucune)
  const migrationTried = useRef(false);

  // ── Listener Firebase Auth + PWA events ──────────────────────────────────
  useEffect(() => {
    let mounted = true;

    const unsubAuth = onAuthChange(
      (rawUser) => {
        if (!mounted) return;
        // La boutique publique et le backoffice partagent la même origine
        // (viem0s.github.io) donc la même session Firebase : un visiteur de
        // la boutique a une session ANONYME qui, sans ce filtre, le ferait
        // entrer dans le backoffice sans passer par l'écran de connexion.
        // Une session anonyme n'est valide que pour le mode partenaire.
        const user = rawUser && rawUser.isAnonymous && !isViewer ? null : rawUser;
        setAuthUser(user);
        setAuthError(null);

        if (user) {
          if (unsubData.current) { unsubData.current(); unsubData.current = null; }
          isFirstLoad.current = true;
          // Compte email = admin (reçoit aussi le doc privé avec les ventes
          // complètes). Compte anonyme (partenaire) = données anonymisées.
          const isAdminUser = !user.isAnonymous;
          const unsub = subscribeToData((freshData, meta) => {
            if (!mounted) return;
            if (isFirstLoad.current) {
              isFirstLoad.current = false;
              setLoading(false);
              setData(freshData);
              setSyncStatus("ok");
              // Une seule fois par session : bascule l'ancien format (ventes
              // complètes dans data/main, lisible par tous) vers
              // data/main anonymisé + private/main.
              if (isAdminUser && !migrationTried.current) {
                migrationTried.current = true;
                migrateLegacyIfNeeded()
                  .then((done) => { if (done && mounted) toast("🔒 Données clients mises à l'abri (accès réservé à l'admin).", "success"); })
                  .catch((e) => console.error("[CultureCase] Migration données privées:", e));
              }
              return;
            }
            if (!shouldApplyRemote({ pendingWrites: meta?.pendingWrites, lastLocalWriteAt: _localUpdate.current })) return;
            setData(freshData);
            setSyncStatus("ok");
          }, { admin: isAdminUser });
          unsubData.current = unsub;
        } else {
          if (unsubData.current) { unsubData.current(); unsubData.current = null; }
          if (!isViewer) { setData(null); setLoading(false); }
        }
      },
      (error) => {
        if (!mounted) return;
        console.error("Firebase Auth error:", error);
        setAuthUser(null);
        setLoading(false);
        setAuthError(error.message);
      }
    );

    const goOffline      = () => { if (mounted) setSyncStatus("offline"); };
    const goOnline       = () => {
      if (!mounted) return;
      setSyncStatus("ok");
      toast("✅ Connexion rétablie — données synchronisées.", "info");
    };
    const goUpdate       = () => { if (mounted) window.dispatchEvent(new Event("sw-update-available-internal")); };
    const goOfflineReady = () => { if (mounted) toast("✅ Application prête à fonctionner hors ligne.", "info"); };

    window.addEventListener("offline",             goOffline);
    window.addEventListener("online",              goOnline);
    window.addEventListener("sw-update-available", goUpdate);
    window.addEventListener("pwa-offline-ready",   goOfflineReady);

    return () => {
      mounted = false;
      unsubAuth();
      if (unsubData.current) unsubData.current();
      window.removeEventListener("offline",             goOffline);
      window.removeEventListener("online",              goOnline);
      window.removeEventListener("sw-update-available", goUpdate);
      window.removeEventListener("pwa-offline-ready",   goOfflineReady);
    };
  }, [toast, isViewer, setSyncStatus, setData, setLoading]);

  // ── Mode viewer : charger les données sans auth email ────────────────────
  // loginAsViewer() met isViewer à true avant que l'auth anonyme (async)
  // n'aboutisse, donc cet effet peut se déclencher juste avant celui
  // d'auth ci-dessus — sans ce nettoyage défensif, le 1er abonnement fuit
  // (jamais désabonné) au lieu d'être juste redondant.
  useEffect(() => {
    if (!isViewer) return;
    if (unsubData.current) { unsubData.current(); unsubData.current = null; }
    let mounted = true;
    isFirstLoad.current = true;
    const unsub = subscribeToData((freshData) => {
      if (!mounted) return;
      if (isFirstLoad.current) {
        isFirstLoad.current = false;
        setLoading(false);
        setData(freshData);
        setSyncStatus("ok");
        return;
      }
      setData(freshData);
      setSyncStatus("ok");
    });
    unsubData.current = unsub;
    return () => { mounted = false; if (unsubData.current) unsubData.current(); };
  }, [isViewer, setSyncStatus, setData, setLoading]);

  // ── Actions auth ─────────────────────────────────────────────────────────
  const logout = useCallback(async () => {
    localStorage.removeItem("cc_mode");
    await signOut();
  }, []);

  const loginAsViewer = useCallback(async () => {
    localStorage.setItem("cc_mode", "viewer");
    setIsViewer(true);
    setLoading(true);
    await signInAsViewer();
  }, [setLoading]);

  const logoutViewer = useCallback(async () => {
    localStorage.removeItem("cc_mode");
    setIsViewer(false);
    await signOut();
  }, []);

  return {
    authUser,
    authError,
    isViewer,
    logout,
    loginAsViewer,
    logoutViewer,
    _localUpdate,
  };
}
