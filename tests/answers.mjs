/**
 * Offline checks for the answers kept from application forms
 * (src/form-answers.ts): what is kept, how it comes back, and what never is.
 * A throwaway database, no network.
 *
 *   node --import tsx tests/answers.mjs
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "job-hunt-answers-"));
process.env.JOBHUNT_DB = join(DIR, "jobs.db");
const { answerSamples, classify, knownAnswers, labelKey, learnAnswers } = await import("../src/form-answers.ts");
const { closeDb, deleteFormAnswer, listFormAnswers } = await import("../src/db.ts");

let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

/* ---- one question, however a form dresses it ---- */
check("a question is the same with or without its star, case and punctuation",
  labelKey("How many years of Next.js? *") === labelKey("how many years of next js (required)"), labelKey("How many years of Next.js? *"));
check("the company's own name is taken out of the question",
  labelKey("Why do you want to work at Acme?", "Acme") === labelKey("Why do you want to work at Globex Sp. z o.o.?", "Globex Sp. z o.o.")
    && labelKey("Why Acme?", "Acme") === "why {company}",
  `${labelKey("Why do you want to work at Acme?", "Acme")} / ${labelKey("Why do you want to work at Globex Sp. z o.o.?", "Globex Sp. z o.o.")}`);
check("but only as a whole word: Meta is not in metadata", labelKey("How do you store metadata?", "Meta") === "how do you store metadata");
check("C#, C++ and a currency stay in the question", labelKey("Years of C#?") !== labelKey("Years of C?") && labelKey("Rate in $?").includes("$"));

/* ---- what is kept, and how it comes back ---- */
const kind = (label, answer, more = {}, company = "Acme") => {
  const found = classify({ label, answer, type: "text", options: [], ...more }, company);
  return found ? `${found.control}/${found.reuse}` : null;
};
const LONG = "I led the move from a monolith to services, kept the old API alive behind a proxy, and cut the release from a day to twenty minutes. ".repeat(2);
check("a short fact is filled in as it is next time", kind("How many years of Next.js?", "5") === "text/sure");
check("a choice too, in the option's own words", kind("Preferred editor", "VS Code", { type: "select", options: ["Vim", "VS Code"] }) === "choice/sure");
check("a long answer to a general question comes back as a draft to read", kind("Describe the most complex app you worked on", LONG, { type: "textarea" }) === "long/draft");
check("a short answer in a big box is still a draft: a box asks for sentences", kind("Describe your testing approach", "Unit first.", { type: "textarea" }) === "long/draft");
check("“Why us?” is material for Claude, never filled into another form",
  kind("Why do you want to work at Acme?", LONG, { type: "textarea" }) === "long/material" && kind("Cover letter", LONG, { type: "textarea" }) === "long/material"
    && kind("Additional information", LONG, { type: "textarea" }) === "long/material");
check("so is any long answer that names the company", kind("Describe a product you admire", `${LONG} That is why Acme's editor is the one I use.`, { type: "textarea" }) === "long/material");
check("a one-word reply to “Why us?” is not kept at all", kind("Why us?", "Money") === null);

/* ---- what is never kept ---- */
for (const [what, label, answer, more] of [
  ["a name", "First name", "Jane"],
  ["an e-mail", "E-mail address", "jane@example.com"],
  ["a phone", "Phone number", "+48 500 000 000"],
  ["a profile link", "LinkedIn profile", "https://linkedin.com/in/jane"],
  ["a user name", "Username", "jane"],
  ["pay", "What are your salary expectations?", "25 000 PLN"],
  ["a rate", "Expected hourly rate", "170"],
  ["whether I applied before", "Have you previously applied to us?", "No", { type: "select", options: ["Yes", "No"] }],
  ["a password", "Create a password", "hunter2", { type: "password" }],
  ["an e-mailed code", "Security code", "A1B2C3D4"],
  ["a postal code", "Postal code", "00-001"],
  ["a date", "When can you start?", "2026-12-01"],
  ["a date field", "Earliest start", "soon", { type: "date" }],
  ["gender", "Gender", "Male", { type: "select", options: ["Male", "Female", "Decline"] }],
  ["a date of birth", "Date of birth", "1 Jan 1990"],
  ["a consent", "Do you agree to the privacy policy?", "Yes", { type: "radio", options: ["Yes", "No"] }],
  ["a tick box", "Subscribe to the newsletter", "on", { type: "checkbox" }],
  ["an empty answer", "Favourite editor", "   "],
]) {
  check(`never kept: ${what}`, kind(label, answer, more ?? {}) === null, String(kind(label, answer, more ?? {})));
}
check("but “a piece of code you are proud of” and “rate yourself” are questions like any other",
  kind("Link to a piece of code you are proud of", "https://example.com/x") === "text/sure" && kind("Rate your TypeScript from 1 to 5", "5") === "text/sure");

/* ---- learning from one form ---- */
const first = learnAnswers(
  [
    { label: "How many years of Next.js? *", type: "text", options: [], answer: "5" },
    { label: "Preferred editor", type: "select", options: ["Vim", "VS Code"], answer: "VS Code" },
    { label: "Describe the most complex app you worked on", type: "textarea", options: [], answer: LONG },
    { label: "Why do you want to work at Acme?", type: "textarea", options: [], answer: LONG },
    { label: "First name", type: "text", options: [], answer: "Jane" },
    // A work-history block: which "Company" is it?
    { label: "Company", type: "text", options: [], answer: "Example Corp" },
    { label: "Company", type: "text", options: [], answer: "Previous Ltd" },
  ],
  { company: "Acme", jobKey: "acme:1" },
);
check("one form's answers: the four that travel are kept, the name and the label used twice are not",
  first.kept === 4 && listFormAnswers().length === 4, JSON.stringify(first.questions));
const again = learnAnswers([{ label: "how many years of next js", type: "text", options: [], answer: "5" }], { company: "Globex" });
check("the same answer again is nothing new", again.kept === 0 && listFormAnswers().length === 4);
const changed = learnAnswers([{ label: "How many years of Next.js?", type: "text", options: [], answer: "6" }], { company: "Globex" });
check("a different answer to the same question replaces the old one",
  changed.kept === 1 && listFormAnswers().length === 4 && listFormAnswers().find((row) => row.label_key === labelKey("How many years of Next.js?"))?.answer === "6");

/* ---- what the next form gets ---- */
const known = knownAnswers(
  [
    { label: "How many years of Next.js? (required)", type: "text", options: [] },
    { label: "Preferred editor", type: "select", options: ["Emacs", "vs code", "Vim"] },
    { label: "Describe the most complex app you worked on", type: "textarea", options: [] },
    { label: "Why do you want to work at Globex?", type: "textarea", options: [] },
    { label: "A question never asked before", type: "text", options: [] },
  ],
  "Globex",
);
check("the next form gets the fact, the choice and the draft under its own labels",
  known["How many years of Next.js? (required)"]?.answer === "6" && known["How many years of Next.js? (required)"]?.reuse === "sure"
    && known["Preferred editor"]?.answer === "VS Code" && known["Describe the most complex app you worked on"]?.reuse === "draft",
  JSON.stringify(Object.keys(known)));
check("never the answer written for another company, and nothing for a new question",
  !("Why do you want to work at Globex?" in known) && !("A question never asked before" in known));
check("a remembered choice the new dropdown does not offer is left out",
  !("Preferred editor" in knownAnswers([{ label: "Preferred editor", type: "select", options: ["Emacs", "Vim"] }], "Globex")));
check("a remembered choice fills a plain text field as words",
  knownAnswers([{ label: "Preferred editor", type: "text", options: [] }], "Globex")["Preferred editor"]?.answer === "VS Code");
const used = listFormAnswers().find((row) => row.question === "Preferred editor");
check("each reuse is counted", used?.used === 2 && Boolean(used?.used_at), JSON.stringify([used?.used, used?.used_at]));

const samples = answerSamples();
check("Claude gets the long answers as samples, the one written for a company included",
  samples.length === 2 && samples.every((sample) => sample.answer.length > 100) && samples.some((sample) => /Why do you want/.test(sample.question)));
check("an answer can be removed, once", deleteFormAnswer(used.id) === true && deleteFormAnswer(used.id) === false && listFormAnswers().length === 3);

closeDb?.();
try {
  rmSync(DIR, { recursive: true, force: true });
} catch {
  // Windows may hold the file a moment longer
}
console.log(failed === 0 ? "\nANSWER TESTS PASSED" : `\n${failed} ANSWER TEST(S) FAILED`);
if (failed > 0) process.exitCode = 1;
