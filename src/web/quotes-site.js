// The Quote Book website. Server-rendered HTML, no JavaScript, members only.

import { ensureQuoteTables } from "../commands/quotes.js";
import { currentSession, finishLogin, logout, startLogin, stillMember } from "./auth.js";

const PAGE_SIZE = 120;

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SECURITY_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Cache-Control": "private, no-store",
};

const html = (body, status = 200) => new Response(body, { status, headers: SECURITY_HEADERS });

const STYLES = `
:root {
  --paper: #eef1f6; --ink: #1c2140; --muted: #596083; --line: #d6dbe7;
  --pink: #ff4fa3; --blue: #2f6bff; --field: #ffffff;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root { --paper: #121528; --ink: #eceef8; --muted: #9aa1c2; --line: #2b3050; --field: #1a1e36; --blue: #7a9dff; color-scheme: dark; }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0; background: var(--paper); color: var(--ink);
  font-family: "Bricolage Grotesque", system-ui, sans-serif; font-size: 17px; line-height: 1.5;
}
a { color: inherit; text-decoration-thickness: 1px; text-underline-offset: 3px; }
a:hover { color: var(--blue); }
:focus-visible { outline: 3px solid var(--blue); outline-offset: 3px; border-radius: 2px; }
.wrap { max-width: 1180px; margin: 0 auto; padding: 0 24px; }
header.top { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; padding: 28px 0 0; }
.brand { font-weight: 800; font-size: 1.05rem; letter-spacing: -0.01em; text-decoration: none; }
.brand span { color: var(--muted); font-weight: 500; }
.who { color: var(--muted); font-size: 0.95rem; }

/* The one loud thing: today's quote, printed like a slightly misregistered riso. */
.today { padding: 72px 0 64px; border-bottom: 1px solid var(--line); }
.today p.label { margin: 0 0 18px; color: var(--muted); font-size: 0.95rem; }
.today blockquote { margin: 0; }
.today blockquote p {
  margin: 0; max-width: 15ch; font-weight: 800; font-size: clamp(2.4rem, 7vw, 5.6rem); line-height: 0.98; letter-spacing: -0.035em;
  text-shadow: 0.045em 0.035em 0 var(--pink), -0.03em -0.02em 0 var(--blue);
  overflow-wrap: anywhere; /* a long unbroken word ("HAHAHAHAHA…") wraps instead of widening the page */
}
.today footer { margin-top: 26px; font-size: 1.15rem; font-weight: 600; }
.today footer a { color: var(--muted); font-weight: 400; margin-left: 12px; }

.intro { color: var(--muted); max-width: 60ch; margin: 28px 0 0; }
.intro a { color: var(--ink); }
.panel {
  margin: 36px 0 8px; padding: 22px 24px; background: var(--field); border: 1.5px solid var(--line); border-radius: 18px;
  display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px;
}
.panel .field { display: grid; gap: 8px; min-width: 0; }
.panel .label { font-size: 0.92rem; font-weight: 700; }
.panel .hint { color: var(--muted); font-weight: 400; }
form.find { display: flex; gap: 10px; min-width: 0; }
form.find button { flex: none; }
form.find input[type=search] {
  flex: 1 1 auto; width: 100%; min-width: 0; font: inherit; color: var(--ink); background: var(--paper);
  border: 1.5px solid var(--line); border-radius: 999px; padding: 10px 18px;
}
form.find button {
  font: inherit; font-weight: 700; color: var(--paper); background: var(--ink);
  border: 0; border-radius: 999px; padding: 10px 22px; cursor: pointer;
}
.chips { display: flex; flex-wrap: wrap; gap: 8px; margin: 0; padding: 0; list-style: none; }
.chips a {
  display: inline-block; text-decoration: none; color: var(--ink); background: var(--paper);
  border: 1.5px solid var(--line); border-radius: 999px; padding: 5px 14px; font-size: 0.95rem;
}
.chips a:hover { border-color: var(--blue); color: var(--ink); }
.chips a span { color: var(--muted); margin-left: 4px; }
.chips a[aria-current=true] { background: var(--ink); border-color: var(--ink); color: var(--paper); font-weight: 700; }
.chips a[aria-current=true] span { color: inherit; opacity: 0.7; }
.status { display: flex; flex-wrap: wrap; gap: 6px 16px; align-items: baseline; margin: 26px 0 6px; }
.status p { margin: 0; font-weight: 600; }
.status a { color: var(--blue); font-weight: 700; }
mark { background: color-mix(in srgb, var(--pink) 30%, transparent); color: inherit; border-radius: 3px; padding: 0 2px; }
.wall footer a.person { color: var(--ink); font-weight: 600; text-decoration: none; }
.wall footer a.person:hover { color: var(--blue); text-decoration: underline; }
.wall { columns: 20rem; column-gap: 56px; padding-bottom: 80px; }
.wall article { break-inside: avoid; padding: 26px 0 22px; border-top: 1px solid var(--line); }
.wall blockquote { margin: 0; }
.wall blockquote p { margin: 0; font-size: 1.32rem; line-height: 1.32; font-weight: 600; letter-spacing: -0.01em; overflow-wrap: anywhere; }
.wall footer { margin-top: 10px; color: var(--muted); font-size: 0.95rem; display: flex; flex-wrap: wrap; gap: 4px 14px; }
.wall footer strong { color: var(--ink); font-weight: 600; }

.empty { padding: 60px 0 100px; font-size: 1.15rem; }
.gate { min-height: 100vh; display: grid; place-content: center; padding: 40px 24px; }
.gate h1 {
  margin: 0; font-weight: 800; font-size: clamp(2.8rem, 9vw, 6rem); line-height: 0.95; letter-spacing: -0.04em;
  text-shadow: 0.045em 0.035em 0 var(--pink), -0.03em -0.02em 0 var(--blue);
}
.gate p { max-width: 34ch; font-size: 1.15rem; color: var(--muted); margin: 22px 0 30px; }
.gate a.button {
  display: inline-block; text-decoration: none; font-weight: 700; color: #fff; background: #5865f2;
  border-radius: 999px; padding: 14px 26px;
}
.gate a.button:hover { color: #fff; background: #4752c4; }
footer.site { color: var(--muted); font-size: 0.9rem; padding: 0 0 40px; }
@media (max-width: 600px) {
  .wrap { padding: 0 16px; }
  .today { padding: 48px 0 44px; }
  .wall { column-gap: 0; }
  .panel { padding: 18px 16px; }
  form.find button { padding: 10px 16px; }
}
`;

function page(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..800&display=swap" rel="stylesheet">
<style>${STYLES}</style>
</head>
<body>${body}</body>
</html>`;
}

function gatePage({ heading, message, next, signedIn, status }) {
  const action = signedIn
    ? `<a class="button" href="/auth/logout">Sign out</a>`
    : `<a class="button" href="/auth/login?next=${encodeURIComponent(next)}">Sign in with Discord</a>`;
  return html(
    page(
      "Quote Book",
      `<main class="gate"><h1>${escapeHtml(heading)}</h1><p>${escapeHtml(message)}</p><div>${action}</div></main>`,
    ),
    status ?? (signedIn ? 403 : 200),
  );
}

const formatDate = (ms, timeZone) =>
  new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone });

// A raw "<@id>" speaker is one the sync hasn't named yet.
const speakerOf = (q) => (q.speaker && !/^<@!?\d+>$/.test(q.speaker) ? q.speaker : "Unknown");
// Mentions the bot couldn't name when the quote was saved.
const quoteText = (q) => q.text.replace(/<@!?\d+>/g, "@someone");
const messageLink = (q) => `https://discord.com/channels/${q.guild_id}/${q.channel_id}/${q.message_id}`;

/** Same quote all day, a different one tomorrow. */
export function dailyIndex(count, timeZone, date = new Date()) {
  const key = date.toLocaleDateString("en-CA", { timeZone });
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % count;
}

/** Escape text and wrap each case-insensitive match of `term` in <mark>. */
export function highlight(text, term) {
  if (!term) return escapeHtml(text);
  const lower = text.toLowerCase();
  const needle = term.toLowerCase();
  let out = "";
  let at = 0;
  for (let i = lower.indexOf(needle); i !== -1; i = lower.indexOf(needle, at)) {
    out += escapeHtml(text.slice(at, i)) + `<mark>${escapeHtml(text.slice(i, i + needle.length))}</mark>`;
    at = i + needle.length;
  }
  return out + escapeHtml(text.slice(at));
}

function quoteCard(q, timeZone, { term, personHref }) {
  const who = speakerOf(q);
  return `<article>
<blockquote><p>“${highlight(quoteText(q), term)}”</p></blockquote>
<footer><a class="person" href="${escapeHtml(personHref(q.speaker ?? "Unknown"))}" title="See only ${escapeHtml(who)}'s quotes">${highlight(who, term)}</a><span>${formatDate(q.posted_at, timeZone)}</span><a href="${messageLink(q)}">Open in Discord</a></footer>
</article>`;
}

function link(params, changes) {
  const p = new URLSearchParams(params);
  for (const [k, v] of Object.entries(changes)) {
    if (v == null || v === "") p.delete(k);
    else p.set(k, v);
  }
  const s = p.toString();
  return s ? `?${s}` : "?";
}

export async function renderQuoteBook(env, book, session, searchParams) {
  const timeZone = env.TIMEZONE || "America/New_York";
  const q = (searchParams.get("q") ?? "").trim().slice(0, 100);
  const by = (searchParams.get("by") ?? "").trim().slice(0, 60);
  const sort = ["new", "shuffle"].includes(searchParams.get("sort")) ? searchParams.get("sort") : "new";
  const params = { q, by, sort: sort === "new" ? "" : sort };

  const { results: totals } = await env.DB.prepare("SELECT COUNT(*) AS n FROM quotes WHERE guild_id = ?").bind(book.guild_id).all();
  const total = totals[0]?.n ?? 0;

  let today = null;
  if (total) {
    today = await env.DB.prepare("SELECT * FROM quotes WHERE guild_id = ? ORDER BY message_id LIMIT 1 OFFSET ?")
      .bind(book.guild_id, dailyIndex(total, timeZone))
      .first();
  }

  const { results: speakers } = await env.DB.prepare(
    `SELECT COALESCE(speaker, 'Unknown') AS name, COUNT(*) AS n FROM quotes WHERE guild_id = ?
     GROUP BY COALESCE(speaker, 'Unknown') ORDER BY n DESC LIMIT 12`,
  )
    .bind(book.guild_id)
    .all();

  const where = ["guild_id = ?"];
  const args = [book.guild_id];
  if (q) {
    // Escape LIKE's wildcards so "_" or "50%" match literally, like highlight() does.
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push("(text LIKE ? ESCAPE '\\' OR speaker LIKE ? ESCAPE '\\')");
    args.push(like, like);
  }
  if (by) {
    if (by === "Unknown") where.push("speaker IS NULL");
    else {
      where.push("speaker = ?");
      args.push(by);
    }
  }
  const order = sort === "shuffle" ? "RANDOM()" : "posted_at DESC";
  const { results: shown } = await env.DB.prepare(
    `SELECT * FROM quotes WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ${PAGE_SIZE}`,
  )
    .bind(...args)
    .all();

  const serverName = book.guild_name || "your server";
  const filtered = Boolean(q || by);
  const personHref = (name) => link({ by: name }, {});
  const sortLink = (value, label) =>
    `<li><a href="${escapeHtml(link(params, { sort: value === "new" ? "" : value }))}" aria-current="${sort === value}">${label}</a></li>`;
  const byLink = (name, label, n) =>
    `<li><a href="${escapeHtml(link(params, { by: name }))}" aria-current="${by === (name ?? "")}">${escapeHtml(label)}${n ? `<span>${n}</span>` : ""}</a></li>`;

  // Today's quote is the welcome; once someone is searching, results come first.
  const hero = today && !filtered
    ? `<section class="today"><p class="label">Quote of the day</p>
<blockquote><p>“${escapeHtml(quoteText(today))}”</p></blockquote>
<footer>${escapeHtml(speakerOf(today))}<a href="${messageLink(today)}">Open in Discord</a></footer></section>`
    : "";

  const channelLink = `https://discord.com/channels/${book.guild_id}/${book.channel_id}`;
  const intro = `<p class="intro">Every quote posted in <a href="${channelLink}">the quotes channel</a>, saved automatically. Search for words, or pick a person to see only what they said.</p>`;

  const controls = total
    ? `<section class="panel" aria-label="Find quotes">
<div class="field"><label class="label" for="q">Search <span class="hint">words in a quote, or a name</span></label>
<form class="find" method="get" role="search">
<input id="q" type="search" name="q" value="${escapeHtml(q)}" placeholder="e.g. LIRR">
${by ? `<input type="hidden" name="by" value="${escapeHtml(by)}">` : ""}${params.sort ? `<input type="hidden" name="sort" value="${escapeHtml(params.sort)}">` : ""}
<button type="submit">Search</button>
</form></div>
<div class="field"><span class="label" id="who">Who said it${speakers.length >= 12 ? ` <span class="hint">(most quoted; search to find others)</span>` : ""}</span>
<ul class="chips" aria-labelledby="who">${byLink(null, "Everyone")}${speakers.map((sp) => byLink(sp.name, speakerOf({ speaker: sp.name }), sp.n)).join("")}</ul></div>
<div class="field"><span class="label" id="order">Order</span>
<ul class="chips" aria-labelledby="order">${sortLink("new", "Newest first")}${sortLink("shuffle", "Shuffle")}</ul></div>
</section>`
    : "";

  const plural = (n) => `${n} ${n === 1 ? "quote" : "quotes"}`;
  const describe = [by ? `from <strong>${escapeHtml(speakerOf({ speaker: by === "Unknown" ? null : by }))}</strong>` : "", q ? `matching “<strong>${escapeHtml(q)}</strong>”` : ""]
    .filter(Boolean)
    .join(" ");
  const capped = shown.length === PAGE_SIZE ? `, showing the first ${PAGE_SIZE}` : "";
  const status = filtered
    ? `<div class="status"><p>${shown.length ? `${shown.length === PAGE_SIZE ? `${PAGE_SIZE}+ quotes` : plural(shown.length)} ${describe}` : `No quotes ${describe}`}</p><a href="${escapeHtml(link({ sort: params.sort }, {}))}">Clear filters</a></div>`
    : total
      ? `<div class="status"><p>All ${plural(total)}${capped}${sort === "shuffle" ? ", shuffled" : ", newest first"}</p></div>`
      : "";

  const body = shown.length
    ? `<section class="wall">${shown.map((quote) => quoteCard(quote, timeZone, { term: q, personHref })).join("\n")}</section>`
    : total
      ? `<p class="empty">Try a different word, or <a href="?">show every quote</a>.</p>`
      : `<p class="empty">No quotes saved yet. Post one in the quotes channel, like <strong>"I'm not lost, the LIRR is" - Ashar</strong>, and it shows up here within a few minutes.</p>`;

  return html(
    page(
      `Quote Book: ${serverName}`,
      `<div class="wrap">
<header class="top"><a class="brand" href="?">Quote Book <span>${escapeHtml(serverName)}</span></a>
<span class="who">${escapeHtml(session.username ?? "")} <a href="/auth/logout">Sign out</a></span></header>
${intro}
${hero}
${controls}
${status}
${body}
<footer class="site">New quotes from the quotes channel appear within a few minutes.</footer>
</div>`,
    ),
  );
}

/** Handle GET requests for the website. Returns null for paths it doesn't own. */
export async function handleWeb(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/auth/login") return startLogin(request, env);
  if (path === "/auth/callback") return finishLogin(request, env);
  if (path === "/auth/logout") return logout(request, env);
  if (path !== "/quotes" && !path.startsWith("/quotes/")) return null;

  await ensureQuoteTables(env);
  const session = await currentSession(request, env);
  const guildId = path.split("/")[2];

  if (!session) {
    return gatePage({
      heading: "Things we said.",
      message: "This Quote Book is only for members of the server. Sign in with Discord to read it.",
      next: url.pathname + url.search,
    });
  }

  if (!guildId) {
    // Send them to the Quote Book of a server they're in.
    const { results } = await env.DB.prepare("SELECT guild_id FROM quote_books").all();
    const mine = results.filter((b) => session.guildIds.includes(b.guild_id));
    if (mine.length) return new Response(null, { status: 302, headers: { Location: `/quotes/${mine[0].guild_id}` } });
    return gatePage({ heading: "Nothing here for you.", message: "None of your servers have a Quote Book yet.", signedIn: true });
  }

  if (!/^\d{5,25}$/.test(guildId)) return gatePage({ heading: "Not found.", message: "That Quote Book doesn't exist.", signedIn: true });
  const book = await env.DB.prepare("SELECT * FROM quote_books WHERE guild_id = ?").bind(guildId).first();
  const hasAny = await env.DB.prepare("SELECT 1 FROM quotes WHERE guild_id = ? LIMIT 1").bind(guildId).first();
  if (!book && !hasAny) return gatePage({ heading: "Not found.", message: "That server doesn't have a Quote Book.", signedIn: true });
  const member = await stillMember(env, session, guildId);
  if (member === null) {
    return gatePage({
      heading: "Try again in a minute.",
      message: "Discord didn't answer when we checked that you're still in this server.",
      signedIn: true,
      status: 503,
    });
  }
  if (!member) {
    return gatePage({
      heading: "Members only.",
      message: `This Quote Book is for members of ${book?.guild_name || "that server"}. If you just joined, sign out and back in.`,
      signedIn: true,
    });
  }
  return renderQuoteBook(env, book ?? { guild_id: guildId }, session, url.searchParams);
}
