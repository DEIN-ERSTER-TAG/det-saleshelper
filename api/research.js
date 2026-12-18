// Quick Research – ein Endpunkt, mehrere Rechercheschritte.
// Das Frontend ruft die Schritte parallel auf und zeigt jedes Ergebnis, sobald es da ist:
//   GET  /api/research?step=standorte&name=…   Standorte (Google via Serper + Bedrock)
//   GET  /api/research?step=ausbildung&name=…  Ausbildung (BA-Jobbörse + Google/Bedrock)
//   GET  /api/research?step=plattform&name=…   Präsenz auf deinerstertag.de
//   GET  /api/research?step=messen&name=…      Schülermessen (Messe-Scraper-Daten + Google/Bedrock)
//   POST /api/research?step=schulen            Body {standorte:[{label,lat,lng}]} → Schulen im 30-km-Umkreis
const L = require('./_quick-research-lib');

const DET = 'https://www.deinerstertag.de';
const BA_API = 'https://rest.arbeitsagentur.de/jobboerse/jobsuche-service/pc/v6/jobs';
const BA_HEADERS = { 'X-API-Key': 'jobboerse-jobsuche' }; // öffentlicher Schlüssel der BA-Jobsuche-App
const SCHOOL_API = 'https://location.detjob.app/schools/';
const RADIUS_KM = 30;
const MAX_SCHUL_STANDORTE = 60;

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#8211;/g, '–').replace(/&#8217;/g, '’').replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
}

// ── 1. Standorte ────────────────────────────────────────────────────────────
function score(r) {
  const t = (r.title + ' ' + r.url).toLowerCase();
  let p = 0;
  if (/standort|location|niederlassung/.test(t)) p += 2;
  if (/wikipedia/.test(t)) p += 1;
  if (/linkedin|facebook|instagram|youtube|kununu|indeed|stepstone|northdata/.test(t)) p -= 3;
  return p;
}
async function stepStandorte(name) {
  const results = await L.serperMulti([
    `${name} Standorte Deutschland`,
    `${name} Standorte Adressen Niederlassungen`,
    `${name} Unternehmen Hauptsitz Mitarbeiter`,
  ]);
  // Offizielle Standortseiten zuerst im Volltext lesen (Unternehmens-Website vor Wikipedia/Verzeichnissen)
  results.sort((a, b) => score(b) - score(a));
  const block = await L.buildSourceBlock(results, { fetchTop: 5, skip: ['linkedin.com', 'facebook.com', 'instagram.com', 'youtube.com'] });
  const data = await L.askJson(`Unternehmen: "${name}"

Aufgabe: Ermittle die Standorte dieses Unternehmens IN DEUTSCHLAND.
${block}

Antworte mit genau diesem JSON:
{
  "firmenname": "offizieller Name laut Quellen",
  "website": "Hauptwebsite oder null",
  "hauptsitz": "Ort oder null",
  "anzahl_standorte_de": {"wert": Zahl oder null, "text": "Originalangabe kurz, z. B. 'über 100 Standorte in Deutschland'", "quelle": "URL"} oder null,
  "standorte": [{"ort": "Stadt", "plz": "PLZ oder null", "adresse": "Straße Nr. oder null", "art": "z. B. Hauptsitz/Werk/Niederlassung oder null", "quelle": "URL"}]
}
Nur deutsche Standorte, die in den Quellen konkret genannt sind (höchstens 40, wichtigste zuerst). Keine Doppelungen.`);

  const standorte = (data.standorte || []).map(s => {
    const g = L.geocode({ plz: s.plz, ort: s.ort });
    return { ...s, lat: g ? g.lat : null, lng: g ? g.lng : null, plz: s.plz || (g && g.plz) || null };
  });
  return {
    firmenname: data.firmenname || name,
    website: data.website || null,
    hauptsitz: data.hauptsitz || null,
    anzahl_standorte_de: data.anzahl_standorte_de || null,
    standorte,
    quellen: results.slice(0, 8).map(r => ({ titel: r.title, url: r.url })),
  };
}

// ── 2. Ausbildung ───────────────────────────────────────────────────────────
async function baPage(params, page) {
  const qs = new URLSearchParams({ angebotsart: '4', size: '100', page: String(page), ...params });
  return L.getJson(`${BA_API}?${qs}`, { headers: BA_HEADERS }, 12000);
}

async function baAusbildung(name) {
  // 1) Freitextsuche → Arbeitgeber-Facette → passende Firmennamen finden
  const first = await baPage({ was: name }, 1);
  const facet = (first.facetten && first.facetten.arbeitgeber && first.facetten.arbeitgeber.counts) || {};
  const firmen = new Map();
  for (const [firma, n] of Object.entries(facet)) {
    const m = L.matchCompany(firma, name);
    if (m) firmen.set(firma, { firma, match: m, facetCount: n });
  }
  for (const s of first.ergebnisliste || []) {
    const m = L.matchCompany(s.firma, name);
    if (m && !firmen.has(s.firma)) firmen.set(s.firma, { firma: s.firma, match: m, facetCount: null });
  }

  // 2) Je passender Firma alle Angebote holen (max. 5 Seiten à 100)
  const firmList = [...firmen.values()].sort((a, b) => (a.match === 'exact' ? -1 : 1) - (b.match === 'exact' ? -1 : 1) || (b.facetCount || 0) - (a.facetCount || 0)).slice(0, 8);
  await Promise.all(firmList.map(async f => {
    const items = [];
    for (let p = 1; p <= 5; p++) {
      const d = await baPage({ arbeitgeber: f.firma }, p).catch(() => null);
      const list = (d && d.ergebnisliste) || [];
      items.push(...list);
      if (list.length < 100) { f.total = d ? d.maxErgebnisse : items.length; break; }
      f.total = d.maxErgebnisse;
    }
    f.items = items;
  }));

  // 3) Aggregieren: "exact" = das Unternehmen selbst, "family" = Tochter-/Schwesterfirmen
  const agg = (firms) => {
    const berufe = new Map();
    const orte = new Map();
    let angebote = 0;
    for (const f of firms) {
      angebote += f.total || f.items.length;
      for (const s of f.items) {
        const beruf = s.ausbildungsart === 'DUALES_STUDIUM'
          ? `Duales Studium: ${s.studiengang || s.stellenangebotsTitel}`
          : (s.hauptberuf || (s.alleBerufe || [])[0] || s.stellenangebotsTitel);
        berufe.set(beruf, (berufe.get(beruf) || 0) + 1);
        for (const loc of s.stellenlokationen || []) {
          const ort = ((loc.adresse && loc.adresse.ort) || '').split(',')[0].trim();
          if (!ort) continue;
          const key = L.normName(ort);
          const o = orte.get(key) || { ort, plz: loc.adresse.plz || null, lat: loc.breite || null, lng: loc.laenge || null, angebote: 0 };
          o.angebote++;
          if (!o.lat && loc.breite) { o.lat = loc.breite; o.lng = loc.laenge; }
          orte.set(key, o);
        }
      }
    }
    return {
      firmen: firms.map(f => ({ firma: f.firma, angebote: f.total || f.items.length })),
      angebote,
      berufe: [...berufe.entries()].sort((a, b) => b[1] - a[1]).map(([beruf, anzahl]) => ({ beruf, anzahl })),
      orte: [...orte.values()].sort((a, b) => b.angebote - a.angebote),
    };
  };
  const exact = firmList.filter(f => f.match === 'exact');
  const family = firmList.filter(f => f.match === 'family');
  return {
    unternehmen: agg(exact),
    verbundene: family.length ? agg(family) : null,
    suchlink: `https://www.arbeitsagentur.de/jobsuche/suche?angebotsart=4&was=${encodeURIComponent(name)}`,
  };
}

async function webAusbildung(name) {
  const results = await L.serperMulti([
    `${name} Ausbildungsplätze 2027 Anzahl Auszubildende`,
    `${name} Ausbildung duales Studium Ausbildungsberufe`,
  ]);
  const block = await L.buildSourceBlock(results, { fetchTop: 3, skip: ['linkedin.com', 'facebook.com', 'instagram.com', 'youtube.com', 'arbeitsagentur.de'] });
  return L.askJson(`Unternehmen: "${name}"

Aufgabe: Was veröffentlicht das Unternehmen selbst bzw. die Presse zu Ausbildung in Deutschland?
${block}

Antworte mit genau diesem JSON:
{
  "azubis_gesucht": {"wert": Zahl oder null, "text": "Originalangabe kurz, z. B. '500 Ausbildungsplätze für 2027'", "quelle": "URL"} oder null,
  "azubis_aktuell": {"wert": Zahl oder null, "text": "Originalangabe, z. B. 'rund 1.300 Auszubildende'", "quelle": "URL"} oder null,
  "ausbildungsberufe": [{"name": "Beruf bzw. Studiengang", "quelle": "URL"}],
  "karriereseite": "URL der Ausbildungs-/Karriereseite oder null"
}
"azubis_gesucht" = offene Plätze/Neueinstellungen pro Jahr; "azubis_aktuell" = Gesamtzahl Auszubildende. Höchstens 30 Berufe.`);
}

async function stepAusbildung(name) {
  const [ba, web] = await Promise.all([
    baAusbildung(name).catch(e => ({ fehler: e.message })),
    webAusbildung(name).catch(e => ({ fehler: e.message })),
  ]);
  return { ba, web };
}

// ── 3. Plattform deinerstertag.de ───────────────────────────────────────────
let exportCache = null;
async function exportJobs() {
  if (exportCache && Date.now() - exportCache.t < 3600e3) return exportCache.map;
  const d = await L.getJson(`${DET}/wp-json/det/v1/export-jobs`, {}, 15000);
  const map = new Map((d.jobs || []).map(j => [j.ID, j]));
  exportCache = { t: Date.now(), map };
  return map;
}

function videoTypeFromUrl(url) {
  const slug = url.replace(/\/$/, '').split('/').pop();
  if (/(^|-)vr(-|$)/.test(slug)) return '360°-Film';
  if (/(^|-)ke(-|$)/.test(slug)) return '#kurzerklärt';
  return null;
}

async function stepPlattform(name) {
  const [search, messeSearch, jobs] = await Promise.all([
    L.getJson(`${DET}/wp-json/wp/v2/search?search=${encodeURIComponent(name)}&per_page=100`, {}, 12000),
    L.getJson(`${DET}/wp-json/wp/v2/search?search=${encodeURIComponent(name + ' messe')}&per_page=50`, {}, 12000).catch(() => []),
    exportJobs().catch(() => new Map()),
  ]);

  const berufsvideos = [];
  const unternehmensseiten = [];
  const reports = [];
  const erwaehnungen = [];
  for (const r of search) {
    const title = decodeEntities(r.title);
    if (r.subtype === 'jobpage') {
      const m = /\(([^()]+)\)\s*$/.exec(title);
      const firma = m ? m[1] : '';
      if (!L.matchCompany(firma, name)) continue;
      const exp = jobs.get(r.id);
      berufsvideos.push({
        beruf: title.replace(/\s*\([^()]+\)\s*$/, ''),
        firma,
        typ: exp ? exp.video_label : (videoTypeFromUrl(r.url) || 'Video'),
        url: r.url,
      });
    } else if (r.subtype === 'companypage' && L.matchCompany(title, name)) {
      unternehmensseiten.push({ name: title, url: r.url });
    } else if (r.subtype === 'reportpage' && L.matchCompany(title, name)) {
      reports.push({ name: title, url: r.url });
    } else if (r.subtype === 'post') {
      erwaehnungen.push({ titel: title, url: r.url });
    }
  }

  // Unternehmensvideo: eingebettetes Video auf der Unternehmensseite oder ein
  // "Insights"/"7 Fragen"-Video des Unternehmens im Video-Export.
  const unternehmensvideos = [];
  await Promise.all(unternehmensseiten.map(async u => {
    try {
      const res = await L.fetchWithTimeout(u.url, {}, 8000);
      const html = await res.text();
      if (/\.m3u8|youtube\.com\/embed|youtube-nocookie\.com\/embed|<video\b|vimeo\.com\/video/i.test(html)) {
        unternehmensvideos.push({ name: u.name, url: u.url, hinweis: 'Video auf Unternehmensseite eingebettet' });
      }
    } catch (_) { /* Seite nicht erreichbar → kein Video erkannt */ }
  }));
  for (const j of jobs.values()) {
    if (['Insights', '7 Fragen'].includes(j.video_label) && j.company && L.matchCompany(j.company.name, name)) {
      unternehmensvideos.push({ name: decodeEntities(j.post_title), url: null, hinweis: `Format „${j.video_label}“` });
    }
  }

  const messeErwaehnungen = (messeSearch || [])
    .filter(r => r.subtype === 'post' || r.subtype === 'page')
    .filter(r => /messe/i.test(decodeEntities(r.title)) || r.subtype === 'post')
    .map(r => ({ titel: decodeEntities(r.title), url: r.url }))
    .slice(0, 5);

  // Doppelte Berufe (gleicher Beruf mit 360° + #kurzerklärt) zusammenfassen
  const berufe = [...new Set(berufsvideos.map(b => b.beruf))];
  return { berufsvideos, berufe, unternehmensseiten, unternehmensvideos, reports, erwaehnungen: erwaehnungen.slice(0, 5), messeErwaehnungen };
}

// ── 4. Schülermessen ────────────────────────────────────────────────────────
function messeLabel(a) {
  if (a.u && a.u.includes('vocatium.de')) {
    const city = a.u.replace(/\/$/, '').split('/').pop();
    return `vocatium ${city.charAt(0).toUpperCase() + city.slice(1)}`;
  }
  return a.m;
}

async function stepMessen(name) {
  const data = L.messen();
  const lokal = data.aussteller
    .map(a => ({ a, m: L.matchCompany(a.n, name) }))
    .filter(x => x.m)
    .map(({ a, m }) => ({ aussteller: a.n, messe: messeLabel(a), url: a.u || null, match: m }));

  const results = await L.serperMulti([
    `${name} Schülermesse`,
    `${name} Ausbildungsmesse Berufsmesse Aussteller`,
    `"${name}" vocatium OR Azubitage OR "Einstieg" OR Berufsinformationsmesse OR "Nacht der Ausbildung"`,
  ], 10);
  let web = null;
  try {
    const block = await L.buildSourceBlock(results, { fetchTop: 0 });
    web = await L.askJson(`Unternehmen: "${name}"

Aufgabe: Nimmt das Unternehmen an Schüler-, Ausbildungs- oder Berufsmessen teil (als Aussteller/Teilnehmer)?
${block}

Antworte mit genau diesem JSON:
{
  "teilnahme_erwaehnt": true oder false,
  "messen": [{"name": "Name der Messe", "ort": "Ort oder null", "datum": "Datum/Jahr oder null", "quelle": "URL"}]
}
Nur Messen, bei denen das Unternehmen in der Quelle ausdrücklich als Aussteller/Teilnehmer genannt ist. Höchstens 10.`, 1500);
  } catch (e) {
    web = { fehler: e.message };
  }
  return { lokal, lokalStand: `${data.quelle}, Stand ${data.stand}`, web, quellen: results.slice(0, 6).map(r => ({ titel: r.title, url: r.url })) };
}

// ── 5. Schulpotenzial ───────────────────────────────────────────────────────
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  }));
  return out;
}

async function stepSchulen(standorte) {
  const list = (standorte || []).filter(s => s && isFinite(s.lat) && isFinite(s.lng)).slice(0, MAX_SCHUL_STANDORTE);
  const unique = new Map();
  const perStandort = await mapLimit(list, 8, async s => {
    const qs = new URLSearchParams({ lat: s.lat, lng: s.lng, dist: RADIUS_KM, limit: 5000 });
    try {
      const d = await L.getJson(`${SCHOOL_API}?${qs}`, { headers: { Referer: `${DET}/fuer-unternehmen/` } }, 15000);
      const res = (d.data && d.data.results) || [];
      let partner = 0, netzwerk = 0, ohne = 0;
      const schulen = [];
      for (const r of res) {
        if (r.relation === 'direkte Partnerschule') partner++;
        else if (r.relation === 'indirekte Partnerschule') netzwerk++;
        else { ohne++; continue; }
        schulen.push({ id: r.id, name: r.name, ort: r.city, rel: r.relation === 'direkte Partnerschule' ? 'P' : 'N', km: Math.round(parseFloat(r.distance) * 10) / 10 });
        unique.set(r.id, r.relation);
      }
      return { label: s.label, lat: s.lat, lng: s.lng, partner, netzwerk, gesamt: partner + netzwerk, ohneBeziehung: ohne, schulen };
    } catch (e) {
      return { label: s.label, fehler: e.message };
    }
  });
  const vals = [...unique.values()];
  return {
    radiusKm: RADIUS_KM,
    standorte: perStandort,
    gesamtUnique: {
      partner: vals.filter(v => v === 'direkte Partnerschule').length,
      netzwerk: vals.filter(v => v === 'indirekte Partnerschule').length,
      gesamt: vals.length,
    },
    begrenzt: (standorte || []).length > MAX_SCHUL_STANDORTE,
    quelle: 'Schulsuche deinerstertag.de (location.detjob.app)',
  };
}

// ── Handler ─────────────────────────────────────────────────────────────────
module.exports = async function handler(req, res) {
  const step = (req.query && req.query.step) || '';
  const name = String((req.query && req.query.name) || '').trim().slice(0, 120);
  try {
    let out;
    if (step === 'schulen') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      out = await stepSchulen(body.standorte);
    } else {
      if (!name) return res.status(400).json({ fehler: 'Bitte einen Unternehmensnamen angeben.' });
      if (step === 'standorte') out = await stepStandorte(name);
      else if (step === 'ausbildung') out = await stepAusbildung(name);
      else if (step === 'plattform') out = await stepPlattform(name);
      else if (step === 'messen') out = await stepMessen(name);
      else return res.status(400).json({ fehler: 'Unbekannter Schritt: ' + step });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ ...out, abgerufen: new Date().toISOString() });
  } catch (err) {
    console.error(step, err);
    res.status(500).json({ fehler: err.message || String(err) });
  }
};
