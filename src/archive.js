// Archivage des anciennes ventes (Phase 1 du plan d'archivage).
//
// Pourquoi : toutes les ventes / mouvements / paiements vivent dans deux
// documents Firestore limités à 1 Mo (voir docSize.js). On garde 12 mois
// « vivants » et on range le reste, mois par mois, dans `archive/YYYY-MM`
// (admin uniquement). Les chiffres de toujours (CA, unités, top produits,
// clients) restent disponibles grâce à deux documents dérivés, RECONSTRUITS
// à chaque clôture à partir de l'archive elle-même (source de vérité) :
//   archive/_summary  → totaux par mois + par produit
//   archive/_clients  → totaux par client (pour les segments VIP / inactif)
//
// Ce fichier ne contient que de la logique pure (aucun accès réseau) pour
// pouvoir tout tester : plan, découpage en documents, fusion idempotente,
// reconstruction des résumés, retrait des données vivantes.

import { computeCreances } from "./utils.js";

export const ARCHIVE_MONTHS_LIVE = 12;
export const MAX_ARCHIVE_DOC_BYTES = 900_000; // marge sous la limite Firestore (1 048 576)

const MONTH_RE = /^\d{4}-\d{2}$/;
export const isMonthId = (id) => MONTH_RE.test(id || "");
const validDate = (d) => typeof d === "string" && MONTH_RE.test(d.slice(0, 7));
export const monthOf = (iso) => (iso || "").slice(0, 7);
const amount = (s) => s.totalAfterDiscount ?? s.total ?? 0;

/** Premier mois qui reste « vivant » : « YYYY-MM » du mois d'il y a `monthsLive` mois (UTC). */
export function cutoffMonth(now = Date.now(), monthsLive = ARCHIVE_MONTHS_LIVE) {
  const d = new Date(now);
  const total = d.getUTCFullYear() * 12 + d.getUTCMonth() - monthsLive;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}

/** Clé de regroupement d'un client (même règle que l'historique clients). null = client anonyme. */
export function clientKeyOf(s) {
  const phone = (s.phone || "").trim();
  const name = (s.client || "").trim();
  const quartier = (s.quartier || "").trim().toLowerCase();
  if (phone) return `phone::${phone}`;
  if (name) return `name::${name}::${quartier}`;
  return null;
}

/**
 * Quoi archiver ? Uniquement des MOIS ENTIERS plus vieux que la fenêtre vivante, et jamais :
 *  - un achat (groupId) dont une ligne est trop récente → l'achat reste entier ;
 *  - une vente à crédit pas entièrement réglée (la dette doit rester visible) ;
 *  - les livraisons en attente (data.pendingSales).
 * Les paiements suivent leur achat ; un vieux paiement dont l'achat n'existe plus
 * (vente annulée) part aussi, s'il est assez ancien.
 */
export function planArchive(data, now = Date.now(), monthsLive = ARCHIVE_MONTHS_LIVE) {
  const cutoff = cutoffMonth(now, monthsLive);
  const old = (iso) => validDate(iso) && monthOf(iso) < cutoff;

  const sales = data.sales || [];
  const payments = data.payments || [];
  const openCredit = new Map(computeCreances(sales, payments).map((c) => [c.groupId, c.remaining]));

  const groups = new Map();
  for (const s of sales) {
    const gid = s.groupId || s.id;
    if (!groups.has(gid)) groups.set(gid, []);
    groups.get(gid).push(s);
  }

  const archivedGroups = new Set();
  const outSales = [];
  let blockedCredits = 0;
  let blockedAmount = 0;
  for (const [gid, lines] of groups) {
    const allOld = lines.every((l) => old(l.date));
    if (allOld && openCredit.has(gid)) { blockedCredits++; blockedAmount += openCredit.get(gid); continue; }
    if (allOld) { archivedGroups.add(gid); outSales.push(...lines); }
  }

  const liveGroupIds = new Set([...groups.keys(), ...(data.pendingSales || []).map((s) => s.groupId || s.id)]);
  const outPayments = payments.filter((p) =>
    archivedGroups.has(p.groupId) || (!liveGroupIds.has(p.groupId) && old(p.date)));
  const outMovements = (data.movements || []).filter((m) => old(m.date));

  const months = [...new Set([
    ...outSales.map((s) => monthOf(s.date)),
    ...outMovements.map((m) => monthOf(m.date)),
    ...outPayments.map((p) => monthOf(p.date)),
  ])].filter(isMonthId).sort();

  return {
    cutoff, months, groups: archivedGroups.size,
    sales: outSales, movements: outMovements, payments: outPayments,
    blockedCredits, blockedAmount,
    isEmpty: outSales.length + outMovements.length + outPayments.length === 0,
  };
}

/** Découpe le plan en documents `archive/YYYY-MM` (avec le nom des produits au moment de l'archivage). */
export function buildMonthDocs(plan, products = [], now = Date.now()) {
  const label = (pid) => {
    const p = products.find((x) => x.id === pid);
    return p ? `${p.model} — ${p.design}` : undefined;
  };
  const docs = {};
  const doc = (m) => (docs[m] ||= { month: m, sales: [], movements: [], payments: [], labels: {}, v: 1 });
  const put = (list, kind) => {
    for (const x of list) {
      const d = doc(monthOf(x.date));
      d[kind].push(x);
      if (x.productId && d.labels[x.productId] === undefined) {
        const l = label(x.productId);
        if (l) d.labels[x.productId] = l;
      }
    }
  };
  put(plan.sales, "sales");
  put(plan.movements, "movements");
  put(plan.payments, "payments");
  const archivedAt = new Date(now).toISOString();
  for (const d of Object.values(docs)) d.archivedAt = archivedAt;
  return docs;
}

/** Fusion idempotente d'un document existant et d'un nouveau (dédoublonnage par id) : relancer une clôture ne duplique rien. */
export function mergeMonthDoc(existing, incoming) {
  if (!existing) return incoming;
  const union = (a = [], b = []) => {
    const seen = new Set(a.map((x) => x.id));
    return [...a, ...b.filter((x) => !seen.has(x.id))];
  };
  return {
    ...incoming,
    sales: union(existing.sales, incoming.sales),
    movements: union(existing.movements, incoming.movements),
    payments: union(existing.payments, incoming.payments),
    labels: { ...incoming.labels, ...(existing.labels || {}) },
    archivedAt: existing.archivedAt || incoming.archivedAt,
  };
}

/** Tous les ids attendus sont-ils bien dans les documents relus du serveur ? Renvoie la liste des manques. */
export function findMissing(expectedDocs, readBack) {
  const missing = [];
  for (const [month, d] of Object.entries(expectedDocs)) {
    const got = readBack[month];
    if (!got) { missing.push(`${month} (document absent)`); continue; }
    for (const kind of ["sales", "movements", "payments"]) {
      const have = new Set((got[kind] || []).map((x) => x.id));
      const lost = d[kind].filter((x) => !have.has(x.id)).length;
      if (lost) missing.push(`${month} : ${lost} ${kind}`);
    }
  }
  return missing;
}

/**
 * Reconstruit les deux résumés à partir de TOUS les documents d'archive.
 * Reconstruire (au lieu d'ajouter) rend l'opération sans risque de double
 * comptage, même si une clôture est relancée ou un backup ancien restauré.
 */
export function rebuildDerived(monthDocs) {
  const months = {};
  const byProduct = {};
  const totals = { sales: 0, groups: 0, units: 0, revenue: 0, discounts: 0, movements: 0, payments: 0 };
  const clients = {};
  const clientGroups = {};

  for (const d of monthDocs) {
    const m = (months[d.month] ||= { sales: 0, groups: 0, units: 0, revenue: 0, discounts: 0 });
    const gids = new Set();
    for (const s of d.sales || []) {
      const gid = s.groupId || s.id;
      gids.add(gid);
      m.sales++; m.units += s.qty || 0; m.revenue += amount(s); m.discounts += s.discountAmount || 0;
      const bp = (byProduct[s.productId] ||= [0, 0]);
      bp[0] += s.qty || 0; bp[1] += amount(s);

      const key = clientKeyOf(s);
      if (key) {
        const c = (clients[key] ||= { n: "", p: "", q: "", c: 0, a: 0, t: 0, d: "" });
        c.a += s.qty || 0; c.t += amount(s);
        if (!c.n && s.client) c.n = s.client.trim();
        if (!c.p && s.phone) c.p = s.phone.trim();
        if (!c.q && s.quartier) c.q = s.quartier;
        if (s.date > c.d) c.d = s.date;
        (clientGroups[key] ||= new Set()).add(gid);
      }
    }
    m.groups = gids.size;
    totals.sales += m.sales; totals.groups += m.groups; totals.units += m.units;
    totals.revenue += m.revenue; totals.discounts += m.discounts;
    totals.movements += (d.movements || []).length;
    totals.payments += (d.payments || []).length;
  }
  for (const [k, set] of Object.entries(clientGroups)) clients[k].c = set.size;

  return {
    summary: { months, byProduct, totals, builtAt: new Date().toISOString(), v: 1 },
    clients: { clients, builtAt: new Date().toISOString(), v: 1 },
  };
}

/** Retire de `data` ce qui vient d'être archivé (par id : sans danger même si `data` a changé entre-temps). */
export function removeArchived(data, plan) {
  const sIds = new Set(plan.sales.map((x) => x.id));
  const mIds = new Set(plan.movements.map((x) => x.id));
  const pIds = new Set(plan.payments.map((x) => x.id));
  return {
    ...data,
    sales: (data.sales || []).filter((x) => !sIds.has(x.id)),
    movements: (data.movements || []).filter((x) => !mIds.has(x.id)),
    payments: (data.payments || []).filter((x) => !pIds.has(x.id)),
  };
}

// ── Lecture : fusionner le vivant et l'archive ──────────────────────────────

/** Remplace l'id d'un produit fusionné (settings.productAliases) par celui qui le remplace. */
export const resolveProductId = (aliases, id) => (aliases && aliases[id]) || id;

/** Totaux par produit : ventes vivantes + archive. Renvoie { [productId]: { qty, revenue } }. */
export function productTotals(liveSales, summary, aliases) {
  const out = {};
  const add = (pid, qty, revenue) => {
    const id = resolveProductId(aliases, pid);
    const t = (out[id] ||= { qty: 0, revenue: 0 });
    t.qty += qty; t.revenue += revenue;
  };
  for (const s of liveSales || []) add(s.productId, s.qty || 0, amount(s));
  for (const [pid, [qty, revenue]] of Object.entries(summary?.byProduct || {})) add(pid, qty, revenue);
  return out;
}

/** Totaux généraux : vivant + archive. */
export function grandTotals(liveSales, summary) {
  const t = summary?.totals || {};
  return {
    revenue: (liveSales || []).reduce((s, v) => s + amount(v), 0) + (t.revenue || 0),
    discounts: (liveSales || []).reduce((s, v) => s + (v.discountAmount || 0), 0) + (t.discounts || 0),
    units: (liveSales || []).reduce((s, v) => s + (v.qty || 0), 0) + (t.units || 0),
  };
}
