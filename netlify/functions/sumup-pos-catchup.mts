import type { Config } from "@netlify/functions";
import { syncPosSales } from "../../lib/sumup-pos.js";

/**
 * Rattrapage quotidien des ventes TPE SumUp (3 derniers jours), au cas où une
 * synchro des 10 minutes aurait échoué. Une seule fois par soir.
 */
export default async () => {
  try {
    const r = await syncPosSales(3 * 24 * 60);
    if (r.error) console.warn("SumUp POS catch-up:", r.error);
    else if (r.checked || r.unknown.length) console.log("SumUp POS catch-up", JSON.stringify(r));
  } catch (error) {
    console.error("SumUp POS catch-up failed", error instanceof Error ? error.message : "Unknown error");
  }
};

export const config: Config = {
  schedule: "30 22 * * *",
};
