#!/usr/bin/env node
/**
 * apply.mjs — fill and submit one job application with Playwright on the
 * installed Chrome, then record it in the funnel. No screenshots reach the
 * model: the script prints a field→value map and one result line.
 *
 *   node scripts/apply.mjs <applyUrl> --url <postingUrl> --company ".." --title ".." [--source indeed]
 *                          [--cover <file|text>] [--answers <json file>] [--dry-run] [--headed]
 *   node scripts/apply.mjs --remember "<label substring>" "<answer>"   add to the answer bank
 *                          [--posted <iso date>]   the posting's date, stored with the application
 *                          [--contract uop|b2b]   the posting's contract type, when known: picks
 *                                                 the gross UoP or the net B2B salary figure
 *                          [--pay <json>]         the posting's pay ranges (PayRange[]): a salary
 *                                                 field asks for their top where it beats mine
 *                          [--office-ok]          a giant's office in Warsaw (profile.ts OFFICE_OK):
 *                                                 LinkedIn's Hybrid/On-site tag is no reason to stop
 *   node scripts/apply.mjs --login            # opens a window on linkedin.com; log in, then close it
 *   node scripts/apply.mjs <applyUrl> --hold --url .. --company .. --title .. [--key <job key>]
 *                          [--profile-dir <dir>] [--lang en|ru]
 *                          fill the form in a visible window and hand it over: nothing is
 *                          submitted, the person finishes the form and presses Submit. The
 *                          window is watched until then: a confirmed application is recorded
 *                          in the funnel, and what the person typed by hand is kept as answers
 *                          for the next form. This is what the dashboard's "Apply" runs
 *                          (src/apply-runner.ts); see holdWindow() below.
 *   node scripts/apply.mjs <applyUrl> --auto --url .. --company .. --title .. [--profile-dir <dir>]
 *                          send it with nobody reading the form first, and only when there is
 *                          nothing in it to decide: what the dashboard does by itself for the
 *                          cards Claude calls a fit, once that is switched on in Settings →
 *                          Forms (src/apply-runner.ts startAuto). Stricter than a plain run —
 *                          see "Sent with nobody reading it" below — and it leaves recording
 *                          what did not go to its caller.
 *
 * Exit codes: 0 submitted (or dry run ok) · 2 required field has no answer
 * (the JSON on stdout lists them; put answers in --answers and re-run) ·
 * 3 submit failed (validation errors / no confirmation) · 4 needs an account
 * or a CAPTCHA, takes applications only through the board's own form
 * ("board-form"), or is closed — apply by hand.
 *
 * A job board's page is not the employer's form: boardTarget() first asks the
 * board where its Apply leads, and the script fills that form instead.
 *
 * Answers come from .claude/skills/job-apply/profile.json via label rules in
 * answerFor(). A label that matches nothing is left empty when optional and
 * reported when required. The script never creates accounts, never types
 * passwords, never solves CAPTCHAs.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join, resolve as resolvePath } from "node:path";
import { chromium } from "playwright";

const ROOT = resolvePath(new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
// JOBHUNT_PROFILE: another person's facts for one run (tests/hold.mjs fills its form as Jane Doe).
const PROFILE_FILE = process.env["JOBHUNT_PROFILE"]?.trim() || join(ROOT, ".claude/skills/job-apply/profile.json");
if (!existsSync(PROFILE_FILE)) {
  console.error(`No ${PROFILE_FILE}: copy profile.example.json beside it and fill in your own facts.`);
  process.exit(1);
}
const PROFILE = JSON.parse(readFileSync(PROFILE_FILE, "utf8"));
// LinkedIn keeps its login in `chrome-profile` (see --login); every other board runs in a
// second profile so an open LinkedIn window never blocks an application elsewhere.
const USER_DATA = join(homedir(), ".job-hunt", "chrome-profile");
const USER_DATA_ATS = join(homedir(), ".job-hunt", "chrome-profile-ats");
// JOBHUNT_SHOTS: where the screenshots go for one run (tests/auto.mjs keeps its own out of mine).
const SHOTS = process.env["JOBHUNT_SHOTS"]?.trim() || join(homedir(), ".job-hunt", "shots");
const DASHBOARD = (process.env["JOBHUNT_URL"] ?? "http://localhost:4321").replace(/\/$/, "");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

/* ------------------------------------------------------------------ */
/* Args                                                                */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[a.slice(2)] = next;
        i += 1;
      } else flags[a.slice(2)] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

const { positional, flags } = parseArgs(process.argv.slice(2));
const log = (...parts) => console.error(...parts);
const DEBUG = Boolean(process.env["JH_DEBUG"]) || Boolean(flags.debug);
// Fill, hand the window over, watch — and never press a button that sends.
const HOLD = Boolean(flags.hold);

/*
 * Sent with nobody reading it (--auto). The form goes only when every required
 * field has an answer that is a fact: the profile's, or what the person wrote
 * to this very question on an earlier form. So, unlike a plain run:
 *   - a box for a long answer takes only the person's own earlier answer to
 *     that question. The label rules key on single words ("source", "degree",
 *     "hours"), and in a question somebody wrote themselves such a word is
 *     there by chance. Pay and notice are the exception: they are never kept
 *     as answers, so the profile is their only source;
 *   - the same goes for any question somebody wrote, whatever it is answered
 *     in: a named field ("Phone", "City") is the profile's, a question ("Have
 *     you used React in production?") is answered only as the person already
 *     answered it on a form they sent — isAsked() draws the line and lists
 *     the few exceptions;
 *   - a tick box or a Yes/No is a consent only when it is about personal data
 *     or the site's terms. "I agree to relocate" is a question, and a required
 *     box nothing here understands is left for the person;
 *   - no cover letter is written, and Claude's drafts are not used — unless
 *     the caller says --claude (Settings → Forms, off by default). Then a
 *     required question nothing above answered is put to Claude through the
 *     dashboard, told that nobody will read the answer: it answers from the CV
 *     and the profile or leaves the question empty (src/form-drafts.ts
 *     UNREAD). "facts": never a box for a long answer. "all": those too. A
 *     question left empty, a box to tick, a file, a date: the form waits, as
 *     without --claude (askClaude);
 *   - Greenhouse is not tried: it e-mails a code to a script's application,
 *     and pressing Submit only to leave at that step sends the person a code
 *     for nothing;
 *   - "the form is gone and nothing complains" is not a confirmation. Without
 *     the page's own words the outcome is "unsure", and the person is asked.
 * Headless, on the profile folder its caller names. The caller records what
 * did not go (src/apply-runner.ts): this script only prints the result.
 */
const AUTO = Boolean(flags.auto) && !HOLD;
/** --claude facts|all on an --auto run: who answers a required question nothing else did (askClaude). */
const CLAUDE = AUTO && (flags.claude === "facts" || flags.claude === "all") ? flags.claude : null;
/** What went into the form on an --auto run, by field: { label, value } as it was sent, `by: "claude"` on one Claude wrote. */
const SENT = new Map();
/** Set just before an --auto run presses Submit: a run that breaks off from there on may have sent the form. */
let submitPressed = false;
/** Personal data, the site's terms: the only things an --auto run agrees to. */
const DATA_CONSENT = /privacy|gdpr|rodo|personal data|(my|your|of) data|dan\w+ osobow|przetwarzani|data processing|processing of|terms (of|and|&)|terms$|regulamin|polityk\w* prywatno|candidate notice|recruitment process|proces\w* rekrutac/;
/** Asked on nearly every form and never kept as answers (src/form-answers.ts): the profile answers them, in a long box too. */
const LONG_FROM_PROFILE = /salary|compensation|remuneration|wynagrodzen|stawk|expected (pay|rate|income)|pay expectation|rate expectation|financial expectation|oczekiwan|notice period|okres wypowiedzenia|when (can|could) you start|start date|available (from|to start)|how soon|dostępność/;

/*
 * Answers by the field's exact label, ahead of every rule: what the person
 * answered to this very question on an earlier form (the dashboard keeps them,
 * src/form-answers.ts), and in a held window Claude's drafts for the open
 * questions. label → { value, mark }: "done" is filled as a fact, "draft" is
 * filled and shown as something to read first. `by: "claude"`: an answer Claude
 * gave to an --auto --claude run, which goes with nobody reading it.
 */
const EXACT = new Map();
/** What a held window did with each field, by fieldKeys() key: { value, mark } — mark "todo" is left to the person. */
const PUT = new Map();

/* ------------------------------------------------------------------ */
/* Answer rules                                                        */
/* ------------------------------------------------------------------ */

/**
 * Earlier applications to the same company, read from the funnel at start.
 * "Have you applied before?" used to be answered No unconditionally, while a
 * fifth of the funnel is repeat applications to the same company.
 */
let PRIOR = [];
// Where the form is, once known: the employer's link a board gave, then the page the form was found on.
// Every result carries it as applyUrl — the posting's own URL is a board page for half the cards.
let formUrl = null;

const COMPANY_NOISE = /\b(sp\.? ?z ?o\.? ?o\.?|s\.? ?a\.?|ltd|limited|inc|llc|gmbh|ag|plc|group|poland|polska)\b/g;
const companyKey = (name) =>
  String(name ?? "").toLowerCase().replace(COMPANY_NOISE, " ").replace(/[^a-z0-9]+/g, " ").trim();

async function loadPriorApplications(company) {
  try {
    const response = await fetch(DASHBOARD + "/api/applications");
    const { applications = [] } = await response.json();
    const key = companyKey(company);
    return key ? applications.filter((row) => companyKey(row.company) === key) : [];
  } catch {
    return []; // dashboard down: no history is better than no application
  }
}

const NON_PL_COUNTRIES =/united states|\bus\b|u\.s\.|usa|united kingdom|\buk\b|britain|canada|germany|netherlands|france|spain|italy|sweden|denmark|norway|finland|ireland|switzerland|austria|belgium|portugal|australia|israel|india|uae|dubai|singapore|japan/i;

/**
 * Which contract a salary field is about: the field's own words first, then
 * --contract (the posting's own contract type, when the caller knows it).
 * null when neither says. A UoP field asks for a gross employment salary, a
 * B2B one for a net invoice amount — the same number answers both wrongly.
 */
function contractFor(l) {
  const b2b = /\bb2b\b|faktur|invoice|\bnet(to)?\b|contractor|self[- ]employ|działalnoś/.test(l);
  const uop = /umow\w* o prac|\buop\b|employment contract|permanent|brutto|\bgross\b|etat/.test(l);
  if (uop && !b2b) return "uop";
  if (b2b && !uop) return "b2b";
  if (flags.contract === "uop" || flags.contract === "b2b") return flags.contract;
  return null;
}

const money = (amount) => Math.round(amount).toLocaleString("en-US");

// --pay: the posting's published ranges (src/sources.ts PayRange[]), when the caller has them.
let PAY = [];
try {
  PAY = typeof flags.pay === "string" ? JSON.parse(flags.pay) : [];
} catch {
  PAY = [];
}

/**
 * The top of the posting's own range on this contract, in this currency, per
 * month — when it is above my figure there, else null. Asked for on
 * 2026-10-24: cerebre published 5.8k–8.3k USD on B2B and the form got my
 * $7,000; a posting that offers more than my target gets asked for what it
 * offers. Only the same currency counts (no FX guesses); a range with no
 * contract (Himalayas) counts as B2B, the way the unstated contract does here.
 */
function postedAbove(contract, currency) {
  const uop = contract === "uop";
  const mine = uop
    ? PROFILE.salary.uopGrossMonthly[currency]
    : { USD: PROFILE.salary.usdMonthly, EUR: PROFILE.salary.eurMonthly, PLN: PROFILE.salary.plnMonthlyB2B }[currency];
  const perMonth = { hour: 168, day: 21, month: 1, year: 1 / 12 };
  let top = 0;
  for (const range of Array.isArray(PAY) ? PAY : []) {
    if (String(range?.currency).toUpperCase() !== currency || !(range.max > 0) || !perMonth[range.unit]) continue;
    if (uop ? range.contract !== "uop" : range.contract !== "b2b" && range.contract !== "other") continue;
    top = Math.max(top, Math.round((range.max * perMonth[range.unit]) / 100) * 100);
  }
  return mine && top > mine ? top : null;
}

function salaryFor(label, type) {
  const l = label.toLowerCase();
  const hourly = /hour|\/h\b|hourly|stawka godz/.test(l);
  const yearly = /year|annual|yearly|rocz/.test(l);
  const usd = /usd|\$|dollar/.test(l);
  const eur = /eur|€/.test(l);
  const contract = contractFor(l);
  const uop = PROFILE.salary.uopGrossMonthly;
  const currency = usd ? "USD" : eur ? "EUR" : "PLN";
  // The posting's top, where it beats my figure: on the field's contract, and on B2B when the field does not say.
  const upB2b = contract === "uop" ? null : postedAbove("b2b", currency);
  const upUop = contract === "b2b" ? null : postedAbove("uop", currency);
  const b2bMonthly = upB2b ?? (usd ? PROFILE.salary.usdMonthly : eur ? PROFILE.salary.eurMonthly : PROFILE.salary.plnMonthlyB2B);
  const uopMonthly = upUop ?? uop[currency];
  const sign = usd ? "$" : eur ? "€" : "";
  const amount = (value) => (sign ? `${sign}${money(value)}` : `${money(value)} PLN`);
  // A question ("What compensation are you targeting?") gets a sentence in the currency it names;
  // a bare "Desired salary" box next to a currency/period select gets the number.
  if (type !== "number" && (type === "textarea" || /\?|describe|comment|explain|what |expectation/.test(l))) {
    if (/day rate|daily rate|per day|dzienn/.test(l)) {
      // Day rates are a B2B thing.
      if (usd || eur) return `${sign}${Math.round(b2bMonthly / 21)} / day gross (B2B), ≈ ${amount(b2bMonthly)} / month; open to discussion`;
      return `≈ ${money(b2bMonthly / 21)} PLN / day net (B2B), i.e. ${upB2b ? `${amount(upB2b)} net/month (B2B)` : PROFILE.salary.plnMonthlyB2BRange}; open to discussion`;
    }
    if (contract === "uop") {
      if (usd || eur) return `${amount(uopMonthly)} / month gross on an employment contract (≈ ${sign}${Math.round((uopMonthly * 12) / 1000)}k / year); open to discussion depending on scope`;
      return `${money(uopMonthly)} PLN gross / month on an employment contract (umowa o pracę); open to discussion depending on scope`;
    }
    if (contract === "b2b") {
      if (usd || eur) {
        const yearlyFigure = upB2b ? b2bMonthly * 12 : usd ? PROFILE.salary.usdYearly : PROFILE.salary.eurYearly;
        return `${amount(b2bMonthly)} / month (B2B), ≈ ${sign}${Math.round(yearlyFigure / 1000)}k / year; open to discussion depending on scope`;
      }
      return `${upB2b ? `${amount(upB2b)} net/month (B2B)` : PROFILE.salary.plnMonthlyB2BRange}; open to discussion depending on scope`;
    }
    // Contract not stated: give both, so neither reading is wrong.
    if (usd || eur) return `${amount(b2bMonthly)} / month on B2B, or ${amount(uopMonthly)} / month gross on an employment contract; open to discussion depending on scope`;
    if (upB2b || upUop) return `${upB2b ? `${money(upB2b)} PLN` : "25–30k PLN"} net/month on B2B, or ${money(uopMonthly)} PLN gross/month on an employment contract (UoP); open to discussion depending on scope`;
    return PROFILE.salary.text;
  }
  // A bare number. Unstated contract keeps the B2B figure, as before.
  if (contract === "uop") return String(hourly ? Math.round(uopMonthly / 168) : yearly ? uopMonthly * 12 : uopMonthly);
  if (upB2b) return String(hourly ? Math.round(upB2b / 168) : yearly ? upB2b * 12 : upB2b);
  if (usd) return String(hourly ? 45 : yearly ? PROFILE.salary.usdYearly : PROFILE.salary.usdMonthly);
  if (eur) return String(hourly ? 42 : yearly ? PROFILE.salary.eurYearly : PROFILE.salary.eurMonthly);
  return String(hourly ? 170 : yearly ? PROFILE.salary.plnMonthlyB2B * 12 : PROFILE.salary.plnMonthlyB2B);
}

function yearsFor(label) {
  const l = label.toLowerCase();
  if (/react native/.test(l)) return "0";
  if (/next/.test(l)) return String(PROFILE.yearsNext);
  if (/react/.test(l)) return String(PROFILE.yearsReact);
  if (/typescript/.test(l)) return String(PROFILE.yearsTypescript);
  if (/node|nest|backend|back-end/.test(l)) return String(PROFILE.yearsNode);
  if (/llm|\bai\b|openai|anthropic|genai|prompt/.test(l)) return "3"; // "ai" as a word: not the one in "maintaining"
  if (/lead|leadership|manag/.test(l)) return "2";
  if (/angular|vue|\.net|java\b|python|php|c#|golang|mobile|ios|android|flutter/.test(l)) return "0";
  return String(PROFILE.yearsExperience);
}

/**
 * Whether a label is a question somebody wrote ("Have you used React in
 * production?") and not a field's name ("Phone", "LinkedIn profile", "Years of
 * experience with React"): it ends in a question mark, opens the way a
 * question or a request does, or runs longer than a name does.
 *
 * An --auto run treats the two differently. A named field is answered from the
 * profile by the rules below. A question is answered the way the person has
 * answered that very question on a form they sent themselves (EXACT), and
 * otherwise only where the answer is the same whatever the wording: who they
 * are and where, pay and notice, whether they applied here before, where they
 * heard of the job, and "prefer not to say" for a demographic one. The rest of
 * the rules key on a word — "have you used" picks No, "years" picks a number —
 * and a wrong No to "Have you used TypeScript?" would go with nobody seeing it.
 * A held window keeps the question a rule answered, once the person has sent
 * it as it was (holdWindow keep): from then on it is theirs.
 */
function isAsked(label) {
  const text = String(label ?? "").toLowerCase().replace(/\(\s*(required|optional|wymagane|opcjonalne)\s*\)|\*/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return false;
  return text.includes("?")
    || /^(do|does|did|are|is|was|were|have|has|had|will|would|can|could|should|may|might|what|what's|which|why|how|when|where|who|whose|please|tell|describe|explain|czy|jak|jaki|jaka|jakie|ile|kiedy|dlaczego|co|gdzie|opisz|podaj|prosz)\b/.test(text)
    || text.split(" ").length > 6;
}

const APPLIED_BEFORE = /previously applied|have you (ever )?applied|applied (to|with|at) (us|this company|.* before)|aplikował/;
/** "Have you applied here before?": the funnel knows. */
function appliedBefore(isChoice) {
  if (PRIOR.length === 0) return isChoice ? { kind: "select", prefer: [/^no\b/i] } : { kind: "text", value: "No" };
  const last = PRIOR[0];
  return isChoice
    ? { kind: "select", prefer: [/^yes\b/i] }
    : { kind: "text", value: `Yes — ${last.title} (${String(last.applied_at).slice(0, 7)})` };
}
const heardFrom = (isChoice) =>
  (isChoice ? { kind: "select", prefer: [/job board/i, /linkedin/i, /indeed/i, /other/i, /internet|online|search/i] } : { kind: "text", value: PROFILE.heardFrom });

const DEMOGRAPHIC = /gender|sex\b|płeć|race|ethnic|veteran|disabilit|orientation|religion|transgender|identify as/;
/** A demographic question: "prefer not to say" where it is offered, nothing where it is not. */
const declineAnswer = (isChoice) =>
  (isChoice ? { kind: "select", prefer: [/decline|prefer not|do not wish|rather not|choose not|nie chcę/i] } : { kind: "skip" });

const ASKS_PAY = /salary|compensation|remuneration|wynagrodzen|stawk|expected (pay|rate|income)|pay expectation|rate expectation|expected rate|daily rate|hourly rate|monthly rate|financial expectation|oczekiwan/;
function payAnswer(l, control, isChoice, type) {
  const opts = (control.options ?? []).join(" | ");
  if (isChoice && /dollar|euro|zloty|złoty|pln|usd/i.test(opts)) return { kind: "select", prefer: [/polish|pln|zł/i, /^us dollar|usd/i, /euro|eur/i] };
  if (isChoice && /monthly|yearly|hourly/i.test(opts)) return { kind: "select", prefer: [/monthly/i, /yearly|annual/i] };
  // Range options: a gross UoP range sits higher than the net B2B one.
  const ranges = contractFor(l) === "uop" ? [/3[0-5]/, /2[89]/] : [/25|27|28|30/i, /20/];
  return isChoice ? { kind: "select", prefer: ranges } : { kind: "text", value: salaryFor(l, type) };
}

function noticeAnswer(isChoice, type) {
  if (type === "date") return { kind: "text", value: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10) };
  return isChoice ? { kind: "select", prefer: [/2 weeks|two weeks|14 days|2 tygodnie/i, /immediately|asap|right away|now|natychmiast/i, /1 month|one month|30 days|1 miesiąc|30 dni/i, /less than/i] } : { kind: "text", value: PROFILE.noticePeriod };
}

/**
 * An --auto run's answer to a question somebody wrote (isAsked), where the
 * person has not answered that question before: only what is the same however
 * it is worded, and each by words that mean it — "phone" alone would type a
 * phone number into "Have you built a phone app?".
 */
function askedAnswer(l, control, isChoice, type) {
  if (!isChoice) {
    const text = (value) => ({ kind: "text", value });
    if (/\byour (first|given) name\b|\bimię\b/.test(l) && !/nazwisko|last name|surname/.test(l)) return text(PROFILE.firstName);
    if (/\byour (last|family) name\b|\byour surname\b|\bnazwisko\b/.test(l) && !/imię|first name/.test(l)) return text(PROFILE.lastName);
    if (/\byour (full )?name\b|imię i nazwisko/.test(l)) return text(PROFILE.fullName);
    if (/\byour e-?mail\b|\be-?mail address\b|adres e-?mail/.test(l)) return text(PROFILE.email);
    if (/\byour (phone|telephone|mobile)\b|\b(phone|telephone|mobile) number\b|numer telefonu/.test(l)) return text(PROFILE.phone);
    if (/\byour linkedin\b|\blinkedin (profile|url|link|page)\b|\b(link|url) to your linkedin\b/.test(l)) return text(PROFILE.linkedin);
    if (/\byour github\b|\bgithub (profile|url|link|page)\b|\b(link|url) to your github\b/.test(l)) return text(PROFILE.github);
    if (/\byour (portfolio|website|personal (site|page))\b|\b(portfolio|website) (url|link)\b/.test(l)) return text(PROFILE.portfolio);
    if (/\bwhere are you (currently |now )?(based|located|living)\b|\bwhere do you (currently )?live\b|\byour current (location|city)\b|\bwhich (city|country) (do you live|are you (based|located)) in\b/.test(l)) return { kind: "text", value: PROFILE.location, autocomplete: true };
  }
  if (ASKS_PAY.test(l)) return payAnswer(l, control, isChoice, type);
  if (/notice period|okres wypowiedzenia|when (can|could) you start|start date|available (from|to start)|how soon|dostępność/.test(l)) return noticeAnswer(isChoice, type);
  if (APPLIED_BEFORE.test(l)) return appliedBefore(isChoice);
  if (/how did you (hear|find|learn)|where did you (hear|find)|skąd/.test(l)) return heardFrom(isChoice);
  if (DEMOGRAPHIC.test(l)) return declineAnswer(isChoice);
  return null;
}

/**
 * The answer for a control, from its label. `kind` says how to apply it:
 *   text   → fill / type
 *   select → pick the option whose text matches any of `prefer` (regex list)
 *   check  → tick the checkbox
 *   file   → upload the CV
 *   skip   → leave empty on purpose (optional demographic data etc.)
 */
function answerFor(label, control, extra) {
  const l = label.toLowerCase().replace(/\s+/g, " ");
  const { type, tag } = control;
  const isChoice = tag === "select" || type === "radio" || control.role === "combobox" || control.role === "listbox";

  // The answer given to this exact question before, or a draft for it.
  const exact = EXACT.get(label);
  if (exact && type !== "file" && type !== "checkbox") {
    // The whole option first, so "No" does not pick "No preference".
    if (isChoice) return { kind: "select", prefer: [new RegExp(`^\\s*${escape(exact.value.trim())}\\s*$`, "i"), new RegExp(escape(exact.value.trim()), "i")], mark: exact.mark, by: exact.by };
    return { kind: "text", value: exact.value, mark: exact.mark, by: exact.by };
  }
  // Sent unread: a box for a long answer takes only the person's own answer to this question.
  if (AUTO && (tag === "textarea" || control.contenteditable) && !LONG_FROM_PROFILE.test(l)) return null;
  const strict = AUTO && isAsked(label);

  // User-supplied overrides win: --answers { "label substring": "value" }.
  for (const [key, value] of Object.entries(extra)) {
    if (l.includes(key.toLowerCase())) {
      if (isChoice) {
        const prefer = String(value).split("|").map((v) => new RegExp(escape(v.trim()), "i"));
        if (/^yes$/i.test(value)) prefer.push(/agree|accept|consent|confirm/i);
        return { kind: "select", prefer };
      }
      if (type === "checkbox") return { kind: /^(yes|true|1|on)$/i.test(value) ? "check" : "skip" };
      return { kind: "text", value };
    }
  }

  if (type === "file") return /cover|list motywacyjny|portfolio|other|additional/.test(l) && !/resume|cv|curriculum/.test(l) ? { kind: "skip" } : { kind: "file" };

  // Consent phrased as a question with a Yes/No dropdown or radio.
  if (isChoice && /consent|privacy|gdpr|rodo|agree|accept|acknowledge|terms|policy|zgod|regulamin|processing|i have read|i.?m ok with|i confirm/.test(l) && !/sponsor|visa|relocat/.test(l) && (!AUTO || DATA_CONSENT.test(l))) {
    return { kind: "select", prefer: [/^yes\b/i, /agree|accept|consent|confirm/i, /^tak\b/i] };
  }

  if (type === "checkbox") {
    // Sent unread, a required box is ticked only when it is a consent about data or terms: the rest is the person's to tick.
    if (/newsletter|marketing|future (roles|opportunities|positions)|talent pool|other recruitment|keep my (data|cv)|further recruitment|przyszł|kolejn/.test(l)) return !control.required ? { kind: "skip" } : AUTO ? null : { kind: "check" };
    if (/consent|privacy|gdpr|rodo|agree|accept|acknowledge|terms|policy|zgod|regulamin|wyrażam|oświadczam|i have read|processing|i.?m ok with|i am ok with|i confirm|i authori[sz]e|i allow|permission to/.test(l) && (!AUTO || DATA_CONSENT.test(l))) return { kind: "check" };
    if (/follow/.test(l)) return { kind: "skip" };
    return control.required && !AUTO ? { kind: "check" } : null;
  }

  // Sent unread, a question somebody wrote gets none of the rules below: isAsked() says why.
  if (strict) return askedAnswer(l, control, isChoice, type);

  if (/first ?name|given name|^imię$|forename/.test(l)) return { kind: "text", value: PROFILE.firstName };
  if (/last ?name|surname|family name|nazwisko/.test(l)) return { kind: "text", value: PROFILE.lastName };
  if (/^(your )?(full )?name\*?$|full name|imię i nazwisko|your name|candidate name|^name$/.test(l)) return { kind: "text", value: PROFILE.fullName };
  if (/e[\s-]*mail|adres e/.test(l)) return isChoice ? { kind: "select", prefer: [new RegExp(escape(PROFILE.email), "i"), /@/] } : { kind: "text", value: PROFILE.email };
  if (/country code|kod kraju|dial code|phone code/.test(l)) return isChoice ? { kind: "select", prefer: [/poland.*\+48|\+48.*poland/i, /\+48\b/, /poland/i] } : { kind: "text", value: "+48" };
  // Polish boards (traffit, eRecruiter): kraj / miasto / obszar technologiczny / rola.
  if (/\bkraj\b/.test(l)) return isChoice ? { kind: "select", prefer: [/^polska$/i, /polska|poland/i] } : { kind: "text", value: "Polska" };
  if (/\bmiasto\b|miejscowość/.test(l)) return isChoice ? { kind: "select", prefer: [/warszawa|warsaw/i, /polska/i] } : { kind: "text", value: "Warszawa" };
  if (/obszar technolog|technology area|specjalizacja/.test(l)) return isChoice ? { kind: "select", prefer: [/front[- ]?end/i, /full[- ]?stack/i, /javascript|\bjs\b|typescript/i, /\bweb\b/i] } : { kind: "text", value: "Frontend / Fullstack (React, TypeScript, Node.js)" };
  if (/rola projektow|project role|stanowisko/.test(l)) return isChoice ? { kind: "select", prefer: [/^front[- ]?end( developer| engineer)?$/i, /front[- ]?end/i, /full[- ]?stack/i, /senior.*(front|full|developer|engineer)/i, /developer|programista/i] } : { kind: "text", value: PROFILE.currentTitle };
  if (/phone|telefon|mobile|tel\b/.test(l)) return { kind: "text", value: PROFILE.phone };
  if (/linkedin/.test(l)) return { kind: "text", value: PROFILE.linkedin };
  if (/github/.test(l)) return { kind: "text", value: PROFILE.github };
  if (/portfolio|website|personal (site|page)|homepage|^url|^link|online profile/.test(l)) return { kind: "text", value: PROFILE.portfolio };
  if (/resume|\bcv\b|curriculum/.test(l) && type !== "file") return { kind: "skip" };

  if (/country of residence|^country|kraj|country.*(reside|live|located|based)|which country/.test(l)) return isChoice ? { kind: "select", prefer: [/^poland$/i, /poland/i, /polska/i] } : { kind: "text", value: PROFILE.country };
  if (/city|town|location|where (are you|do you|will you be|would you be) (based|live|reside|living|working|work)|working from|work from|address|miasto|lokalizacja|miejsce zamieszkania|based in|current location/.test(l)) {
    return isChoice ? { kind: "select", prefer: [/warsaw/i, /warszawa/i, /poland/i, /remote/i] } : { kind: "text", value: PROFILE.location, autocomplete: true };
  }
  if (/current (company|employer)|^company|employer|organi[sz]ation|firma/.test(l) && !/why|about|notice|leav|sponsor/.test(l)) return { kind: "text", value: PROFILE.currentCompany };
  if (/current (title|role|position|job)|job title|headline|stanowisko/.test(l)) return { kind: "text", value: PROFILE.currentTitle };
  if (/pronoun/.test(l)) return { kind: "skip" };
  if (/date of birth|birth|^age$|wiek/.test(l)) return null;
  if (DEMOGRAPHIC.test(l)) return declineAnswer(isChoice);

  if (ASKS_PAY.test(l)) return payAnswer(l, control, isChoice, type);
  if (/notice period|okres wypowiedzenia|availability|available (from|to start)|start date|earliest|when (can|could) you start|kiedy|how soon|how much notice|notice (you )?(must|need|have to)|dostępność/.test(l)) return noticeAnswer(isChoice, type);
  if (/years? (of )?(professional |commercial |relevant |work )?(experience|exp)|how many years|lat doświadczenia|experience \(years\)/.test(l)) {
    const years = yearsFor(l);
    return isChoice ? { kind: "select", prefer: [new RegExp(`^${years}\\b`), /5\s*\+|more than 5|5-10|6-10|7-10|8\+|10\+/i, /\+/] } : { kind: "text", value: years };
  }
  if (/english|angielsk/.test(l) && /level|proficien|fluen|knowledge|język|skill|znajomo/.test(l)) {
    return isChoice ? { kind: "select", prefer: [/c1/i, /advanced|zaawansowan/i, /fluent|biegł/i, /proficient/i, /professional/i, /upper/i, /b2/i] } : { kind: "text", value: "C1 (advanced, daily working language)" };
  }
  if (/polish|polsk/.test(l) && /level|proficien|fluen|knowledge|język|skill|speak|znajomo/.test(l)) {
    return isChoice ? { kind: "select", prefer: [/b1/i, /intermediate|komunikatywn/i, /basic|communicative|podstawow/i, /conversational/i] } : { kind: "text", value: "B1 (communicative)" };
  }
  if (/which languages|languages (you )?speak|language skills|znajomość języków/.test(l)) return isChoice ? { kind: "select", prefer: [/english/i] } : { kind: "text", value: "English (C1), Polish (B1), Russian (native)" };
  // "Polish" → /Pol/, "Ukrainian" → /Ukrain/: the stem finds both the adjective and the country.
  if (/nationality|citizenship|obywatelstwo/.test(l)) return isChoice ? { kind: "select", prefer: [new RegExp(PROFILE.nationality.replace(/(ian|ish|ese|an|i)$/i, ""), "i")] } : { kind: "text", value: PROFILE.nationality };

  if (/sponsor|visa/.test(l)) {
    if (/poland|polsk|\beu\b|europe/.test(l) && !NON_PL_COUNTRIES.test(l)) return { kind: "select", prefer: [/^no\b/i, /not required|don't|do not/i] };
    if (NON_PL_COUNTRIES.test(l)) return { kind: "select", prefer: [/^yes\b/i] };
    return { kind: "select", prefer: [/^no\b/i] };
  }
  if (/authori[sz]ed|legally|right to work|eligible to work|permit|allowed to work|work (in|from) (poland|the eu)|pozwolenie|legal(ly)? (able|entitled)|country you are in|country you live in|country of residence/.test(l)) {
    if (NON_PL_COUNTRIES.test(l) && !/poland|polsk/.test(l)) return { kind: "select", prefer: [/^no\b/i] };
    // The permit covers Poland, not the whole EU (profile.json eu: false). A
    // plain Yes could surface as a problem at offer stage, and No may screen
    // out a role that is fine from Poland — so the person answers this one.
    if (/\beu\b|europe|european union|\beea\b/.test(l) && !/poland|polsk/.test(l)) {
      return isChoice ? null : { kind: "text", value: "Authorised to work in Poland (residence permit); available as a B2B contractor or employee from Poland" };
    }
    return { kind: "select", prefer: [/^yes\b/i, /poland/i, /eu citizen|eu work permit|valid work permit|permit/i] };
  }
  if (/relocat|przeprowadz/.test(l)) return { kind: "select", prefer: [/^no\b/i, /not willing/i] };
  // Not where the question is about an office: "…from our office 3 days a week (not fully remote)?" is not a Yes.
  if (/work remotely|remote work|working remotely|comfortable (with )?remote|fully remote/.test(l) && !/office|on-?site|hybrid|biur|stacjonarn/.test(l)) return { kind: "select", prefer: [/^yes\b/i] };
  if (APPLIED_BEFORE.test(l)) return appliedBefore(isChoice);
  if (/previously (worked|employed)|have you (ever )?(worked|been employed)|former employee|wcześniej/.test(l)) return { kind: "select", prefer: [/^no\b/i] };
  if (/have you used|used (a|our|any) .*product|customer of|current(ly)? (a )?(customer|user)/.test(l)) return { kind: "select", prefer: [/^no\b/i] };
  if (/currently (employed|working)|are you employed/.test(l)) return { kind: "select", prefer: [/^yes\b/i] };
  if (/how did you (hear|find|learn)|where did you (hear|find)|(?<!open[- ])source(?! code)|skąd/.test(l)) return heardFrom(isChoice);
  if (/contract|employment type|form of (cooperation|employment|collaboration)|umow|b2b|cooperation model|rodzaj umowy/.test(l)) {
    return isChoice ? { kind: "select", prefer: [/umowa o prac|employment contract|permanent|full[- ]time employee|uop/i, /b2b|contract/i, /either|any|no preference|both/i] } : { kind: "text", value: PROFILE.contractPreference.join(" or ") };
  }
  if (/seniority|level of experience|experience level|your level/.test(l)) return isChoice ? { kind: "select", prefer: [/senior/i, /lead/i, /expert/i] } : { kind: "text", value: "Senior" };
  if (/education|degree|wykształcenie|highest level/.test(l)) return isChoice ? { kind: "select", prefer: [/master/i, /graduate/i, /university|higher/i] } : { kind: "text", value: PROFILE.education.degree };
  if (/school|university|uczelnia/.test(l)) return { kind: "text", value: PROFILE.education.school };
  if (/cover letter|motivation|list motywacyjny|message to|why (do you want|are you interested|this role|us)|tell us (about|why)|additional (information|comments|notes)|anything else|introduce yourself|about yourself|comments|note to|^enter manually$/.test(l)) {
    return tag === "textarea" || control.contenteditable ? { kind: "text", value: extra.__cover ?? "" } : type === "file" ? { kind: "skip" } : null;
  }
  if (/consent|privacy|gdpr|rodo|i.?m ok with|i agree|i confirm|processing my/.test(l) && !/sponsor|visa|relocat/.test(l) && (!AUTO || DATA_CONSENT.test(l))) {
    return isChoice ? { kind: "select", prefer: [/^yes\b/i, /agree|accept|consent|confirm/i] } : { kind: "text", value: "Yes" };
  }
  if (/full[- ]time|part[- ]time|hours per week|availability per week/.test(l)) return isChoice ? { kind: "select", prefer: [/full/i, /40/] } : { kind: "text", value: "Full-time (40h/week)" };
  if (/timezone|time zone/.test(l)) return isChoice ? { kind: "select", prefer: [/warsaw/i, /cet|central european/i, /utc\+1|gmt\+1/i] } : { kind: "text", value: "CET (Europe/Warsaw)" };
  if (/overlap|working hours/.test(l)) return { kind: "text", value: "CET; comfortable overlapping with US East Coast mornings and all EU hours" };
  if (/travel/.test(l)) return isChoice ? { kind: "select", prefer: [/occasional|yes|up to 10|some/i] } : { kind: "text", value: "Occasionally, for team meetups" };
  return null;
}

function escape(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Technologies from the CV, with the years profile.json states where it does.
 * Order is the CV's; the sentence uses the posting's order instead.
 */
const CV_STACK = [
  ["React", /\breact\b(?![\s.-]*native)/i, "yearsReact"],
  ["TypeScript", /typescript/i, "yearsTypescript"],
  ["Next.js", /\bnext(?:\.?js)?\b/i, "yearsNext"],
  ["Node.js", /\bnode(?:\.?js)?\b/i, "yearsNode"],
  ["NestJS", /\bnest(?:\.?js)?\b/i, null],
  ["GraphQL", /graphql/i, null],
  ["Redux", /redux/i, null],
  ["Tailwind", /tailwind/i, null],
  ["Storybook", /storybook/i, null],
  ["Electron", /electron/i, null],
  ["PostgreSQL", /postgres/i, null],
  ["Supabase", /supabase/i, null],
  ["WebSockets", /websocket/i, null],
  ["Cypress", /cypress/i, null],
  ["Jest", /\bjest\b/i, null],
];

/**
 * The one sentence written for this posting: the CV technologies it asks for,
 * in its own order, with years where profile.json has them. Every letter used
 * to open identically; null when the posting names none of them.
 */
function stackSentence(title, stack) {
  const asked = String(stack ?? "")
    .split(/[,;]/)
    .map((term) => term.trim())
    .filter(Boolean);
  const hits = [];
  for (const term of asked) {
    const hit = CV_STACK.find(([name, pattern]) => pattern.test(term) && !hits.some((h) => h[0] === name));
    if (hit) hits.push(hit);
    if (hits.length === 3) break;
  }
  if (hits.length === 0) return null;
  const names = hits.map(([name]) => name);
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  const years = hits
    .filter(([, , key]) => key && PROFILE[key])
    .map(([name, , key]) => `${name} for ${PROFILE[key]} years`);
  const every = names.length === 1 ? "which I work with every day" : "which is the stack I work in every day";
  return `The ${title} role asks for ${list}, ${every}` +
    (years.length ? ` — ${years.join(", ")} in production.` : ".");
}

/** Four short paragraphs; `stack` is the comma list jobs-fetch found in the posting. */
function autoCover(company, title, stack) {
  const s = stack.toLowerCase();
  const extras = [];
  if (/llm|openai|anthropic|mcp|\bai\b/.test(s)) extras.push("I also integrate LLMs into products: an Anthropic/OpenAI pipeline with prompt versioning, structured outputs and streaming, plus a custom MCP server that automates our team's delivery pipeline from Jira ticket to CI run.");
  if (/graphql/.test(s)) extras.push("GraphQL is daily work for me: I built a Google Maps event explorer with GraphQL-driven data and marker clustering in Next.js.");
  if (/electron/.test(s)) extras.push("On the desktop side I ship and maintain a commercial Electron + React Steam game solo (29K lines of TypeScript, 450+ tests).");
  if (/next/.test(s) && extras.length < 2) extras.push("I run a production Next.js + Supabase SaaS of my own (stashlootstack.com), including Stripe billing and scheduled data syncs.");
  if (/accessib|wcag|a11y/.test(s)) extras.push("Accessibility is part of how I build: WCAG 2.1 AA / RGAA-compliant, server-rendered UIs for Qobuz.com across all regional domains.");
  const fit = stackSentence(title, stack);
  return [
    `Hi ${company} team,`,
    `I'm a senior software engineer (9 years; React, Next.js, TypeScript, Node.js/NestJS) based in Warsaw and working fully remote. Most recently I've been building Next.js/GraphQL modules for a B2B events platform and SSR components for Qobuz.com; before that I was tech lead on an AI product, where I led the migration from Firebase to NestJS and cut LLM response times from 10-15 s to ~3 s.`,
    ...(fit ? [fit] : []),
    ...extras.slice(0, 2),
    `I'd be glad to talk about the ${title} role. My CV is attached; portfolio: ${PROFILE.portfolio}.`,
    `Best regards,\nAnton Perch\n${PROFILE.phone} · ${PROFILE.linkedin}`,
  ].join("\n\n");
}

/* ------------------------------------------------------------------ */
/* DOM scan — runs in the page                                         */
/* ------------------------------------------------------------------ */

const SCAN = `(scopeSelector) => {
  const scope = scopeSelector ? document.querySelector(scopeSelector) : document;
  if (!scope) return [];
  const clean = (s) => (s || "").replace(/\\s+/g, " ").trim();
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return st.visibility !== "hidden" && st.display !== "none" && (r.width > 0 || r.height > 0 || el.type === "file");
  };
  const textOf = (el) => clean(el ? el.innerText || el.textContent : "");
  const fileLabelOf = (el) => {
    let p = el.parentElement;
    for (let i = 0; i < 7 && p && p !== scope; i += 1) {
      const t = clean(p.innerText).slice(0, 300);
      if (/resume|\bcv\b|curriculum|cover letter|list motywacyjny|portfolio|attachment|załącz/i.test(t)) return t.slice(0, 120);
      p = p.parentElement;
    }
    return "";
  };
  // A label wrapped around its dropdown or text box reads with every option, or with what was typed: its own words only.
  const labelText = (l) => {
    if (!l.querySelector("select, textarea")) return textOf(l);
    const copy = l.cloneNode(true);
    for (const inner of copy.querySelectorAll("select, textarea")) inner.remove();
    return clean(copy.textContent);
  };
  const labelOf = (el, max = 200) => {
    let t = "";
    if ((el.getAttribute("type") || "").toLowerCase() === "file") t = fileLabelOf(el);
    if (!t && el.id) { try { const l = scope.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l) t = labelText(l); } catch {} }
    if (!t) { const l = el.closest("label"); if (l) t = labelText(l); }
    if (!t && el.getAttribute("aria-labelledby")) t = el.getAttribute("aria-labelledby").split(/\\s+/).map((i) => textOf(document.getElementById(i))).join(" ");
    if (!t) t = clean(el.getAttribute("aria-label"));
    if (!t && el.getAttribute("data-qa")) t = clean(el.getAttribute("data-qa"));
    // A placeholder names the field better than a section heading two levels up.
    if (!t && el.placeholder) t = clean(el.placeholder);
    if (!t && el.tagName === "TEXTAREA") {
      let p = el.parentElement;
      for (let i = 0; i < 6 && p && p !== scope; i += 1) {
        const head = clean(p.innerText).slice(0, 160);
        if (/cover letter|list motywacyjny|motivation|message|additional information/i.test(head)) { t = head.slice(0, 80); break; }
        p = p.parentElement;
      }
    }
    if (!t) {
      let p = el.parentElement;
      for (let i = 0; i < 5 && p && p !== scope; i += 1) {
        const lab = p.querySelector("label, legend, [class*=label i], [class*=question i], h1, h2, h3, h4, h5, p, span");
        if (lab && !lab.contains(el) && clean(lab.innerText)) { t = clean(lab.innerText); break; }
        p = p.parentElement;
      }
    }
    if (!t) t = clean(el.placeholder) || clean(el.name) || clean(el.id);
    return t.slice(0, max);
  };
  const groupLabelOf = (el) => {
    const entry = el.closest(".ashby-application-form-field-entry, [data-field-path]");
    if (entry) { const l = entry.querySelector("label"); if (l && clean(l.innerText)) return clean(l.innerText); }
    const fs = el.closest("fieldset");
    if (fs) { const lg = fs.querySelector("legend"); if (lg) return textOf(lg); }
    let p = el.parentElement;
    for (let i = 0; i < 6 && p && p !== scope; i += 1) {
      const radios = p.querySelectorAll('input[type=radio], [role=radio]');
      if (radios.length >= 2) {
        const head = p.querySelector("legend, label:not(:has(input)), [class*=label i], [class*=question i], h3, h4, p, span");
        if (head && clean(head.innerText) && !head.querySelector("input")) return clean(head.innerText);
      }
      p = p.parentElement;
    }
    return "";
  };
  const controls = [...scope.querySelectorAll("input, select, textarea, [role=combobox], [role=listbox], [contenteditable=true], [role=radio], [role=checkbox], button[aria-pressed][data-option], button[aria-pressed][role=radio]")];
  const out = [];
  let n = 0;
  for (const el of controls) {
    const pressed = el.tagName === "BUTTON" && el.hasAttribute("aria-pressed");
    const type = pressed ? "radio" : (el.getAttribute("type") || (el.tagName === "SELECT" ? "select" : el.tagName === "TEXTAREA" ? "textarea" : el.getAttribute("role") || "text")).toLowerCase();
    // react-select and friends: a plain text input that really is a dropdown.
    const combo = el.getAttribute("role") === "combobox" || !!el.closest("[role=combobox]") || el.getAttribute("aria-autocomplete") === "list" || el.getAttribute("aria-haspopup") === "listbox" || /select/i.test(el.className) || /select/i.test(el.parentElement?.className || "");
    const role = pressed ? "radio" : combo && el.tagName === "INPUT" ? "combobox" : (el.getAttribute("role") || "");
    if (["hidden", "submit", "button", "reset", "image", "search"].includes(type)) continue;
    // A combobox container that wraps a real input: the input is the control, not the wrapper.
    if (!["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName) && el.querySelector("input, select, textarea")) continue;
    if (!visible(el) && type !== "file" && type !== "radio" && type !== "checkbox") continue;
    if (el.disabled || el.readOnly) continue;
    // react-select keeps a hidden "required" mirror input next to the real one; skip helpers like it.
    if (el.getAttribute("aria-hidden") === "true") continue;
    if (el.getAttribute("tabindex") === "-1" && !["file", "radio", "checkbox"].includes(type) && el.getAttribute("role") !== "radio") continue;
    el.setAttribute("data-jh", String(n));
    const requiredMark = (el.required || el.getAttribute("aria-required") === "true");
    let label = type === "radio" || el.getAttribute("role") === "radio" ? groupLabelOf(el) : labelOf(el);
    const optionLabel = pressed ? clean(el.innerText) : type === "radio" || el.getAttribute("role") === "radio" ? labelOf(el) : "";
    const required = requiredMark || /\\*\\s*$|\\(required\\)|^\\*|required/i.test(label);
    const options = el.tagName === "SELECT" ? [...el.options].map((o) => clean(o.textContent)).filter(Boolean).slice(0, 400) : [];
    // The rules read the first 200 characters (a long question's tail can name salary or a city in
    // passing); a question nobody could answer is reported whole, for the person and for Claude's draft.
    // A radio group's label is never cut.
    const question = label.length >= 200 && type !== "radio" && el.getAttribute("role") !== "radio" ? labelOf(el, 1000) : label;
    // What the field shows as its answer where that is not its value: a select's chosen option, the
    // value a react-select draws beside its (empty) input, an editable block's text.
    let shown = "";
    if (el.tagName === "SELECT") shown = el.selectedIndex > 0 || (el.selectedOptions[0] && el.selectedOptions[0].value) ? clean(el.selectedOptions[0]?.textContent) : "";
    else if (el.getAttribute("contenteditable") === "true") shown = clean(el.innerText).slice(0, 5000);
    else if (role === "combobox") {
      let p = el.parentElement;
      for (let i = 0; i < 4 && p && !shown; i += 1) {
        const single = p.querySelector('[class*="single-value" i], [class*="singleValue" i], [class*="selected-value" i], [class*="selectedValue" i]');
        if (single) shown = clean(single.textContent);
        p = p.parentElement;
      }
    }
    // A password is never read out of the page.
    const value = type === "password" ? "" : el.value || "";
    out.push({ idx: n, tag: el.tagName.toLowerCase(), type, role, name: el.name || (pressed ? (el.closest("[data-field-path]")?.getAttribute("data-field-path") || label) : ""), id: el.id || "", label, question, optionLabel, required, options, checked: !!el.checked || el.getAttribute("aria-pressed") === "true", value, shown, contenteditable: el.getAttribute("contenteditable") === "true" });
    n += 1;
  }
  return out;
}`;

/* ------------------------------------------------------------------ */
/* Filling                                                             */
/* ------------------------------------------------------------------ */

// A string in page.evaluate is an expression, not a call — turn it into a real function first.
const scanControls = new Function(`return (${SCAN})`)();

let keys = null; // the Page whose keyboard/mouse we drive, even when filling inside an iframe

const isRadio = (c) => c.type === "radio" || c.role === "radio";
const isTick = (c) => isRadio(c) || c.type === "checkbox" || c.role === "checkbox";
/** Nothing in it yet: no text, no tick, no choice drawn beside it. (A tick box's `value` is what it would send, ticked or not.) */
const isEmpty = (c) => (isTick(c) ? !c.checked : !c.value && !c.shown);

/**
 * A name for each control that survives a re-render: its label and which of
 * the same-labelled controls it is; a radio group is one field. Ids are no
 * use here: react-select makes up a new one on every mount.
 */
function fieldKeys(controls) {
  const nth = new Map();
  return controls.map((c) => {
    if (isRadio(c)) return `radio:${c.name || c.label}`;
    const label = c.label || c.optionLabel || "";
    const n = nth.get(label) ?? 0;
    nth.set(label, n + 1);
    return `${label}#${n}`;
  });
}

/** The answers the dashboard holds for these controls' exact questions, into EXACT. A dashboard that is down knows none. */
async function loadKnown(controls) {
  const asked = [];
  const groups = new Set();
  for (const c of controls) {
    if (c.type === "file" || c.type === "checkbox" || c.type === "password" || !c.label || EXACT.has(c.label)) continue;
    if (isRadio(c)) {
      const group = c.name || c.label;
      if (groups.has(group)) continue;
      groups.add(group);
      asked.push({ label: c.label, type: "radio", options: controls.filter((x) => isRadio(x) && (x.name || x.label) === group).map((x) => x.optionLabel) });
    } else {
      asked.push({ label: c.label, type: c.role === "combobox" ? "combobox" : c.type, options: c.options ?? [] });
    }
  }
  if (asked.length === 0) return;
  try {
    const response = await fetch(DASHBOARD + "/api/answers/known", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ company: flags.company, controls: asked }),
      signal: AbortSignal.timeout(5000),
    });
    const { answers = {} } = await response.json();
    for (const [label, known] of Object.entries(answers)) {
      // A longer answer comes back as a draft to read: only a held window has someone to read it.
      if (known.reuse === "draft" && !HOLD) continue;
      EXACT.set(label, { value: known.answer, mark: known.reuse === "draft" ? "draft" : "done" });
    }
  } catch {
    // no dashboard, no memory: the rules still answer
  }
}

/** Runs in the page: outlines what was filled, what is a draft and what is left (`state` null takes the outline off). */
const applyMarks = ([scopeSelector, marks]) => {
  const scope = scopeSelector ? document.querySelector(scopeSelector) : document;
  if (!scope) return;
  for (const { idx, state } of marks) {
    const el = scope.querySelector(`[data-jh="${idx}"]`);
    if (!el) continue;
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "file") continue;
    let box = el;
    if (type === "radio" || el.getAttribute("role") === "radio" || el.hasAttribute("aria-pressed")) {
      box = el.closest("fieldset, [role=radiogroup], [data-field-path], .ashby-application-form-field-entry") || el.parentElement || el;
    } else if (type === "checkbox" || el.getAttribute("role") === "checkbox") {
      box = el.closest("label") || el.parentElement || el;
    } else if (el.getBoundingClientRect().width < 40) {
      // A react-select's input is a few pixels wide: the box drawn around it is the field.
      box = el.closest('[class*="control" i], [class*="select" i]') || el.parentElement || el;
    }
    if (state) box.setAttribute("data-jh-fill", state);
    else box.removeAttribute("data-jh-fill");
  }
};

/**
 * `opts.only(key, control, controls)`: fill just these (a held window's later
 * passes touch only fields that appeared since, and never one that holds
 * something).
 */
async function fillControls(page, scopeSelector, extra, report, opts = {}) {
  if (DEBUG) {
    const all = await page.evaluate(scanControls, scopeSelector ?? null);
    log(`  [scan] ${all.length} controls: ` + all.map((c) => `${c.tag}/${c.type}${c.required ? "*" : ""} "${(c.label || c.optionLabel || c.name).slice(0, 35)}"`).join(" · "));
  }
  // Greenhouse hides the cover-letter textarea behind "Enter manually" (one button per
  // attachment field, so this runs after the CV is attached and only the cover one is left).
  if (extra.__cover) {
    const manual = page.locator('button:has-text("Enter manually"):visible');
    const count = await manual.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const sectionText = await manual.nth(i).evaluate((b) => {
        let p = b.parentElement;
        for (let k = 0; k < 5 && p; k += 1) { if (/cover letter|resume/i.test(p.innerText ?? "")) return p.innerText.slice(0, 120); p = p.parentElement; }
        return "";
      }).catch(() => "");
      if (/cover/i.test(sectionText) && !/resume/i.test(sectionText.split("\n")[0] ?? "")) { await manual.nth(i).click().catch(() => {}); await page.waitForTimeout(600); break; }
    }
  }
  const controls = await page.evaluate(scanControls, scopeSelector ?? null);
  await loadKnown(controls);
  const scope = scopeSelector ? page.locator(scopeSelector) : page;
  const missing = [];
  const radioGroupsDone = new Set();
  const fieldKey = fieldKeys(controls);
  // A held window shows what happened to each field; drawn after the pass, in one go.
  const marks = [];

  for (const [at, c] of controls.entries()) {
    if (opts.only && !opts.only(fieldKey[at], c, controls)) continue;
    const loc = scope.locator(`[data-jh="${c.idx}"]`).first();
    const label = c.label || c.optionLabel;
    const answer = answerFor(label, c, extra);
    // Once per field: the second pass refills what the first did, and the panel counts these lines.
    // `raw` is the whole answer as it went in (null when that cannot be told), `idx` the control drawn as filled.
    const note = (what, raw = what, idx = c.idx) => {
      const line = `${label.slice(0, 50) || c.name || c.id} ← ${what}`;
      if (!report.includes(line)) report.push(line);
      // Sent unread: the whole answer is kept, so the funnel can show what went (a file by its name).
      if (AUTO) SENT.set(fieldKey[at], { label: label || c.name || c.id || "?", value: answer?.kind === "file" ? basename(PROFILE.cvPath) : String(raw ?? what), ...(answer?.by ? { by: answer.by } : {}) });
      if (!HOLD) return;
      const mark = answer?.mark === "draft" ? "draft" : "done";
      marks.push({ idx, state: mark });
      PUT.set(fieldKey[at], { value: raw, mark, label });
    };
    // A required field nothing here can answer: reported, and in a held window left to the person.
    const lack = (entry) => {
      // `long`: a box for a long answer, whatever its type says (an editable block has none).
      missing.push(c.tag === "textarea" || c.contenteditable ? { ...entry, long: true } : entry);
      if (!HOLD || ["done", "draft"].includes(PUT.get(fieldKey[at])?.mark)) return;
      marks.push({ idx: c.idx, state: "todo" });
      PUT.set(fieldKey[at], { value: null, mark: "todo", label });
    };

    if (c.type === "radio" || c.role === "radio") {
      const key = c.name || c.label;
      if (radioGroupsDone.has(key)) continue;
      const group = controls.filter((x) => (x.type === "radio" || x.role === "radio") && (x.name || x.label) === key);
      const preferred = answer?.kind === "select" ? answer.prefer : null;
      let pickIdx = null;
      if (preferred) {
        for (const re of preferred) {
          const hit = group.find((x) => re.test(x.optionLabel));
          if (hit) { pickIdx = hit.idx; break; }
        }
      }
      if (pickIdx === null && group.every((x) => !x.checked)) {
        lack({ label: c.label, question: c.question, type: "radio", options: group.map((x) => x.optionLabel) });
      } else if (pickIdx !== null) {
        await scope.locator(`[data-jh="${pickIdx}"]`).first().click({ force: true }).catch(() => {});
        const picked = group.find((x) => x.idx === pickIdx).optionLabel;
        note(picked, picked, pickIdx);
      }
      radioGroupsDone.add(key);
      continue;
    }

    if (!answer) {
      if (c.required && isEmpty(c)) lack({ label, question: c.question, type: c.type, options: c.options.slice(0, 15) });
      continue;
    }
    if (answer.kind === "skip") continue;

    try {
      if (answer.kind === "file") {
        if (report.some((r) => r.endsWith("← CV"))) continue; // second pass: already attached
        await loc.setInputFiles(PROFILE.cvPath);
        note("CV", null);
        // Boards that parse the CV (Breezy, SmartRecruiters, Teamtailor) prefill fields a few seconds later.
        await page.waitForTimeout(/breezy|smartrecruiters|teamtailor|\/jobs\/\d+/.test(page.url()) ? 7000 : 1500);
        // Ashby parses the CV and fills fields while "Parsing your resume…"
        // shows; filling before it ends left salary, country and work
        // authorisation empty on the Venn form, reported as missing answers.
        if (/ashbyhq/.test(page.url())) {
          for (let waited = 0; waited < 20_000; waited += 1000) {
            const busy = await page
              .evaluate(() => /parsing your resume|autofilling/i.test(document.body?.innerText ?? ""))
              .catch(() => false);
            if (!busy) break;
            await page.waitForTimeout(1000);
          }
        }
      } else if (answer.kind === "check") {
        if (c.checked) continue;
        if (c.role === "checkbox") await loc.click({ force: true });
        else {
          await loc.check({ force: true, timeout: 4000 }).catch(async (error) => {
            if (DEBUG) log(`  [check] "${label.slice(0, 40)}" check() failed: ${error.message.split("\n")[0]} — checked=${await loc.isChecked().catch(() => "?")}`);
            // Styled checkbox with a hidden input: the label is the click target.
            const byFor = c.id ? scope.locator(`label[for="${c.id.replace(/"/g, '\\"')}"]`).first() : null;
            if (byFor && (await byFor.count().catch(() => 0))) await byFor.click({ force: true });
            else await loc.evaluate((el) => { el.checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); el.dispatchEvent(new Event("input", { bubbles: true })); });
          });
        }
        if (DEBUG) log(`  [check] "${label.slice(0, 40)}" → checked=${await loc.isChecked().catch(() => "?")}`);
        note("☑", null);
      } else if (answer.kind === "select") {
        if (/-selectized$/.test(c.id)) {
          const pickSelectize = ([inputId, patterns]) => {
            const select = document.getElementById(inputId.replace(/-selectized$/, ""));
            if (!select || select.tagName !== "SELECT") return null;
            const api = select.selectize ?? (window.jQuery && window.jQuery(select)[0]?.selectize);
            const pool = api
              ? Object.values(api.options).map((o) => ({ value: String(o[api.settings.valueField ?? "value"]), text: String(o[api.settings.labelField ?? "text"] ?? o.text ?? "") }))
              : [...select.options].map((o) => ({ value: o.value, text: o.textContent.trim() }));
            for (const src of patterns) {
              const re = new RegExp(src, "i");
              const hit = pool.find((o) => o.value !== "" && re.test(o.text.trim()));
              if (hit) {
                if (api) api.setValue(hit.value);
                else { select.value = hit.value; select.dispatchEvent(new Event("change", { bubbles: true })); }
                return hit.text.trim();
              }
            }
            return null;
          };
          let picked = await page.evaluate(pickSelectize, [c.id, answer.prefer.map((r) => r.source)]);
          if (!picked) {
            // Options loaded on demand (cities): type the first preference, let the widget search, retry.
            const word = (answer.kind === "select" ? answer.prefer[0].source : "").replace(/\\[a-zA-Z]/g, " ").replace(/[^a-zA-Z0-9ąćęłńóśźżĄĆĘŁŃÓŚŹŻ ]/g, " ").trim().split(/\s+/)[0] ?? "";
            if (word) {
              await loc.click({ force: true }).catch(() => {});
              await keys.keyboard.type(word, { delay: 30 });
              await page.waitForTimeout(1800);
              picked = await page.evaluate(pickSelectize, [c.id, answer.prefer.map((r) => r.source)]);
              if (!picked) await keys.keyboard.press("Escape");
            }
          }
          if (picked) { note(picked.slice(0, 40), picked); continue; }
          if (c.required) lack({ label, question: c.question, type: "selectize" });
          continue;
        }
        if (c.tag === "select") {
          let chosen = null;
          for (const re of answer.prefer) {
            chosen = c.options.find((o) => re.test(o));
            if (chosen) break;
          }
          if (!chosen) { if (c.required) lack({ label, question: c.question, type: "select", options: c.options.slice(0, 15) }); continue; }
          await loc.selectOption({ label: chosen });
          note(chosen);
        } else {
          // react-select style combobox: open, type the first preference, pick the matching option.
          await loc.scrollIntoViewIfNeeded().catch(() => {});
          await loc.click({ force: true, timeout: 5000 }).catch(async () => { await loc.focus().catch(() => {}); });
          // Only options that are actually on screen: other dropdowns keep their lists in the DOM.
          const options = page.locator('[role="option"]:visible, [class*="__option" i]:visible, [class*="-option" i]:visible, li[class*="option" i]:visible, .selectize-dropdown .option:visible, .dropdown-menu li:visible, .autocomplete-item:visible');
          const readOptions = async () => (await options.allInnerTexts().catch(() => [])).filter((t) => !/^no options$/i.test(t.trim()));
          let texts = [];
          for (let attempt = 0; attempt < 3 && texts.length === 0; attempt += 1) {
            await page.waitForTimeout(500);
            texts = await readOptions();
            if (DEBUG) log(`  [combobox] "${label.slice(0, 40)}" attempt ${attempt}: located=${await loc.count()} expanded=${await loc.getAttribute("aria-expanded").catch(() => "?")} options=${JSON.stringify(texts.slice(0, 5))}`);
            if (texts.length) break;
            if (attempt === 0) await keys.keyboard.press("ArrowDown");
            if (attempt === 1) await loc.locator("xpath=ancestor::*[3]//button").first().click({ force: true, timeout: 2000 }).catch(() => {});
          }
          // The first word of the first preference, with regex syntax (\b, ^, |, …) stripped out.
          const typed = answer.prefer[0].source.replace(/\\[a-zA-Z]/g, " ").replace(/[^a-zA-Z0-9 ]/g, " ").trim().split(/\s+/)[0] ?? "";
          const alreadyListed = answer.prefer.some((re) => texts.some((t) => re.test(t.trim())));
          if (typed && !/^(yes|no|tak|nie)$/i.test(typed) && !alreadyListed) {
            await keys.keyboard.type(typed, { delay: 20 });
            await page.waitForTimeout(900);
            texts = await readOptions();
            if (!texts.some((t) => t.trim())) { await page.waitForTimeout(1200); texts = await readOptions(); }
            texts = texts.filter((t) => t.trim());
          }
          let chosenIdx = -1;
          for (const re of answer.prefer) {
            chosenIdx = texts.findIndex((t) => re.test(t.trim()));
            if (chosenIdx >= 0) break;
          }
          if (DEBUG) log(`  [combobox] decide "${label.slice(0, 30)}": typed=${JSON.stringify(typed)} listed=${alreadyListed} texts=${JSON.stringify(texts.slice(0, 4))} chosen=${chosenIdx} prefer=${answer.prefer.map((r) => r.source).join(" ; ")}`);
          if (chosenIdx >= 0) { await options.nth(chosenIdx).click({ force: true }); note(texts[chosenIdx].trim().slice(0, 40), texts[chosenIdx].trim()); }
          else if (texts.length === 0 && typed) { await keys.keyboard.press("Enter"); note(`⏎ ${typed}`, null); }
          else { await keys.keyboard.press("Escape"); if (c.required) lack({ label, question: c.question, type: "combobox", options: texts.map((t) => t.trim()).slice(0, 15) }); }
        }
      } else if (answer.kind === "text") {
        if (!answer.value) { if (c.required) lack({ label, question: c.question, type: c.type }); continue; }
        if (c.contenteditable) { await loc.click(); await keys.keyboard.type(answer.value); }
        else if (c.role === "combobox" || answer.autocomplete) {
          await loc.click();
          await loc.fill("");
          await keys.keyboard.type(answer.value.split(",")[0], { delay: 25 });
          await page.waitForTimeout(900);
          const option = page.locator('[role="option"], [class*="suggestion" i], [class*="autocomplete" i] li, .pac-item').first();
          if (await option.isVisible().catch(() => false)) await option.click();
          else await keys.keyboard.press("Escape");
        } else {
          await loc.fill(answer.value);
        }
        note(answer.value.length > 40 ? answer.value.slice(0, 37) + "…" : answer.value, answer.value);
      }
    } catch (error) {
      report.push(`${label.slice(0, 50)} ✗ ${error.message.split("\n")[0].slice(0, 80)}`);
      if (c.required) lack({ label, question: c.question, type: c.type, error: error.message.split("\n")[0] });
    }
  }
  if (HOLD && marks.length > 0) await page.evaluate(applyMarks, [scopeSelector ?? null, marks]).catch(() => {});
  return missing;
}

/* ------------------------------------------------------------------ */
/* Vendor entry points                                                 */
/* ------------------------------------------------------------------ */

function vendorOf(url) {
  const u = url.toLowerCase();
  if (/linkedin\.com\/jobs\/view/.test(u)) return "linkedin";
  if (/greenhouse\.io|[?&]gh_jid=/.test(u)) return "greenhouse"; // gh_jid = a Greenhouse board embedded in a company site
  if (/[?&]ashby_jid=/.test(u)) return "ashby-embed";
  if (/jobs\.lever\.co/.test(u)) return "lever";
  if (/ashbyhq\.com/.test(u)) return "ashby";
  if (/smartrecruiters\.com/.test(u)) return "smartrecruiters";
  if (/recruitee\.com/.test(u)) return "recruitee";
  if (/breezy\.hr/.test(u)) return "breezy";
  if (/workable\.com/.test(u)) return "workable";
  if (/traffit\.com/.test(u)) return "traffit";
  if (/myworkdayjobs|successfactors|taleo|icims|oraclecloud|jobvite|eightfold|avature|careers\.cognizant|careers\.epam|luxoft\.com|himalayas\.app|indeed\.com/.test(u)) return "portal";
  return "generic";
}

/* ------------------------------------------------------------------ */
/* Boards: where their Apply leads                                     */
/* ------------------------------------------------------------------ */

/*
 * A posting found on a job board is the board's page, and opened as it was,
 * the script filled the board's page instead of the employer's form: nothing
 * at all on justjoin.it (a cookie banner over an Apply button, then a "dry
 * run" with zero fields and a submit button), NoFluffJobs's own form with its
 * CAPTCHA, "needs an account" on Himalayas — 23 of the 54 cards Claude kept
 * on 2026-10-24. So the board is asked first.
 *
 * Returns { url } — the employer's form, to fill as any other; { byHand,
 * reason } — only the board's own form takes the application, so no browser
 * is opened; { closed, reason }; or null for a URL that is not a board's.
 */
async function boardTarget(url) {
  // A held window is not logged in to LinkedIn, and both of its apply routes need the login.
  // An unattended run never goes there either: scripting the logged-in profile got it logged out.
  if ((HOLD || AUTO) && /^https?:\/\/(?:[\w-]+\.)?linkedin\.com\//i.test(url)) {
    return { byHand: true, reason: "LinkedIn takes an application only from a logged-in browser" };
  }
  const justJoin = /^https?:\/\/(?:www\.)?justjoin\.it\/(?:[a-z]{2}\/)?job-offer\/([^/?#]+)/i.exec(url);
  if (justJoin) return justJoinTarget(url, decodeURIComponent(justJoin[1]));
  if (/^https?:\/\/(?:www\.)?nofluffjobs\.com\//i.test(url)) {
    // Read from its front-end code on 2026-10-24: both apply modes wait on a CAPTCHA —
    // its own form (apply.option "email") and the redirect to the employer's form
    // ("url": verifyCaptchaCall before the redirect id is handed out). The API never
    // carries the employer's link.
    return { byHand: true, reason: "NoFluffJobs takes an application only through its own Aplikuj button, with a captcha" };
  }
  if (/^https?:\/\/(?:www\.)?himalayas\.app\/companies\/[^/]+\/jobs\//i.test(url)) {
    // Its API's applicationLink points back at its own page since October 2026, and the
    // page answers even a real Chrome with Cloudflare's "Just a moment…".
    return { byHand: true, reason: "Himalayas does not give the employer's link: it is only behind the Apply button on its page" };
  }
  return null;
}

/*
 * justjoin.it renders the offer into the page's Next.js data, with applyUrl:
 * the employer's form (traffit, recruitee, Greenhouse…; 65 of 86 stored offers
 * on 2026-10-24), or null for justjoin's own form. A plain fetch is enough.
 */
async function justJoinTarget(url, slug) {
  let response;
  try {
    response = await fetch(url, { headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" } });
  } catch (error) {
    return { byHand: true, reason: `justjoin.it did not open: ${error.message}` };
  }
  const offer = justJoinOffer(await response.text().catch(() => ""), slug);
  if (!offer) {
    if (response.status === 404 || response.status === 410) return { closed: true, reason: "justjoin.it: the posting is gone" };
    return { byHand: true, reason: `justjoin.it: no posting data on the page (HTTP ${response.status})` };
  }
  if (offer.isOfferActive === false) return { closed: true, reason: "justjoin.it: the posting is closed" };
  if (typeof offer.applyUrl === "string" && /^https?:\/\//i.test(offer.applyUrl)) return { url: offer.applyUrl };
  return { byHand: true, reason: "only justjoin.it's own form takes the application" };
}

/** The offer object in the page's flight data: the one starting with its slug that carries applyUrl (a listing card does not). */
function justJoinOffer(html, slug) {
  let text = "";
  for (const match of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    try {
      text += JSON.parse(match[1]);
    } catch {}
  }
  const start = `{"slug":${JSON.stringify(slug)}`;
  for (let at = text.indexOf(start); at >= 0; at = text.indexOf(start, at + 1)) {
    const end = closingBrace(text, at);
    if (end < 0) continue;
    try {
      const offer = JSON.parse(text.slice(at, end + 1));
      if ("applyUrl" in offer) return offer;
    } catch {}
  }
  return null;
}

/** Where a link lands after its redirects; the link itself when that cannot be told. */
async function landing(url) {
  try {
    const response = await fetch(url, { headers: { "user-agent": UA }, redirect: "follow", signal: AbortSignal.timeout(15_000) });
    await response.body?.cancel();
    return response.url || url;
  } catch {
    return url;
  }
}

/** Index of the brace that closes the one at `start`, skipping strings. */
function closingBrace(text, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i += 1;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth += 1;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

const APPLY_BUTTON = /^\s*(apply|apply now|apply for this (job|position)|apply to position|i'm interested|aplikuj|aplikuj teraz|złóż aplikację|submit your application|start application|easy apply)\s*$/i;
const SUBMIT_BUTTON = /^\s*(submit|submit application|submit your application|send|send application|apply|apply now|wyślij|wyślij aplikację|aplikuj|complete application|finish)\s*$/i;
const SUCCESS = /thank you for (applying|your application|your interest in this|submitting)|thanks for applying|application (has been |was )?(submitted|received|sent|complete)|we('ve| have) received your application|successfully (submitted|applied)|your application (is|was) (in|submitted)|dziękujemy za (aplikacj|zgłoszeni|przesłani)|aplikacja została wysłana|you('ve| have) applied|application sent/i;
const CAPTCHA = /recaptcha|hcaptcha|cf-turnstile|captcha/i;
const EMAIL_CODE = /verification code was sent|enter the \d-character code|security code|confirm you're a human|verify your email/i;

async function openForm(page, vendor, applyUrl) {
  let url = applyUrl;
  if (vendor === "lever" && !/\/apply/.test(url)) url = url.replace(/\/?(\?.*)?$/, "/apply$1");
  if (vendor === "ashby" && !/\/application/.test(url)) url = url.replace(/\/?(\?.*)?$/, "/application$1");
  if (vendor === "recruitee" && !/\/c\/new/.test(url)) url = url.replace(/\/?(\?.*)?$/, "/c/new$1");
  if (vendor === "breezy" && !/\/apply/.test(url)) url = url.replace(/\/?(\?.*)?$/, "/apply$1");
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(2500);

  if (vendor === "linkedin") {
    const top = await page.evaluate(() => (document.querySelector(".job-details-jobs-unified-top-card__container--two-pane, .jobs-unified-top-card, .job-details-jobs-unified-top-card__primary-description-container, main")?.innerText ?? "").slice(0, 1500)).catch(() => "");
    const workplace = /\bhybrid\b/i.test(top) ? "hybrid" : /\bon-?site\b/i.test(top) ? "onsite" : /\bremote\b/i.test(top) ? "remote" : "unknown";
    if ((workplace === "hybrid" || workplace === "onsite") && !flags["office-ok"]) return { ok: false, reason: `linkedin says ${workplace}`, notRemote: true };
    if (/sign in|join now|log in/i.test(await page.title()) || (await page.locator("input#session_key, input[name=session_key]").count()) > 0) return { ok: false, reason: "not logged in to LinkedIn — run: node scripts/apply.mjs --login" };
    // The top card has either an "Easy Apply" button (modal) or an "Apply" link to the employer's ATS.
    // LinkedIn's new UI obfuscates class names, so go by accessible name and position.
    const topCard = async (locator) => {
      const n = await locator.count().catch(() => 0);
      for (let i = 0; i < n; i += 1) {
        const el = locator.nth(i);
        const box = await el.boundingBox().catch(() => null);
        if (box && box.width > 0 && box.y < 900) return el;
      }
      return null;
    };
    const easy = await topCard(page.getByRole("button", { name: /^\s*easy apply/i }));
    if (!easy) {
      const applyLink =
        (await topCard(page.locator('[data-view-name="job-apply-button"], button[aria-label*="apply on company" i], a[aria-label*="apply on company" i]'))) ??
        (await topCard(page.getByRole("link", { name: /^\s*apply\b/i }))) ??
        (await topCard(page.getByRole("button", { name: /^\s*apply\b/i }))) ??
        (await topCard(page.locator("a, button").filter({ hasText: /^\s*Apply\s*$/ })));
      if (!applyLink) return { ok: false, reason: "no Apply button (closed, or not logged in)" };
      let target = null;
      const href = await applyLink.getAttribute("href").catch(() => null);
      let direct = null;
      if (href) {
        try {
          const u = new URL(href, page.url());
          direct = u.searchParams.get("url") ?? u.searchParams.get("redirect") ?? (u.hostname.endsWith("linkedin.com") ? null : u.toString());
        } catch { direct = null; }
      }
      if (direct) {
        target = await page.context().newPage();
        await target.goto(direct, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
      } else {
        let [newPage] = await Promise.all([
          page.context().waitForEvent("page", { timeout: 8000 }).catch(() => null),
          applyLink.click({ timeout: 5000 }).catch(() => {}),
        ]);
        if (!newPage) {
          // "Share your profile?" / "You're leaving LinkedIn" dialog: confirm once, then the site opens in a new tab.
          const dlg = page.locator("dialog[open], dialog, div[role=dialog], [aria-modal=true]").filter({ hasText: /share your profile|leaving linkedin|company website|continue/i }).first();
          if (await dlg.isVisible().catch(() => false)) {
            const go = dlg.locator("button, a, [role=button]").filter({ hasText: /^(continue|proceed|apply|don'?t share|continue without sharing|not now|skip)\b/i }).first();
            [newPage] = await Promise.all([
              page.context().waitForEvent("page", { timeout: 15000 }).catch(() => null),
              go.click({ timeout: 5000 }).catch(() => {}),
            ]);
          }
        }
        target = newPage ?? page;
        await target.waitForLoadState("domcontentloaded", { timeout: 20000 }).catch(() => {});
      }
      await target.waitForTimeout(3000);
      const onLinkedIn = () => { try { return new URL(target.url()).hostname.endsWith("linkedin.com"); } catch { return true; } };
      if (onLinkedIn()) {
        // "You're leaving LinkedIn" interstitial: follow the external link once.
        const go = target.locator("a[href^='http']:not([href*='linkedin.com'])").first();
        if (await go.isVisible().catch(() => false)) { await go.click().catch(() => {}); await target.waitForTimeout(3000); }
      }
      if (onLinkedIn()) return { ok: false, reason: `external apply did not leave LinkedIn (${target.url().slice(0, 80)})` };
      return { ok: false, external: target };
    }
    await easy.click();
    await page.waitForTimeout(3500);
    // The new LinkedIn UI renders the Easy Apply flow in a native <dialog>; the old one in div[role=dialog].
    const dialog = page.locator("dialog[open], dialog, div[role=dialog], .jobs-easy-apply-modal, .artdeco-modal").first();
    if (!(await dialog.isVisible().catch(() => false))) return { ok: false, reason: "Easy Apply modal did not open" };
    return { ok: true, scope: "dialog[open], dialog, div[role=dialog], .jobs-easy-apply-modal, .artdeco-modal" };
  }

  const hasForm = async () => (await page.locator('form input[type=file], form input[type=email], form input[name*="email" i]').count()) > 0;

  // A careers page that embeds a known ATS in an iframe: open the iframe's own URL instead —
  // the standalone form is the same form without the wrapper.
  {
    const ATS_FRAME = /ashbyhq\.com|greenhouse\.io|lever\.co|workable\.com|recruitee\.com|teamtailor\.com|breezy\.hr|smartrecruiters\.com|bamboohr\.com|personio/i;
    if (!ATS_FRAME.test(page.url())) {
      const fromFrames = page.frames().find((f) => f !== page.mainFrame() && ATS_FRAME.test(f.url()))?.url() ?? null;
      const fromSrc = fromFrames ?? (await page.locator("iframe[src]").evaluateAll((els, re) => els.map((e) => e.getAttribute("src")).find((src) => new RegExp(re, "i").test(src ?? "")) ?? null, ATS_FRAME.source).catch(() => null));
      if (fromSrc) {
        log(`embedded ATS → ${fromSrc.slice(0, 120)}`);
        await page.goto(new URL(fromSrc, page.url()).toString(), { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
        await page.waitForTimeout(3000);
      }
    }
  }

  // If no form is visible yet, follow the apply link (its href when it has one — a zero-size
  // mobile button still carries the form URL) or press the apply button once.
  if (!(await hasForm())) {
    const candidates = await page.evaluate((pattern) => {
      const re = new RegExp(pattern, "i");
      return [...document.querySelectorAll("a, button, input[type=submit]")]
        .map((e, i) => ({ i, text: (e.innerText || e.value || e.getAttribute("aria-label") || "").trim(), href: e.getAttribute("href"), tag: e.tagName, visible: e.getBoundingClientRect().width > 0 }))
        .filter((e) => re.test(e.text));
    }, APPLY_BUTTON.source).catch(() => []);
    const withHref = candidates.find((c) => c.href && !/^(#|javascript:)/.test(c.href) && !/mailto:/.test(c.href));
    // An apply link in the employer's own words ("join cerebre" on traffit, whose markup holds
    // only a translation key): known by where it goes or by its class instead of its text.
    const byMarkup = withHref ? null : await page.evaluate(() => {
      const el = document.querySelector('a[href*="/public/form/"], a[class*="apply" i][href]:not([href^="#"]):not([href^="javascript"]):not([href^="mailto"])');
      return el ? el.getAttribute("href") : null;
    }).catch(() => null);
    const href = withHref?.href ?? byMarkup;
    if (href) {
      await page.goto(new URL(href, page.url()).toString(), { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
      await page.waitForTimeout(2500);
    } else if (candidates.length) {
      const visibleOne = candidates.find((c) => c.visible) ?? candidates[0];
      const el = page.locator("a, button, input[type=submit]").filter({ hasText: visibleOne.text || undefined }).first();
      if (visibleOne.tag === "INPUT") await page.locator(`input[type=submit][value="${visibleOne.text.replace(/"/g, '\\"')}"]`).first().click({ force: true, timeout: 5000 }).catch(() => {});
      else await el.click({ force: true, timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(3000);
    }
  }
  if (vendor === "smartrecruiters" || /oneclick-ui/.test(page.url())) await page.waitForTimeout(2500);
  if (!(await hasForm())) {
    // Teamtailor opens the form in a side panel; Greenhouse legacy boards use an iframe.
    const frame = page.frames().find((f) => /greenhouse\.io\/embed/.test(f.url()));
    if (frame) return { ok: true, frame };
    if ((await page.locator("input, textarea, select").count()) < 3) return { ok: false, reason: "no application form found on the page" };
  }
  return { ok: true, scope: (await page.locator("form").count()) > 0 ? null : null };
}

async function clickButton(scope, regex) {
  const buttons = scope.locator("button, input[type=submit], a[role=button]");
  const count = await buttons.count();
  for (let i = count - 1; i >= 0; i -= 1) {
    const b = buttons.nth(i);
    const text = ((await b.innerText().catch(() => "")) || (await b.getAttribute("value").catch(() => "")) || (await b.getAttribute("aria-label").catch(() => "")) || "").trim();
    if (regex.test(text) && (await b.isVisible().catch(() => false))) {
      await b.scrollIntoViewIfNeeded().catch(() => {});
      await b.click({ timeout: 5000 }).catch(() => {});
      return text;
    }
  }
  return null;
}

async function collectErrors(page) {
  return page.evaluate(() => {
    const sel = '[aria-invalid="true"], .error, [class*="error" i]:not(form):not(body), [role="alert"], .field_error, .invalid-feedback';
    return [...document.querySelectorAll(sel)]
      .filter((e) => e.getBoundingClientRect().height > 0)
      .map((e) => (e.innerText || e.getAttribute("aria-label") || e.name || "").replace(/\s+/g, " ").trim())
      .filter((t) => t && t.length < 200)
      .slice(0, 8);
  });
}

/**
 * What went out with this application, kept in its notes so reply rates can
 * later be compared per CV version, cover letter and apply route.
 */
function sentNote(vendor) {
  let cv = "missing";
  try {
    // Date plus a content hash: the file keeps its name across versions, and
    // a hash tells two edits on the same day apart.
    const hash = createHash("sha1").update(readFileSync(PROFILE.cvPath)).digest("hex").slice(0, 8);
    cv = `${basename(PROFILE.cvPath)}@${statSync(PROFILE.cvPath).mtime.toISOString().slice(0, 10)}#${hash}`;
  } catch {}
  const cover = flags.cover === "auto" ? "auto" : flags.cover ? "custom" : "none";
  // by=me: the script filled the form and the person read it and sent it (--hold).
  // by=auto: the dashboard sent it by itself, nobody read the form first (--auto).
  // claude=N: N of its answers were Claude's, written for this form and read by nobody (--auto --claude).
  const claude = [...SENT.values()].filter((answer) => answer.by === "claude").length;
  return `sent: cv=${cv} cover=${cover} route=${vendor}${HOLD ? " by=me" : AUTO ? ` by=auto${claude ? ` claude=${claude}` : ""}` : ""}`;
}

/**
 * Never throws. It runs after the form was submitted, so a failure here must
 * not turn an application that went out into a "crash" that apply-batch would
 * happily retry — that is how a second application gets sent.
 */
async function recordInFunnel(args, applyUrl, vendor) {
  const body = {
    url: args.url ?? applyUrl,
    title: args.title,
    company: args.company,
    source: args.source ?? "manual",
    location: args.location ?? null,
    salary: args.salary ?? null,
    postedAt: typeof args.posted === "string" ? args.posted : null,
    notes: sentNote(vendor),
    // Sent unread: the answers that went are kept with the application, for the person to read after.
    ...(AUTO ? { answers: [...SENT.values()] } : {}),
  };
  try {
    const response = await fetch(DASHBOARD + "/api/applications", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = await response.json().catch(() => ({}));
    return json.application ? `#${json.application.id} ${json.result}` : `NOT RECORDED: funnel answered ${response.status} — add it by hand`;
  } catch (error) {
    return `NOT RECORDED: ${error.message} — the application WAS sent; add it by hand (node scripts/funnel.mjs add ...)`;
  }
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

/**
 * Prints the one result line, and records every outcome short of "applied"
 * as an attempt in the dashboard (POST /api/attempts). Those used to exist only
 * in the chat report: on 2026-10-13 about 30 roles were attempted, 12 were
 * applied to, and 9 were left neither applied to nor hidden, with nothing on
 * record but screenshot file names. The dashboard shows open attempts as the
 * "Needs you" stack. Never writes anything else to stdout.
 */
async function emit(result, pretty = false) {
  const outcome = { ...result, applyUrl: result.applyUrl ?? result.url ?? formUrl ?? positional[0] };
  // A held window's runner reads a line at a time; and nothing of it is an attempt to come
  // back to — whatever the window could not do, the person is doing right now.
  // An unattended run's caller reads one line too, and keeps the record of what did not go itself
  // (with the questions as a list, which this route's one line of detail cannot hold).
  if (HOLD || AUTO) {
    console.log(JSON.stringify(outcome));
    return;
  }
  console.log(pretty ? JSON.stringify(outcome, null, 1) : JSON.stringify(outcome));
  // A closed posting needs nothing from me: it is not an attempt to come back to.
  if (outcome.result === "applied" || outcome.result === "dry-run" || outcome.result === "closed") return;
  const detail =
    outcome.reason ??
    outcome.errors?.join("; ") ??
    outcome.missing?.map((field) => field.label).join("; ") ??
    null;
  try {
    await fetch(DASHBOARD + "/api/attempts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: flags.url ?? positional[0],
        applyUrl: outcome.applyUrl,
        title: flags.title,
        company: flags.company,
        result: outcome.result,
        detail: detail ? String(detail).slice(0, 500) : null,
        screenshot: outcome.screenshot ?? null,
      }),
    });
  } catch (error) {
    log(`attempt not recorded (${error.message})`);
  }
}

/* ------------------------------------------------------------------ */
/* The held window (--hold)                                            */
/* ------------------------------------------------------------------ */

/*
 * The form is filled with what is known and the window is the person's: they
 * read it, answer what is left, pass the CAPTCHA or type the e-mailed code if
 * there is one, and press Submit. Nothing here presses a button that sends.
 *
 * While the window is open it is looked at every second and a half:
 *   - a field that appeared since (the next step of a form, a question shown
 *     by an earlier answer) is filled once, if it is still empty. A field
 *     that holds something is never written to again;
 *   - what each field holds is noted, so that when the form goes the answers
 *     typed by hand can be kept (the dashboard's /api/answers/typed decides
 *     which, src/form-answers.ts);
 *   - the page itself reports the moment a form is submitted or a button that
 *     sends is pressed, with the form as it stood (SUBMIT_HOOK). An
 *     application counts as sent only after that, once that form is gone and
 *     the page says so — a posting's own text may thank you for your interest.
 *
 * The outcomes: "applied" (recorded in the funnel, the window closes itself),
 * "left" (the window was closed with nothing sent), "unsure" (Submit was
 * pressed, then the window was closed and no confirmation was seen: the
 * dashboard asks). Progress goes to stdout a JSON line at a time.
 */

const TICK_MS = 1500;
// A form left open this long is not being filled in any more (JH_HOLD_MAX_MS: its test's person leaves sooner).
const HOLD_MAX_MS = Number(process.env["JH_HOLD_MAX_MS"] ?? 150 * 60_000);
/** A CAPTCHA or an e-mailed code may stand between Submit and the confirmation. */
const SENT_WINDOW_MS = 10 * 60_000;
const CLOSE_AFTER_MS = Number(process.env["JH_HOLD_CLOSE_MS"] ?? 8000);
/** A page that replaced the form right after Submit and holds nothing more to fill: these words are enough there. */
const THANKS = /thank(s| you)\b[^.!?\n]{0,60}(appl|interest|submi|time)|dzi[eę]kujemy|application[^.!?\n]{0,40}(received|submitted|sent)|we('ll| will) (be in touch|get back to you|review your application)|zg[łl]oszenie[^.!?\n]{0,30}(wys[łl]ane|przyj[eę]te)/i;
const QUIET_WINDOW_MS = 3 * 60_000;
const SAYS_SENT_URL = /confirmation|thank[-_]?you|submitted/i;
const WANTS_ACCOUNT = /sign in to apply|log in to apply|create (an )?account to apply|create your account/i;
/*
 * A page with no form on it that says the posting is over, in its own words. On 2026-12-08 one
 * Teamtailor page read "This position is no longer active" and the run reported "no form fields on the
 * page": the card then waited for me as a form to find, when all it needed was hiding.
 */
const CLOSED_WORDS = /[^.!?\n]{0,80}(?:no longer (?:active|available|open|accepting (?:new )?applications|taking applications)|(?:position|job|role|vacancy|opening|posting) (?:has been|is|was) (?:closed|filled)|(?:job|posting|ad|offer|position|vacancy) (?:has )?expired|applications? (?:for this (?:position|job|role) )?(?:are|is|have) (?:now )?closed|oferta (?:jest )?(?:już )?(?:nieaktualna|wygasła|zakończona|zamknięta)|ogłoszenie (?:jest )?(?:już )?(?:nieaktualne|wygasło)|rekrutacja (?:została )?(?:zakończona|zamknięta))[^.!?\n]{0,40}/i;

/** What the page says of a posting that takes no more applications, or null. Asked only where no form was found. */
async function closedWords(page) {
  const text = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
  const said = CLOSED_WORDS.exec(text);
  return said ? said[0].replace(/\s+/g, " ").trim().slice(0, 160) : null;
}

const HOLD_WORDS = {
  en: {
    filling: "Filling in the form…",
    filled: (n) => `${n} filled in`,
    left: (n) => `${n} left to you`,
    drafts: (n) => (n === 1 ? "1 draft to read" : `${n} drafts to read`),
    drafting: (n) => (n === 1 ? "Claude is drafting 1 answer…" : `Claude is drafting ${n} answers…`),
    yours: "Sending it is yours: nothing here presses Submit.",
    next: "Next one",
    hide: "Hide",
    done: "Sent. It is in the funnel.",
    closing: "This window closes itself.",
  },
  ru: {
    filling: "Заполняю форму…",
    filled: (n) => `заполнено: ${n}`,
    left: (n) => `осталось тебе: ${n}`,
    drafts: (n) => `черновиков прочитать: ${n}`,
    drafting: (n) => `Claude пишет ответов: ${n}…`,
    yours: "Отправляешь ты: кнопку отправки здесь ничто не нажимает.",
    next: "К следующему",
    hide: "Скрыть",
    done: "Отправлено. Отклик в воронке.",
    closing: "Окно закроется само.",
  },
};

/**
 * Installed in every page and frame of a held window before the page's own
 * scripts: a submitted form, or a pressed button whose text says it sends,
 * is told to Node at once with the controls as they stand — a moment later
 * the page may be the confirmation.
 */
const SUBMIT_HOOK = `(() => {
  if (window.__jhHooked) return;
  // The page itself and an ATS's frame: a CAPTCHA's frame, a chat widget's or an ad's is none of this.
  if (window.top !== window && !/ashbyhq\\.com|greenhouse\\.io|lever\\.co|workable\\.com|recruitee\\.com|teamtailor\\.com|breezy\\.hr|smartrecruiters\\.com|bamboohr\\.com|personio/i.test(location.hostname)) return;
  window.__jhHooked = true;
  const scan = ${SCAN};
  const sends = new RegExp(${JSON.stringify(SUBMIT_BUTTON.source)}, "i");
  const tell = () => { try { window.__jhSent(JSON.stringify(scan(null))); } catch (error) {} };
  addEventListener("submit", tell, true);
  addEventListener("click", (event) => {
    const button = event.target && event.target.closest ? event.target.closest("button, input[type=submit], [role=button]") : null;
    if (!button) return;
    if (sends.test((button.innerText || button.value || button.getAttribute("aria-label") || "").trim())) tell();
  }, true);
})()`;

/** Runs in the document that holds the form: the outlines' style. Through the CSSOM, which no page's CSP forbids. */
const drawMarkStyle = () => {
  if (window.__jhMarks) return;
  window.__jhMarks = true;
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(
      '[data-jh-fill="done"]{outline:2px solid rgba(63,208,143,.5)!important;outline-offset:2px!important}'
        + '[data-jh-fill="draft"]{outline:2px solid #FF7A45!important;outline-offset:2px!important}'
        + '[data-jh-fill="todo"]{outline:2px dashed #FF7A45!important;outline-offset:2px!important}',
    );
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  } catch (error) {
    // an old engine: the badge still counts
  }
};

/** Runs in the window's top page: the badge in its corner. Drawn again after every navigation. */
const drawBadge = ({ what, lines, tone, next, hide, jump }) => {
  let off = false;
  try { off = sessionStorage.getItem("jh-badge-off") === "1"; } catch (error) {}
  let host = document.getElementById("jh-badge");
  if (!host) {
    host = document.createElement("div");
    host.id = "jh-badge";
    host.style.cssText = "all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;";
    const root = host.attachShadow({ mode: "open" });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(
      ".b{font:13px/1.45 'Segoe UI',system-ui,sans-serif;color:#F4F2FA;background:#15161F;border:1px solid rgba(255,255,255,.1);"
        + "border-radius:16px;padding:12px 14px;max-width:300px;box-shadow:0 12px 40px rgba(0,0,0,.45)}"
        + ".t{font-weight:700;letter-spacing:.02em;color:#FFB08D;margin-bottom:4px}"
        + ".w{font-weight:600;color:#F4F2FA;margin-bottom:6px;overflow-wrap:anywhere}"
        + ".b.done .t{color:#6BE0A6}.l{color:#CFCBDC}.l+.l{color:#8F8AA3;margin-top:2px}"
        + ".row{display:flex;gap:8px;margin-top:10px}.row:empty{display:none}"
        + "button{font:inherit;font-weight:600;border:0;border-radius:999px;padding:6px 12px;cursor:pointer}"
        + ".n{background:#FF7A45;color:#1A110B}.x{background:rgba(255,255,255,.08);color:#CFCBDC}",
    );
    root.adoptedStyleSheets = [sheet];
    const box = document.createElement("div");
    box.className = "b";
    root.appendChild(box);
    host.__box = box;
    document.documentElement.appendChild(host);
  }
  host.style.display = off && tone !== "done" ? "none" : "block";
  const box = host.__box;
  const key = JSON.stringify([what, lines, tone, next, jump]);
  if (box.__key === key) return;
  box.__key = key;
  box.className = "b" + (tone === "done" ? " done" : "");
  box.textContent = "";
  const add = (tag, cls, text) => {
    const el = document.createElement(tag);
    el.className = cls;
    el.textContent = text;
    box.appendChild(el);
    return el;
  };
  add("div", "t", "Job Hunt");
  // Which posting this form is for: the window is one of several, and an employer's form does not always say.
  if (what) add("div", "w", what);
  for (const line of lines) add("div", "l", line);
  const row = add("div", "row", "");
  if (jump && next) {
    const go = document.createElement("button");
    go.type = "button";
    go.className = "n";
    go.textContent = next;
    go.addEventListener("click", () => {
      const list = [...document.querySelectorAll('[data-jh-fill="todo"], [data-jh-fill="draft"]')];
      if (list.length === 0) return;
      window.__jhAt = ((window.__jhAt ?? -1) + 1) % list.length;
      const el = list[window.__jhAt];
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      const field = el.matches("input, textarea, select, [contenteditable=true]") ? el : el.querySelector("input, textarea, select, [contenteditable=true]");
      if (field) field.focus({ preventScroll: true });
    });
    row.appendChild(go);
  }
  if (tone !== "done") {
    const x = document.createElement("button");
    x.type = "button";
    x.className = "x";
    x.textContent = hide;
    x.addEventListener("click", () => {
      host.style.display = "none";
      try { sessionStorage.setItem("jh-badge-off", "1"); } catch (error) {}
    });
    row.appendChild(x);
  }
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const sameText = (a, b) => String(a ?? "").replace(/\s+/g, " ").trim().toLowerCase() === String(b ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const groupOf = (c) => c.name || c.label;
/** Nothing chosen or written in the field `c` belongs to: for a radio, in its whole group. */
const fieldEmpty = (c, all) => (isRadio(c) ? !all.some((x) => isRadio(x) && groupOf(x) === groupOf(c) && x.checked) : isEmpty(c));

async function holdWindow(context, firstPage, applyUrl, extra) {
  const words = HOLD_WORDS[flags.lang === "ru" ? "ru" : "en"];
  const say = (event) => console.log(JSON.stringify(event));
  let page = firstPage;
  let closed = false;
  /** A tab opened since the last look: the form may be there now. */
  let newest = null;
  context.on("close", () => { closed = true; });
  context.on("page", (opened) => { newest = opened; });

  /** What each field holds, by fieldKeys() key: the last thing seen in it, across a form's steps. */
  const held = new Map();
  /** When a form was last sent, and that form's labels (it is "gone" once most of them are). */
  let sent = null;
  let drafting = 0;
  const draftsReady = [];
  const asked = new Set();
  const report = [];
  /** The fields the window has shown so far, by key: one that turns up later is filled once. */
  const seen = new Set();
  /** The fields that first turned up after Submit was pressed: never read. */
  const late = new Set();

  const remember = (controls) => {
    const names = fieldKeys(controls);
    const groups = new Set();
    for (const [at, c] of controls.entries()) {
      if (["password", "file", "checkbox", "hidden"].includes(c.type) || c.role === "checkbox") continue;
      const key = names[at];
      // What a site asks after Submit is the boxes of an e-mailed code or a CAPTCHA's, not an answer to keep.
      if (late.has(key)) continue;
      if (sent && !seen.has(key) && !held.has(key)) { late.add(key); continue; }
      if (isRadio(c)) {
        if (groups.has(key)) continue;
        groups.add(key);
        const group = controls.filter((x) => isRadio(x) && groupOf(x) === groupOf(c));
        const on = group.find((x) => x.checked);
        if (on) held.set(key, { label: c.label, question: c.question, type: "radio", options: group.map((x) => x.optionLabel), value: on.optionLabel });
        else held.delete(key);
        continue;
      }
      const choice = c.tag === "select" || c.role === "combobox";
      // A select's value is its option's code and a react-select's input is empty: what they show is the answer.
      const value = c.tag === "select" ? c.shown : c.contenteditable ? c.shown : c.shown || c.value;
      if (value) held.set(key, { label: c.label || c.optionLabel, question: c.question, type: choice ? (c.tag === "select" ? "select" : "combobox") : c.type, options: c.options ?? [], value });
      else held.delete(key);
    }
  };

  await context.exposeBinding("__jhSent", (source, json) => {
    try {
      const controls = JSON.parse(json);
      const labels = [...new Set(controls.map((c) => c.label).filter(Boolean))];
      // A form, not a search box or the box for an e-mailed code.
      if (labels.length >= 3 && controls.filter((c) => !isEmpty(c)).length >= 2) {
        remember(controls);
        if (source.page && !source.page.isClosed()) page = source.page;
        sent = { at: Date.now(), labels, url: page.url() };
      } else if (sent) sent.at = Date.now(); // the code's own Submit, a CAPTCHA's: the same sending goes on
    } catch {
      // not ours
    }
  });
  await context.addInitScript(SUBMIT_HOOK);

  const ATS_FRAME = /ashbyhq\.com|greenhouse\.io|lever\.co|workable\.com|recruitee\.com|teamtailor\.com|breezy\.hr|smartrecruiters\.com|bamboohr\.com|personio/i;
  const atsFrames = () => page.frames().filter((frame) => frame !== page.mainFrame() && ATS_FRAME.test(frame.url()));
  /** Where the form is: the page, or an ATS's frame inside it when that holds more of it. */
  const formDoc = async () => {
    let best = { doc: page, controls: (await page.evaluate(scanControls, null).catch(() => null)) ?? [], framed: false };
    for (const frame of atsFrames()) {
      const inner = await frame.evaluate(scanControls, null).catch(() => null);
      if (inner && inner.length > best.controls.length) best = { doc: frame, controls: inner, framed: true };
    }
    return best;
  };
  /** Everything the window says: the page and the frames a form may sit in. */
  const pageText = async () => {
    const read = (from) => from.evaluate(() => document.body?.innerText ?? "").catch(() => "");
    const parts = [await read(page)];
    for (const frame of atsFrames()) parts.push(await read(frame));
    return parts.join("\n");
  };
  const phrases = (regex, text) => (text.match(new RegExp(regex.source, "gi")) ?? []).map((phrase) => phrase.toLowerCase().replace(/\s+/g, " "));
  /** Words of thanks the window showed before anything was sent: the posting's own, not a confirmation. */
  const stale = new Set();

  const progress = () => {
    const left = [];
    let filled = 0;
    let drafts = 0;
    for (const put of PUT.values()) {
      if (put.mark === "todo") left.push(put.label);
      else if (put.mark === "done" || put.mark === "draft") {
        filled += 1;
        if (put.mark === "draft") drafts += 1;
      }
    }
    return { filled, left, drafts, drafting };
  };
  let lastSaid = "";
  const tell = (event) => {
    const now = { ...progress(), formUrl };
    const line = JSON.stringify([event, now]);
    if (line === lastSaid) return;
    lastSaid = line;
    say({ event, ...now });
  };
  const badge = async (state, framed = false) => {
    const now = progress();
    const lines =
      state === "filling"
        ? [words.filling]
        : state === "done"
          ? [words.done, words.closing]
          : [
              [words.filled(now.filled), now.left.length ? words.left(now.left.length) : "", now.drafts ? words.drafts(now.drafts) : ""].filter(Boolean).join(" · "),
              ...(now.drafting ? [words.drafting(now.drafting)] : []),
              words.yours,
            ];
    const what = [flags.company, flags.title].filter((part) => typeof part === "string" && part.trim()).join(" · ").slice(0, 140);
    await page
      .evaluate(drawBadge, { what, lines, tone: state, next: words.next, hide: words.hide, jump: !framed && now.left.length + now.drafts > 0 })
      .catch(() => {});
  };

  /** Claude's drafts for the questions nothing answered; they are put in by the next look at the form. */
  const askDrafts = (lacking) => {
    const questions = lacking
      // A question, not a control that broke under the fill, a box to tick or a secret.
      .filter((m) => m.label && !m.error && !asked.has(m.label) && !["file", "checkbox", "password", "date"].includes(m.type) && !/password|captcha|verification code|security code/i.test(m.label))
      .slice(0, 12)
      .map((m) => ({ label: m.label, question: m.question || m.label, options: m.options ?? [] }));
    if (questions.length === 0) return;
    for (const q of questions) asked.add(q.label);
    drafting += questions.length;
    void (async () => {
      try {
        const response = await fetch(DASHBOARD + "/api/apply/drafts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: flags.key ?? "", company: flags.company, title: flags.title, questions }),
          signal: AbortSignal.timeout(200_000),
        });
        const { answers = {}, error } = await response.json();
        if (error) log(`drafts: ${error}`);
        const labels = new Set();
        for (const [label, text] of Object.entries(answers)) {
          if (typeof text !== "string" || !text.trim()) continue;
          EXACT.set(label, { value: text.trim(), mark: "draft" });
          labels.add(label);
        }
        if (labels.size > 0) draftsReady.push(labels);
      } catch (error) {
        log(`drafts: ${error.message}`);
      } finally {
        drafting -= questions.length;
      }
    })();
  };

  /** What the person wrote by hand, sent to the dashboard to keep. How many it kept. */
  const keep = async () => {
    const typed = [];
    for (const [key, field] of held) {
      const put = PUT.get(key);
      // Filled here and left as it was: nothing of the person's in it — except a question a rule
      // answered. Read and sent as it was, that answer is the person's from now on, and the only
      // way an unattended run will ever answer that question (isAsked).
      const untouched = put && put.mark === "done" && (put.value === null || sameText(put.value, field.value));
      if (untouched && (put.value === null || !isAsked(field.label))) continue;
      typed.push({ label: field.label, question: field.question, type: field.type, options: field.options, answer: field.value });
    }
    if (typed.length === 0) return 0;
    try {
      const response = await fetch(DASHBOARD + "/api/answers/typed", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ company: flags.company, key: flags.key ?? "", typed }),
        signal: AbortSignal.timeout(8000),
      });
      const { kept = 0 } = await response.json();
      return kept;
    } catch (error) {
      log(`answers not kept (${error.message})`);
      return 0;
    }
  };

  /* ---- open the form and fill what is known ---- */
  const failed = (error) => ({ ok: false, reason: error.message.split("\n")[0] });
  keys = page;
  let opened = await openForm(page, vendorOf(applyUrl), applyUrl).catch(failed);
  // An "Apply" that opened the form in a tab of its own: the form is there.
  if (newest && !newest.isClosed() && !closed) {
    page = newest;
    newest = null;
    keys = page;
    await page.waitForLoadState("domcontentloaded", { timeout: 20_000 }).catch(() => {});
    opened = await openForm(page, vendorOf(page.url()), page.url()).catch(failed);
  }
  if (closed) { await emit({ result: "left" }); return 0; }
  formUrl = page.url();
  if (vendorOf(formUrl) === "portal") {
    await emit({ result: "needs-account" });
    return 4;
  }
  // No form to hold the window for: the posting opens in the person's own browser instead.
  if (!opened.ok) {
    const shut = await closedWords(page);
    await emit(shut ? { result: "closed", reason: shut } : { result: "no-form", reason: opened.reason });
    return 4;
  }
  say({ event: "window", formUrl });
  await badge("filling");

  let first = await formDoc();
  await first.doc.evaluate(drawMarkStyle).catch(() => {});
  let lacking = await fillControls(first.doc, null, extra, report).catch((error) => { log(`fill: ${error.message.split("\n")[0]}`); return []; });
  // Second pass: fields revealed by the first one (the CV parsed, a question an answer brought up).
  if (lacking.length) lacking = await fillControls(first.doc, null, extra, report).catch(() => lacking);
  if (closed) { await emit({ result: "left" }); return 0; }
  // Nothing here could be filled: a page that wants an account first, or no application form at
  // all. The person's own browser has their logins, and this window would only be in the way.
  if (!report.some((line) => line.includes(" ← "))) {
    const wantsAccount = WANTS_ACCOUNT.test(await page.content().catch(() => ""));
    const shut = wantsAccount ? null : await closedWords(page);
    await emit(wantsAccount ? { result: "needs-account" } : shut ? { result: "closed", reason: shut } : { result: "no-form", reason: "nothing on the page could be filled" });
    return 4;
  }
  first = await formDoc();
  for (const name of fieldKeys(first.controls)) seen.add(name);
  remember(first.controls);
  askDrafts(lacking);
  tell("handed");
  await badge("handed", first.framed);

  /* ---- the window is the person's; look in on it ---- */
  const deadline = Date.now() + HOLD_MAX_MS;
  let applied = false;
  while (!closed && Date.now() < deadline) {
    await sleep(TICK_MS);
    if (closed) break;
    if (page.isClosed()) {
      const others = context.pages().filter((other) => !other.isClosed());
      if (others.length === 0) break;
      page = others.at(-1);
    }
    // A tab the form opened: the next step is there if it holds a form (and a privacy policy does not).
    if (newest && !newest.isClosed() && newest !== page) {
      const there = await newest.evaluate(scanControls, null).catch(() => []);
      if (there.length >= 3) page = newest;
    }
    newest = null;
    keys = page;
    const { doc, controls, framed } = await formDoc();
    remember(controls);
    await doc.evaluate(drawMarkStyle).catch(() => {});

    // A field left to the person that now holds something is theirs; emptied again, it is left again.
    const names = fieldKeys(controls);
    const marks = [];
    for (const [at, c] of controls.entries()) {
      const put = PUT.get(names[at]);
      if (!put) continue;
      const empty = fieldEmpty(c, controls);
      if (put.mark === "todo" && !empty) { put.mark = "mine"; marks.push({ idx: c.idx, state: null }); }
      else if (put.mark === "mine" && empty) { put.mark = "todo"; marks.push({ idx: c.idx, state: "todo" }); }
    }
    if (marks.length > 0) await doc.evaluate(applyMarks, [null, marks]).catch(() => {});

    // Fields that were not there before, and the drafts that came: filled once, only while empty.
    // (A lone box is a newsletter's or a search's, not a step of a form. And once Submit was pressed
    // nothing new is filled: what turns up then is the e-mailed code's boxes, and "Enter the code
    // sent to your e-mail" would get the e-mail address.)
    const fresh = new Set(!sent && controls.length >= 2 ? names.filter((name, at) => !seen.has(name) && fieldEmpty(controls[at], controls)) : []);
    const drafted = draftsReady.shift() ?? null;
    if (fresh.size > 0 || drafted) {
      // The person may be mid-sentence in another field: where they are is put back after the fill.
      const spot = await doc.evaluateHandle(() => ({ el: document.activeElement, x: scrollX, y: scrollY })).catch(() => null);
      const more = await fillControls(doc, null, extra, report, {
        only: (name, c, all) => (fresh.has(name) || Boolean(drafted?.has(c.label))) && fieldEmpty(c, all),
      }).catch(() => []);
      if (spot) {
        await spot
          .evaluate(({ el, x, y }) => {
            if (el && el !== document.body && el.isConnected && typeof el.focus === "function") el.focus({ preventScroll: true });
            scrollTo(x, y);
          })
          .catch(() => {});
        await spot.dispose().catch(() => {});
      }
      if (!sent) askDrafts(more);
    }
    for (const name of names) seen.add(name);

    const text = await pageText();
    const strong = phrases(SUCCESS, text);
    const weak = phrases(THANKS, text);
    if (!sent) {
      for (const phrase of [...strong, ...weak]) stale.add(phrase);
    } else if (Date.now() - sent.at < SENT_WINDOW_MS && !EMAIL_CODE.test(text)) {
      // Sent: the form that was submitted is gone, and the window says so in words it did not show before.
      const here = new Set(controls.map((c) => c.label));
      const gone = sent.labels.filter((label) => here.has(label)).length < sent.labels.length / 2;
      const isNew = (list) => list.some((phrase) => !stale.has(phrase));
      const told = isNew(strong) || (SAYS_SENT_URL.test(page.url()) && !SAYS_SENT_URL.test(sent.url));
      const quiet =
        Date.now() - sent.at < QUIET_WINDOW_MS && controls.length <= 1 && isNew(weak) && (await collectErrors(page).catch(() => [])).length === 0;
      if (gone && (told || quiet)) { applied = true; break; }
    }
    tell("handed");
    await badge("handed", framed);
  }

  if (applied) {
    // The funnel first: the application went out, whatever happens to the rest.
    const funnel = await recordInFunnel(flags, applyUrl, vendorOf(formUrl ?? applyUrl));
    const learned = await keep();
    await emit({ result: "applied", funnel, learned, filled: progress().filled });
    await badge("done");
    for (let waited = 0; waited < CLOSE_AFTER_MS && !closed; waited += 250) await sleep(250);
    return 0;
  }
  if (sent) {
    // Submit was pressed with these answers in the form: they are the person's, sent or not.
    const learned = await keep();
    await emit({ result: "unsure", reason: "Submit was pressed, but no confirmation was seen before the window closed", learned });
    return 3;
  }
  await emit({ result: "left" });
  return 0;
}

/**
 * `--remember "<label substring>" "<answer>"`: adds an answer to the bank in
 * profile.json, used on every later form. For questions that recur — a new
 * phrasing of "notice period", a Polish label — instead of an --answers file
 * per run.
 */
function remember(label, value) {
  const path = PROFILE_FILE;
  const profile = JSON.parse(readFileSync(path, "utf8"));
  profile.answers = { ...(profile.answers ?? {}), [label]: value };
  writeFileSync(path, JSON.stringify(profile, null, 2) + "\n", "utf8");
  log(`remembered: "${label}" → "${value}" (${Object.keys(profile.answers).length} answers in the bank)`);
}

/** Questions already put to Claude on this run, by label: each is asked once. */
const CLAUDE_ASKED = new Set();
/** Why Claude gave nothing, when it was asked and did not answer at all: said with the result. */
let claudeDown = null;

/**
 * An --auto --claude run: the required questions nothing answered, put to
 * Claude through the dashboard. What it answers goes into EXACT marked as
 * Claude's, for the next pass to fill in. True when there is something new to
 * fill.
 *
 * Claude is not asked at all when one of the missing fields is not a question
 * it may answer — a box to tick, a file, a date, a field that broke under the
 * fill, with "facts" a box for a long answer, or one it was asked already and
 * the form did not take. The form waits for the person then whatever Claude
 * says, and a run of Claude's would be spent for nothing.
 */
async function askClaude(missing) {
  const mayAsk = (m) => m.label && !m.error && !CLAUDE_ASKED.has(m.label)
    && !["file", "checkbox", "password", "date"].includes(m.type)
    && !/password|captcha|verification code|security code/i.test(m.label)
    && (CLAUDE === "all" || !(m.long || m.type === "textarea"));
  if (!CLAUDE || missing.length === 0 || missing.length > 12 || !missing.every(mayAsk)) return false;
  const questions = missing.map((m) => ({ label: m.label, question: m.question || m.label, options: m.options ?? [] }));
  for (const q of questions) CLAUDE_ASKED.add(q.label);
  console.log(JSON.stringify({ event: "claude", asking: questions.length }));
  let got = 0;
  try {
    const response = await fetch(DASHBOARD + "/api/apply/drafts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: flags.key ?? "", company: flags.company, title: flags.title, questions, unread: CLAUDE }),
      signal: AbortSignal.timeout(200_000),
    });
    const { answers = {}, error } = await response.json();
    if (error) claudeDown = String(error).slice(0, 200);
    for (const [label, text] of Object.entries(answers)) {
      if (typeof text !== "string" || !text.trim()) continue;
      EXACT.set(label, { value: text.trim(), mark: "done", by: "claude" });
      got += 1;
    }
  } catch (error) {
    claudeDown = String(error?.message ?? error).split("\n")[0].slice(0, 200);
  }
  console.log(JSON.stringify({ event: "claude", asking: 0 }));
  log(`claude: ${got} of ${questions.length} answered${claudeDown ? ` (${claudeDown})` : ""}`);
  return got > 0;
}

async function main() {
  mkdirSync(USER_DATA, { recursive: true });
  mkdirSync(SHOTS, { recursive: true });

  if (flags.login) {
    const context = await chromium.launchPersistentContext(USER_DATA, { channel: "chrome", headless: false, viewport: null });
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto("https://www.linkedin.com/login");
    log("Log in to LinkedIn in this window, then close the window.");
    await new Promise((resolveDone) => context.on("close", resolveDone));
    return 0;
  }

  if (typeof flags.remember === "string") {
    if (!positional[0]) {
      log('usage: apply.mjs --remember "<label substring>" "<answer>"');
      return 1;
    }
    remember(flags.remember, positional[0]);
    return 0;
  }

  let applyUrl = positional[0];
  if (!applyUrl || !flags.title || !flags.company) {
    log("usage: apply.mjs <applyUrl> --url <postingUrl> --company .. --title .. [--source ..] [--cover ..] [--answers ..] [--dry-run] [--headed]");
    return 1;
  }
  const board = await boardTarget(applyUrl);
  if (board?.closed || board?.byHand) {
    await emit({ result: board.closed ? "closed" : "board-form", reason: board.reason, applyUrl });
    return 4;
  }
  if (board?.url) {
    // Followed, so a short link (grnh.se) is read as the ATS it lands on: Greenhouse must run headed.
    applyUrl = await landing(board.url);
    formUrl = applyUrl;
    log(`board → the employer's form: ${applyUrl.slice(0, 120)}`);
  }
  let vendor = vendorOf(applyUrl);
  if (vendor === "portal") {
    await emit({ result: "needs-account", vendor, applyUrl });
    return 4;
  }
  // Greenhouse answers a script's Submit with a code sent by e-mail: an unattended run stops before it.
  const codeAhead = () => (AUTO && vendor === "greenhouse" ? { result: "needs-code", reason: "Greenhouse e-mails a code before it takes an application: this one is sent by hand", vendor } : null);
  if (codeAhead()) {
    await emit({ ...codeAhead(), applyUrl });
    return 6;
  }
  PRIOR = await loadPriorApplications(flags.company);
  if (PRIOR.length > 0) log(`${flags.company}: applied ${PRIOR.length}× before (${PRIOR.map((row) => "#" + row.id + " " + row.status).join(", ")})`);
  // This run's --answers file first, then the bank in profile.json; the first
  // label substring that matches wins (answerFor).
  const extra = flags.answers ? JSON.parse(readFileSync(flags.answers, "utf8")) : {};
  for (const [label, value] of Object.entries(PROFILE.answers ?? {})) {
    if (!(label in extra)) extra[label] = value;
  }
  if (flags.cover === "auto") extra.__cover = autoCover(flags.company, flags.title, String(flags.stack ?? ""));
  else if (flags.cover) extra.__cover = existsSync(flags.cover) ? readFileSync(flags.cover, "utf8") : flags.cover;

  // A held window is the person's to work in: on screen (--headless and JH_HOLD_HEADLESS are for its test), at the window's own size.
  // An unattended run has nobody to show a window to.
  const headed = HOLD ? !(flags.headless || process.env["JH_HOLD_HEADLESS"] === "1") : AUTO ? false : Boolean(flags.headed) || vendor === "linkedin" || vendor === "greenhouse";
  const profileDir = typeof flags["profile-dir"] === "string" ? flags["profile-dir"] : vendor === "linkedin" ? USER_DATA : USER_DATA_ATS;
  mkdirSync(profileDir, { recursive: true });
  const context = await chromium.launchPersistentContext(profileDir, { channel: "chrome", headless: !headed, viewport: HOLD ? null : { width: 1280, height: 1400 }, userAgent: headed ? undefined : UA });
  // A stuck click must fail in seconds, not hang the job for the batch's whole timeout.
  context.setDefaultTimeout(10_000);
  let page = context.pages()[0] ?? (await context.newPage());
  if (HOLD) {
    try {
      return await holdWindow(context, page, applyUrl, extra);
    } catch (error) {
      // Mostly the window closed under a read; the runner tells "never opened" from "left" by what was said before.
      log(`hold: ${error.message.split("\n")[0]}`);
      return 1;
    } finally {
      await context.close().catch(() => {});
    }
  }
  const slug = `${flags.company}-${flags.title}`.replace(/[^a-z0-9]+/gi, "-").slice(0, 60).toLowerCase();
  // A moment first: a box ticked last is mid-transition, and cerebre's dry-run screenshot showed
  // both consents empty while they were checked (2026-10-24) — the screenshot is what I review.
  const shot = async (suffix) => { const file = join(SHOTS, `${slug}-${suffix}.png`); await page.waitForTimeout(600); await page.screenshot({ path: file, fullPage: true }).catch(() => {}); return file; };
  const report = [];

  try {
    let opened = await openForm(page, vendor, applyUrl);
    if (opened.external) {
      page = opened.external;
      vendor = vendorOf(page.url());
      log(`linkedin → external ${vendor} ${page.url().slice(0, 120)}`);
      if (vendor === "portal") { await emit({ result: "needs-account", vendor, applyUrl: page.url() }); return 4; }
      opened = await openForm(page, vendor, page.url());
    }
    if (!opened.ok && !opened.notRemote) {
      const ATS_FRAME = /ashbyhq\.com|greenhouse\.io|lever\.co|workable\.com|recruitee\.com|teamtailor\.com|breezy\.hr|smartrecruiters\.com|bamboohr\.com|personio/i;
      const embedded = page.frames().find((f) => f !== page.mainFrame() && ATS_FRAME.test(f.url()));
      const embedUrl = embedded?.url() ?? (await page.locator("iframe[src]").evaluateAll((els, re) => els.map((e) => e.getAttribute("src")).find((src) => new RegExp(re, "i").test(src ?? "")) ?? null, ATS_FRAME.source).catch(() => null));
      if (embedUrl) {
        log(`embedded ATS → ${embedUrl.slice(0, 120)}`);
        vendor = vendorOf(embedUrl);
        await page.goto(embedUrl, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
        await page.waitForTimeout(2500);
        opened = await openForm(page, vendor, page.url());
      }
    }
    if (!opened.ok) {
      const file = await shot("noform");
      const shut = opened.notRemote ? null : await closedWords(page);
      await emit(shut
        ? { result: "closed", reason: shut, url: page.url(), screenshot: file }
        : { result: opened.notRemote ? "not-remote" : "no-form", reason: opened.reason, url: page.url(), screenshot: file });
      return opened.notRemote ? 5 : 4;
    }
    formUrl = page.url();
    // The form turned out to be Greenhouse's: behind a short link, or embedded in the company's own page.
    if (AUTO && (opened.frame || /greenhouse\.io/i.test(formUrl))) vendor = "greenhouse";
    if (codeAhead()) {
      await emit({ ...codeAhead(), url: formUrl });
      return 6;
    }
    const html = await page.content();
    if (/sign in to apply|log in to apply|create (an )?account to apply|create your account/i.test(html)) {
      await emit({ result: "needs-account", url: page.url() });
      return 4;
    }
    if (CAPTCHA.test(html) && (await page.locator('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .cf-turnstile').count()) > 0) {
      const visibleCaptcha = await page.locator('iframe[src*="recaptcha/api2/anchor"], iframe[src*="hcaptcha"], .cf-turnstile').first().isVisible().catch(() => false);
      if (visibleCaptcha) { await emit({ result: "captcha", url: page.url() }); return 4; }
    }

    const target = opened.frame ?? page;
    keys = page;
    const scope = opened.scope ?? null;
    let missing = [];
    let steps = 0;
    let submittedText = null;
    // Sent unread: what the page said before Submit is the posting's own ("Thank you for your interest
    // in this role"), and only words that were not there then count as a confirmation.
    const phrasesOf = (text) => (text.match(new RegExp(SUCCESS.source, "gi")) ?? []).map((phrase) => phrase.toLowerCase().replace(/\s+/g, " "));
    const readDoc = () => (opened.frame ?? page).evaluate(() => document.body?.innerText ?? "").catch(() => "");
    let saidBefore = new Set();
    let urlBefore = page.url();
    let unsafe = false;

    // Multi-step forms (LinkedIn Easy Apply, some Workable/SmartRecruiters flows): fill, Next, repeat.
    while (steps < 12) {
      steps += 1;
      missing = await fillControls(target, scope, extra, report);
      // Second pass: fields revealed by the first one (CV parse, conditional questions).
      if (missing.length) missing = await fillControls(target, scope, extra, report);
      // Sent unread with --claude: what is still unanswered is put to Claude and filled in. Again
      // while that opens new questions ("Yes" → "How many years?"); one Claude left empty ends it.
      for (let round = 0; round < 3 && missing.length && (await askClaude(missing)); round += 1) {
        missing = await fillControls(target, scope, extra, report);
        if (missing.length) missing = await fillControls(target, scope, extra, report);
      }
      if (missing.length) break;
      // Nothing answered and nothing asked: not a form (LinkedIn's Easy Apply dialog is one, whatever its first step holds).
      if (report.length === 0 && vendor !== "linkedin") break;
      if (flags["dry-run"]) break;
      // Sent unread: not a form the script stumbled on (a field may hold half an answer), and not a
      // page with a box or two — a newsletter's "Submit" is not an application.
      if (AUTO && (report.some((line) => line.includes(" ✗ ")) || SENT.size < 3)) { unsafe = true; break; }
      const scoped = scope ? target.locator(scope) : target;
      const nextText = vendor === "linkedin" ? await clickButton(scoped, /^(next|continue|continue to next step|review|review your application)$/i) : null;
      if (nextText) { await page.waitForTimeout(1800); continue; }
      saidBefore = new Set(phrasesOf(await readDoc()));
      urlBefore = page.url();
      // Said before the click: if the run dies from here on, its caller must not write "not sent".
      if (AUTO) { submitPressed = true; console.log(JSON.stringify({ event: "submit" })); }
      submittedText = await clickButton(scoped, SUBMIT_BUTTON);
      if (!submittedText) {
        const typed = scoped.locator("form button[type=submit]:visible, form input[type=submit]:visible, button[type=submit]:visible").last();
        if (await typed.count().catch(() => 0)) {
          submittedText = ((await typed.innerText().catch(() => "")) || (await typed.getAttribute("value").catch(() => "")) || "submit").trim();
          await typed.scrollIntoViewIfNeeded().catch(() => {});
          await typed.click({ timeout: 5000 }).catch(() => { submittedText = null; });
        }
      }
      break;
    }

    if (missing.length) {
      const file = await shot("missing");
      await emit({ result: "missing-answers", missing, filled: report, screenshot: file, ...(claudeDown ? { reason: `Claude did not answer: ${claudeDown}` } : {}) }, true);
      return 2;
    }
    if (unsafe) {
      const stumbled = report.filter((line) => line.includes(" ✗ "));
      const file = await shot("unsafe");
      const shut = stumbled.length > 0 ? null : await closedWords(page);
      await emit(stumbled.length > 0
        ? { result: "fill-failed", reason: stumbled.join("; ").slice(0, 400), filled: report, screenshot: file }
        : shut
          ? { result: "closed", reason: shut, url: page.url(), screenshot: file }
          : { result: "no-form", reason: "too little on the page to be an application form", url: page.url(), screenshot: file });
      return stumbled.length > 0 ? 3 : 4;
    }
    // Was reported as a dry run with zero fields — and the page then offered to submit it.
    if (report.length === 0 && vendor !== "linkedin") {
      const file = await shot("noform");
      const shut = await closedWords(page);
      await emit(shut
        ? { result: "closed", reason: shut, url: page.url(), screenshot: file }
        : { result: "no-form", reason: "no form fields on the page", url: page.url(), screenshot: file });
      return 4;
    }
    if (flags["dry-run"]) {
      const file = await shot("dryrun");
      await emit({ result: "dry-run", filled: report, screenshot: file }, true);
      return 0;
    }
    if (!submittedText) {
      const file = await shot("nosubmit");
      await emit({ result: "no-submit-button", filled: report, screenshot: file });
      return 3;
    }

    // Wait for a confirmation, or for validation errors. An e-mailed verification code is a
    // human check: the script never fetches it — the person types it into the open window.
    let success = false;
    let codeStep = false;
    // Sent unread: the page thanked for the application while a form was still on it.
    let thanked = false;
    let deadline = Date.now() + 18_000;
    while (Date.now() < deadline && !success) {
      await page.waitForTimeout(1500);
      const doc = opened.frame ?? page;
      const text = await doc.evaluate(() => document.body?.innerText ?? "").catch(() => "");
      const formStillHere = (await doc.locator("form input[type=email], form input[type=file], form textarea").count().catch(() => 0)) > 0;
      if (!codeStep && EMAIL_CODE.test(text)) {
        codeStep = true;
        if (!headed) {
          const file = await shot("code");
          await emit({ result: "needs-code", reason: "the board e-mailed a verification code; re-run with --headed and type it", filled: report, screenshot: file });
          return 6;
        }
        log(`>>> ${flags.company}: a verification code was e-mailed to ${PROFILE.email}. Type it into the open Chrome window and press Submit (waiting up to 5 minutes).`);
        deadline = Date.now() + 300_000;
        continue;
      }
      if (codeStep && EMAIL_CODE.test(text) && formStillHere) continue; // still waiting for the person
      // Sent unread, and the page answered Submit with a puzzle: nothing went, and the puzzle is the person's.
      if (AUTO && (await page.locator('iframe[src*="recaptcha/api2/bframe"], iframe[src*="hcaptcha"][src*="challenge"], iframe[src*="challenges.cloudflare.com"]').first().isVisible().catch(() => false))) {
        const file = await shot("captcha");
        await emit({ result: "captcha", reason: "a CAPTCHA came up after Submit", filled: report, screenshot: file });
        return 4;
      }
      if (AUTO) success = phrasesOf(text).some((phrase) => !saidBefore.has(phrase)) || (/confirmation/i.test(page.url()) && !/confirmation/i.test(urlBefore));
      else if (SUCCESS.test(text) || /confirmation/i.test(page.url())) success = true;
      if (vendor === "linkedin" && /application sent|your application was sent/i.test(text)) success = true;
      // Greenhouse replaces the form with the confirmation; a form that is still there was not sent.
      if (success && formStillHere && vendor !== "linkedin") { success = false; thanked = true; }
    }
    if (!success) {
      const errors = await collectErrors(page);
      const stillHasForm = (await (opened.frame ?? page).locator("form input[type=email], form input[type=file]").count()) > 0;
      if ((!stillHasForm && (errors.length === 0 || AUTO)) || (AUTO && thanked && errors.length === 0)) {
        // Form gone, no errors: accepted — when somebody reviews the run. Sent unread, the page's
        // own words are the only proof: without them (whatever else the page shows where the form
        // was), or with them beside a form that is still there, the person is asked whether it went.
        if (AUTO) {
          const file = await shot("unsure");
          const reason = stillHasForm
            ? "Submit was pressed and the page thanked for the application, but the form is still on it"
            : "Submit was pressed and the form went away, but the page did not say the application was received";
          await emit({ result: "unsure", reason, button: submittedText, filled: report, sent: [...SENT.values()], screenshot: file });
          return 3;
        }
        success = true;
      } else {
        const file = await shot("failed");
        await emit({ result: "submit-failed", button: submittedText, errors, filled: report, screenshot: file }, true);
        return 3;
      }
    }
    const funnel = await recordInFunnel(flags, applyUrl, vendor);
    if (vendor === "linkedin") await clickButton(page, /^(done|dismiss|close)$/i);
    await emit({ result: "applied", funnel, button: submittedText, filled: report, ...(AUTO ? { sent: [...SENT.values()] } : {}) });
    return 0;
  } finally {
    await context.close().catch(() => {});
  }
}

// An unattended run always says how it ended, and a failure after Submit is not "not sent".
process.exit(await main().catch((error) => {
  if (!AUTO) throw error;
  const reason = String(error?.message ?? error).split("\n")[0].slice(0, 300);
  console.log(JSON.stringify(submitPressed
    ? { result: "unsure", reason: `Submit was pressed, then the run broke off: ${reason}`, applyUrl: formUrl ?? positional[0] }
    : { result: "crashed", reason, applyUrl: formUrl ?? positional[0] }));
  return 3;
}));
