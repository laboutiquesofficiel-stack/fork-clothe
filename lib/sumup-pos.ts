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
 * - Source : API « ventes » SumUp (/sales/v1/…/history + détails), qui donne la taille
 *   choisie au TPE (l'API transactions ne la donne pas). Espèces saisies au TPE comprises.
 * - Une vente n'est déduite qu'une fois (référence « sumup-vente:<sale_id> »).
 * - Une vente remboursée est remise en stock une fois (« sumup-vente-remb:<sale_id> »).
 * - Les paiements en ligne du site (sans produits du catalogue SumUp) sont
 *   ignorés : ils sont déjà déduits par la commande.
 * - Un article SumUp non reconnu est noté (sku « _sumup_non_reconnu ») pour
 *   être corrigé à la main, sans bloquer les autres.
 */

/** Ventes plus anciennes que ce moment : jamais déduites (avant la mise en route). */
export const POS_START = process.env.SUMUP_POS_SINCE?.trim() || "2026-12-15T22:00:00Z";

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

type SaleItem = { sale_id?: string; status?: string; type?: string; timestamp?: string; payment_type?: string };
type SaleLine = { name?: string; variantName?: string; quantity?: number; item_type?: string };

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
  const since = Math.max(Date.now() - windowMinutes * 60 * 1000, Date.parse(POS_START));
  const mc = encodeURIComponent(merchant);
  // API « ventes » de SumUp : contrairement à l'API transactions, elle donne la taille / l'option choisie au TPE.
  const data = await sumupGet(`/sales/v1/${mc}/history?limit=100&timezone=Europe%2FParis`, apiKey);
  const items = ((data?.items as SaleItem[]) ?? []).filter((t) => {
    const ts = Date.parse(String(t.timestamp ?? ""));
    return Number.isFinite(ts) && ts >= since && typeof t.sale_id === "string" && /^[A-Za-z0-9-]{1,100}$/.test(t.sale_id);
  });
  if (!items.length) return report;

  const ids = [...new Set(items.map((t) => t.sale_id as string))];
  const refs = ids.flatMap((id) => [`sumup-vente:${id}`, `sumup-vente-remb:${id}`]);
  const done = new Set(
    (await db.select({ reference: stockMovements.reference }).from(stockMovements).where(inArray(stockMovements.reference, refs))).map((r) => r.reference),
  );

  // Du plus ancien au plus récent.
  items.sort((a, b) => Date.parse(String(a.timestamp)) - Date.parse(String(b.timestamp)));
  for (const tx of items) {
    const id = tx.sale_id as string;
    const status = String(tx.status ?? "").toUpperCase();
    const type = String(tx.type ?? "").toUpperCase();
    const isRefund = type === "REFUND" || status === "REFUNDED";
    const sold = done.has(`sumup-vente:${id}`);

    if (isRefund) {
      if (!sold || done.has(`sumup-vente-remb:${id}`)) continue;
      report.checked++;
      // Remet en stock exactement ce qui avait été déduit pour cette vente.
      const moved = await db
        .select({ sku: stockMovements.sku, size: stockMovements.size, delta: stockMovements.delta })
        .from(stockMovements)
        .where(and(eq(stockMovements.reference, `sumup-vente:${id}`), eq(stockMovements.reason, "market")));
      for (const m of moved) {
        if (m.sku.startsWith("_")) continue;
        await moveStock(m.sku, m.size, -m.delta, "adjust", `sumup-vente-remb:${id}`, "Remboursement TPE SumUp");
      }
      if (!moved.some((m) => !m.sku.startsWith("_"))) {
        await db.insert(stockMovements).values({ sku: "_sumup_rembourse", size: "", delta: 0, quantityAfter: null, reason: "adjust", reference: `sumup-vente-remb:${id}`, note: "Remboursement sans pièce déduite" });
      }
      done.add(`sumup-vente-remb:${id}`);
      report.refunded++;
      continue;
    }
    if (status !== "SUCCESSFUL" || sold) continue;
    report.checked++;

    const detail = await sumupGet(`/v1/merchants/${mc}/sales/internal/details/${encodeURIComponent(id)}`, apiKey);
    const lines = ((detail?.lineItems as SaleLine[]) ?? []).filter((l) => l && typeof l.name === "string" && l.item_type !== "custom_amount" && norm(String(l.name)) !== "montant personnalise");
    const how = String(tx.payment_type ?? "").toUpperCase() === "CASH" ? "espèces" : "carte";
    // Paiement en ligne du site ou montant tapé sans article : rien à déduire, mais on le marque comme vu.
    if (!lines.length) {
      await db.insert(stockMovements).values({ sku: "_sumup_sans_article", size: "", delta: 0, quantityAfter: null, reason: "market", reference: `sumup-vente:${id}`, note: `Paiement SumUp sans article du catalogue (${how})` });
      done.add(`sumup-vente:${id}`);
      continue;
    }
    for (const l of lines) {
      const qty = Math.max(1, Math.round(Number(l.quantity) || 1));
      const m = matchProduct(String(l.name), String(l.variantName ?? ""));
      if (m) {
        await moveStock(m.sku, m.size, -qty, "market", `sumup-vente:${id}`, `Vente TPE SumUp (${how}) : ${String(l.name).slice(0, 60)} ${String(l.variantName ?? "").slice(0, 30)}`.trim());
        report.sold += qty;
      } else {
        const label = `${l.name}${l.variantName ? ` / ${l.variantName}` : ""}`.slice(0, 120);
        await db.insert(stockMovements).values({ sku: "_sumup_non_reconnu", size: "", delta: -qty, quantityAfter: null, reason: "market", reference: `sumup-vente:${id}`, note: `Article SumUp non reconnu : ${label}` });
        report.unknown.push(label);
      }
    }
    done.add(`sumup-vente:${id}`);
  }
  return report;
}
