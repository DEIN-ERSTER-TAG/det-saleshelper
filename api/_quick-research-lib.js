// Gemeinsame Hilfsfunktionen für Quick Research.
// Datei beginnt mit "_", daher von Vercel NICHT als eigener API-Endpunkt behandelt.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { BedrockRuntimeClient, InvokeModelCommand } = require('@aws-sdk/client-bedrock-runtime');

const UA = 'Mozilla/5.0 (compatible; DET-QuickResearch/1.0)';

// ── Bedrock (wie im Präsentations-Generator) ────────────────────────────────
// AWS_BEARER_TOKEN_BEDROCK hat Vorrang (SDK erkennt ihn automatisch), sonst
// Fallback auf das alte Access-Key/Secret-Paar.
const bedrock = new BedrockRuntimeClient({
  region: process.env.AWS_REGION || 'eu-central-1',
  ...(process.env.AWS_BEARER_TOKEN_BEDROCK ? {} : {
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    },
  }),
});

const FALLBACK_MODEL_IDS = [
  'eu.anthropic.claude-sonnet-4-5-20250929-v1:0',
  'eu.anthropic.claude-haiku-4-5-20251001-v1:0',
  'eu.anthropic.claude-opus-4-6-v1',
];
const RETRYABLE = ['ServiceUnavailableException', 'ThrottlingException', 'ModelNotReadyException'];

const SYSTEM_PROMPT = `Du bist Recherche-Assistent für das Sales-Team von DEIN ERSTER TAG (Berufsorientierung mit Videos für Schulen).
Du bekommst Suchergebnisse und Webseitentexte zu einem Unternehmen und extrahierst daraus Fakten.
REGELN: (1) Nutze NUR Informationen aus den gelieferten Quellen. Erfinde nichts, schätze keine Zahlen.
(2) Jede Angabe bekommt die URL der Quelle, aus der sie stammt. (3) Wenn etwas nicht in den Quellen steht: null bzw. leere Liste.
(4) Nur Angaben zum genannten Unternehmen selbst – nicht zu eigenständigen Konzerngesellschaften mit ähnlichem Namen (z. B. bei "Siemens" nicht Siemens Healthineers oder Siemens Energy), es sei denn, sie werden ausdrücklich gesucht.
(5) Quellen-URLs exakt aus den gelieferten Quellen übernehmen, keine Google-Weiterleitungslinks.
(6) Antworte ausschließlich mit gültigem JSON ohne Markdown-Codeblock und ohne weiteren Text.`;

const FAST_MODEL_ID = 'eu.anthropic.claude-haiku-4-5-20251001-v1:0';

async function callBedrock(userPrompt, maxTokens = 4000, model) {
  const primary = model || process.env.BEDROCK_MODEL_ID || 'eu.anthropic.claude-sonnet-4-6';
  const modelIds = [primary, ...FALLBACK_MODEL_IDS.filter(id => id !== primary)];
  for (let i = 0; i < modelIds.length; i++) {
    try {
      const res = await bedrock.send(new InvokeModelCommand({
        modelId: modelIds[i],
        contentType: 'application/json',
        accept: 'application/json',
        body: JSON.stringify({
          anthropic_version: 'bedrock-2023-05-31',
          max_tokens: maxTokens,
          temperature: 0,
          system: SYSTEM_PROMPT,
          messages: [{ role: 'user', content: userPrompt }],
        }),
      }));
      const body = JSON.parse(Buffer.from(res.body).toString('utf8'));
      return body.content[0].text;
    } catch (err) {
      if (i === modelIds.length - 1 || !RETRYABLE.includes(err.name)) throw err;
      console.warn(`Bedrock ${modelIds[i]}: ${err.name} – weiche auf ${modelIds[i + 1]} aus`);
    }
  }
}

function parseJson(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(t); } catch (_) { /* weiter unten */ }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(t.slice(start, end + 1));
  throw new Error('KI-Antwort war kein JSON');
}

async function askJson(prompt, maxTokens, model) {
  return parseJson(await callBedrock(prompt, maxTokens, model));
}
// Schnelles Modell für kleine Aufräum-/Zuordnungsaufgaben
async function askJsonFast(prompt, maxTokens = 3000) {
  return askJson(prompt, maxTokens, FAST_MODEL_ID);
}

// ── HTTP-Helfer ─────────────────────────────────────────────────────────────
async function fetchWithTimeout(url, opts = {}, ms = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal, headers: { 'User-Agent': UA, ...(opts.headers || {}) } });
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(url, opts, ms) {
  const res = await fetchWithTimeout(url, opts, ms);
  if (!res.ok) throw new Error(`HTTP ${res.status} bei ${new URL(url).host}`);
  return res.json();
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(nav|footer|header)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#8211;/g, '–').replace(/&#\d+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchPageText(url, maxChars = 9000) {
  try {
    const res = await fetchWithTimeout(url, {}, 9000);
    if (!res.ok) return '';
    const type = res.headers.get('content-type') || '';
    if (!type.includes('html')) return '';
    return htmlToText(await res.text()).slice(0, maxChars);
  } catch (_) {
    return '';
  }
}

// ── Serper (Google-Suche) ───────────────────────────────────────────────────
async function serper(q, num = 10) {
  if (!process.env.SERPER_API_KEY) throw new Error('SERPER_API_KEY fehlt');
  const data = await getJson('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'X-API-KEY': process.env.SERPER_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q, gl: 'de', hl: 'de', num }),
  }, 10000);
  return (data.organic || []).map(o => ({ title: o.title, url: o.link, snippet: o.snippet || '' }));
}

// Google-Bildersuche über Serper
async function serperImages(q, num = 20) {
  if (!process.env.SERPER_API_KEY) throw new Error('SERPER_API_KEY fehlt');
  const data = await getJson('https://google.serper.dev/images', {
    method: 'POST',
    headers: { 'X-API-KEY': process.env.SERPER_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q, gl: 'de', hl: 'de', num }),
  }, 10000);
  return data.images || [];
}

// ── Upstash Redis (REST) ────────────────────────────────────────────────────
async function redis(...args) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Speicher (Upstash) nicht konfiguriert');
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const json = await res.json();
  if (json.error) throw new Error('Upstash: ' + json.error);
  return json.result;
}

// Mehrere Suchen parallel, Ergebnisse nach URL entdoppeln.
async function serperMulti(queries, num = 10) {
  const all = await Promise.all(queries.map(q => serper(q, num).catch(() => [])));
  const seen = new Set();
  const out = [];
  for (const list of all) for (const r of list) {
    if (seen.has(r.url)) continue;
    seen.add(r.url);
    out.push(r);
  }
  return out;
}

// Suchergebnisse + Volltexte der wichtigsten Seiten zu einem Prompt-Block zusammenbauen.
async function buildSourceBlock(results, { fetchTop = 3, skip = [] } = {}) {
  const toFetch = results.filter(r => !skip.some(s => r.url.includes(s))).slice(0, fetchTop);
  const texts = await Promise.all(toFetch.map(r => fetchPageText(r.url)));
  let block = 'SUCHERGEBNISSE:\n' + results.slice(0, 25).map((r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${r.snippet}`).join('\n\n');
  toFetch.forEach((r, i) => {
    if (texts[i]) block += `\n\nSEITENTEXT von ${r.url}:\n${texts[i]}`;
  });
  return block;
}

// ── Namensabgleich ──────────────────────────────────────────────────────────
const LEGAL_FORMS = /\b(gmbh|ag|se|kg|kgaa|ohg|gbr|ug|e\.?\s?v|co|mbh|haftungsbeschränkt|holding|group|gruppe|deutschland|germany|international)\b/g;

function normName(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function coreName(s) {
  return normName(String(s || '').replace(/gmbh(?=[a-zäöü])/gi, 'GmbH '))
    .replace(LEGAL_FORMS, ' ').replace(/\s+/g, ' ').trim();
}

// Zusätze, die dasselbe Unternehmen meinen (Niederlassungen, Regionen, Markt-/Filialgesellschaften).
const SAME_COMPANY_WORDS = new Set([
  'markt', 'maerkte', 'zwnl', 'zweigniederlassung', 'zn', 'niederlassung', 'nl', 'filiale', 'filialen', 'standort',
  'nord', 'sud', 'sued', 'ost', 'west', 'mitte', 'nordost', 'nordwest', 'sudwest', 'suedwest', 'sudost', 'suedost',
  'region', 'regional', 'regionalgesellschaft', 'zentrale', 'hauptverwaltung', 'konzern', 'vertrieb', 'vertriebs',
  'ausbildung', 'karriere', 'personal', 'hr', 'verwaltung', 'gesellschaft', 'und', 'der', 'fur', 'fuer',
]);

// 'exact'  = dasselbe Unternehmen (z. B. "Siemens" ↔ "SIEMENS AG", "REWE" ↔ "REWE Markt GmbH ZwNL Nord")
// 'family' = beginnt mit dem Namen, ist aber eine eigene Gesellschaft (z. B. "Siemens Mobility GmbH")
// null     = kein Treffer
function matchCompany(candidate, query) {
  const c = coreName(candidate);
  const q = coreName(query);
  if (!c || !q) return null;
  if (c === q) return 'exact';
  if (c.startsWith(q + ' ')) {
    const rest = c.slice(q.length).trim().split(' ');
    return rest.every(w => SAME_COMPANY_WORDS.has(w)) ? 'exact' : 'family';
  }
  return null;
}

// ── Lokale Daten ────────────────────────────────────────────────────────────
let _geo = null;
let _messen = null;
function loadData(file) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'quick-research', file), 'utf8'));
}
function geo() { return _geo || (_geo = loadData('geo.json')); }
function messen() { return _messen || (_messen = loadData('messen.json')); }

// Ort oder PLZ → Koordinaten (GeoNames). Gibt null zurück, wenn unbekannt.
function geocode({ plz, ort }) {
  const g = geo();
  if (plz && g.plz[String(plz).trim()]) {
    const [lat, lng, o] = g.plz[String(plz).trim()];
    return { lat, lng, ort: o };
  }
  if (ort) {
    const base = String(ort).toLowerCase().split(',')[0].split('/')[0].replace(/\(.*\)/, '')
      .replace(/\ba\.\s?d\.\s?/g, 'an der ').replace(/\ba\.\s?m\.\s?/g, 'am main ')
      .replace(/\bi\.\s?/g, 'im ').replace(/\bst\.\s?/g, 'sankt ').replace(/\s+/g, ' ').trim();
    const variants = [
      base,
      base.replace(/^sankt /, 'st. '),
      base.split('-')[0].trim(),                         // "München-Allach" → "münchen"
      base.replace(/ (am|an der|in der|in|im|bei|ob der) .*$/, ''),
    ];
    for (const v of variants) {
      const hit = g.ort[v];
      if (hit) return { lat: hit[0], lng: hit[1], plz: hit[2], ort: String(ort).split(',')[0].trim() };
    }
    // Letzter Versuch: Ortsname beginnt mit dem gesuchten Namen ("Wegberg" → "Wegberg-…")
    const pre = variants[2];
    if (pre.length >= 4) {
      const k = Object.keys(g.ort).find(o => o.startsWith(pre + ' ') || o.startsWith(pre + '-'));
      if (k) { const hit = g.ort[k]; return { lat: hit[0], lng: hit[1], plz: hit[2], ort: String(ort).split(',')[0].trim() }; }
    }
  }
  return null;
}

function haversineKm(a, b) {
  const R = 6371;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

module.exports = {
  askJson, askJsonFast, callBedrock, serperImages, redis, fetchWithTimeout, getJson, fetchPageText, htmlToText,
  serper, serperMulti, buildSourceBlock,
  normName, coreName, matchCompany, geocode, haversineKm, messen,
};
