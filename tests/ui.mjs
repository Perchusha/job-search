/**
 * tests/ui.mjs — runs the dashboard's real page script against a real server.
 *
 * Run: npm run test:ui
 *
 * It spawns its own dashboard on a spare port with a throwaway database, seeds
 * rows through the real API, then evaluates the script of src/dashboard.html
 * (as the server serves it) against a minimal DOM shim. The live-search part
 * hits real job boards, so this needs network. Claude's verdicts come from a
 * stand-in (tests/fake-claude.mjs): offline, and nothing spent.
 *
 * The page acts through a few functions — act(), pickStack(), pickJob(),
 * onKey() — and the containers delegate clicks to them; the shim calls the
 * containers' handlers with a fake target, the way a click would arrive.
 */

import Database from "better-sqlite3";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// A giant's Warsaw office (profile.ts OFFICE_OK) passes the stack filter on purpose:
// its postings list languages ("Java, C++, Python or Go") and name no stack.
const giantInWarsaw = (job) =>
  /(?<![a-z0-9])(?:google|alphabet|youtube|deepmind|apple|netflix|meta|facebook|instagram|whatsapp|microsoft|github|linkedin|amazon|aws|nvidia)(?![a-z0-9])/i.test(job.company)
  && /warsz?aw/i.test(job.location ?? "");
const PORT = Number(process.env.TEST_PORT ?? 4399);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = join(tmpdir(), `job-hunt-test-ui-${process.pid}.db`);
// What the stand-in for `claude -p` was given, one JSON line per call.
const CLAUDE_LOG = join(tmpdir(), `job-hunt-test-ui-${process.pid}-claude.jsonl`);
// "Apply" through a fill window: how the stand-in for scripts/apply.mjs is to end (tests/fake-fill.mjs),
// and the postings the dashboard gave to the browser instead (tests/fake-opener.mjs).
const FILL_PLAN = join(tmpdir(), `job-hunt-test-ui-${process.pid}-fill.txt`);
const OPENER_LOG = join(tmpdir(), `job-hunt-test-ui-${process.pid}-opened.txt`);
// "Send by itself": how each company's unattended run is to end, and the runs that were started at all.
const AUTO_PLAN = join(tmpdir(), `job-hunt-test-ui-${process.pid}-auto.json`);
const AUTO_LOG = join(tmpdir(), `job-hunt-test-ui-${process.pid}-auto.jsonl`);

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

/* ------------------------------------------------------------------ */
/* Minimal DOM shim                                                    */
/* ------------------------------------------------------------------ */

function makeEl(id = "") {
  return {
    id,
    innerHTML: "",
    textContent: "",
    value: "",
    title: "",
    checked: false,
    hidden: false,
    disabled: false,
    open: false,
    className: "",
    dataset: {},
    style: {},
    attributes: {},
    children: [],
    _handlers: {},
    classList: {
      _set: new Set(),
      add(name) { this._set.add(name); },
      remove(name) { this._set.delete(name); },
      toggle(name, on) { if (on) this._set.add(name); else this._set.delete(name); },
      contains(name) { return this._set.has(name); },
    },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] ?? null; },
    appendChild(child) { this.children.push(child); return child; },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) { this._handlers[type] = fn; },
    focus() {},
    select() {},
    remove() {},
  };
}

function buildDocument(registry) {
  const tabs = ["search", "tracker"].map((view) => {
    const el = makeEl(`tab-${view}`);
    el.dataset.view = view;
    return el;
  });
  // The date radios are static markup, so the shim builds them once and
  // returns them by identity. Checking one clears the rest, as a browser does.
  const chips = [1, 3, 7, 14, 30].map((days) => {
    const el = makeEl(`age-${days}`);
    el.value = String(days);
    el.checked = days === 30;
    el.check = () => {
      for (const other of chips) other.checked = other === el;
      return el._handlers.change?.();
    };
    return el;
  });
  const handlers = {};
  return {
    document: {
      body: makeEl("body"),
      getElementById: (id) => registry.get(id) ?? makeEl(id),
      createElement: () => makeEl(),
      execCommand: () => true,
      querySelectorAll: (selector) => {
        if (selector === ".tab") return tabs;
        if (selector === "#datefilter input[type=radio]") return chips;
        return [];
      },
      querySelector: (selector) => (selector === '.tab[data-view="search"]' ? tabs[0] : null),
      addEventListener(type, fn) { handlers[type] = fn; },
    },
    tabs,
    chips,
    handlers,
  };
}

/** A click as a delegated handler sees it: a target whose closest("[data-x]") finds the button. */
function clickIn(registry, id, data) {
  const camel = (attr) => attr.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const target = {
    closest: (selector) => {
      const match = /^\[data-([a-z-]+)\]$/.exec(selector);
      return match && camel(match[1]) in data ? { dataset: data, disabled: false } : null;
    },
  };
  return registry.get(id)._handlers.click({ target });
}

/** A key press as onKey sees it. */
const key = (code, tagName = "BODY") => ({ code, key: code, target: { tagName }, preventDefault() {} });

/* ------------------------------------------------------------------ */
/* Server lifecycle                                                    */
/* ------------------------------------------------------------------ */

/**
 * Spawns node directly on tsx's CLI rather than going through `npx`/a shell:
 * with `shell: true`, kill() terminates the shell and leaves the server running
 * as an orphan that the next run then tests by mistake.
 */
function startDashboard() {
  const tsxCli = join("node_modules", "tsx", "dist", "cli.mjs");
  const child = spawn(process.execPath, [tsxCli, "src/dashboard.ts"], {
    // LinkedIn is most of a live search's wall clock; this suite opts out.
    env: {
      ...process.env,
      JOBHUNT_DB: DB,
      JOBHUNT_PORT: String(PORT),
      JOBHUNT_SOURCES: "indeed,himalayas",
      // Claude's verdicts: never the real one, and nothing in the background —
      // a test run must not spend the subscription on live postings.
      JOBHUNT_CLAUDE: join(process.cwd(), "tests", "fake-claude.mjs"),
      JOBHUNT_CLAUDE_AUTO: "0",
      FAKE_CLAUDE_LOG: CLAUDE_LOG,
      // No Chrome and no real browser tab either: tests/hold.mjs is where a real form is filled.
      JOBHUNT_FILL_SCRIPT: join(process.cwd(), "tests", "fake-fill.mjs"),
      FAKE_FILL_PLAN: FILL_PLAN,
      JOBHUNT_OPENER: join(process.cwd(), "tests", "fake-opener.mjs"),
      FAKE_OPENER_LOG: OPENER_LOG,
      // "Send by itself" looks for the next card twice a second here, not once a minute.
      JOBHUNT_AUTO_TICK_MS: "400",
      JOBHUNT_AUTO_PAUSE_MS: "300",
      FAKE_AUTO_PLAN: AUTO_PLAN,
      FAKE_AUTO_LOG: AUTO_LOG,
      FAKE_AUTO_MS: "4000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (chunk) => {
    const text = chunk.toString();
    if (/error|Error/.test(text)) process.stderr.write(`  [dashboard] ${text}`);
  });
  return child;
}

/** Refuse to run against something we did not start — see startDashboard. */
async function portIsFree() {
  try {
    await fetch(`${BASE}/api/stats`, { signal: AbortSignal.timeout(1500) });
    return false;
  } catch {
    return true;
  }
}

async function waitForServer(child, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return false; // died on startup
    try {
      const response = await fetch(`${BASE}/api/stats`);
      if (response.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return false;
}

const post = (path, body, method = "POST") => fetch(`${BASE}${path}`, {
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/* ------------------------------------------------------------------ */

async function main() {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(DB + suffix, { force: true });

  if (!(await portIsFree())) {
    console.log(`FAIL  something is already listening on ${PORT}. Stop it (or set TEST_PORT) — `
      + "otherwise this would test that server against a different database.");
    process.exit(1);
  }

  const server = startDashboard();
  process.on("exit", () => {
    server.kill();
    rmSync(CLAUDE_LOG, { force: true });
    rmSync(FILL_PLAN, { force: true });
    rmSync(OPENER_LOG, { force: true });
    rmSync(AUTO_PLAN, { force: true });
    rmSync(AUTO_LOG, { force: true });
    // The runner makes a profile folder per window beside the database, even for a stand-in.
    for (const slot of [1, 2, 3]) rmSync(join(dirname(DB), `chrome-profile-fill-${slot}`), { recursive: true, force: true });
    rmSync(join(dirname(DB), "chrome-profile-auto"), { recursive: true, force: true });
    // Best effort: on Windows the child may hold the database for a moment.
    for (const suffix of ["", "-wal", "-shm"]) {
      try { rmSync(DB + suffix, { force: true }); } catch { /* next run removes it */ }
    }
  });
  if (!(await waitForServer(server))) {
    console.log("FAIL  dashboard did not start");
    process.exit(1);
  }

  /* ---- the browser is not trusted: cross-site writes are refused ---- */
  const plain = await fetch(`${BASE}/api/dismissed`, {
    method: "POST",
    headers: { "Content-Type": "text/plain", Origin: "https://evil.example" },
    body: JSON.stringify({ url: "https://example.com/evil" }),
  });
  check("a text/plain write (a CORS simple request) is refused", plain.status === 415, String(plain.status));
  const crossSite = await fetch(`${BASE}/api/dismissed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ url: "https://example.com/evil" }),
  });
  check("a JSON write from another origin is refused", crossSite.status === 403, String(crossSite.status));
  const rebound = await new Promise((resolve, reject) => {
    const req = httpRequest(`${BASE}/api/stats`, { headers: { Host: "evil.example" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  check("a request for another host name (DNS rebinding) is refused", rebound === 403, String(rebound));
  check("nothing was written by them", (await (await fetch(`${BASE}/api/dismissed`)).json()).dismissed.length === 0);

  /* ---- seed through the real API, so no schema is duplicated here ---- */
  for (const job of [
    { url: "https://example.com/seed/1", title: "Senior Frontend Engineer", company: "Alpha" },
    { url: "https://example.com/seed/2", title: "Senior AI Engineer", company: "Beta" },
    { url: "https://example.com/seed/3", title: "Fullstack Developer", company: "Gamma" },
  ]) await post("/api/applications", job);
  // One stale row, so the ghosted styling has something to render.
  const raw = new Database(DB);
  raw.prepare("UPDATE applications SET status='applied', applied_at=?, response_at=NULL WHERE url=?")
    .run(new Date(Date.now() - 40 * 86_400_000).toISOString(), "https://example.com/seed/3");
  raw.close();

  /* ---- the page itself ---- */
  const html = await (await fetch(`${BASE}/`)).text();
  const script = html.match(/<script>([\s\S]*?)<\/script>/);
  check("page serves an inline script", Boolean(script));
  const js = script[1];
  try {
    new Function(js);
    check("inline JS parses", true, `${js.length} chars`);
  } catch (error) {
    check("inline JS parses", false, error.message);
    console.log("\nThe page script is a syntax error — everything below would fail.");
    process.exit(1);
  }
  check("every placeholder is filled in, the ones in comments included",
    !/__(?:STATUSES|SOURCES|LANG|CATALOG|REASON_WORDS)__/.test(html) && !html.includes("{{"));
  // What may stay Russian in the English page: the hide reasons, which are ids, a language's own
  // name in the language list, and the letters a company's initials may be in.
  const stayRussian = /"(?:не remote|не тот стек|уровень \(mid\/junior\)|не интересна компания|зарплата ниже|уже откликался в другом месте|вакансия неактуальна|не из Польши|не та роль|нужен другой язык|вакансия закрыта)"|"Русский"|А-ЯЁ|А-Яа-яЁё/g;
  const stray = html.split("\n").filter((line) => /[\u0400-\u04FF]/.test(line.replace(stayRussian, "")));
  check("the English page has no Russian left in it, comments included", stray.length === 0, stray[0]?.trim().slice(0, 120) ?? "");
  check("it opens in English, with no catalog to read", html.includes('<html lang="en">') && html.includes('const LANG = "en"') && html.includes("const CATALOG = {}"));
  check("nothing is loaded from off this machine", !/(src|href)="https?:\/\//.test(html.replace(/href="https:\/\/(www\.linkedin\.com|github\.com|perchusha\.github\.io)[^"]*"/g, "")));
  check("the font stack is Onest, with Unbounded for display",
    html.includes('"Onest", "Segoe UI", system-ui, sans-serif') && html.includes('"Unbounded", "Onest"'));
  const fonts = await fetch(`${BASE}/fonts.css`);
  const fontCss = await fonts.text();
  check("both bundled font families are served",
    fonts.ok && fontCss.includes("font-family: 'Onest'") && fontCss.includes("font-family: 'Unbounded'"));
  check("with their Cyrillic subsets", /U\+0400-045F/.test(fontCss));
  const fontPath = fontCss.match(/url\((\/fonts\/[^)]+)\)/)?.[1];
  const fontFile = fontPath ? await fetch(BASE + fontPath) : null;
  check("font files are served as local woff2", fontFile?.ok === true && fontFile.headers.get("content-type") === "font/woff2");
  check("Pico is gone", !html.includes("/pico.css") && (await fetch(`${BASE}/pico.css`)).status === 404);
  check("the search is a stack: stacks, a queue and one card",
    html.includes('id="stacks"') && html.includes('id="queue"') && html.includes('id="focus"'));
  check("the header keeps all three copy-link actions",
    html.includes('id="copy-linkedin"') && html.includes('id="copy-github"') && html.includes('id="copy-portfolio"'));
  check("applied jobs are hidden by default", html.includes('id="hideApplied" checked'));
  check("dark only: no light theme and nothing to switch it with",
    html.includes("color-scheme: dark") && !html.includes('data-theme="light"') && !html.includes('id="themepick"') && !html.includes("theme-boot"));
  check("Settings open from the avatar and from the rail's foot, with a Claude section",
    html.includes('class="avatar" id="opensettings"') && html.includes('id="railsettings"')
      && html.includes('id="cl-auto"') && html.includes('id="cl-model"') && html.includes('id="cl-daily"'));
  check("the stacks sit in the middle of the header, the Applications statuses in the same place",
    html.includes('class="segbar" id="stacks"') && html.includes('class="segbar" id="statuspills"'));
  check("the queue is a strip that scrolls inside itself, the posting has its own scroller",
    html.includes('id="queue" class="qlist fades"') && html.includes('class="scroller fades-lg" id="scroller"'));
  check("no scrollbar anywhere; a list that goes on fades at its foot",
    html.includes("* { scrollbar-width: none; }") && /\.fades, \.fades-lg \{ mask-image/.test(html) && html.includes("animation-timeline: scroll(self)"));
  check("the dock floats over the posting, outside its scroller",
    html.includes('class="dock" id="dock"') && /\.dock \{ position: absolute/.test(html));
  check("a rail holds the two sections, and Settings at its foot",
    html.includes('id="rail"') && (html.match(/class="tab[^"]*" data-view=/g) || []).length === 2
      && html.includes('class="railbtn" id="railsettings"') && !html.includes('id="boards"'));
  check("no native select is drawn: each is a button with its options in one shared listbox",
    !/<select[\s>]/.test(html) && (html.match(/class="select[^"]*" id="[^"]+" data-select=/g) || []).length === 9 && html.includes('id="selpop" role="listbox"'));
  check("Settings → Forms has both switches, and \"send by itself\" comes switched off, at its narrow end",
    html.includes('id="pref-fill"') && /<input type="checkbox" id="pref-auto" aria-label="Send forms by itself">/.test(html)
      && /id="pref-auto-cards" data-select="pref-auto-cards"[^>]* value="fit"/.test(html) && /id="pref-auto-answers" data-select="pref-auto-answers"[^>]* value="mine"/.test(html));
  check("Settings → Claude has the re-judge choice and the criteria history",
    html.includes('id="cl-rejudge"') && html.includes('id="cl-history"'));
  check("every checkbox is drawn: the real input, then its box or switch",
    (html.match(/<input type="checkbox"/g) || []).length > 0 && (html.match(/<input type="checkbox"[^>]*>(?!<i[ >])/g) || []).length === 0);
  check("Find is an icon in the header, with its dialog and a right-click menu beside it — and no key is drawn anywhere",
    /<button class="iconbtn" id="findbtn"[^>]*data-tip="Find"/.test(html) && html.includes('id="jump"') && html.includes('id="ctx"')
      && !html.includes("<kbd>"));
  check("a copied link says so under its own button", html.includes('data-copied="LinkedIn copied"') && /\.copy\.is-copied::after/.test(html));
  const avatar = await fetch(`${BASE}/avatar.jpg`);
  // Your own src/assets/avatar.jpg when there is one (it stays out of git), else the neutral avatar.svg.
  check("the header's avatar is the picture served from the project, not initials",
    html.includes('<img src="/avatar.jpg"') && !html.includes("avatar-letters") && avatar.ok
      && /^image\/(jpeg|svg\+xml)$/.test(avatar.headers.get("content-type") ?? "") && (await avatar.arrayBuffer()).byteLength > 100);

  /* ---- evaluate it against the shim ---- */
  const registry = new Map();
  for (const id of [
    "searchcount", "trackercount", "freshness", "searchbtn", "linksbtn", "linksmenu", "searchprogress",
    "stacks", "progresstext", "progressfill", "claudeline", "filtersbtn", "filterdot", "filters",
    "jobsearch", "datefilter", "sourcefilter", "hideApplied", "showDismissed", "dismissedCount", "showRuleHidden",
    "ruleHiddenCount", "jobsort", "queue", "queuemore", "focus", "keyhint", "view-search", "view-tracker",
    "trackertitle", "trackersub", "cards", "funnel", "legend", "applicationcount", "appsearch", "statuspills",
    "rows", "empty", "toast", "copy-linkedin", "copy-github", "copy-portfolio",
    "opensettings", "settings", "settingssave", "settingssaved", "themepick", "cl-auto", "cl-model", "cl-effort",
    "cl-daily", "cl-stat", "cl-now", "appsettings", "toastwarn", "opennotif", "app-test", "app-log",
    "findbtn", "jump", "jumpq", "jumplist", "ctx", "ctxsub", "selpop", "tip",
    "cl-rejudge", "cl-soft", "cl-crit", "cl-history", "cl-eval", "cl-eval-labels", "cl-eval-border", "cl-misses",
    "pref-floor", "pref-uop-gross", "pref-uop-b2b", "pref-hours", "pref-derived", "pref-companies", "pref-cities", "pref-polish",
    "rules-list", "rules-freed", "rules-fit",
    "pref-memory", "mem-companies", "mem-roles-stat", "mem-roles", "mem-forgotten", "mem-boards-stat", "mem-boards",
    "pref-fill", "pref-auto", "pref-auto-cards", "pref-auto-answers", "ans-stat", "ans-list",
    "search-setup", "search-funnel", "search-queries", "search-boards",
    "dock", "side", "sidecol", "scroller", "drawer", "trackerside", "setnav", "setnav-app", "railsettings", "secs",
  ]) registry.set(id, makeEl(id));
  registry.get("settings").hidden = true;
  registry.get("hideApplied").checked = true;
  registry.get("copy-linkedin").dataset = { label: "LinkedIn", url: "https://www.linkedin.com/in/anton-perch-768578113/" };
  registry.get("copy-github").dataset = { label: "GitHub", url: "https://github.com/Perchusha" };
  registry.get("copy-portfolio").dataset = { label: "Portfolio", url: "https://perchusha.github.io/portfolio/" };

  const { document, tabs, chips } = buildDocument(registry);
  const nativeFetch = globalThis.fetch.bind(globalThis);
  const copiedLinks = [];
  const navigator = { clipboard: { writeText: async (text) => copiedLinks.push(text) } };
  const opened = [];
  const window = { open: (url, target) => opened.push({ url, target }), addEventListener() {} };
  // NOTE: never overwrite globalThis timers here — undici's fetch needs them.
  const page = new Function(
    "document", "fetch", "setInterval", "setTimeout", "clearTimeout", "navigator", "location", "window",
    `${js}
     ; return {
       load, runSearch, showView, renderRows, renderSearch, esc, act, pickStack, pickJob, onKey, pollVerdicts,
       setStatus, stackJobs, sortedApplications, openSettings, saveSettings, closeSettings, judgeRemaining,
       jumpResults, jobMenu, saveFilters, restoreFilters, pollFills,
       get fills(){ return fills },
       get applications(){ return applications },
       get trackedUrls(){ return trackedUrls },
       get searchResults(){ return searchResults },
       get currentKey(){ return currentKey },
       get stack(){ return stack },
       get attempts(){ return attempts },
       get decided(){ return decided },
       get hideOpen(){ return hideOpen },
       get claudeStatus(){ return claudeStatus },
       setPayload(payload){ lastSearchPayload = payload; searchLoaded = true; currentKey = null; decided.clear();
         hideOpen = false; stack = "good"; renderSearch(); },
       setVar(name, value){ eval(name + " = value"); },
       getVar(name){ return eval(name); },
       setSort(k, d){ sort = { key: k, dir: d } },
     };`,
  )(document, (path, init) => nativeFetch(BASE + path, init), () => 0, () => 0, () => {}, navigator, undefined, window);

  await registry.get("copy-linkedin")._handlers.click();
  await registry.get("copy-github")._handlers.click();
  await registry.get("copy-portfolio")._handlers.click();
  check("contact links copy their exact URLs", copiedLinks.join("|") === [
    "https://www.linkedin.com/in/anton-perch-768578113/", "https://github.com/Perchusha", "https://perchusha.github.io/portfolio/",
  ].join("|"));
  check("a copied link ticks its own button instead of a toast",
    registry.get("copy-linkedin").classList.contains("is-copied") && registry.get("toast").textContent === "");
  check("the page opens on Search", registry.get("view-search").hidden === false && registry.get("view-tracker").hidden === true);

  /* ---- forms that wait for me: a stack of their own, each as its posting's card ---- */
  await post("/api/attempts", { url: "https://example.com/attempt/1", company: "Omega",
    title: "Senior Frontend Engineer", result: "needs-code", applyUrl: "https://example.com/attempt/1/apply" });
  await post("/api/attempts", { url: "https://example.com/attempt/1", company: "Omega",
    title: "Senior Frontend Engineer", result: "captcha", applyUrl: "https://example.com/attempt/1/apply" });
  // A window I open on it and close unsent: the form waits as before, and that was not a try.
  await post("/api/attempts", { url: "https://example.com/attempt/1", company: "Omega", title: "Senior Frontend Engineer", result: "left", by: "me" });
  const waitingNow = (await (await fetch(`${BASE}/api/attempts`)).json()).attempts;
  check("the server lists a form that did not go once, as its last run left it: my own closed window changes nothing",
    waitingNow.length === 1 && waitingNow[0].result === "captcha" && waitingNow[0].tries === 2 && waitingNow[0].fill === false, JSON.stringify(waitingNow));
  await page.load();
  page.setPayload({ jobs: [], counts: {}, profile: { hoursOld: 720 } });
  const waitPills = registry.get("stacks").innerHTML;
  check("it is a stack of its own, first in the header",
    waitPills.startsWith('<button type="button" class="pill" data-stack="waiting"') && waitPills.includes('Needs you <span class="n">1</span>'), waitPills.slice(0, 160));
  const waitHome = registry.get("side").innerHTML;
  check("with no card on screen the right column names it: the company, the role and what is left to me, a click from its card",
    waitHome.includes("1 form waits for you") && waitHome.includes('data-wait="example.com/attempt/1"')
      && waitHome.includes('<b>Omega</b><small>Senior Frontend Engineer</small><small class="why">A CAPTCHA to pass</small>')
      && waitHome.includes('data-stack-go="waiting"') && !waitHome.includes("<a "),
    waitHome.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 200));
  await clickIn(registry, "side", { wait: "example.com/attempt/1" });
  const waitCard = registry.get("focus").innerHTML;
  check("the click opens its card in \"Needs you\": the posting by name, also when the feed no longer holds it",
    page.stack === "waiting" && page.currentKey === "example.com/attempt/1" && waitCard.includes("Not in the feed")
      && waitCard.includes("<h1>Senior Frontend Engineer</h1>") && waitCard.includes("Omega") && waitCard.includes('href="https://example.com/attempt/1"'),
    waitCard.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 200));
  const waitSide = registry.get("side").innerHTML;
  check("its right column says what is left in plain words, where the button leads, and how many times it was tried",
    waitSide.includes('<section class="box waits">') && waitSide.includes("Waits for you") && waitSide.includes("A CAPTCHA to pass")
      && waitSide.includes('data-act="apply">Open the page<') && waitSide.includes("It opens in your browser.") && waitSide.includes("Tried 2 times."),
    waitSide.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300));
  opened.length = 0;
  await clickIn(registry, "side", { act: "apply" });
  check("the button opens the page the run stopped at, not the bare posting",
    opened.length === 1 && opened[0].url === "https://example.com/attempt/1/apply", JSON.stringify(opened));
  // A posting whose own page says it is over: nothing to fill in, one click to be rid of it.
  await post("/api/attempts", { url: "https://example.com/attempt/2", company: "Sigma", title: "Senior React Engineer",
    result: "closed", detail: "This position is no longer active", by: "auto" });
  await page.load();
  const waitRows = registry.get("stacks").innerHTML;
  page.pickStack("waiting");
  page.pickJob("example.com/attempt/2");
  const shutSide = registry.get("side").innerHTML;
  check("a closed posting waits too, and its box quotes the page and offers to hide it, not a form",
    waitRows.includes('Needs you <span class="n">2</span>') && shutSide.includes("The posting is closed") && shutSide.includes("This position is no longer active")
      && shutSide.includes('data-act="reason" data-reason="вакансия неактуальна">Hide the posting<') && !shutSide.includes("Open the form"),
    shutSide.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300));
  await clickIn(registry, "side", { act: "reason", reason: "вакансия неактуальна" });
  const afterShut = (await (await fetch(`${BASE}/api/attempts`)).json()).attempts;
  check("hidden with that reason, it waits no more, and the next waiting card is up",
    afterShut.length === 1 && afterShut[0].company === "Omega" && page.decided.get("example.com/attempt/2") === "hidden"
      && page.currentKey === "example.com/attempt/1" && registry.get("toast").textContent === "Sigma hidden: posting out of date",
    `${JSON.stringify(afterShut.map((a) => a.company))} / ${page.currentKey} / ${registry.get("toast").textContent}`);
  page.pickStack("good");
  await post("/api/applications", { url: "https://example.com/attempt/1?utm_source=x", title: "Senior Frontend Engineer", company: "Omega" });
  check("applying to it closes the attempt", (await (await fetch(`${BASE}/api/attempts`)).json()).attempts.length === 0);
  await page.load();
  page.setPayload({ jobs: [], counts: {}, profile: { hoursOld: 720 } });
  check("and the stack is gone from the header with it",
    !registry.get("stacks").innerHTML.includes('data-stack="waiting"') && !registry.get("side").innerHTML.includes("waits for you"));
  // Out of the way of the rest: the application, and the attempts that would wait again without it.
  const omega = (await (await fetch(`${BASE}/api/applications`)).json()).applications.find((a) => a.company === "Omega");
  const omegaStore = new Database(DB);
  if (omega) omegaStore.prepare("DELETE FROM applications WHERE id = ?").run(omega.id);
  omegaStore.prepare("DELETE FROM attempts WHERE company IN ('Omega', 'Sigma')").run();
  omegaStore.prepare("DELETE FROM dismissed WHERE url_key = 'example.com/attempt/2'").run();
  omegaStore.close();

  /* ---- Applications ---- */
  await page.load();
  page.showView("tracker");
  check("the Applications tab reveals the tracker", registry.get("view-tracker").hidden === false && tabs[1].classList.contains("is-active"));
  check("the tracker loads its rows", page.applications.length === 3, `${page.applications.length} rows`);
  check("the headline counts applications and replies, in Russian",
    registry.get("trackertitle").textContent === "3 applications, 0 replies", registry.get("trackertitle").textContent);
  check("six figures on tiles", (registry.get("cards").innerHTML.match(/class="tile"/g) || []).length === 6);
  check("the bar and its legend say where applications are",
    registry.get("legend").innerHTML.includes("Awaiting reply · 2") && registry.get("legend").innerHTML.includes("No reply · 1"),
    registry.get("legend").innerHTML.replace(/<[^>]+>/g, " ").slice(0, 120));
  const rowsHtml = registry.get("rows").innerHTML;
  check("a row per application", (rowsHtml.match(/<tr/g) || []).length === 3);
  check("the ghosted one is marked", rowsHtml.includes('class="is-ghosted"'));
  check("each row's status is its own select, in words", (rowsHtml.match(/<button type="button" class="select status" data-select="status"/g) || []).length === 3
    && rowsHtml.includes(">awaiting reply<") && rowsHtml.includes('data-s="ghosted"') && rowsHtml.includes('aria-label="Status: Alpha: awaiting reply"'));
  check("status pills with counts", registry.get("statuspills").innerHTML.includes('data-status="applied"')
    && registry.get("statuspills").innerHTML.includes("All <span class=\"n\">3</span>"));
  clickIn(registry, "statuspills", { status: "applied" });
  check("a status pill narrows the list", (registry.get("rows").innerHTML.match(/<tr/g) || []).length === 2);
  clickIn(registry, "statuspills", { status: "open" });
  check("\"Open\" is exactly the still-alive rows", (registry.get("rows").innerHTML.match(/<tr/g) || []).length === 2);
  clickIn(registry, "statuspills", { status: "" });
  registry.get("appsearch")._handlers.input({ target: { value: "alpha" } });
  check("the search narrows by company, role or place", (registry.get("rows").innerHTML.match(/<tr/g) || []).length === 1
    && registry.get("applicationcount").textContent === "1 of 3");
  registry.get("appsearch")._handlers.input({ target: { value: "" } });
  page.setSort("company", "asc");
  const asc = page.sortedApplications().map((row) => row.company).join(",");
  page.setSort("company", "desc");
  check("sorting reverses", asc !== page.sortedApplications().map((row) => row.company).join(","));
  const alpha = page.applications.find((a) => a.company === "Alpha");
  await page.setStatus(alpha.id, "interview");
  check("changing a status in the dropdown is saved",
    page.applications.find((a) => a.company === "Alpha").status === "interview"
      && registry.get("legend").innerHTML.includes("In progress · 1"));
  await page.setStatus(alpha.id, "applied");
  check("the tracker's right column sums it up: totals, this week",
    registry.get("trackerside").innerHTML.includes("Totals") && registry.get("trackerside").innerHTML.includes("This week"));
  clickIn(registry, "rows", { app: String(alpha.id) });
  const drawer = registry.get("drawer");
  check("a row opens its application in the drawer: its status, when",
    drawer.hidden === false && drawer.innerHTML.includes("<h2>Alpha</h2>") && drawer.innerHTML.includes('data-select="status"')
      && drawer.innerHTML.includes("Sent") && !drawer.innerHTML.includes("Whom I wrote to"), drawer.innerHTML.slice(0, 160));
  check("and its row is marked open", registry.get("rows").innerHTML.includes('is-open" data-app="' + alpha.id + '"'));
  page.onKey(key("Escape"));
  check("Escape closes the drawer", drawer.hidden === true);
  page.showView("search");

  /* ---- Search: a stack, one card at a time (synthetic jobs, no boards) ---- */
  const today = new Date().toISOString();
  const verdict = (v, score, extra = {}) => ({
    verdict: v, score, summary: `Summary ${v}`, matches: ["React and TypeScript"], concerns: ["no salary stated"],
    dealbreakers: v === "skip" ? ["Hybrid: “3 days in office”"] : [], hideReason: v === "skip" ? "не remote" : "",
    workMode: v === "skip" ? "hybrid" : "remote", workModeQuote: v === "skip" ? "3 days in office" : "Fully remote", salary: "",
    mainStack: ["React", "TypeScript"], seniority: "senior", canWorkFromPoland: "yes",
    at: today, model: "claude-sonnet-5-5", stale: false, session: true, ...extra,
  });
  const job = (id, company, title, extra = {}) => ({
    key: `example.com/stack/${id}`, applyUrl: `https://example.com/stack/${id}`, company, title, source: "indeed",
    location: "Remote, PL", salary: null, postedAt: today, tags: [], fit: 9, match: { level: "high", reason: "" },
    eligibility: { level: "high", reason: "Open in Poland" }, workMode: null, signals: {}, belowSalaryFloor: false,
    firstSeenAt: today, dismissed: false, screen: { bucket: "apply", reason: "", flags: [] }, verdict: null, ...extra,
  });
  const synthetic = () => ({
    jobs: [
      job("a", "Acme", "Senior React Engineer", { verdict: verdict("apply", 86), screen: { bucket: "apply", reason: "", flags: ["applied here 1× (#7 rejected)"] } }),
      job("b", "Bolt", "Senior Frontend Engineer", { verdict: verdict("apply", 80) }),
      job("c", "Cirrus", "Fullstack Engineer", { verdict: verdict("maybe", 60) }),
      job("d", "Delta", "Frontend Engineer (Hybrid)", { verdict: verdict("skip", 20) }),
      job("e", "Echo", "Mid Frontend Developer", { screen: { bucket: "dismiss", reason: "mid-level role, CV is senior", flags: [] } }),
      job("f", "Foxtrot", "Senior Web Engineer"),
      job("g", "Golf", "Senior UI Engineer", { dismissed: true, verdict: verdict("apply", 75) }),
    ],
    counts: {}, profile: { hoursOld: 720 }, dismissedCount: 1,
  });
  page.setPayload(synthetic());
  const stacksHtml = () => registry.get("stacks").innerHTML;
  const focus = () => registry.get("focus").innerHTML;
  const queue = () => registry.get("queue").innerHTML;
  const dock = () => registry.get("dock").innerHTML;
  const side = () => registry.get("side").innerHTML;
  const reversed = synthetic();
  reversed.jobs.reverse();
  page.setPayload(reversed);
  check("by default the queue goes best to worst by Claude's score, whatever order the profile ranked",
    page.stackJobs("all").map((j) => j.key.split("/").pop()).join("") === "abcf",
    page.stackJobs("all").map((j) => j.key.split("/").pop()).join(""));
  page.setPayload(synthetic());
  check("stacks count what Claude said",
    stacksHtml().includes('data-stack="good" aria-pressed="true">Good fit <span class="n">2</span>')
      && stacksHtml().includes('Check <span class="n">1</span>')
      && stacksHtml().includes('All <span class="n">4</span>')
      && stacksHtml().includes('Skipped by Claude <span class="n">1</span>'), stacksHtml().replace(/<[^>]+>/g, " "));
  check("\"Near misses\" holds the skips scored 20 or more, still inside \"Skipped by Claude\"",
    stacksHtml().includes('Near misses <span class="n">1</span>') && page.stackJobs("near").map((j) => j.company).join() === "Delta");
  const softenedPayload = synthetic();
  softenedPayload.jobs = [job("s", "Sierra", "Senior Frontend Engineer",
    { verdict: verdict("maybe", 25, { dealbreakers: ["Hybrid: “3 days in office”"], softened: ["format"] }) })];
  page.setPayload(softenedPayload);
  clickIn(registry, "stacks", { stack: "maybe" });
  check("a softened skip sits in \"Check\" and says why it is there",
    page.stackJobs("maybe").length === 1 && focus().includes("Claude would skip it (format)") && focus().includes("✕ Hybrid"),
    page.stack + " " + focus().replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 400));
  clickIn(registry, "stacks", { stack: "good" });
  page.setPayload(synthetic());
  check("the first card is the best one in the stack", page.currentKey === "example.com/stack/a" && focus().includes("Senior React Engineer"));
  check("the card says the verdict, the facts, the stack and Claude's summary",
    focus().includes("Fits · 86") && focus().includes("“Fully remote”") && focus().includes(">From Poland<")
      && focus().includes('>remote</span><span class="sub" title="“Fully remote”">')
      && focus().includes('<span class="tag">React</span>') && focus().includes("Summary apply"));
  check("an earlier application at the company is in the right column, not on the card",
    /applied here 1×/i.test(side()) && !focus().includes("applied here"));
  check("the right column says what is known around it: the company, its copies, the rules",
    side().includes("History with the company") && side().includes("Copies on boards") && side().includes("Only on Indeed")
      && side().includes("Rules"));
  check("four actions in the dock, and no key drawn",
    ["hide", "funnel", "discuss", "apply"].every((a) => dock().includes(`data-act="${a}"`)) && !dock().includes('data-act="later"')
      && !dock().includes("<kbd>") && !focus().includes("<kbd>"));
  check("the strip lists the stack, the current one marked",
    (queue().match(/class="q/g) || []).length === 2 && queue().includes('class="q is-on" data-key="example.com/stack/a"'));
  check("progress reads 1 / 2", registry.get("progresstext").textContent === "1 / 2");
  check("each tile is Claude's score, in the verdict's colour — no company letters",
    queue().includes('<span class="pts apply" aria-hidden="true">86</span>') && !queue().includes(">Ac<") && !queue().includes('class="mono'));
  check("the strip shows only scores; a tile names its posting for the ear and on hover",
    queue().includes('aria-label="Senior React Engineer — Acme, Fits, 86" data-tip="Senior React Engineer · Acme"') && !queue().includes(">Acme<"));

  /* ---- Ctrl K, the right-click menu ---- */  const jumpTo = (q) => page.jumpResults(q).map((item) => item.kind + ":" + item.label);
  check("Ctrl K with nothing typed offers what is next in the stack, then the stacks",
    jumpTo("")[0] === "job:Senior React Engineer" && jumpTo("").includes("stack:Check"), jumpTo("").join(", "));
  check("# finds a stack, @ a company", jumpTo("#che").join() === "stack:Check"
    && jumpTo("@bolt")[0] === "job:Senior Frontend Engineer", jumpTo("@bolt").join(", "));
  check("a plain query finds postings by title", jumpTo("fullstack").includes("job:Fullstack Engineer"));
  const delta = page.searchResults.find((j) => j.company === "Delta");
  const deltaHide = page.jobMenu(delta).find((item) => item.label === "Hide");
  check("the right-click menu hides with a reason, Claude's own first",
    deltaHide?.sub?.[0]?.label === "Claude: not remote" && deltaHide.sub.at(-1).label === "Just hide");
  const acmeMenu = page.jobMenu(page.searchResults.find((j) => j.company === "Acme"));
  check("and offers the card's actions — no keys, no \"Later\"",
    ["Apply", "Add to funnel", "Discuss with Claude"].every((label) => acmeMenu.some((item) => item.label === label && !item.disabled))
      && !acmeMenu.some((item) => item.label === "Later") && acmeMenu.every((item) => !item.key)
      && acmeMenu.some((item) => item.label === "Copy link"));
  check("the card links to the posting on its board; the menu leaves that to \"Apply\"",
    focus().includes("Open on the board") && !acmeMenu.some((item) => item.label === "Open the posting"));

  page.onKey(key("ArrowDown"));
  check("↓ walks the queue without deciding anything", page.currentKey === "example.com/stack/b" && page.decided.size === 0);
  page.onKey(key("Enter", "BUTTON"));
  check("Enter on a focused button is that button's, not \"Apply\"", page.decided.size === 0);
  for (const code of ["KeyH", "KeyF", "KeyC", "ArrowRight", "Digit1"]) page.onKey(key(code));
  page.onKey({ code: "KeyK", key: "k", ctrlKey: true, target: { tagName: "BODY" }, preventDefault() {} });
  check("only Enter and the arrows are keys: H, F, C, →, digits and Ctrl K do nothing",
    page.decided.size === 0 && !page.hideOpen && page.currentKey === "example.com/stack/b" && page.getVar("jumpOpen") === false);
  clickIn(registry, "queue", { key: "example.com/stack/a" });
  check("a tile opens its card", page.currentKey === "example.com/stack/a" && focus().includes("Senior React Engineer"));
  clickIn(registry, "queue", { key: "example.com/stack/b" });

  await page.act("hide");
  check("\"Hide\" opens the reasons over the dock, the page's own one-click ones", page.hideOpen && dock().includes('data-reason="не тот стек">wrong stack<')
    && dock().includes('data-reason="вакансия неактуальна">posting out of date<') && !dock().includes("Claude suggests"));
  page.onKey(key("Escape"));
  check("Escape closes them", !page.hideOpen);

  await page.act("funnel");
  check("\"Add to funnel\" records the application and moves on", page.trackedUrls.has("example.com/stack/b")
    && page.decided.get("example.com/stack/b") === "funnel" && page.currentKey === "example.com/stack/a");
  check("the decided tile keeps its place in the strip, marked", queue().includes(">in funnel<") && (queue().match(/class="q/g) || []).length === 2);
  check("and the tracker got the row", page.applications.some((a) => a.url === "https://example.com/stack/b"));

  clickIn(registry, "stacks", { stack: "skipped" });
  check("\"Skipped by Claude\" holds Claude's skips", page.stack === "skipped" && page.currentKey === "example.com/stack/d"
    && focus().includes("✕ Hybrid: “3 days in office”"));
  await page.act("hide");
  check("a skip's reasons start with Claude's own", dock().indexOf("Claude suggests: not remote") > -1
    && dock().indexOf("Claude suggests") < dock().indexOf('data-reason="не тот стек"'));
  clickIn(registry, "dock", { act: "reason", reason: "не remote" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const hidden = (await (await fetch(`${BASE}/api/dismissed`)).json()).dismissed.find((d) => d.url === "https://example.com/stack/d");
  check("a reason hides it with that reason", hidden?.reason === "не remote", JSON.stringify(hidden));
  check("an emptied stack says so, with what happened", focus().includes("This stack is done") && focus().includes("hidden: 1"));

  page.pickStack("all");
  check("\"All\" has the unjudged ones too, with a way to ask",
    page.stackJobs("all").some((j) => j.company === "Foxtrot") && (page.pickJob("example.com/stack/f"), focus().includes('data-act="ask"')));
  check("a rule hit stays out unless asked for", !page.stackJobs("all").some((j) => j.company === "Echo"));
  registry.get("showRuleHidden")._handlers.change({ target: { checked: true } });
  page.pickJob("example.com/stack/e");
  check("its toggle brings it back, with the rule's reason", focus().includes("Screening rule: mid-level role, CV is senior"));
  check("the reason carries \"rule was wrong\", and so does the right-click menu", focus().includes('data-act="rule-wrong"')
    && page.jobMenu(page.searchResults.find((j) => j.company === "Echo")).some((item) => item.label === "Rule was wrong"));
  await page.act("rule-wrong");
  const echo = page.searchResults.find((j) => j.company === "Echo");
  check("\"rule was wrong\" lets the card into the stacks", echo.screen.bucket === "apply" && page.stackJobs("all").includes(echo)
    && /no longer hides Echo/.test(registry.get("toast").textContent), registry.get("toast").textContent);
  await post("/api/rules/override", { key: "example.com/stack/e" }, "DELETE");
  registry.get("showRuleHidden")._handlers.change({ target: { checked: false } });
  page.setVar("showDismissed", true);
  page.renderSearch();
  page.pickJob("example.com/stack/g");
  check("a job I hid shows \"Restore\" instead of \"Hide\"", dock().includes('data-act="restore"') && !dock().includes('data-act="hide"'));
  page.setVar("showDismissed", false);
  registry.get("hideApplied")._handlers.change({ target: { checked: false } });
  page.setPayload({ ...synthetic(), jobs: synthetic().jobs });
  check("with \"Hide applied\" off, an applied job is in its stack", page.stackJobs("good").some((j) => j.company === "Bolt"));
  registry.get("hideApplied")._handlers.change({ target: { checked: true } });
  check("with it on, it is not — unless decided in this session", !page.stackJobs("good").some((j) => j.company === "Bolt"));

  /* ---- An empty "Good fit": why, the top of "Check", and a right column that is not blank ---- */
  const newSinceBefore = page.getVar("pageNewSince");
  page.setVar("pageNewSince", new Date(Date.now() - 86_400_000).toISOString());
  page.setPayload({
    jobs: [job("c", "Cirrus", "Fullstack Engineer", { verdict: verdict("maybe", 60) }), job("f", "Foxtrot", "Senior Web Engineer")],
    counts: {}, profile: { hoursOld: 720 },
    freshness: { refreshing: false, sources: {
      indeed: { lastSuccessAt: today, lastError: null }, himalayas: { lastSuccessAt: today, lastError: "HTTP 503" } } },
  });
  const textOf = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300);
  check("an empty \"Good fit\" says Claude found no clear fit, and lists the top of \"Check\"",
    page.stack === "good" && focus().includes("No clear fits right now") && focus().includes("Top of “Check”")
      && focus().includes('class="uprow" data-pick="example.com/stack/c"') && !focus().includes("example.com/stack/f"), textOf(focus()));
  check("the right column says what is around the search: new postings, a failed board by name, the applications",
    side().includes("Since your last visit") && side().includes("2 new postings")
      && /Himalayas<\/span><small class="bad">error/.test(side()) && side().includes('data-view-go="tracker"'), textOf(side()));
  clickIn(registry, "focus", { pick: "example.com/stack/c" });
  check("a posting listed there opens in its own stack", page.stack === "maybe" && page.currentKey === "example.com/stack/c");
  page.setVar("pageNewSince", newSinceBefore);
  const showFreshness = page.getVar("showFreshness");
  showFreshness({ refreshing: false, sources: {
    indeed: { lastSuccessAt: today, lastError: null }, himalayas: { lastSuccessAt: today, lastError: "HTTP 503" } } });
  check("a failed board turns the refresh button red, a count where the age was",
    registry.get("searchbtn").classList.contains("has-failed") && registry.get("freshness").textContent === "1 board failed",
    registry.get("freshness").textContent);
  showFreshness({ refreshing: false, sources: { indeed: { lastSuccessAt: today, lastError: null } } });
  check("and back to the age once every board answers",
    !registry.get("searchbtn").classList.contains("has-failed") && registry.get("freshness").textContent === "just now");

  /* ---- Claude's verdict: asked from the card, made by the stand-in ---- */
  const posting = (id, title, text) => ({
    key: `example.com/claude-test/${id}`,
    row: {
      source: "indeed", externalId: `claude-test-${id}`, title, company: `Claudeco ${id}`,
      url: `https://example.com/claude-test/${id}`, location: "Remote, Poland", remote: true,
      salary: null, salaryMin: null, salaryMax: null, tags: [], postedAt: today, locationRestrictions: [],
      description: text,
    },
  });
  // Long enough to be used as stored: a short description sends the verdict to read the page instead.
  const filler = " You will own features end to end, from design review to production.".repeat(12);
  const fits = posting(1, "Senior React Engineer", "Fully remote. Senior React and TypeScript engineer." + filler);
  const misfit = posting(2, "Senior Frontend Engineer", "Fully remote. Angular 17, RxJS, NgRx." + filler);
  const store = new Database(DB);
  for (const { key: k, row } of [fits, misfit]) {
    store.prepare("INSERT INTO postings (source, job_key, data, posted_at, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.source, k, JSON.stringify(row), today, today, today);
  }
  store.close();

  const unknownVerdict = await post("/api/verdict", { key: "example.com/not-in-the-store" });
  check("a verdict for a job that is not stored is refused", unknownVerdict.status === 404, String(unknownVerdict.status));

  const asCard = (p) => job(p.key.split("/").pop(), p.row.company, p.row.title, { key: p.key, applyUrl: p.row.url });
  page.setPayload({ jobs: [asCard(fits), asCard(misfit)], counts: {}, profile: { hoursOld: 720 } });
  page.pickStack("all");
  check("a card without a verdict offers to ask Claude", focus().includes("Ask Claude"));
  clickIn(registry, "focus", { act: "ask" });
  const askedMisfit = await post("/api/verdict", { key: misfit.key });
  check("asking for a stored job queues it", askedMisfit.status === 202, String(askedMisfit.status));

  let made = {};
  for (let waited = 0; waited < 20_000 && !(made[fits.key] && made[misfit.key]); waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    made = (await (await fetch(`${BASE}/api/verdicts`)).json()).verdicts;
  }
  check("the card's button and the API both got a verdict made and stored",
    Boolean(made[fits.key] && made[misfit.key]), Object.keys(made).join(", ") || "none");
  check("a fitting posting is an apply, with its score", made[fits.key]?.verdict === "apply" && made[fits.key]?.score === 90);
  check("a skip carries a hide reason from the page's own list", made[misfit.key]?.hideReason === "не тот стек");
  check("a verdict remembers its session, for \"Discuss with Claude\"", made[fits.key]?.session === true);
  check("and what the card's facts show", made[fits.key]?.seniority === "senior" && made[fits.key]?.mainStack?.[0] === "React");

  /* ---- "Right" / "Wrong": the label the criteria are checked against ---- */
  const wrong = await post("/api/verdict/feedback", { key: misfit.key, expected: "maybe" });
  const marked = (await wrong.json()).verdict;
  check("\"Wrong\" stores what the verdict should have been", wrong.status === 200
    && marked?.feedback?.expected === "maybe" && marked?.feedback?.verdict === "skip", JSON.stringify(marked?.feedback));
  check("a mark without a verdict, or with a word not ours, is refused",
    (await post("/api/verdict/feedback", { key: "nope", expected: "skip" })).status === 404
      && (await post("/api/verdict/feedback", { key: fits.key, expected: "great" })).status === 400);
  const evalState = await (await fetch(`${BASE}/api/criteria/check`)).json();
  check("the mark becomes a label for \"Check against known answers\"", evalState.sizes?.labels >= 1 && evalState.running === null,
    JSON.stringify(evalState.sizes));

  const calls = readFileSync(CLAUDE_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const call = calls.find((entry) => entry.prompt.includes("Senior React Engineer"));
  const flag = (name) => call?.args[call.args.indexOf(name) + 1];
  check("claude runs headless, with no tools, no MCP servers and nothing from disk",
    Boolean(call) && call.args.includes("-p") && call.args.includes("--tools") && flag("--tools") === ""
      && call.args.includes("--strict-mcp-config") && call.args.includes("--safe-mode"), JSON.stringify(call?.args.slice(1, 13)));
  check("the answer is held to the verdict schema", (JSON.parse(flag("--json-schema") ?? "{}").required ?? []).includes("verdict"));
  check("Claude is told to write in English: the instructions and the schema",
    /Write in English/.test(call?.system ?? "") && !/Пиши по-русски/.test(call?.system ?? "")
      && JSON.parse(flag("--json-schema") ?? "{}").properties?.summary?.description.startsWith("One or two sentences"));
  check("and to address the candidate as \"you\"", /address them as "you"/.test(call?.system ?? ""));
  check("the posting goes in on stdin, with what the board says about it",
    Boolean(call?.prompt.includes("Fully remote. Senior React")) && Boolean(call?.prompt.includes("Company: Claudeco 1")));
  check("all of it inside <posting>, the block the system prompt calls the employer's text",
    /<posting>\n[\s\S]*Company: Claudeco 1[\s\S]*Fully remote[\s\S]*\n<\/posting>$/.test(call?.prompt ?? ""));
  // The sessions' folder is where "Discuss" opens a session with tools; nothing a run reads lives there.
  const promptFile = String(flag("--system-prompt-file"));
  check("the system prompt is written per run outside the sessions' folder, then removed",
    dirname(promptFile) === join(dirname(DB), "verdicts-tmp") && !existsSync(promptFile), promptFile);

  /* ---- LinkedIn: the page's place kept with its text, and a city that is not an office ---- */
  const liKey = "linkedin.com/jobs/view/999000111";
  const liRow = {
    source: "linkedin", externalId: "li-999000111", title: "Senior Frontend Engineer, Growth", company: "Placeco",
    url: "https://www.linkedin.com/jobs/view/999000111", location: null, remote: false, salary: null, salaryMin: null,
    salaryMax: null, tags: ["linkedin"], postedAt: today, locationRestrictions: [],
    description: "Globally distributed, remote-first team. React and TypeScript." + filler,
  };
  const liStore = new Database(DB);
  liStore.prepare("INSERT INTO postings (source, job_key, data, posted_at, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)")
    .run("linkedin", liKey, JSON.stringify(liRow), today, today, today);
  // An earlier read of its page found "Poland", which the board's row lacks.
  liStore.prepare("INSERT INTO posting_texts (job_key, text, via, read_at, location) VALUES (?, ?, ?, ?, ?)")
    .run(liKey, liRow.description, "fetched", today, "Poland");
  liStore.close();
  await post("/api/verdict", { key: liKey });
  for (let waited = 0; waited < 20_000; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if ((await (await fetch(`${BASE}/api/verdicts`)).json()).verdicts[liKey]) break;
  }
  const liCall = readFileSync(CLAUDE_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .find((entry) => entry.prompt.includes("Placeco"));
  check("a later read keeps the place an earlier page gave, so the location is not lost on a re-judge",
    Boolean(liCall?.prompt.includes("Location: Poland")), liCall?.prompt.split("\n").find((line) => line.startsWith("Location")));
  check("a LinkedIn posting's location is said to be no office: the format is read from the text",
    Boolean(liCall?.prompt.includes("LinkedIn puts in “Location” the city or country")) && !call.prompt.includes("LinkedIn puts"));
  const keptPlace = new Database(DB).prepare("SELECT location FROM posting_texts WHERE job_key = ?").get(liKey);
  check("and the saved text still holds it", keptPlace?.location === "Poland", JSON.stringify(keptPlace));

  page.setVar("searchLoaded", true);
  await page.pollVerdicts();
  page.pickJob(fits.key);
  check("the verdict lands on the open card", focus().includes("Fits · 90") && focus().includes("Fits: React"));
  check("the skip moved to \"Skipped by Claude\"", stacksHtml().includes('Skipped by Claude <span class="n">1</span>')
    && !page.stackJobs("all").some((j) => j.key === misfit.key));

  /* ---- in Russian, Claude gets the wording it always had; here, as the queue is paused further down ---- */
  await post("/api/settings/preferences", { language: "ru" });
  await post("/api/verdict", { key: fits.key });
  let ruCall;
  for (let waited = 0; waited < 20_000 && !ruCall; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    ruCall = readFileSync(CLAUDE_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((entry) => /Пиши по-русски/.test(entry.system));
  }
  await post("/api/settings/preferences", { language: "en" });
  check("in Russian Claude is told to write in Russian, with the wording it always had",
    Boolean(ruCall) && /Компания: /.test(ruCall.prompt) && /Условия из Настроек/.test(ruCall.system)
      && JSON.parse(ruCall.args[ruCall.args.indexOf("--json-schema") + 1]).properties.summary.description.startsWith("Одно-два предложения"));

  /* ---- "Apply": the posting opens, and that is all ---- */
  const claudeRuns = () => readFileSync(CLAUDE_LOG, "utf8").trim().split("\n").length;
  const runsBefore = claudeRuns();
  const cardBefore = focus();
  await page.act("apply");
  check("\"Apply\" opens the posting in a new tab: the card stays, nothing is decided, Claude is not asked",
    opened.at(-1)?.url === fits.row.url && opened.at(-1)?.target === "_blank" && page.currentKey === fits.key
      && !page.decided.has(fits.key) && focus() === cardBefore && claudeRuns() === runsBefore, JSON.stringify(opened.at(-1)));
  check("the dock has three tiers: Hide quiet, Add to funnel and Discuss tinted, Apply solid",
    dock().includes('class="btn quiet" data-act="hide"') && dock().includes('class="btn tint" data-act="funnel"')
      && dock().includes('class="btn tint" data-act="discuss"') && dock().includes('class="btn main" data-act="apply"'));
  check("the dock stays the card's", dock().includes('data-act="funnel"') && dock().includes('data-act="apply"') && !dock().includes("data-apply"));
  const openedBefore = opened.length;
  page.onKey(key("Enter"));
  check("Enter is \"Apply\"", opened.length === openedBefore + 1);

  // The stand-in's session id is not on disk, so this must stop before any window opens.
  const reopen = await post("/api/verdict/open", { key: fits.key });
  check("\"Discuss\" refuses a session that is not on disk", reopen.status === 410, String(reopen.status));
  const noVerdict = await post("/api/verdict/open", { key: "example.com/not-in-the-store" });
  check("\"Discuss\" without a verdict is a 404", noVerdict.status === 404, String(noVerdict.status));

  /* ---- Settings: Claude's settings, stored by the server, used from the next run ---- */
  const settings0 = (await (await fetch(`${BASE}/api/settings`)).json()).claude;
  const criteria0 = (await (await fetch(`${BASE}/api/settings`)).json()).criteria;
  check("the settings say where the criteria stand: the current version kept, the stale count",
    Array.isArray(criteria0?.history) && criteria0.history.some((v) => v.current && v.text.length > 0) && typeof criteria0.stale === "number",
    JSON.stringify({ versions: criteria0?.history?.length, stale: criteria0?.stale }));
  check("the settings start from the defaults (background off here, by JOBHUNT_CLAUDE_AUTO=0)",
    settings0.auto === false && settings0.model === "sonnet" && settings0.effort === "low" && settings0.daily === 80, JSON.stringify(settings0));
  await page.openSettings();
  check("Settings open, filled in", registry.get("settings").hidden === false
    && registry.get("cl-model").value === "sonnet" && registry.get("cl-daily").value === "80"
    && /In the background today: 0 of 80/.test(registry.get("cl-stat").textContent), registry.get("cl-stat").textContent);
  check("Settings draw the rules with their switches and the company boards",
    registry.get("rules-list").innerHTML.includes('data-rule="PHP-first role"') && registry.get("mem-boards").innerHTML.includes("<b>Linear</b>"),
    registry.get("rules-list").innerHTML.slice(0, 200));
  const decidedBefore = page.decided.size;
  page.onKey(key("KeyF"));
  check("the card's keys do nothing while the settings are open", page.decided.size === decidedBefore);
  registry.get("cl-model").value = "opus";
  registry.get("cl-effort").value = "medium";
  registry.get("cl-daily").value = "25";
  await page.saveSettings();
  const settings1 = (await (await fetch(`${BASE}/api/settings`)).json()).claude;
  check("\"Save\" stores them on the server", settings1.model === "opus" && settings1.effort === "medium" && settings1.daily === 25
    && settings1.soft === true
    && registry.get("settingssaved").textContent === "Saved", `${registry.get("settingssaved").textContent || registry.get("toast").textContent} ${JSON.stringify(settings1)}`);
  /* ---- "My terms": one place for the floor, the offices, Polish — the criteria get them too ---- */
  const prefs0 = (await (await fetch(`${BASE}/api/settings`)).json()).preferences;
  check("\"My terms\" start from the old constants", prefs0.floorB2bPlnMonth === 25000 && prefs0.polish === "B1"
    && prefs0.officeCompanies.includes("Google") && Math.round(prefs0.derived.uopPlnMonth) === 30909, JSON.stringify(prefs0.derived));
  const raised = await post("/api/settings/preferences", { floorB2bPlnMonth: 28000, polish: "B2" });
  const raisedBody = await raised.json();
  const current = raisedBody.criteria.history.find((v) => v.current);
  check("a new floor is stored and goes into the criteria as their last section", raised.status === 200
    && raisedBody.preferences.floorB2bPlnMonth === 28000 && /from 28,000 PLN net/.test(current?.text ?? "") && /Polish is B2/.test(current?.text ?? ""),
    (current?.text ?? "").slice(-300));
  check("a floor that cannot be right is refused", (await post("/api/settings/preferences", { floorB2bPlnMonth: 5 })).status === 400);
  await post("/api/settings/preferences", { floorB2bPlnMonth: 25000, polish: "B1" });

  const badSetting = await post("/api/settings/claude", { model: "gpt-5" });
  check("a model that is not one of ours is refused", badSetting.status === 400, String(badSetting.status));
  const softened = await post("/api/settings/claude", { softenFactors: ["format", "level", "format"] });
  const softenedBody = await softened.json();
  check("\"Keep a card if the only reason is…\" keeps the kinds once each",
    softened.status === 200 && JSON.stringify(softenedBody.claude.softenFactors) === '["format","level"]', JSON.stringify(softenedBody.claude));
  check("a kind that cannot be softened is refused — Poland, citizenship, a closed posting",
    (await post("/api/settings/claude", { softenFactors: ["poland"] })).status === 400);
  await post("/api/settings/claude", { softenFactors: [] });
  await post("/api/verdict", { key: fits.key });
  for (let waited = 0; waited < 20_000; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const status = (await (await fetch(`${BASE}/api/verdicts`)).json()).status;
    if (status.running.length === 0 && status.queued.length === 0) break;
  }
  const lastCall = readFileSync(CLAUDE_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line)).pop();
  const lastFlag = (name) => lastCall?.args[lastCall.args.indexOf(name) + 1];
  check("the next run uses them — no restart", lastFlag("--model") === "opus" && lastFlag("--effort") === "medium",
    JSON.stringify({ model: lastFlag("--model"), effort: lastFlag("--effort") }));
  await post("/api/settings/claude", { model: "sonnet", effort: "low", daily: 80 });
  page.onKey(key("Escape"));
  check("Escape closes the settings", registry.get("settings").hidden === true);

  // Last of the verdict checks: the limit pauses the queue for the rest of this run.
  const limited = posting(3, "Senior Web Engineer", "Fully remote. LIMIT-TEST." + filler);
  const limitStore = new Database(DB);
  limitStore.prepare("INSERT INTO postings (source, job_key, data, posted_at, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)")
    .run(limited.row.source, limited.key, JSON.stringify(limited.row), today, today, today);
  limitStore.close();
  await post("/api/verdict", { key: limited.key });
  let paused = null;
  for (let waited = 0; waited < 20_000 && !paused?.pausedUntil; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    paused = (await (await fetch(`${BASE}/api/verdicts`)).json()).status;
  }
  check("the plan's usage limit pauses the whole queue until it resets",
    Boolean(paused?.pausedUntil) && /^Claude limit until \d\d:\d\d$/.test(paused?.pauseReason ?? ""),
    JSON.stringify({ until: paused?.pausedUntil, reason: paused?.pauseReason }));
  check("and is not held against the posting: it waits in the queue, with no failure",
    (paused?.queued ?? []).includes(limited.key) && !(paused?.failures ?? {})[limited.key]);
  // Paused now, so what this queues waits instead of running.
  const remaining = await post("/api/verdicts/queue", { scope: "missing" });
  const remainingBody = await remaining.json();
  check("\"Judge the rest now\" queues the shown cards without a verdict",
    remaining.status === 202 && typeof remainingBody.queued === "number", JSON.stringify({ queued: remainingBody.queued }));

  /* ---- Settings → Rules: what each rule hides, a switch, "Rule was wrong" ---- */
  const midRole = posting(4, "Regular React Developer", "Fully remote. React and TypeScript." + filler);
  const ruleStore = new Database(DB);
  ruleStore.prepare("INSERT INTO postings (source, job_key, data, posted_at, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)")
    .run(midRole.row.source, midRole.key, JSON.stringify(midRole.row), today, today, today);
  ruleStore.close();
  // A save rebuilds the feed, as a refresh does: the posting above is then in it.
  await post("/api/settings/preferences", { rulesOff: [] });
  const MID = "mid-level role, CV is senior";
  const midRow = async () => (await (await fetch(`${BASE}/api/search`)).json()).jobs.find((j) => j.key === midRole.key);
  const rules0 = await (await fetch(`${BASE}/api/rules`)).json();
  const midRule = rules0.rules?.find((rule) => rule.id === MID);
  check("Settings → Rules list every rule: its name, its words, what it hides now",
    rules0.rules.length > 15 && midRule?.on === true && midRule.label === "Mid-level" && midRule.words.includes("regular")
      && midRule.hits >= 1 && midRule.examples.some((e) => e.title === "Regular React Developer"), JSON.stringify(midRule));
  check("and what the fit gate left out, by kind", typeof rules0.fitGate?.total === "number" && rules0.fitGate.groups.length === 3);
  check("the rule hides the posting", (await midRow())?.screen?.bucket === "dismiss", JSON.stringify((await midRow())?.screen));
  const freed = await post("/api/rules/override", { key: midRole.key, reason: MID });
  const freedBody = await freed.json();
  check("\"Rule was wrong\" lets it out at once", freed.status === 200 && ["apply", "check"].includes(freedBody.screen?.bucket), JSON.stringify(freedBody));
  check("and the feed agrees", ["apply", "check"].includes((await midRow())?.screen?.bucket));
  const rules1 = await (await fetch(`${BASE}/api/rules`)).json();
  check("Settings list it under \"Rule was wrong\", by the rule's name",
    rules1.overrides.some((row) => row.job_key === midRole.key && row.label === "Mid-level"), JSON.stringify(rules1.overrides));
  await post("/api/rules/override", { key: midRole.key }, "DELETE");
  check("\"give back to the rules\" puts it back under the rule", (await midRow())?.screen?.bucket === "dismiss");
  const switched = await post("/api/settings/preferences", { rulesOff: [MID] });
  check("a rule switched off stops hiding", switched.status === 200 && ["apply", "check"].includes((await midRow())?.screen?.bucket));
  const midOff = (await (await fetch(`${BASE}/api/rules`)).json()).rules.find((rule) => rule.id === MID);
  check("and says what it would hide again", midOff?.on === false && midOff.hits >= 1, JSON.stringify(midOff));
  check("a rule that does not exist cannot be switched off",
    (await post("/api/settings/preferences", { rulesOff: ["no such rule"] })).status === 400);
  await post("/api/settings/preferences", { rulesOff: [] });

  /* ---- Settings → Companies & memory: what my hides teach, and taking it back ---- */
  const memCopy = posting(5, "Senior Frontend Engineer, Payments", "Fully remote. React and TypeScript." + filler);
  await post("/api/dismissed", { url: "https://example.com/mem/old", title: memCopy.row.title, company: memCopy.row.company, reason: "не remote" });
  const memStore = new Database(DB);
  memStore.prepare("INSERT INTO postings (source, job_key, data, posted_at, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)")
    .run(memCopy.row.source, memCopy.key, JSON.stringify(memCopy.row), today, today, today);
  memStore.close();
  await post("/api/settings/preferences", { memoryDays: 0 });
  const memRow = async () => (await (await fetch(`${BASE}/api/search`)).json()).jobs.find((j) => j.key === memCopy.key);
  check("an earlier hide hides the copy of its role", /^same role hidden earlier/.test((await memRow())?.screen?.reason ?? ""),
    JSON.stringify((await memRow())?.screen));
  const memory0 = await (await fetch(`${BASE}/api/memory`)).json();
  check("Companies & memory list that hide with what it hides now, and every company board",
    memory0.roles?.some((row) => row.key === "example.com/mem/old" && row.hides === 1) && memory0.boards?.some((b) => b.company === "Linear")
      && typeof memory0.remembered === "number", JSON.stringify(memory0.roles));
  await post("/api/memory/forget", { kind: "hide", key: "example.com/mem/old", label: "Payments · Claudeco 5" });
  check("\"forget\": the hide stops teaching, the copy shows", ["apply", "check"].includes((await memRow())?.screen?.bucket));
  check("and it is listed as forgotten", (await (await fetch(`${BASE}/api/memory`)).json()).forgotten
    .some((row) => row.kind === "hide" && row.key === "example.com/mem/old"));
  await post("/api/memory/forget", { kind: "hide", key: "example.com/mem/old" }, "DELETE");
  check("\"remember\" brings it back", /^same role hidden earlier/.test((await memRow())?.screen?.reason ?? ""));
  check("only companies and hides can be forgotten", (await post("/api/memory/forget", { kind: "rule", key: "x" })).status === 400);
  check("the memory window takes 0 to 730 days", (await post("/api/settings/preferences", { memoryDays: 45 })).status === 200
    && (await post("/api/settings/preferences", { memoryDays: 999 })).status === 400);
  await post("/api/settings/preferences", { memoryDays: 0 });

  /* ---- Filters survive a reload (localStorage; absent here, so a stand-in) ---- */
  const kept = new Map();
  globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)) };
  page.setVar("maxAgeDays", 7);
  page.setVar("jobSort", "newest");
  page.setVar("hideApplied", false);
  page.saveFilters();
  page.setVar("maxAgeDays", 30);
  page.setVar("jobSort", "claude");
  page.setVar("hideApplied", true);
  page.restoreFilters();
  check("Filters survive a reload: the window, the order, the toggles",
    page.getVar("maxAgeDays") === 7 && page.getVar("jobSort") === "newest" && page.getVar("hideApplied") === false
      && registry.get("jobsort").value === "newest" && registry.get("hideApplied").checked === false, kept.get("jobhunt-filters"));
  kept.set("jobhunt-filters", JSON.stringify({ maxAgeDays: 99, sourcesOff: ["indeed", "himalayas"], jobSort: "nope" }));
  page.restoreFilters();
  check("a stored value that cannot be right is ignored: no 99-day window, never zero boards",
    page.getVar("maxAgeDays") === 7 && page.getVar("activeSources").size === 2 && page.getVar("jobSort") === "newest");
  delete globalThis.localStorage;
  page.setVar("maxAgeDays", 30);
  page.setVar("jobSort", "claude");
  page.setVar("hideApplied", true);
  registry.get("hideApplied").checked = true;
  for (const chip of chips) chip.checked = chip.value === "30";

  /* ---- Settings → Search, read only ---- */
  const setup0 = await (await fetch(`${BASE}/api/search-setup`)).json();
  check("Settings → Search: every query (and the giants' one), every board, the way from stored to shown",
    setup0.queries?.length >= 10 && setup0.queries.some((q) => q.giants) && setup0.boards?.length === 2
      && typeof setup0.funnel?.stored === "number" && setup0.funnel.stored >= setup0.funnel.deduped && setup0.funnel.deduped >= setup0.funnel.eligible,
    JSON.stringify(setup0.funnel));

  /* ---- profile search (live network) ---- */
  console.log("\n(running a live profile search through the page's own code path…)");
  await page.runSearch();

  const storedSearch = await (await fetch(`${BASE}/api/search?sources=indeed,himalayas&hoursOld=720`)).json();
  const fetchedAt = storedSearch.freshness?.sources?.indeed?.lastSuccessAt;
  check("the search reads the stored postings and says when each board was fetched",
    Boolean(fetchedAt) && Boolean(storedSearch.freshness?.sources?.himalayas?.lastSuccessAt), JSON.stringify(storedSearch.freshness?.sources));
  check("stored postings carry when they were first seen", storedSearch.jobs.length > 0 && storedSearch.jobs.every((j) => Boolean(j.firstSeenAt)));
  const again = await (await fetch(`${BASE}/api/search?sources=indeed,himalayas&hoursOld=168`)).json();
  check("a narrower date window does not fetch the boards again", again.freshness?.sources?.indeed?.lastSuccessAt === fetchedAt);
  check("the first visit was recorded, so later postings count as new", Boolean((await (await fetch(`${BASE}/api/search`)).json()).newSince));
  const newCount = await (await fetch(`${BASE}/api/new-count`)).json();
  check("nothing is new right after a visit", newCount.count === 0, JSON.stringify(newCount));
  const setup1 = await (await fetch(`${BASE}/api/search-setup`)).json();
  check("a refresh records which query found what", setup1.queries.some((q) => q.found > 0 && q.only <= q.found),
    setup1.queries.map((q) => `${q.query}:${q.found}/${q.only}`).join(", "));
  check("no wrong-stack results, a giant's Warsaw office aside", page.searchResults.every((j) => j.fit >= 0 || giantInWarsaw(j)),
    `min fit ${Math.min(...page.searchResults.filter((j) => !giantInWarsaw(j)).map((j) => j.fit))}`);
  check("the refresh button says how fresh the boards are", /ago|just now|refreshing/.test(registry.get("freshness").textContent),
    registry.get("freshness").textContent);
  check("the source filter lists the configured boards, all on, each with its drawn box",
    (registry.get("sourcefilter").innerHTML.match(/type="checkbox"/g) || []).length === 2
      && (registry.get("sourcefilter").innerHTML.match(/ checked><i aria-hidden="true"><\/i>/g) || []).length === 2);

  page.pickStack("all");
  const liveJobs = page.stackJobs("all");
  check("live postings fill \"All\", the first one on the card",
    liveJobs.length > 0 && page.currentKey === liveJobs[0].key && focus().includes('class="card'), `${liveJobs.length} in the stack`);

  /* ---- add to funnel from the card ---- */
  const before = page.applications.length;
  const toAdd = page.stackJobs("all").find((j) => !page.trackedUrls.has(j.key));
  page.pickJob(toAdd.key);
  await page.act("funnel");
  check("\"Add to funnel\" on a live card adds the row", page.applications.length === before + 1, `${before} -> ${page.applications.length}`);
  const added = page.applications.find((row) => row.url === toAdd.applyUrl);
  check("added straight as 'applied' — no bookmark stage", added?.status === "applied");
  // Boards append tracking parameters that come and go: the same job must not become a second row.
  const trackedUrl = new URL(toAdd.applyUrl);
  trackedUrl.searchParams.set("utm_source", "api");
  const variant = await (await post("/api/applications", { url: trackedUrl.href, title: toAdd.title, company: toAdd.company })).json();
  check("a tracking-parameter variant of an applied job is already tracked", variant.result === "already_tracked", variant.result);

  /* ---- hide one from the card ---- */
  const toHide = page.stackJobs("all").find((j) => !page.decided.has(j.key) && !page.trackedUrls.has(j.key));
  page.pickJob(toHide.key);
  clickIn(registry, "dock", { act: "hide" });
  clickIn(registry, "dock", { act: "reason", reason: "не тот стек" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  check("hiding from the card is persisted, with the reason",
    (await (await fetch(`${BASE}/api/dismissed`)).json()).dismissed.some((row) => row.url === toHide.applyUrl && row.reason === "не тот стек"));
  check("and moves on", page.currentKey !== toHide.key);
  const afterHide = await (await fetch(`${BASE}/api/search`)).json();
  check("a hidden job is gone from a fresh search", !afterHide.jobs.some((row) => row.applyUrl === toHide.applyUrl));
  check("hiding a job does not fetch the boards again", afterHide.freshness?.sources?.indeed?.lastSuccessAt === fetchedAt);

  // Hiding the top five makes an overlap with the next search effectively certain.
  const batch = (afterHide.jobs || []).slice(0, 5).map((row) => row.applyUrl);
  for (const jobUrl of batch) await post("/api/dismissed", { url: jobUrl });
  const afterBatch = await (await fetch(`${BASE}/api/search`)).json();
  check("the search reports what it hid", afterBatch.counts.hiddenForDismissed >= 1, `hid ${afterBatch.counts.hiddenForDismissed}`);
  check("none of the hidden batch is returned", !afterBatch.jobs.some((row) => batch.includes(row.applyUrl)));
  for (const jobUrl of batch) await post("/api/dismissed", { url: jobUrl }, "DELETE");
  const withHidden = await (await fetch(`${BASE}/api/search?includeDismissed=1`)).json();
  check("includeDismissed turns the filter off", withHidden.counts.hiddenForDismissed === 0);
  const shown = withHidden.jobs.find((row) => row.applyUrl === toHide.applyUrl);
  if (shown) check("a returned hidden job is marked dismissed", shown.dismissed === true);
  else console.log("SKIP  hidden job absent from the second live search — cannot check its flag");
  await post("/api/dismissed", { url: toHide.applyUrl }, "DELETE");
  check("restoring clears the dismissal", !(await (await fetch(`${BASE}/api/dismissed`)).json()).dismissed.some((row) => row.url === toHide.applyUrl));

  /* ---- the boards: narrowing is a search parameter ---- */
  registry.get("sourcefilter")._handlers.change({ target: { type: "checkbox", value: "himalayas", checked: false } });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const narrowedLive = page.searchResults.length === 0 || page.searchResults.every((j) => j.source === "indeed");
  check("unticking a board re-runs the search without it", narrowedLive);
  registry.get("sourcefilter")._handlers.change({ target: { type: "checkbox", value: "himalayas", checked: true } });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const narrowed = await (await fetch(`${BASE}/api/search?sources=himalayas`)).json();
  check("?sources narrows what is queried", (narrowed.reports || []).every((row) => row.source === "himalayas"));
  check("and the echoed profile says so", JSON.stringify(narrowed.profile.sources) === JSON.stringify(["himalayas"]));
  const forged = await (await fetch(`${BASE}/api/search?sources=glassdoor,zip_recruiter`)).json();
  check("an unknown board in the URL falls back to the profile, not to nothing", (forged.profile.sources || []).length === 2);

  /* ---- posting age: a search parameter, so each choice re-runs the search ---- */
  console.log("\n(re-running the search through the 24h option…)");
  const chipFor = (days) => chips.find((el) => el.value === String(days));
  check("the widest option — a month — is the default", chipFor(30).checked && chips.filter((el) => el.checked).length === 1);
  await chipFor(1).check();
  check("choosing one clears the rest", chipFor(1).checked && chips.filter((el) => el.checked).length === 1);
  const freshVisible = ["good", "maybe", "all", "skipped"].flatMap((s) => page.stackJobs(s));
  check("everything left under a 24h window is from today or yesterday",
    freshVisible.every((j) => (Date.now() - Date.parse(j.postedAt)) / 86_400_000 < 2), `${freshVisible.length} in the stacks`);
  check("and the filters button says a filter is on", registry.get("filterdot").hidden === false);
  await chipFor(30).check();
  check("\"a month\" widens the window again", chipFor(30).checked && registry.get("filterdot").hidden === true);
  check("a month is the widest the UI can ask for",
    (await (await fetch(`${BASE}/api/search?hoursOld=99999`)).json()).profile.hoursOld === 720, "hoursOld is clamped to the profile window");

  /* ---- "Apply" where the form can be filled: a window of its own, followed from the card ---- */
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const feed = await (await fetch(`${BASE}/api/search`)).json();
  check("the search says for each card whether \"Apply\" can open its form: not on a board with its own form, yes at an employer's",
    feed.jobs.length > 0 && feed.jobs.every((j) => typeof j.fill === "boolean")
      && feed.jobs.filter((j) => /\/\/([\w-]+\.)*(indeed\.com|himalayas\.app|linkedin\.com)\//.test(j.applyUrl)).every((j) => j.fill === false)
      && feed.jobs.filter((j) => j.applyUrl.startsWith("https://example.com/")).every((j) => j.fill === true),
    `${feed.jobs.filter((j) => j.fill).length} of ${feed.jobs.length} can`);
  const formJobs = [21, 22, 23, 24].map((id) => posting(id, "Senior React Engineer", "Fully remote. Senior React and TypeScript engineer." + filler));
  const formStore = new Database(DB);
  for (const { key: k, row } of formJobs) {
    formStore.prepare("INSERT INTO postings (source, job_key, data, posted_at, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.source, k, JSON.stringify(row), today, today, today);
  }
  formStore.close();
  const [sentJob, unsureJob, accountJob, leftJob] = formJobs;
  const said = () => registry.get("toast").textContent;
  const fillState = (p) => page.fills.get(p.key)?.state;
  /** Asks after the window as the page's timer would, until the run has ended; what the right column showed meanwhile. */
  const followFill = async (p) => {
    const shown = [];
    for (let waited = 0; waited < 15_000 && ["starting", "open"].includes(fillState(p)); waited += 200) {
      await pause(200);
      await page.pollFills();
      shown.push(side());
    }
    return shown;
  };

  page.setPayload({ jobs: [job("nostore", "Nostore", "Senior React Engineer", { verdict: verdict("apply", 80), fill: true })], counts: {}, profile: { hoursOld: 720 } });
  let tabs0 = opened.length;
  await page.act("apply");
  check("a form window that does not start falls back to the posting itself, and says so",
    opened.length === tabs0 + 1 && opened.at(-1).url === "https://example.com/stack/nostore" && /did not start/.test(said()), said());
  check("\"Apply\" for a posting that is not stored is a 404, and from another site a 403",
    (await post("/api/apply", { key: "example.com/not-in-the-store" })).status === 404
      && (await fetch(`${BASE}/api/apply`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://evil.example" }, body: JSON.stringify({ key: sentJob.key }) })).status === 403);

  page.setPayload({ jobs: formJobs.map((p) => ({ ...asCard(p), verdict: verdict("apply", 88), fill: true })), counts: {}, profile: { hoursOld: 720 } });
  page.pickStack("all");
  page.pickJob(sentJob.key);
  writeFileSync(FILL_PLAN, "applied");
  tabs0 = opened.length;
  await page.act("apply");
  check("\"Apply\" on such a card opens no tab: the server starts the form's window",
    opened.length === tabs0 && fillState(sentJob) === "starting" && said() === "Opening Claudeco 21's form in a Chrome window…", `${fillState(sentJob)}: ${said()}`);
  check("the right column says so, above the company",
    side().includes("Opening the form…") && side().indexOf("Opening the form…") < side().indexOf("History with the company"), side().slice(0, 200));
  check("and the dock's button waits for the window", dock().includes('data-act="apply" disabled>Form is open<'), dock().slice(-120));
  check("the open forms are listed for a page loaded meanwhile",
    (await (await fetch(`${BASE}/api/apply`)).json()).runs.some((run) => run.key === sentJob.key));
  await page.act("apply");
  check("asked again, it only says the form is open", said() === "Claudeco 21: the form is already open in its window" && opened.length === tabs0, said());
  const whileOpen = await followFill(sentJob);
  check("while the window is open the card shows what was filled, what Claude drafts and what is left to me",
    whileOpen.some((html) => html.includes("Open in its window") && html.includes("7 fields filled in, 1 draft to read.")
      && html.includes("Claude is drafting 2 answers…") && html.includes("Left to you:") && html.includes("Why do you want this role?")),
    whileOpen.at(0)?.slice(0, 300));
  check("and that sending is mine", whileOpen.some((html) => html.includes("Press Submit there yourself")));
  await page.load();
  check("sent in the window: the card is done and in the funnel without a click, and the next card is up",
    fillState(sentJob) === "applied" && page.trackedUrls.has(sentJob.key) && page.decided.get(sentJob.key) === "funnel"
      && page.currentKey === unsureJob.key && /Claudeco 21: sent, the application is in the funnel/.test(said()), `${fillState(sentJob)}, on ${page.currentKey}: ${said()}`);
  page.pickJob(sentJob.key);
  check("its card says so, with the answers kept from the form", side().includes("Form sent") && side().includes("2 answers kept for the next forms."), side().slice(0, 300));

  writeFileSync(FILL_PLAN, "unsure");
  page.pickJob(unsureJob.key);
  await page.act("apply");
  await followFill(unsureJob);
  check("Submit pressed and no confirmation seen: the card asks, and decides nothing",
    fillState(unsureJob) === "unsure" && side().includes("Was it sent?") && side().includes('data-fill="sent"') && side().includes('data-fill="drop"')
      && !page.decided.has(unsureJob.key) && page.currentKey === unsureJob.key, `${fillState(unsureJob)}: ${side().slice(0, 200)}`);
  await clickIn(registry, "side", { fill: "sent" });
  check("\"Yes\" puts it in the funnel", page.trackedUrls.has(unsureJob.key) && page.decided.get(unsureJob.key) === "funnel" && !page.fills.has(unsureJob.key));

  writeFileSync(FILL_PLAN, "needs-account");
  page.pickJob(accountJob.key);
  await page.act("apply");
  await followFill(accountJob);
  await pause(600);
  const givenToBrowser = () => (existsSync(OPENER_LOG) ? readFileSync(OPENER_LOG, "utf8").trim().split("\n") : []);
  check("a site that wants an account: the posting opens in the browser, and the card says why",
    fillState(accountJob) === "byhand" && side().includes("Opened in the browser") && side().includes("This site wants an account first.")
      && said() === "Claudeco 23: opened in the browser, this site wants an account first" && givenToBrowser().includes(accountJob.row.url),
    `${fillState(accountJob)}: ${said()} / ${givenToBrowser().join(" ")}`);
  check("nothing is decided for it, and \"Apply\" is there again",
    !page.decided.has(accountJob.key) && !page.trackedUrls.has(accountJob.key) && dock().includes('data-act="apply">Apply<'));

  writeFileSync(FILL_PLAN, "left");
  page.pickJob(leftJob.key);
  await page.act("apply");
  await followFill(leftJob);
  check("a window closed without sending leaves the card as it was",
    fillState(leftJob) === "left" && side().includes("Closed without sending") && !page.decided.has(leftJob.key) && !page.trackedUrls.has(leftJob.key)
      && dock().includes('data-act="apply">Apply<') && !givenToBrowser().includes(leftJob.row.url), `${fillState(leftJob)}: ${side().slice(0, 160)}`);

  /* ---- Settings → Forms: the switch, and the answers kept from the forms ---- */
  await post("/api/answers/typed", { company: "Claudeco 21", key: sentJob.key, typed: [
    { label: "How many people were on your last team?", type: "text", options: [], answer: "Six" },
    { label: "Why do you want to work at Claudeco 21?", type: "textarea", options: [],
      answer: "Because Claudeco 21 ships the editor I use every day, and I would like to work on its plugin API with the people who built it." },
  ] });
  await page.openSettings("forms");
  const answersList = () => registry.get("ans-list").innerHTML;
  check("Settings → Forms: the switch is on, and each kept answer says how it comes back",
    registry.get("pref-fill").checked === true && registry.get("ans-stat").textContent === "2 answers kept."
      && answersList().includes("<b>How many people were on your last team?</b>") && answersList().includes("filled in as it is · asked by Claudeco 21")
      && answersList().includes("only a sample for Claude") && (answersList().match(/data-answer="\d+">remove</g) || []).length === 2,
    `${registry.get("ans-stat").textContent} ${answersList().slice(0, 300)}`);
  registry.get("ans-list")._handlers.click({ target: { dataset: { answer: /data-answer="(\d+)"/.exec(answersList())[1] } } });
  await pause(700);
  check("\"remove\" takes an answer out", registry.get("ans-stat").textContent === "1 answer kept."
    && (await (await fetch(`${BASE}/api/answers`)).json()).answers.length === 1, registry.get("ans-stat").textContent);
  registry.get("pref-fill").checked = false;
  await page.saveSettings();
  check("switched off and saved: \"Apply\" opens the posting for every card again",
    (await (await fetch(`${BASE}/api/settings`)).json()).preferences.fillForms === false
      && (await (await fetch(`${BASE}/api/search`)).json()).jobs.every((j) => j.fill === false), registry.get("toast").textContent);
  registry.get("pref-fill").checked = true;
  await page.saveSettings();
  check("and on again", (await (await fetch(`${BASE}/api/settings`)).json()).preferences.fillForms === true);
  page.closeSettings();
  await pause(1500);

  /* ---- "Send by itself": off until switched on; then only a clear fit nobody has tried, one at a time ---- */
  const autoJobs = [31, 32, 33, 34, 35, 36].map((id) => posting(id, "Senior React Engineer", "Fully remote. Senior React and TypeScript engineer." + filler));
  const [goesJob, asksJob, unsureAutoJob, maybeJob, mineJob, lastJob] = autoJobs;
  const criteriaNow = (await (await fetch(`${BASE}/api/criteria/check`)).json()).current;
  const autoStore = new Database(DB);
  for (const [at, { key: k, row }] of autoJobs.entries()) {
    autoStore.prepare("INSERT INTO postings (source, job_key, data, posted_at, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.source, k, JSON.stringify(row), today, today, today);
    // Claude's verdict as the stand-in made it for the first posting, under the criteria of this moment.
    autoStore.prepare(`INSERT INTO verdicts (job_key, url, company, title, verdict, score, summary, details, session_id, model, criteria, requested, text_chars, cost_usd, duration_ms, evaluated_at)
      SELECT ?, ?, ?, title, ?, ?, summary, details, session_id, model, ?, requested, text_chars, cost_usd, duration_ms, evaluated_at FROM verdicts WHERE job_key = ?`)
      .run(k, row.url, row.company, row === maybeJob.row ? "maybe" : "apply", 99 - at, criteriaNow, fits.key);
  }
  autoStore.close();
  // Two cards I had my hands on: the first posting of this test, and one of these six.
  for (const mine of [fits, mineJob]) await post("/api/attempts", { url: mine.row.url, company: mine.row.company, title: mine.row.title, result: "left", by: "me" });
  writeFileSync(AUTO_PLAN, JSON.stringify({ "Claudeco 31": "applied", "Claudeco 32": "missing-answers", "Claudeco 33": "unsure", "Claudeco 36": "dies" }));
  const autoRuns = () => (existsSync(AUTO_LOG) ? readFileSync(AUTO_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  const autoRan = () => autoRuns().map((run) => run.company);
  const autoNow = async () => (await (await fetch(`${BASE}/api/apply`)).json()).auto;
  const autoCards = () => ({ jobs: autoJobs.map((p) => ({ ...asCard(p), verdict: verdict(p === maybeJob ? "maybe" : "apply", 90), fill: true })), counts: {}, profile: { hoursOld: 720 } });
  /** What the page's timers would do: read the server's state again and ask after the runs, until `done` or the time is up. */
  const autoUntil = async (done, timeoutMs = 40_000) => {
    for (let waited = 0; waited < timeoutMs; waited += 300) {
      await page.load();
      await page.pollFills();
      if (await done()) return true;
      await pause(300);
    }
    return false;
  };

  // A save rebuilds the feed, as a refresh does: the six are in it now. Nothing is switched on yet.
  await post("/api/settings/preferences", { rulesOff: [] });
  await pause(1500);
  await page.load();
  page.setPayload(autoCards());
  page.pickStack("all");
  page.pickJob(goesJob.key);
  check("off by default: clear fits are waiting, and nothing is sent or said about it",
    (await autoNow()).on === false && (await autoNow()).queue.length === 0 && autoRan().length === 0
      && !side().includes("Next in line") && page.getVar("autoState").on === false, JSON.stringify(await autoNow()));

  await page.openSettings("forms");
  check("its switch is off in Settings → Forms", registry.get("pref-auto").checked === false);
  registry.get("pref-auto").checked = true;
  await page.saveSettings();
  page.closeSettings();
  check("switched on and saved", (await (await fetch(`${BASE}/api/settings`)).json()).preferences.autoSend === true);
  // The save reads the feed again behind the page: wait that out, then put the six cards back.
  await pause(1200);
  await page.load();
  page.setPayload(autoCards());
  page.pickStack("all");
  const standing = page.getVar("autoState");
  check("the best one is at its form already; in line behind it: the clear fits nobody has tried, best first — not a \"Check\", not a card I had open, not one I left",
    standing.on === true && autoRan().join() === "Claudeco 31" && standing.queue.join() === [asksJob, unsureAutoJob, lastJob].map((p) => p.key).join(), JSON.stringify(standing));
  page.pickJob(goesJob.key);
  check("the first is being sent, one at a time: its card says so, and \"Apply\" waits",
    fillState(goesJob) === "sending" && side().includes("Being sent by itself…") && dock().includes('data-act="apply" disabled>Being sent…<') && autoRan().join() === "Claudeco 31",
    `${fillState(goesJob)} / ${autoRan().join()} / ${side().slice(0, 120)}`);
  page.pickJob(asksJob.key);
  check("the next one says it is in line, and \"Apply\" is still mine", side().includes("Next in line to be sent") && dock().includes('data-act="apply">Apply<'), side().slice(0, 160));
  page.pickJob(maybeJob.key);
  check("a \"Check\" card says nothing of the kind", !side().includes("Next in line") && !side().includes("sent by itself"));
  page.pickJob(goesJob.key);

  await autoUntil(() => fillState(goesJob) !== "sending");
  const autoApp = (await (await fetch(`${BASE}/api/applications`)).json()).applications.find((a) => a.company === "Claudeco 31");
  check("sent and confirmed: in the funnel marked as sent by itself, the card done, a quiet word about it",
    fillState(goesJob) === "applied" && /by=auto/.test(autoApp?.notes ?? "") && page.trackedUrls.has(goesJob.key) && page.decided.get(goesJob.key) === "funnel"
      && said() === "Claudeco 31: sent by itself, the application is in the funnel", `${fillState(goesJob)}: ${said()} / ${autoApp?.notes}`);
  page.showView("tracker");
  await clickIn(registry, "rows", { app: String(autoApp?.id) });
  const autoDrawer = registry.get("drawer").innerHTML;
  check("the application's card lists the answers that went, to read after",
    autoDrawer.includes("What went with the application") && autoDrawer.includes("Sent by itself, nobody read the form first.")
      && autoDrawer.includes("<span>Expected salary (PLN, B2B)</span><small>25000</small>") && autoDrawer.includes("<small>Jane Doe CV.pdf</small>"),
    autoDrawer.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(-400));
  page.onKey(key("Escape"));
  page.showView("search");

  // The second cannot be finished alone, the third is sent and not confirmed: that one holds the rest.
  const held = await autoUntil(async () => (await autoNow()).paused !== null);
  const afterThree = await autoNow();
  check("it goes on by itself to the next cards, and stops at a form whose fate is unknown",
    held && autoRan().join() === "Claudeco 31,Claudeco 32,Claudeco 33" && afterThree.paused.why === "unsure" && afterThree.paused.company === "Claudeco 33" && afterThree.sentToday === 1,
    `${autoRan().join()} / ${JSON.stringify(afterThree)}`);
  page.setPayload(autoCards());
  page.pickStack("all");
  page.pickJob(asksJob.key);
  check("what it could not finish waits for me: the card says what is left and which questions, and one button opens the form",
    side().includes('<section class="box waits">') && side().includes("2 questions have no answer") && side().includes("Which of our products have you used?")
      && side().includes("Are you willing to travel twice a year?<small>Yes / No</small>") && side().includes('data-act="apply">Open the form<')
      && dock().includes('data-act="apply">Apply<') && !page.decided.has(asksJob.key),
    side().replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300));
  const waitingNames = () => page.stackJobs("waiting").map((card) => card.company).join();
  check("and \"Needs you\" holds it with the unconfirmed one, that one first — not the forms I had open myself",
    stacksHtml().includes('Needs you <span class="n">2</span>') && waitingNames() === "Claudeco 33,Claudeco 32", `${waitingNames()} / ${stacksHtml().slice(0, 140)}`);
  // Its form in a window from that stack, closed unsent: the card waits as before. (The latest row used to
  // decide: the window's own 'left' took the card off the list the moment it opened.)
  writeFileSync(FILL_PLAN, "left");
  page.pickStack("waiting");
  page.pickJob(asksJob.key);
  check("in its own stack the card is the posting itself, with no divider lines between Claude's verdicts",
    focus().includes("<h1>Senior React Engineer</h1>") && focus().includes("Claudeco 32") && !queue().includes("strip-sep"), queue().slice(0, 200));
  tabs0 = opened.length;
  await clickIn(registry, "side", { act: "apply" });
  check("the box's button opens the form in its window, filled in — not a bare tab",
    opened.length === tabs0 && fillState(asksJob) === "starting", `${fillState(asksJob)} / ${opened.length - tabs0}`);
  await followFill(asksJob);
  await page.load();
  const askedAgain = (await (await fetch(`${BASE}/api/attempts`)).json()).attempts.find((a) => a.company === "Claudeco 32");
  check("closed unsent, it waits as before: the same questions on its card, still in \"Needs you\", still one try",
    fillState(asksJob) === "left" && side().includes("2 questions have no answer") && !side().includes("Closed without sending")
      && waitingNames() === "Claudeco 33,Claudeco 32" && askedAgain?.result === "missing-answers" && askedAgain.tries === 1 && askedAgain.missing.length === 2,
    `${fillState(asksJob)} / ${waitingNames()} / ${JSON.stringify(askedAgain)}`);
  page.pickStack("all");
  page.pickJob(unsureAutoJob.key);
  check("the unconfirmed one asks whether it went",
    side().includes("Was it sent?") && side().includes("It was being sent by itself, and nothing confirmed that it went.") && side().includes('data-fill="sent"') && side().includes('data-fill="drop"'),
    side().replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300));
  page.setPayload({ jobs: [], counts: {}, profile: { hoursOld: 720 } });
  check("with no posting on the card, the right column says where sending stands and what holds it",
    side().includes("Sending by itself") && side().includes("1 sent today, 2 wait for you") && side().includes("Paused: say on its card whether Claudeco 33&#39;s form went."),
    side().replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 400));
  await pause(1500);
  check("held means held: the fourth card is not touched meanwhile", autoRan().length === 3, autoRan().join());

  page.setPayload(autoCards());
  page.pickStack("all");
  page.pickJob(unsureAutoJob.key);
  await clickIn(registry, "side", { fill: "drop" });
  await pause(400);
  check("\"No, it was not\": the card is mine again, with no question on it, and not in the funnel",
    !side().includes("Was it sent?") && !page.trackedUrls.has(unsureAutoJob.key) && !page.decided.has(unsureAutoJob.key) && dock().includes('data-act="apply">Apply<'),
    side().replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 200));
  await page.load();
  const notSent = (await (await fetch(`${BASE}/api/attempts`)).json()).attempts.find((a) => a.company === "Claudeco 33");
  check("it waits now as a form that did not go, on record as the unattended run's, with a button to its form",
    notSent?.result === "not-sent" && notSent.by === "auto" && side().includes("The form did not go") && side().includes("You said it was not sent.")
      && side().includes('data-act="apply">Open the form<'), `${JSON.stringify(notSent)} / ${side().replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 200)}`);
  // The fourth: its run says "pressing Submit" and then dies without a result.
  const fourth = await autoUntil(async () => autoRan().length === 4 && (await autoNow()).paused !== null);
  const lastAttempt = (await (await fetch(`${BASE}/api/attempts`)).json()).attempts.find((a) => a.company === "Claudeco 36");
  check("answered, it goes on to the fourth; a run that breaks off after Submit is \"was it sent?\", never \"not sent\"",
    fourth && autoRan().join() === "Claudeco 31,Claudeco 32,Claudeco 33,Claudeco 36" && lastAttempt?.result === "unsure" && lastAttempt.by === "auto"
      && /Submit was pressed, then the run broke off/.test(lastAttempt.detail ?? ""), `${autoRan().join()} / ${JSON.stringify(lastAttempt)}`);
  await pause(1500);
  check("no card is tried twice, and the ones that were mine never", autoRan().length === 4 && (await autoNow()).queue.length === 0, `${autoRan().join()} / ${JSON.stringify(await autoNow())}`);
  check("so far every run was told to leave the open questions to me", autoRuns().every((run) => run.claude === null), JSON.stringify(autoRuns().map((run) => run.claude)));

  /* ---- wider, by my hand: "Check" cards too, and Claude for a question nothing answered ---- */
  // The fourth card's fate first, or everything stays held.
  await post("/api/attempts", { url: lastJob.row.url, company: lastJob.row.company, title: lastJob.row.title, result: "not-sent", by: "auto" });
  await pause(1500);
  check("answered, and still nothing in line: the \"Check\" card is not its to send", autoRan().length === 4 && (await autoNow()).paused === null && (await autoNow()).queue.length === 0,
    `${autoRan().join()} / ${JSON.stringify(await autoNow())}`);
  await page.load();
  // The page asks after the fourth run once more, as its timer would: it is over.
  await page.pollFills();
  page.setPayload({ jobs: [], counts: {}, profile: { hoursOld: 720 } });
  check("the right column says what it takes: only a clear fit", side().includes("Nothing in line: it takes each new “Good fit” as it comes."), side().replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300));
  writeFileSync(AUTO_PLAN, JSON.stringify({ "Claudeco 34": "applied" }));
  await page.openSettings("forms");
  check("how far it goes is two choices, both at the narrow end until I move them",
    registry.get("pref-auto-cards").value === "fit" && registry.get("pref-auto-answers").value === "mine",
    `${registry.get("pref-auto-cards").value} ${registry.get("pref-auto-answers").value}`);
  registry.get("pref-auto-cards").value = "check";
  registry.get("pref-auto-answers").value = "all";
  await page.saveSettings();
  page.closeSettings();
  const widened = (await (await fetch(`${BASE}/api/settings`)).json()).preferences;
  check("moved and saved", widened.autoCards === "check" && widened.autoAnswers === "all", JSON.stringify([widened.autoCards, widened.autoAnswers]));
  // Claude ran into its limit earlier in this test (the LIMIT-TEST posting), and it is to answer the questions now.
  await pause(1500);
  const heldByClaude = await autoNow();
  check("with Claude to answer and Claude out of its limit, nothing is tried: the \"Check\" card is in line and waits",
    heldByClaude.paused?.why === "claude" && /limit/i.test(heldByClaude.paused.reason ?? "") && heldByClaude.queue.join() === maybeJob.key && autoRan().length === 4
      && heldByClaude.cards === "check" && heldByClaude.answers === "all", `${autoRan().join()} / ${JSON.stringify(heldByClaude)}`);
  await page.load();
  page.setPayload({ jobs: [], counts: {}, profile: { hoursOld: 720 } });
  check("the right column says what holds it, in Claude's own words",
    /Paused, Claude answers the questions: Claude limit until [0-9:]+\./.test(side()), side().replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300));
  // My own answers again: Claude's limit holds nothing then.
  await page.openSettings("forms");
  registry.get("pref-auto-answers").value = "mine";
  await page.saveSettings();
  page.closeSettings();
  const fifth = await autoUntil(async () => autoRan().length === 5 && fillState(maybeJob) === "applied");
  check("with my own answers only, the \"Check\" card goes, and its run leaves the open questions to me",
    fifth && autoRan().at(-1) === "Claudeco 34" && autoRuns().at(-1).claude === null && autoRuns().at(-1).key === maybeJob.key, JSON.stringify(autoRuns().at(-1)));
  // An application as a run with Claude answering records it (tests/auto.mjs sends one for real).
  const checkApp = (await (await post("/api/applications", {
    url: "https://example.com/claude-test/answered-by-claude", title: "Senior React Engineer", company: "Claudeco 77", source: "manual", notes: "sent: route=test by=auto claude=1",
    answers: [{ label: "First name", value: "Jane" }, { label: "Have you shipped React to production?", value: "Yes", by: "claude" }, { label: "Odd", value: "x", by: "somebody" }],
  })).json()).application;
  await page.load();
  page.showView("tracker");
  await clickIn(registry, "rows", { app: String(checkApp?.id) });
  const claudeDrawer = registry.get("drawer").innerHTML;
  check("in the funnel the answer Claude wrote is marked as its own, and counted",
    claudeDrawer.includes('<span>Have you shipped React to production? <em class="byclaude">Claude</em></span><small>Yes</small>')
      && claudeDrawer.includes("1 of them is Claude&#39;s: written for this form from your CV and profile.") && !claudeDrawer.includes("First name <em") && !claudeDrawer.includes("Odd <em"),
    claudeDrawer.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(-300));
  page.onKey(key("Escape"));
  page.showView("search");
  page.setPayload({ jobs: [], counts: {}, profile: { hoursOld: 720 } });
  check("and the right column says it takes both kinds now", side().includes("Nothing in line: it takes each new “Good fit” or “Check” as it comes.") && side().includes("3 sent today"),
    side().replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300));

  await page.openSettings("forms");
  check("the switch shows it is on, and the choices where I left them",
    registry.get("pref-auto").checked === true && registry.get("pref-auto-cards").value === "check" && registry.get("pref-auto-answers").value === "mine");
  registry.get("pref-auto").checked = false;
  registry.get("pref-auto-cards").value = "fit";
  registry.get("pref-auto-answers").value = "mine";
  await page.saveSettings();
  page.closeSettings();
  await pause(1200);
  await page.load();
  page.setPayload({ jobs: [], counts: {}, profile: { hoursOld: 720 } });
  check("switched off: nothing is sent by itself any more, and the page stops saying so",
    (await autoNow()).on === false && page.getVar("autoState").on === false && !side().includes("Sending by itself"), JSON.stringify(await autoNow()));
  await pause(1000);

  /* ---- the other language: one stored setting, and no verdict goes old for it ---- */
  const versionInEnglish = (await (await fetch(`${BASE}/api/criteria/check`)).json()).current;
  check("a language not ours is refused", (await post("/api/settings/preferences", { language: "de" })).status === 400);
  const toRussian = await post("/api/settings/preferences", { language: "ru" });
  check("the language is stored", toRussian.status === 200 && (await toRussian.json()).preferences.language === "ru");
  check("and the criteria version stays: another language makes no verdict old",
    (await (await fetch(`${BASE}/api/criteria/check`)).json()).current === versionInEnglish);
  const htmlRu = await (await fetch(`${BASE}/`)).text();
  check("the page comes in Russian: the markup, the script's words, the hide reasons",
    htmlRu.includes('<html lang="ru">') && htmlRu.includes('<h2 id="settingstitle">Настройки</h2>')
      && htmlRu.includes('const LANG = "ru"') && htmlRu.includes('"Add to funnel":"В воронку"') && !htmlRu.includes("{{"));
  const pageRu = new Function(
    "document", "fetch", "setInterval", "setTimeout", "clearTimeout", "navigator", "location", "window",
    `${htmlRu.match(/<script>([\s\S]*?)<\/script>/)[1]}
     ; return { load, act, setPayload(payload){ lastSearchPayload = payload; searchLoaded = true; currentKey = null; decided.clear(); hideOpen = false; stack = "good"; renderSearch(); } };`,
  )(document, (path, init) => nativeFetch(BASE + path, init), () => 0, () => 0, () => {}, navigator, undefined, window);
  await pageRu.load();
  check("its plurals take Russian's three forms", /^\d+ отклик(а|ов)?, \d+ ответ(а|ов)?$/.test(registry.get("trackertitle").textContent), registry.get("trackertitle").textContent);
  pageRu.setPayload({ jobs: [job("ru", "Rusco", "Senior React Engineer", { verdict: verdict("apply", 86) })], counts: {}, profile: { hoursOld: 720 } });
  await pageRu.act("hide");
  check("the card and the dock are in Russian, a reason's id the same as in English",
    dock().includes(">Скрыть<") && dock().includes(">Подать<") && focus().includes("Подходит · 86")
      && dock().includes('data-reason="не тот стек">не тот стек<') && dock().includes('data-reason="вакансия неактуальна">вакансия неактуальна<'), dock().slice(0, 160));
  check("the server's own words follow it", ((await (await post("/api/verdict/feedback", { key: "nope", expected: "skip" })).json()).error ?? "").includes("нет оценки Claude"));
  writeFileSync(FILL_PLAN, "needs-account");
  let ruRun = (await (await post("/api/apply", { key: leftJob.key })).json()).run;
  for (let waited = 0; waited < 8000 && ruRun.state === "starting"; waited += 200) {
    await pause(200);
    ruRun = (await (await fetch(`${BASE}/api/apply/${ruRun.id}`)).json()).run;
  }
  check("why a posting opened in the browser instead of its form is said in Russian too", ruRun.state === "byhand" && /сначала нужен аккаунт/.test(ruRun.reason ?? ""), JSON.stringify(ruRun.reason));
  check("the tray app is told the language", (await (await fetch(`${BASE}/api/new-count`)).json()).language === "ru");
  const backToEnglish = await post("/api/settings/preferences", { language: "en" });
  check("and back", backToEnglish.status === 200 && (await (await fetch(`${BASE}/`)).text()).includes('<html lang="en">'));

  console.log(`\n${failures === 0 ? "UI TESTS PASSED" : `${failures} UI TEST(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("test harness crashed:", error);
  process.exit(1);
});
