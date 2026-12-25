// WWOTBS Daily News updater
// Runs every morning from GitHub Actions (.github/workflows/wwotbs-site.yml).
// Researches each news section with Claude + web search, writes stories in
// original words, keeps only sources that came back from a real search, and
// writes news/latest.json, news/archive/<date>.json, news/archive/index.json
// and news/print/<date>.txt in the format the wwotbs.com News page reads.
//
// Needs one secret: ANTHROPIC_API_KEY. No npm packages required (Node 20+).

import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const NEWS = path.join(ROOT, "public", "news");
const API_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.NEWS_MODEL || "claude-sonnet-5-5";
const TZ = "America/New_York";

if (!API_KEY) { console.error("Missing ANTHROPIC_API_KEY secret."); process.exit(1); }

const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date()); // YYYY-MM-DD
const longDay = new Date(today + "T12:00:00").toLocaleDateString("en-US",
  { weekday: "long", month: "long", day: "numeric", year: "numeric" });

// Section order and how each is researched. Counts match the site's past editions.
const SECTIONS = [
  { key: "world",  label: "WORLD NEWS", count: 7,
    focus: "the most important world news of the past 24-48 hours from reputable outlets (Reuters, AP, BBC, NPR and similar)." },
  { key: "local",  label: "LOCAL HAPPENINGS — METRO ATLANTA & SOUTH FULTON", short: "LOCAL HAPPENINGS", count: 7,
    focus: "Metro Atlanta news of the past 48 hours, especially South Fulton, Fairburn, Union City, East Point and College Park: city government, transit (MARTA, Beltline), community events, business openings, public safety and things residents can attend. Use local outlets such as the AJC, FOX 5 Atlanta, 11Alive, WSB-TV, WABE and Rough Draft Atlanta." },
  { key: "ai",     label: "A.I.", count: 6,
    focus: "artificial intelligence news of the past 48 hours that everyday people and creators care about: new AI tools and models, AI in music and art, laws and lawsuits, safety and jobs." },
  { key: "music",  label: "MUSIC NEWS", count: 8,
    focus: "music news of the past 48 hours with an emphasis on hip-hop, R&B and Atlanta artists, plus the music business: streaming, royalties, copyright, touring, ticketing, and tips useful to independent artists." },
  { key: "sports", label: "SPORTS", count: 6,
    focus: "sports news of the past 48 hours, Atlanta teams first (Hawks, Falcons, Braves, Atlanta United, Dream, Georgia Bulldogs, Georgia Tech), then major national results." },
  { key: "health", label: "HEALTH & WELLNESS", count: 6,
    focus: "health and wellness news of the past 72 hours: new studies, FDA decisions, public-health updates and practical wellness tips from reputable sources (NIH, CDC, FDA, major medical journals and health news outlets). Never give medical advice; where relevant, remind readers to talk to their doctor." },
];

const SYSTEM = `You are the WWOTBS News Desk for wwotbs.com, the site of Atlanta artist and radio host WenzellWashington OnTheBeats.
Today is ${longDay} (${today}), Eastern Time.
Rules you must follow:
- Research with the web_search tool first. Report only facts you found in search results today. Never invent stories, numbers, quotes or links.
- Write every headline and summary in your own original words. Do not copy sentences from sources. At most one short quote (under 12 words) per story, only if essential.
- Summaries are 2-4 plain, friendly sentences a general audience can follow. Attribute claims ("Reuters reported", "according to the CDC").
- Stay neutral on politics; describe what happened and who said what, without opinion.
- Every story needs at least one source whose url is copied exactly from a search result.
- "talk" is one short, friendly discussion question for readers.
- "date" is the date the news happened or was published, YYYY-MM-DD.
- "type" is "news" for news, "guide" for a how-to or tips piece.
- "hook" is a short, punchy display headline in the WWOTBS Top 10 style: 4-12 words, often 2-3 short sentences built on the story's most striking fact or number (e.g. "141 mph. A 45 mph ramp. A 17-year-old behind the wheel."). Factual only, never clickbait, no exaggeration.
- "kicker" is a 1-3 word topic tag in capitals, like "FALCONS", "FLU SEASON" or "NEW LAWS".
- "lede" is the story in 1-2 short sentences (under 45 words).
- "mood" is the story's tone, one of: celebratory, uplifting, alert, serious, reflective, curious. It picks the colors of the story's artwork tile (alert for safety warnings, reflective for deaths and loss).
Output: after researching, reply with ONLY a JSON array, no other text, like
[{"headline":"...","hook":"...","kicker":"...","lede":"...","mood":"...","summary":"...","talk":"...","date":"YYYY-MM-DD","type":"news","sources":[{"name":"Outlet","url":"https://..."}]}]`;

// ---------- Claude API ----------
async function callClaude(messages, maxSearches) {
  const body = {
    model: MODEL, max_tokens: 8000, system: SYSTEM, messages,
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: maxSearches }],
  };
  for (let attempt = 1; attempt <= 5; attempt++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (r.ok) return r.json();
    const text = await r.text();
    if ([429, 500, 502, 503, 529].includes(r.status) && attempt < 5) {
      const wait = 15000 * attempt;
      console.warn(`API ${r.status}, retrying in ${wait / 1000}s`);
      await new Promise(res => setTimeout(res, wait));
      continue;
    }
    throw new Error(`API error ${r.status}: ${text.slice(0, 500)}`);
  }
}

// Runs one research task. Returns { text, urls } where urls are every result URL the search actually returned.
async function research(prompt, maxSearches = 6) {
  const messages = [{ role: "user", content: prompt }];
  const urls = new Set();
  let finalText = "";
  for (let turn = 0; turn < 4; turn++) {
    const res = await callClaude(messages, maxSearches);
    let afterTools = "";
    for (const block of res.content || []) {
      if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
        for (const item of block.content) if (item.url) urls.add(norm(item.url));
        afterTools = "";
      } else if (block.type === "text") {
        afterTools += block.text;
      }
    }
    finalText = afterTools || finalText;
    if (res.stop_reason === "pause_turn") {           // long search turn: let it continue
      messages.push({ role: "assistant", content: res.content });
      continue;
    }
    break;
  }
  return { text: finalText, urls };
}

const norm = u => { try { const x = new URL(u); return (x.hostname.replace(/^www\./, "") + x.pathname).replace(/\/+$/, "").toLowerCase(); } catch { return ""; } };

function parseJson(text, open, close) {
  const a = text.indexOf(open), b = text.lastIndexOf(close);
  if (a < 0 || b <= a) throw new Error("No JSON found in reply");
  return JSON.parse(text.slice(a, b + 1));
}

function clean(stories, urls, count) {
  const out = [], seen = new Set();
  for (const s of Array.isArray(stories) ? stories : []) {
    if (!s || typeof s.headline !== "string" || typeof s.summary !== "string") continue;
    const sources = (Array.isArray(s.sources) ? s.sources : [])
      .filter(x => x && /^https:\/\//i.test(x.url || "") && urls.has(norm(x.url)))
      .map(x => ({ name: String(x.name || new URL(x.url).hostname).slice(0, 80), url: x.url }));
    if (!sources.length) continue;                     // drop anything without a verified source
    const key = s.headline.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 40);
    if (seen.has(key)) continue; seen.add(key);
    out.push({
      headline: s.headline.trim().slice(0, 160),
      hook: String(s.hook || "").trim().slice(0, 120),
      kicker: String(s.kicker || "").trim().toUpperCase().slice(0, 30),
      lede: String(s.lede || "").trim().slice(0, 320),
      mood: ["celebratory","uplifting","alert","serious","reflective","curious"].includes(s.mood) ? s.mood : undefined,
      summary: s.summary.trim().slice(0, 900),
      talk: String(s.talk || "").trim().slice(0, 200),
      date: /^\d{4}-\d{2}-\d{2}$/.test(s.date) ? s.date : today,
      type: s.type === "guide" ? "guide" : "news",
      sources,
    });
    if (out.length >= count) break;
  }
  return out;
}

// ---------- Build the edition ----------
const FALLBACK_QUOTES = [
  { text: "If there is no struggle, there is no progress.", author: "Frederick Douglass",
    source: { name: "National Park Service, Frederick Douglass National Historic Site", url: "https://home.nps.gov/frdo/learn/historyculture/thoughts-for-all-time.htm" } },
];
const AFFIRMATIONS = [
  "I keep showing up for my dreams, one step and one song at a time.",
  "My voice matters, and today I use it with purpose.",
  "I am building something bigger than today, and I'm proud of the work.",
  "I choose progress over perfection.",
  "I lift my community as I climb.",
  "Every setback is setting me up for a comeback.",
  "I bring my best energy to everything I touch today.",
];

async function inspiration() {
  const fallback = { affirmation: AFFIRMATIONS[new Date(today).getUTCDate() % AFFIRMATIONS.length],
    quote: FALLBACK_QUOTES[0] };
  try {
    const { text, urls } = await research(
      `Create today's Daily Inspiration. 1) Write one short, original, uplifting affirmation in first person (under 20 words) for creators and hard-working people. ` +
      `2) Find one well-known inspirational quote by a person who died before 1950 (public domain), and confirm its wording and attribution with web_search on a reputable page (a museum, library, government or university site). ` +
      `Reply with ONLY JSON: {"affirmation":"...","quote":{"text":"...","author":"...","source":{"name":"...","url":"https://..."}}}`, 3);
    const j = parseJson(text, "{", "}");
    if (j.affirmation && j.quote?.text && j.quote?.author && urls.has(norm(j.quote.source?.url || ""))) return j;
    if (j.affirmation) return { ...fallback, affirmation: String(j.affirmation).slice(0, 200) };
  } catch (e) { console.warn("Inspiration failed, using fallback:", e.message); }
  return fallback;
}

function printEdition(d) {
  const EQ = "=".repeat(60), DASH = "-".repeat(60);
  const S = Object.fromEntries(SECTIONS.map(s => [s.key, s]));
  const L = ["WWOTBS NEWS & ENTERTAINMENT", `Daily Edition — ${longDay}`, "www.wwotbs.com/#news", EQ, "", "TODAY'S TOP 10", DASH];
  d.top.forEach((t, i) => L.push(`${String(i + 1).padStart(2)}. [${S[t.cat].short || S[t.cat].label}] ${t.headline}`));
  const q = d.inspiration.quote;
  L.push("", EQ, "DAILY INSPIRATION", EQ, "", `TODAY'S AFFIRMATION: ${d.inspiration.affirmation}`, "",
    `QUOTE OF THE DAY: "${q.text}" — ${q.author}`, `Source: ${q.source.name} — ${q.source.url}`, "");
  for (const s of SECTIONS) {
    const items = d.categories[s.key] || [];
    if (!items.length) continue;
    L.push(EQ, `${s.label}: TOP ${items.length}`, EQ, "");
    items.forEach((t, i) => L.push(`${i + 1}. ${t.headline.toUpperCase()}`, `   (${t.date})`, t.summary, "",
      `TALK ABOUT IT: ${t.talk}`, "", "Source(s): " + t.sources.map(x => `${x.name} — ${x.url}`).join("; "), "", "-".repeat(40), ""));
  }
  L.push("Health & Wellness items are general information from the cited sources, not medical advice. Consult your doctor before changing medications, diet or exercise.", "",
    "Stories researched from the outlets cited above and written in original language by the WWOTBS News Desk.",
    "© WenzellWashington OnTheBeats. Corrections: contact via www.wwotbs.com/#bookings");
  return L.join("\n") + "\n";
}

async function main() {
  console.log(`Building WWOTBS Daily News for ${today} with ${MODEL}`);
  const categories = {};
  for (const s of SECTIONS) {
    try {
      const { text, urls } = await research(
        `Research and write the ${s.label} section for today's edition: ${s.focus} ` +
        `Search several times to cover different stories. Return the ${s.count} best distinct stories, most important first.`);
      categories[s.key] = clean(parseJson(text, "[", "]"), urls, s.count);
      console.log(`  ${s.key}: ${categories[s.key].length} stories`);
    } catch (e) {
      console.warn(`  ${s.key}: failed (${e.message})`);
      categories[s.key] = [];
    }
  }

  const filled = SECTIONS.filter(s => categories[s.key].length >= 2).length;
  if (filled < 4) {                                    // keep yesterday's edition rather than publish a thin one
    console.error(`Only ${filled} sections had enough verified stories. Keeping the current edition.`);
    process.exit(1);
  }

  // Top 10 card colours (background, text, accent), one per card, in the WWOTBS Top 10 template style.
  const PALETTES = [
    { bg:"#10202e", ink:"#f3efe6", accent:"#5fb4ff" }, { bg:"#211031", ink:"#ffe14d", accent:"#ff5fbf" },
    { bg:"#0b2a1f", ink:"#f5f3ec", accent:"#9fd356" }, { bg:"#13233a", ink:"#efe6d2", accent:"#e3b04b" },
    { bg:"#2a1140", ink:"#fff3ea", accent:"#ffb3d1" }, { bg:"#0f1a2b", ink:"#f4f1e4", accent:"#f0c75e" },
    { bg:"#1a0d0d", ink:"#fff1dc", accent:"#ff6b4a" }, { bg:"#1c1c1c", ink:"#f3eee6", accent:"#e0a84a" },
    { bg:"#1a1206", ink:"#fff6e0", accent:"#ffcc33" }, { bg:"#0d2626", ink:"#eefaf6", accent:"#6fe3c8" } ];
  // Top 10: take stories round-robin across sections, Atlanta first.
  const order = ["local", "world", "ai", "music", "sports", "health"], top = [];
  for (let i = 0; top.length < 10 && i < 10; i++)
    for (const k of order) if (top.length < 10 && categories[k][i]) top.push({ ...categories[k][i], cat: k, palette: PALETTES[top.length % PALETTES.length] });

  const data = {
    date: today, generated: new Date().toISOString(), intro: "news/intro.mp3",
    print: `news/print/${today}.txt`, top, inspiration: await inspiration(), categories,
  };

  fs.mkdirSync(path.join(NEWS, "archive"), { recursive: true });
  fs.mkdirSync(path.join(NEWS, "print"), { recursive: true });
  const json = JSON.stringify(data, null, 1);
  fs.writeFileSync(path.join(NEWS, "latest.json"), json);
  fs.writeFileSync(path.join(NEWS, "archive", `${today}.json`), json);
  const idxFile = path.join(NEWS, "archive", "index.json");
  // Old editions are never dropped. The list is the saved list plus every edition file in
  // the archive folder, so it repairs itself if index.json is ever deleted or damaged.
  let idx = {};
  try { idx = JSON.parse(fs.readFileSync(idxFile, "utf8")) || {}; } catch {}
  const onDisk = fs.readdirSync(path.join(NEWS, "archive"))
    .filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map(f => f.slice(0, 10));
  idx.editions = [...new Set([today, ...(Array.isArray(idx.editions) ? idx.editions : []), ...onDisk])].sort().reverse();
  fs.writeFileSync(idxFile, JSON.stringify(idx));
  fs.writeFileSync(path.join(NEWS, "print", `${today}.txt`), printEdition(data));
  console.log(`Done: ${top.length} top stories, ${Object.values(categories).flat().length} total.`);
}

main().catch(e => { console.error(e); process.exit(1); });
