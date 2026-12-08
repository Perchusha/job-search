/**
 * dashboard.ts — local read/write view of the same SQLite file the MCP uses.
 *
 * node:http, no build step. Binds to localhost by default; JOBHUNT_HOST can
 * expose it to the local network when launched by the Windows app.
 *
 * The page is src/dashboard.html; its fonts come from node_modules at
 * /fonts.css. Nothing is fetched off this machine.
 */

import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_STALE_DAYS,
  STATUSES,
  attemptedKeys,
  countAutoSent,
  dismissJob,
  findPostings,
  getStats,
  getVerdict,
  insertApplication,
  listApplications,
  listDismissed,
  listDismissedKeys,
  closeCutOffRuns,
  listOpenAttempts,
  recordAttempt,
  lastFetch,
  postingsVersion,
  getMeta,
  setMeta,
  resolveDbPath,
  undismissJob,
  undismissKey,
  recordDecision,
  saveFeedback,
  deleteRuleOverride,
  listRuleOverrides,
  saveRuleOverride,
  deleteForget,
  deleteFormAnswer,
  listForget,
  listFormAnswers,
  listPostingQueries,
  loadPostings,
  postingCounts,
  saveForget,
  updateStatus,
  listPostingPlaces,
  postingSources,
  type Status,
} from "./db.ts";
import { autoRuns, fillBusy, fillable, getFill, openFills, startAuto, startFill } from "./apply-runner.ts";
import { payVsFloor } from "./boards-pl.ts";
import { knownAnswers, learnAnswers, type FormControl, type TypedAnswer } from "./form-answers.ts";
import { draftAnswers, readQuestions } from "./form-drafts.ts";
import { catalog, language, reasonWords, t } from "./i18n.ts";
import { jobKey } from "./jobkey.ts";
import { inDateWindow, presentJob, searchStored } from "./pipeline.ts";
import { evalStatus, startEval } from "./verdict-eval.ts";
import { currentRefresh, describe, refreshDue, refreshing } from "./refresh.ts";
import type { Job, SourceName } from "./sources.ts";
import { SCREEN_RULES, companyHiddenByHand, companyKey, hideKey, ruleOf, sameCompany, screenAll } from "./screening.ts";
import { storedContext } from "./screen-context.ts";
import { OFFICE_OK, SALARY, SEARCH_DEFAULTS, TARGET_QUERIES, WATCHLIST, fitGateReason, fitTier } from "./profile.ts";
import { PER_PASS_SOURCES } from "./sources.ts";
import {
  defaultPreferences,
  derivedFloors,
  loadPreferences,
  preferences,
  preferencesRevision,
  savePreferences,
} from "./preferences.ts";
import {
  autoRunsToday,
  softRunsToday,
  claudeSettings,
  defaultClaudeSettings,
  dropQueued,
  noteStop,
  openSession,
  queueShown,
  requestVerdict,
  saveClaudeSettings,
  SessionGone,
  verdictPending,
  verdictStatus,
  verdictViews,
  criteriaHistory,
  restoreCriteria,
  verdictSeconds,
  type VerdictView,
} from "./verdict.ts";

const PORT = Number(process.env["JOBHUNT_PORT"] ?? 4321);
const HOST = process.env["JOBHUNT_HOST"]?.trim() || "127.0.0.1";
const MAX_BODY_BYTES = 64 * 1024;

type SearchResult = ReturnType<typeof searchStored>;

/**
 * The ranked feed, built from the postings table (src/refresh.ts keeps it
 * filled) rather than from the boards. Rebuilt only when a board refresh has
 * finished since — in this process or the scheduled `npm run refresh` — so a
 * search costs a few milliseconds and a restart costs nothing.
 *
 * One entry per set of boards (the source pills), holding the whole ranked
 * month, hidden jobs included: /api/search cuts the date window and drops the
 * hidden ones per request, so neither a date chip nor "Hide" asks a board.
 */
const feeds = new Map<string, { version: string; result: SearchResult }>();

/** Not sliced: hidden jobs are dropped per request, the page limit applies after. */
const FEED_LIMIT = 10_000;

function storedFeed(sources: readonly SourceName[]): SearchResult {
  // "My terms" change eligibility (the offices), the pay floor and the
  // Polish rule: a save rebuilds the feed as a refresh does.
  const version = `${postingsVersion()}:${preferencesRevision()}`;
  const key = [...sources].sort().join(",");
  const cached = feeds.get(key);
  if (cached && cached.version === version) return cached.result;
  // Tier 2 too: the postings the stack filter cannot place, for the soft lane (feedView).
  const result = searchStored({ excludeUrls: [], limit: FEED_LIMIT, sources: [...sources], maxFitTier: SOFT_TIER });
  feeds.set(key, { version, result });
  return result;
}

/**
 * Waits for a board's first fill: a search must not show Himalayas alone just
 * because Indeed's first pass is a second slower. Once a board has been
 * fetched (or has failed) its stored data is used and refreshes run behind.
 */
async function ensureStored(sources: readonly SourceName[]): Promise<void> {
  const unfilled = () =>
    sources.filter((source) => {
      const state = lastFetch(source);
      return state.lastSuccessAt === null && state.lastError === null;
    });
  if (unfilled().length === 0) return;
  await (currentRefresh() ?? refreshDue({ sources: unfilled() }));
}

function freshness(sources: readonly SourceName[]) {
  return {
    refreshing: refreshing(),
    sources: Object.fromEntries(
      sources.map((source) => {
        const state = lastFetch(source);
        return [source, { lastSuccessAt: state.lastSuccessAt, lastError: state.lastError }];
      }),
    ),
  };
}

/** When the Search tab was last opened; postings first seen after it are "new". */
const LAST_VISIT = "last_visit_at";

/**
 * Read once at boot rather than per request. A missing file means a broken
 * install, and failing here says so plainly instead of serving an unstyled page.
 */
const localRequire = createRequire(import.meta.url);

const FONT_FILES = new Map<string, Buffer>();

function loadFontPackageCss(
  packageName: string,
  packagedFamily: string,
  publicFamily: string,
): string {
  const cssPath = localRequire.resolve(`${packageName}/index.css`);
  const css = readFileSync(cssPath, "utf8");
  for (const match of css.matchAll(/url\(\.\/files\/([^)]+)\)/g)) {
    const filename = match[1];
    if (!filename || FONT_FILES.has(filename)) continue;
    FONT_FILES.set(filename, readFileSync(join(dirname(cssPath), "files", filename)));
  }
  return css
    .replaceAll(packagedFamily, publicFamily)
    .replaceAll("./files/", "/fonts/");
}

// Onest for the text, Unbounded for the few display lines; both carry Cyrillic.
const FONT_CSS = [
  loadFontPackageCss("@fontsource-variable/onest", "Onest Variable", "Onest"),
  loadFontPackageCss("@fontsource-variable/unbounded", "Unbounded Variable", "Unbounded"),
].join("\n");

/*
 * The page: src/dashboard.html, plain HTML with its CSS and script inline.
 * It used to be a template literal right here, where a stray backtick or an
 * unescaped backslash blanked the whole page and tsc said nothing.
 */
const PAGE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "dashboard.html"), "utf8");

/** A translated text in the markup, where it may stand inside an attribute. */
function attribute(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);
}

/**
 * The header's avatar, read once like the page: src/assets/avatar.jpg, your own
 * picture (192 px, kept out of git), or the neutral avatar.svg without one.
 */
const ASSETS = join(dirname(fileURLToPath(import.meta.url)), "assets");
const AVATAR = existsSync(join(ASSETS, "avatar.jpg"))
  ? { body: readFileSync(join(ASSETS, "avatar.jpg")), type: "image/jpeg" }
  : { body: readFileSync(join(ASSETS, "avatar.svg")), type: "image/svg+xml" };

/* ------------------------------------------------------------------ */
/* Server                                                             */
/* ------------------------------------------------------------------ */

/**
 * The pay Claude read in a posting's text, for a job whose board published
 * none — LinkedIn and Indeed never do. The floor flag, the card's "Pay range"
 * and apply-batch's --pay then see it: Bold and Scalo,
 * the two low-pay applications that went out unnoticed, were Indeed copies
 * the floor check could not see. Added when shown, after the ranking (a flag,
 * never a demotion); the board's own pay always wins.
 */
function withTextPay<T extends Job>(job: T, key: string, views: Map<string, VerdictView>): T {
  if (job.pay?.length) return job;
  const view = views.get(key);
  if (!view || view.pay.length === 0) return job;
  return { ...job, pay: view.pay, salary: job.salary ?? (view.salary || null) };
}

/**
 * The soft lane. Fit tier 2 is "nothing recognised either way": on LinkedIn,
 * nofluffjobs and justjoin.it, which store no text, every title that names no
 * stack — "Senior Software Engineer" at Asana, "Staff Software Engineer" at
 * ActiveCampaign. 134 LinkedIn rows sat there unread on 2026-10-24, and 4 of
 * the 97 applications had such titles. Claude reads them in the background
 * (verdict.ts queueShown, its own share of the cap) and they show only when it
 * says apply or maybe. Only engineering titles, open to Poland for sure, that
 * no rule removes: a city's office role or a "Content Marketing" title is not
 * worth a read.
 */
const SOFT_TIER = 2;
const SOFT_TITLE = /(?<![a-z])(?:engineer|developer|programista|in[zż]ynier)/i;

function softWorthy(job: { title: string; eligibility: { level: string } }): boolean {
  return SOFT_TITLE.test(job.title) && job.eligibility.level === "high";
}

/** A row the Search tab shows by default: not hidden, not applied to, not a rule hit. */
function isShown(row: { job: { dismissed?: boolean }; bucket: string }): boolean {
  return !row.job.dismissed && (row.bucket === "apply" || row.bucket === "check" || row.bucket === "needs-you");
}

/**
 * One page of the stored feed as the Search tab shows it: cut to the date
 * window, without hidden jobs (unless asked), with my screening rules applied
 * against the funnel and the hidden list as they are right now.
 */
function feedView(
  sources: readonly SourceName[],
  hoursOld: number | undefined,
  includeDismissed: boolean,
  options: { rulesOff?: string[] } = {},
) {
  const result = storedFeed(sources);

  // Narrower windows are cut from the stored month before the page limit, so
  // fresh jobs are ranked against each other, as a dedicated search would.
  // Postings with no date stay; the page decides about those.
  // A posting whose form waits for me ("Needs you") stays on the page whatever the date chip says:
  // its card is where I finish it, and a week-old window must not take the card from under an open form.
  const waitingKeys = new Set(listOpenAttempts().map((attempt) => attempt.job_key));
  const waits = (job: Job) => waitingKeys.size > 0 && [jobKey(job.url), ...(job.aliasKeys ?? [])].some((key) => waitingKeys.has(key));
  const inWindow = result.jobs.filter((job) => inDateWindow(job, hoursOld ?? SEARCH_DEFAULTS.hoursOld) || waits(job));

  // Read on every request, so dismissals written by the MCP or funnel.mjs
  // while the page is open apply at once.
  const dismissedKeys = new Set(listDismissedKeys());
  // A hide on a copy dedupe folded into this job counts for it too.
  const keyed = inWindow.map((job) => ({
    job,
    key: jobKey(job.url),
    hidden: [jobKey(job.url), ...(job.aliasKeys ?? [])].some((key) => dismissedKeys.has(key)),
  }));
  const kept = includeDismissed ? keyed : keyed.filter(({ hidden }) => !hidden);

  // Rule hits stay in the payload with their reason; the page keeps them
  // behind the "Hidden by rules" toggle.
  const context = storedContext({ rulesOff: options.rulesOff });
  const views = verdictViews();
  const screened = screenAll(
    kept.map(({ job, key, hidden }) => ({ ...withTextPay(job, key, views), key, dismissed: hidden })),
    context,
  );
  // The budget counts only the cards the tab shows by default (apply, check,
  // needs-you). Rule hits and jobs already applied to or hidden ride along
  // outside it, for the toggles: inside it they took 87 of the 200 places, and
  // the cards below the cut were neither shown nor judged by Claude. Claude's
  // skips ride along too: the page folds them into "Skipped by Claude", and on
  // 2026-10-30 they held 163 of the 200 places, the 5 maybes below the cut
  // shown nowhere.
  let shownCount = 0;
  const soft: typeof screened = [];
  const page = screened.filter((row) => {
    if (fitTier(row.job) <= SEARCH_DEFAULTS.maxFitTier) {
      // What waits for me rides along too: below the cut its card would be nowhere, with its form unsent.
      if (!isShown(row) || views.get(row.job.key)?.verdict === "skip" || waits(row.job)) return true;
      return shownCount++ < SEARCH_DEFAULTS.limit;
    }
    // The soft lane: never on the page as a rule hit or without a verdict.
    if (!isShown(row) || !softWorthy(row.job)) return false;
    soft.push(row);
    const verdict = views.get(row.job.key)?.verdict;
    if (verdict !== "apply" && verdict !== "maybe") return false;
    row.flags.push(t("no stack in the title: Claude read the text and says it fits"));
    return true;
  });
  const hiddenByRules: Record<string, number> = {};
  const levelCounts: Record<string, number> = {};
  for (const row of page) {
    if (row.bucket === "dismiss") hiddenByRules[row.reason] = (hiddenByRules[row.reason] ?? 0) + 1;
    levelCounts[row.job.eligibility.level] = (levelCounts[row.job.eligibility.level] ?? 0) + 1;
  }
  return {
    result,
    page,
    soft,
    hiddenByRules,
    levelCounts,
    dismissedCount: dismissedKeys.size,
    hiddenForDismissed: keyed.length - kept.length,
  };
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
      if (body.length > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        request.destroy();
      }
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

/*
 * There is no login (a single-user tool on a trusted network), so the browser
 * is the thing to guard against: any web page you visit can send requests to
 * localhost. Measured before this: a cross-site POST with a text/plain body
 * wrote a dismissal and changed an application's status. Three checks:
 *
 *   - Host must be this machine (localhost, a private LAN address, its own
 *     name). A DNS-rebinding page arrives with its own domain as Host.
 *   - Writes must be application/json. A cross-site page can only send JSON
 *     after a CORS preflight, which this server never approves.
 *   - Writes that carry an Origin must come from this same host.
 *
 * Phones on the Wi-Fi (Job Hunt.bat binds 0.0.0.0) keep working: their Host is
 * the LAN address and their page is served from it.
 */
const PRIVATE_HOST = /^(localhost|127(?:\.\d+){3}|\[?::1\]?|10(?:\.\d+){3}|192\.168(?:\.\d+){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d+){2})$/i;
const MACHINE_NAMES = new Set([hostname().toLowerCase(), `${hostname().toLowerCase()}.local`]);

function hostAllowed(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.replace(/:\d+$/, "").toLowerCase();
  return PRIVATE_HOST.test(name) || MACHINE_NAMES.has(name);
}

function writeRejection(request: IncomingMessage): string | null {
  if (request.method === "GET" || request.method === "HEAD") return null;
  const type = String(request.headers["content-type"] ?? "").toLowerCase();
  if (!type.startsWith("application/json")) return "writes must be application/json";
  const origin = request.headers.origin;
  if (origin) {
    let originHost = "";
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return "bad Origin";
    }
    if (originHost !== String(request.headers.host ?? "").toLowerCase()) return "cross-origin write refused";
  }
  return null;
}

/** A request from this machine, not from a phone on the Wi-Fi: for things that open windows here. */
function fromThisComputer(request: IncomingMessage): boolean {
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress ?? "");
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? HOST}`);
  const path = url.pathname;

  if (!hostAllowed(request.headers.host)) {
    sendJson(response, 403, { error: "unexpected Host header" });
    return;
  }
  const rejection = writeRejection(request);
  if (rejection) {
    sendJson(response, rejection.startsWith("writes") ? 415 : 403, { error: rejection });
    return;
  }

  try {
    if (request.method === "GET" && (path === "/" || path === "/index.html")) {
      // STATUSES is injected so the dropdown can never drift from the DB vocabulary.
      // All of them: the page's own header comment names the placeholders too.
      const html = PAGE.replace(/\{\{(.+?)\}\}/g, (_, text: string) => attribute(t(text)))
        .replaceAll("__LANG__", language())
        .replaceAll("__CATALOG__", () => JSON.stringify(catalog()))
        .replaceAll("__REASON_WORDS__", () => JSON.stringify(reasonWords()))
        .replaceAll("__STATUSES__", JSON.stringify(STATUSES))
        .replaceAll("__SOURCES__", JSON.stringify(SEARCH_DEFAULTS.sources));
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      response.end(html);
      return;
    }

    if (request.method === "GET" && path === "/avatar.jpg") {
      response.writeHead(200, {
        "Content-Type": AVATAR.type,
        "Content-Length": AVATAR.body.length,
        "Cache-Control": "public, max-age=86400",
      });
      response.end(AVATAR.body);
      return;
    }

    if (request.method === "GET" && path === "/fonts.css") {
      response.writeHead(200, {
        "Content-Type": "text/css; charset=utf-8",
        "Content-Length": Buffer.byteLength(FONT_CSS),
        "Cache-Control": "public, max-age=86400",
      });
      response.end(FONT_CSS);
      return;
    }

    if (request.method === "GET" && path.startsWith("/fonts/")) {
      const font = FONT_FILES.get(decodeURIComponent(path.slice("/fonts/".length)));
      if (font) {
        response.writeHead(200, {
          "Content-Type": "font/woff2",
          "Content-Length": font.length,
          "Cache-Control": "public, max-age=31536000, immutable",
        });
        response.end(font);
        return;
      }
    }

    if (request.method === "GET" && path === "/api/stats") {
      const staleDays = Number(url.searchParams.get("staleDays") ?? DEFAULT_STALE_DAYS);
      const stats = getStats({
        staleDays: Number.isFinite(staleDays) && staleDays > 0 ? staleDays : DEFAULT_STALE_DAYS,
      });
      sendJson(response, 200, { ...stats, dbPath: resolveDbPath() });
      return;
    }

    /*
     * New postings since the Search tab was last opened, counted the way the
     * tab shows them (default boards, month window, minus hidden, applied and
     * rule hits). Polled with the stats, for the "(N)" in the page title.
     * Never fetches: it only reads what the background refresh stored.
     */
    // `?since=<iso>` counts from another moment instead — the desktop app asks
    // "since my last notification" and "in the last 24 hours". `top` names the
    // first few, best-ranked first, for the notification text.
    if (request.method === "GET" && path === "/api/new-count") {
      const sinceParam = url.searchParams.get("since");
      const since =
        sinceParam && !Number.isNaN(Date.parse(sinceParam))
          ? new Date(sinceParam).toISOString()
          : getMeta(LAST_VISIT);
      // Claude's "skip" is hidden on the page, so it is not news either; a
      // posting Claude liked goes first in `top`, marked. `pending`: how many
      // of them Claude is about to judge, and since when — the tray app waits
      // for those before it says "N new", so a skip is not announced first.
      const sources = [...SEARCH_DEFAULTS.sources];
      const stored = sources.some((source) => lastFetch(source).lastSuccessAt !== null);
      const verdicts = verdictViews();
      const rank: Record<string, number> = { apply: 0, maybe: 1 };
      const verdictRank = (key: string) => rank[verdicts.get(key)?.verdict ?? ""] ?? 2;
      const fresh =
        since === null || !stored
          ? []
          : feedView(sources, undefined, false).page.filter(
              (row) =>
                isShown(row) &&
                (row.job.firstSeenAt ?? "") > since &&
                verdicts.get(row.job.key)?.verdict !== "skip",
            );
      const mark = { apply: "✓ ", maybe: "? " } as Record<string, string>;
      const pending = fresh.filter(
        ({ job }) => !verdicts.has(job.key) && verdictPending(job.key, job.firstSeenAt ?? null),
      );
      sendJson(response, 200, {
        // For the tray app, which has no page to be told by.
        language: language(),
        count: fresh.length,
        pending: pending.length,
        pendingSince: pending.map(({ job }) => job.firstSeenAt ?? "").sort()[0] || null,
        since,
        top: [...fresh]
          .sort(
            (a, b) =>
              verdictRank(a.job.key) - verdictRank(b.job.key) ||
              (verdicts.get(b.job.key)?.score ?? 0) - (verdicts.get(a.job.key)?.score ?? 0),
          )
          .slice(0, 3)
          .map(({ job }) => `${mark[verdicts.get(job.key)?.verdict ?? ""] ?? ""}${job.company} — ${job.title}`),
        refreshing: refreshing(),
      });
      return;
    }

    /*
     * Claude's verdict on one card (src/verdict.ts): queued now, answered in
     * ~10–20 s; the page polls GET /api/verdicts for it. The job is looked up
     * in the stored feed the card came from, then among all stored postings.
     */
    if (request.method === "POST" && path === "/api/verdict") {
      const body = JSON.parse((await readBody(request)) || "{}") as Record<string, unknown>;
      const key = typeof body["key"] === "string" ? body["key"] : "";
      const shown = storedFeed(SEARCH_DEFAULTS.sources).jobs.find((candidate) => jobKey(candidate.url) === key);
      const copies = [...(shown ? [shown] : []), ...findPostings(key)];
      if (copies.length === 0) {
        sendJson(response, 404, { error: "no such job in the stored postings" });
        return;
      }
      requestVerdict(key, copies, "manual");
      sendJson(response, 202, { status: verdictStatus() });
      return;
    }

    // Verdicts made after `since`, and what the queue is doing. `now` is the
    // next call's `since`; it is taken before the read so nothing falls between.
    if (request.method === "GET" && path === "/api/verdicts") {
      const now = new Date().toISOString();
      const sinceParam = url.searchParams.get("since");
      const since =
        sinceParam && !Number.isNaN(Date.parse(sinceParam)) ? new Date(sinceParam).toISOString() : undefined;
      sendJson(response, 200, {
        verdicts: Object.fromEntries(verdictViews(since)),
        status: verdictStatus(),
        now,
      });
      return;
    }

    // Settings → Claude: what the verdict queue runs with, and how much of today's cap is used.
    if (request.method === "GET" && path === "/api/settings") {
      sendJson(response, 200, {
        claude: { ...claudeSettings(), runsToday: autoRunsToday(), softToday: softRunsToday(), defaults: defaultClaudeSettings() },
        criteria: criteriaState(),
        preferences: preferencesState(),
      });
      return;
    }

    // Settings → Rules: each rule with what it hides now, my "Rule was wrong" cards, the fit gate.
    if (request.method === "GET" && path === "/api/rules") {
      sendJson(response, 200, rulesState());
      return;
    }

    // Settings → Search: the queries and what each brings, the boards, the way from stored to shown. Read only.
    if (request.method === "GET" && path === "/api/search-setup") {
      sendJson(response, 200, searchSetup());
      return;
    }

    // Settings → Companies & memory: the blocked companies, the hides that hide copies, the forgotten, the company boards.
    if (request.method === "GET" && path === "/api/memory") {
      sendJson(response, 200, memoryState());
      return;
    }

    /*
     * "Restore" a blocked company / "forget" a hide (POST), or take that back
     * (DELETE). The hides themselves stay: only what they teach changes.
     */
    if ((request.method === "POST" || request.method === "DELETE") && path === "/api/memory/forget") {
      const body = JSON.parse((await readBody(request)) || "{}") as Record<string, unknown>;
      const kind = body["kind"];
      const key = typeof body["key"] === "string" ? body["key"].trim() : "";
      if ((kind !== "company" && kind !== "hide") || !key) {
        sendJson(response, 400, { error: 'kind ("company" or "hide") and key are required' });
        return;
      }
      if (request.method === "DELETE") {
        sendJson(response, 200, { removed: deleteForget(kind, key) });
        return;
      }
      const label = typeof body["label"] === "string" ? body["label"].slice(0, 200) : null;
      saveForget({ kind, key, label });
      queueVerdicts();
      sendJson(response, 200, { saved: true });
      return;
    }

    /*
     * "Rule was wrong" on a card a rule hid: no hiding rule applies to it
     * again (screening.ts `freed`), so it goes to the stacks and Claude's
     * queue. DELETE gives the rules it back. Both are kept in decisions too,
     * against the rule — the misfires are the rules' labels.
     */
    if ((request.method === "POST" || request.method === "DELETE") && path === "/api/rules/override") {
      const body = JSON.parse((await readBody(request)) || "{}") as Record<string, unknown>;
      const text = (value: unknown): string | null =>
        typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
      const key = text(body["key"]);
      if (!key) {
        sendJson(response, 400, { error: "key is required" });
        return;
      }
      if (request.method === "DELETE") {
        const removed = deleteRuleOverride(key);
        if (removed) decide(key, "rule-restore", null);
        sendJson(response, 200, { removed });
        return;
      }
      const reason = text(body["reason"]);
      if (!reason) {
        sendJson(response, 400, { error: "reason is required: the rule that was wrong" });
        return;
      }
      const stored = storedFeed(SEARCH_DEFAULTS.sources).jobs.find(
        (job) => jobKey(job.url) === key || (job.aliasKeys ?? []).includes(key),
      );
      saveRuleOverride({ job_key: key, reason, title: stored?.title ?? text(body["title"]), company: stored?.company ?? text(body["company"]) });
      decide(key, "rule-wrong", reason);
      let screen = null;
      if (stored) {
        // Freed, it meets no hiding rule and no in-pass duplicate: judged alone, it is what the feed will say.
        const [row] = screenAll([{ ...withTextPay(stored, key, verdictViews()), key }], storedContext());
        if (row) screen = { bucket: row.bucket, reason: row.reason, flags: row.flags };
      }
      queueVerdicts();
      sendJson(response, 200, { screen });
      return;
    }

    /*
     * Settings → "My terms": the pay floor, the offices that are fine, my
     * Polish. The rules use them from the next request; the criteria get them
     * as their last section, so the verdicts go stale and are redone as
     * "After a criteria edit" says. The language too (src/i18n.ts), which
     * changes no verdict: the page reloads in it, and Claude writes in it.
     */
    if (request.method === "POST" && path === "/api/settings/preferences") {
      const body = JSON.parse((await readBody(request)) || "{}") as Record<string, unknown>;
      try {
        // Settings → Rules save here too: only the rules SCREEN_RULES knows can be off.
        const off = body["rulesOff"];
        if (Array.isArray(off) && !off.every((id) => SCREEN_RULES.some((rule) => rule.id === id))) {
          throw new Error(`rulesOff names a rule that does not exist: ${off.filter((id) => !SCREEN_RULES.some((rule) => rule.id === id)).join(", ")}`);
        }
        savePreferences(body);
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      queueVerdicts();
      // "Send by itself" switched on or off: the queue is right at once, not at the next minute.
      autoTick();
      sendJson(response, 200, { preferences: preferencesState(), criteria: criteriaState() });
      return;
    }

    /*
     * Settings → Claude → "Criteria history": put an older text of
     * src/verdict-criteria.md back. A file in this repo, so this computer only.
     */
    if (request.method === "POST" && path === "/api/criteria/restore") {
      if (!fromThisComputer(request)) {
        sendJson(response, 403, { error: "criteria are restored only from this computer" });
        return;
      }
      const body = JSON.parse((await readBody(request)) || "{}") as Record<string, unknown>;
      try {
        restoreCriteria(String(body["version"] ?? ""));
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      queueVerdicts();
      sendJson(response, 200, { criteria: criteriaState() });
      return;
    }

    if (request.method === "POST" && path === "/api/settings/claude") {
      const body = JSON.parse((await readBody(request)) || "{}") as Record<string, unknown>;
      let saved;
      try {
        saved = saveClaudeSettings(body);
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      // Switched on, or the cap raised: take what is waiting now, not at the next tick.
      queueVerdicts();
      sendJson(response, 200, {
        claude: { ...saved, runsToday: autoRunsToday(), softToday: softRunsToday(), defaults: defaultClaudeSettings() },
        criteria: criteriaState(),
      });
      return;
    }

    /*
     * "Judge the rest now": every card the Search tab shows that has no
     * verdict under the current criteria, queued as asked by hand — past the
     * daily cap, which is for the background, not for me.
     */
    if (request.method === "POST" && path === "/api/verdicts/queue") {
      const verdicts = verdictViews();
      const waiting = shownJobs().filter(({ job }) => {
        const verdict = verdicts.get(job.key);
        return !verdict || verdict.stale;
      });
      for (const { job } of waiting) requestVerdict(job.key, [job, ...findPostings(job.key)], "manual");
      sendJson(response, 202, { queued: waiting.length, status: verdictStatus() });
      return;
    }

    /*
     * "Discuss with Claude": the verdict's own session, opened in Claude Desktop
     * (or a console running `claude --resume`). On this computer only — that
     * is where the window opens.
     */
    /*
     * "Right" / "Wrong" on a card: what its verdict should have been. Kept as
     * the label the criteria are checked against (src/verdict-eval.ts).
     */
    if (request.method === "POST" && path === "/api/verdict/feedback") {
      const body = JSON.parse((await readBody(request)) || "{}") as Record<string, unknown>;
      const key = typeof body["key"] === "string" ? body["key"] : "";
      const expected = String(body["expected"] ?? "");
      const verdict = getVerdict(key);
      if (!verdict) {
        sendJson(response, 404, { error: t("this posting has no verdict from Claude") });
        return;
      }
      if (!["apply", "maybe", "skip"].includes(expected)) {
        sendJson(response, 400, { error: "expected must be apply, maybe or skip" });
        return;
      }
      saveFeedback({ job_key: key, expected, verdict: verdict.verdict, score: verdict.score, criteria: verdict.criteria });
      decide(key, "feedback", expected);
      sendJson(response, 200, { verdict: verdictViews().get(key) ?? null });
      return;
    }

    /*
     * Settings → Claude → "Check against known answers": the current criteria on the
     * postings whose right answer is known (or on the borderline verdicts),
     * in the background; GET says how far it got and what the last run found.
     * It spends the plan like the verdicts do, so this computer only.
     */
    if (path === "/api/criteria/check") {
      if (request.method === "POST") {
        if (!fromThisComputer(request)) {
          sendJson(response, 403, { error: "a check starts only from this computer" });
          return;
        }
        const body = JSON.parse((await readBody(request)) || "{}") as Record<string, unknown>;
        const set = body["set"] === "borderline" ? "borderline" : "labels";
        sendJson(response, 202, { ...startEval(set), status: evalStatus() });
        return;
      }
      if (request.method === "GET") {
        sendJson(response, 200, evalStatus());
        return;
      }
    }

    if (request.method === "POST" && path === "/api/verdict/open") {
      if (!fromThisComputer(request)) {
        sendJson(response, 403, { error: t("Claude opens only on this computer") });
        return;
      }
      const body = JSON.parse((await readBody(request)) || "{}") as Record<string, unknown>;
      const row = getVerdict(typeof body["key"] === "string" ? body["key"] : "");
      if (!row?.session_id) {
        sendJson(response, 404, { error: t("this posting has no verdict from Claude") });
        return;
      }
      try {
        sendJson(response, 200, { opened: await openSession(row.session_id) });
      } catch (error) {
        sendJson(response, error instanceof SessionGone ? 410 : 500, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    // apply.mjs reports every outcome short of "applied"; the page, a "No" to "Was it sent?".
    if (request.method === "POST" && path === "/api/attempts") {
      const body = JSON.parse((await readBody(request)) || "{}") as Record<string, unknown>;
      const text = (value: unknown): string | null =>
        typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
      const attemptUrl = text(body["url"]);
      const result = text(body["result"]);
      if (!attemptUrl || !result) {
        sendJson(response, 400, { error: "url and result are required" });
        return;
      }
      recordAttempt({
        url: attemptUrl,
        applyUrl: text(body["applyUrl"]),
        company: text(body["company"]),
        title: text(body["title"]),
        result,
        detail: text(body["detail"]),
        screenshot: text(body["screenshot"]),
        by: body["by"] === "me" || body["by"] === "auto" ? body["by"] : null,
      });
      sendJson(response, 201, { ok: true });
      return;
    }

    // What waits for me: the "Needs you" stack of the Search tab, and what each of its cards says of its form.
    // `fill`: "Apply" can open this form in a window here (POST /api/apply needs the stored posting to fill from);
    // the page asks it for a card the feed no longer holds.
    if (request.method === "GET" && path === "/api/attempts") {
      const fillHere = preferences().fillForms && process.env["JOBHUNT_FILL"] !== "0" && fromThisComputer(request);
      sendJson(response, 200, {
        attempts: listOpenAttempts().map((attempt) => ({
          ...attempt,
          missing: missingOf(attempt.missing),
          fill: fillHere && fillable(attempt.url) && findPostings(attempt.job_key).length > 0,
        })),
      });
      return;
    }

    /*
     * "Apply" on a card: the employer's form in a Chrome window, filled with
     * what is known and left for me to send (src/apply-runner.ts). Only from
     * this machine: the window opens here. The page asks for this only where
     * the search said `fill`; anything the window cannot take ends as the
     * posting opened in the default browser, and the run says why.
     */
    if (request.method === "POST" && path === "/api/apply") {
      if (!fromThisComputer(request)) {
        sendJson(response, 403, { error: "a form opens only on this computer" });
        return;
      }
      const body = JSON.parse((await readBody(request)) || "{}") as Record<string, unknown>;
      const key = typeof body["key"] === "string" ? body["key"] : "";
      // The card as the feed shows it, else any stored copy: a card stays on a page longer than in the feed.
      const stored = storedFeed(SEARCH_DEFAULTS.sources).jobs.find((candidate) => jobKey(candidate.url) === key) ?? findPostings(key)[0];
      if (!stored) {
        sendJson(response, 404, { error: "no such job in the stored postings" });
        return;
      }
      sendJson(response, 202, { run: startFill(key, withTextPay(stored, key, verdictViews()), `http://127.0.0.1:${PORT}`) });
      return;
    }

    // The forms open in their windows right now, and the one being sent unattended: a page loaded
    // meanwhile follows them again. `auto`: where "send by itself" stands.
    if (request.method === "GET" && path === "/api/apply") {
      sendJson(response, 200, { runs: openFills(), auto: autoStatus() });
      return;
    }

    const fillMatch = path.match(/^\/api\/apply\/([0-9a-f-]{36})$/);
    if (request.method === "GET" && fillMatch) {
      const run = getFill(fillMatch[1] as string);
      if (!run) {
        sendJson(response, 404, { error: "no such run" });
        return;
      }
      sendJson(response, 200, { run });
      return;
    }

    /*
     * Asked by scripts/apply.mjs --hold while a form is open. `known`: the
     * answers I gave to these questions on earlier forms. `drafts`: Claude's
     * drafts for the open questions still empty (~10–30 s); with `unread`
     * ("facts" or "all") they are for an unattended run, which sends them with
     * nobody reading (src/form-drafts.ts says what changes). `typed`: what I
     * wrote by hand on the form I just sent, kept for the next one
     * (src/form-answers.ts decides what is kept and how it comes back).
     */
    if (request.method === "POST" && (path === "/api/answers/known" || path === "/api/answers/typed" || path === "/api/apply/drafts")) {
      if (!fromThisComputer(request)) {
        sendJson(response, 403, { error: "forms are filled only on this computer" });
        return;
      }
      const body = JSON.parse((await readBody(request)) || "{}") as Record<string, unknown>;
      const company = typeof body["company"] === "string" ? body["company"].trim().slice(0, 200) : "";
      const key = typeof body["key"] === "string" ? body["key"].slice(0, 500) : "";
      const controls = (value: unknown): FormControl[] | null => {
        if (!Array.isArray(value) || value.length > 200) return null;
        const out: FormControl[] = [];
        for (const item of value as Array<Record<string, unknown> | null>) {
          if (typeof item?.["label"] !== "string" || item["label"].length > 400) return null;
          const options = Array.isArray(item["options"]) ? (item["options"] as unknown[]).filter((o): o is string => typeof o === "string").slice(0, 400) : [];
          out.push({
            label: item["label"],
            question: typeof item["question"] === "string" ? item["question"].slice(0, 1200) : undefined,
            type: typeof item["type"] === "string" ? item["type"].slice(0, 40) : undefined,
            options,
            ...(typeof item["answer"] === "string" ? { answer: item["answer"].slice(0, 5000) } : {}),
          } as FormControl);
        }
        return out;
      };
      if (path === "/api/answers/known") {
        const asked = controls(body["controls"]);
        if (!asked) {
          sendJson(response, 400, { error: "controls must be a list of {label, type, options}" });
          return;
        }
        sendJson(response, 200, { answers: knownAnswers(asked, company) });
        return;
      }
      if (path === "/api/answers/typed") {
        const typed = controls(body["typed"]);
        if (!typed || !typed.every((one) => typeof (one as TypedAnswer).answer === "string")) {
          sendJson(response, 400, { error: "typed must be a list of {label, answer, type, options}" });
          return;
        }
        sendJson(response, 200, learnAnswers(typed as TypedAnswer[], { company: company || null, jobKey: key || null }));
        return;
      }
      const questions = readQuestions(body["questions"]);
      if (!questions) {
        sendJson(response, 400, { error: "questions must be a list of {label, question, options}" });
        return;
      }
      const shown = storedFeed(SEARCH_DEFAULTS.sources).jobs.find((candidate) => jobKey(candidate.url) === key);
      const copies = [...(shown ? [shown] : []), ...(key ? findPostings(key) : [])];
      const title = typeof body["title"] === "string" ? body["title"].trim().slice(0, 300) : "";
      const unread = body["unread"] === "facts" || body["unread"] === "all" ? body["unread"] : "";
      try {
        const answers = await draftAnswers(key || `${company}/${title}`, { company: company || copies[0]?.company || "?", title: title || copies[0]?.title || "?" }, copies, questions, unread);
        sendJson(response, 200, { answers });
      } catch (error) {
        // The plan's limit, a lost login: the verdicts wait it out, and so does "send by itself".
        noteStop(error);
        sendJson(response, 502, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    // Settings → Forms: the answers kept from my forms, and one taken out again.
    if (path === "/api/answers") {
      if (request.method === "GET") {
        sendJson(response, 200, { answers: listFormAnswers() });
        return;
      }
      if (request.method === "DELETE") {
        const body = JSON.parse((await readBody(request)) || "{}") as Record<string, unknown>;
        const removed = deleteFormAnswer(Number(body["id"]));
        sendJson(response, removed ? 200 : 404, removed ? { ok: true } : { error: "no such answer" });
        return;
      }
    }

    // The Search tab was opened: what is there now is no longer "new".
    if (request.method === "POST" && path === "/api/visit") {
      const previous = getMeta(LAST_VISIT);
      setMeta(LAST_VISIT, new Date().toISOString());
      sendJson(response, 200, { previous });
      return;
    }

    if (request.method === "GET" && path === "/api/applications") {
      const statusParam = url.searchParams.get("status");
      const staleDays = Number(url.searchParams.get("staleDays") ?? DEFAULT_STALE_DAYS);
      const status =
        statusParam && (STATUSES as readonly string[]).includes(statusParam)
          ? (statusParam as Status)
          : undefined;

      sendJson(response, 200, {
        applications: listApplications({
          status,
          staleDays: Number.isFinite(staleDays) && staleDays > 0 ? staleDays : DEFAULT_STALE_DAYS,
        }),
      });
      return;
    }

    /**
     * Search runs SERVER-SIDE on purpose: some feeds send no CORS headers, and
     * this reuses the same rate-limit-safe pipeline the MCP tool uses.
     */
    /**
     * Profile-driven search. No query parameters by design: what to look for
     * lives in src/profile.ts, so the UI is a single Refresh button.
     *
     * Runs SERVER-SIDE because some feeds send no CORS headers, and this reuses
     * the same rate-limit-safe pipeline the MCP tool uses.
     */
    if (request.method === "GET" && path === "/api/search") {
      // `includeDismissed` re-runs the same search without the "not interested"
      // filter, so hidden jobs can be reviewed and restored.
      const includeDismissed = ["1", "true", "on", "yes"].includes(
        (url.searchParams.get("includeDismissed") ?? "").toLowerCase(),
      );
      // The page's date chips. Narrower than the profile window only — a larger
      // value is ignored, so the URL cannot widen what the profile asked for.
      /*
       * Which boards to query. Intersected with the profile's own list, so the
       * parameter can only narrow the search — a hand-written URL cannot make
       * the dashboard scrape a board the profile never chose. An empty or
       * unrecognised value falls back to all of them rather than to nothing.
       */
      const askedFor = (url.searchParams.get("sources") ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name.length > 0);
      const chosen = SEARCH_DEFAULTS.sources.filter((source) => askedFor.includes(source));
      const sources = chosen.length > 0 ? chosen : [...SEARCH_DEFAULTS.sources];

      const hoursOldRaw = Number(url.searchParams.get("hoursOld"));
      const hoursOld =
        Number.isFinite(hoursOldRaw) && hoursOldRaw > 0
          ? Math.min(hoursOldRaw, SEARCH_DEFAULTS.hoursOld)
          : undefined;

      const forceRefresh = ["1", "true", "on", "yes"].includes(
        (url.searchParams.get("refresh") ?? "").toLowerCase(),
      );
      if (forceRefresh) {
        await refreshDue({ force: true, sources });
        // What the refresh found is judged now, not at the next 2-minute tick.
        queueVerdicts();
      } else await ensureStored(sources);
      const view = feedView(sources, hoursOld, includeDismissed);
      // A window opens on this machine, so a phone on the Wi-Fi keeps the plain link.
      const fillHere = preferences().fillForms && process.env["JOBHUNT_FILL"] !== "0" && fromThisComputer(request);
      // Before the read, as in /api/verdicts: the page polls from here on.
      const verdictsAt = new Date().toISOString();
      const verdicts = verdictViews();
      const places = listPostingPlaces();

      sendJson(response, 200, {
        // `key` is the job's identity (src/jobkey.ts): the page compares it with
        // the funnel's url_key. `dismissed` renders a restore button.
        jobs: view.page.map(({ job, bucket, reason, flags }) => ({
          ...presentJob(job),
          // The place the posting's page gave where the board gave none (LinkedIn's "Poland").
          location: job.location ?? places.get(job.key) ?? null,
          key: job.key,
          // Keys of the copies dedupe folded into it (src/sources.ts): the card lists their boards.
          aliases: job.aliasKeys ?? [],
          dismissed: job.dismissed,
          screen: { bucket, reason, flags },
          // Claude's verdict (src/verdict.ts), null until there is one.
          verdict: verdicts.get(job.key) ?? null,
          // "Apply" opens the form in a fill window (src/apply-runner.ts); without it, the posting.
          fill: fillHere && fillable(job.url),
        })),
        claude: { ...verdictStatus(), now: verdictsAt },
        dismissedCount: view.dismissedCount,
        sourceCounts: view.result.sourceCounts,
        reports: view.result.reports,
        counts: {
          ...view.result.counts,
          hiddenForDismissed: view.hiddenForDismissed,
          hiddenByRules: view.hiddenByRules,
          returned: view.page.length,
        },
        levelCounts: view.levelCounts,
        // How old each board's data is, and whether a refresh is running now.
        freshness: freshness(sources),
        // Postings first seen after this are "new" (see POST /api/visit).
        newSince: getMeta(LAST_VISIT),
        // Echo the profile so the page can show what it searched for.
        profile: {
          queries: TARGET_QUERIES,
          location: SEARCH_DEFAULTS.location,
          remoteOnly: SEARCH_DEFAULTS.remoteOnly,
          hoursOld: hoursOld ?? SEARCH_DEFAULTS.hoursOld,
          sources,
        },
      });
      return;
    }

    // Add a job (typically straight from search) to the funnel.
    if (request.method === "POST" && path === "/api/applications") {
      const raw = await readBody(request);

      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw || "{}") as Record<string, unknown>;
      } catch {
        sendJson(response, 400, { error: "body must be valid JSON" });
        return;
      }

      const text = (value: unknown): string | null =>
        typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

      const url_ = text(body["url"]);
      const title = text(body["title"]);
      const company = text(body["company"]);
      if (!url_ || !title || !company) {
        sendJson(response, 400, { error: "url, title and company are required" });
        return;
      }

      const statusRaw = text(body["status"]);
      // Default 'applied': pressing "Add to funnel" means the application is sent.
      const status =
        statusRaw && (STATUSES as readonly string[]).includes(statusRaw)
          ? (statusRaw as Status)
          : ("applied" as Status);

      const { application, alreadyExisted } = insertApplication({
        company,
        title,
        url: url_,
        source: text(body["source"]) ?? "manual",
        location: text(body["location"]),
        salary: text(body["salary"]),
        status,
        // apply.mjs records what went out (CV version, cover letter, route), so
        // reply rates can later be compared per variant.
        notes: text(body["notes"]),
        postedAt: text(body["postedAt"]),
        // apply.mjs --auto: what went into a form nobody read before it was sent.
        answers: sentAnswers(body["answers"]),
      });
      // Applied to: a verdict still waiting in the queue is not needed any more.
      dropQueued(jobKey(url_));
      if (!alreadyExisted) decide(jobKey(url_), "funnel", null);

      // Re-adding is a no-op, not an error — the UI shows "already in funnel".
      sendJson(response, alreadyExisted ? 200 : 201, {
        application,
        result: alreadyExisted ? "already_tracked" : "inserted",
      });
      return;
    }

    // Hide a job from every future search (dashboard and find_jobs alike).
    if (request.method === "POST" && path === "/api/dismissed") {
      const raw = await readBody(request);
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw || "{}") as Record<string, unknown>;
      } catch {
        sendJson(response, 400, { error: "body must be valid JSON" });
        return;
      }

      const text = (value: unknown): string | null =>
        typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

      const jobUrl = text(body["url"]);
      if (!jobUrl) {
        sendJson(response, 400, { error: "url is required" });
        return;
      }

      const { dismissed, alreadyHidden } = dismissJob({
        url: jobUrl,
        company: text(body["company"]),
        title: text(body["title"]),
        reason: text(body["reason"]),
      });
      dropQueued(jobKey(jobUrl));
      if (!alreadyHidden) decide(jobKey(jobUrl), "hide", text(body["reason"]));
      sendJson(response, alreadyHidden ? 200 : 201, {
        dismissed,
        result: alreadyHidden ? "already_hidden" : "hidden",
      });
      return;
    }

    // Restore a hidden job.
    if (request.method === "DELETE" && path === "/api/dismissed") {
      const raw = await readBody(request);
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw || "{}") as Record<string, unknown>;
      } catch {
        sendJson(response, 400, { error: "body must be valid JSON" });
        return;
      }
      const jobUrl = typeof body["url"] === "string" ? body["url"].trim() : "";
      if (jobUrl.length === 0) {
        sendJson(response, 400, { error: "url is required" });
        return;
      }
      // A card can be hidden through a copy dedupe folded into it: bring those back too.
      const key = jobKey(jobUrl);
      const job = storedFeed([...SEARCH_DEFAULTS.sources]).jobs.find((row) => jobKey(row.url) === key);
      const restored = [undismissJob(jobUrl), ...(job?.aliasKeys ?? []).map((alias) => undismissKey(alias))].some(Boolean);
      if (restored) decide(key, "restore", null);
      sendJson(response, 200, { restored });
      return;
    }

    if (request.method === "GET" && path === "/api/dismissed") {
      sendJson(response, 200, { dismissed: listDismissed() });
      return;
    }

    const statusRoute = path.match(/^\/api\/applications\/(\d+)\/status$/);
    if (request.method === "POST" && statusRoute) {
      const id = Number(statusRoute[1]);
      const raw = await readBody(request);

      let parsed: { status?: unknown; responseAt?: unknown };
      try {
        parsed = JSON.parse(raw || "{}") as typeof parsed;
      } catch {
        sendJson(response, 400, { error: "body must be valid JSON" });
        return;
      }

      const status = String(parsed.status ?? "");
      if (!(STATUSES as readonly string[]).includes(status)) {
        sendJson(response, 400, { error: `status must be one of: ${STATUSES.join(", ")}` });
        return;
      }

      const responseAt =
        typeof parsed.responseAt === "string" && parsed.responseAt.length > 0
          ? parsed.responseAt
          : undefined;

      const application = updateStatus(id, status as Status, responseAt);
      if (!application) {
        sendJson(response, 404, { error: `no application with id ${id}` });
        return;
      }
      sendJson(response, 200, { application });
      return;
    }

    sendJson(response, 404, { error: `no route for ${request.method} ${path}` });
  } catch (error) {
    sendJson(response, 500, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

loadPreferences();

server.listen(PORT, HOST, () => {
  console.log(`Job Hunt dashboard  →  http://localhost:${PORT}`);
  console.log(`Listening on         →  ${HOST}:${PORT}`);
  console.log(`Reading database     →  ${resolveDbPath()}`);

  /*
   * Keep the postings table current while the dashboard runs: whatever is due
   * at start, then a check every 15 minutes (src/refresh.ts decides per board
   * — fast boards every 6 h, LinkedIn daily). A search never waits for this,
   * except the very first one on an empty table. JOBHUNT_BACKGROUND=0 turns
   * the schedule off; searches then fill the table on demand.
   */
  if (process.env["JOBHUNT_BACKGROUND"] !== "0") {
    const tick = () => {
      refreshDue()
        .then((outcomes) => {
          for (const outcome of outcomes) {
            if (outcome.status === "fetched" || outcome.status === "failed") {
              console.log(`refresh  ${describe(outcome)}`);
            }
          }
          queueVerdicts();
        })
        .catch((error: unknown) => {
          console.error(`Refresh failed: ${error instanceof Error ? error.message : error}`);
        });
    };
    tick();
    setInterval(tick, 15 * 60_000);
  }
  // Also on a timer of its own: the queue's daily cap and a usage limit end
  // between refreshes, and a scheduled `npm run refresh` fills the store too.
  setInterval(queueVerdicts, 2 * 60_000);
  // "Send by itself" (Settings → Forms, off by default): one form at a time. First, the runs a
  // restart cut off: nobody knows whether their forms went, so I am asked, and nothing else is sent
  // until I have answered.
  try {
    const cutOff = closeCutOffRuns();
    if (cutOff > 0) console.log(`Send by itself: ${cutOff} form(s) were being sent when the app stopped; their cards ask whether they went.`);
  } catch (error) {
    console.error(`Send by itself: ${error instanceof Error ? error.message : error}`);
  }
  setInterval(autoTick, AUTO_TICK_MS);
});

/* ------------------------------------------------------------------ */
/* "Send by itself"                                                    */
/* ------------------------------------------------------------------ */

/*
 * With Settings → Forms → "Send by itself" on, the dashboard sends an
 * application with nobody at the form — where there is nothing to decide, and
 * nowhere else. Asked for on 2026-12-08 ("let it send what fits, and leave me
 * what it cannot"), and narrower than that on purpose: a form that goes
 * out unread can carry a letter greeting another company or a wrong answer to
 * a screening question, and the number of forms sent is not what is missing.
 * So, as it comes:
 *
 *   - the card: Claude says "apply" under the current criteria and I have not
 *     called that wrong; the posting is on the Search tab (not hidden, not
 *     applied to, no rule against it); its form is one the script can reach
 *     (apply-runner.ts fillable); its pay is not under my floor; I have not
 *     applied to that company before (a second role there is a decision); and
 *     nothing has tried its form yet — not this, not a skill, not me in a
 *     window. What did not go once, and what I opened and left, is mine;
 *   - the form: scripts/apply.mjs --auto decides, and its header says how.
 *     Every required field answered from the profile or by my own earlier
 *     answer to that very question; no draft, no letter, no CAPTCHA, no code,
 *     no account;
 *   - the pace: one form at a time, a pause between two, AUTO_PER_DAY a day at
 *     most, and none at all while a form's fate is unknown ("unsure": Submit
 *     was pressed and the page confirmed nothing) — I answer that first.
 *
 * Whatever it does is on record: an application in the funnel with by=auto in
 * its notes and the answers that went, or an attempt with what stopped it.
 *
 * The same day I asked for more after all ("let it send wherever it can"): as
 * it came, nothing qualified — no open card was a clear fit with a form in
 * reach, and no answer of mine was on record yet. Two choices in Settings →
 * Forms widen it, each by my hand and neither by default:
 *
 *   - autoCards "check": the cards Claude says to check go too, best first
 *     after the clear fits;
 *   - autoAnswers "facts" or "all": a required question nothing has answered
 *     goes to Claude (apply.mjs --auto --claude, src/form-drafts.ts UNREAD),
 *     which answers from the CV and the profile or leaves it empty, and an
 *     empty one still stops the form. "facts": a choice, a number, a short
 *     line. "all": the long texts too. An answer of Claude's is marked as such
 *     in the funnel and is not kept as mine. While Claude is out (its limit,
 *     a lost login) nothing is tried: a form would only stop at its questions.
 *
 * What neither widens: a CAPTCHA, a code by e-mail, an account, LinkedIn, a
 * box to tick that is not about my data, pay under the floor, a company I
 * applied to, a card that was tried or opened once, the pace.
 */
const AUTO_TICK_MS = Number(process.env["JOBHUNT_AUTO_TICK_MS"] ?? 60_000);
const AUTO_PAUSE_MS = Number(process.env["JOBHUNT_AUTO_PAUSE_MS"] ?? 45_000);
/** Settings → Forms says this number in words ("15 a day at most"), in both languages: change them together. */
const AUTO_PER_DAY = 15;
/** The cards next in line, best first, as of the last look: the page says so on them. */
let autoQueue: string[] = [];

function autoOn(): boolean {
  const mine = preferences();
  return mine.autoSend && mine.fillForms && process.env["JOBHUNT_FILL"] !== "0";
}

function autoSentToday(): number {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  return countAutoSent(midnight.toISOString());
}

/** Why nothing is being sent right now though it is switched on; null when it is at work. `reason`: Claude's own words for "claude". */
function autoPaused(): { why: "unsure" | "limit" | "claude"; company: string | null; reason?: string } | null {
  const unsure = listOpenAttempts().find((attempt) => attempt.by === "auto" && attempt.result === "unsure");
  if (unsure) return { why: "unsure", company: unsure.company };
  if (autoSentToday() >= AUTO_PER_DAY) return { why: "limit", company: null };
  // Claude answers the open questions and is out: every form would stop at them, and a card is tried once.
  const claude = verdictStatus();
  if (preferences().autoAnswers !== "mine" && claude.pausedUntil) return { why: "claude", company: null, reason: claude.pauseReason ?? "" };
  return null;
}

function autoCandidates() {
  const views = verdictViews();
  const tried = attemptedKeys();
  const companies = listApplications().map((app) => companyKey(app.company));
  // "check" in Settings: what Claude says to check goes too. A verdict I corrected goes only if what I said instead goes.
  const wide = preferences().autoCards === "check";
  const rank = (key: string) => (views.get(key)?.verdict === "apply" ? 1 : 0);
  return shownJobs()
    .filter(({ job, bucket }) => {
      const view = views.get(job.key);
      if (!view || view.stale || !(view.verdict === "apply" || (wide && view.verdict === "maybe"))) return false;
      if (view.feedback && !(view.feedback.expected === "apply" || (wide && view.feedback.expected === "maybe"))) return false;
      if (bucket === "needs-you" || !fillable(job.url)) return false;
      if ([job.key, ...(job.aliasKeys ?? [])].some((key) => tried.has(key))) return false;
      if (payVsFloor(job) === "below") return false;
      const company = companyKey(job.company);
      return !companies.some((applied) => sameCompany(company, applied));
    })
    .sort((a, b) => rank(b.job.key) - rank(a.job.key) || (views.get(b.job.key)?.score ?? 0) - (views.get(a.job.key)?.score ?? 0));
}

function autoTick(): void {
  try {
    if (!autoOn()) {
      autoQueue = [];
      return;
    }
    const candidates = autoCandidates();
    autoQueue = candidates.map(({ job }) => job.key);
    const { busy, lastEndedAt } = autoRuns();
    if (busy || Date.now() - lastEndedAt < AUTO_PAUSE_MS || autoPaused()) return;
    const next = candidates.find(({ job }) => !fillBusy(job.key));
    const answers = preferences().autoAnswers;
    if (next) startAuto(next.job.key, next.job, `http://127.0.0.1:${PORT}`, answers === "mine" ? null : answers);
  } catch (error) {
    console.error(`Send by itself failed: ${error instanceof Error ? error.message : error}`);
  }
}

/** For the page: whether it is on, what holds it, which cards are next. */
function autoStatus() {
  const on = autoOn();
  return {
    on,
    paused: on ? autoPaused() : null,
    queue: on ? autoQueue : [],
    sentToday: on ? autoSentToday() : 0,
    perDay: AUTO_PER_DAY,
    cards: preferences().autoCards,
    answers: preferences().autoAnswers,
  };
}

/** An attempt's questions without an answer, from its stored JSON. */
function missingOf(stored: string | null): Array<{ label: string; type?: string; options?: string[] }> {
  try {
    const list = JSON.parse(stored ?? "[]") as unknown;
    return Array.isArray(list) ? list.filter((field): field is { label: string } => typeof (field as { label?: unknown })?.label === "string") : [];
  } catch {
    return [];
  }
}

/**
 * The answers apply.mjs --auto says went into a form: a list of {label, value}, cut to what a form
 * can hold. `by: "claude"` marks one Claude wrote and nobody read.
 */
function sentAnswers(value: unknown): Array<{ label: string; value: string; by?: "claude" }> | null {
  if (!Array.isArray(value)) return null;
  const answers = (value as Array<Record<string, unknown> | null>)
    .filter((answer) => typeof answer?.["label"] === "string" && typeof answer["value"] === "string")
    .slice(0, 120)
    .map((answer) => ({
      label: (answer?.["label"] as string).slice(0, 400),
      value: (answer?.["value"] as string).slice(0, 5000),
      ...(answer?.["by"] === "claude" ? { by: "claude" as const } : {}),
    }));
  return answers.length > 0 ? answers : null;
}

/*
 * Claude's verdicts for the cards the Search tab shows by default (default
 * boards, month window, nothing hidden, applied or hit by a rule): what
 * src/verdict.ts queues in the background. JOBHUNT_CLAUDE_AUTO=0 turns it off.
 */
function queueVerdicts(): void {
  try {
    const sources = [...SEARCH_DEFAULTS.sources];
    const soft = sources.some((source) => lastFetch(source).lastSuccessAt !== null)
      ? feedView(sources, undefined, false).soft.filter(({ job }) => !job.dismissed)
      : [];
    queueShown(
      shownJobs().map(({ job }) => ({ key: job.key, job })),
      soft.map(({ job }) => ({ key: job.key, job })),
    );
  } catch (error) {
    console.error(`Verdict queue failed: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * Where the criteria stand, for Settings → Claude: the kept versions, and how
 * many shown cards' verdicts are older than the current one — what a re-judge
 * would cost before anything is queued.
 */
function criteriaState() {
  const views = verdictViews();
  const shown = shownJobs();
  const stale = shown.filter(({ job }) => views.get(job.key)?.stale);
  return {
    history: criteriaHistory(8),
    shown: shown.length,
    stale: stale.length,
    staleActive: stale.filter(({ job }) => views.get(job.key)?.verdict !== "skip").length,
    missing: shown.filter(({ job }) => !views.has(job.key)).length,
    secondsPerVerdict: verdictSeconds(),
  };
}

/** "My terms" with what they make: the floor in the other units Claude and the cards meet. */
function preferencesState() {
  return { ...preferences(), defaults: defaultPreferences(), derived: derivedFloors(SALARY.fxToPln) };
}

/** An action on a card, kept with the verdict it answered (db.ts decisions). */
function decide(key: string, action: string, reason: string | null): void {
  const verdict = getVerdict(key);
  recordDecision({
    job_key: key,
    action,
    reason,
    verdict: verdict?.verdict ?? null,
    score: verdict?.score ?? null,
    criteria: verdict?.criteria ?? null,
  });
}

/*
 * Settings → Rules. Each rule with its hits in the feed as it is now (the
 * cards it hides, a few named) and, switched off, what it would hide again —
 * from a second pass with every rule on. Then the cards I freed from a rule,
 * and what the fit gate (profile.ts fitTier) left out before any rule ran.
 */
function rulesState() {
  const sources = [...SEARCH_DEFAULTS.sources];
  const off = new Set(preferences().rulesOff);
  const hitsOf = (rows: Array<{ job: Job; bucket: string; reason: string }>) => {
    const hits = new Map<string, Job[]>();
    for (const row of rows) {
      const rule = row.bucket === "dismiss" ? ruleOf(row.reason) : null;
      if (rule) hits.set(rule, [...(hits.get(rule) ?? []), row.job]);
    }
    return hits;
  };
  const now = hitsOf(feedView(sources, undefined, false).page);
  const allOn = off.size > 0 ? hitsOf(feedView(sources, undefined, false, { rulesOff: [] }).page) : now;
  const example = (job: Job) => ({ title: job.title, company: job.company, url: job.url });
  const rules = SCREEN_RULES.map((rule) => {
    const jobs = (off.has(rule.id) ? allOn : now).get(rule.id) ?? [];
    return { ...rule, label: t(rule.label), note: rule.note ? t(rule.note) : "", on: !off.has(rule.id), hits: jobs.length, examples: jobs.slice(0, 3).map(example) };
  });

  const labelOf = (reason: string) => {
    const label = SCREEN_RULES.find((rule) => rule.id === ruleOf(reason))?.label;
    return label ? t(label) : reason;
  };
  const overrides = listRuleOverrides().map((row) => ({ ...row, label: labelOf(row.reason) }));

  const dismissedKeys = new Set(listDismissedKeys());
  const dropped = storedFeed(sources).fitDropped.filter(
    (job) => inDateWindow(job, SEARCH_DEFAULTS.hoursOld) && !dismissedKeys.has(jobKey(job.url)),
  );
  const groups = new Map<string, Array<ReturnType<typeof example> & { term: string | null }>>();
  for (const job of dropped) {
    const why = fitGateReason(job);
    if (!why) continue;
    groups.set(why.kind, [...(groups.get(why.kind) ?? []), { ...example(job), term: why.term }]);
  }
  const FIT_LABELS: Record<string, string> = {
    junior: t("Junior in the title"),
    "title-stack": t("Another stack in the title"),
    "text-stack": t("Another stack outweighs in the text"),
  };
  return {
    rules,
    overrides,
    fitGate: {
      total: dropped.length,
      groups: Object.entries(FIT_LABELS).map(([kind, label]) => {
        const rows = groups.get(kind) ?? [];
        return { kind, label, count: rows.length, examples: rows.slice(0, 5) };
      }),
    },
  };
}

/*
 * Settings → Companies & memory. What my earlier hides make the screening do
 * now: the blocked companies (said by me, or two frontend roles hidden there
 * without a reason) and the hides that hide a copy of their role, each with
 * how many cards of the feed it stands behind; what I said to forget; and the
 * company boards I read, each with what it brings.
 */
function memoryState() {
  const sources = [...SEARCH_DEFAULTS.sources];
  const context = storedContext();
  const page = feedView(sources, undefined, false).page;
  const hits = new Map<string, number>();
  for (const row of page) {
    if (row.bucket !== "dismiss" || !row.memory) continue;
    const id = `${row.memory.kind}:${row.memory.key}`;
    hits.set(id, (hits.get(id) ?? 0) + 1);
  }
  const dismissed = listDismissed();
  const nameOf = (key: string) => dismissed.find((row) => companyKey(row.company) === key)?.company ?? key;
  const companies = [...context.blockedCompanies].map(([key, reason]) => ({
    key,
    name: nameOf(key),
    // What the page shows: the words after "company: ", or nothing for one I said no to.
    reason: reason.replace(/^[^:]+: /, ""),
    explicit: reason === companyHiddenByHand(),
    hides: hits.get(`company:${key}`) ?? 0,
  }));
  const roles = context.roleHides
    .map((row) => ({
      key: hideKey(row),
      title: row.title,
      company: row.company,
      reason: row.reason,
      at: row.dismissed_at ?? null,
      hides: hits.get(`hide:${hideKey(row)}`) ?? 0,
    }))
    .filter((row) => row.hides > 0)
    .sort((a, b) => b.hides - a.hides);

  const stored = loadPostings(["watchlist"]);
  const fetched = lastFetch("watchlist");
  const shown = page.filter((row) => isShown(row) && row.job.source === "watchlist");
  const views = verdictViews();
  const applications = listApplications();
  const boards = WATCHLIST.map((board) => {
    const key = companyKey(board.company);
    const rows = stored.filter((job) => companyKey(job.company) === key);
    const onPage = shown.filter((row) => companyKey(row.job.company) === key);
    return {
      company: board.company,
      vendor: board.vendor,
      stored: rows.length,
      // Still on the board at the last good pass: a company board lists what is open.
      open: rows.filter((job) => !fetched.lastSuccessStartedAt || (job.lastSeenAt ?? "") >= fetched.lastSuccessStartedAt).length,
      shown: onPage.length,
      fits: onPage.filter((row) => ["apply", "maybe"].includes(views.get(row.job.key)?.verdict ?? "")).length,
      applied: applications.filter((app) => sameCompany(companyKey(app.company), key)).length,
    };
  });

  return {
    memoryDays: preferences().memoryDays,
    remembered: context.roleHides.length,
    companies,
    roles,
    forgotten: listForget(),
    boards,
    boardsFetched: { at: fetched.lastSuccessAt, error: fetched.lastError },
  };
}

/*
 * Settings → Search, read only: what is searched and what comes of it. The
 * queries with their yield — found, found by no other query, shown, judged
 * fit by Claude, applied to — counted from posting_queries, so from the first
 * refresh that recorded them; the boards with their freshness and shelf; and
 * the way from the stored postings to the cards on screen, step by step.
 */
function searchSetup() {
  const sources = [...SEARCH_DEFAULTS.sources];
  const result = storedFeed(sources);
  const view = feedView(sources, undefined, false);
  const views = verdictViews();
  const shown = view.page.filter(isShown);

  const byQuery = new Map<string, Set<string>>();
  const queriesOf = new Map<string, number>();
  for (const row of listPostingQueries()) {
    const keys = byQuery.get(row.query) ?? new Set<string>();
    if (!keys.has(row.job_key)) queriesOf.set(row.job_key, (queriesOf.get(row.job_key) ?? 0) + 1);
    keys.add(row.job_key);
    byQuery.set(row.query, keys);
  }
  const keysOf = (job: Job) => [jobKey(job.url), ...(job.aliasKeys ?? [])];
  const applied = new Set(listApplications().map((app) => app.url_key).filter((key): key is string => Boolean(key)));
  const queries = [...TARGET_QUERIES, OFFICE_OK.linkedin.query].map((query) => {
    const keys = byQuery.get(query) ?? new Set<string>();
    const onScreen = shown.filter((row) => keysOf(row.job).some((key) => keys.has(key)));
    return {
      query,
      giants: query === OFFICE_OK.linkedin.query,
      found: keys.size,
      only: [...keys].filter((key) => queriesOf.get(key) === 1).length,
      shown: onScreen.length,
      fits: onScreen.filter((row) => ["apply", "maybe"].includes(views.get(row.job.key)?.verdict ?? "")).length,
      applied: [...keys].filter((key) => applied.has(key)).length,
    };
  });

  const stored = postingCounts();
  // A card is a board's own when every copy dedupe folded into it came from
  // that board: what the search would lose without it.
  const boardsOf = postingSources();
  const onlyOn = (job: Job) => {
    const found = new Set(keysOf(job).flatMap((key) => [...(boardsOf.get(key) ?? [])]));
    return found.size === 1 ? [...found][0] : null;
  };
  const boards = sources.map((source) => {
    const state = lastFetch(source);
    const mine = shown.filter((row) => row.job.source === source);
    const own = shown.filter((row) => onlyOn(row.job) === source);
    return {
      source,
      perQuery: !PER_PASS_SOURCES.includes(source),
      stored: stored[source] ?? 0,
      lastSuccessAt: state.lastSuccessAt,
      lastError: state.lastError,
      shown: mine.length,
      only: own.length,
      fits: mine.filter((row) => ["apply", "maybe"].includes(views.get(row.job.key)?.verdict ?? "")).length,
      onlyFits: own.filter((row) => ["apply", "maybe"].includes(views.get(row.job.key)?.verdict ?? "")).length,
    };
  });

  const c = result.counts;
  const main = view.page.filter((row) => fitTier(row.job) <= SEARCH_DEFAULTS.maxFitTier);
  const tally = (verdict: string) => shown.filter((row) => views.get(row.job.key)?.verdict === verdict).length;
  return {
    settings: {
      location: SEARCH_DEFAULTS.location,
      remoteOnly: SEARCH_DEFAULTS.remoteOnly,
      days: Math.round(SEARCH_DEFAULTS.hoursOld / 24),
      limit: SEARCH_DEFAULTS.limit,
      watchlist: WATCHLIST.length,
      giants: OFFICE_OK.linkedin,
    },
    queries,
    boards,
    funnel: {
      stored: c.fetched,
      deduped: c.deduped,
      inWindow: c.deduped - c.hiddenForAge,
      eligible: c.afterEligibility,
      fit: result.jobs.filter((job) => fitTier(job) <= SEARCH_DEFAULTS.maxFitTier).length,
      noStack: result.jobs.filter((job) => fitTier(job) > SEARCH_DEFAULTS.maxFitTier).length,
      hiddenByMe: view.hiddenForDismissed,
      ruleHits: main.filter((row) => row.bucket === "dismiss").length,
      applied: main.filter((row) => row.bucket === "skip").length,
      shown: shown.filter((row) => fitTier(row.job) <= SEARCH_DEFAULTS.maxFitTier).length,
      softShown: shown.filter((row) => fitTier(row.job) > SEARCH_DEFAULTS.maxFitTier).length,
      verdicts: { apply: tally("apply"), maybe: tally("maybe"), skip: tally("skip"), none: shown.filter((row) => !views.has(row.job.key)).length },
    },
  };
}

/** The cards the Search tab shows by default; nothing before the first board has been stored. */
function shownJobs() {
  const sources = [...SEARCH_DEFAULTS.sources];
  if (!sources.some((source) => lastFetch(source).lastSuccessAt !== null)) return [];
  return feedView(sources, undefined, false).page.filter(isShown);
}

server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use. Set JOBHUNT_PORT to something else, e.g. JOBHUNT_PORT=4322 npm run dashboard`,
    );
    process.exit(1);
  }
  throw error;
});
