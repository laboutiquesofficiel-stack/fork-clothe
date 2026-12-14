import type { Config } from "@netlify/functions";
import { syncPosSales } from "../../lib/sumup-pos.js";

/**
 * Ventes au TPE SumUp → stock FORK (tâche planifiée).
 * Toutes les 10 minutes de 9 h à 22 h (heure de Paris, hiver) : le stock du
 * site suit le stock vendu au chalet / sur les marchés. Voir lib/sumup-pos.ts.
 */
export default async () => {
  try {
    const r = await syncPosSales();
    if (r.error) console.warn("SumUp POS sync:", r.error);
    else if (r.checked || r.unknown.length) console.log("SumUp POS sync", JSON.stringify(r));
  } catch (error) {
    console.error("SumUp POS sync failed", error instanceof Error ? error.message : "Unknown error");
  }
};

export const config: Config = {
  schedule: "*/10 8-21 * * *",
};
