/**
 * tests/fake-claude.mjs — stands in for `claude -p` in tests/ui.mjs
 * (JOBHUNT_CLAUDE points here), so the verdict flow runs offline and costs
 * nothing. It answers the way `--output-format json --json-schema` does: one
 * JSON object with `structured_output`. A posting that names Angular is a
 * "skip", anything else an "apply" — and one that says LIMIT-TEST gets the
 * plan's usage limit, word for word as Claude Code 2.1.287 reports it.
 *
 * FAKE_CLAUDE_LOG, when set, gets one JSON line per call — the arguments, the
 * prompt and the system prompt — so the test can check what the dashboard
 * actually sent.
 */

import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  prompt += chunk;
});
process.stdin.on("end", () => {
  let system = "";
  try {
    system = readFileSync(flag("--system-prompt-file") ?? "", "utf8");
  } catch {
    // no file: logged as empty
  }
  if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, prompt, system }) + "\n");
  const reply = (output) =>
    process.stdout.write(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: JSON.stringify(output),
        structured_output: output,
        session_id: flag("--session-id"),
        total_cost_usd: 0,
        modelUsage: { "claude-test-1-0": {} },
      }),
    );
  if (prompt.includes("LIMIT-TEST")) {
    process.stdout.write(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        api_error_status: 429,
        result: "You've hit your session limit · resets 11pm (Europe/Warsaw)",
        session_id: args[args.indexOf("--session-id") + 1],
      }),
    );
    return;
  }
  // src/form-drafts.ts: the unanswered questions of a form, numbered between <form> and </form>.
  // A question with options gets its last one (the first is often "Choose…"), one that says NO-DRAFT gets nothing.
  const form = /<form>\n([\s\S]*?)\n<\/form>/.exec(prompt);
  if (form) {
    const answers = [];
    const lines = form[1].split("\n");
    for (const [at, line] of lines.entries()) {
      const question = /^(\d+)\. (.*)$/.exec(line);
      if (!question) continue;
      const options = /^\s+Options: (.*)$/.exec(lines[at + 1] ?? "");
      const answer = /NO-DRAFT/.test(question[2])
        ? ""
        : options
          ? options[1].split(" | ").at(-1)
          : `DRAFT: ${question[2].slice(0, 40)} — I built it with React and TypeScript, measured it, and shipped it to production.`;
      answers.push({ n: Number(question[1]), answer });
    }
    reply({ answers });
    return;
  }
  const skip = /angular/i.test(prompt);
  const output = {
    workMode: "remote",
    workModeQuote: "Fully remote",
    canWorkFromPoland: "yes",
    seniority: "senior",
    mainStack: [skip ? "Angular" : "React"],
    salary: "",
    matches: skip ? [] : ["React and TypeScript"],
    concerns: ["no salary stated"],
    dealbreakers: skip ? ["the main stack is Angular: “Angular 17”"] : [],
    verdict: skip ? "skip" : "apply",
    score: skip ? 10 : 90,
    summary: skip ? "Angular, not React." : "Fits: React, remote.",
    hideReason: skip ? "не тот стек" : "",
  };
  reply(output);
});
