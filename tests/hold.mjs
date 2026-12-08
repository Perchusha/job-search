/**
 * tests/hold.mjs — "Apply" end to end: a form in a Chrome window, filled with
 * what is known and left to the person; what they typed kept for the next form.
 *
 * Run: npm run test:hold
 *
 * Everything real except the person and the employer: the runner
 * (src/apply-runner.ts) starts scripts/apply.mjs --hold on installed Chrome
 * (headless here), which talks to a dashboard of its own on a spare port with
 * a throwaway database. The employer is a page served from this file, and that
 * page also plays the person — types the answers nothing knew, reads the
 * drafts, presses Submit — because nobody sits at a test's window. Claude's
 * drafts come from tests/fake-claude.mjs. Offline; without Chrome it skips.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.TEST_PORT ?? 4398);
const BASE = `http://127.0.0.1:${PORT}`;
const DIR = mkdtempSync(join(tmpdir(), "job-hunt-hold-"));
const DB = join(DIR, "jobs.db");
const OPENED = join(DIR, "opened.txt");

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/* ------------------------------------------------------------------ */
/* The employer, and the person at the window                          */
/* ------------------------------------------------------------------ */

const FULL = `
  <label>First name <input name="first" required></label>
  <label>Last name <input name="last" required></label>
  <label>Email <input name="email" type="email" required></label>
  <label>Phone <input name="phone" type="tel"></label>
  <label>Resume/CV <input name="cv" type="file" required></label>
  <label>Create a password <input name="password" type="password"></label>
  <label>What is your favourite programming font? <input name="font"></label>
  <label>Shoe size (NO-DRAFT) <input name="shoe" required></label>
  <label>Which board game do you play most? <input name="game"></label>
  <label for="why">Why do you want to work at Acme Robotics?</label>
  <textarea id="why" name="why"></textarea>
  <label for="bug">Describe the hardest bug you have fixed</label>
  <textarea id="bug" name="bug" required></textarea>
  <fieldset>
    <legend>Do you enjoy pair programming?</legend>
    <label><input type="radio" name="pair" value="y" required> Yes</label>
    <label><input type="radio" name="pair" value="n"> No</label>
  </fieldset>
  <label>Preferred editor
    <select name="editor" required><option value="">Choose…</option><option value="vim">Vim</option><option value="code">VS Code</option></select>
  </label>
  <label>Are you legally authorized to work in Poland?
    <select name="permit"><option value="">Choose…</option><option value="y">Yes</option><option value="n">No</option></select>
  </label>
  <label><input type="checkbox" name="consent" required> I agree to the privacy policy</label>`;

const SHORT = `
  <label>First name <input name="first" required></label>
  <label>Last name <input name="last" required></label>
  <label>Email <input name="email" type="email" required></label>
  <label>Resume/CV <input name="cv" type="file" required></label>
  <label>Which card game do you play most? <input name="card"></label>`;

/** The person: what they do at the window, by ?person=. Runs in the page. */
const PERSON = `
  const who = new URLSearchParams(location.search).get("person");
  const form = document.querySelector("form");
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const until = async (test) => { while (!test()) await wait(150); };
  const type = (name, text) => {
    const field = form.elements[name];
    field.focus();
    field.value = text;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const state = () => Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, typeof value === "string" ? value : value.name]));
  let codeAsked = false;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (who === "code" && !codeAsked) {
      // This employer e-mails a code before it takes the application; I type it and press Submit again.
      codeAsked = true;
      const note = document.createElement("p");
      note.textContent = "A verification code was sent to jane.doe@example.com.";
      const label = document.createElement("label");
      label.textContent = "Enter the code sent to your email ";
      const box = document.createElement("input");
      box.name = "code";
      label.append(box);
      const button = document.createElement("button");
      button.type = "submit";
      button.textContent = "Submit";
      form.replaceChildren(note, label, button);
      await wait(3500);
      await fetch("/before?person=code", { method: "POST", body: JSON.stringify({ codeBefore: box.value, marked: box.getAttribute("data-jh-fill") }) });
      type("code", "A1B2C3D4");
      await wait(300);
      form.requestSubmit();
      return;
    }
    const sent = state();
    await fetch("/submitted?person=" + who, { method: "POST", body: JSON.stringify(sent) });
    // "fails": the employer's page says nothing after Submit, and the form stays.
    if (who !== "fails") {
      const thanks = document.createElement("h1");
      thanks.textContent = "Thank you for applying!";
      const more = document.createElement("p");
      more.textContent = "We have your application and will be in touch.";
      document.body.replaceChildren(thanks, more);
    }
  });
  (async () => {
    if (who === "reads") return; // looks at the form and closes the window
    if (who === "sends") {
      // What nothing knew is left to me, outlined: I type it.
      await until(() => document.querySelector('[data-jh-fill="todo"]'));
      type("shoe", "43");
      type("game", "Carcassonne");
      // The drafts arrive a little later: I read them and leave them as they are.
      await until(() => document.querySelectorAll('[data-jh-fill="draft"]').length >= 3);
    } else if (who === "resends") {
      // The second form with the same questions: nothing to type.
      await until(() => document.querySelector('[data-jh-fill="draft"]'));
    } else if (who === "fails") {
      await until(() => document.querySelector('[data-jh-fill="done"]'));
      await wait(1500);
      type("card", "Bridge");
    } else if (who === "code") {
      await until(() => document.querySelector('[data-jh-fill="done"]'));
    }
    await wait(2500);
    const badge = document.getElementById("jh-badge");
    await fetch("/before?person=" + who, { method: "POST", body: JSON.stringify({
      marks: [...document.querySelectorAll("[data-jh-fill]")].map((el) => (el.name || el.querySelector("input,select,textarea")?.name || el.tagName) + ":" + el.getAttribute("data-jh-fill")),
      badge: badge?.shadowRoot?.textContent ?? "",
      // Drawn, not only marked: the page's own policy forbids inline styles and scripts.
      drawn: [getComputedStyle(form.elements.first).outlineStyle, badge ? getComputedStyle(badge).position : "", badge ? getComputedStyle(badge.shadowRoot.querySelector(".b")).borderRadius : ""],
    }) });
    form.requestSubmit();
  })();`;

const page = (fields) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Senior Frontend Engineer</title></head>
<body><h1>Senior Frontend Engineer</h1><p>Thank you for your interest in this role. Remote, React and TypeScript.</p>
<form novalidate>${fields}<button type="submit">Submit application</button></form>
<script src="/person.js"></script></body></html>`;
// As strict as an employer's site gets: nothing inline, no string turned into markup or script.
const POLICY = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; require-trusted-types-for 'script'";

/** What each person sent, and what their form looked like just before. */
const submitted = new Map();
const before = new Map();

const employer = createServer((request, response) => {
  const url = new URL(request.url, "http://x");
  if (request.method === "POST") {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const who = url.searchParams.get("person");
      const target = url.pathname === "/submitted" ? submitted : before;
      target.set(who, [...(target.get(who) ?? []), JSON.parse(body)]);
      response.writeHead(204).end();
    });
    return;
  }
  if (url.pathname === "/person.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(PERSON);
    return;
  }
  const html =
    url.pathname === "/job/full" ? page(FULL)
      : url.pathname === "/job/short" || url.pathname === "/job/code" ? page(SHORT)
        : url.pathname === "/job/none" ? "<!doctype html><title>Careers</title><h1>Careers</h1><p>No openings right now.</p>"
          : null;
  response.writeHead(html ? 200 : 404, { "content-type": "text/html; charset=utf-8", "content-security-policy": POLICY }).end(html ?? "not found");
});

/* ------------------------------------------------------------------ */
/* The dashboard the window reports to                                 */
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
    console.log(`SKIP  Chrome did not start here (${String(error.message).split("\n")[0]}): the fill window needs it`);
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
  const server = startDashboard();
  process.on("exit", () => {
    server.kill();
    try { rmSync(DIR, { recursive: true, force: true }); } catch { /* Chrome may still hold a profile for a moment */ }
  });
  if (!(await up())) {
    console.log("FAIL  dashboard did not start");
    process.exit(1);
  }

  // Jane Doe applies; her CV is a file of this test's.
  const profile = JSON.parse(readFileSync(join(".claude", "skills", "job-apply", "profile.example.json"), "utf8"));
  profile.cvPath = join(DIR, "Jane Doe CV.pdf");
  writeFileSync(profile.cvPath, "%PDF-1.4\n% a test CV\n");
  writeFileSync(join(DIR, "profile.json"), JSON.stringify(profile));
  Object.assign(process.env, {
    JOBHUNT_DB: DB,
    JOBHUNT_PROFILE: join(DIR, "profile.json"),
    JOBHUNT_OPENER: join(process.cwd(), "tests", "fake-opener.mjs"),
    FAKE_OPENER_LOG: OPENED,
    JH_HOLD_HEADLESS: "1",
    JH_HOLD_CLOSE_MS: "300",
  });
  const { startFill, getFill, openFills, fillable } = await import("../src/apply-runner.ts");

  check("LinkedIn, a board with its own form and an account site keep the plain link; an employer's form gets the window",
    !fillable("https://www.linkedin.com/jobs/view/1") && !fillable("https://nofluffjobs.com/job/x") && !fillable("https://acme.wd3.myworkdayjobs.com/x")
      && !fillable("https://news.ycombinator.com/item?id=1") && !fillable("https://jobicy.com/jobs/1-x") && !fillable("https://jobs.dou.ua/companies/acme/vacancies/1/")
      && fillable("https://jobs.ashbyhq.com/acme/1") && fillable("https://justjoin.it/job-offer/x") && fillable(`${SITE}/job/full`));

  // An answer from an earlier form, at another company: the same question is not asked of her again.
  const earlier = await api("/api/answers/typed", {
    company: "Earlier Co",
    key: "earlier",
    typed: [
      { label: "What is your favourite programming font?", type: "text", options: [], answer: "Iosevka" },
      { label: "Email", type: "email", options: [], answer: "typo@example.com" },
      { label: "Why do you want to work at Earlier Co?", type: "textarea", options: [], answer: "Because Earlier Co builds the tools I use every day, and I would like to work on them with you." },
    ],
  });
  check("an earlier form's answers are kept, who she is aside", earlier.kept === 2 && earlier.questions.length === 2, JSON.stringify(earlier));

  const job = (path, company) => ({ url: `${SITE}${path}`, title: "Senior Frontend Engineer", company, source: "manual", location: "Remote", salary: null, postedAt: null, pay: [] });
  const start = (name, path, company, maxMs) => {
    process.env.JH_HOLD_MAX_MS = String(maxMs);
    const run = startFill(`test:${name}`, job(path, company), BASE);
    return { name, id: run.id, seen: [run], first: run };
  };
  /** Follows the runs until each has ended, keeping every state they passed through. */
  const follow = async (runs, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let open = 0;
      for (const run of runs) {
        const now = getFill(run.id);
        if (JSON.stringify(now) !== JSON.stringify(run.seen.at(-1))) run.seen.push(now);
        if (now.state === "starting" || now.state === "open") open += 1;
      }
      if (open === 0 || Date.now() > deadline) return;
      await sleep(250);
    }
  };
  const last = (run) => run.seen.at(-1);
  const ever = (run, test) => run.seen.some(test);

  /* ---- three windows at once, and a fourth that has none ---- */
  const sends = start("sends", "/job/full?person=sends", "Acme Robotics", 90_000);
  const reads = start("reads", "/job/full?person=reads", "Initech", 22_000);
  const fails = start("fails", "/job/short?person=fails", "Hooli", 24_000);
  const fourth = start("fourth", "/job/short?person=reads", "Umbrella", 20_000);
  check("a card's window starts at once and is on the list of open forms",
    sends.first.state === "starting" && openFills().length === 3, `${sends.first.state}, ${openFills().length} open`);
  check("asked twice, a card still has one window", startFill("test:sends", job("/job/full?person=sends", "Acme Robotics"), BASE).id === sends.id);
  check("a fourth form has no window: its posting opens in the browser instead",
    fourth.first.state === "byhand" && /3/.test(fourth.first.reason ?? ""), `${fourth.first.state}: ${fourth.first.reason}`);
  await follow([sends, reads, fails], 120_000);

  /* ---- the one that was sent ---- */
  const open = sends.seen.filter((run) => run.state === "open");
  check("the window is handed over with the known fields filled", open.length > 0 && open[0].filled >= 6 && open[0].formUrl === `${SITE}/job/full?person=sends`,
    JSON.stringify(open[0] ?? last(sends)));
  check("what nothing knew is left to the person, in the form's own words",
    ever(sends, (run) => run.left.includes("Shoe size (NO-DRAFT)")), JSON.stringify(open[0]?.left));
  check("Claude drafts the open questions while she types", ever(sends, (run) => run.drafting > 0) && ever(sends, (run) => run.drafts >= 3),
    JSON.stringify(sends.seen.map((run) => [run.drafting, run.drafts])));
  check("a field she filled in is no longer left to her", ever(sends, (run) => run.state === "open" && run.left.length === 0 && run.drafts >= 3));
  check("sent by her, seen by the window: the run ends as applied", last(sends).state === "applied", JSON.stringify(last(sends)));

  const sent = submitted.get("sends") ?? [];
  const form = sent[0] ?? {};
  check("the form went out once, and by her hand", sent.length === 1, String(sent.length));
  check("who she is came from the profile", form.first === "Jane" && form.last === "Doe" && form.email === "jane.doe@example.com" && form.phone === "+48 500 000 000" && form.cv === "Jane Doe CV.pdf",
    JSON.stringify(form));
  check("a question answered on an earlier form came filled in", form.font === "Iosevka", String(form.font));
  check("her own answers went as she typed them", form.shoe === "43" && form.game === "Carcassonne", `${form.shoe}, ${form.game}`);
  check("what she wrote to one company about itself is not put into another's form", form.why === "", String(form.why));
  check("the drafts went as Claude wrote them: a text, and for a choice one of its options",
    /^DRAFT: Describe the hardest bug/.test(form.bug ?? "") && form.pair === "n" && form.editor === "code", JSON.stringify([form.bug, form.pair, form.editor]));
  check("the consent is ticked, and no password is made up", form.consent === "on" && form.password === "", JSON.stringify([form.consent, form.password]));
  const marks = (before.get("sends") ?? [])[0] ?? { marks: [], badge: "", drawn: [] };
  check("each field shows what happened to it: filled, a draft to read, or hers",
    marks.marks.includes("first:done") && marks.marks.includes("font:done") && marks.marks.includes("bug:draft") && marks.marks.includes("editor:draft")
      && !marks.marks.some((mark) => mark.startsWith("shoe:")) && !marks.marks.some((mark) => mark.startsWith("cv:")),
    marks.marks.join(" "));
  check("the outlines and the badge are drawn even where the page forbids inline styles and scripts",
    marks.drawn[0] === "solid" && marks.drawn[1] === "fixed" && marks.drawn[2] === "16px", JSON.stringify(marks.drawn));
  check("the window's badge counts them and says who sends", /filled in/.test(marks.badge) && /drafts? to read/.test(marks.badge) && /nothing here presses Submit/.test(marks.badge), marks.badge);
  // A form on its own says nothing of the posting it is for: several windows open, and she cannot tell them apart.
  check("and names the posting the form is for: the company and the role", marks.badge.includes("Acme Robotics · Senior Frontend Engineer"), marks.badge);

  const funnel = (await api("/api/applications")).applications;
  const applied = funnel.filter((row) => row.company === "Acme Robotics");
  check("the application is in the funnel, marked as sent by her", applied.length === 1 && applied[0].url === `${SITE}/job/full?person=sends` && /by=me/.test(applied[0].notes ?? ""),
    JSON.stringify(applied.map((row) => [row.url, row.notes])));

  const bank = () => api("/api/answers").then((body) => new Map(body.answers.map((row) => [row.question, row])));
  let answers = await bank();
  const kept = (question) => answers.get(question);
  check("what she typed is kept: a short fact to fill in as it is",
    kept("Shoe size (NO-DRAFT)")?.answer === "43" && kept("Shoe size (NO-DRAFT)")?.reuse === "sure" && kept("Which board game do you play most?")?.answer === "Carcassonne",
    JSON.stringify([...answers.keys()]));
  check("a long answer is kept as a draft to read next time, a choice as the option's words",
    kept("Describe the hardest bug you have fixed")?.reuse === "draft" && kept("Do you enjoy pair programming?")?.answer === "No" && kept("Preferred editor")?.answer === "VS Code",
    JSON.stringify([kept("Describe the hardest bug you have fixed")?.reuse, kept("Do you enjoy pair programming?")?.answer, kept("Preferred editor")?.answer]));
  check("not kept: her name and e-mail, the password, the consent, the CV",
    ![...answers.keys()].some((question) => /name|email|password|privacy|resume/i.test(question)), [...answers.keys()].join(" | "));
  check("a question a rule answered, read and sent as it was, is hers from now on: an unattended run answers a question no other way",
    form.permit === "y" && kept("Are you legally authorized to work in Poland?")?.answer === "Yes" && kept("Are you legally authorized to work in Poland?")?.reuse === "sure",
    JSON.stringify([form.permit, kept("Are you legally authorized to work in Poland?")]));
  check("a named field the profile filled is not kept, sent as it was or not", ![...answers.keys()].some((question) => /phone/i.test(question)));
  check("the run says how many answers it kept", last(sends).learned === 6, String(last(sends).learned));
  check("the answer that was reused is counted as used", kept("What is your favourite programming font?")?.used >= 1, String(kept("What is your favourite programming font?")?.used));

  /* ---- the one she only read ---- */
  check("a window she closes without sending ends as left, and nothing was sent from it",
    last(reads).state === "left" && !submitted.has("reads") && ever(reads, (run) => run.state === "open" && run.drafts >= 3), JSON.stringify(last(reads)));
  check("and it is not in the funnel", !funnel.some((row) => row.company === "Initech"));

  /* ---- Submit pressed, no confirmation ---- */
  check("Submit pressed and nothing confirmed: the run is unsure, and the funnel is hers to decide",
    last(fails).state === "unsure" && (submitted.get("fails") ?? []).length === 1 && !(await api("/api/applications")).applications.some((row) => row.company === "Hooli"),
    JSON.stringify(last(fails)));
  check("what she typed there is kept all the same", kept("Which card game do you play most?")?.answer === "Bridge" && last(fails).learned === 1, String(last(fails).learned));
  // Both are written down as forms she had in front of her, so nothing sends those cards by itself;
  // only the unanswered question is something to come back to.
  const hers = (await api("/api/attempts")).attempts;
  check("the question stays on record for her, and the form she only read is nothing to come back to",
    hers.some((attempt) => attempt.company === "Hooli" && attempt.result === "unsure" && attempt.by === "me") && !hers.some((attempt) => attempt.company === "Initech"),
    JSON.stringify(hers.map((attempt) => [attempt.company, attempt.result, attempt.by])));

  /* ---- the same questions at another company: nothing left to type ---- */
  const again = start("again", "/job/full?person=resends", "Globex", 90_000);
  const code = start("code", "/job/code?person=code", "Soylent", 90_000);
  await follow([again, code], 90_000);
  const second = (submitted.get("resends") ?? [])[0] ?? {};
  check("the next form with the same questions needs nothing typed", last(again).state === "applied" && second.shoe === "43" && second.game === "Carcassonne" && second.pair === "n" && second.editor === "code" && second.permit === "y",
    JSON.stringify([last(again).state, second.shoe, second.game, second.pair, second.editor, second.permit]));
  check("her long answer comes back as a draft to read, not as a new one from Claude",
    second.bug === form.bug && ever(again, (run) => run.drafts === 1) && !ever(again, (run) => run.drafting > 0), JSON.stringify(again.seen.map((run) => [run.drafting, run.drafts])));
  const marksAgain = (before.get("resends") ?? [])[0] ?? { marks: [] };
  check("and is marked as one", marksAgain.marks.includes("bug:draft") && marksAgain.marks.includes("shoe:done"), marksAgain.marks.join(" "));
  check("nothing new was learned from a form she only read", last(again).learned === 0, String(last(again).learned));

  /* ---- an e-mailed code between Submit and the confirmation ---- */
  const codeStep = (before.get("code") ?? []).find((entry) => "codeBefore" in entry) ?? {};
  check("the box for an e-mailed code is hers alone: not filled, though its label names the e-mail, and not marked",
    codeStep.codeBefore === "" && codeStep.marked === null, JSON.stringify(codeStep));
  check("the application counts once she has typed the code and the page confirms, not at the first Submit",
    last(code).state === "applied" && (submitted.get("code") ?? [])[0]?.code === "A1B2C3D4", JSON.stringify([last(code).state, submitted.get("code")]));
  check("and the code is not kept as an answer", ![...(await bank()).keys()].some((question) => /code/i.test(question)), [...(await bank()).keys()].join(" | "));
  check("all three applications are in the funnel", (await api("/api/applications")).applications.filter((row) => /by=me/.test(row.notes ?? "")).length === 3);

  /* ---- no form on the page ---- */
  const none = start("none", "/job/none", "Vandelay", 20_000);
  await follow([none], 60_000);
  check("a page with no form to fill ends as the posting opened in the browser", last(none).state === "byhand" && /no form/.test(last(none).reason ?? ""), JSON.stringify(last(none)));
  await sleep(600);
  const opened = existsSync(OPENED) ? readFileSync(OPENED, "utf8").trim().split("\n") : [];
  check("the browser was given exactly those two postings", opened.length === 2 && opened.includes(`${SITE}/job/short?person=reads`) && opened.includes(`${SITE}/job/none`), opened.join(" "));

  answers = await bank();
  const removed = await api("/api/answers", { id: kept("Shoe size (NO-DRAFT)").id }, "DELETE");
  check("an answer can be taken out of the bank again", removed.ok === true && !(await bank()).has("Shoe size (NO-DRAFT)"));

  employer.close();
  console.log(failures === 0 ? "\nAll hold checks passed." : `\n${failures} hold check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

await main();
