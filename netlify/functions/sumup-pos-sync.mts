import type { Config } from "@netlify/functions";
import { syncPosSales } from "../../lib/sumup-pos.js";

/**
 * Ventes au TPE SumUp → stock FORK (tâche planifiée).
 * Toutes les 10 minutes de 9 h à 22 h (heure de Paris, hiver), on regarde les
 * 25 dernières minutes chez SumUp. Sans vente, la base n'est pas réveillée
 * (aucune requête) : la tâche ne coûte qu'un appel à SumUp. Voir lib/sumup-pos.ts.
 */
export default async () => {
  try {
    const r = await syncPosSales(25);
    if (r.error) console.warn("SumUp POS sync:", r.error);
    else if (r.checked || r.unknown.length) console.log("SumUp POS sync", JSON.stringify(r));
  } catch (error) {
    console.error("SumUp POS sync failed", error instanceof Error ? error.message : "Unknown error");
  }
};

export const config: Config = {
  schedule: "*/10 8-21 * * *",
};
