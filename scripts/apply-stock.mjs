// Applique au stock de l'admin les fichiers stock/journal/*.json ajoutés dans ce push,
// puis enregistre l'état du stock dans stock/etat.json.
// Format d'un fichier :
// { "note": "Jour 9 – chalet",
//   "ventes":  [{ "sku": "fork-authentique", "taille": "M", "quantite": 2 }],   // retire du stock
//   "entrees": [{ "sku": "fork-authentique", "taille": "L", "quantite": 5 }],   // ajoute (réassort)
//   "inventaire": [{ "sku": "fork-authentique", "taille": "XL", "quantite": 3 }] } // fixe la quantité exacte
import { readFileSync, writeFileSync } from "node:fs";

const API = process.env.STOCK_API || "https://fork-clothe.com/api/admin/stock";
const TOKEN = process.env.ADMIN_TOKEN;
if (!TOKEN) { console.error("Secret ADMIN_TOKEN manquant."); process.exit(1); }
const files = process.argv.slice(2).filter((f) => f.endsWith(".json"));

async function call(body) {
  const res = await fetch(API, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} ${data.error || ""} ${JSON.stringify(body)}`);
  return data;
}
const line = (l) => ({ sku: l.sku, size: l.taille ?? l.size, quantity: Number(l.quantite ?? l.quantity) });

for (const f of files) {
  const j = JSON.parse(readFileSync(f, "utf8"));
  const note = (j.note || f).slice(0, 200);
  console.log(`→ ${f}`);
  if (j.ventes?.length) await call({ action: "market", sales: j.ventes.map(line), note });
  for (const e of j.entrees || []) { const l = line(e); await call({ action: "adjust", sku: l.sku, size: l.size, delta: l.quantity, note: e.note || note }); }
  for (const c of j.corrections || []) await call({ action: "adjust", sku: c.sku, size: c.taille ?? c.size, delta: Number(c.delta), note: c.note || note });
  if (j.inventaire?.length) await call({ action: "count", counts: j.inventaire.map(line), note });
  if (j.sumup_probe) {
    const r = await call({ action: "sumup_probe", id: j.sumup_probe });
    console.log("Sondage ventes :", JSON.stringify(r.inspect).slice(0, 6000));
  }
  if (j.sumup_inspect) {
    const r = await call({ action: "sumup_inspect", id: j.sumup_inspect });
    writeFileSync("stock/sumup-inspect.json", JSON.stringify(r.inspect, null, 2) + "\n");
    console.log("Inspection TPE :", JSON.stringify(r.inspect).slice(0, 2000));
  }
  if (j.sumup_sync) {
    const r = await call({ action: "sumup_sync" });
    console.log("Synchro TPE SumUp :", JSON.stringify(r.sumup));
    writeFileSync("stock/sumup-dernier.json", JSON.stringify({ maj: new Date().toISOString(), ...r.sumup }, null, 2) + "\n");
  }
}

const snap = await call();
const etat = {};
for (const p of snap.products) etat[p.sku] = { nom: p.name, tailles: Object.fromEntries(p.sizes.map((s) => [s.size, s.quantity])) };
writeFileSync("stock/etat.json", JSON.stringify({ maj: new Date().toISOString(), etat, derniers_mouvements: snap.movements.slice(0, 30) }, null, 2) + "\n");
console.log("État du stock enregistré dans stock/etat.json");
