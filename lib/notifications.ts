import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { moments, newsletterSubscribers, orders, productReviews, promoCodes, type OrderItem } from "../db/schema.js";
import { loadSettings } from "./settings.js";
import { loadStudioSettings } from "./studio.js";
import { escapeHtml, formatEuros, sendEmail } from "./email.js";
import { CATALOGUE } from "./catalogue.generated.js";

/**
 * E-mails automatiques liés au cycle de vie d'une commande.
 *
 * Chaque fonction relit la commande en base : le contenu de l'e-mail ne
 * dépend jamais de données envoyées par un navigateur. Elles ne lèvent
 * jamais d'erreur : un e-mail en échec est journalisé, rien de plus.
 *
 * SHOP_EMAIL (facultatif) : adresse qui reçoit « Nouvelle commande payée ».
 */

type OrderForEmail = {
  orderNumber: string;
  customerName: string;
  customerEmail: string;
  shippingAddress: string;
  items: OrderItem[];
  subtotalCents: number;
  shippingCents: number;
  totalCents: number;
  discountCents: number;
  discountLabel: string | null;
  giftCardCode: string | null;
  giftCardCents: number;
  isGift: boolean;
  giftMessage: string | null;
  source: string | null;
  carrier: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
};

async function loadOrder(orderId: number): Promise<OrderForEmail | null> {
  const [order] = await db
    .select({
      orderNumber: orders.orderNumber,
      customerName: orders.customerName,
      customerEmail: orders.customerEmail,
      shippingAddress: orders.shippingAddress,
      items: orders.items,
      subtotalCents: orders.subtotalCents,
      shippingCents: orders.shippingCents,
      totalCents: orders.totalCents,
      discountCents: orders.discountCents,
      discountLabel: orders.discountLabel,
      giftCardCode: orders.giftCardCode,
      giftCardCents: orders.giftCardCents,
      isGift: orders.isGift,
      giftMessage: orders.giftMessage,
      source: orders.source,
      carrier: orders.carrier,
      trackingNumber: orders.trackingNumber,
      trackingUrl: orders.trackingUrl,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);
  return order ?? null;
}

/** Logos hébergés sur le site (les e-mails ne peuvent pas embarquer les fichiers du projet). */
const LOGO_URL = "https://fork-clothe.com/logo.png";
const LOGO_WHITE_URL = "https://fork-clothe.com/logo-blanc.png";
const SITE_URL = "https://fork-clothe.com";
const INSTAGRAM_URL = "https://www.instagram.com/fork__off/";
const RED = "#c8102e";

/**
 * Où nous trouver en ce moment (bloc noir « Itinéraire » des e-mails clients).
 * À changer quand le lieu change ; le bloc disparaît tout seul après `until`.
 */
const CURRENT_SPOT: { title: string; lines: string[]; mapsUrl: string; until: string } | null = {
  title: "Retrouve-nous au marché de Noël",
  lines: ["Chalet FORK n°48", "Marché de Noël de Toulon"],
  mapsUrl: "https://www.google.com/maps/search/?api=1&query=March%C3%A9+de+No%C3%ABl+Toulon",
  until: "2027-01-05",
};

/** Mention imposée par CM2C (art. L641-1 du Code de la consommation), reprise mot pour mot. */
const MEDIATION_TEXT =
  "Conformément aux dispositions du Code de la consommation concernant « le processus de médiation des litiges de la consommation », après nous avoir sollicités et à défaut de réponse vous satisfaisant, vous avez la possibilité de recourir gratuitement à une procédure de médiation de la consommation auprès de :\n" +
  "CM2C – 49 rue de Ponthieu – 75008 Paris\n" +
  "Tél. : 01 89 47 00 14 · Site internet : https://www.cm2c.net/declarer-un-litige.php · Mail : litiges@cm2c.net";

function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

const P = 'style="font-size:15px;line-height:1.65;margin:0 0 14px"';

function button(href: string, label: string, dark = true): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:10px auto"><tr><td style="background:${dark ? "#111" : RED};border-radius:8px"><a href="${escapeHtml(href)}" style="display:inline-block;padding:14px 26px;color:#fff;text-decoration:none;font-weight:700;font-size:15px">${label}</a></td></tr></table>`;
}

/** Encadré gris à barre de couleur (récap, infos). */
function box(title: string, inner: string, bar = RED): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0;background:#f4f1ea;border-left:5px solid ${bar};border-radius:6px"><tr><td style="padding:18px 20px">${title ? `<p style="margin:0 0 10px;font-size:17px;font-weight:700;color:${bar === "#111" ? "#111" : RED}">${title}</p>` : ""}${inner}</td></tr></table>`;
}

/** Bloc noir « où nous trouver » + boutons Instagram et avis, en bas des e-mails clients. */
function extrasBlock(opts: { reviewUrl?: string } = {}): string {
  const today = new Date().toISOString().slice(0, 10);
  const spot = CURRENT_SPOT && today <= CURRENT_SPOT.until
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:26px 0;background:#111;border-radius:10px"><tr><td align="center" style="padding:26px 20px;color:#fff">
<p style="margin:0 0 12px;font-size:13px;font-weight:700;letter-spacing:4px;color:${RED};text-transform:uppercase">${escapeHtml(CURRENT_SPOT.title)}</p>
${CURRENT_SPOT.lines.map((l, i) => `<p style="margin:0 0 4px;font-size:${i === 0 ? 22 : 16}px;font-weight:${i === 0 ? 800 : 400};color:#fff">${escapeHtml(l)}</p>`).join("")}
<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:16px auto 0"><tr><td style="background:${RED};border-radius:8px"><a href="${escapeHtml(CURRENT_SPOT.mapsUrl)}" style="display:inline-block;padding:13px 28px;color:#fff;text-decoration:none;font-weight:700;font-size:15px">Itinéraire</a></td></tr></table>
</td></tr></table>`
    : "";
  const review = opts.reviewUrl
    ? `<p ${P.replace("margin:0 0 14px", "margin:22px 0 6px;text-align:center")}>Tu es content de ta pièce ? Ton avis nous aide énormément !</p>${button(opts.reviewUrl, "⭐ Laisser un avis")}`
    : "";
  return `${spot}${review}<p ${P.replace("margin:0 0 14px", "margin:22px 0 6px;text-align:center")}>Suis les prochaines sorties et les coulisses de la marque :</p>${button(INSTAGRAM_URL, "Suivre FORK sur Instagram", false)}`;
}

export function layout(title: string, bodyHtml: string, eyebrow = ""): string {
  return `<!doctype html><html lang="fr"><body style="margin:0;background:#efeae0;font-family:Arial,Helvetica,sans-serif;color:#111">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#efeae0;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;background:#fffdf7">
<tr><td align="center" style="background:#111;padding:30px 24px 26px"><img src="${LOGO_WHITE_URL}" width="72" height="72" alt="FORK" style="display:block;border:0;margin:0 auto 8px"><div style="font-size:30px;font-weight:900;letter-spacing:8px;color:#fff">FORK</div><div style="font-size:11px;letter-spacing:4px;color:#bdbdbd;margin-top:4px">TOULON</div></td></tr>
<tr><td style="height:6px;background:${RED};font-size:0;line-height:0">&nbsp;</td></tr>
<tr><td style="padding:34px 30px 10px">${eyebrow ? `<p style="margin:0 0 10px;text-align:center;font-size:13px;font-weight:700;letter-spacing:5px;color:${RED};text-transform:uppercase">${escapeHtml(eyebrow)}</p>` : ""}<h1 style="margin:0 0 22px;text-align:center;font-size:30px;line-height:1.2;font-weight:900;color:#111">${escapeHtml(title)}</h1>${bodyHtml}</td></tr>
<tr><td style="height:4px;background:${RED};font-size:0;line-height:0">&nbsp;</td></tr>
<tr><td align="center" style="padding:24px 24px 30px;background:#f4f1ea;font-size:13px;line-height:1.7;color:#555"><b style="color:#111;font-size:15px;letter-spacing:2px">FORK</b><br>Vêtements créés à Toulon<br><a href="${SITE_URL}" style="color:${RED};font-weight:700">fork-clothe.com</a> · <a href="${INSTAGRAM_URL}" style="color:#111">@fork__off</a><br>Une question ? Réponds à ce mail ou écris-nous sur WhatsApp au 07 66 75 18 40.</td></tr>
</table></td></tr></table></body></html>`;
}

const IMAGE_BY_SKU = new Map(CATALOGUE.map((p) => [p.sku, p.image]));

function itemImage(item: OrderItem): string {
  const src = item.giftCard ? `${SITE_URL}/assets/carte-cadeau.svg` : IMAGE_BY_SKU.get(item.sku) ?? LOGO_URL;
  return `<img src="${escapeHtml(src)}" width="72" height="72" alt="" style="display:block;width:72px;height:72px;object-fit:cover;border-radius:8px;border:1px solid #e2d9c8;background:#fff">`;
}

function itemsTable(order: OrderForEmail): string {
  const rows = order.items
    .map(
      (item) => `<tr><td width="84" style="padding:10px 12px 10px 0;border-bottom:1px solid #e2d9c8;vertical-align:middle">${itemImage(item)}</td><td style="padding:10px 0;border-bottom:1px solid #e2d9c8;vertical-align:middle;font-size:15px"><b>${item.quantity > 1 ? `${item.quantity} × ` : ""}${escapeHtml(item.name)}</b><br><span style="color:#6a6358;font-size:13px">${escapeHtml(item.color)} · ${escapeHtml(sizeLabel(item))}${item.giftCard?.toEmail ? ` · pour ${escapeHtml(item.giftCard.toEmail)}` : ""}</span></td><td align="right" style="padding:10px 0;border-bottom:1px solid #e2d9c8;vertical-align:middle;white-space:nowrap;font-size:15px;font-weight:700">${formatEuros(item.lineTotalCents)}</td></tr>`,
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;margin:4px 0">${rows}
<tr><td></td><td style="padding:12px 0 0">Sous-total</td><td align="right" style="padding:12px 0 0">${formatEuros(order.subtotalCents)}</td></tr>
${order.discountCents ? `<tr><td></td><td>${escapeHtml(order.discountLabel ?? "Remise")}</td><td align="right">-${formatEuros(order.discountCents)}</td></tr>` : ""}
<tr><td></td><td>Livraison</td><td align="right">${order.shippingCents ? formatEuros(order.shippingCents) : hasPhysical(order) ? "Offerte" : "Par e-mail"}</td></tr>
${order.giftCardCents ? `<tr><td></td><td>Carte cadeau ${escapeHtml(order.giftCardCode ?? "")}</td><td align="right">-${formatEuros(order.giftCardCents)}</td></tr>` : ""}
<tr><td></td><td style="padding-top:8px;font-weight:800;font-size:16px">Total payé</td><td align="right" style="padding-top:8px;font-weight:800;font-size:16px">${formatEuros(order.totalCents)}</td></tr></table>`;
}

const hasPhysical = (order: OrderForEmail) => order.items.some((i) => !i.giftCard);
const sizeLabel = (item: OrderItem) => (item.giftCard ? `${item.size} €` : `Taille ${item.size}`);

function itemsText(order: OrderForEmail): string {
  const lines = order.items.map((item) => `- ${item.quantity} × ${item.name} (${item.color}, ${sizeLabel(item).toLowerCase()}) : ${formatEuros(item.lineTotalCents)}`);
  if (order.discountCents) lines.push(`${order.discountLabel ?? "Remise"} : -${formatEuros(order.discountCents)}`);
  if (order.giftCardCents) lines.push(`Carte cadeau ${order.giftCardCode ?? ""} : -${formatEuros(order.giftCardCents)}`);
  return lines.join("\n");
}

function trackingBlock(order: OrderForEmail): { html: string; text: string } {
  const carrier = order.carrier ?? "Transporteur";
  const number = order.trackingNumber ?? "";
  const button = order.trackingUrl
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:16px 0 0"><tr><td style="background:#111;border-radius:8px"><a href="${escapeHtml(order.trackingUrl)}" style="display:inline-block;padding:13px 24px;color:#fff;text-decoration:none;font-weight:700;font-size:15px">Suivre mon colis</a></td></tr></table>`
    : "";
  return {
    html: box("📦 Ton colis", `<p style="margin:0;font-size:15px;line-height:1.7">Transporteur : <b>${escapeHtml(carrier)}</b><br>Numéro de suivi : <b>${escapeHtml(number)}</b></p>${button}`, "#111"),
    text: `Transporteur : ${carrier}\nNuméro de suivi : ${number}${order.trackingUrl ? `\nSuivre mon colis : ${order.trackingUrl}` : ""}`,
  };
}

/** Confirmation de paiement au client, et notification à la boutique. */
export async function notifyOrderPaid(orderId: number): Promise<void> {
  try {
    const order = await loadOrder(orderId);
    if (!order) return;

    const studioText = order.items.some((i) => i.studio) ? (await loadStudioSettings()).deliveryText : "";
    const html = layout(
      "Merci pour ta commande !",
      `<p ${P}>Merci ${escapeHtml(firstName(order.customerName))} ! Ton paiement est bien reçu et ta commande <b>${escapeHtml(order.orderNumber)}</b> est confirmée.</p>
${box("✔ Ton récap", itemsTable(order))}
${hasPhysical(order) ? `<p style="font-size:14px;line-height:1.6"><b>Livraison à :</b><br>${escapeHtml(order.customerName)}<br>${escapeHtml(order.shippingAddress)}</p>
<p style="font-size:14px;line-height:1.6">On prépare ton colis. Tu recevras un e-mail avec le numéro de suivi dès l'expédition.</p>` : ""}
${order.items.some((i) => i.studio) ? `<p style="font-size:14px;line-height:1.6;background:#f3f3f1;padding:10px 12px"><b>Ta création FORK Studio</b> est fabriquée sur mesure, rien que pour toi. On la vérifie, puis elle part en fabrication avec les autres créations de Noël. ${escapeHtml(studioText)}.<br><span style="font-size:12px;color:#6b6b6b">Un article personnalisé ne peut pas être retourné (article L221-28 du Code de la consommation).</span></p>` : ""}
${order.items.some((i) => i.giftCard) ? `<p style="font-size:14px;line-height:1.6">Ta carte cadeau vient d'être envoyée par e-mail${order.items.some((i) => i.giftCard?.toEmail) ? " à la personne que tu as indiquée" : " à ton adresse : tu peux la transférer ou l'imprimer"}.</p>` : ""}
${extrasBlock()}
<p style="font-size:11px;line-height:1.5;color:#6b6b6b;margin-top:24px">${escapeHtml(MEDIATION_TEXT).replace(/\n/g, "<br>")}</p>`,
      "Commande confirmée",
    );
    const text = `Commande confirmée ${order.orderNumber}\n\nMerci ${firstName(order.customerName)} ! Ton paiement est bien reçu.\n\n${itemsText(order)}\nLivraison : ${order.shippingCents ? formatEuros(order.shippingCents) : hasPhysical(order) ? "offerte" : "par e-mail"}\nTotal payé : ${formatEuros(order.totalCents)}${hasPhysical(order) ? `\n\nLivraison à :\n${order.customerName}\n${order.shippingAddress}\n\nTu recevras le numéro de suivi dès l'expédition.` : "\n\nTa carte cadeau est envoyée par e-mail."}${studioText ? `\n\nTa création FORK Studio est fabriquée sur mesure. ${studioText}. Un article personnalisé ne peut pas être retourné.` : ""}\nFORK · Toulon\n\n${MEDIATION_TEXT}`;

    await sendEmail({
      to: order.customerEmail,
      subject: `FORK · Commande ${order.orderNumber} confirmée`,
      html,
      text,
      idempotencyKey: `order-paid-${order.orderNumber}`,
    });

    const shopEmail = process.env.SHOP_EMAIL?.trim();
    if (shopEmail) {
      await sendEmail({
        to: shopEmail,
        subject: `Nouvelle commande payée ${order.orderNumber} · ${formatEuros(order.totalCents)}`,
        html: layout(
          "Nouvelle commande payée",
          `<p style="font-size:14px;line-height:1.6"><b>${escapeHtml(order.orderNumber)}</b><br>${escapeHtml(order.customerName)} · ${escapeHtml(order.customerEmail)}<br>${escapeHtml(order.shippingAddress)}${order.source ? `<br>Provenance : ${escapeHtml(order.source)}` : ""}</p>${order.isGift ? `<p style="font-size:14px;line-height:1.6;background:#fff4d6;padding:10px 12px"><b>🎁 C'est un cadeau</b> : glisse un mot manuscrit dans le colis.${order.giftMessage ? `<br>Message : « ${escapeHtml(order.giftMessage)} »` : ""}</p>` : ""}${itemsTable(order)}`,
        ),
        text: `Nouvelle commande payée ${order.orderNumber}\n${order.customerName} · ${order.customerEmail}\n${order.shippingAddress}${order.isGift ? `\n\nC'EST UN CADEAU : mot manuscrit à glisser dans le colis.${order.giftMessage ? `\nMessage : « ${order.giftMessage} »` : ""}` : ""}\n\n${itemsText(order)}\nTotal : ${formatEuros(order.totalCents)}`,
        idempotencyKey: `shop-paid-${order.orderNumber}`,
      });
    }
  } catch (error) {
    console.error("Paid notification failed", error instanceof Error ? error.message : "Unknown error");
  }
}

/** E-mail d'expédition avec transporteur, numéro et lien de suivi. */
export async function notifyOrderShipped(orderId: number): Promise<void> {
  try {
    const order = await loadOrder(orderId);
    if (!order) return;
    const tracking = trackingBlock(order);

    await sendEmail({
      to: order.customerEmail,
      subject: `FORK · Ta commande ${order.orderNumber} est expédiée`,
      html: layout(
        "Ta commande est en route !",
        `<p ${P}>Salut ${escapeHtml(firstName(order.customerName))},</p>
<p ${P}>Ta commande <b>${escapeHtml(order.orderNumber)}</b> vient de partir de Toulon. Merci de porter FORK !</p>
${box("✔ Ce qu'il y a dans ton colis", itemsTable(order))}
${tracking.html}
<p ${P}><b>Livraison à :</b><br>${escapeHtml(order.customerName)}<br>${escapeHtml(order.shippingAddress)}</p>
${extrasBlock({ reviewUrl: reviewLink(order.orderNumber) })}`,
        "Bonne nouvelle",
      ),
      text: `Ta commande ${order.orderNumber} est en route ! Merci de porter FORK.\n\n${itemsText(order)}\nTotal payé : ${formatEuros(order.totalCents)}\n\n${tracking.text}\n\nLaisser un avis : ${reviewLink(order.orderNumber)}\nInstagram : ${INSTAGRAM_URL}\n\nFORK · Toulon`,
      idempotencyKey: `order-shipped-${order.orderNumber}`,
    });
  } catch (error) {
    console.error("Shipped notification failed", error instanceof Error ? error.message : "Unknown error");
  }
}

/** Confirmation de livraison, envoyée quand la boutique marque la commande livrée. */
export async function notifyOrderDelivered(orderId: number): Promise<void> {
  try {
    const order = await loadOrder(orderId);
    if (!order) return;

    await sendEmail({
      to: order.customerEmail,
      subject: `FORK · Commande ${order.orderNumber} livrée`,
      html: layout(
        "Ta commande est arrivée !",
        `<p style="font-size:14px;line-height:1.6">Ta commande <b>${escapeHtml(order.orderNumber)}</b> est indiquée comme livrée. Merci de porter FORK ! Si quelque chose ne va pas, écris-nous sur WhatsApp.</p>
<p style="font-size:14px;line-height:1.6">Ton avis compte : dis-nous ce que tu penses de ton t-shirt, avec une photo si tu veux.</p>
${box("✔ Ta commande", itemsTable(order))}
${extrasBlock({ reviewUrl: reviewLink(order.orderNumber) })}`,
        "Livrée",
      ),
      text: `Ta commande ${order.orderNumber} est indiquée comme livrée. Merci de porter FORK !\n\nDonne ton avis : ${reviewLink(order.orderNumber)}\n\nFORK · Toulon`,
      idempotencyKey: `order-delivered-${order.orderNumber}`,
    });
  } catch (error) {
    console.error("Delivered notification failed", error instanceof Error ? error.message : "Unknown error");
  }
}

/** Lien qui ouvre directement le formulaire d'avis, numéro de commande prérempli. */
function reviewLink(orderNumber: string): string {
  return `https://fork-clothe.com/?avis=${encodeURIComponent(orderNumber)}`;
}

async function loadReview(reviewId: number) {
  const [review] = await db
    .select({
      sku: productReviews.productSku,
      authorName: productReviews.authorName,
      rating: productReviews.rating,
      title: productReviews.title,
      body: productReviews.body,
      shopReply: productReviews.shopReply,
      orderNumber: orders.orderNumber,
      customerName: orders.customerName,
      customerEmail: orders.customerEmail,
      items: orders.items,
    })
    .from(productReviews)
    .innerJoin(orders, eq(orders.id, productReviews.orderId))
    .where(eq(productReviews.id, reviewId))
    .limit(1);
  if (!review) return null;
  const productName = review.items.find((i) => i.sku === review.sku)?.name ?? review.sku;
  return { ...review, productName };
}

const stars = (n: number) => "★".repeat(n) + "☆".repeat(5 - n);

/** Prévient la boutique (SHOP_EMAIL) d'un nouvel avis, pour pouvoir réagir vite à un défaut. */
export async function notifyNewReview(reviewId: number): Promise<void> {
  try {
    const shopEmail = process.env.SHOP_EMAIL?.trim();
    if (!shopEmail) return;
    const review = await loadReview(reviewId);
    if (!review) return;
    await sendEmail({
      to: shopEmail,
      subject: `FORK · Nouvel avis ${review.rating}/5 sur ${review.productName}`,
      html: layout(
        "Nouvel avis client",
        `<p style="font-size:14px;line-height:1.6"><b>${escapeHtml(review.authorName)}</b> · commande ${escapeHtml(review.orderNumber)}<br><span style="font-size:18px;color:#c8102e">${stars(review.rating)}</span></p>
${review.title ? `<p style="font-size:15px;font-weight:700;margin:0 0 6px">${escapeHtml(review.title)}</p>` : ""}
<p style="font-size:14px;line-height:1.6;white-space:pre-line">${escapeHtml(review.body)}</p>
<p style="font-size:13px;color:#6b6b6b">Tu peux y répondre ou le masquer depuis ton admin, onglet « Avis ».</p>`,
      ),
      text: `Nouvel avis ${review.rating}/5 sur ${review.productName}\n${review.authorName} · ${review.orderNumber}\n\n${review.title ?? ""}\n${review.body}`,
      idempotencyKey: `review-new-${reviewId}`,
    });
  } catch (error) {
    console.error("New review notification failed", error instanceof Error ? error.message : "Unknown error");
  }
}

/** Envoie au client la réponse publique de FORK à son avis. */
export async function notifyReviewReply(reviewId: number): Promise<void> {
  try {
    const review = await loadReview(reviewId);
    if (!review?.shopReply) return;
    await sendEmail({
      to: review.customerEmail,
      subject: `FORK a répondu à ton avis sur ${review.productName}`,
      html: layout(
        "Réponse à ton avis",
        `<p style="font-size:14px;line-height:1.6">Salut ${escapeHtml(firstName(review.customerName))}, merci pour ton avis sur <b>${escapeHtml(review.productName)}</b>. Voici notre réponse :</p>
<p style="font-size:14px;line-height:1.6;white-space:pre-line;border-left:3px solid #111;padding-left:12px">${escapeHtml(review.shopReply)}</p>
<p style="font-size:13px;color:#6b6b6b">Ta réponse et ton avis sont visibles sur la fiche du t-shirt.</p>`,
      ),
      text: `Merci pour ton avis sur ${review.productName}. Notre réponse :\n\n${review.shopReply}\n\nFORK · Toulon`,
      idempotencyKey: `review-reply-${reviewId}-${createHash("sha256").update(review.shopReply).digest("hex").slice(0, 16)}`,
    });
  } catch (error) {
    console.error("Review reply notification failed", error instanceof Error ? error.message : "Unknown error");
  }
}

/** Confirmation d'inscription « Préviens-moi de la prochaine collection », avec lien de désinscription. */
export async function notifyNewsletterWelcome(subscriberId: number): Promise<void> {
  try {
    const [sub] = await db
      .select({ email: newsletterSubscribers.email, token: newsletterSubscribers.unsubscribeToken })
      .from(newsletterSubscribers)
      .where(eq(newsletterSubscribers.id, subscriberId))
      .limit(1);
    if (!sub) return;
    const unsubscribe = `https://fork-clothe.com/api/newsletter?unsubscribe=${sub.token}`;
    // Code de bienvenue (fenêtre -10 %) s'il est actif.
    const settings = await loadSettings();
    let welcome: { code: string; percent: number } | null = null;
    if (settings.popup.active && settings.popup.code) {
      const [code] = await db.select().from(promoCodes).where(eq(promoCodes.code, settings.popup.code)).limit(1);
      if (code?.active && code.kind === "percent" && code.percent && (!code.endsAt || code.endsAt.getTime() > Date.now()))
        welcome = { code: code.code, percent: code.percent };
    }
    const codeHtml = welcome
      ? `<p style="font-size:14px;line-height:1.6">Ici, chaque t-shirt est dessiné à Toulon et imprimé à La Farlède, sur du coton 220 g.</p>
<p style="margin:20px 0;text-align:center"><span style="display:inline-block;border:2px dashed #111;padding:12px 20px;font-size:22px;font-weight:900;letter-spacing:2px">${escapeHtml(welcome.code)}</span><br><span style="font-size:13px;color:#6b6b6b">-${welcome.percent} % sur ta première commande</span></p>
<p style="margin:20px 0;text-align:center"><a href="https://fork-clothe.com/?src=email-bienvenue#produits" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:14px 24px;font-weight:bold;text-transform:uppercase;font-size:13px;letter-spacing:1px">Voir la collection</a></p>
<p style="font-size:14px;line-height:1.6">Et tu seras prévenu(e) avant tout le monde des nouvelles sorties.<br>À très vite,<br>Matisse · FORK</p>`
      : "";
    await sendEmail({
      to: sub.email,
      subject: welcome ? `FORK · Tes -${welcome.percent} % sont là ☀️` : "FORK · Tu seras prévenu de la prochaine collection",
      html: layout(
        welcome ? "Bienvenue chez FORK" : "C'est noté !",
        (welcome
          ? codeHtml
          : `<p style="font-size:14px;line-height:1.6">Merci ! Tu seras parmi les premiers prévenus de la sortie de la prochaine collection FORK.</p>
<p style="font-size:14px;line-height:1.6">En attendant, la collection actuelle t'attend sur <a href="https://fork-clothe.com" style="color:#111">fork-clothe.com</a>.</p>`) +
          `<p style="font-size:12px;line-height:1.6;color:#6b6b6b">Tu ne veux plus recevoir ces e-mails ? <a href="${unsubscribe}" style="color:#6b6b6b">Se désinscrire en un clic</a>.</p>`,
      ),
      text: `${welcome ? `Bienvenue chez FORK !\n\nTon code : ${welcome.code} (-${welcome.percent} % sur ta première commande)\nhttps://fork-clothe.com\n\nTu seras aussi prévenu(e) avant tout le monde des nouvelles sorties.` : "Merci ! Tu seras prévenu de la sortie de la prochaine collection FORK."}\n\nSe désinscrire : ${unsubscribe}\n\nFORK · Toulon`,
      idempotencyKey: `newsletter-welcome-${subscriberId}-${sub.token.slice(0, 8)}-${new Date().toISOString().slice(0, 10)}`,
    });
  } catch (error) {
    console.error("Newsletter welcome failed", error instanceof Error ? error.message : "Unknown error");
  }
}

/** Prévient la boutique (SHOP_EMAIL) qu'une photo « Vos moments » attend sa validation. */
export async function notifyMomentToReview(momentId: number, reason: string): Promise<void> {
  try {
    const shopEmail = process.env.SHOP_EMAIL?.trim();
    if (!shopEmail) return;
    const [m] = await db.select({ firstName: moments.firstName, place: moments.place }).from(moments).where(eq(moments.id, momentId)).limit(1);
    if (!m) return;
    await sendEmail({
      to: shopEmail,
      subject: `FORK · Une photo « Vos moments » attend ta validation`,
      html: layout(
        "Photo à valider",
        `<p style="font-size:14px;line-height:1.6"><b>${escapeHtml(m.firstName)}</b>${m.place ? ` · ${escapeHtml(m.place)}` : ""} a partagé une photo.</p>
<p style="font-size:14px;line-height:1.6">${escapeHtml(reason)}</p>
<p style="font-size:13px;color:#6b6b6b">Publie-la ou masque-la depuis ton admin, onglet « Moments ».</p>`,
      ),
      text: `${m.firstName} a partagé une photo « Vos moments ».\n${reason}\nÀ valider dans l'admin, onglet « Moments ».`,
      idempotencyKey: `moment-review-${momentId}`,
    });
  } catch (error) {
    console.error("Moment review notification failed", error instanceof Error ? error.message : "Unknown error");
  }
}

/** Prévient la personne que sa photo est en ligne. */
export async function notifyMomentPublished(momentId: number): Promise<void> {
  try {
    const [m] = await db.select({ firstName: moments.firstName, email: moments.email }).from(moments).where(eq(moments.id, momentId)).limit(1);
    if (!m) return;
    const url = "https://fork-clothe.com/#moments";
    await sendEmail({
      to: m.email,
      subject: "Ta photo est en ligne sur FORK",
      html: layout(
        "Ta photo est en ligne",
        `<p style="font-size:14px;line-height:1.6">Salut ${escapeHtml(m.firstName)}, merci d'avoir partagé ton moment avec ton t-shirt FORK ! Ta photo est maintenant visible dans « Vos moments » sur le site.</p>
<p style="margin:20px 0"><a href="${url}" style="display:inline-block;background:#111;color:#fff;padding:12px 20px;text-decoration:none;font-weight:700">Voir ma photo</a></p>
<p style="font-size:13px;color:#6b6b6b">Tu veux la retirer ? Écris à forkofficiel@gmail.com, on la supprime.</p>`,
      ),
      text: `Salut ${m.firstName}, ta photo est en ligne dans « Vos moments » : ${url}\nPour la retirer, écris à forkofficiel@gmail.com.`,
      idempotencyKey: `moment-published-${momentId}`,
    });
  } catch (error) {
    console.error("Moment published notification failed", error instanceof Error ? error.message : "Unknown error");
  }
}
