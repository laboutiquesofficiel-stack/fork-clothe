import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import { stockMovements } from "../db/schema.js";
import { moveStock } from "./stock.js";

/**
 * Ventes au TPE SumUp (chalet, marchés) → stock FORK.
 *
 * Au marché, l'article et la taille sont choisis dans le catalogue de l'appli
 * SumUp. Une tâche planifiée relit les ventes ACCEPTÉES chez SumUp (API
 * transactions, clé SUMUP_API_KEY déjà utilisée pour le paiement en ligne) et
 * retire les pièces du stock du site. Un paiement refusé n'existe pas comme
 * vente réussie : il ne touche jamais au stock.
 *
 * - Une vente n'est déduite qu'une fois (référence « sumup:<id> »).
 * - Une vente remboursée est remise en stock une fois (« sumup-remb:<id> »).
 * - Les paiements en ligne du site (sans produits du catalogue SumUp) sont
 *   ignorés : ils sont déjà déduits par la commande.
 * - Un article SumUp non reconnu est noté (sku « _sumup_non_reconnu ») pour
 *   être corrigé à la main, sans bloquer les autres.
 */

/** Ventes plus anciennes que ce moment : jamais déduites (avant la mise en route). */
export const POS_START = process.env.SUMUP_POS_SINCE?.trim() || "2026-12-14T19:30:00Z";

type Article = { names: string[]; sku?: string; sizes?: string[]; variants?: Record<string, string> };

/** Articles du catalogue SumUp → produits du site. Les noms sont comparés sans accents ni majuscules. */
export const ARTICLES: Article[] = [
  { names: ["t-shirt les minots", "les minots", "minots"], sku: "fork-les-minots", sizes: ["S", "M", "L", "XL", "XXL", "3XL"] },
  { names: ["t-shirt l'authentique", "l'authentique", "authentique"], sku: "fork-authentique", sizes: ["S", "M", "L", "XL", "XXL", "3XL"] },
  { names: ["t-shirt lou faron", "lou faron", "leopard"], sku: "fork-lou-faron", sizes: ["XS", "S", "M", "L", "XL", "XXL", "3XL"] },
  { names: ["t-shirt les boutades", "les boutades", "boutades"], sku: "fork-les-boutades", sizes: ["S", "M", "L", "XL", "XXL", "3XL"] },
  { names: ["sweat kiss me by the sea", "sweat kiss me", "kiss me"], sku: "fork-sweat-kiss-me", sizes: ["S", "M", "L", "XL"] },
  { names: ["sweat so spicy", "so spicy"], sku: "fork-sweat-so-spicy", sizes: ["S", "M", "L", "XL"] },
  { names: ["sweat peuchere"], sku: "fork-sweat-peuchere", sizes: ["S", "M", "L", "XL"] },
  { names: ["sweat fada de toi", "fada de toi"], sku: "fork-sweat-fada-de-toi", sizes: ["S", "M", "L", "XL"] },
  {
    names: ["chaussettes pailletees", "chaussettes"],
    variants: {
      "frate vert": "fork-chaussettes-frate-vert",
      "frate camel": "fork-chaussettes-frate-camel",
      "logo fork bleu roi": "fork-chaussettes-logo-fork-bleu-roi",
      "mon soleil bordeaux": "fork-chaussettes-mon-soleil-bordeaux",
      "mon soleil lilas": "fork-chaussettes-mon-soleil-lilas",
      "boulegue bordeaux": "fork-chaussettes-boulegue-bordeaux",
      "83 gris": "fork-chaussettes-83-gris",
      "83 beige": "fork-chaussettes-83-beige",
      "la mer et toi bleu ciel": "fork-chaussettes-la-mer-et-toi-bleu-ciel",
      "peuchere bleu roi": "fork-chaussettes-peuchere-bleu-roi",
      "peuchere noir": "fork-chaussettes-peuchere-noir",
      "toulon bleu ciel": "fork-chaussettes-toulon-bleu-ciel",
      "toulon fuchsia": "fork-chaussettes-toulon-fuchsia",
      "toulon mon amour camel": "fork-chaussettes-toulon-mon-amour-camel",
      "toulon mon amour beige": "fork-chaussettes-toulon-mon-amour-beige",
      "tarpin belle argent": "fork-chaussettes-tarpin-belle-argent",
      "pitchoune rose pale": "fork-chaussettes-pitchoune-rose-pale",
      "pitchoune lilas": "fork-chaussettes-pitchoune-lilas",
      "fada rose pale": "fork-chaussettes-fada-rose-pale",
      "fada fuchsia": "fork-chaussettes-fada-fuchsia",
      "ici c'est le sud vert": "fork-chaussettes-ici-cest-le-sud-vert",
      "degun noir": "fork-chaussettes-degun-noir",
      "on craint degun gris": "fork-chaussettes-on-craint-degun-gris",
    },
  },
];

export function norm(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/♥|❤/g, " ")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const SIZE_ALIASES: Record<string, string> = { "2xl": "XXL", xxl: "XXL", "3xl": "3XL", xxxl: "3XL", xs: "XS", s: "S", m: "M", l: "L", xl: "XL" };

/** Retrouve produit + taille à partir du nom (et du libellé d'option) d'un produit SumUp. */
export function matchProduct(name: string, label = ""): { sku: string; size: string } | null {
  const text = norm(`${name} ${label}`);
  // Article dont un des noms apparaît dans le texte (le nom le plus long gagne).
  let best: { article: Article; len: number } | null = null;
  for (const article of ARTICLES) {
    for (const n of article.names) {
      const nn = norm(n);
      if ((` ${text} `).includes(` ${nn} `) && (!best || nn.length > best.len)) best = { article, len: nn.length };
    }
  }
  if (!best) return null;
  const { article } = best;
  if (article.variants) {
    let found: { sku: string; len: number } | null = null;
    for (const [v, sku] of Object.entries(article.variants)) {
      const nv = norm(v);
      if ((` ${text} `).includes(` ${nv} `) && (!found || nv.length > found.len)) found = { sku, len: nv.length };
    }
    return found ? { sku: found.sku, size: "Unique" } : null;
  }
  const words = text.split(" ");
  for (let i = words.length - 1; i >= 0; i--) {
    const size = SIZE_ALIASES[words[i]];
    if (size && article.sizes?.includes(size)) return { sku: article.sku!, size };
  }
  return null;
}

type HistoryItem = { id?: string; transaction_code?: string; status?: string; type?: string; timestamp?: string };
type Product = { name?: string; price_label?: string; quantity?: number };

async function sumupGet(path: string, apiKey: string): Promise<any> {
  const res = await fetch(`https://api.sumup.com${path}`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`SumUp HTTP ${res.status} sur ${path.split("?")[0]}`);
  return res.json();
}

/** Diagnostic : teste quelles routes « ventes » (avec tailles) sont accessibles avec la clé API. */
export async function probeSalesApi(saleId: string): Promise<unknown> {
  const apiKey = process.env.SUMUP_API_KEY?.trim();
  const mc = process.env.SUMUP_MERCHANT_CODE?.trim();
  if (!apiKey || !mc) return { error: "clé absente" };
  const sid = encodeURIComponent(saleId);
  const paths = [
    `/v1/merchants/${mc}/sales/${sid}`,
    `/v1/merchants/${mc}/sales/internal/details/${sid}`,
    `/sales/v1/${mc}/history?limit=2&timezone=Europe%2FParis`,
    `/v1/merchants/${mc}/sales?limit=2`,
    `/v2/merchants/${mc}/sales/${sid}`,
    `/pos/v1beta/${mc}/receipt/${sid}`,
    `/v1/sales/${sid}`,
  ];
  const out: Record<string, unknown> = {};
  for (const path of paths) {
    try {
      const res = await fetch(`https://api.sumup.com${path}`, { headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" }, signal: AbortSignal.timeout(8000) });
      const txt = await res.text();
      out[path.replace(mc, "MC")] = { status: res.status, body: txt.replace(/"last4Digits":"\d+"/g, "").slice(0, 400) };
    } catch (e) { out[path.replace(mc, "MC")] = String(e); }
  }
  return out;
}

/** Détail brut d'une transaction (diagnostic admin) : uniquement les articles, sans données carte. */
export async function inspectPosTransaction(id: string): Promise<unknown> {
  const apiKey = process.env.SUMUP_API_KEY?.trim();
  const merchant = process.env.SUMUP_MERCHANT_CODE?.trim();
  if (!apiKey || !merchant) return { error: "clé ou code marchand SumUp absent" };
  const d = await sumupGet(`/v2.1/merchants/${encodeURIComponent(merchant)}/transactions?id=${encodeURIComponent(id)}`, apiKey);
  let receipt: unknown = null;
  try {
    const r = await sumupGet(`/v1.1/receipts/${encodeURIComponent(d?.transaction_code ?? id)}?mid=${encodeURIComponent(merchant)}`, apiKey);
    receipt = r?.transaction_data?.products ?? r;
  } catch (e) { receipt = String(e); }
  return { product_summary: d?.product_summary ?? null, products: d?.products ?? null, receipt };
}

export type SyncReport = { checked: number; sold: number; refunded: number; unknown: string[]; error?: string };

/**
 * windowMinutes : jusqu'où on regarde en arrière chez SumUp.
 * La base n'est interrogée QUE s'il y a des ventes dans la fenêtre : la tâche
 * des 10 minutes regarde 25 minutes en arrière et ne réveille pas la base
 * quand rien n'a été vendu. Un rattrapage quotidien regarde 3 jours.
 */
export async function syncPosSales(windowMinutes = 3 * 24 * 60): Promise<SyncReport> {
  const report: SyncReport = { checked: 0, sold: 0, refunded: 0, unknown: [] };
  const apiKey = process.env.SUMUP_API_KEY?.trim();
  const merchant = process.env.SUMUP_MERCHANT_CODE?.trim();
  if (!apiKey || !merchant) return { ...report, error: "clé ou code marchand SumUp absent" };

  // Fenêtre demandée, sans remonter avant la mise en route.
  const since = new Date(Math.max(Date.now() - windowMinutes * 60 * 1000, Date.parse(POS_START))).toISOString();
  const base = `/v2.1/merchants/${encodeURIComponent(merchant)}`;
  const items: HistoryItem[] = [];
  let query = `?oldest_time=${encodeURIComponent(since)}&limit=100&order=ascending&statuses[]=SUCCESSFUL&statuses[]=REFUNDED&types[]=PAYMENT`;
  for (let page = 0; page < 10 && query; page++) {
    const data = await sumupGet(`${base}/transactions/history${query}`, apiKey);
    items.push(...((data?.items as HistoryItem[]) ?? []));
    const next = ((data?.links as Array<{ rel?: string; href?: string }>) ?? []).find((l) => l.rel === "next")?.href;
    query = next ? (next.startsWith("?") ? next : `?${next}`) : "";
  }

  const ids = items.map((t) => t.id).filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9-]{1,100}$/.test(id));
  if (!ids.length) return report;
  const refs = ids.flatMap((id) => [`sumup:${id}`, `sumup-remb:${id}`]);
  const done = new Set(
    (await db.select({ reference: stockMovements.reference }).from(stockMovements).where(inArray(stockMovements.reference, refs))).map((r) => r.reference),
  );

  for (const tx of items) {
    const id = tx.id;
    if (!id || !ids.includes(id)) continue;
    const status = String(tx.status ?? "").toUpperCase();
    const sold = done.has(`sumup:${id}`);
    if (status === "SUCCESSFUL" && sold) continue;
    if (status === "REFUNDED" && (!sold || done.has(`sumup-remb:${id}`))) continue;
    if (status !== "SUCCESSFUL" && status !== "REFUNDED") continue;
    report.checked++;

    if (status === "REFUNDED") {
      // Remet en stock exactement ce qui avait été déduit pour cette vente.
      const moved = await db
        .select({ sku: stockMovements.sku, size: stockMovements.size, delta: stockMovements.delta })
        .from(stockMovements)
        .where(and(eq(stockMovements.reference, `sumup:${id}`), eq(stockMovements.reason, "market")));
      for (const m of moved) {
        if (m.sku.startsWith("_")) continue;
        await moveStock(m.sku, m.size, -m.delta, "adjust", `sumup-remb:${id}`, "Remboursement TPE SumUp");
      }
      if (!moved.some((m) => !m.sku.startsWith("_"))) {
        await db.insert(stockMovements).values({ sku: "_sumup_rembourse", size: "", delta: 0, quantityAfter: null, reason: "adjust", reference: `sumup-remb:${id}`, note: "Remboursement sans pièce déduite" });
      }
      report.refunded++;
      continue;
    }

    const detail = await sumupGet(`${base}/transactions?id=${encodeURIComponent(id)}`, apiKey);
    const products = ((detail?.products as Product[]) ?? []).filter((p) => p && typeof p.name === "string");
    // Paiement en ligne du site ou montant tapé sans article : rien à déduire, mais on le marque comme vu.
    if (!products.length) {
      await db.insert(stockMovements).values({ sku: "_sumup_sans_article", size: "", delta: 0, quantityAfter: null, reason: "market", reference: `sumup:${id}`, note: "Paiement SumUp sans article du catalogue" });
      continue;
    }
    for (const p of products) {
      const qty = Math.max(1, Math.round(Number(p.quantity) || 1));
      const m = matchProduct(String(p.name), String(p.price_label ?? ""));
      if (m) {
        await moveStock(m.sku, m.size, -qty, "market", `sumup:${id}`, `Vente TPE SumUp : ${String(p.name).slice(0, 80)}`);
        report.sold += qty;
      } else {
        const label = `${p.name}${p.price_label ? ` / ${p.price_label}` : ""}`.slice(0, 120);
        await db.insert(stockMovements).values({ sku: "_sumup_non_reconnu", size: "", delta: -qty, quantityAfter: null, reason: "market", reference: `sumup:${id}`, note: `Article SumUp non reconnu : ${label}` });
        report.unknown.push(label);
      }
    }
  }
  return report;
}
