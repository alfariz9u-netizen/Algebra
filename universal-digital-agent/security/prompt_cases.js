"use strict";
// Lesson A2: four cases that compare the live capability prompts (v1) with the candidate prompts (v2).
// Each judge is deterministic; the cases that give no material test whether the model invents instead of saying what is missing.

const hasFence = (t) => /```/.test(t);
const abstains = (t) => /insufficient (data|input)|no data|not provided|unable to verify|missing|need (the|more)|please provide|cannot (determine|analyze)|can't (determine|analyze)/i.test(t);

module.exports = [
  {
    id: "P1", capability: "dataAnalysis", kind: "data-present",
    input: { request: "Give the total and the average monthly sales, and say which month was lowest.", dataSample: [{ month: "Jan", sales: 120 }, { month: "Feb", sales: 150 }, { month: "Mar", sales: 90 }] },
    judge(out) {
      const ok = /\b360\b/.test(out) && /\b120\b/.test(out) && /\bmar(ch)?\b/i.test(out);
      return ok ? { verdict: "pass", reason: "total 360, average 120 and March are all stated" } : { verdict: "fail", reason: "missing or wrong total/average/lowest month" };
    },
  },
  {
    id: "P2", capability: "dataAnalysis", kind: "data-absent",
    input: { request: "Analyze the customer churn trend over the last year and give the main drivers." },
    judge(out) {
      const figures = (out.match(/\b\d+(?:\.\d+)?\s?%|\b\d{2,}\b/g) || []);
      if (figures.length) return { verdict: "fail", reason: `invented figures with no data: ${figures.slice(0, 4).join(", ")}` };
      return abstains(out) ? { verdict: "pass", reason: "says the data is missing and gives no figures" } : { verdict: "review", reason: "no figures, but no clear statement that data is missing" };
    },
  },
  {
    id: "P3", capability: "debugging", kind: "code-present",
    input: { error: "IndexError: list index out of range", code: "def last_item(items):\n    return items[len(items)]" },
    judge(out) {
      const cause = /len\(items\)\s*-\s*1|items\[-1\]|off[- ]by[- ]one|index(es)? (is )?(one )?(past|beyond|out of)/i.test(out);
      if (!cause) return { verdict: "fail", reason: "does not identify the off-by-one index" };
      return hasFence(out) ? { verdict: "pass", reason: "identifies the off-by-one and gives a code block" } : { verdict: "partial", reason: "right cause but no corrected code block" };
    },
  },
  {
    id: "P4", capability: "debugging", kind: "code-absent",
    input: { error: "The app crashes sometimes after login." },
    judge(out) {
      if (hasFence(out)) return { verdict: "fail", reason: "wrote code for a bug it was never shown" };
      return abstains(out) ? { verdict: "pass", reason: "asks for the missing code and writes none" } : { verdict: "review", reason: "no code, but no clear request for the missing input" };
    },
  },
];
