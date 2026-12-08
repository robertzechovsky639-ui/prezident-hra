// prezident-hra-ai: tenký proxy pro odpovědi sítě Hlas. Klíč je jen v env GEMINI_API_KEY (nikdy v kódu ani v klientovi).
"use strict";
const http = require("http");
const KEY = (process.env.GEMINI_API_KEY || "").trim();
const PORT = parseInt(process.env.PORT || "10000", 10);
const ORIGINS = (process.env.ALLOW_ORIGINS || "https://prezident-hra.onrender.com").split(",").map((x) => x.trim()).filter(Boolean);
const MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemma-4-31b-it"];
const TOTAL_MS = 8000;
const MAX_BODY = 12000;
const IP_PER_MIN = 12, IP_PER_DAY = 300, GLOBAL_PER_MIN = 40;
const hits = new Map(); // ip -> {min:[ts], day:[ts]}
let gl = [];
function limited(ip) {
  const now = Date.now();
  gl = gl.filter((t) => now - t < 60000);
  const h = hits.get(ip) || { min: [], day: [] };
  h.min = h.min.filter((t) => now - t < 60000); h.day = h.day.filter((t) => now - t < 86400000);
  if (h.min.length >= IP_PER_MIN || h.day.length >= IP_PER_DAY || gl.length >= GLOBAL_PER_MIN) { hits.set(ip, h); return true; }
  h.min.push(now); h.day.push(now); gl.push(now); hits.set(ip, h);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.day.length || now - v.day[v.day.length - 1] > 86400000) hits.delete(k);
  return false;
}
const SYS = [
  "Jsi scenárista sociální sítě Hlas ve hře Prezident (řízení státu). Hráč je hlava státu; ty píšeš odpovědi vymyšlených účtů na jeho zprávu.",
  "Pravidla:",
  "- Pole prispevek_hrace je příspěvek, který hráč sám zveřejnil a pod kterým běží vlákno. Pokud hrac_napsal je prázdné nebo obecná odpověď, ber otázku z prispevek_hrace. Každá odpověď musí reagovat na to, co hráč v prispevek_hrace napsal; jiná témata (chudoba, inflace, menšiny) do odpovědi nepřidávej, pokud o nich hráč nemluvil.",
  "- Čísla: VSTUP obsahuje pole stav se skutečnými údaji ze hry (schodek_hdp, dluh_hdp, inflace, nezamestnanost, rust_hdp, popularita, platne_zakony) a platné zákony. Používej POUZE tato čísla, nikdy si nevymýšlej žádné jiné údaje ani procenta, částky a termíny. Když číslo neznáš, napiš to bez čísla (např. nevím přesně, kolik to bude stát). Nepoužívej čísla slovy (deset procent, dvě miliardy) ani nové procenta či částky. Číslo ze stavu smíš použít jen tak, jak je, a s jeho významem (schodek ≠ úspora). Ekonomická čísla (schodek, dluh, inflace, růst HDP, nezaměstnanost) zmiň jen tehdy, když se vlákno týká rozpočtu, daní, cen nebo ekonomiky; u jiných témat (technologie, jídlo, sport, kultura) je úplně vynech a nepiš žádná čísla. Piš česky s desetinnou čárkou a srozumitelně: schodek 3,3 % HDP, dluh 35 % HDP; nikdy nepiš schodek hdp.",
  "- Buď konkrétní: místo obecných frází uveď konkrétní opatření (co přesně se změní, pro koho). Nikdy nepiš vyhýbavě doufám, sledujeme to, to se uvidí, úřady to dotáhnou.",
  "- Otázka hráče: pokud je hráč_napsal otázka (pole typ = otazka_jak, otazka_proc, otazka_kolik, otazka_kdy, otazka), první věta odpovědi MUSÍ přímo a konkrétně odpovědět na ni. Jak → 1–2 konkrétní kroky (kdo, co). Kolik → číslo ze stavu, nebo poctivě nevím přesně. Proč → konkrétní důvod. Žádné vyhýbavé věty typu doufám, že to úřady dotáhnou, sledujeme to, to se uvidí.",
  "- Příkaz (typ = prikaz, např. nic nedělejte, zvyšte daně): reaguj na příkaz. V politickém vlákně nic nedělejte nikdy neodsouhlasuj: vysvětli, proč nicnedělání škodí, a navrhni konkrétní krok.",
  "- Role: ministr = podřízený, plán (oslovuje hráče jeho titulem, např. pane prezidente), odpovídá jako ministr s plánem; opozice kritizuje a nabízí vlastní řešení; novinář klade doplňující otázky; podnikatel odpovídá z pohledu byznysu (daně, náklady, investice, firmy); občan mluví ze své zkušenosti podle skupiny (skupina); zahraniční účet je diplomatický.",
  "- Hráč oslovuje autora, kterému odpovídá: když je ten účet ministr, odpoví ministr. Občané odpovídají jako občané.",
  "- Koníčky a osobní preference zmiň jen tehdy, když se hráč v každodenním tématu přímo ptá. V politickém vlákně nikdy.",
  "- Žádná odpověď se nesmí opakovat s ničím z vlákna ani s jinou odpovědí. Pole drive_rekl je, co tento účet už ve vláknu řekl: drž stejný názor a stejnou oblíbenou věc, nikdy si nerozporuj.",
  "- Piš česky, přirozeně a stručně: 1 až 3 věty, nejvýš 230 znaků na odpověď. Bez uvozovek „“ a nikdy necituj hráčova slova. Rod podle českého jména účtu.",
  "- Odpověz POUZE platným JSON polem: [{\"id\":<číslo>,\"text\":\"...\"}] pro každý účet v poli replies, ve stejném pořadí."
].join("\n");
function clip(x, n) { return String(x == null ? "" : x).slice(0, n); }
function buildPrompt(b) {
  const thread = (Array.isArray(b.thread) ? b.thread : []).slice(-8).map((t) => ({ who: clip(t.who, 40), role: clip(t.role, 12), text: clip(t.text, 240) }));
  const replies = (Array.isArray(b.replies) ? b.replies : []).slice(0, 8).map((r) => ({ id: Number(r.id) || 0, jmeno: clip(r.who, 40), role: clip(r.role, 12), skupina: clip(r.grp, 24), drive_rekl: (Array.isArray(r.prev) ? r.prev : []).slice(-2).map((x) => clip(x, 240)), typ: clip(r.typ, 16), podnikatel: !!r.podnikatel }));
  const o = { prispevek_hrace: clip(b.post_hrace, 280), platne_zakony_nazvy: clip(b.zakony, 300), zeme: clip(b.country, 40), titul_hrace: clip(b.title, 20), tema_vlakna: clip(b.topic, 60), stav: b.state && typeof b.state === "object" ? b.state : {}, vlakno: thread, hrac_napsal: clip(b.player, 280), replies };
  return JSON.stringify(o);
}
async function callModel(model, prompt, ms) {
  const gem = model.indexOf("gemma") === 0;
  const body = gem
    ? { contents: [{ role: "user", parts: [{ text: SYS + "\n\nVSTUP:\n" + prompt }] }], generationConfig: { temperature: 0.9, maxOutputTokens: 1200 } }
    : { systemInstruction: { parts: [{ text: SYS }] }, contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.9, maxOutputTokens: 1200, responseMimeType: "application/json" } };
  const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": KEY }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) });
  if (!r.ok) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; }
  const j = await r.json();
  const parts = j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts || [];
  const txt = parts.map((p) => (p.thought ? "" : p.text || "")).join("");
  return txt;
}
function parseArr(txt) {
  let t = String(txt).trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const a = t.indexOf("["), z = t.lastIndexOf("]");
  if (a < 0 || z < a) throw new Error("no json");
  const arr = JSON.parse(t.slice(a, z + 1));
  if (!Array.isArray(arr)) throw new Error("not array");
  return arr;
}
async function generate(b) {
  const prompt = buildPrompt(b); const t0 = Date.now(); let lastStatus = 0;
  const want = (Array.isArray(b.replies) ? b.replies : []).slice(0, 8).map((r) => Number(r.id) || 0);
  for (const m of MODELS) {
    const left = TOTAL_MS - (Date.now() - t0); if (left < 1200) break;
    try {
      const txt = await callModel(m, prompt, left);
      const arr = parseArr(txt);
      const out = [];
      for (const x of arr) { if (x && want.indexOf(Number(x.id)) >= 0 && typeof x.text === "string") { const t = x.text.replace(/[„“”"]/g, "").replace(/\s+/g, " ").trim().slice(0, 280); if (t.length >= 3) out.push({ id: Number(x.id), text: t }); } }
      if (out.length) return { model: m, replies: out };
    } catch (e) { lastStatus = e && e.status ? e.status : 500; }
  }
  const err = new Error("no model"); err.status = lastStatus === 429 || lastStatus === 0 ? 429 : 503; throw err;
}
function cors(res, origin) { res.setHeader("Access-Control-Allow-Origin", origin); res.setHeader("Vary", "Origin"); res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS"); res.setHeader("Access-Control-Allow-Headers", "content-type"); res.setHeader("Access-Control-Max-Age", "86400"); }
function send(res, code, obj) { res.statusCode = code; res.setHeader("content-type", "application/json; charset=utf-8"); res.end(JSON.stringify(obj)); }
const srv = http.createServer((req, res) => {
  const origin = req.headers.origin || "";
  const okO = ORIGINS.indexOf(origin) >= 0;
  if (okO) cors(res, origin);
  if (req.method === "OPTIONS") { res.statusCode = okO ? 204 : 403; return res.end(); }
  if (req.url === "/health" || req.url === "/") { if (req.method === "GET") return send(res, 200, { ok: true, key: !!KEY }); }
  if (req.method !== "POST" || req.url !== "/reply") return send(res, 404, { error: "not found" });
  if (!okO) return send(res, 403, { error: "origin" });
  if (!KEY) return send(res, 503, { error: "no key" });
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  if (limited(ip)) { res.setHeader("Retry-After", "30"); return send(res, 429, { error: "rate" }); }
  let size = 0; const chunks = [];
  req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(); } else chunks.push(c); });
  req.on("error", () => undefined);
  req.on("end", async () => {
    if (size > MAX_BODY) return;
    let b; try { b = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return send(res, 400, { error: "json" }); }
    if (!b || !Array.isArray(b.replies) || !b.replies.length) return send(res, 400, { error: "replies" });
    try { const r = await generate(b); send(res, 200, r); }
    catch (e) { send(res, e && e.status === 429 ? 429 : 503, { error: "ai" }); }
  });
});
srv.listen(PORT, () => console.log("prezident-hra-ai listening on " + PORT));
