// Quick Research – ein Endpunkt, mehrere Schritte (?step=…). Das Frontend ruft die
// Rechercheschritte parallel auf und zeigt jedes Ergebnis, sobald es da ist.
//   GET  standorte&name=   Standorte + Mitarbeiterzahl/Größe (Google via Serper + Bedrock)
//   GET  ausbildung&name=  Ausbildung (BA-Jobbörse + Google/Bedrock), Berufe zusammengeführt
//   GET  plattform&name=   Präsenz auf deinerstertag.de
//   GET  messen&name=      Schülermessen (Messe-Scraper-Daten + Google/Bedrock)
//   GET  bilder&name=      10 Fotos (Google-Bildersuche) für Präsentationen
//   POST schulen           Body {standorte:[{label,lat,lng}]} → Schulen im 30-km-Umkreis
//   GET  bild&url=         Bild-Weiterleitung (für die Übergabe an den Präsentationsgenerator)
//   POST speichern         Body {name, firmenname, groesse, data} → gespeicherte Recherche
//   GET  liste             gespeicherte Recherchen (neueste zuerst)
//   GET  laden&id=         eine gespeicherte Recherche
const L = require('./_quick-research-lib');

const DET = 'https://www.deinerstertag.de';
const BA_API = 'https://rest.arbeitsagentur.de/jobboerse/jobsuche-service/pc/v6/jobs';
const BA_HEADERS = { 'X-API-Key': 'jobboerse-jobsuche' }; // öffentlicher Schlüssel der BA-Jobsuche-App
const SCHOOL_API = 'https://location.detjob.app/schools/';
const RADIUS_KM = 30;
const MAX_SCHUL_STANDORTE = 60;
const SAVE_TTL_SEC = 180 * 24 * 3600; // 6 Monate, wie die übrigen SalesHelper-Daten

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#8211;/g, '–').replace(/&#8217;/g, '’').replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
}

// ── 1. Standorte + Unternehmensgröße ────────────────────────────────────────
function score(r) {
  const t = (r.title + ' ' + r.url).toLowerCase();
  let p = 0;
  if (/standort|location|niederlassung|mitarbeit|beschäftigt/.test(t)) p += 2;
  if (/wikipedia/.test(t)) p += 1;
  if (/linkedin|facebook|instagram|youtube|kununu|indeed|stepstone|northdata/.test(t)) p -= 3;
  return p;
}

function groesse(n) {
  if (!n || !isFinite(n)) return null;
  if (n <= 500) return 'klein';
  if (n <= 2000) return 'mittelstand';
  return 'gross';
}

// Gezielte Nachsuche, wenn nur eine weltweite Mitarbeiterzahl gefunden wurde
async function mitarbeitendeDeutschland(name) {
  const results = await L.serperMulti([
    `${name} Mitarbeiter in Deutschland`,
    `${name} Beschäftigte Deutschland Arbeitgeber`,
  ]);
  if (!results.length) return null;
  const block = 'SUCHERGEBNISSE:\n' + results.slice(0, 16).map((r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${r.snippet}`).join('\n\n');
  const r = await L.askJson(`Unternehmen: "${name}". Wie viele Mitarbeitende hat das Gesamtunternehmen IN DEUTSCHLAND?
Nur Angaben, die sich ausdrücklich auf ganz Deutschland beziehen (nicht auf eine Region, ein Bundesland oder einen Standort). Bei mehreren Angaben die aktuellste und plausibelste wählen.
${block}
Antworte mit genau einem JSON-Objekt: {"wert": Zahl oder null, "text": "Originalangabe kurz", "quelle": "URL"}`, 500);
  return r && r.wert ? r : null;
}

async function stepStandorte(name) {
  const results = await L.serperMulti([
    `${name} Standorte Deutschland`,
    `${name} Standorte Adressen Niederlassungen`,
    `${name} Mitarbeiter Deutschland Anzahl Beschäftigte`,
  ]);
  results.sort((a, b) => score(b) - score(a));
  const block = await L.buildSourceBlock(results, { fetchTop: 5, skip: ['linkedin.com', 'facebook.com', 'instagram.com', 'youtube.com'] });
  const data = await L.askJson(`Unternehmen: "${name}"

Aufgabe: Ermittle die Standorte dieses Unternehmens IN DEUTSCHLAND und die Zahl der Mitarbeitenden.
${block}

Antworte mit genau diesem JSON:
{
  "firmenname": "offizieller Name laut Quellen",
  "website": "Hauptwebsite oder null",
  "hauptsitz": "Ort oder null",
  "anzahl_standorte_de": {"wert": Zahl oder null, "text": "Originalangabe kurz", "quelle": "URL"} oder null,
  "mitarbeitende_de": {"wert": Zahl, "text": "Originalangabe kurz, z. B. 'rund 85.000 Beschäftigte in Deutschland'", "quelle": "URL"} oder null,
  "mitarbeitende_weltweit": {"wert": Zahl, "text": "Originalangabe kurz", "quelle": "URL"} oder null,
  "standorte": [{"ort": "Stadt", "plz": "PLZ oder null", "adresse": "Straße Nr. oder null", "art": "z. B. Hauptsitz/Werk/Niederlassung oder null", "quelle": "URL"}]
}
"mitarbeitende_de" nur, wenn die Quelle ausdrücklich Deutschland meint (oder das Unternehmen nur in Deutschland tätig ist). Sonst null und die Zahl unter "mitarbeitende_weltweit".
Nur deutsche Standorte, die in den Quellen konkret genannt sind (höchstens 40, wichtigste zuerst). Keine Doppelungen.`);

  const standorte = (data.standorte || []).map(s => {
    const g = L.geocode({ plz: s.plz, ort: s.ort });
    return { ...s, lat: g ? g.lat : null, lng: g ? g.lng : null, plz: s.plz || (g && g.plz) || null };
  });
  let maDe = data.mitarbeitende_de && data.mitarbeitende_de.wert ? data.mitarbeitende_de : null;
  const maWelt = data.mitarbeitende_weltweit && data.mitarbeitende_weltweit.wert ? data.mitarbeitende_weltweit : null;
  if (!maDe) maDe = await mitarbeitendeDeutschland(data.firmenname || name).catch(() => null);
  let kat = maDe ? groesse(Number(maDe.wert)) : null;
  // Weltweit höchstens 500 → in Deutschland erst recht klein
  if (!kat && maWelt && Number(maWelt.wert) <= 500) kat = 'klein';
  return {
    firmenname: data.firmenname || name,
    website: data.website || null,
    hauptsitz: data.hauptsitz || null,
    anzahl_standorte_de: data.anzahl_standorte_de || null,
    mitarbeitende_de: maDe,
    mitarbeitende_weltweit: maWelt,
    groesse: kat,
    standorte,
    quellen: results.slice(0, 8).map(r => ({ titel: r.title, url: r.url })),
  };
}

// ── 2. Ausbildung ───────────────────────────────────────────────────────────
async function baPage(params, page) {
  const qs = new URLSearchParams({ angebotsart: '4', size: '100', page: String(page), ...params });
  return L.getJson(`${BA_API}?${qs}`, { headers: BA_HEADERS }, 12000);
}

// Alle Arbeitgeber der BA-Jobbörse, deren Name mit dem Suchnamen beginnt, samt Angeboten
async function baFirmen(name) {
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
  const list = [...firmen.values()]
    .sort((a, b) => (a.match === 'exact' ? -1 : 1) - (b.match === 'exact' ? -1 : 1) || (b.facetCount || 0) - (a.facetCount || 0))
    .slice(0, 10);
  await Promise.all(list.map(async f => {
    const items = [];
    const maxPages = f.match === 'exact' ? 5 : 2;
    for (let p = 1; p <= maxPages; p++) {
      const d = await baPage({ arbeitgeber: f.firma }, p).catch(() => null);
      const l = (d && d.ergebnisliste) || [];
      items.push(...l);
      f.total = d ? d.maxErgebnisse : items.length;
      if (l.length < 100) break;
    }
    f.items = items;
  }));
  return list;
}

// Ähnlich benannte Arbeitgeber: gehören sie zur Firmengruppe oder sind sie eigenständig?
async function klassifiziereFirmen(name, family) {
  if (!family.length) return new Set();
  try {
    const r = await L.askJsonFast(`Unternehmen, über das recherchiert wird: "${name}".
Diese Arbeitgeber aus der Jobbörse beginnen mit demselben Namen:
${family.map(f => '- ' + f.firma).join('\n')}

Ordne jeden zu:
- "gruppe": gehört zum selben Unternehmen bzw. zur selben Firmengruppe (z. B. Logistik-, Service-, Kfz- oder Vertriebsgesellschaft desselben Unternehmens, Niederlassung, Zweigniederlassung).
- "eigenstaendig": eigenständiges Unternehmen bzw. Konzerngesellschaft mit eigener Marke und eigenem Geschäft (z. B. bei "Siemens": Siemens Healthineers, Siemens Energy, Siemens Mobility, Siemens-Betriebskrankenkasse, Siemens Gamesa) oder bloße Namensgleichheit.
Nutze dafür ausdrücklich dein Allgemeinwissen.
JSON: {"gruppe": ["exakter Name", …], "eigenstaendig": ["exakter Name", …]}`, 1500);
    return new Set(r.gruppe || []);
  } catch (e) {
    console.warn('Firmen-Klassifizierung fehlgeschlagen:', e.message);
    return new Set();
  }
}

function baBerufName(s) {
  return s.ausbildungsart === 'DUALES_STUDIUM'
    ? `Duales Studium: ${s.studiengang || s.stellenangebotsTitel}`
    : (s.hauptberuf || (s.alleBerufe || [])[0] || s.stellenangebotsTitel);
}

// Einfache Vereinheitlichung, falls die KI-Zusammenführung ausfällt
function normBeruf(n) {
  return String(n || '')
    .replace(/\s*\((m|w|d|f|x)\s*\/\s*(m|w|d|f|x)(\s*\/\s*(m|w|d|f|x))?\)/gi, '')
    .replace(/\/-?frau/g, '*frau').replace(/\/in\b/g, '*in').replace(/\s+-\s+/g, ' – ')
    .trim();
}

async function fuehreBerufeZusammen(baBerufe, webBerufe) {
  const fallback = () => {
    const out = new Map();
    for (const b of baBerufe) { const k = normBeruf(b.name); const o = out.get(k) || { name: k, aus: [] }; o.aus.push(b.name); out.set(k, o); }
    for (const w of webBerufe) { const k = normBeruf(w); if (![...out.keys()].some(x => x.toLowerCase() === k.toLowerCase())) out.set(k, { name: k, aus: [w] }); }
    return [...out.values()];
  };
  if (!baBerufe.length && !webBerufe.length) return [];
  try {
    const r = await L.askJsonFast(`Führe diese Ausbildungsberufe und dualen Studiengänge eines Unternehmens zu EINER Liste zusammen.

Liste A (Jobbörse): ${JSON.stringify(baBerufe.map(b => b.name))}
Liste B (Website/Presse): ${JSON.stringify(webBerufe)}

Regeln:
- Gleiche Berufe mit unterschiedlicher Schreibweise nur einmal aufführen.
- Schreibweise vereinheitlichen, gendern mit *in: z. B. "Elektroniker*in für Betriebstechnik", "Industriekaufmann*frau", "Fachkraft für Lagerlogistik", "Mechatroniker*in".
- Kein "(m/w/d)", kein Jahr, keine Standortangaben.
- Duale Studiengänge als "Duales Studium: <Fach>" (ohne "Bachelor of …"-Zusatz).
- Unterschiedliche Berufe bleiben getrennt (z. B. "Fachlagerist*in" ≠ "Fachkraft für Lagerlogistik").
- Praktika, Schülerpraktika, Werkstudentenjobs und Weiterbildungen weglassen.
- "aus" enthält die exakten Originalnamen aus Liste A und B, die zu diesem Eintrag gehören.
JSON: {"berufe": [{"name": "…", "aus": ["…"]}]}`, 3500);
    return Array.isArray(r.berufe) && r.berufe.length ? r.berufe : fallback();
  } catch (e) {
    console.warn('Berufe-Zusammenführung fehlgeschlagen:', e.message);
    return fallback();
  }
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
  const baP = baFirmen(name);
  const klassP = baP.then(list => klassifiziereFirmen(name, list.filter(f => f.match === 'family')), () => new Set());
  const [baR, klassR, webR] = await Promise.allSettled([baP, klassP, webAusbildung(name)]);
  const list = baR.status === 'fulfilled' ? baR.value : [];
  const gruppe = klassR.status === 'fulfilled' ? klassR.value : new Set();
  const web = webR.status === 'fulfilled' ? webR.value : {};

  const included = list.filter(f => f.match === 'exact' || gruppe.has(f.firma));
  const verbundene = list.filter(f => f.match === 'family')
    .map(f => ({ firma: f.firma, angebote: f.total || f.items.length, eingerechnet: gruppe.has(f.firma) }))
    .sort((a, b) => (b.eingerechnet - a.eingerechnet) || (b.angebote - a.angebote));

  // BA aggregieren (nur eingerechnete Firmen)
  const baBerufe = new Map();
  const orte = new Map();
  let angebote = 0;
  for (const f of included) {
    angebote += f.total || f.items.length;
    for (const s of f.items) {
      const b = baBerufName(s);
      const e = baBerufe.get(b) || { name: b, anzahl: 0, ref: s.referenznummer };
      e.anzahl++;
      baBerufe.set(b, e);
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

  const webBerufe = [...new Set((web.ausbildungsberufe || []).map(b => b.name).filter(Boolean))];
  const merged = await fuehreBerufeZusammen([...baBerufe.values()], webBerufe);
  const berufe = merged.map(m => {
    const src = (m.aus || []).map(a => baBerufe.get(a)).filter(Boolean);
    const anzahl = src.reduce((n, b) => n + b.anzahl, 0);
    const ref = src[0] && src[0].ref;
    return { name: m.name, anzahl, url: ref ? `https://www.arbeitsagentur.de/jobsuche/jobdetail/${encodeURIComponent(ref)}` : null };
  }).sort((a, b) => b.anzahl - a.anzahl);

  return {
    angebote,
    firmen: included.map(f => ({ firma: f.firma, angebote: f.total || f.items.length })),
    verbundene,
    berufe,
    orte: [...orte.values()].sort((a, b) => b.angebote - a.angebote),
    suchlink: `https://www.arbeitsagentur.de/jobsuche/suche?angebotsart=4&was=${encodeURIComponent(name)}`,
    azubis_gesucht: web.azubis_gesucht || null,
    azubis_aktuell: web.azubis_aktuell || null,
    karriereseite: web.karriereseite || null,
    webQuellen: (web.ausbildungsberufe || []).map(b => b.quelle).filter(Boolean),
    fehler: baR.status === 'rejected' && webR.status === 'rejected' ? 'BA-Jobbörse und Web-Recherche nicht erreichbar' : null,
  };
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
  let logo = null;
  for (const j of jobs.values()) {
    if (!j.company || !L.matchCompany(j.company.name, name)) continue;
    if (!logo && j.company.logo && L.matchCompany(j.company.name, name) === 'exact') logo = j.company.logo;
    if (['Insights', '7 Fragen'].includes(j.video_label)) {
      unternehmensvideos.push({ name: decodeEntities(j.post_title), url: null, hinweis: `Format „${j.video_label}“` });
    }
  }

  const messeErwaehnungen = (messeSearch || [])
    .filter(r => r.subtype === 'post')
    .map(r => ({ titel: decodeEntities(r.title), url: r.url }))
    .filter(p => erwaehnungen.some(e => e.url === p.url))
    .slice(0, 5);

  const berufe = [...new Set(berufsvideos.map(b => b.beruf))];
  return { berufsvideos, berufe, unternehmensseiten, unternehmensvideos, reports, messeErwaehnungen, logo };
}

// ── 4. Schülermessen ────────────────────────────────────────────────────────
function messeLabel(a) {
  if (a.u && a.u.includes('vocatium.de')) {
    const city = a.u.replace(/\/$/, '').split('/').pop().replace(/-/g, ' ');
    return `vocatium ${city.replace(/\b\w/g, c => c.toUpperCase())}`;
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
Nur konkrete, namentlich genannte Messen, bei denen das Unternehmen in der Quelle ausdrücklich als Aussteller/Teilnehmer genannt ist. Keine allgemeinen Sammelbegriffe wie "diverse Jobmessen". Höchstens 10.`, 1500);
  } catch (e) {
    web = { fehler: e.message };
  }
  return { lokal, lokalStand: `${data.quelle}, Stand ${data.stand}`, web };
}

// ── 5. Bildmaterial ─────────────────────────────────────────────────────────
// Kategorien passend zu den Bildfeldern des Präsentationsgenerators
const BILD_KATEGORIEN = [
  { key: 'ausbildung', label: 'Ausbildung & Azubis', q: n => `${n} Ausbildung Azubis`, anzahl: 3 },
  { key: 'kulissen', label: 'Hinter den Kulissen', q: n => `${n} Mitarbeiter bei der Arbeit Arbeitsalltag`, anzahl: 3 },
  { key: 'kleidung', label: 'Arbeitskleidung', q: n => `${n} Arbeitskleidung Mitarbeiter`, anzahl: 2 },
  { key: 'standort', label: 'Standort & Gebäude', q: n => `${n} Standort Gebäude`, anzahl: 2 },
];
const STOCK = /shutterstock|istockphoto|gettyimages|stock\.adobe|alamy|depositphotos|freepik|dreamstime|123rf|pinterest|pexels|unsplash|pixabay|wikimedia\.org\/.*\.svg|lookaside|fbsbx/i;

async function stepBilder(name) {
  const core = L.coreName(name).split(' ')[0];
  const seen = new Set();
  const lists = await Promise.all(BILD_KATEGORIEN.map(k => L.serperImages(k.q(name), 30).catch(() => [])));
  const bilder = [];
  BILD_KATEGORIEN.forEach((k, i) => {
    const cands = lists[i]
      .filter(b => b.imageUrl && /^https?:/.test(b.imageUrl) && !STOCK.test(b.imageUrl + ' ' + b.link))
      .filter(b => !/logo|icon|grafik|infografik|\.svg(\?|$)/i.test(b.imageUrl + ' ' + b.title))
      .filter(b => (b.imageWidth || 0) >= 600 && (b.imageHeight || 0) >= 350)
      .map(b => {
        const hay = L.normName(b.domain + ' ' + b.link + ' ' + b.title);
        let s = 0;
        if (core && L.normName(b.domain || b.link).includes(core)) s += 3;
        if (core && hay.includes(core)) s += 2;
        if (b.imageWidth >= b.imageHeight) s += 1;
        return { b, s };
      })
      .filter(x => x.s >= 2) // Unternehmen muss in Domain/Titel/Seite vorkommen
      .sort((a, b) => b.s - a.s);
    let n = 0;
    for (const { b } of cands) {
      if (n >= k.anzahl) break;
      const dupKey = `${b.domain}|${b.imageWidth}x${b.imageHeight}|${b.title}`;
      if (seen.has(b.imageUrl) || seen.has(dupKey)) continue;
      seen.add(b.imageUrl); seen.add(dupKey);
      bilder.push({ kategorie: k.key, label: k.label, url: b.imageUrl, thumb: b.thumbnailUrl || b.imageUrl, quelle: b.link, titel: b.title, w: b.imageWidth, h: b.imageHeight });
      n++;
    }
  });
  return { bilder };
}

// Bild über den Server laden (umgeht CORS beim Übernehmen in den Präsentationsgenerator)
async function stepBild(req, res, url) {
  let u;
  try { u = new URL(url); } catch (_) { return res.status(400).json({ fehler: 'Ungültige URL' }); }
  if (!/^https?:$/.test(u.protocol) || /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(u.hostname) || /^172\.(1[6-9]|2\d|3[01])\./.test(u.hostname)) {
    return res.status(400).json({ fehler: 'URL nicht erlaubt' });
  }
  const r = await L.fetchWithTimeout(u.href, { headers: { Accept: 'image/*' } }, 10000);
  const type = r.headers.get('content-type') || '';
  if (!r.ok || !type.startsWith('image/')) return res.status(502).json({ fehler: 'Kein Bild abrufbar' });
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 8 * 1024 * 1024) return res.status(413).json({ fehler: 'Bild zu groß' });
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  return res.status(200).send(buf);
}

// ── 6. Schulpotenzial ───────────────────────────────────────────────────────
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
      let partner = 0, netzwerk = 0;
      const schulen = [];
      for (const r of res) {
        if (r.relation === 'direkte Partnerschule') partner++;
        else if (r.relation === 'indirekte Partnerschule') netzwerk++;
        else continue;
        schulen.push({ id: r.id, name: r.name, ort: r.city, rel: r.relation === 'direkte Partnerschule' ? 'P' : 'N', km: Math.round(parseFloat(r.distance) * 10) / 10 });
        unique.set(r.id, r.relation);
      }
      return { label: s.label, lat: s.lat, lng: s.lng, partner, netzwerk, gesamt: partner + netzwerk, schulen };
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
    quelle: 'Schulsuche deinerstertag.de (location.detjob.app)',
  };
}

// ── 7. Speichern / Liste / Laden ────────────────────────────────────────────
function slug(s) {
  return L.normName(s).replace(/\s+/g, '-').slice(0, 80) || 'recherche';
}

async function stepSpeichern(body) {
  const name = String(body.name || '').trim().slice(0, 120);
  if (!name || !body.data) throw new Error('Name oder Daten fehlen');
  const id = slug(name);
  const json = JSON.stringify({ name, firmenname: body.firmenname || name, data: body.data, gespeichert: new Date().toISOString() });
  if (json.length > 900 * 1024) throw new Error('Recherche zu groß zum Speichern');
  const meta = JSON.stringify({ id, name, firmenname: body.firmenname || name, groesse: body.groesse || null, gespeichert: new Date().toISOString() });
  await Promise.all([
    L.redis('SET', `qr:r:${id}`, json, 'EX', SAVE_TTL_SEC),
    L.redis('SET', `qr:m:${id}`, meta, 'EX', SAVE_TTL_SEC),
    L.redis('ZADD', 'qr:index', Date.now(), id),
  ]);
  return { id };
}

async function stepListe() {
  const ids = (await L.redis('ZREVRANGE', 'qr:index', 0, 99)) || [];
  if (!ids.length) return { recherchen: [] };
  const metas = await L.redis('MGET', ...ids.map(id => `qr:m:${id}`));
  const abgelaufen = ids.filter((id, i) => !metas[i]);
  if (abgelaufen.length) L.redis('ZREM', 'qr:index', ...abgelaufen).catch(() => {});
  return { recherchen: metas.filter(Boolean).map(m => JSON.parse(m)) };
}

async function stepLaden(id) {
  const raw = await L.redis('GET', `qr:r:${slug(id)}`);
  if (!raw) throw Object.assign(new Error('Recherche nicht gefunden (evtl. nach 6 Monaten gelöscht)'), { status: 404 });
  return JSON.parse(raw);
}

// ── Handler ─────────────────────────────────────────────────────────────────
module.exports = async function handler(req, res) {
  const q = req.query || {};
  const step = q.step || '';
  const name = String(q.name || '').trim().slice(0, 120);
  try {
    if (step === 'bild') return await stepBild(req, res, String(q.url || ''));
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    let out;
    if (step === 'schulen') out = await stepSchulen(body.standorte);
    else if (step === 'speichern') out = await stepSpeichern(body);
    else if (step === 'liste') out = await stepListe();
    else if (step === 'laden') out = await stepLaden(String(q.id || ''));
    else {
      if (!name) return res.status(400).json({ fehler: 'Bitte einen Unternehmensnamen angeben.' });
      if (step === 'standorte') out = await stepStandorte(name);
      else if (step === 'ausbildung') out = await stepAusbildung(name);
      else if (step === 'plattform') out = await stepPlattform(name);
      else if (step === 'messen') out = await stepMessen(name);
      else if (step === 'bilder') out = await stepBilder(name);
      else return res.status(400).json({ fehler: 'Unbekannter Schritt: ' + step });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ ...out, abgerufen: out.abgerufen || new Date().toISOString() });
  } catch (err) {
    console.error(step, err);
    res.status(err.status || 500).json({ fehler: err.message || String(err) });
  }
};
