// Builds Sara's training set from the call scripts in ../calls/*.md.
//
//   node training/sara/tools/build.mjs
//
// Writes, next to the calls:
//   data/calls.jsonl  one call per line, the format the app reads
//   data/review.csv   one row per call for the team's review
//   data/report.md    the result of the automatic checks
// Exits with status 1 when any call breaks a rule, so a bad call never
// reaches the app unnoticed.

import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const callsDir = join(root, 'calls');
const outDir = join(root, 'data');

const HEADER_KEYS = ['lang', 'country', 'city', 'business', 'persona', 'scenario', 'lessons'];
const REQUIRED_FACTS = ['pain', 'goal', 'customers', 'budget'];
const LESSONS = ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8', 'L9', 'L10'];

// ---------- parsing ----------

// A call file holds several calls. Each starts with "=== ID" and has a header
// of "key: value" lines, then the sections "--- research", "--- call" and
// "--- facts". In the call, "S:" starts a line by Sara and "O:" one by the
// owner; any other line continues the turn above it.
function parseFile(file) {
  const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const blocks = text.split(/^=== /m).slice(1);
  return blocks.map((block) => parseCall(block, file));
}

function parseCall(block, file) {
  const lines = block.split('\n');
  const id = lines.shift().trim();
  const call = { id, file, header: {}, research: [], turns: [], facts: {}, errors: [] };
  let section = 'header';
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const sec = line.match(/^--- (research|call|facts)\s*$/);
    if (sec) {
      section = sec[1];
      continue;
    }
    if (section === 'header') {
      const m = line.match(/^(\w+):\s*(.*)$/);
      if (m) call.header[m[1]] = m[2].trim();
      else call.errors.push(`header line not understood: ${line}`);
    } else if (section === 'research') {
      const m = line.match(/^- \[([^\]]+)\]\s*(.+)$/);
      if (m) call.research.push({ source: m[1].trim(), finding: m[2].trim() });
      else call.errors.push(`research line not understood: ${line}`);
    } else if (section === 'call') {
      const m = line.match(/^([SO]):\s*(.*)$/);
      if (m) call.turns.push({ who: m[1], text: m[2].trim() });
      else if (call.turns.length) call.turns.at(-1).text += '\n' + line.trim();
      else call.errors.push(`call line before any turn: ${line}`);
    } else if (section === 'facts') {
      const m = line.match(/^(\w+):\s*(.*)$/);
      if (m) call.facts[m[1]] = m[2].trim();
      else call.errors.push(`facts line not understood: ${line}`);
    }
  }
  return call;
}

// ---------- checks ----------

const toLatinDigits = (s) => s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
const numbersIn = (s) => (toLatinDigits(s).replace(/(\d),(?=\d{3})/g, '$1').match(/\d+(?:\.\d+)?/g) ?? []);
const questionsIn = (s) => (s.match(/[؟?]/g) ?? []).length;
const wordsIn = (s) => s.split(/\s+/).filter(Boolean).length;

// Asking the owner to upload, send or fetch something we can look up
// ourselves breaks lesson L2.
const UPLOAD_ASK = [
  /(?:ارفع|ترفع|ترفعي|ترفعين)(?: لي)? (?:ملف|الملف|صورة|صور|الصور|فيديو|الفيديو|القائمة|المنيو)|حمّل لي|حمل لي|أرسل لي (?:ملف|صورة|صور|فيديو|القائمة|المنيو)|ترسل لي (?:ملف|صورة|صور|فيديو|القائمة|المنيو)|صوّر لي|صور لي/,
  /\bupload\b|send me (?:the |a |your )?(?:file|photo|picture|video|menu|screenshot)|can you send (?:me )?(?:the |a |your )?(?:file|photo|picture|video|menu|screenshot)/i,
];
// Sara's first words must show she looked before asking (lesson L1).
const LOOKED = [/بحثت|راجعت|اطلعت|اطّلعت|وجدت|رأيت|قرأت/, /\b(?:looked|searched|checked|found|went through|read)\b/i];

function check(call) {
  const e = call.errors;
  const h = call.header;
  for (const k of HEADER_KEYS) if (!h[k]) e.push(`missing header "${k}"`);
  if (h.lang && !['ar', 'en'].includes(h.lang)) e.push(`lang must be ar or en, got ${h.lang}`);
  const lessons = (h.lessons ?? '').split(/\s+/).filter(Boolean);
  for (const l of lessons) if (!LESSONS.includes(l)) e.push(`unknown lesson ${l}`);
  if (!call.research.length) e.push('no research lines: Sara must look before she asks (L1)');
  for (const k of REQUIRED_FACTS) if (!call.facts[k]) e.push(`missing fact "${k}"`);

  const sara = call.turns.filter((t) => t.who === 'S');
  if (call.turns[0]?.who !== 'S') e.push('the call must open with Sara');
  if (call.turns.at(-1)?.who !== 'S') e.push('the call must end with Sara');
  // A busy owner gets a short call on purpose (L9).
  const minTurns = (h.scenario ?? '').includes('owner_busy') ? 4 : 5;
  if (sara.length < minTurns) e.push(`too short: ${sara.length} Sara turns, want at least ${minTurns}`);

  const isAr = h.lang === 'ar';
  if (sara[0] && !LOOKED[isAr ? 0 : 1].test(sara[0].text)) e.push('first Sara turn does not say what she looked up (L1)');

  // Every number Sara says must come from the research or from the owner
  // earlier in the call (L6). Small counting numbers are fine.
  // "12,000", "12K" and "12 ألف" are the same number said three ways.
  const known = new Set();
  const learn = (s) =>
    numbersIn(s).forEach((n) => {
      known.add(n);
      const v = Number(n);
      for (const unit of [1000, 1000000]) {
        if (v >= unit && v % unit === 0) known.add(String(v / unit));
        if (v < 1000) known.add(String(v * unit));
      }
    });
  call.research.forEach((r) => learn(`${r.source} ${r.finding}`));
  call.turns.forEach((t, i) => {
    if (t.who === 'O') {
      learn(t.text);
      return;
    }
    const last = i === call.turns.length - 1;
    const q = questionsIn(t.text);
    if (q !== 1) e.push(`Sara turn ${i + 1} has ${q} questions, want exactly 1 (L3)`);
    const limit = last ? 230 : 85;
    if (wordsIn(t.text) > limit) e.push(`Sara turn ${i + 1} is ${wordsIn(t.text)} words, limit ${limit}`);
    for (const re of UPLOAD_ASK) if (re.test(t.text)) e.push(`Sara turn ${i + 1} asks the owner to send or upload something (L2)`);
    for (const n of numbersIn(t.text)) {
      if (Number(n) <= 10 && !n.includes('.')) continue;
      if (!known.has(n)) e.push(`Sara turn ${i + 1} says ${n}, which no source or owner said (L6)`);
    }
  });

  // The closing turn: a summary and recommendations as a list, ending on one
  // next step (L7).
  const close = sara.at(-1)?.text ?? '';
  const bullets = close.split('\n').filter((l) => /^\s*-\s/.test(l)).length;
  if (bullets < 3) e.push(`closing turn has ${bullets} list lines, want at least 3 (L7)`);
  return call;
}

// ---------- output ----------

function toRecord(call) {
  const h = call.header;
  const lang = h.lang;
  const research = call.research;
  return {
    id: call.id,
    lang,
    synthetic: true,
    business: { type: h.business, city: h.city, country: h.country },
    persona: h.persona,
    scenario: h.scenario.split(/\s+/).filter(Boolean),
    lessons: h.lessons.split(/\s+/).filter(Boolean),
    research,
    messages: [
      {
        role: 'tool',
        name: 'research',
        content: research.map((r) => `[${r.source}] ${r.finding}`).join('\n'),
      },
      ...call.turns.map((t) => ({ role: t.who === 'S' ? 'assistant' : 'user', content: t.text })),
    ],
    facts: call.facts,
  };
}

const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

function main() {
  const files = readdirSync(callsDir).filter((f) => f.endsWith('.md')).sort();
  const calls = files.flatMap((f) => parseFile(join(callsDir, f))).map(check);

  const seen = new Map();
  for (const c of calls) {
    if (seen.has(c.id)) c.errors.push(`duplicate id, also in ${seen.get(c.id)}`);
    seen.set(c.id, c.file);
  }

  mkdirSync(outDir, { recursive: true });
  const good = calls.filter((c) => !c.errors.length);
  writeFileSync(join(outDir, 'calls.jsonl'), good.map((c) => JSON.stringify(toRecord(c))).join('\n') + '\n');

  const header = ['id', 'lang', 'city', 'business', 'scenario', 'realistic (yes/no)', 'dialect or wording fixes', 'notes', 'reviewer'];
  const rows = calls.map((c) => [c.id, c.header.lang, c.header.city, c.header.business, c.header.scenario, '', '', '', '']);
  // A byte-order mark so Excel opens the Arabic correctly.
  writeFileSync(join(outDir, 'review.csv'), '﻿' + [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n');

  const count = (pred) => calls.filter(pred).length;
  const byLesson = LESSONS.map((l) => `| ${l} | ${count((c) => (c.header.lessons ?? '').split(/\s+/).includes(l))} |`).join('\n');
  const scenarios = {};
  for (const c of calls) for (const s of (c.header.scenario ?? '').split(/\s+/).filter(Boolean)) scenarios[s] = (scenarios[s] ?? 0) + 1;
  const failed = calls.filter((c) => c.errors.length);
  const report = `# Training set check

- Calls: ${calls.length} (Arabic ${count((c) => c.header.lang === 'ar')}, English ${count((c) => c.header.lang === 'en')})
- Passed every check: ${good.length}
- Failed: ${failed.length}
- Owner and Sara turns: ${calls.reduce((n, c) => n + c.turns.length, 0)}

## Calls per lesson

| Lesson | Calls |
|---|---|
${byLesson}

## Calls per scenario

| Scenario | Calls |
|---|---|
${Object.entries(scenarios)
  .sort((a, b) => b[1] - a[1])
  .map(([s, n]) => `| ${s} | ${n} |`)
  .join('\n')}

## Problems

${failed.length ? failed.map((c) => `### ${c.id}\n${c.errors.map((x) => `- ${x}`).join('\n')}`).join('\n\n') : 'None.'}
`;
  writeFileSync(join(outDir, 'report.md'), report);

  console.log(`${calls.length} calls, ${good.length} passed, ${failed.length} failed`);
  for (const c of failed) console.log(`  ${c.id}: ${c.errors.join(' | ')}`);
  process.exit(failed.length ? 1 : 0);
}

main();
