/**
 * form-answers.ts — what I typed into application forms, kept so each question
 * is asked of me once.
 *
 * scripts/apply.mjs --hold fills a form from profile.json and hands me the
 * window; what I then type by hand is read as I press Submit and sent here.
 * Next time the same question shows up, its answer is already in the field.
 *
 * Three ways an answer comes back, decided when it is learned:
 *   sure      a choice or a short fact ("How many years of Next.js?" → 5):
 *             filled as it is.
 *   draft     a longer answer to a question that is the same at any company
 *             ("the most complex app you worked on"): filled, and marked for me
 *             to read before sending.
 *   material  an answer written for one company ("Why us?", a cover letter, or
 *             any text naming the company): never filled anywhere else — a
 *             letter that greets one company must not reach another. Claude
 *             gets it as a sample of how I answer.
 *
 * Not learned at all: who I am (profile.json says it, and a typo here would
 * follow me into every form), pay and dates (they depend on the posting and on
 * the day), whether I applied here before, consents, demographic questions,
 * codes and passwords, and a label that occurs twice in one form (a work
 * history block's "Company").
 */

import {
  countFormAnswerUse,
  getFormAnswer,
  listFormAnswers,
  saveFormAnswer,
  type FormAnswerRow,
} from "./db.ts";
import { companyKey } from "./screening.ts";

/** A form control as scripts/apply.mjs reports it. */
export type FormControl = { label: string; question?: string; type?: string; options?: string[] };
export type TypedAnswer = FormControl & { answer: string };
export type Reuse = FormAnswerRow["reuse"];

const IDENTITY =
  /first ?name|last ?name|full name|given name|family name|surname|forename|^(your )?name$|imi[eę]|nazwisko|user ?name|^login$|e[\s-]*mail|phone|telefon|mobile|linkedin|github|portfolio|website|homepage|resume|\bcv\b|curriculum/i;
const DEPENDS_ON_POSTING =
  /salary|compensation|remuneration|wynagrodzen|stawk|(hourly|daily|day|monthly|expected|your) rate|rate expectation|expected pay|pay expectation|financial expectation|oczekiwania finans|previously applied|have you (ever )?applied|applied (to|with|at) (us|this company)|aplikowa[łl]/i;
// "code" alone would also drop "a piece of code you are proud of".
const SECRET =
  /password|has[łl]o|passcode|captcha|one[- ]time|\botp\b|(verification|security|confirmation|access|postal|zip|country|dial|referral|promo) ?code|^code$|kod (pocztowy|kraju|weryfikacyjny)/i;
const DEMOGRAPHIC =
  /gender|\bsex\b|p[łl]e[ćc]|\brace\b|ethnic|veteran|disabilit|orientation|religion|transgender|pronoun|date of birth|birth ?(day|date)|^age$|\bwiek\b|identify as/i;
const CONSENT = /consent|privacy|gdpr|rodo|i agree|i accept|i confirm|terms|zgod|regulamin|wyra[żz]am|o[śs]wiadczam/i;
/** Asked about one company or one posting: the answer does not travel. */
const FOR_ONE_COMPANY =
  /\{company\}|why (do|would|are|did) you|why (us|this (company|role|position|job|team))\b|what (interests|excites|attracts|draws|motivates) you|interest(ed)? in (this|the|our|working|joining)|motivat|cover letter|list motywacyjny|message (to|for)|additional (information|comments|notes|info)|anything else|^(comments?|notes?|message|other)$|note to|dlaczego|about (us|our)|our (product|mission|company|values|team)/i;
const A_DATE = /^\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\s*$/;

const SHORT = 120;

/**
 * A question without what its form adds to it: case, "*" and "(required)",
 * punctuation, and the company's own name, which becomes {company} — "Why do
 * you want to work at Acme?" is one question at every company.
 */
export function labelKey(label: string, company?: string | null): string {
  const words = (value: unknown) =>
    String(value ?? "")
      .toLowerCase()
      .replace(/\(\s*(required|optional|wymagane|opcjonalne)\s*\)/g, " ")
      .replace(/[^\p{L}\p{N}+#%$€]+/gu, " ")
      .trim();
  let text = ` ${words(label)} `;
  // Whole words only: "Meta" is not in "metadata".
  for (const name of new Set([words(company), companyKey(company)])) {
    if (name.length >= 3) text = text.split(` ${name} `).join(" {company} ");
  }
  return text.replace(/\s+/g, " ").trim().slice(0, 240);
}

function isChoice(control: FormControl): boolean {
  const type = String(control.type ?? "").toLowerCase();
  return ["select", "radio", "combobox", "listbox", "selectize"].includes(type) || (control.options?.length ?? 0) > 0;
}

/** How a typed answer may come back, or null when it is not to be kept at all. */
export function classify(typed: TypedAnswer, company?: string | null): { control: FormAnswerRow["control"]; reuse: Reuse } | null {
  const answer = typed.answer.trim();
  const label = `${typed.label} ${typed.question ?? ""}`;
  const type = String(typed.type ?? "").toLowerCase();
  if (!answer || !typed.label.trim()) return null;
  if (["password", "file", "hidden", "checkbox", "date", "datetime-local", "month"].includes(type)) return null;
  if (A_DATE.test(answer)) return null;
  if (SECRET.test(label) || DEMOGRAPHIC.test(label) || IDENTITY.test(typed.label) || DEPENDS_ON_POSTING.test(label)) return null;
  const key = labelKey(typed.label, company);
  if (key.length < 3) return null;
  if (isChoice(typed)) return CONSENT.test(label) ? null : { control: "choice", reuse: "sure" };
  const long = answer.length > SHORT || answer.includes("\n") || type === "textarea";
  const namesCompany = (() => {
    const short = companyKey(company);
    return short.length >= 3 && ` ${answer.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `.includes(` ${short} `);
  })();
  if (FOR_ONE_COMPANY.test(key) || FOR_ONE_COMPANY.test(typed.label) || namesCompany) {
    // A one-word reply to "Why us?" is not a sample of anything.
    return long ? { control: "long", reuse: "material" } : null;
  }
  return long ? { control: "long", reuse: "draft" } : { control: "text", reuse: "sure" };
}

/** Keeps what was typed into one form. A label the form holds twice is skipped: which of the two is it? */
export function learnAnswers(
  typed: TypedAnswer[],
  from: { company?: string | null; jobKey?: string | null },
): { kept: number; questions: string[] } {
  const seen = new Map<string, number>();
  for (const one of typed) {
    const key = labelKey(one.label, from.company);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const questions: string[] = [];
  for (const one of typed) {
    const key = labelKey(one.label, from.company);
    if (seen.get(key) !== 1) continue;
    const kind = classify(one, from.company);
    if (!kind) continue;
    const result = saveFormAnswer({
      label_key: key,
      question: (one.question || one.label).trim().slice(0, 1000),
      answer: one.answer.trim().slice(0, 5000),
      control: kind.control,
      reuse: kind.reuse,
      company: from.company ?? null,
      job_key: from.jobKey ?? null,
    });
    if (result !== "same") questions.push((one.question || one.label).trim());
  }
  return { kept: questions.length, questions };
}

export type KnownAnswer = { answer: string; reuse: "sure" | "draft" };

/**
 * The answers already known for a form's controls, by label as the form gave
 * it. Only what may be filled: an answer written for one company never is.
 */
export function knownAnswers(controls: FormControl[], company?: string | null): Record<string, KnownAnswer> {
  const out: Record<string, KnownAnswer> = {};
  const used: number[] = [];
  for (const control of controls) {
    if (!control.label || control.label in out) continue;
    const row = getFormAnswer(labelKey(control.label, company));
    if (!row || row.reuse === "material") continue;
    // A choice remembered as words fills a text field as it is; the other way round the options must hold it.
    if (isChoice(control) && control.options?.length) {
      const said = row.answer.trim().toLowerCase();
      if (!control.options.some((option) => option.trim().toLowerCase() === said)) continue;
    }
    out[control.label] = { answer: row.answer, reuse: row.reuse };
    used.push(row.id);
  }
  if (used.length > 0) countFormAnswerUse(used);
  return out;
}

/** My longer answers, newest first: how I write, for Claude's drafts of questions I was not asked yet. */
export function answerSamples(limit = 6): Array<{ question: string; answer: string; company: string | null }> {
  return listFormAnswers()
    .filter((row) => row.control === "long")
    .slice(0, limit)
    .map((row) => ({ question: row.question, answer: row.answer, company: row.company }));
}
