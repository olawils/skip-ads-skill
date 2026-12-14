#!/usr/bin/env node
// Builds extension/: copies scripts/skip-ads.js and generates declarativeNetRequest rulesets from
// EasyList (ads) and EasyPrivacy (trackers).
//
//   node tools/build-extension.mjs            # downloads the current lists
//   node tools/build-extension.mjs --lists d  # or reads easylist.txt / easyprivacy.txt from folder d
//
// EasyList and EasyPrivacy are dual-licensed GPLv3+ / CC BY-SA 3.0 (https://easylist.to/pages/licence.html).
// The generated rules/*.json are derived works and are distributed under CC BY-SA 3.0 with attribution
// (see extension/rules/LICENSE.md); the rest of this project stays MIT.
//
// Only network rules that map 1:1 onto declarativeNetRequest are converted. Cosmetic (##) rules,
// regex rules, $popup/$csp/$redirect/$removeparam/$document-only and other unsupported options are
// skipped, so the result blocks a little less than a full EasyList blocker, never more.
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ext = join(root, 'extension');
const listDir = process.argv.includes('--lists') ? process.argv[process.argv.indexOf('--lists') + 1] : null;
const SOURCES = {
  easylist: 'https://easylist.to/easylist/easylist.txt',
  easyprivacy: 'https://easylist.to/easylist/easyprivacy.txt',
};
// Chrome guarantees every extension 30,000 enabled static rules; stay well under it.
const BUDGET = { easylist: 16000, easyprivacy: 12000 };   // 28,000 in total

const TYPE_MAP = {
  script: 'script', image: 'image', stylesheet: 'stylesheet', object: 'object', xmlhttprequest: 'xmlhttprequest',
  subdocument: 'sub_frame', media: 'media', font: 'font', ping: 'ping', websocket: 'websocket', other: 'other',
};
const SKIP_OPTS = new Set(['popup', 'csp', 'redirect', 'redirect-rule', 'removeparam', 'rewrite', 'generichide', 'elemhide',
  'specifichide', 'genericblock', 'badfilter', 'header', 'denyallow', 'permissions', 'urltransform', 'replace', 'to', 'method',
  'strict1p', 'strict3p', 'webrtc', 'empty', 'mp4', 'cname', 'all', 'popunder', 'inline-script', 'inline-font', 'ehide', 'ghide', 'shide', 'doc', 'document', 'frame', 'xhr', 'css', '1p', '3p', 'first-party']);
const URL_OK = /^[\x21-\x7e]+$/;
const DOMAIN_OK = /^[a-z0-9.-]+\.[a-z0-9-]{2,}$/i;

async function load(name) {
  if (listDir) return readFileSync(join(listDir, name + '.txt'), 'utf8');
  const r = await fetch(SOURCES[name]);
  if (!r.ok) throw new Error(`${SOURCES[name]}: HTTP ${r.status}`);
  return r.text();
}

// Returns { allow, block, domains } for one list.
function parse(text) {
  const out = { block: [], allow: [], plainDomains: new Map() };
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('!') || line.startsWith('[') || line.includes('##') || line.includes('#@#') || line.includes('#?#') || line.includes('#$#')) continue;
    const allow = line.startsWith('@@');
    if (allow) line = line.slice(2);
    let pattern = line, optStr = '';
    const dollar = line.lastIndexOf('$');
    if (dollar > 0 && !line.slice(dollar).includes('/')) { pattern = line.slice(0, dollar); optStr = line.slice(dollar + 1); }
    if (pattern.startsWith('/') && pattern.endsWith('/')) continue;                        // regex
    if (!pattern || pattern === '*' || pattern.length < 4 || !URL_OK.test(pattern) || pattern.startsWith('||*')) continue;
    const cond = {};
    let bad = false, types = [], notTypes = [];
    for (const o of optStr ? optStr.split(',') : []) {
      const neg = o.startsWith('~'), key = (neg ? o.slice(1) : o).split('=')[0].toLowerCase();
      if (key === 'third-party' || key === '3p') cond.domainType = neg ? 'firstParty' : 'thirdParty';
      else if (key === 'domain' || key === 'from') {
        const ds = o.slice(o.indexOf('=') + 1).split('|');
        const inc = ds.filter((d) => !d.startsWith('~')), exc = ds.filter((d) => d.startsWith('~')).map((d) => d.slice(1));
        if ([...inc, ...exc].some((d) => !DOMAIN_OK.test(d))) { bad = true; break; }      // entity wildcards like google.*
        if (inc.length) cond.initiatorDomains = inc;
        if (exc.length) cond.excludedInitiatorDomains = exc;
      } else if (key === 'match-case') cond.isUrlFilterCaseSensitive = true;
      else if (key === 'important') { /* priority handled below */ }
      else if (TYPE_MAP[key]) (neg ? notTypes : types).push(TYPE_MAP[key]);
      else { bad = true; break; }                                                          // unsupported / skip list
    }
    if (bad) continue;
    if (types.length) cond.resourceTypes = [...new Set(types)];
    else if (notTypes.length) cond.excludedResourceTypes = [...new Set([...notTypes, 'main_frame'])];
    // Pure "||domain^" rules with no other conditions are grouped later (one rule can list thousands of domains).
    const m = /^\|\|([a-z0-9.-]+)\^$/i.exec(pattern);
    if (!allow && m && DOMAIN_OK.test(m[1]) && !cond.initiatorDomains && !cond.excludedInitiatorDomains && !cond.resourceTypes && !cond.excludedResourceTypes) {
      const k = cond.domainType || 'any';
      if (!out.plainDomains.has(k)) out.plainDomains.set(k, new Set());
      out.plainDomains.get(k).add(m[1].toLowerCase());
      continue;
    }
    if (pattern.includes('|') && !/^\|\|?[^|]*\|?$/.test(pattern)) continue;              // '|' only as anchors
    cond.urlFilter = pattern;
    (allow ? out.allow : out.block).push(cond);
  }
  return out;
}

function toRules(parsed, budget) {
  const rules = [];
  let id = 1;
  // Allow (exception) rules first: they must win over blocks.
  for (const c of parsed.allow) rules.push({ id: id++, priority: 2, action: { type: 'allow' }, condition: c });
  for (const [k, set] of parsed.plainDomains) {
    const list = [...set].sort();
    for (let i = 0; i < list.length; i += 1000) {
      const condition = { requestDomains: list.slice(i, i + 1000) };
      if (k !== 'any') condition.domainType = k;
      rules.push({ id: id++, priority: 1, action: { type: 'block' }, condition });
    }
  }
  // Then URL-pattern rules, host-anchored ones first, until the budget is used.
  const blocks = parsed.block.sort((a, b) => (b.urlFilter.startsWith('||') - a.urlFilter.startsWith('||')));
  let skipped = 0;
  for (const c of blocks) {
    if (rules.length >= budget) { skipped++; continue; }
    rules.push({ id: id++, priority: 1, action: { type: 'block' }, condition: c });
  }
  return { rules, skipped };
}

const meta = {};
mkdirSync(join(ext, 'rules'), { recursive: true });
for (const name of ['easylist', 'easyprivacy']) {
  const text = await load(name);
  const version = (/^! Version: (\S+)/m.exec(text) || [])[1] || 'unknown';
  const parsed = parse(text);
  const { rules, skipped } = toRules(parsed, BUDGET[name]);
  const domains = [...parsed.plainDomains.values()].reduce((n, s) => n + s.size, 0);
  writeFileSync(join(ext, 'rules', `${name}.json`), JSON.stringify(rules));
  meta[name] = { version, source: SOURCES[name], rules: rules.length, domains, allowRules: parsed.allow.length, patternRulesDroppedForBudget: skipped };
  console.log(name, meta[name]);
}
writeFileSync(join(ext, 'rules', 'sources.json'), JSON.stringify(meta, null, 2) + '\n');
copyFileSync(join(root, 'scripts', 'skip-ads.js'), join(ext, 'skip-ads.js'));
console.log('copied scripts/skip-ads.js -> extension/skip-ads.js');
