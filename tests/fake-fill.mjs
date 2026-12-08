/**
 * tests/fake-fill.mjs — stands in for scripts/apply.mjs in tests/ui.mjs
 * (JOBHUNT_FILL_SCRIPT points here): no Chrome and no form.
 *
 * --hold: it says what a held window says, one JSON line at a time, and ends
 * the way the file named by FAKE_FILL_PLAN tells it to: "applied" (after
 * recording the application, as the real one does), "unsure", "left", or a
 * result that sends the posting to the browser instead ("needs-account",
 * "board-form", "no-form").
 *
 * --auto: an unattended run. The file named by FAKE_AUTO_PLAN holds a JSON
 * object, company → how its run ends: "applied" (recorded with by=auto and the
 * answers that went), "missing-answers" (with two questions), "unsure", "dies"
 * (Submit announced, then no result at all), or any other result word. A
 * company not named there gets "missing-answers". Each run is also written to
 * FAKE_AUTO_LOG, a line per run, so a test can tell which cards were tried and
 * whether Claude was to answer (--claude).
 *
 * tests/hold.mjs and tests/auto.mjs run the real script against a real form.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const say = (line) => console.log(JSON.stringify(line));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const read = (file) => (file && existsSync(file) ? readFileSync(file, "utf8").trim() : "");

/** An unattended run: one line (two, when Submit is announced first), then the end. The exit code is set, not forced: a forced exit can cut the line short. */
async function auto() {
  let plans = {};
  try {
    plans = JSON.parse(read(process.env.FAKE_AUTO_PLAN) || "{}");
  } catch {
    // a plan half written: every company gets the default
  }
  const company = flag("--company") ?? "";
  const plan = plans[company] ?? "missing-answers";
  const claude = flag("--claude") ?? null;
  if (process.env.FAKE_AUTO_LOG) appendFileSync(process.env.FAKE_AUTO_LOG, `${JSON.stringify({ company, key: flag("--key"), plan, claude })}\n`);
  const applyUrl = `${args[0]}/application`;
  const filled = ["First name ← Jane", "Last name ← Doe", "Email ← jane.doe@example.com", "Resume/CV ← CV"];
  const sent = [
    { label: "First name", value: "Jane" },
    { label: "Last name", value: "Doe" },
    { label: "Email", value: "jane.doe@example.com" },
    { label: "Resume/CV", value: "Jane Doe CV.pdf" },
    { label: "Expected salary (PLN, B2B)", value: "25000" },
  ];
  // Long enough for a page that asks once a second to see the run at work (FAKE_AUTO_MS: longer, for a test that looks).
  await sleep(Number(process.env.FAKE_AUTO_MS ?? 1500));
  if (plan === "applied") {
    say({ event: "submit" });
    const response = await fetch(`${process.env.JOBHUNT_URL}/api/applications`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: flag("--url"), title: flag("--title"), company, source: flag("--source") ?? "manual", notes: "sent: route=test by=auto", answers: sent }),
    });
    const body = await response.json().catch(() => ({}));
    say({ result: "applied", funnel: body.application ? `#${body.application.id} ${body.result}` : `NOT RECORDED: ${response.status}`, filled, sent, applyUrl });
  } else if (plan === "missing-answers") {
    say({
      result: "missing-answers",
      missing: [
        { label: "Which of our products have you used?", question: "Which of our products have you used?", type: "text", options: [] },
        { label: "Are you willing to travel twice a year?", question: "Are you willing to travel twice a year?", type: "radio", options: ["Yes", "No"] },
      ],
      filled,
      applyUrl,
    });
    process.exitCode = 2;
  } else if (plan === "dies") {
    say({ event: "submit" });
    process.exitCode = 1;
  } else {
    if (plan === "unsure") say({ event: "submit" });
    say({ result: plan, reason: "said by the test", filled, applyUrl });
    process.exitCode = 3;
  }
}

/** A held window. */
async function hold() {
  const plan = read(process.env.FAKE_FILL_PLAN) || "applied";
  if (!["applied", "unsure", "left"].includes(plan)) {
    say({ result: plan, reason: "said by the test" });
    process.exitCode = 4;
    return;
  }
  const formUrl = `${args[0]}/application`;
  say({ event: "window", formUrl });
  await sleep(300);
  say({ event: "handed", formUrl, filled: 7, left: ["Why do you want this role?"], drafts: 1, drafting: 2 });
  await sleep(1200);
  say({ event: "handed", formUrl, filled: 9, left: [], drafts: 3, drafting: 0 });
  await sleep(400);
  if (plan === "applied") {
    await fetch(`${process.env.JOBHUNT_URL}/api/applications`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: flag("--url"), title: flag("--title"), company: flag("--company"), source: flag("--source") ?? "manual", notes: "sent: route=test by=me" }),
    });
    say({ result: "applied", funnel: "recorded", learned: 2, filled: 9 });
  } else {
    say({ result: plan });
  }
}

await (args.includes("--auto") ? auto() : hold());
