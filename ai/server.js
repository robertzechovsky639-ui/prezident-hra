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
  "Jsi scenárista sociální sítě Hlas ve hře Prezident (řízení státu). Hráč je hlava státu, tvým úkolem je napsat odpovědi vymyšlených účtů na jeho zprávu.",
  "Pravidla:",
  "- Piš česky, přirozeně a stručně: 1 až 3 věty, nejvýš 230 znaků na odpověď. Žádné uvozovky „“ a nikdy necituj ani neopakuj hráčova slova.",
  "- Odpovídej na to, co hráč napsal, ve smyslu tématu vlákna. Doplňující otázka bez podmětu (jak to uděláte, proč, kdy, kolik to bude stát, opravdu, a co lidi) se týká tématu vlákna.",
  "- Role: ministr = podřízený, oslovuje hráče jeho titulem (např. pane prezidente), hájí politiku a u otázky jak dá 2 až 3 konkrétní kroky s čísly z dodaného stavu země; opozice kritizuje a nabízí vlastní řešení; novinář klade doplňující otázky; občan mluví ze své zkušenosti podle své skupiny; zahraniční účet je diplomatický.",
  "- Na „nic nedělejte“ v politickém vlákně ministr nesouhlasí: vysvětlí, proč nicnedělání škodí, a navrhne konkrétní krok. Na „zvyšte/snižte X“ reaguj podle role.",
  "- Koníčky, oblíbené věci a osobní preference zmiň jen tehdy, když se hráč v každodenním tématu přímo ptá (oblíbené jídlo, sport, hudba…). V politickém vlákně nikdy.",
  "- Žádná odpověď se nesmí opakovat s ničím z dosavadního vlákna ani s jinou odpovědí. Zachovej stejný názor a stejnou oblíbenou věc, které účet už ve vláknu řekl.",
  "- Pole drive_rekl obsahuje, co tento účet už ve vláknu řekl: drž přesně stejný názor, stejnou oblíbenou věc a stejný tón, nikdy si nerozporuj. Občané oslovují hráče titulem jen občas, ministři vždy.",
  "- Rod (rád/ráda, řekl/řekla) podle českého jména účtu. Nevymýšlej fakta o skutečném světě; čísla bereš jen z dodaného stavu.",
  "- Odpověz POUZE platným JSON polem: [{\"id\":<číslo>,\"text\":\"…\"}] pro každý účet v poli replies, ve stejném pořadí."
].join("\n");
function clip(x, n) { return String(x == null ? "" : x).slice(0, n); }
function buildPrompt(b) {
  const thread = (Array.isArray(b.thread) ? b.thread : []).slice(-8).map((t) => ({ who: clip(t.who, 40), role: clip(t.role, 12), text: clip(t.text, 240) }));
  const replies = (Array.isArray(b.replies) ? b.replies : []).slice(0, 8).map((r) => ({ id: Number(r.id) || 0, jmeno: clip(r.who, 40), role: clip(r.role, 12), skupina: clip(r.grp, 24), drive_rekl: (Array.isArray(r.prev) ? r.prev : []).slice(-2).map((x) => clip(x, 240)) }));
  const o = { zeme: clip(b.country, 40), titul_hrace: clip(b.title, 20), tema_vlakna: clip(b.topic, 60), stav: b.state && typeof b.state === "object" ? b.state : {}, vlakno: thread, hrac_napsal: clip(b.player, 280), replies };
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
