import { createHash, randomBytes } from "node:crypto";
import type { Config } from "@netlify/functions";
import { and, eq, inArray, ne } from "drizzle-orm";
import { db } from "../../db/index.js";
import { orders, sessions, studioDesigns, type OrderItem } from "../../db/schema.js";
import { available, decrementForOrder, loadStock } from "../../lib/stock.js";
import { quoteDelivery, type DeliveryQuote } from "../../lib/delivery.js";
import { checkCode, cleanCode, GIFT_CARD_AMOUNTS, GIFT_CARD_SKU, onOrderPaid, priceCart } from "../../lib/promos.js";
import { loadSettings } from "../../lib/settings.js";
import { CATALOGUE } from "../../lib/catalogue.generated.js";
import { notifyOrderPaid } from "../../lib/notifications.js";
import { cleanDesign, loadStudioSettings, priceOf, STUDIO_SKU, studioOpen, tierOf, TIER_NAMES, type StudioDesign } from "../../lib/studio.js";

type Product = {
  name: string;
  color: string;
  sizes: readonly string[];
  priceCents: number;
};

type Customer = {
  name: string;
  email: string;
  phone: string;
  address: string;
};

const catalogue: Record<string, Product> = {
  "fork-les-minots": {
    name: "Les Minots",
    color: "Noir",
    sizes: ["S", "M", "L", "XL", "XXL", "3XL"],
    priceCents: 3000,
  },
  "fork-authentique": {
    name: "L'Authentique",
    color: "Rouge & noir",
    sizes: ["S", "M", "L", "XL", "XXL", "3XL"],
    priceCents: 3000,
  },
  "fork-lou-faron": {
    name: "Lou Faron",
    color: "Léopard",
    sizes: ["XS", "S", "M", "L", "XL", "XXL", "3XL"],
    priceCents: 3000,
  },
  "fork-les-boutades": {
    name: "Les Boutades",
    color: "Noir",
    sizes: ["S", "M", "L", "XL", "XXL", "3XL"],
    priceCents: 3000,
  },
  // Sweats à capuche (exclusivité du site, imprimés à Toulon) : même catalogue que public/assets/js/app.js.
  "fork-sweat-kiss-me": { name: "Kiss me by the sea", color: "Écru", sizes: ["S", "M", "L", "XL"], priceCents: 4500 },
  "fork-sweat-so-spicy": { name: "So Spicy", color: "Vert sauge", sizes: ["S", "M", "L", "XL"], priceCents: 4500 },
  "fork-sweat-peuchere": { name: "Peuchère", color: "Noir · logo bleu électrique", sizes: ["S", "M", "L", "XL"], priceCents: 4500 },
  "fork-sweat-fada-de-toi": { name: "Fada de toi", color: "Crème", sizes: ["S", "M", "L", "XL"], priceCents: 4500 },
  // Chaussettes à paillettes (taille unique, 10 € la paire) : reprises du catalogue généré depuis app.js.
  ...Object.fromEntries(
    CATALOGUE.filter((c) => c.type === "Chaussettes").map((c) => [c.sku, { name: c.name, color: c.color, sizes: c.sizes, priceCents: c.priceCents }]),
  ),
};

function cleanText(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function createOrderNumber(): string {
  const date = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  return `FORK-${date}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

const orderSummary = {
  id: orders.id,
  orderNumber: orders.orderNumber,
  subtotalCents: orders.subtotalCents,
  shippingCents: orders.shippingCents,
  discountCents: orders.discountCents,
  discountLabel: orders.discountLabel,
  giftCardCode: orders.giftCardCode,
  giftCardCents: orders.giftCardCents,
  totalCents: orders.totalCents,
  currency: orders.currency,
  paymentStatus: orders.paymentStatus,
};

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const SOURCE = /^[a-z0-9-]{1,30}$/;

function deliverySummary(delivery: DeliveryQuote) {
  return {
    zone: delivery.zone,
    feeCents: delivery.feeCents,
    distanceKm: delivery.distanceKm,
    message: delivery.message,
  };
}

function describeDeliveryZone(delivery: DeliveryQuote): string {
  const distance =
    delivery.distanceKm === null
      ? "distance inconnue"
      : `${delivery.distanceKm.toFixed(1)} km de Toulon centre`;

  if (delivery.zone === "free_zone") return `Zone offerte (${distance})`;
  if (delivery.zone === "outside_zone") return `Hors zone (${distance})`;

  return `À vérifier manuellement (${delivery.zone})`;
}

function getFormspreeEndpoint(): string | null {
  const configured =
    process.env.FORMSPREE_ENDPOINT?.trim() ||
    process.env.FORMSPREE_FORM_ID?.trim();

  // L'identifiant du formulaire vient de FORMSPREE_FORM_ID (ou FORMSPREE_ENDPOINT) sur Netlify.
  if (!configured) return null;

  return configured.startsWith("https://formspree.io/")
    ? configured
    : `https://formspree.io/f/${encodeURIComponent(configured)}`;
}

async function sendFormspreeNotification(
  orderNumber: string,
  customer: Customer,
  items: OrderItem[],
  delivery: DeliveryQuote,
  subtotalCents: number,
  totalCents: number,
  shippingCents: number,
  discountText: string,
): Promise<boolean> {
  const endpoint = getFormspreeEndpoint();

  if (!endpoint) {
    console.warn("Formspree notification skipped: endpoint is not configured");
    return false;
  }

  try {
    const articles = items
      .map(
        (item) =>
          `${item.quantity} × ${item.name} — taille ${item.size} — couleur ${item.color}`,
      )
      .join("\n");

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(4000),
      body: JSON.stringify({
        _subject: `Nouvelle commande FORK ${orderNumber}`,
        order_number: orderNumber,
        nom: customer.name,
        email: customer.email,
        telephone: customer.phone,
        adresse: customer.address,
        articles,
        sous_total: `${(subtotalCents / 100).toFixed(2)} EUR`,
        zone_livraison: describeDeliveryZone(delivery),
        frais_livraison: `${(shippingCents / 100).toFixed(2)} EUR`,
        remise: discountText || "aucune",
        total: `${(totalCents / 100).toFixed(2)} EUR`,
      }),
    });

    if (!response.ok) {
      console.warn("Formspree notification failed", response.status);
    }

    return response.ok;
  } catch (error) {
    console.warn(
      "Formspree notification failed",
      error instanceof Error ? error.message : "Unknown error",
    );

    return false;
  }
}

/**
 * Récupère l'utilisateur connecté à partir de la session sécurisée.
 *
 * Important :
 * - On ne récupère jamais le userId depuis le navigateur.
 * - Un client non connecté reste un client invité.
 * - Une session expirée n'est pas utilisée.
 */
async function getAuthenticatedUserId(
  request: Request,
): Promise<number | null> {
  const cookieHeader = request.headers.get("cookie");

  if (!cookieHeader) return null;

  const cookies = cookieHeader.split(";");

  let sessionToken: string | null = null;

  for (const cookie of cookies) {
    const [key, ...valueParts] = cookie.trim().split("=");

    if (key === "fork_session") {
      sessionToken = decodeURIComponent(valueParts.join("="));
      break;
    }
  }

  if (!sessionToken) return null;

  const tokenHash = createHash("sha256")
    .update(sessionToken)
    .digest("hex");

  const [session] = await db
    .select({
      userId: sessions.userId,
      expiresAt: sessions.expiresAt,
    })
    .from(sessions)
    .where(eq(sessions.tokenHash, tokenHash))
    .limit(1);

  if (!session) return null;

  if (session.expiresAt.getTime() <= Date.now()) {
    return null;
  }

  return session.userId;
}

export default async (request: Request) => {
  if (request.method !== "POST") {
    return Response.json(
      { error: "Méthode non autorisée." },
      { status: 405 },
    );
  }

  try {
    /*
     * Le compte connecté est déterminé côté serveur grâce au cookie.
     * Si aucun compte n'est connecté, userId reste null :
     * le checkout invité continue donc de fonctionner.
     */
    const userId = await getAuthenticatedUserId(request);

    const body = await request.json();

    const checkoutToken = cleanText(body?.checkoutToken, 80);

    const customer: Customer = {
      name: cleanText(body?.customer?.name, 120),
      email: cleanText(body?.customer?.email, 200).toLowerCase(),
      phone: cleanText(body?.customer?.phone, 40),
      address: cleanText(body?.customer?.address, 500),
    };

    const hasPhysical = Array.isArray(body?.items) && body.items.some((i: any) => i?.sku !== GIFT_CARD_SKU);
    if (!hasPhysical && !customer.address) customer.address = "Carte cadeau envoyée par e-mail";

    if (
      !customer.name ||
      !EMAIL.test(customer.email) ||
      (hasPhysical && !customer.phone) ||
      !customer.address
    ) {
      return Response.json(
        { error: "Les coordonnées de livraison sont incomplètes." },
        { status: 400 },
      );
    }

    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        checkoutToken,
      )
    ) {
      return Response.json(
        {
          error:
            "La session de commande est invalide. Rechargez la page puis réessayez.",
        },
        { status: 400 },
      );
    }

    if (
      !Array.isArray(body?.items) ||
      body.items.length === 0 ||
      body.items.length > 20
    ) {
      return Response.json(
        { error: "Le panier est vide ou invalide." },
        { status: 400 },
      );
    }

    // Créations du Studio : précommande, commandées seules (pas avec des articles classiques).
    const studioIds: string[] = body.items
      .filter((i: any) => i?.sku === STUDIO_SKU)
      .map((i: any) => (typeof i?.designId === "string" ? i.designId : ""));
    const studioMap = new Map<string, { design: StudioDesign; status: string }>();
    let studioSettings = null as Awaited<ReturnType<typeof loadStudioSettings>> | null;
    if (studioIds.length) {
      if (studioIds.length !== body.items.length) {
        return Response.json(
          { error: "Les créations du Studio se commandent à part (elles sont livrées pour Noël). Termine d'abord l'une des deux commandes." },
          { status: 400 },
        );
      }
      studioSettings = await loadStudioSettings();
      if (!studioOpen(studioSettings)) {
        return Response.json({ error: "Les commandes du Studio sont fermées." }, { status: 409 });
      }
      const valid = studioIds.filter((id) => /^[a-f0-9]{16}$/.test(id));
      const rows = valid.length
        ? await db.select({ publicId: studioDesigns.publicId, design: studioDesigns.design, status: studioDesigns.status }).from(studioDesigns).where(inArray(studioDesigns.publicId, valid))
        : [];
      for (const r of rows) {
        // On renettoie la création avec les réglages du jour (zones, prix) : rien ne vient du navigateur.
        const cleaned = await cleanDesign(r.design, studioSettings);
        if (cleaned.ok) studioMap.set(r.publicId, { design: cleaned.design, status: r.status });
      }
    }

    const items: OrderItem[] = body.items.map((input: unknown) => {
      const item = input as Record<string, unknown>;

      const sku = cleanText(item.sku, 80);
      const quantityRaw = Number(item.quantity);

      if (sku === STUDIO_SKU) {
        const designId = cleanText(item.designId, 20);
        const found = studioMap.get(designId);
        const size = cleanText(item.size, 10);
        if (!found || !studioSettings || !studioSettings.sizes.includes(size) || !Number.isInteger(quantityRaw) || quantityRaw < 1 || quantityRaw > 10) {
          throw new Error("INVALID_ITEM");
        }
        const tier = tierOf(found.design);
        const unit = priceOf(found.design, studioSettings);
        return {
          sku,
          name: `Création FORK Studio · ${TIER_NAMES[tier]}`,
          color: found.design.color === "noir" ? "Noir" : "Blanc",
          size,
          quantity: quantityRaw,
          unitPriceCents: unit,
          lineTotalCents: unit * quantityRaw,
          studio: { designId, tier },
        };
      }

      // Carte cadeau : montant choisi parmi les montants proposés, envoyée par e-mail.
      if (sku === GIFT_CARD_SKU) {
        const euros = Number(cleanText(item.size, 10));
        const gift = (item.giftCard ?? {}) as Record<string, unknown>;
        const toEmail = cleanText(gift.toEmail, 200).toLowerCase();
        if (
          !(GIFT_CARD_AMOUNTS as readonly number[]).includes(euros) ||
          !Number.isInteger(quantityRaw) ||
          quantityRaw < 1 ||
          quantityRaw > 5 ||
          (toEmail && !EMAIL.test(toEmail))
        ) {
          throw new Error("INVALID_ITEM");
        }
        return {
          sku,
          name: "Carte cadeau FORK",
          color: "Envoyée par e-mail",
          size: String(euros),
          quantity: quantityRaw,
          unitPriceCents: euros * 100,
          lineTotalCents: euros * 100 * quantityRaw,
          giftCard: {
            toName: cleanText(gift.toName, 60),
            toEmail,
            message: cleanText(gift.message, 300),
          },
        };
      }
      const size = cleanText(item.size, 10);
      const color = cleanText(item.color, 80);
      const quantity = Number(item.quantity);

      const product = catalogue[sku];

      if (
        !product ||
        !product.sizes.includes(size) ||
        color !== product.color ||
        !Number.isInteger(quantity) ||
        quantity < 1 ||
        quantity > 20
      ) {
        throw new Error("INVALID_ITEM");
      }

      return {
        sku,
        name: sku.startsWith("fork-sweat-") ? `Sweat ${product.name}` : sku.startsWith("fork-chaussettes-") ? `Chaussettes ${product.name}` : product.name,
        color: product.color,
        size,
        quantity,
        unitPriceCents: product.priceCents,
        lineTotalCents: product.priceCents * quantity,
      };
    });

    // Stock : on refuse une taille épuisée ou une quantité supérieure au stock suivi.
    const stock = await loadStock(items.map((i) => i.sku));
    const wanted = new Map<string, number>();
    for (const item of items) wanted.set(`${item.sku}|${item.size}`, (wanted.get(`${item.sku}|${item.size}`) ?? 0) + item.quantity);
    for (const item of items) {
      const left = available(stock, item.sku, item.size);
      if (left !== null && (wanted.get(`${item.sku}|${item.size}`) ?? 0) > left) {
        return Response.json(
          {
            error: item.sku.startsWith("fork-chaussettes-")
              ? left <= 0
                ? `La paire ${item.name} (${item.color.toLowerCase()}) vient d'être épuisée. Retire-la du panier pour continuer.`
                : `Il ne reste que ${left} paire${left > 1 ? "s" : ""} ${item.name} (${item.color.toLowerCase()}). Ajuste la quantité dans ton panier.`
              : left <= 0
              ? `${item.sku.startsWith("fork-sweat-") ? "Le" : "Le t-shirt"} ${item.name} en taille ${item.size} vient d'être épuisé. Retire-le du panier pour continuer.`
              : `Il ne reste que ${left} ${item.sku.startsWith("fork-sweat-") ? "exemplaire" : "t-shirt"}${left > 1 ? "s" : ""} ${item.name} en taille ${item.size}. Ajuste la quantité dans ton panier.`,
          },
          { status: 409 },
        );
      }
    }

    const itemCount = items.reduce(
      (total, item) => total + item.quantity,
      0,
    );

    const subtotalCents = items.reduce(
      (total, item) => total + item.lineTotalCents,
      0,
    );

    if (itemCount > 50 || subtotalCents <= 0) {
      return Response.json(
        { error: "La quantité commandée est invalide." },
        { status: 400 },
      );
    }

    // Les frais sont recalculés côté serveur (pas de livraison pour une carte cadeau seule).
    const delivery: DeliveryQuote = hasPhysical
      ? await quoteDelivery(customer.address)
      : ({ zone: "digital", feeCents: 0, distanceKm: null, distanceMeters: null, message: "Carte cadeau envoyée par e-mail après le paiement." } as unknown as DeliveryQuote);

    if (
      delivery.zone === "needs_postcode" ||
      delivery.zone === "unresolved" ||
      delivery.zone === "outside_area"
    ) {
      return Response.json(
        {
          error: delivery.message,
          delivery: { zone: delivery.zone },
        },
        { status: 400 },
      );
    }

    // Pack, livraison offerte, code promo ou carte cadeau : tout est recalculé ici.
    const settings = await loadSettings();
    const rawCode = cleanCode(body?.promoCode);
    const code = rawCode ? await checkCode(rawCode, customer.email) : null;
    if (code && !code.ok) {
      return Response.json({ error: code.error, field: "promoCode" }, { status: 400 });
    }
    const pricing = priceCart(items, settings, delivery.feeCents, code);
    const totalCents = pricing.totalCents;
    const orderNumber = createOrderNumber();
    const isGift = hasPhysical && body?.gift === true;
    const giftMessage = isGift ? cleanText(body?.giftMessage, 300) : "";
    const source = cleanText(body?.source, 30).toLowerCase();

    const [createdOrder] = await db
      .insert(orders)
      .values({
        orderNumber,
        checkoutToken,

        // Compte Google connecté ou null pour un invité.
        userId,

        customerName: customer.name,
        customerEmail: customer.email,
        customerPhone: customer.phone,
        shippingAddress: customer.address,

        items,
        itemCount,
        subtotalCents,
        shippingCents: pricing.shippingCents,
        deliveryZone: delivery.zone,
        deliveryDistanceMeters: delivery.distanceMeters,
        discountCents: pricing.discountCents,
        discountLabel: pricing.discountLabel,
        promoCode: pricing.promoCode,
        giftCardCode: pricing.giftCardCode,
        giftCardCents: pricing.giftCardCents,
        isGift,
        giftMessage: giftMessage || null,
        source: SOURCE.test(source) ? source : null,
        totalCents,
      })
      .onConflictDoNothing({ target: orders.checkoutToken })
      .returning(orderSummary);

    if (!createdOrder) {
      const [existingOrder] = await db
        .select(orderSummary)
        .from(orders)
        .where(eq(orders.checkoutToken, checkoutToken))
        .limit(1);

      if (!existingOrder) {
        throw new Error("ORDER_RETRY_LOOKUP_FAILED");
      }

      const { id: _existingId, ...existingPublic } = existingOrder;
      return Response.json({
        ...existingPublic,
        paid: existingOrder.paymentStatus === "paid",
        delivery: deliverySummary(delivery),
        notificationSent: null,
        reused: true,
      });
    }

    // Entièrement réglée par carte cadeau : pas de paiement SumUp, commande payée tout de suite.
    if (createdOrder.totalCents === 0) {
      const paid = await db
        .update(orders)
        .set({ paymentStatus: "paid", paymentProvider: "carte_cadeau", paymentReference: pricing.giftCardCode, status: "paid" })
        .where(and(eq(orders.id, createdOrder.id), ne(orders.paymentStatus, "paid")))
        .returning({ id: orders.id });
      if (paid.length) {
        await onOrderPaid(createdOrder.id);
        await decrementForOrder(createdOrder.id);
        await notifyOrderPaid(createdOrder.id);
      }
      createdOrder.paymentStatus = "paid";
    }

    const notificationSent = await sendFormspreeNotification(
      createdOrder.orderNumber,
      customer,
      items,
      delivery,
      subtotalCents,
      createdOrder.totalCents,
      pricing.shippingCents,
      [pricing.discountLabel && `${pricing.discountLabel} : -${(pricing.discountCents / 100).toFixed(2)} EUR`, pricing.giftCardCode && `Carte cadeau ${pricing.giftCardCode} : -${(pricing.giftCardCents / 100).toFixed(2)} EUR`].filter(Boolean).join(" · "),
    );
    const { id: _id, ...publicOrder } = createdOrder;

    return Response.json(
      {
        ...publicOrder,
        paid: createdOrder.paymentStatus === "paid",
        delivery: deliverySummary(delivery),
        notificationSent,
        reused: false,
      },
      { status: 201 },
    );
  } catch (error) {
    if (error instanceof Error && error.message === "INVALID_ITEM") {
      return Response.json(
        { error: "Un article du panier est invalide ou indisponible." },
        { status: 400 },
      );
    }

    console.error(
      "Order creation failed",
      error instanceof Error ? error.message : "Unknown error",
    );

    return Response.json(
      { error: "Impossible d’enregistrer la commande pour le moment." },
      { status: 500 },
    );
  }
};

export const config: Config = {
  path: "/api/orders",
  method: "POST",
};