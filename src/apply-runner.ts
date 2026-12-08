/**
 * apply-runner.ts — "Apply" on a card: the employer's form in a Chrome window,
 * filled with what is known, and handed to me. scripts/apply.mjs --hold does
 * the browser work; this starts it for one card and follows what it reports.
 *
 * What the script does there, and never more:
 *   - fills the fields it has an answer for (profile.json, the answers I gave
 *     on earlier forms, a draft from Claude for an open question) and marks
 *     the ones left to me;
 *   - presses nothing that sends. I read the form, finish it and press Submit;
 *   - when the page then confirms the application, it records it in the
 *     funnel and keeps what I typed by hand as answers for the next form.
 *
 * Before 2026-10-26 the same button ran a dry run and then submitted by
 * script, and every form the script could not finish alone was an error: an
 * open question, a CAPTCHA, a code sent by e-mail (18 such attempts in two
 * days). Here those are simply the part that is mine.
 *
 * A form that cannot be opened this way — a board that takes applications only
 * through its own page, a site that wants an account, LinkedIn, where I am
 * logged in only in my own browser — opens as the posting in the default
 * browser, as "Apply" did before. So does everything that goes wrong.
 *
 * Each open form is its own Chrome window on its own profile folder, three at
 * most: a profile runs one Chrome at a time, and apply.mjs's own two profiles
 * stay free for the skills.
 *
 * Since 2026-12-08 there is a second way a form goes, switched on in Settings
 * → Forms: startAuto() sends one by itself, with no window and nobody reading
 * it first — apply.mjs --auto, which sends only a form with nothing in it to
 * decide (its header says what that means). One at a time, on a profile
 * folder of its own. What it does not send is written down as an attempt
 * (db.ts attempts, by 'auto') with the questions that had no answer; the card
 * then waits for me and "Apply" opens it as before. A form I had open in a
 * window and did not send is written down too (by 'me'), so that no card I
 * looked at and left is ever sent behind my back: a card with any attempt is
 * not tried again (dashboard.ts autoTick).
 *
 * With Settings → Forms → "A question nothing has answered" on Claude, startAuto()
 * passes --claude facts|all: the script then asks the dashboard for Claude's
 * answer to a required question nothing else answered, and sends the form if
 * Claude had one for each (src/form-drafts.ts says how it is told to answer).
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { finishAttempt, insertApplication, recordAttempt, resolveDbPath } from "./db.ts";
import { language, t } from "./i18n.ts";
import { officeAcceptable } from "./profile.ts";
import type { Job } from "./sources.ts";

const SCRIPT = process.env["JOBHUNT_FILL_SCRIPT"]?.trim() || join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "apply.mjs");
/** A form left open this long is not being filled in any more. */
const KILL_AFTER_MS = 3 * 60 * 60_000;
const KEEP_RUNS = 40;
const WINDOWS = 3;
/** An unattended run that takes longer than this is stuck: a page that never loads, a click that hangs. */
const AUTO_KILL_AFTER_MS = 4 * 60_000;
/** The same with Claude answering: one run of it may take three minutes, and a form in steps asks at each. */
const AUTO_CLAUDE_KILL_AFTER_MS = 9 * 60_000;

export type FillState =
  /** The window is opening and the form is being filled. */
  | "starting"
  /** Filled and handed over: the form waits for me. */
  | "open"
  /** I sent it, the page confirmed it, it is in the funnel. */
  | "applied"
  /** No form here to fill: the posting was opened in my browser instead. */
  | "byhand"
  /** I closed the window without sending. */
  | "left"
  /** Submit was pressed — by me in the window, or by an unattended run — and no confirmation was seen. */
  | "unsure"
  /** An unattended run is at the form now: filling it, sending it if nothing is left to decide. */
  | "sending"
  /** An unattended run did not send it: the form waits for me, and `why` says what stopped it. */
  | "waits";

export type FillRun = {
  id: string;
  key: string;
  company: string;
  title: string;
  startedAt: number;
  /** "window": a form I opened with "Apply". "auto": the dashboard's own try at sending one. */
  mode: "window" | "auto";
  state: FillState;
  /** Why it is "byhand", in the reader's language. */
  reason: string | null;
  /** Why an unattended run "waits": apply.mjs's result ("missing-answers", "captcha", "needs-code"…). */
  why: string | null;
  /** The form's address, once the window is on it. */
  formUrl: string | null;
  /** Fields the script filled. */
  filled: number;
  /** The questions left to me, as the form asks them. */
  left: string[];
  /** Questions Claude is drafting an answer for right now. */
  drafting: number;
  /** Fields holding a draft for me to check; on an unattended run that ended, the answers of Claude's that went with the form. */
  drafts: number;
  /** Answers of mine kept from this form. */
  learned: number;
};

type Live = FillRun & { slot: number | null; log: string[]; endedAt: number | null };

const runs = new Map<string, Live>();

/*
 * Postings whose application the window cannot take, known from the address
 * alone — the page opens the posting itself for these, in the click, as it did
 * before. LinkedIn: Easy Apply and "Apply on company website" both need my
 * login, which lives in my own browser (scripting the logged-in profile got it
 * logged out on 2026-10-26). NoFluffJobs and Himalayas: scripts/apply.mjs
 * boardTarget() says why. Hacker News is a comment with an address in it.
 * Jobicy, DOU and Google's careers site open their Apply only to a login (read
 * off their pages on 2026-12-08), and the rest want an account as well. A
 * window on any of them would open, find nothing and close: 49 of the 195
 * cards it was first offered for.
 */
const BY_HAND =
  /^https?:\/\/(?:[\w-]+\.)*(?:linkedin\.com|nofluffjobs\.com|himalayas\.app|news\.ycombinator\.com|jobicy\.com|dou\.ua|careers\.google\.com|myworkdayjobs\.com|successfactors\.(?:com|eu)|taleo\.net|icims\.com|oraclecloud\.com|jobvite\.com|eightfold\.ai|avature\.net|indeed\.com|careers\.cognizant\.com|careers\.epam\.com|luxoft\.com)\//i;

/** Whether "Apply" on this posting opens the fill window (the page asks before it acts). */
export function fillable(url: string): boolean {
  return /^https?:\/\//i.test(url) && !BY_HAND.test(url);
}

function view(run: Live): FillRun {
  const { slot: _slot, log: _log, endedAt: _endedAt, ...shown } = run;
  return shown;
}

export function getFill(id: string): FillRun | null {
  const run = runs.get(id);
  return run ? view(run) : null;
}

const alive = (run: Live) => run.state === "starting" || run.state === "open" || run.state === "sending";

/** The forms open right now, and the one being sent unattended: a page loaded meanwhile picks them up. */
export function openFills(): FillRun[] {
  return [...runs.values()].filter(alive).map(view);
}

/** Whether a form of this card is open in a window or being sent right now. */
export function fillBusy(key: string): boolean {
  return [...runs.values()].some((run) => run.key === key && alive(run));
}

/** The unattended run at work now, if any, and when the last one ended (0: none yet in this process). */
export function autoRuns(): { busy: FillRun | null; lastEndedAt: number } {
  const auto = [...runs.values()].filter((run) => run.mode === "auto");
  const busy = auto.find(alive);
  return { busy: busy ? view(busy) : null, lastEndedAt: Math.max(0, ...auto.map((run) => run.endedAt ?? 0)) };
}

/** The posting in the default browser, the way "Apply" opened it before. */
export function openInBrowser(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  const stand = process.env["JOBHUNT_OPENER"]?.trim();
  const [command, args] = stand
    ? [process.execPath, [stand, url]]
    : process.platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { detached: !stand, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // nothing to open it with: the card still links to the posting
  }
}

/** "uop" / "b2b" when every published pay range agrees; apply.mjs picks the salary figure by it. */
function contractOf(job: Job): "uop" | "b2b" | null {
  const contracts = new Set((job.pay ?? []).map((range) => range.contract));
  if (contracts.size !== 1) return null;
  const only = [...contracts][0];
  return only === "uop" || only === "b2b" ? only : null;
}

/** What apply.mjs said instead of opening a form, in the reader's words. Its own reason stays in the run's log. */
function whyByHand(result: string): string {
  if (result === "board-form") return t("this board takes applications only on its own page");
  if (result === "needs-account") return t("this site wants an account first");
  if (result === "closed") return t("the board says the posting is closed");
  if (result === "no-form") return t("the window found no form there it could fill");
  return t("the form window did not open");
}

function newRun(key: string, job: Job, mode: "window" | "auto"): Live {
  const run: Live = {
    id: randomUUID(),
    key,
    company: job.company,
    title: job.title,
    startedAt: Date.now(),
    mode,
    state: mode === "auto" ? "sending" : "starting",
    reason: null,
    why: null,
    formUrl: null,
    filled: 0,
    left: [],
    drafting: 0,
    drafts: 0,
    learned: 0,
    slot: null,
    log: [],
    endedAt: null,
  };
  runs.set(run.id, run);
  for (const old of [...runs.keys()].slice(0, Math.max(0, runs.size - KEEP_RUNS))) {
    const gone = runs.get(old);
    if (gone && !alive(gone)) runs.delete(old);
  }
  return run;
}

/** What apply.mjs is told about the card, the same for a window and for an unattended run. */
function scriptArgs(job: Job, key: string, how: string[], profileDir: string): string[] {
  const args = [
    SCRIPT,
    job.url,
    ...how,
    "--url", job.url,
    "--key", key,
    "--company", job.company,
    "--title", job.title,
    "--source", job.source,
    "--profile-dir", profileDir,
    "--lang", language(),
  ];
  if (job.location) args.push("--location", job.location);
  if (job.salary) args.push("--salary", job.salary);
  if (job.postedAt) args.push("--posted", job.postedAt);
  const contract = contractOf(job);
  if (contract) args.push("--contract", contract);
  // The published ranges: a salary field gets the posting's top where it is above my figure.
  if (job.pay?.length) args.push("--pay", JSON.stringify(job.pay));
  if (officeAcceptable(job)) args.push("--office-ok");
  return args;
}

/** Feeds the script's stdout to `take` a JSON line at a time; returns what to call with the last, unfinished line. */
function readLines(child: ReturnType<typeof spawn>, run: Live, take: (said: Record<string, unknown>) => void): () => void {
  const one = (line: string) => {
    if (!line.trim().startsWith("{")) return;
    try {
      take(JSON.parse(line.trim()) as Record<string, unknown>);
    } catch {
      // not a line of the protocol
    }
  };
  let pending = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) one(line);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split(/\r?\n/)) if (line.trim()) run.log.push(line.trim());
    run.log = run.log.slice(-30);
  });
  return () => one(pending);
}

type AttemptEnd = { result: string; detail?: string | null; missing?: Array<{ label: string; type?: string; options?: string[] }> };

/**
 * Writes the run down the moment it starts, and returns how to say later how it
 * ended. First, not last: a card with any attempt is never sent by itself, and
 * that has to hold for a run the server did not live to see the end of — or the
 * card would look untried after a restart, with its form perhaps already sent.
 * Never throws: a run's bookkeeping must not take the server down with it.
 */
function noteAttempt(job: Job, run: Live, by: "auto" | "me", result: string): (end: AttemptEnd) => void {
  const base = { url: job.url, company: job.company, title: job.title };
  let id: number | null = null;
  try {
    id = recordAttempt({ ...base, result, by });
  } catch (error) {
    run.log.push(`attempt not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
  return (end) => {
    try {
      if (id === null) recordAttempt({ ...base, applyUrl: run.formUrl, by, ...end });
      else finishAttempt(id, { applyUrl: run.formUrl, ...end });
    } catch (error) {
      run.log.push(`attempt not recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

/**
 * Starts the window for one card, or says the form already open for it.
 * `dashboardUrl` is where the script reports to and reads my answers from.
 */
export function startFill(key: string, job: Job, dashboardUrl: string): FillRun {
  const running = [...runs.values()].find((run) => run.key === key && alive(run));
  if (running) return view(running);

  const run = newRun(key, job, "window");
  // Mine from this click on, whatever becomes of the window: 'left' is a form I had and did not send.
  const ended = noteAttempt(job, run, "me", "left");
  /** What the script said instead of opening a form, when it did. */
  let refused: string | null = null;
  /** The record already says how this run ended. */
  let settled = false;

  const byHand = (reason: string) => {
    run.state = "byhand";
    run.reason = reason;
    openInBrowser(job.url);
  };

  // A window is its script's until the script is gone, whatever the run's state says by then.
  const taken = new Set([...runs.values()].map((other) => other.slot));
  const slot = Array.from({ length: WINDOWS }, (_, index) => index + 1).find((index) => !taken.has(index));
  if (!slot) {
    byHand(t("{n} forms are already open in their windows", { n: WINDOWS }));
    return view(run);
  }
  run.slot = slot;
  const profileDir = join(dirname(resolveDbPath()), `chrome-profile-fill-${slot}`);
  mkdirSync(profileDir, { recursive: true });

  const child = spawn(process.execPath, scriptArgs(job, key, ["--hold"], profileDir), {
    env: { ...process.env, JOBHUNT_URL: dashboardUrl },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  /** One JSON object a line: what the window is doing, then how it ended. */
  const take = (said: Record<string, unknown>) => {
    const count = (name: string) => (typeof said[name] === "number" ? (said[name] as number) : null);
    if (typeof said["formUrl"] === "string") run.formUrl = said["formUrl"];
    if (count("filled") !== null) run.filled = count("filled") as number;
    if (count("drafting") !== null) run.drafting = count("drafting") as number;
    if (count("drafts") !== null) run.drafts = count("drafts") as number;
    if (count("learned") !== null) run.learned = count("learned") as number;
    if (Array.isArray(said["left"])) run.left = (said["left"] as unknown[]).filter((item): item is string => typeof item === "string").slice(0, 30);
    if (said["event"] === "handed" && run.state === "starting") run.state = "open";
    const result = typeof said["result"] === "string" ? said["result"] : null;
    if (!result || !alive(run)) return;
    if (result === "applied") run.state = "applied";
    else if (result === "left") run.state = "left";
    else if (result === "unsure") {
      run.state = "unsure";
      // On record with the word itself, not when the script is gone a moment later: "Was it sent?"
      // must not be lost to a stop in between, and whoever sees the run sees the record say the same.
      ended({ result: "unsure" });
      settled = true;
    } else {
      if (typeof said["reason"] === "string") run.log.push(`${result}: ${said["reason"]}`);
      refused = result;
      byHand(whyByHand(result));
    }
  };

  const last = readLines(child, run, take);
  const timer = setTimeout(() => child.kill(), KILL_AFTER_MS);
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    last();
    // It ended without saying how: a crash, a Chrome that did not start, the three-hour limit.
    if (run.state === "starting") byHand(whyByHand("no-window"));
    else if (run.state === "open") run.state = "left";
    run.slot = null;
    run.endedAt = Date.now();
    // What is on record says how it ended, so that "Was it sent?" is still asked after a restart.
    if (settled) return;
    if (run.state === "unsure") ended({ result: "unsure" });
    else if (run.state === "byhand" && refused) ended({ result: refused, detail: run.reason });
    else if (run.state === "left") ended({ result: "left" });
  };
  child.on("error", (error) => {
    run.log.push(`could not start apply.mjs: ${error.message}`);
    finish();
  });
  child.on("close", finish);
  return view(run);
}

/**
 * Sends one card's form with nobody at it, or does not: apply.mjs --auto
 * decides, and presses Submit only where nothing is left to decide. One such
 * run at a time; null when one is at work, or when this card's form is open in
 * a window. How it ended is on record when it ends: an application in the
 * funnel (the script writes it the moment the page confirms), or an attempt
 * with what stopped it. `claude`: who answers a required question nothing
 * else did — null nobody (the form waits), "facts" or "all" Claude.
 */
export function startAuto(key: string, job: Job, dashboardUrl: string, claude: "facts" | "all" | null = null): FillRun | null {
  if ([...runs.values()].some((run) => alive(run) && (run.mode === "auto" || run.key === key))) return null;

  const run = newRun(key, job, "auto");
  const settle = noteAttempt(job, run, "auto", "started");
  const profileDir = join(dirname(resolveDbPath()), "chrome-profile-auto");
  mkdirSync(profileDir, { recursive: true });
  const child = spawn(process.execPath, scriptArgs(job, key, claude ? ["--auto", "--claude", claude] : ["--auto"], profileDir), {
    env: { ...process.env, JOBHUNT_URL: dashboardUrl },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
  let ended = false;
  /** The script says so just before it presses Submit: a run that breaks off after that may have sent the form. */
  let pressed = false;
  /** The line the script ends with: how it went. */
  const take = (said: Record<string, unknown>) => {
    if (said["event"] === "submit") pressed = true;
    // Claude is answering this many questions right now (0 again once it has).
    if (said["event"] === "claude" && typeof said["asking"] === "number") run.drafting = said["asking"];
    const result = text(said["result"]);
    if (!result || ended) return;
    ended = true;
    run.drafting = 0;
    run.formUrl = text(said["applyUrl"]) ?? run.formUrl;
    if (Array.isArray(said["sent"])) run.drafts = (said["sent"] as Array<Record<string, unknown> | null>).filter((answer) => answer?.["by"] === "claude").length;
    if (Array.isArray(said["filled"])) run.filled = said["filled"].filter((line) => typeof line === "string" && line.includes(" ← ")).length;
    if (result === "applied") {
      run.state = "applied";
      // The script writes the funnel itself, right after the page confirms. If the dashboard did not
      // take that, the application still went: it is written here, so nothing sends it a second time.
      if (/^NOT RECORDED/.test(text(said["funnel"]) ?? "")) {
        try {
          insertApplication({ company: job.company, title: job.title, url: job.url, source: job.source, location: job.location ?? null, salary: job.salary ?? null, postedAt: job.postedAt ?? null, notes: "sent: by=auto (recorded by the dashboard)" });
        } catch (error) {
          run.log.push(`application not recorded: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // Kept beside the application: this card is never sent a second time, whatever happens to that row.
      settle({ result: "sent" });
      return;
    }
    const missing = (Array.isArray(said["missing"]) ? (said["missing"] as Array<Record<string, unknown> | null>) : [])
      .map((field) => ({
        label: text(field?.["label"])?.slice(0, 400) ?? "",
        type: text(field?.["type"]) ?? undefined,
        options: Array.isArray(field?.["options"]) ? (field["options"] as unknown[]).filter((option): option is string => typeof option === "string").slice(0, 15) : undefined,
      }))
      .filter((field) => field.label)
      .slice(0, 30);
    run.left = missing.map((field) => field.label);
    run.why = result;
    run.state = result === "unsure" ? "unsure" : "waits";
    const errors = Array.isArray(said["errors"]) ? (said["errors"] as unknown[]).filter((error): error is string => typeof error === "string").join("; ") : "";
    const detail = text(said["reason"]) ?? (errors || run.left.join("; ") || null);
    if (detail) run.log.push(`${result}: ${detail}`);
    settle({ result, detail: detail ? detail.slice(0, 500) : null, missing });
  };

  const last = readLines(child, run, take);
  const timer = setTimeout(() => child.kill(), claude ? AUTO_CLAUDE_KILL_AFTER_MS : AUTO_KILL_AFTER_MS);
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    last();
    // It ended without saying how: a crash, a Chrome that did not start, the time limit. Written down
    // like any other try, or the next round would start the same run again. After Submit that is not
    // "not sent": the form may have gone, and I am asked.
    if (!ended) {
      take(pressed
        ? { result: "unsure", reason: "Submit was pressed, then the run broke off before the page answered" }
        : { result: "crashed", reason: run.log.at(-1) ?? "the script ended without a result" });
    }
    run.endedAt = Date.now();
  };
  child.on("error", (error) => {
    run.log.push(`could not start apply.mjs: ${error.message}`);
    finish();
  });
  child.on("close", finish);
  return view(run);
}
