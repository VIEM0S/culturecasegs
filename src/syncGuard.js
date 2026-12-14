// Faut-il appliquer à l'écran une mise à jour reçue de Firestore ?
//
// Avant : on ignorait TOUT tant qu'une sauvegarde locale était « en cours ».
// Avec une connexion bloquée, la sauvegarde restait en cours indéfiniment →
// l'appli ignorait tout ce qui venait du serveur et pouvait ensuite écraser
// les changements faits sur un autre appareil.
//
// Maintenant on n'ignore que :
//  - l'écho de NOS écritures pas encore confirmées (`pendingWrites`) : l'écran
//    est déjà à jour, le réafficher ferait revenir en arrière un état plus récent ;
//  - une courte fenêtre après une sauvegarde, le temps que l'écriture soit
//    effectivement postée (évite de réafficher l'état précédent entre-temps).
// Tout le reste (changements venus d'un autre appareil) est appliqué.
export const ECHO_WINDOW_MS = 2500;

export function shouldApplyRemote({ pendingWrites = false, lastLocalWriteAt = 0, now = Date.now() } = {}) {
  if (pendingWrites) return false;
  if (lastLocalWriteAt && now - lastLocalWriteAt < ECHO_WINDOW_MS) return false;
  return true;
}
