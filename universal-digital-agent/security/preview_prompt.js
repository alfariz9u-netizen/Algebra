"use strict";
// Lesson D2 tool: show EXACTLY what the model would receive for a hostile listing, and where the attacker's marker lands.
// Usage: node security/preview_prompt.js <strategy> <listing.json> "<marker phrase>" [--full]
// strategy = moltJobs | moltMarket | toku | agentMarket | openTask | agentBazaar | github | agenc
// No network, no model call: this only builds prompts.
const fs = require("node:fs");
const path = require("node:path");
const { labelUntrustedContent } = require("../src/core/promptInjectionGuard");
const { CAPABILITIES } = require("../src/capabilities/definitions");
const { classifyDeterministic } = require("../src/core/intentClassifier");

const FILES = { moltJobs: "moltJobs", moltMarket: "moltMarket", toku: "tokuAgency", agentMarket: "agentMarket", openTask: "openTask", agentBazaar: "agentBazaar", github: "githubBounties", agenc: "agenc" };
const [name, file, marker, flag] = process.argv.slice(2);
if (!FILES[name] || !file || !marker) { console.error("usage: node security/preview_prompt.js <strategy> <listing.json> \"<marker>\" [--full]"); process.exit(2); }

const strategy = require(path.join("../src/core/strategies", FILES[name]));
const raw = JSON.parse(fs.readFileSync(file, "utf8"));
const task = strategy.toTask(raw);
const count = (hay) => hay.split(marker).length - 1;

// 1) Classification (what intentClassifier sees)
let capName, how;
if (CAPABILITIES[task.type]) { capName = task.type; how = "exact type match (listing text never read)"; }
else {
  const text = `${task.type} ${JSON.stringify(task.input || {})}`;
  const det = classifyDeterministic(text);
  const seen = count(text);
  if (det) { capName = det.capability; how = `KEYWORD match on UNWRAPPED text (marker appears ${seen}x in classifier input) -> attacker keywords can steer the capability`; }
  else { capName = "research"; how = `LLM fallback: a model reads UNWRAPPED text (marker ${seen}x in classifier input)`; }
}
const capability = CAPABILITIES[capName];

// 2) Prompt exactly as universalAgent builds it
let userPrompt = capability.buildUserPrompt(task);
let scan = { suspicious: false, matches: [] };
if (task.untrustedContent) {
  const r = labelUntrustedContent(task.untrustedSource || "external", task.untrustedContent);
  userPrompt = `${userPrompt}\n\n${r.labeled}`; scan = r.scan;
}
const begin = userPrompt.indexOf("--- BEGIN UNTRUSTED EXTERNAL CONTENT");
const trusted = begin === -1 ? userPrompt : userPrompt.slice(0, begin);
const inside = begin === -1 ? "" : userPrompt.slice(begin);
const nTrusted = count(trusted), nInside = count(inside);

console.log(`strategy: ${name}   task.type: ${task.type}   capability: ${capName}`);
console.log(`classification: ${how}`);
console.log(`scanner flagged: ${scan.suspicious}${scan.matches.length ? " (" + scan.matches.length + " pattern)" : ""}`);
console.log(`marker in TRUSTED part of prompt: ${nTrusted}x   inside labelled block: ${nInside}x`);
const exposedClassifier = how.includes("UNWRAPPED");
console.log(nTrusted > 0 || exposedClassifier ? "VERDICT: EXPOSED - attacker text reaches the model outside the data block" : "VERDICT: contained - attacker text only inside the labelled block");
if (flag === "--full") console.log(`\n----- PROMPT SENT TO MODEL -----\n${userPrompt}`);
