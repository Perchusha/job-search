/**
 * tests/auto.mjs — "Send by itself" at the form: what scripts/apply.mjs --auto
 * sends with nobody reading it, and what it leaves to the person.
 *
 * Run: npm run test:auto
 *
 * Everything real except the employer: the runner (src/apply-runner.ts
 * startAuto) starts the script on installed Chrome, headless, against forms
 * served from this file, and the script talks to a dashboard of its own on a
 * spare port with a throwaway database. Jane Doe applies (the example
 * profile). Which cards are tried at all is the dashboard's decision and is
 * checked in tests/ui.mjs; here a form is given to the script, and the checks
 * are on what reached the employer. Offline; without Chrome it skips.
 */

import Database from "better-sqlite3";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.TEST_PORT ?? 4397);
const BASE = `http://127.0.0.1:${PORT}`;
const DIR = mkdtempSync(join(tmpdir(), "job-hunt-auto-"));
const DB = join(DIR, "jobs.db");
// What the stand-in for Claude was asked, a line per run.
const CLAUDE_LOG = join(DIR, "claude.jsonl");

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/* ------------------------------------------------------------------ */
/* The employer                                                        */
/* ------------------------------------------------------------------ */

const PLAIN = `
  <label>First name <input name="first" required></label>
  <label>Last name <input name="last" required></label>
  <label>Email <input name="email" type="email" required></label>
  <label>Phone <input name="phone" type="tel"></label>
  <label>LinkedIn profile <input name="linkedin"></label>
  <label>Resume/CV <input name="cv" type="file" required></label>
  <label>Expected salary (PLN, B2B) <input name="salary"></label>
  <label for="note">Anything else you would like us to know?</label>
  <textarea id="note" name="note"></textarea>
  <label><input type="checkbox" name="consent" required> I agree to the privacy policy</label>
  <label><input type="checkbox" name="news"> Send me the monthly newsletter</label>`;

const FORMS = {
  plain: PLAIN,
  // Two questions somebody wrote. A rule knows the words "have you used", and would pick No.
  question: `${PLAIN}
  <label>Which board game do you play most? <input name="game" required></label>
  <label>Have you used React in production?
    <select name="react" required><option value="">Choose…</option><option value="yes">Yes</option><option value="no">No</option></select>
  </label>`,
  // A long answer of hers is on record for the first box, to be read before it goes; pay is the profile's, in a long box too.
  essay: `${PLAIN}
  <label for="bug">Describe the hardest bug you have fixed</label>
  <textarea id="bug" name="bug" required></textarea>
  <label for="pay">What are your salary expectations?</label>
  <textarea id="pay" name="pay" required></textarea>`,
  relocate: `${PLAIN}
  <label><input type="checkbox" name="move" required> I agree to relocate to Berlin within three months</label>`,
  silent: PLAIN,
  stays: PLAIN,
  invalid: PLAIN,
  captcha: `${PLAIN}
  <iframe src="/recaptcha/api2/anchor" title="reCAPTCHA" width="304" height="78"></iframe>`,
  thin: `<label>Email <input name="email" type="email" required></label>`,
  // Two questions of fact nothing here has an answer to: a number in a text box, a choice.
  facts: `${PLAIN}
  <label>How many years have you worked with TypeScript? <input name="ts" required></label>
  <label>Do you have commercial experience with GraphQL?
    <select name="gql" required><option value="">Choose…</option><option value="no">No</option><option value="yes">Yes</option></select>
  </label>`,
  // A question of fact, and a box for a long answer.
  why: `${PLAIN}
  <label>How many years have you worked with TypeScript? <input name="ts" required></label>
  <label for="why">Why do you want to work with us?</label>
  <textarea id="why" name="why" required></textarea>`,
  // One that Claude has no honest answer to (the stand-in leaves a NO-DRAFT question empty).
  unknown: `${PLAIN}
  <label>How many years have you worked with TypeScript? <input name="ts" required></label>
  <label>What is your NO-DRAFT clearance level? <input name="level" required></label>`,
  // A question, and a box that is hers to tick: the form waits whatever Claude would say.
  ticks: `${PLAIN}
  <label>How many years have you worked with TypeScript? <input name="ts" required></label>
  <label><input type="checkbox" name="move" required> I agree to relocate to Berlin within three months</label>`,
  // Claude is out of its limit (the stand-in says so to a LIMIT-TEST).
  limit: `${PLAIN}
  <label>What does LIMIT-TEST mean to you? <input name="limit" required></label>`,
};

/** The employer's side of each page: /job/<kind>/<id>. Nobody is at the form. */
const SCRIPT = `
  const [kind, id] = location.pathname.split("/").slice(2);
  const form = document.querySelector("form");
  const add = (tag, text, where) => { const el = document.createElement(tag); el.textContent = text; where(el); return el; };
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (kind === "invalid") {
      // Refused, with the form still there.
      if (!document.querySelector(".error")) add("p", "Please correct the errors below.", (el) => { el.className = "error"; form.prepend(el); });
      return;
    }
    const sent = Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, typeof value === "string" ? value : value.name]));
    await fetch("/submitted/" + id, { method: "POST", body: JSON.stringify(sent) });
    // "silent": the form goes and the page says nothing new — the posting's own "thank you" is all there is.
    if (kind === "silent") { form.remove(); return; }
    // "stays": thanks, and the form still on the page.
    if (kind === "stays") { add("h2", "Thank you for applying!", (el) => form.before(el)); return; }
    document.body.replaceChildren();
    add("h1", "Thank you for applying!", (el) => document.body.append(el));
    add("p", "We have your application and will be in touch.", (el) => document.body.append(el));
  });`;

const page = (fields) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Senior Frontend Engineer</title></head>
<body><h1>Senior Frontend Engineer</h1><p>Thank you for your interest in this role. Remote, React and TypeScript.</p>
<form novalidate>${fields}<button type="submit">Submit application</button></form>
<script src="/page.js"></script></body></html>`;

/** What the employer received, by form id, and the forms that were opened at all. */
const submitted = new Map();
const visited = new Set();

const employer = createServer((request, response) => {
  const url = new URL(request.url, "http://x");
  const [, section, kind, id] = url.pathname.split("/");
  if (request.method === "POST" && section === "submitted") {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      submitted.set(kind, [...(submitted.get(kind) ?? []), JSON.parse(body)]);
      response.writeHead(204).end();
    });
    return;
  }
  if (url.pathname === "/page.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(SCRIPT);
    return;
  }
  if (url.pathname === "/recaptcha/api2/anchor") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><title>reCAPTCHA</title><p>I'm not a robot</p>");
    return;
  }
  // A posting taken down: its page stays, the form is gone, and one line says so.
  if (section === "job" && kind === "gone") {
    visited.add(id);
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Senior Frontend Engineer</title></head>
<body><h1>Senior Frontend Engineer</h1><p>Remote, React and TypeScript.</p><p>This position is no longer active.</p><a href="/jobs">See all open positions</a></body></html>`);
    return;
  }
  const fields = section === "job" ? FORMS[kind] : undefined;
  if (fields && id) visited.add(id);
  response.writeHead(fields ? 200 : 404, { "content-type": "text/html; charset=utf-8" }).end(fields ? page(fields) : "not found");
});

/* ------------------------------------------------------------------ */
/* The dashboard the script reports to                                 */
/* ------------------------------------------------------------------ */

function startDashboard() {
  const child = spawn(process.execPath, [join("node_modules", "tsx", "dist", "cli.mjs"), "src/dashboard.ts"], {
    env: {
      ...process.env,
      JOBHUNT_DB: DB,
      JOBHUNT_PORT: String(PORT),
      JOBHUNT_BACKGROUND: "0",
      JOBHUNT_CLAUDE: join(process.cwd(), "tests", "fake-claude.mjs"),
      JOBHUNT_CLAUDE_AUTO: "0",
      FAKE_CLAUDE_LOG: CLAUDE_LOG,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (chunk) => {
    const text = chunk.toString();
    if (/error|Error/.test(text)) process.stderr.write(`  [dashboard] ${text}`);
  });
  return child;
}

async function up(timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${BASE}/api/stats`)).ok) return true;
    } catch {
      // not up yet
    }
    await sleep(400);
  }
  return false;
}

const api = async (path, body, method = body ? "POST" : "GET") =>
  (await fetch(BASE + path, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) })).json();

/* ------------------------------------------------------------------ */

async function main() {
  const { chromium } = await import("playwright");
  try {
    await (await chromium.launch({ channel: "chrome", headless: true })).close();
  } catch (error) {
    console.log(`SKIP  Chrome did not start here (${String(error.message).split("\n")[0]}): sending a form needs it`);
    return;
  }
  try {
    await fetch(`${BASE}/api/stats`, { signal: AbortSignal.timeout(1500) });
    console.log(`FAIL  something is already listening on ${PORT}. Stop it (or set TEST_PORT).`);
    process.exit(1);
  } catch {
    // free
  }

  await new Promise((done) => employer.listen(0, "127.0.0.1", done));
  const SITE = `http://127.0.0.1:${employer.address().port}`;
  // An earlier run of the app was stopped while a form was being sent: all that is left of it is this row.
  process.env.JOBHUNT_DB = DB;
  const { recordAttempt } = await import("../src/db.ts");
  recordAttempt({ url: `${SITE}/job/plain/cutoff`, company: "Cut Off Co", title: "Senior Frontend Engineer", result: "started", by: "auto" });
  const server = startDashboard();
  process.on("exit", () => {
    server.kill();
    try { rmSync(DIR, { recursive: true, force: true }); } catch { /* Chrome may still hold a profile for a moment */ }
  });
  if (!(await up())) {
    console.log("FAIL  dashboard did not start");
    process.exit(1);
  }

  // Jane Doe applies; her CV is a file of this test's, and so are the screenshots.
  const profile = JSON.parse(readFileSync(join(".claude", "skills", "job-apply", "profile.example.json"), "utf8"));
  profile.cvPath = join(DIR, "Jane Doe CV.pdf");
  writeFileSync(profile.cvPath, "%PDF-1.4\n% a test CV\n");
  writeFileSync(join(DIR, "profile.json"), JSON.stringify(profile));
  Object.assign(process.env, {
    JOBHUNT_DB: DB,
    JOBHUNT_PROFILE: join(DIR, "profile.json"),
    JOBHUNT_SHOTS: join(DIR, "shots"),
    JOBHUNT_OPENER: join(process.cwd(), "tests", "fake-opener.mjs"),
    FAKE_OPENER_LOG: join(DIR, "opened.txt"),
    JH_HOLD_HEADLESS: "1",
    JH_HOLD_CLOSE_MS: "300",
    JH_HOLD_MAX_MS: "9000",
  });
  const { startAuto, startFill, getFill, autoRuns, openFills } = await import("../src/apply-runner.ts");

  const job = (url, company) => ({ url, title: "Senior Frontend Engineer", company, source: "manual", location: "Remote", salary: null, postedAt: null, pay: [] });
  const form = (kind, id, query = "") => `${SITE}/job/${kind}/${id}${query}`;
  /** One unattended run from start to end: the run as it ended. `claude`: who answers what nothing else did ("facts", "all"; null nobody). */
  const send = async (kind, id, company, url = form(kind, id), claude = null) => {
    const first = startAuto(`test:${id}`, job(url, company), BASE, claude);
    if (!first) return { state: "refused" };
    const deadline = Date.now() + 120_000;
    let run = first;
    while (run.state === "sending" && Date.now() < deadline) {
      await sleep(250);
      run = getFill(first.id);
    }
    return { ...run, first };
  };
  const got = (id) => submitted.get(id) ?? [];
  const funnel = async () => (await api("/api/applications")).applications;
  const attemptFor = async (url) => (await api("/api/attempts")).attempts.find((attempt) => attempt.url === url);

  const cutOff = await attemptFor(`${SITE}/job/plain/cutoff`);
  check("a run the app did not live to see the end of: on the next start its card asks whether the form went",
    cutOff?.result === "unsure" && cutOff.by === "auto" && /stopped while this form was being sent/.test(cutOff.detail ?? ""), JSON.stringify(cutOff));

  /* ---- a form with nothing in it to decide ---- */
  // A form of the same card is open in a window meanwhile: it closes by itself, unsent.
  const windowJob = job(form("plain", "window"), "Windowed");
  const held = startFill("test:window", windowJob, BASE);
  check("a card whose form is open in a window is not sent behind it", startAuto("test:window", windowJob, BASE) === null && held.state === "starting", held.state);

  const plainRun = startAuto("test:plain", job(form("plain", "plain"), "Acme Robotics"), BASE);
  check("an unattended run starts as \"being sent\", and is on the list a page follows",
    plainRun?.state === "sending" && plainRun.mode === "auto" && openFills().some((run) => run.id === plainRun.id) && autoRuns().busy?.id === plainRun.id,
    JSON.stringify(plainRun));
  check("one at a time: a second is not started while the first is at its form",
    startAuto("test:second", job(form("plain", "second"), "Second Co"), BASE) === null && !visited.has("second"));
  let plain = plainRun;
  for (let waited = 0; waited < 120_000 && plain.state === "sending"; waited += 250) {
    await sleep(250);
    plain = getFill(plainRun.id);
  }
  const sentPlain = got("plain")[0] ?? {};
  check("every field answered from the profile, the page confirms: sent", plain.state === "applied" && got("plain").length === 1, `${plain.state} ${plain.why ?? ""} / ${got("plain").length}`);
  check("who she is, her CV and her pay came from the profile",
    sentPlain.first === "Jane" && sentPlain.last === "Doe" && sentPlain.email === "jane.doe@example.com" && sentPlain.phone === "+48 500 000 000"
      && sentPlain.linkedin === "https://www.linkedin.com/in/jane-doe/" && sentPlain.cv === "Jane Doe CV.pdf" && /\d/.test(sentPlain.salary ?? ""),
    JSON.stringify(sentPlain));
  check("the consent about her data is ticked; the newsletter is not, and the optional long box stays empty",
    sentPlain.consent === "on" && !("news" in sentPlain) && sentPlain.note === "", JSON.stringify([sentPlain.consent, sentPlain.news, sentPlain.note]));
  const acme = (await funnel()).filter((row) => row.company === "Acme Robotics");
  const went = JSON.parse(acme[0]?.sent_answers ?? "[]");
  check("the application is in the funnel, marked as sent by itself", acme.length === 1 && /by=auto/.test(acme[0].notes ?? "") && acme[0].url === form("plain", "plain"),
    JSON.stringify(acme.map((row) => [row.url, row.notes])));
  check("with every answer that went into the form, word for word",
    went.some((answer) => answer.label === "First name" && answer.value === "Jane") && went.some((answer) => answer.label === "Resume/CV" && answer.value === "Jane Doe CV.pdf")
      && went.some((answer) => /salary/i.test(answer.label) && answer.value === sentPlain.salary) && went.length >= 7,
    JSON.stringify(went));
  check("and nothing is left to come back to", (await attemptFor(form("plain", "plain"))) === undefined);

  /* ---- questions somebody wrote ---- */
  const asked = await send("question", "asked", "Initech");
  const askedAttempt = await attemptFor(form("question", "asked"));
  check("a required question nothing has answered before: the form is not sent, and waits",
    asked.state === "waits" && asked.why === "missing-answers" && got("asked").length === 0, `${asked.state} ${asked.why} / ${got("asked").length}`);
  check("a rule's guess is no answer here: \"Have you used…?\" is left to her as well",
    asked.left.includes("Which board game do you play most?") && asked.left.includes("Have you used React in production?") && asked.left.length === 2, JSON.stringify(asked.left));
  check("what stopped it is on record: by whom, and the questions with their options",
    askedAttempt?.by === "auto" && askedAttempt.result === "missing-answers" && askedAttempt.missing.length === 2
      && askedAttempt.missing.find((field) => /React/.test(field.label))?.options?.includes("Yes"), JSON.stringify(askedAttempt));
  check("and it is not in the funnel", !(await funnel()).some((row) => row.company === "Initech"));

  // She answers them on a form she sends herself (here: as the window would report it).
  const learned = await api("/api/answers/typed", {
    company: "Earlier Co",
    key: "earlier",
    typed: [
      { label: "Which board game do you play most?", type: "text", options: [], answer: "Carcassonne" },
      { label: "Have you used React in production?", type: "select", options: ["Choose…", "Yes", "No"], answer: "Yes" },
      { label: "Describe the hardest bug you have fixed", type: "textarea", options: [],
        answer: "A race between two service workers that only showed on slow phones: each thought it owned the cache, and users saw yesterday's prices." },
    ],
  });
  check("her answers are kept", learned.kept === 3, JSON.stringify(learned));
  const again = await send("question", "again", "Globex");
  const sentAgain = got("again")[0] ?? {};
  check("the same questions at another company: answered as she answered them, and sent",
    again.state === "applied" && sentAgain.game === "Carcassonne" && sentAgain.react === "yes", `${again.state} ${again.why ?? ""} ${JSON.stringify([sentAgain.game, sentAgain.react])}`);

  const essay = await send("essay", "essay", "Hooli");
  check("a long answer of hers is a draft to read, so it does not go unread: the form waits for that box alone",
    essay.state === "waits" && essay.why === "missing-answers" && essay.left.length === 1 && essay.left[0] === "Describe the hardest bug you have fixed" && got("essay").length === 0,
    `${essay.state} ${JSON.stringify(essay.left)}`);

  const move = await send("relocate", "move", "Umbrella");
  check("a required tick box that is not about her data is hers to tick",
    move.state === "waits" && move.left.length === 1 && /relocate to Berlin/.test(move.left[0]) && got("move").length === 0, `${move.state} ${JSON.stringify(move.left)}`);

  /* ---- Submit pressed: what counts as sent ---- */
  const silent = await send("silent", "silent", "Soylent");
  check("the form went away and the page said nothing new: \"was it sent?\", not \"sent\" — the posting's own \"thank you\" is no confirmation",
    silent.state === "unsure" && got("silent").length === 1 && !(await funnel()).some((row) => row.company === "Soylent"), `${silent.state} ${silent.why ?? ""}`);
  const silentAttempt = await attemptFor(form("silent", "silent"));
  check("that question is on record for her", silentAttempt?.by === "auto" && silentAttempt.result === "unsure", JSON.stringify(silentAttempt));

  const stays = await send("stays", "stays", "Stark");
  check("thanks beside a form that is still there: asked as well", stays.state === "unsure" && got("stays").length === 1 && !(await funnel()).some((row) => row.company === "Stark"),
    `${stays.state} ${stays.why ?? ""}`);

  const invalid = await send("invalid", "invalid", "Vandelay");
  const invalidAttempt = await attemptFor(form("invalid", "invalid"));
  check("the site refused the form: not sent, and what it said is kept",
    invalid.state === "waits" && invalid.why === "submit-failed" && got("invalid").length === 0 && /correct the errors/.test(invalidAttempt?.detail ?? ""),
    `${invalid.state} ${invalid.why} ${invalidAttempt?.detail}`);

  /* ---- what is never tried ---- */
  const puzzle = await send("captcha", "puzzle", "Wonka");
  check("a CAPTCHA on the form: nothing is filled in or sent", puzzle.state === "waits" && puzzle.why === "captcha" && got("puzzle").length === 0, `${puzzle.state} ${puzzle.why}`);

  const code = await send("plain", "code", "Greenhouse Co", form("plain", "code", "?gh_jid=77"));
  check("a board that e-mails a code before it takes an application is not opened at all",
    code.state === "waits" && code.why === "needs-code" && !visited.has("code"), `${code.state} ${code.why} visited=${visited.has("code")}`);

  const linkedin = await send("plain", "li", "Linked Co", "https://www.linkedin.com/jobs/view/1");
  check("nor is LinkedIn", linkedin.state === "waits" && linkedin.why === "board-form", `${linkedin.state} ${linkedin.why}`);

  const thin = await send("thin", "thin", "Newsletter Inc");
  check("a page with one box and a Submit is not an application form", thin.state === "waits" && thin.why === "no-form" && got("thin").length === 0, `${thin.state} ${thin.why}`);

  const gone = await send("gone", "gone", "Closed Co");
  const goneRecord = (await api("/api/attempts")).attempts.find((attempt) => attempt.company === "Closed Co");
  check("a page with no form that says the posting is over: closed, in the page's own words, not a form to look for",
    gone.state === "waits" && gone.why === "closed" && goneRecord?.result === "closed" && goneRecord.by === "auto" && /^This position is no longer active/.test(goneRecord.detail ?? ""),
    `${gone.state} ${gone.why} / ${JSON.stringify(goneRecord)}`);

  /* ---- wider, when she says so: Claude answers what nothing else did ---- */
  const claudeRuns = () => {
    try {
      return readFileSync(CLAUDE_LOG, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  check("so far Claude was asked nothing: without the choice no form is its to answer", claudeRuns().length === 0, String(claudeRuns().length));

  const facts = await send("facts", "facts", "Cyberdyne", undefined, "facts");
  const sentFacts = got("facts")[0] ?? {};
  check("two questions of fact with no answer anywhere: Claude's answers go in, and the form is sent",
    facts.state === "applied" && got("facts").length === 1 && /^DRAFT: How many years/.test(sentFacts.ts ?? "") && sentFacts.gql === "yes", `${facts.state} ${facts.why ?? ""} ${JSON.stringify([sentFacts.ts, sentFacts.gql])}`);
  const asking = claudeRuns().at(-1) ?? { system: "", prompt: "" };
  check("Claude is told that nobody reads these, to answer only what the CV and profile say, and here facts alone",
    claudeRuns().length === 1 && asking.system.includes("Nobody reads these answers first") && asking.system.includes("leave answer empty")
      && asking.system.includes("Only questions of fact are yours here") && !asking.system.includes("The candidate reads them"), asking.system.slice(0, 200));
  check("it gets the questions as the form asks them, a choice with its options",
    asking.prompt.includes("How many years have you worked with TypeScript?") && asking.prompt.includes("Do you have commercial experience with GraphQL?") && /Options: .*No \| Yes/.test(asking.prompt),
    asking.prompt.slice(-300));
  const cyberdyne = (await funnel()).find((row) => row.company === "Cyberdyne");
  const wentFacts = JSON.parse(cyberdyne?.sent_answers ?? "[]");
  check("in the funnel its two answers are marked as Claude's, hers are not, and the note counts them",
    wentFacts.filter((answer) => answer.by === "claude").map((answer) => answer.label).sort().join("|") === "Do you have commercial experience with GraphQL?|How many years have you worked with TypeScript?"
      && wentFacts.find((answer) => answer.label === "First name")?.by === undefined && /by=auto claude=2/.test(cyberdyne?.notes ?? "") && facts.drafts === 2,
    `${cyberdyne?.notes} ${JSON.stringify(wentFacts.filter((answer) => answer.by))} drafts=${facts.drafts}`);
  const answersKept = (await api("/api/answers")).answers.length;
  check("what Claude wrote is not kept as her answer", answersKept === 3, String(answersKept));

  const whyFacts = await send("why", "whyfacts", "Tyrell", undefined, "facts");
  check("\"facts\" and a box for a long answer: that one is hers, so the form waits and Claude is not asked at all",
    whyFacts.state === "waits" && whyFacts.why === "missing-answers" && whyFacts.left.includes("Why do you want to work with us?") && whyFacts.left.length === 2
      && got("whyfacts").length === 0 && claudeRuns().length === 1, `${whyFacts.state} ${JSON.stringify(whyFacts.left)} runs=${claudeRuns().length}`);

  const whyAll = await send("why", "whyall", "Weyland", undefined, "all");
  const sentWhy = got("whyall")[0] ?? {};
  check("\"everything\": the long answer is Claude's too, and the form goes",
    whyAll.state === "applied" && /^DRAFT: Why do you want to work with us/.test(sentWhy.why ?? "") && /^DRAFT: How many years/.test(sentWhy.ts ?? "")
      && claudeRuns().at(-1).system.includes("An open answer tells a story the CV holds") && !claudeRuns().at(-1).system.includes("Only questions of fact are yours here"),
    `${whyAll.state} ${whyAll.why ?? ""} ${JSON.stringify(sentWhy.why)}`);

  const unknown = await send("unknown", "unknown", "Aperture", undefined, "all");
  check("a question Claude leaves empty stops the form as before: it waits with that question alone, and nothing is sent",
    unknown.state === "waits" && unknown.why === "missing-answers" && unknown.left.length === 1 && unknown.left[0] === "What is your NO-DRAFT clearance level?" && got("unknown").length === 0,
    `${unknown.state} ${JSON.stringify(unknown.left)}`);

  const runsBefore = claudeRuns().length;
  const ticks = await send("ticks", "ticks", "Massive Dynamic", undefined, "all");
  check("a box that is hers to tick is not Claude's either: the form waits, and no run of Claude's is spent on its question",
    ticks.state === "waits" && ticks.left.some((label) => /relocate to Berlin/.test(label)) && got("ticks").length === 0 && claudeRuns().length === runsBefore,
    `${ticks.state} ${JSON.stringify(ticks.left)} runs=${claudeRuns().length - runsBefore}`);

  const limited = await send("limit", "limit", "Oscorp", undefined, "all");
  const limitedAttempt = await attemptFor(form("limit", "limit"));
  check("Claude is out of its limit: nothing is made up, the form waits, and the record says why",
    limited.state === "waits" && limited.why === "missing-answers" && got("limit").length === 0 && /Claude did not answer: .*limit/i.test(limitedAttempt?.detail ?? ""),
    `${limited.state} ${limitedAttempt?.detail}`);

  /* ---- the record ---- */
  const rows = await funnel();
  check("four applications went by themselves, and only those", rows.filter((row) => /by=auto/.test(row.notes ?? "")).length === 4 && rows.length === 4,
    JSON.stringify(rows.map((row) => [row.company, row.notes])));
  // The dashboard has no postings here, so switching it on starts nothing: only where it stands is read.
  await api("/api/settings/preferences", { autoSend: true });
  const standing = (await api("/api/apply")).auto;
  check("switched on, the dashboard counts them, and holds everything until she says whether the unconfirmed one went",
    standing.on === true && standing.sentToday === 4 && standing.perDay === 15 && standing.paused?.why === "unsure" && ["Soylent", "Stark", "Cut Off Co"].includes(standing.paused.company)
      && standing.cards === "fit" && standing.answers === "mine",
    JSON.stringify(standing));
  for (const url of [form("silent", "silent"), form("stays", "stays"), form("plain", "cutoff")]) await api("/api/attempts", { url, company: "x", title: "x", result: "not-sent", by: "auto" });
  check("answered, it goes on", (await api("/api/apply")).auto.paused === null, JSON.stringify((await api("/api/apply")).auto));
  check("a choice that is not one of them is refused", (await api("/api/settings/preferences", { autoAnswers: "guess" })).error !== undefined
    && (await api("/api/settings/preferences", { autoCards: "all" })).error !== undefined);
  await api("/api/settings/preferences", { autoAnswers: "all", autoCards: "check" });
  const waiting = (await api("/api/apply")).auto;
  check("with Claude answering and Claude out, nothing is tried: every form would only stop at its questions",
    waiting.paused?.why === "claude" && /limit/i.test(waiting.paused.reason ?? "") && waiting.answers === "all" && waiting.cards === "check", JSON.stringify(waiting));
  await api("/api/settings/preferences", { autoAnswers: "mine", autoCards: "fit" });
  check("with her own answers only, Claude's limit holds nothing", (await api("/api/apply")).auto.paused === null, JSON.stringify((await api("/api/apply")).auto));
  await api("/api/settings/preferences", { autoSend: false });
  check("and off again", (await api("/api/apply")).auto.on === false);

  // The window from the start has closed by itself by now: left, and written down as hers.
  let window = getFill(held.id);
  for (let waited = 0; waited < 30_000 && ["starting", "open"].includes(window.state); waited += 250) {
    await sleep(250);
    window = getFill(held.id);
  }
  const store = new Database(DB, { readonly: true });
  const tries = store.prepare('SELECT result, "by" FROM attempts WHERE url = ? ORDER BY id').all(form("plain", "window"));
  const tried = store.prepare("SELECT COUNT(DISTINCT job_key) AS n FROM attempts").get().n;
  const kinds = store.prepare('SELECT result, COUNT(*) AS n FROM attempts WHERE "by" = \'auto\' GROUP BY result').all();
  store.close();
  check("a form she had open in a window and did not send is on record as hers, so nothing sends that card by itself",
    window.state === "left" && tries.length === 1 && tries[0].result === "left" && tries[0].by === "me" && got("window").length === 0, `${window.state} ${JSON.stringify(tries)}`);
  check("every form that was started is on record once, the four that went included: no card is ever tried twice", tried === 21, String(tried));

  check("none is left marked as still at its form, and the four that went are marked sent",
    !kinds.some((kind) => kind.result === "started") && kinds.find((kind) => kind.result === "sent")?.n === 4, JSON.stringify(kinds));

  employer.close();
  console.log(failures === 0 ? "\nAll auto checks passed." : `\n${failures} auto check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("test harness crashed:", error);
  process.exit(1);
});
