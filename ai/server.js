// prezident-hra-ai: tenký proxy pro odpovědi sítě Hlas. Klíč je jen v env GEMINI_API_KEY (nikdy v kódu ani v klientovi).
"use strict";
const http = require("http");
const KEY = (process.env.GEMINI_API_KEY || "").trim();
const PORT = parseInt(process.env.PORT || "10000", 10);
const ORIGINS = (process.env.ALLOW_ORIGINS || "https://prezident-hra.onrender.com").split(",").map((x) => x.trim()).filter(Boolean);
const MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]; // gemma-4-31b-it vyřazena: trvale timeout > 20 s
const TOTAL_MS = 20000;
const errs = [];
function logErr(model, status, msg, ms) { errs.push({ t: new Date().toISOString(), model, status, msg: String(msg || "").slice(0, 300), ms }); if (errs.length > 30) errs.shift(); console.log("AIERR", model, status, ms + "ms", String(msg || "").slice(0, 200)); }
const MAX_BODY = 12000;
const IP_PER_MIN = 30, IP_PER_DAY = 1500, GLOBAL_PER_MIN = 200;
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
  "- Pole odhad_nakladu je spočtený odhad nákladů. Pokud je vyplněné a hráč se ptá kolik, použij ho v odpovědi jako fakt (číslo nebo procento HDP). Na otázku kolik musí odpověď obsahovat číslo nebo poctivé přesné číslo zatím neznám.",
  "- Nepřidávej názvy měst ani regionů (např. Lagos), pokud nejsou ve vstupu. U celostátních témat piš o celé zemi.",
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
  const o = { odhad_nakladu: clip(b.odhad, 300), prispevek_hrace: clip(b.post_hrace, 280), platne_zakony_nazvy: clip(b.zakony, 300), zeme: clip(b.country, 40), titul_hrace: clip(b.title, 20), tema_vlakna: clip(b.topic, 60), stav: b.eko === true && b.state && typeof b.state === "object" ? b.state : {}, platne_zakony_jen_pro_ekonomiku: b.eko === true, vlakno: thread, hrac_napsal: clip(b.player, 280), replies };
  return JSON.stringify(o);
}
async function callModel(model, prompt, ms) {
  const gem = model.indexOf("gemma") === 0;
  const body = gem
    ? { contents: [{ role: "user", parts: [{ text: SYS + "\n\nVSTUP:\n" + prompt }] }], generationConfig: { temperature: 0.9, maxOutputTokens: 1200 } }
    : { systemInstruction: { parts: [{ text: SYS }] }, contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.9, maxOutputTokens: 1200, responseMimeType: "application/json" } };
  const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": KEY }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) });
  if (!r.ok) { let body = ""; try { body = await r.text(); } catch {} const e = new Error("HTTP " + r.status); e.status = r.status; e.body = body; throw e; }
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

// sledování limitů modelů (free): Flash Lite 15/min, Gemma 30/min; denní limity neznáme, učíme se z 429
const LIM = { "gemini-3.5-flash-lite": 14, "gemini-3.1-flash-lite": 14, "gemma-4-31b-it": 28 };
const use = {}; for (const m of MODELS) use[m] = { min: [], coolUntil: 0, dayUntil: 0 };
let rr = 0;
function usedMin(m) { const u = use[m]; const now = Date.now(); u.min = u.min.filter((t) => now - t < 60000); return u.min.length; }
function pickModels() {
  const now = Date.now(); const n = MODELS.length; const order = [];
  for (let i = 0; i < n; i++) order.push(MODELS[(rr + i) % n]);
  rr = (rr + 1) % n;
  const free = order.filter((m) => use[m].dayUntil < now && use[m].coolUntil < now && usedMin(m) < LIM[m]);
  const later = order.filter((m) => free.indexOf(m) < 0 && use[m].dayUntil < now);
  return free.concat(later); // volné napřed, pak ty v minutovém chlazení, denně vyčerpané vynecháme
}
function noteErr(m, e) {
  const now = Date.now(); const u = use[m];
  if (e && e.status === 429) {
    const b = String(e.body || "");
    if (/PerDay|per day|daily/i.test(b)) u.dayUntil = now + 3600000 * 6; else u.coolUntil = now + 20000;
  } else if (e && (e.status === 500 || e.status === 503)) u.coolUntil = now + 5000;
}
function allDaily() { const now = Date.now(); return MODELS.every((m) => use[m].dayUntil > now); }
async function generate(b) {
  const prompt = buildPrompt(b); const t0 = Date.now(); let lastStatus = 0;
  let lastGood = null;
  const want = (Array.isArray(b.replies) ? b.replies : []).slice(0, 8).map((r) => Number(r.id) || 0);
  for (const m of pickModels()) {
    use[m].min.push(Date.now());
    const left = TOTAL_MS - (Date.now() - t0); if (left < 1200) break;
    try {
      const txt = await callModel(m, prompt, left);
      const arr = parseArr(txt);
      const out = [];
      for (const x of arr) { if (x && want.indexOf(Number(x.id)) >= 0 && typeof x.text === "string") { const t = x.text.replace(/[„“”"]/g, "").replace(/\s+/g, " ").trim().slice(0, 280); if (t.length >= 3) out.push({ id: Number(x.id), text: t }); } }
      const pf = postFilter(b, out);
      if (pf.out.length && !pf.bad) return { model: m, replies: pf.out };
      if (pf.out.length && !lastGood) lastGood = { model: m, replies: pf.out };
    } catch (e) { noteErr(m, e); lastStatus = e && e.status ? e.status : 500; logErr(m, e && e.status ? e.status : (e && e.name) || "err", (e && (e.body || e.message)) || "", Date.now() - t0); }
  }
  if (lastGood) { const kolik = (Array.isArray(b.replies) ? b.replies : []).some((r) => r && r.typ === "otazka_kolik");
    if (kolik && b.odhad) { const est = String(b.odhad).replace(/^Odhad nákladů opatření k tématu .*? je /, "Odhad nákladů je ").replace(/ \(spočteno ze stavu hry\)\.?$/, "."); lastGood.replies = lastGood.replies.map((o) => (/\d/.test(o.text) ? o : { ...o, text: (o.text + " " + est).trim() })); }
    return lastGood; }
  const kolik2 = (Array.isArray(b.replies) ? b.replies : []).some((r) => r && r.typ === "otazka_kolik");
  if (kolik2 && b.odhad) { const est = String(b.odhad).replace(/^Odhad nákladů opatření k tématu .*? je /, "Odhad nákladů je ").replace(/ \(spočteno ze stavu hry\)\.?$/, "."); return { model: "sablona", replies: want.map((id) => ({ id, text: est })) }; }
  const err = new Error("no model"); err.status = lastStatus === 429 || lastStatus === 0 ? 429 : 503; err.daily = allDaily(); throw err;
}

const ECON_RE = /%|\bHDP\b|inflac|schodek|schodk|\bdluh/i;
function sents(t) { return String(t).split(/(?<=[.!?…])\s+/).filter((x) => x.trim()); }
function postFilter(b, out) {
  const eko = b.eko === true;
  const ctx = JSON.stringify([b.thread || [], b.player || "", b.post_hrace || ""]).toLowerCase();
  const kolik = (Array.isArray(b.replies) ? b.replies : []).some((r) => r && r.typ === "otazka_kolik");
  let bad = false;
  for (const o of out) {
    let parts = sents(o.text);
    if (!eko) parts = parts.filter((x) => !ECON_RE.test(x));
    parts = parts.map((x) => x.replace(/,?\s*(v|pro)\s+region[uy]?\s+\p{Lu}\p{L}+/gu, (m) => (ctx.indexOf(m.replace(/^,?\s*(v|pro)\s+region[uy]?\s+/u, "").toLowerCase()) >= 0 ? m : "")).replace(/\s+(v|ve)\s+(Lagosu|Praze|Abuja|Abuji)\b/gu, (m, p, c) => (ctx.indexOf(String(c).toLowerCase().slice(0, 4)) >= 0 ? m : "")));
    let t = parts.join(" ").replace(/\s+/g, " ").replace(/\s+([,.!?])/g, "$1").trim();
    if (kolik && !/\d/.test(t) && !/nev[ií]m p[řr]esn[ěe]|p[řr]esn[ée] [čc][ií]slo/i.test(t)) bad = true;
    o.text = t;
  }
  out = out.filter((o) => o.text.length >= 3);
  return { out, bad: bad || !out.length };
}
function cors(res, origin) { res.setHeader("Access-Control-Allow-Origin", origin); res.setHeader("Vary", "Origin"); res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS"); res.setHeader("Access-Control-Allow-Headers", "content-type"); res.setHeader("Access-Control-Max-Age", "86400"); }
function send(res, code, obj) { res.statusCode = code; res.setHeader("content-type", "application/json; charset=utf-8"); res.end(JSON.stringify(obj)); }
const srv = http.createServer((req, res) => {
  const origin = req.headers.origin || "";
  const okO = ORIGINS.indexOf(origin) >= 0;
  if (okO) cors(res, origin);
  if (req.method === "OPTIONS") { res.statusCode = okO ? 204 : 403; return res.end(); }
  if (req.url === "/health" || req.url === "/") { if (req.method === "GET") return send(res, 200, { ok: true, key: !!KEY }); }
  if (req.url === "/stats" && req.method === "GET") { const o = {}; for (const m of MODELS) o[m] = { min: usedMin(m), cool: use[m].coolUntil > Date.now(), day: use[m].dayUntil > Date.now() }; o.errors = errs.slice(-15); return send(res, 200, o); }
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
    catch (e) { send(res, 200, { replies: [], error: "ai", retry: !(e && e.daily), daily: !!(e && e.daily) }); }
  });
});
srv.listen(PORT, () => console.log("prezident-hra-ai listening on " + PORT));
