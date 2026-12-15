// ==UserScript==
// @name         EE aadressid
// @namespace    ee-waze-aadressid
// @version      0.12.2
// @description  Eesti hooneaadresside lisamine WME-sse: majanumbrid, RPP-d ja kohad
// @match        https://www.waze.com/*editor*
// @match        https://beta.waze.com/*editor*
// @exclude      https://www.waze.com/*user/editor*
// @exclude      https://www.waze.com/dashboard/editor*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      raw.githubusercontent.com
// @sandbox      JavaScript
// @updateURL    https://raw.githubusercontent.com/LihtsaltMats/addresses-to-wme/main/ee-address-import.user.js
// @downloadURL  https://raw.githubusercontent.com/LihtsaltMats/addresses-to-wme/main/ee-address-import.user.js
// ==/UserScript==

/* global GM_xmlhttpRequest, GM_getValue, GM_setValue, unsafeWindow */

(function () {
  'use strict';

  // ------------------------------------------------------------------ settings

  const SCRIPT_ID = 'ee-aadressid';
  const SCRIPT_NAME = 'EE aadressid';
  const STORE = 'eeAddr.';

  const CFG = {
    zoom: 18,
    nearRadius: 200,        // m: segments considered around an address
    venueRadius: 60,        // m: existing places checked around an address
    sameNumberRadius: 40,   // m: a place with the same number this close counts as found, whatever its street
    partRadius: 100,        // m: a non-residential part ("6c/7") is covered by its group's place this close
    nudgeMin: 2,            // m: an existing RPP/venue further than this from its spot may be moved (if allowed)
    nudgeMax: 30,           // m: ...but only if it is closer than this
    navKeep: 3,             // m: an existing arrival point this close to the proposed one is kept
    sameRoadSlack: 5,       // m: own street counts as nearest if within this of the nearest road
    hnMaxDist: 50,          // m: further from its street, an address becomes an RPP (probably needs a driveway)
    venueAutoMax: 50,       // m: a place-name venue is added automatically (green) when a road is this close;
                            //    further away it probably needs a road (driveway) drawn first
    viewRadius: 250,        // m: how far "Järgmine ala" looks
    viewMargin: 100,        // m: an address counts as in view only this far inside the visible map,
                            //    so the roads around it are loaded too
    recheckCentered: 40,    // m: a non-green result for an address further than this from the map
                            //    centre is checked again with the map centred on it
    entryOffset: 10,        // m: RPP/venue arrival point this far to the side of the road, on the
                            //    place's side (never more than halfway), so moving the road doesn't
                            //    move it and navigation can say "on your left/right"
    entryEndBack: 15,       // m: never at a road's end or a junction: this far back along the road
    saveEvery: 100,         // unsaved edits before a save reminder / auto stop
    autoPause: 500,         // ms between automatic additions
    lockRank: 1,            // shows as level 2 in WME
    dataWait: 10000,        // ms: longest wait for map data after moving
    dataQuiet: 600,         // ms: no map data events for this long = area loaded
    busStopOffset: 20,      // m: a new bus stop stands this far from the road
  };

  // Road types used to find the nearest road: every drivable type – the closest road is the
  // closest road, freeway or ramp included. Not walking paths, railways, runways or ferries.
  const NEAREST_ROAD_TYPES = new Set([1, 2, 3, 4, 6, 7, 8, 17, 20, 22]);
  const nearRoad = s => NEAREST_ROAD_TYPES.has(s.seg.roadType);
  // Road types that can carry an address's street name. Of the walking paths only the routable
  // one counts (type 5, "End point path": navigation can end on it), so a pedestrian street such
  // as Hariduse in Viljandi is the address's own street. Walkways (9) and non-routable paths (10)
  // never count.
  const WALK_ROAD_TYPES = new Set([5]);
  const STREET_ROAD_TYPES = new Set([1, 2, 3, 4, 6, 7, 8, 17, 20, 22, ...WALK_ROAD_TYPES]);

  // WME's own palette (safe, cautious, alarming); purple for "street missing".
  const COLORS = { green: '#1bab50', yellow: '#e37400', red: '#e42828', held: '#7a5cc7', grey: '#90959c' };
  const STATUS_ICON = { green: 'checkmark', yellow: 'alert-warning', red: 'alert-danger', held: 'road', grey: 'info' };

  // ------------------------------------------------------------------ helpers

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // The page's window: WME's SDK lives there.
  const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : (typeof window !== 'undefined' ? window : {});

  // Tampermonkey's own storage: survives closing the browser and has no 5 MB limit.
  const hasGM = typeof GM_getValue !== 'undefined' && typeof GM_setValue !== 'undefined';
  function load(key, fallback) {
    try {
      if (hasGM) { const v = GM_getValue(STORE + key); return v === undefined ? fallback : v; }
      const v = localStorage.getItem(STORE + key);
      return v ? JSON.parse(v) : fallback;
    } catch (e) { return fallback; }
  }
  function save(key, value) {
    try {
      if (hasGM) GM_setValue(STORE + key, value);
      else localStorage.setItem(STORE + key, JSON.stringify(value));
    } catch (e) { console.warn('EE aadressid: could not store', key, e); }
  }

  /** Street names compared without "tn", letter case or extra spaces. */
  function normStreet(s) {
    return (s || '').normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/ tn$/, '');
  }

  /** "Vara küla" -> "vara"; "Villa (Haanja v)" -> "villa". */
  function normCity(s) {
    return (s || '').normalize('NFC').toLowerCase().replace(/\s*\(.*\)\s*$/, '')
      // Full type words and the short forms Waze uses to tell namesakes apart ("Kuressaare k").
      .replace(/\s+(küla|alevik|alev|linn|linnaosa|k|k\.|ak|ak\.|al|al\.)$/, '').trim();
  }

  /** The Waze city name to look for, from an ADS record. */
  function wantedCity(rec) {
    const s = rec.settlement || '';
    if (/ linnaosa$/.test(s)) return normCity(rec.municipality);   // Tallinn districts -> Tallinn
    return normCity(s);
  }

  // Local metric projection around a point: good enough within a few hundred metres.
  function projector(lon0, lat0) {
    const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110540;
    return {
      to: ([lon, lat]) => [(lon - lon0) * kx, (lat - lat0) * ky],
      from: ([x, y]) => [lon0 + x / kx, lat0 + y / ky],
    };
  }

  /** Nearest point on a polyline (lon/lat coordinates) to p, in metres. */
  function nearestOnLine(coords, p) {
    const P = projector(p[0], p[1]);
    let best = { dist: Infinity, point: null };
    for (let i = 0; i < coords.length - 1; i++) {
      const [ax, ay] = P.to(coords[i]), [bx, by] = P.to(coords[i + 1]);
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
      let t = len2 ? -(ax * dx + ay * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const x = ax + t * dx, y = ay + t * dy, d = Math.hypot(x, y);
      if (d < best.dist) best = { dist: d, xy: [x, y], point: P.from([x, y]), i, t };
    }
    best.coords = coords;
    return best;
  }

  function distance(a, b) {
    const P = projector(a[0], a[1]);
    const [x, y] = P.to(b);
    return Math.hypot(x, y);
  }

  /**
   * Arrival point for an RPP or venue, from the nearest point on the road (`near`, relative to the
   * place p). It goes to the side of the road where the place is, entryOffset metres out (at most
   * halfway to the place), so navigation can say "on your left/right". If the nearest point is
   * the road's end or a junction, it first moves entryEndBack metres back along the road, so the
   * arrival point is never straight ahead of a road's tip.
   */
  function entryPoint(near, p) {
    const P = projector(p[0], p[1]);
    const coords = near.coords;
    if (!coords || coords.length < 2) {
      // Without the road's shape: towards the place, as a fallback.
      const [x, y] = near.xy, len = Math.hypot(x, y);
      if (len < 0.5) return near.point;
      const k = (len - Math.min(CFG.entryOffset, len / 2)) / len;
      return P.from([x * k, y * k]);
    }
    const pts = coords.map(c => P.to(c));
    const lens = pts.slice(1).map((q, k) => Math.hypot(q[0] - pts[k][0], q[1] - pts[k][1]));
    const total = lens.reduce((a, b) => a + b, 0);
    if (total < 0.5) return near.point;
    // Position of the nearest point along the road.
    let s = lens.slice(0, near.i).reduce((a, b) => a + b, 0) + near.t * lens[near.i];
    const back = Math.min(CFG.entryEndBack, total / 2);
    if (s < 1) s = back;
    else if (s > total - 1) s = total - back;
    else {
      // At an inner vertex (where segments meet at an angle) also step aside a little.
      const atVertex = (near.t < 0.001 && near.i > 0) || (near.t > 0.999 && near.i < lens.length - 1);
      if (atVertex) s = Math.max(back, Math.min(total - back, s));
    }
    // The point and the road's direction at that position.
    let k = 0, acc = 0;
    while (k < lens.length - 1 && acc + lens[k] < s) { acc += lens[k]; k++; }
    const f = lens[k] ? (s - acc) / lens[k] : 0;
    const a = pts[k], b = pts[k + 1];
    const x = a[0] + f * (b[0] - a[0]), y = a[1] + f * (b[1] - a[1]);
    const dl = lens[k] || 1, dx = (b[0] - a[0]) / dl, dy = (b[1] - a[1]) / dl;
    // Which side the place is on (the place is at the origin), and the normal towards it.
    const cross = dx * (0 - y) - dy * (0 - x);
    const side = cross >= 0 ? 1 : -1;
    const off = Math.min(CFG.entryOffset, Math.hypot(x, y) / 2);
    return P.from([x + side * -dy * off, y + side * dx * off]);
  }

  function geomPoint(g) {
    if (!g) return null;
    if (g.type === 'Point') return g.coordinates;
    const ring = g.type === 'Polygon' ? g.coordinates[0] : null;
    if (!ring || !ring.length) return null;
    const n = ring.length;
    return [ring.reduce((s, c) => s + c[0], 0) / n, ring.reduce((s, c) => s + c[1], 0) / n];
  }

  const pointGeom = c => ({ type: 'Point', coordinates: c });

  /** Where a new house number or place goes: the address point moved by the offset setting. */
  function placeSpot(p) {
    const east = Number(S.settings.offsetEast) || 0, north = Number(S.settings.offsetNorth) || 0;
    return projector(p[0], p[1]).from([east, north]);
  }

  // ------------------------------------------------------------------ ordering

  function houseKey(h) {
    const m = /^(\d+)(.*)$/.exec(h || '');
    return m ? [parseInt(m[1], 10), m[2].startsWith('/') ? 1 : 0, m[2]] : [1e9, 0, h || ''];
  }
  function cmpKey(a, b) {
    for (let i = 0; i < a.length; i++) {
      if (a[i] < b[i]) return -1;
      if (a[i] > b[i]) return 1;
    }
    return 0;
  }

  /**
   * Queue order: alphabetical (Estonian alphabet) by street or place name. Each street is one run:
   * odd numbers going up, then even coming back down. Place names are sorted in among the streets.
   */
  function orderQueue(recs) {
    const streets = new Map(), runs = [];
    for (const r of recs) {
      if (r.kind === 'street') {
        if (!streets.has(r.street)) streets.set(r.street, []);
        streets.get(r.street).push(r);
      } else {
        runs.push({ name: r.short || r.place || '', recs: [r] });
      }
    }
    for (const [name, list] of streets) {
      const odd = list.filter(r => houseKey(r.house)[0] % 2 === 1).sort((a, b) => cmpKey(houseKey(a.house), houseKey(b.house)));
      const even = list.filter(r => houseKey(r.house)[0] % 2 !== 1).sort((a, b) => cmpKey(houseKey(b.house), houseKey(a.house)));
      runs.push({ name: name || '', recs: [...odd, ...even] });
    }
    runs.sort((a, b) => a.name.localeCompare(b.name, 'et', { numeric: true }));
    return runs.flatMap(r => r.recs);
  }

  // ------------------------------------------------------------------ state

  const DEFAULT_SETTINGS = {
    dataUrl: 'https://raw.githubusercontent.com/LihtsaltMats/addresses-to-wme/main/data/',
    mode: 'off',
    offsetEast: 3,          // m: new house numbers and places sit this far east of the address point
    offsetNorth: 0,         // m: ...and this far north, so the number on the map stays readable
    offerMoves: false,      // offer to move existing RPPs and venues onto their spot (always confirmed)
    busStops: true,         // add a same-named bus stop Google finds next to a farm, then stop
    autoStopGreen: false,   // auto mode also stops at green proposals; Lisa then continues the run
  };

  let sdk = null;
  const S = {
    settings: Object.assign({}, DEFAULT_SETTINGS, load('settings', {})),
    // adr_id -> status, for the loaded municipality:
    //   'added'   added this session, not yet saved
    //   'done'    added and saved
    //   'exists'  already in Waze when checked
    //   'skipped' skipped by you
    progress: {},
    progressKey: null,
    mismatches: load('mismatches', []),   // {adr_id, address, ads, waze: []}
    missing: load('missing', {}),         // "settlement|street" -> [adr_id]
    adsKeys: null,                        // "street|number" of every street address in the municipality
    cityMemo: load('cityMemo', {}),       // "county|municipality|settlement" -> Waze city name in use
    linkReview: load('linkReview', []),   // venues whose Google link needs a look (unclear, bus stop nearby)
    index: null,
    queue: [],
    pos: -1,
    current: null,                        // {rec, decision, applied}
    log: [],                              // this session: what was done to which address, and why
    pauseAfter: null,                     // set when something was added that you should look at (bus stop)
    running: false,
    stop: false,
  };

  // Progress of a large municipality is a big object; writing it after every address would
  // slow WME down, so it is written at most every 2 seconds (and when leaving the page).
  let progressTimer = null;
  function flushProgress() {
    clearTimeout(progressTimer);
    progressTimer = null;
    if (S.progressKey) save(S.progressKey, S.progress);
  }
  function setProgress(id, status) {
    S.progress[id] = status;
    if (!progressTimer) progressTimer = setTimeout(flushProgress, 2000);
  }
  if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('beforeunload', flushProgress);

  /** Progress of one municipality. Additions that were never confirmed saved are
   *  forgotten, so those addresses are checked again: if the save did happen, the live
   *  check finds them on the map and marks them 'exists'. */
  function loadProgress(county, municipality) {
    flushProgress();
    S.progressKey = `progress:${county}|${municipality}`;
    const stored = load(S.progressKey, {});
    let unconfirmed = 0;
    for (const [id, st] of Object.entries(stored)) {
      if (st === 'added') { delete stored[id]; unconfirmed++; }
    }
    S.progress = stored;
    save(S.progressKey, S.progress);
    return unconfirmed;
  }

  /** After a successful save, this session's additions count as done. */
  function onSaved(ev) {
    if (!ev || ev.success !== true) {
      render('Salvestamine ebaõnnestus – proovi uuesti. Salvestamata lisamised kontrollitakse järgmisel laadimisel uuesti.');
      return;
    }
    let n = 0;
    for (const [id, st] of Object.entries(S.progress)) if (st === 'added') { S.progress[id] = 'done'; n++; }
    if (S.progressKey) save(S.progressKey, S.progress);
    render(n ? `Salvestatud: ${n} aadressi kinnitatud.` : undefined);
  }

  // ------------------------------------------------------------------ live map checks

  function segmentNames(segmentId) {
    try {
      const a = sdk.DataModel.Segments.getAddress({ segmentId });
      const names = [];
      if (a && a.street && a.street.name) names.push(a.street.name);
      for (const alt of (a && a.altStreets) || []) if (alt.street && alt.street.name) names.push(alt.street.name);
      return { names, city: a && a.city && a.city.name };
    } catch (e) {
      return { names: [], city: null };
    }
  }

  /** Every loaded segment, with its distance to p and its street names. */
  function segmentsAround(p, radius) {
    const out = [];
    for (const seg of sdk.DataModel.Segments.getAll()) {
      if (!seg.geometry || !seg.geometry.coordinates) continue;
      const near = nearestOnLine(seg.geometry.coordinates, p);
      if (radius && near.dist > radius) continue;
      out.push({ seg, near, ...segmentNames(seg.id) });
    }
    return out.sort((a, b) => a.near.dist - b.near.dist);
  }

  /** "Harju maakond" and "Harjumaa" -> "harju". Waze states in Estonia are counties. */
  function normCounty(s) {
    return (s || '').normalize('NFC').toLowerCase().replace(/ maakond$/, '').replace(/maa$/, '').trim();
  }

  /** Has this settlement already had an address added or found in Waze (now or in earlier sessions)? */
  function settlementBegun(rec) {
    return S.queue.some(r => r.settlement === rec.settlement && r.county === rec.county
      && ['done', 'added', 'exists'].includes(S.progress[r.adr_id]));
  }

  /** Settlement type from a name's ending: "Otepää k" / "Otepää küla" -> küla; none -> null. */
  function cityType(name) {
    const m = /\s+(küla|k\.?|alevik|ak\.?|alev|al\.?|linn)\s*(\(.*\))?$/i.exec((name || '').normalize('NFC').toLowerCase());
    if (!m) return null;
    const t = m[1].replace('.', '');
    return { k: 'küla', ak: 'alevik', al: 'alev' }[t] || t;
  }

  /** When the county has several settlements of this name (Otepää linn, Otepää küla), the type
   *  that a plain Waze name ("Otepää") stands for: the largest one, as Waze leaves its type off. */
  function plainNameType(rec) {
    const munis = S.index && S.index.counties && S.index.counties[rec.county];
    if (!munis) return null;
    const want = wantedCity(rec), types = new Set();
    let n = 0;
    for (const m of Object.values(munis)) {
      for (const name of Object.keys(m.settlements || {})) {
        if (normCity(name) === want) { n++; types.add(cityType(name)); }
      }
    }
    if (n < 2) return null;
    return ['linn', 'alev', 'alevik', 'küla'].find(t => types.has(t)) || null;
  }

  /** Can this Waze city name be the address's settlement? Same base name, and the type fits:
   *  "Otepää k" only for Otepää küla, a plain "Otepää" only for the town when both exist. */
  function cityFits(rec, cityName) {
    if (normCity(cityName) !== wantedCity(rec)) return false;
    const rt = cityType(rec.settlement), ct = cityType(cityName);
    if (ct) return !rt || ct === rt;
    const top = plainNameType(rec);
    return !top || !rt || rt === top;
  }

  /** The ADS settlement as a Waze city name: without the type word; Tallinn for its districts. */
  function cityNameFor(rec) {
    const s = rec.settlement || '';
    if (/ linnaosa$/.test(s)) return (rec.municipality || '').replace(/ linn$/, '');
    return s.replace(/ (küla|alevik|alev|linn)$/, '');
  }

  /**
   * No loaded Waze city matches. WME only loads the cities used by roads and places in view, so
   * the city often exists all the same. If the name is unique in its county (ADS names are
   * reliable), the ADS name is used: WME takes the existing city of that name or creates it.
   * The first such address is yellow; once added, the city is loaded for the rest.
   * A name used by several settlements in the county is never guessed.
   */
  const settlementKey = rec => `${rec.county}|${rec.municipality}|${rec.settlement}`;

  /**
   * Remembers which Waze city this settlement uses, from an address added or found in Waze.
   * Later addresses in the settlement then use it without asking, even when several same-named
   * cities are loaded or the city isn't loaded at all.
   */
  function rememberCity(rec, d) {
    if (!rec || !d) return;
    let name = d.city || (d.existing && d.existing.cityName) || null;
    if (!name && d.segmentId) {
      try { const a = sdk.DataModel.Segments.getAddress({ segmentId: d.segmentId }); name = a && a.city && a.city.name; }
      catch (e) { /* not loaded */ }
    }
    if (!name || !cityFits(rec, name)) return;
    const key = settlementKey(rec);
    if (S.cityMemo[key] === name) return;
    S.cityMemo[key] = name;
    save('cityMemo', S.cityMemo);
  }

  function missingCity(rec, want, force = false) {
    const memo = S.cityMemo[settlementKey(rec)];
    const counties = S.index && S.index.counties;
    const munis = counties && counties[rec.county];
    if (!munis && !memo) return { error: `asulat „${rec.settlement}” pole Waze'is` };
    let sameName = 0;
    for (const m of Object.values(munis || {})) {
      for (const name of Object.keys(m.settlements || {})) {
        if (normCity(name) === want) sameName++;
      }
    }
    const ambiguous = sameName > 1 && !memo;
    let stateId = null, countryId = null;
    try {
      const st = sdk.DataModel.States.getAll().find(x => x.name && normCounty(x.name) === normCounty(rec.county));
      if (st) stateId = st.id;
    } catch (e) { /* not loaded */ }
    try {
      const any = sdk.DataModel.Cities.getAll().find(c => c.countryId != null);
      if (any) countryId = any.countryId;
    } catch (e) { /* not loaded */ }
    const cityObj = { stateId, countryId: countryId == null ? 67 : countryId };
    if (memo) return { name: memo, city: cityObj };   // the city this settlement already uses
    // Beside a larger namesake (Otepää linn), the smaller one keeps its type word in its name
    // ("Otepää küla"), so it is never attached to the town's city "Otepää".
    const top = plainNameType(rec), rt = cityType(rec.settlement);
    const name = top && rt && rt !== top ? rec.settlement : cityNameFor(rec);
    // Once work in this settlement has begun (an address added, or found already in Waze), the
    // city exists: WME just hasn't loaded it here. Only the first address needs a look.
    if (ambiguous) {
      // Several settlements of that name in the county and the Waze city isn't loaded here: the
      // name may need a parish in brackets. Not an error; the first address shows it for a look.
      return { name, city: cityObj, created: true,
        note: `linna „${name}” ei leitud, maakonnas on ${sameName} sama nimega asulat – kontrolli linna` };
    }
    if (settlementBegun(rec)) return { name, city: cityObj };
    return { name, city: cityObj, created: true, note: `linna „${name}” ei leitud – lisatakse` };
  }

  /**
   * The Waze city for an address: {name, note?} or {error}.
   * The same settlement name is used in many municipalities and counties ("Villa (Lasva v)",
   * "Villa (Haanja v)"), so the name alone is not enough:
   *   1. only cities in the address's county (Waze state),
   *   2. the one that nearby roads use,
   *   3. the only one left, or a clearly nearest city centre (flagged),
   *   4. otherwise nothing is guessed.
   */
  function findCity(rec, nearby, force = false) {
    const want = wantedCity(rec);
    if (!want) return { error: 'aadressil pole asulat' };
    const county = normCounty(rec.county);
    const matches = sdk.DataModel.Cities.getAll().filter(c => {
      if (!c.name || !cityFits(rec, c.name)) return false;
      if (c.stateId == null || !county) return true;
      let st = null;
      try { st = sdk.DataModel.States.getById({ stateId: c.stateId }); } catch (e) { /* not loaded */ }
      return !st || !st.name || normCounty(st.name) === county;
    });
    if (!matches.length) return missingCity(rec, want, force);
    const memo = S.cityMemo[settlementKey(rec)];
    const remembered = memo && matches.find(c => c.name === memo);
    if (remembered) return { name: remembered.name, city: remembered };
    for (const s of nearby) {
      const hit = matches.find(c => c.name === s.city);
      if (hit) return { name: hit.name, city: hit };
    }
    if (matches.length === 1) return { name: matches[0].name, city: matches[0] };
    const p = [rec.lon, rec.lat];
    const byDistance = matches
      .filter(c => c.geometry && c.geometry.coordinates)
      .map(c => ({ c, d: distance(p, c.geometry.coordinates) }))
      .sort((a, b) => a.d - b.d);
    // Several same-named cities and no clue from roads or memory: take the nearest one (or the
    // first) and carry on. The choice is remembered for the rest of the settlement.
    const pick = byDistance.length ? byDistance[0].c : matches[0];
    return { name: pick.name, city: pick };
  }

  /** "Jaagu talu" / "JAAGU Talu" for the place name "Jaagu". */
  const isTaluName = (name, short) => normStreet(name) === normStreet(`${short} talu`);

  const normNum = h => (h || '').toLowerCase().replace(/\s+/g, '');

  // A forest, lake or park with the farm's name is not the farm: these never count as the place
  // being in Waze already. Farms (FARM) do count.
  const NATURE_CATEGORIES = new Set(['ISLAND', 'SEA_LAKE_POOL', 'RIVER_STREAM', 'FOREST_GROVE', 'CANAL',
    'SWAMP_MARSH', 'DAM', 'PARK', 'BEACH']);
  const isNature = v => (v.categories || []).some(c => NATURE_CATEGORIES.has(c));

  /**
   * The house number or place already in Waze for this address, or null.
   * Returns {exact, text, kind: 'venue'|'hn', id, dist}. exact = same number and street (or
   * same place name); not exact = same number close by but another or no street.
   */
  /** Every name, main and alternative, of the roads that carry this street name: a place whose
   *  street is any of them (e.g. "Carl Robert Jakobsoni" for "C. R. Jakobsoni") is on this street. */
  function streetAliases(want, segs) {
    const out = new Set([want]);
    for (const s of segs) {
      if (s.names.some(n => normStreet(n) === want)) for (const n of s.names) out.add(normStreet(n));
    }
    return out;
  }

  /** Is "street number" a current ADS address in the loaded municipality? */
  function adsHasAddress(street, house) {
    return !!(S.adsKeys && street && S.adsKeys.has(`${normStreet(street)}|${normNum(house)}`));
  }

  /** "6c/7" -> "6c"; null when the number has no part after a slash. */
  function baseNumber(h) {
    const m = /^([^/]+)\/.+$/.exec(h || '');
    return m ? m[1] : null;
  }

  /** Does a Waze number stand for this part's group: the base number ("6c") or another part ("6c/1")? */
  function coversPart(number, base) {
    const n = normNum(number), b = normNum(base);
    return n === b || n.startsWith(b + '/');
  }

  async function findExisting(rec, p, streetSegs, aliases) {
    const onStreet = name => (aliases ? aliases.has(name) : name === normStreet(rec.street));
    let loose = null;
    // Non-residential parts of one group, such as a row of garage boxes 6c/1 … 6c/7, need no
    // address each once the group has one: the base number or another part on the same street.
    const base = rec.kind === 'street' && rec.obj_type === 'ME' ? baseNumber(rec.house) : null;
    let covered = null;
    for (const v of sdk.DataModel.Venues.getAll()) {
      const c = geomPoint(v.geometry);
      if (!c) continue;
      const dist = distance(p, c);
      if (dist > Math.max(CFG.venueRadius, CFG.partRadius)) continue;
      // For a street address only an RPP counts as the address: a shop or other business with
      // the same address (Coop Kõpu kauplus at Tipu 4) is not the address itself.
      if (rec.kind === 'street' && !v.isResidential) continue;
      let a = null;
      try { a = sdk.DataModel.Venues.getAddress({ venueId: v.id }); } catch (e) { /* ignore */ }
      // Point places (RPPs and venues) are moved onto the number, so editors can see where the
      // address is, also when a venue later becomes a house with a number. Area places stay.
      const hit = (exact, text) => ({ exact, text, kind: 'venue', id: v.id, dist, coords: c,
        canMove: v.geometry.type === 'Point', navigationPoints: v.navigationPoints || [],
        name: v.name || '', categories: v.categories || [], images: (v.images || []).length, lockRank: v.lockRank, links: (v.externalProviderIds || []).length, residential: !!v.isResidential,
        cityName: a && a.city && a.city.name, streetName: a && a.street && a.street.name });
      const street = a && a.street && a.street.name ? normStreet(a.street.name) : '';
      if (rec.kind === 'place') {
        if (dist > CFG.venueRadius || isNature(v)) continue;
        if (normStreet(v.name) === normStreet(rec.short)) return hit(true, `koht „${v.name}” on juba olemas`);
        // "Jaagu talu" (any case) is the farm "Jaagu" too, when it is an OTHER or FARM place.
        const cats = v.categories || [];
        if (isTaluName(v.name, rec.short) && (cats.includes('OTHER') || cats.includes('FARM'))) {
          return hit(true, `koht „${v.name}” on juba olemas`);
        }
        // The old import script sometimes stored a place name as the street of an RPP.
        if (street && (street === normStreet(rec.short) || street === normStreet(rec.place))) {
          return hit(true, `koht „${rec.short}” on juba olemas (vanem kuju)`);
        }
      } else if (base && !covered && a && a.houseNumber && dist <= CFG.partRadius
                 && onStreet(street) && coversPart(a.houseNumber, base)) {
        covered = { exact: true, covered: true, kind: 'venue', id: v.id, dist, canMove: false,
          text: `kuulub aadressi ${rec.street} ${base} alla (${rec.street} ${a.houseNumber} on olemas) – eraldi pole vaja` };
      }
      if (rec.kind === 'street' && dist <= CFG.venueRadius && a && normNum(a.houseNumber) === normNum(rec.house)) {
        if (onStreet(street)) return hit(true, `koht aadressiga ${rec.short} on juba olemas`);
        // Same number on another street that is a real ADS address (Posti 8 next to Karja 8) is a
        // different house, not this one with an old street: leave it alone.
        if (dist <= CFG.sameNumberRadius && !loose && !adsHasAddress(street, a.houseNumber)) {
          loose = hit(false, `numbriga ${rec.house} koht on juba ${Math.round(dist)} m kaugusel`
            + ` (tänav: ${a.street && a.street.name ? a.street.name : 'puudub'}) – kontrolli`);
          loose.street = a.street && a.street.name;
        }
      }
    }
    if (rec.kind === 'street' && streetSegs.length) {
      try {
        const hns = await sdk.DataModel.HouseNumbers.fetchHouseNumbers({ segmentIds: streetSegs.map(s => s.seg.id) });
        const h = hns.find(x => normNum(x.number) === normNum(rec.house));
        if (h) {
          const dist = h.geometry ? distance(p, h.geometry.coordinates) : 0;
          return { exact: true, text: `majanumber ${rec.house} on juba tänaval`, kind: 'hn', id: h.id, dist, canMove: false,
            coords: h.geometry && h.geometry.coordinates,
            stopPoint: h.fractionPoint && h.fractionPoint.coordinates };
        }
        const part = base && !covered && hns.find(x => coversPart(x.number, base));
        if (part) {
          covered = { exact: true, covered: true, kind: 'hn', id: part.id, dist: 0, canMove: false,
            text: `kuulub aadressi ${rec.street} ${base} alla (majanumber ${part.number} on olemas) – eraldi pole vaja` };
        }
      } catch (e) { /* no house numbers loaded */ }
    }
    return covered || loose;
  }

  /**
   * A decision for an address that is already in Waze. Normally it is skipped. With "offer
   * moves" on, an RPP or point venue that sits off its spot is offered for moving (yellow,
   * never automatic), and its arrival point is checked at the same time. House numbers are
   * never moved.
   */
  /** Arrival point for a place standing at pt: next to the nearest drivable road, on pt's side. */
  function arrivalFor(pt) {
    const road = segmentsAround(pt, CFG.nearRadius).find(nearRoad);
    return road ? { entry: entryPoint(road.near, pt), road: road.names[0] || 'nimetu' } : null;
  }

  /** Lock level other than 2 (lockRank 1)? Places the script touches get exactly level 2:
   *  lower locks are raised and higher ones lowered. */
  const lockWrong = found => found && found.kind === 'venue' && (found.lockRank || 0) !== CFG.lockRank;

  /** Sets an existing place's lock to level 2 when it is anything else. */
  function setLock(found) {
    if (lockWrong(found)) sdk.DataModel.Venues.updateVenue({ venueId: String(found.id), lockRank: CFG.lockRank });
  }

  /**
   * What an existing place lacks compared with what the script would create today: its name as in
   * ADS (named venues), lock level 2, a Google link (named venues) and the right address (the
   * Waze city; no street on a named venue). Arrival point: a missing one is always added where a
   * new place would get it. An existing one is moved there only when something else is being
   * fixed anyway; on its own it is never a reason to touch the place.
   */
  function placeFixes(found, rec, nearby, nearest, p) {
    const fixes = [], fix = {};
    if (found.kind !== 'venue' || !found.canMove) return { fixes, fix };
    const named = !found.residential && rec.kind === 'place';
    // The name should be the ADS name; " talu" is removed from an OTHER place but kept on a FARM.
    const farmTalu = (found.categories || []).includes('FARM') && isTaluName(found.name, rec.short);
    if (named && !farmTalu && found.name !== rec.short) {
      fixes.push(`nimi „${found.name || ''}” → „${rec.short}”`);
      fix.name = rec.short;
      if (found.name) fix.removes = true;           // replaces an existing name
    }
    if (lockWrong(found)) { fixes.push('lukk L2'); fix.lock = true; }
    // The arrival point is worked out from where the place actually is, not from the ADS point:
    // an old place can stand on the other side of the road from its address point.
    const arrival = found.coords ? arrivalFor(found.coords)
      : (nearest ? { entry: entryPoint(nearest.near, p), road: nearest.names[0] || 'nimetu' } : null);
    const entry = arrival && arrival.entry;
    const hadArrival = found.navigationPoints.length > 0;
    if (!hadArrival && entry) {
      fixes.push(`sissepääs teelt ${arrival.road}`);
      fix.entry = entry;
    }
    if (named && !found.links) { fixes.push('Google link'); fix.google = true; }
    const city = findCity(rec, nearby || [], false);
    const certain = !city.error && !city.note && !city.created;
    const cityWrong = certain ? found.cityName !== city.name : (!found.cityName && !city.error);
    const streetWrong = named && !!found.streetName;
    if (cityWrong || streetWrong) {
      const parts = [];
      if (cityWrong) parts.push(found.cityName ? `linn „${found.cityName}” → „${city.name}”` : `linn ${city.name}`);
      if (streetWrong) parts.push(`tänav „${found.streetName}” eemaldatakse`);
      if (streetWrong || (cityWrong && found.cityName)) fix.removes = true;
      fixes.push(`aadress (${parts.join(', ')})`);
      fix.address = {
        city: cityWrong ? city : { name: found.cityName, city: null },
        streetName: named ? '' : (found.streetName || ''),
        houseNumber: named ? undefined : rec.house,
      };
    }
    if (hadArrival && entry && fixes.length) {
      const primary = found.navigationPoints.find(n => n.isPrimary) || found.navigationPoints[0];
      const at = primary && primary.point && primary.point.coordinates;
      if (!at || distance(at, entry) > CFG.navKeep) {
        fixes.push(`sissepääs teele ${arrival.road}`);
        fix.entry = entry;
        fix.removes = true;                         // replaces the existing arrival point
      }
    }
    return { fixes, fix };
  }

  function existingDecision(found, rec, p, nearest, nearby) {
    const shown = { existing: found, target: found.coords || null };
    if (!found.exact) return { color: 'red', action: 'none', text: found.text, ...shown };
    if (found.covered) return { color: 'grey', action: 'none', text: found.text, status: 'exists', ...shown };
    const spot = placeSpot(p);
    const off = found.coords ? distance(spot, found.coords) : 0;
    if (S.settings.offerMoves && found.canMove && off > CFG.nudgeMin && found.dist <= CFG.nudgeMax) {
      const entry = nearest ? entryPoint(nearest.near, p) : null;
      const primary = found.navigationPoints.find(n => n.isPrimary) || found.navigationPoints[0];
      const navOk = !entry || (primary && primary.point && distance(primary.point.coordinates, entry) <= CFG.navKeep);
      return {
        color: 'yellow', action: 'move', existing: found, spot, newEntry: navOk ? null : entry,
        target: navOk ? null : entry,
        text: `${found.text}; nihuta ${off.toFixed(1)} m oma kohale`
          + (navOk ? ', sissepääs on korras' : `; uus sissepääs ${nearest.names[0] || 'nimetu'} tee äärde`)
          + (lockWrong(found) ? ', lukk L2' : ''),
      };
    }
    const { fixes, fix } = placeFixes(found, rec, nearby, nearest, p);
    if (fixes.length) {
      // Tidying up is always automatic; the card and the history list each change as old -> new.
      return {
        color: 'green', action: 'tidy', existing: found, fix,
        target: fix.entry || found.coords || null,
        text: `${found.text}; korrasta: ${fixes.join(', ')}`,
      };
    }
    return { color: 'grey', action: 'none', text: found.text, status: 'exists', ...shown };
  }

  /**
   * What to do with one address, from the live map.
   * Returns {color, action: 'hn'|'rpp'|'venue'|'held'|'none', text, ...}.
   */
  /**
   * What to do with one address. With {force: true} ("Lisa" on a card with nothing to add) nothing blocks adding:
   * existing places and garage groups are ignored, a missing street still gives an RPP with the
   * ADS street name, and the city is taken even if uncertain.
   */
  async function evaluate(rec, opts = {}) {
    const asRpp = !!opts.asRpp;            // you chose an RPP instead of a house number
    const force = !!opts.force || asRpp;
    const p = [rec.lon, rec.lat];
    const nearby = segmentsAround(p, CFG.nearRadius);
    const roads = nearby.filter(nearRoad);
    const nearest = roads[0] || null;

    if (rec.kind === 'street') {
      const want = normStreet(rec.street);
      const own = nearby.filter(s => STREET_ROAD_TYPES.has(s.seg.roadType) && s.names.some(n => normStreet(n) === want));
      let wide = null;
      const allSegs = () => wide || (wide = segmentsAround(p, 0));
      const carries = s => s.names.some(n => normStreet(n) === want);
      const aliases = streetAliases(want, nearby.some(carries) ? nearby : allSegs());
      if (opts.asHn) {
        // You chose a house number instead of an RPP: on the nearest segment of its own street.
        const seg = own[0] || allSegs().find(carries);
        if (!seg) return { color: 'held', action: 'held', text: `tänavat „${rec.street}” pole Waze'is – nimeta segment` };
        return { color: 'green', action: 'hn', segmentId: seg.seg.id, target: seg.near.point,
          text: `majanumber ${rec.house} tänavale ${seg.names[0]} (${Math.round(seg.near.dist)} m, RPP asemel)` };
      }
      const found = force ? null : await findExisting(rec, p, own, aliases);
      if (found && !found.exact && found.kind === 'venue') {
        // Same number, another street: offer to correct the street if ADS's street is in Waze.
        const named = own[0] || allSegs().find(carries);
        const city = findCity(rec, nearby);
        if (named && !city.error) {
          const streetName = named.names[0];       // the road's main name
          return {
            color: 'yellow', action: 'fixStreet', existing: found, streetName, city: city.name, cityObj: city.city,
            text: `numbriga ${rec.house} koht on ${Math.round(found.dist)} m kaugusel tänaval „${found.street || 'puudub'}”;`
              + ` ADS-is on tänav „${rec.street}” – paranda tänav` + (lockWrong(found) ? ', lukk L2' : ''),
          };
        }
      }
      if (found && found.exact && found.kind === 'hn' && !found.covered) {
        // An existing house number: would this address get one today? If another road is
        // nearer than its own street, it should be an RPP instead.
        const would = await evaluate(rec, { force: true });
        if (would.action === 'rpp') {
          return {
            ...would, color: 'yellow', action: 'hnToRpp', existing: found, hnAlt: null,
            target: found.coords || would.target,
            text: `majanumber ${rec.house} on tänaval, kuid ${would.text.replace(/^RPP: /, '')} – muuda RPP-ks`,
          };
        }
      }
      if (found && found.exact && found.kind === 'venue' && found.residential && !found.covered) {
        // An existing RPP: would this address get a house number today (own street nearest, within 50 m)?
        const would = await evaluate(rec, { force: true });
        // An RPP with photos is never turned into a house number: deleting it would lose them.
        if (would.action === 'hn' && found.images) {
          const dec = existingDecision(found, rec, p, nearest, nearby);
          return { ...dec, text: `${dec.text}; majanumbriks ei muudeta, sest RPP-l on ${found.images} pilti` };
        }
        if (would.action === 'hn') {
          return {
            ...would, color: 'yellow', action: 'rppToHn', existing: found,
            text: `RPP aadressiga ${rec.short} on olemas, kuid ${would.text} – muuda majanumbriks`,
          };
        }
      }
      if (found) return existingDecision(found, rec, p, nearest, nearby);

      const ownNearest = own[0] || null;
      if (!asRpp && ownNearest && (!nearest || ownNearest.near.dist <= nearest.near.dist + CFG.sameRoadSlack)) {
        const ownDist = Math.round(ownNearest.near.dist);
        if (ownNearest.near.dist > CFG.hnMaxDist) {
          // Its own street, but far away: an RPP with an arrival point, and probably a driveway.
          const city = findCity(rec, nearby, force);
          if (city.error) return { color: 'red', action: 'none', text: city.error };
          return {
            color: 'yellow', action: 'rpp', city: city.name, cityObj: city.city, streetName: ownNearest.names[0],
            entry: entryPoint(ownNearest.near, p), target: ownNearest.near.point,
            hnAlt: { segmentId: ownNearest.seg.id, street: ownNearest.names[0], dist: ownDist },
            text: `RPP: tänav ${ownNearest.names[0]} on ${ownDist} m kaugusel – kas lisada juurdesõidutee?`
              + (city.note ? `; ${city.note}` : ''),
          };
        }
        // A house number takes its city from the segment. Prefer a segment of this street whose
        // city is the address's settlement; if none nearby has it, the card waits for you.
        const fits = x => !!x.city && cityFits(rec, x.city);
        let seg = ownNearest;
        if (!fits(seg)) {
          const alt = own.find(x => fits(x) && x.near.dist <= ownNearest.near.dist + 15 && x.near.dist <= CFG.hnMaxDist);
          if (alt) seg = alt;
        }
        const segDist = Math.round(seg.near.dist);
        const walk = WALK_ROAD_TYPES.has(seg.seg.roadType);
        const cityOk = fits(seg);
        return {
          color: cityOk ? 'green' : 'yellow', action: 'hn', segmentId: seg.seg.id,
          target: seg.near.point,
          text: `majanumber ${rec.house} tänavale ${seg.names[0]} (${segDist} m)`
            + (walk ? ', marsruuditav jalgtee' : '')
            + (cityOk ? '' : ` – segmendi linn on „${seg.city || 'puudub'}”, ADS-is ${rec.settlement}:`
              + ' paranda segmendi linn või vali RPP-ks'),
        };
      }
      if (nearest && !nearest.names.some(n => normStreet(n) === want)) {
        logMismatch(rec, roads.slice(0, 3).flatMap(s => s.names));
      }
      // Is the street on any loaded segment, even far away?
      const anywhere = ownNearest || allSegs().find(carries);
      if (!anywhere && !force) {
        return { color: 'held', action: 'held', text: `tänavat „${rec.street}” pole Waze'is – nimeta segment` };
      }
      const city = findCity(rec, nearby, force);
      if (city.error) return { color: 'red', action: 'none', text: city.error };
      if (!nearest && !force) return { color: 'red', action: 'none', text: 'lähedal pole sõidetavat teed', noRoad: true };
      // The road's main name, also when ADS matched an alternative; without such a road, the ADS name.
      const streetName = anywhere ? anywhere.names[0] : (rec.street || '').replace(/ tn$/, '');
      // Green (added automatically) like a venue: the street exists in Waze, a drivable road for
      // the arrival point is within 50 m, and the city is certain. Otherwise it waits for you.
      const rppAuto = !force && anywhere && nearest && nearest.near.dist <= CFG.venueAutoMax && !city.note;
      return {
        color: rppAuto ? 'green' : 'yellow', action: 'rpp', city: city.name, cityObj: city.city, streetName,
        entry: nearest ? entryPoint(nearest.near, p) : null, target: nearest ? nearest.near.point : null,
        // You can choose a house number on the address's own street instead.
        hnAlt: anywhere ? { segmentId: anywhere.seg.id, street: streetName, dist: Math.round(anywhere.near.dist) } : null,
        text: (asRpp ? `RPP tänavale ${streetName} (majanumbri asemel)`
          : nearest ? `RPP: lähim tee on ${nearest.names[0] || 'nimetu'} (${Math.round(nearest.near.dist)} m), mitte ${rec.street}`
          : `RPP tänavale ${streetName}, teed pole lähedal`)
          + (nearest && nearest.near.dist > CFG.venueAutoMax ? ' – tee on kaugel, kas lisada juurdesõidutee?' : '')
          + (city.note ? `; ${city.note}` : ''),
      };
    }

    // Place name: a venue.
    const found = force ? null : await findExisting(rec, p, []);
    if (found) return existingDecision(found, rec, p, nearest, nearby);
    const city = findCity(rec, nearby, force);
    if (city.error) return { color: 'red', action: 'none', text: city.error };
    // Green (added automatically) when a road is close enough and the city is certain.
    const roadDist = nearest ? Math.round(nearest.near.dist) : null;
    const auto = nearest && nearest.near.dist <= CFG.venueAutoMax && !city.note;   // includes a city to be added
    return {
      color: auto ? 'green' : 'yellow', action: 'venue', city: city.name, cityObj: city.city, noRoad: !nearest,
      entry: nearest ? entryPoint(nearest.near, p) : null,
      target: nearest ? nearest.near.point : null,
      text: (nearest ? `${rec.short} sissepääs teelt ${nearest.names[0] || 'nimetu'} (${roadDist} m)` : `${rec.short}, teed pole lähedal`)
        + (nearest && nearest.near.dist > CFG.venueAutoMax ? ' – tee on kaugel, kas lisada juurdesõidutee?' : '')
        + (city.note ? `; ${city.note}` : ''),
    };
  }

  function logMismatch(rec, wazeNames) {
    if (S.mismatches.some(m => m.adr_id === rec.adr_id)) return;
    S.mismatches.push({ adr_id: rec.adr_id, address: rec.full, ads: rec.street, waze: [...new Set(wazeNames)].slice(0, 3) });
    if (S.mismatches.length > 300) S.mismatches.splice(0, S.mismatches.length - 300);
    save('mismatches', S.mismatches);
  }

  function holdForStreet(rec) {
    const key = `${rec.settlement}|${rec.street}`;
    const list = S.missing[key] || [];
    if (!list.includes(rec.adr_id)) list.push(rec.adr_id);
    S.missing[key] = list;
    save('missing', S.missing);
  }

  // ------------------------------------------------------------------ edits

  /** Address data for a place. WME needs the state (county) and country with a city name. */
  const ESTONIA_COUNTRY_ID = 67;

  /**
   * Address data for a place. WME needs the state (county) and the country with a city name, so
   * both are always filled: from the city itself, else a loaded city of that name, else the
   * address's county and Estonia.
   */
  function placeAddress(d, extra, rec) {
    let c = d.cityObj || null;
    if ((!c || c.stateId == null || c.countryId == null) && d.city) {
      try {
        const loaded = sdk.DataModel.Cities.getAll().find(x => x.name === d.city
          && (!rec || x.stateId == null || stateIdFor(rec) == null || x.stateId === stateIdFor(rec)));
        if (loaded) c = { ...loaded, ...(c || {}), stateId: (c && c.stateId) ?? loaded.stateId, countryId: (c && c.countryId) ?? loaded.countryId };
      } catch (e) { /* not loaded */ }
    }
    c = c || {};
    let stateId = c.stateId ?? (rec ? stateIdFor(rec) : null);
    if (stateId == null) {
      try { const st = sdk.DataModel.States.getTopState(); stateId = st && st.id; } catch (e) { /* none */ }
    }
    let countryId = c.countryId;
    if (countryId == null) {
      try { const any = sdk.DataModel.Cities.getAll().find(x => x.countryId != null); countryId = any && any.countryId; }
      catch (e) { /* none */ }
    }
    const a = { cityName: d.city, ...extra };
    if (stateId != null) a.stateId = stateId;
    a.countryId = countryId ?? ESTONIA_COUNTRY_ID;
    return a;
  }

  /** The Waze state (county) id for an address, when WME has it loaded. */
  function stateIdFor(rec) {
    try {
      const st = sdk.DataModel.States.getAll().find(x => x.name && normCounty(x.name) === normCounty(rec.county));
      return st ? st.id : null;
    } catch (e) { return null; }
  }

  /**
   * Adds a house number and, when `at` is given, moves its stop point there. The new house
   * number's id comes from WME's data-model event for it (a server fetch doesn't see unsaved
   * house numbers).
   */
  async function addHouseNumberKeepingStop(args, at) {
    const ids = [];
    let off = null;
    if (at) {
      try {
        off = sdk.Events.on({ eventName: 'wme-data-model-objects-added', eventHandler: e => {
          if (e && e.dataModelName === 'segmentHouseNumbers') ids.push(...(e.objectIds || []));
        } });
      } catch (e) { off = null; }
    }
    sdk.DataModel.HouseNumbers.addHouseNumber(args);
    if (!at || !off) return;
    try {
      for (let t = 0; t < 15 && !ids.length; t++) await sleep(100);
      if (!ids.length) { console.warn(SCRIPT_NAME, 'stop point not kept: new house number not seen'); return; }
      sdk.DataModel.HouseNumbers.moveHouseNumberFractionPoint({ houseNumberId: String(ids[ids.length - 1]), fractionPoint: pointGeom(at) });
    } catch (e) {
      console.warn(SCRIPT_NAME, 'stop point not kept', e);
    } finally {
      off();
    }
  }

  function setArrival(venueId, point) {
    sdk.DataModel.Venues.replaceNavigationPoints({
      venueId,
      navigationPoints: [{ point: pointGeom(point), isEntry: true, isExit: true, isPrimary: true, name: '' }],
    });
  }

  function apply(rec, d, opts = {}) {
    const p = [rec.lon, rec.lat];
    if (d.action === 'rppToHn') {
      // The house number first, then the RPP it replaces. The RPP's arrival point becomes the
      // house number's stop point when it lies by the house number's own street.
      const nav = (d.existing.navigationPoints || []).find(n => n.isPrimary) || (d.existing.navigationPoints || [])[0];
      const at = nav && nav.point && nav.point.coordinates;
      // Only when that point is next to the house number's own street: a stop point on another
      // street would attach the house number to that street. It goes onto the street itself.
      const road = at ? segmentsAround(at, 20)[0] : null;
      const keep = road && road.names.some(n => normStreet(n) === normStreet(rec.street)) ? road.near.point : null;
      addHouseNumberKeepingStop({ number: rec.house, point: pointGeom(placeSpot(p)), segmentId: d.segmentId }, keep);
      sdk.DataModel.Venues.deleteVenue({ venueId: String(d.existing.id) });
      return null;
    }
    if (d.action === 'tidy') {
      const venueId = String(d.existing.id);
      const changes = {};
      if (d.fix.name) changes.name = d.fix.name;
      if (d.fix.lock) changes.lockRank = CFG.lockRank;
      if (Object.keys(changes).length) sdk.DataModel.Venues.updateVenue({ venueId, ...changes });
      if (d.fix.entry) setArrival(venueId, d.fix.entry);
      if (d.fix.address) {
        const f = d.fix.address;
        const extra = { streetName: f.streetName };
        if (f.houseNumber) extra.houseNumber = f.houseNumber;
        sdk.DataModel.Venues.updateAddress({ venueId, addressData: placeAddress({ city: f.city.name, cityObj: f.city.city }, extra, rec) });
      }
      return venueId;
    }
    if (d.action === 'hnToRpp') {
      // The RPP first (it removes itself if its address can't be set), then the old house number.
      // Its arrival point goes where the house number's stop point was: the same spot along the
      // same road, 10 m to the house's side as for any RPP.
      // Only when the road nearest to the house is its own street; when another road is nearer
      // (often why it becomes an RPP), the arrival point goes to that road as for any new RPP.
      const sp = d.existing.stopPoint;
      const nearestRoad = segmentsAround(p, CFG.nearRadius).find(nearRoad);
      const ownIsNearest = nearestRoad && nearestRoad.names.some(n => normStreet(n) === normStreet(rec.street));
      const road = sp && ownIsNearest ? segmentsAround(sp, 20).find(x => x.seg.geometry && x.seg.geometry.coordinates) : null;
      if (road) d = { ...d, entry: entryPoint(nearestOnLine(road.seg.geometry.coordinates, sp), placeSpot(p)) };
      const venueId = apply(rec, { ...d, action: 'rpp' }, opts);
      sdk.DataModel.HouseNumbers.deleteHouseNumber({ houseNumberId: String(d.existing.id) });
      return venueId;
    }
    if (opts.asHouseNumber && d.hnAlt) {
      sdk.DataModel.HouseNumbers.addHouseNumber({ number: rec.house, point: pointGeom(placeSpot(p)), segmentId: d.hnAlt.segmentId });
      return null;
    }
    if (d.action === 'fixStreet') {
      const venueId = d.existing.id;
      sdk.DataModel.Venues.updateAddress({
        venueId, addressData: placeAddress(d, { streetName: d.streetName, houseNumber: rec.house }, rec),
      });
      setLock(d.existing);
      sdk.Editing.setSelection({ selection: { ids: [venueId], objectType: 'venue' } });
      return null;
    }
    if (d.action === 'move') {
      const e = d.existing;
      sdk.DataModel.Venues.updateVenue({ venueId: e.id, geometry: pointGeom(d.spot) });
      if (d.newEntry) setArrival(e.id, d.newEntry);
      setLock(e);
      sdk.Editing.setSelection({ selection: { ids: [e.id], objectType: 'venue' } });
      return null;
    }
    if (d.action === 'hn') {
      sdk.DataModel.HouseNumbers.addHouseNumber({ number: rec.house, point: pointGeom(placeSpot(p)), segmentId: d.segmentId });
      return null;
    }
    if (d.action === 'rpp' || d.action === 'venue') {
      const venueId = String(sdk.DataModel.Venues.addVenue({
        category: d.action === 'rpp' ? 'RESIDENTIAL' : 'OTHER', geometry: pointGeom(placeSpot(p)),
      }));
      try {
        if (d.action === 'rpp') {
          const v = sdk.DataModel.Venues.getById({ venueId });
          if (v && !v.isResidential) sdk.DataModel.Venues.updateVenueIsResidential({ venueId, isResidential: true });
          sdk.DataModel.Venues.updateAddress({
            venueId, addressData: placeAddress(d, { streetName: d.streetName, houseNumber: rec.house }, rec),
          });
          sdk.DataModel.Venues.updateVenue({ venueId, lockRank: CFG.lockRank });
        } else {
          sdk.DataModel.Venues.updateVenue({ venueId, name: rec.short, lockRank: CFG.lockRank });
          sdk.DataModel.Venues.updateAddress({ venueId, addressData: placeAddress(d, { streetName: '' }, rec) });
        }
        if (d.entry) setArrival(venueId, d.entry);
      } catch (e) {
        // Never leave an empty place behind.
        try { sdk.DataModel.Venues.deleteVenue({ venueId }); } catch (e2) { /* already gone */ }
        throw e;
      }
      if (!opts.auto && d.action !== 'venue') {
        sdk.Editing.setSelection({ selection: { ids: [venueId], objectType: 'venue' } });   // added by you: select it
      }
      return venueId;
    }
    return null;
  }

  // ------------------------------------------------------------------ Google link
  //
  // The SDK can't set a place's Google link, so this works through WME's page: it opens the
  // "Add linked Google place" search, types the name, and asks WME's own Google library for the
  // type and position of each suggestion with exactly that name. A suggestion is chosen only when
  // it is clearly the place: same name, not a bus stop or station, within 300 m, and no other such
  // suggestion nearly as close. Otherwise the search is left open for you (or, in automatic
  // modes, the place stays unlinked). WME's page can change, so every step fails quietly.

  const TRANSIT_TYPES = new Set(['transit_station', 'bus_station', 'train_station', 'subway_station', 'light_rail_station']);
  const LINK_MAX_DIST = 300;     // m
  const COPY_DIST = 50;          // m: same-named Google results this close together are one place

  async function waitFor(fn, ms = 4000, step = 150) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { const v = fn(); if (v) return v; } catch (e) { /* not there yet */ }
      await sleep(step);
    }
    return null;
  }

  /**
   * Which suggestion to link. candidates: [{id, types, dist}] for suggestions with exactly the
   * place's name. Returns {pick, transit, reason}: transit lists the same-named stops nearby, so
   * the history can mention them.
   */
  function chooseGoogleMatch(candidates) {
    const transit = candidates.filter(c => (c.types || []).some(t => TRANSIT_TYPES.has(t)) && c.dist != null && c.dist <= LINK_MAX_DIST);
    const fit = candidates.filter(c => !(c.types || []).some(t => TRANSIT_TYPES.has(t)) && c.dist != null && c.dist <= LINK_MAX_DIST)
      .sort((a, b) => a.dist - b.dist);
    if (!candidates.length) return { pick: null, transit, reason: 'sama nimega Google kohta ei leitud' };
    if (!fit.length) return { pick: null, transit, reason: transit.length ? 'leiti ainult bussipeatus' : `sama nimega koht on üle ${LINK_MAX_DIST} m kaugusel` };
    // Google often has the same farm twice ("Kure, Rebaste" and "Kure, Kure, Rebaste küla, …") a few
    // metres apart: those are one place, so the nearest is linked. Only a second same-named place
    // that is clearly elsewhere but about as near makes it unclear.
    const apart = (a, b) => (a.at && b.at ? distance(a.at, b.at) : Infinity);
    const rivals = fit.slice(1).filter(c => apart(c, fit[0]) > COPY_DIST && c.dist <= 2 * fit[0].dist + 20);
    if (fit[0].dist > 10 && rivals.length) return { pick: null, transit, reason: 'mitu sama nimega kohta lähestikku' };
    // The copies of the same place are all linked.
    const also = fit.slice(1).filter(c => apart(c, fit[0]) <= COPY_DIST);
    return { pick: fit[0], also, transit, reason: '' };
  }

  function googleDetails(placeId) {
    const g = pageWindow.google && pageWindow.google.maps && pageWindow.google.maps.places;
    if (!g) return Promise.resolve(null);
    const svc = new g.PlacesService(document.createElement('div'));
    return new Promise(resolve => {
      // Google sometimes stops answering (too many lookups in a row): give up after 8 s.
      const timer = setTimeout(() => resolve(null), 8000);
      try {
        svc.getDetails({ placeId, fields: ['types', 'geometry', 'plus_code'] }, (place, status) => { clearTimeout(timer); resolve(status === 'OK' ? place : null); });
      } catch (e) { clearTimeout(timer); resolve(null); }
    });
  }

  /** Keeps venues whose Google link needs a look: not linked, or a same-named bus stop nearby. */
  function noteLinkReview(rec, m) {
    if (!rec || (m.pick && !m.transit.length)) return;
    S.linkReview = S.linkReview.filter(e => e.adr_id !== rec.adr_id);
    S.linkReview.push({ adr_id: rec.adr_id, short: rec.short, settlement: rec.settlement, lon: rec.lon, lat: rec.lat,
      text: linkText(m), linked: !!m.pick });
    if (S.linkReview.length > 300) S.linkReview.splice(0, S.linkReview.length - 300);
    save('linkReview', S.linkReview);
  }

  function linkText(m) {
    const t = m.transit.map(c => `bussipeatus (${Math.round(c.dist)} m)`);
    const also = t.length ? `; lähedal ka ${t.join(', ')}` : '';
    const copies = m.alsoLinked ? ` + ${m.alsoLinked} sama koha koopia` : '';
    if (m.pick) return `Google link valitud (${Math.round(m.pick.dist)} m)${copies}${also}`;
    return `Google link jäi valimata: ${m.reason}${also}`;
  }

  /**
   * Links a place to its Google place when the choice is clear. The place gets selected.
   * Returns a short text for the history, or null when the search couldn't be used.
   * With leaveOpen, an unclear search stays open with the name typed in.
   */
  let lastGoogleMatch = null;

  /**
   * Adds Google links to a place directly, by Google id, the way WME does when you pick a search
   * result – no search box. Uses WME's own code (not the script toolkit), so if WME changes it
   * this returns null and the search box is used instead. Returns how many links were added.
   */
  function linkDirect(venueId, placeIds) {
    try {
      const W = pageWindow.W, req = pageWindow.require;
      if (!W || !req) return null;
      const UpdateObject = req('Waze/Action/UpdateObject');
      const venue = W.model.venues.getObjectById(venueId);
      if (!UpdateObject || !venue) return null;
      // WME's link object type, taken from any linked place on the map.
      const sample = (venue.attributes.externalProviderIDs || [])[0]
        || (Object.values(W.model.venues.objects).find(v => (v.attributes.externalProviderIDs || []).length) || { attributes: {} })
          .attributes.externalProviderIDs?.[0];
      if (!sample) return null;
      const Link = sample.constructor;
      const have = venue.attributes.externalProviderIDs || [];
      const idOf = l => (l.attributes ? l.attributes.uuid : l.uuid);
      const add = [...new Set(placeIds)].filter(id => id && !have.some(l => idOf(l) === id)).map(id => new Link({ uuid: id }));
      if (!add.length) return 0;
      W.model.actionManager.add(new UpdateObject(venue, { externalProviderIDs: [...have, ...add] }));
      const now = (sdk.DataModel.Venues.getById({ venueId }) || {}).externalProviderIds || [];
      return add.filter(l => now.includes(idOf(l))).length;
    } catch (e) {
      console.warn(SCRIPT_NAME, 'direct Google link failed', e);
      return null;
    }
  }

  async function linkGoogle(venueId, name, p, leaveOpen, rec) {
    lastGoogleMatch = null;
    try {
      sdk.Editing.setSelection({ selection: { ids: [String(venueId)], objectType: 'venue' } });
      const addButton = await waitFor(() => document.querySelector('.external-providers-control wz-button.external-provider-add-new')
        || document.querySelector('#venue-edit-general .external-providers-control wz-button'));
      if (!addButton) return null;
      addButton.click();
      const auto = await waitFor(() => document.querySelector('.external-providers-control wz-autocomplete'), 2000);
      const field = auto && await waitFor(() => auto.shadowRoot.querySelector('#text-input').shadowRoot.querySelector('input'), 2000);
      if (!field) return null;
      field.focus();
      field.value = name;
      field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      const items = await waitFor(() => {
        const list = [...auto.shadowRoot.querySelectorAll('wz-menu-item')];
        return list.length ? list : null;
      }, 5000);
      const want = normStreet(name);
      const same = (items || []).filter(e => normStreet((e.getAttribute('title') || '').split(',')[0]) === want).slice(0, 4);
      const candidates = [];
      for (const e of same) {
        const id = e.getAttribute('item-id');
        const d = await googleDetails(id);
        const loc = d && d.geometry && d.geometry.location;
        candidates.push({ id, el: e, types: (d && d.types) || [], dist: loc ? distance(p, [loc.lng(), loc.lat()]) : null,
          at: loc ? [loc.lng(), loc.lat()] : null, place: ((e.getAttribute('title') || '').split(',')[1] || '').trim() });
      }
      const m = chooseGoogleMatch(candidates);
      lastGoogleMatch = m;
      if (m.pick) {
        const direct = linkDirect(venueId, [m.pick.id, ...(m.also || []).map(c => c.id)]);
        if (direct !== null) {
          m.alsoLinked = Math.max(0, direct - 1);
          field.value = '';
          field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        } else {
          m.pick.el.click();
          await sleep(500);
          m.alsoLinked = 0;
          for (const c of m.also || []) {
            if (await linkGoogleTo(venueId, name, c, false)) m.alsoLinked++;
          }
        }
      } else if (!leaveOpen) {
        field.value = '';
        field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      } else {
        // Left for you: the list of suggestions stays open under the name, ready to click.
        // (WME empties the box when it loses focus, so the name is typed in again.)
        field.focus();
        field.value = name;
        field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      }
      noteLinkReview(rec, m);
      return linkText(m);
    } catch (e) {
      console.warn(SCRIPT_NAME, 'Google link failed', e);
      return null;
    }
  }

  // ------------------------------------------------------------------ bus stops
  //
  // A same-named bus stop that Google finds next to a farm ("Ruuna") is added as one Waze place for
  // both directions: "Ruuna bussipeatus", category bus station, at the middle of the stops Google
  // has, linked to the nearest of them. Then the script stops so you can check it.

  /** Open Location Code ("plus code") of a point, 10 digits, e.g. "9GG82PX6+QF". */
  function plusCode([lon, lat]) {
    const A = '23456789CFGHJMPQRVWX';
    let la = Math.min(Math.max(lat, -90), 90 - 1e-10) + 90, lo = (((lon + 180) % 360) + 360) % 360;
    let code = '', res = 20;
    for (let i = 0; i < 5; i++) {
      const a = Math.floor(la / res), b = Math.floor(lo / res);
      code += A[a] + A[b];
      la -= a * res; lo -= b * res; res /= 20;
      if (i === 3) code += '+';
    }
    return code;
  }

  /** Links a place to one particular Google stop. WME's name search often lists only one of two
   *  same-named stops; the other is found with the name and its plus code with the place
   *  ("Tombi 7H94+26 Päidre, Viljandi County, Estonia" – tested: the code alone, or name + code
   *  without the place, finds nothing). Accepts the exact Google place, or a transit stop that Google
   *  puts within 10 m of it (the same stop can come with another id). True when a link was added. */
  async function linkGoogleTo(venueId, searchName, stop, transitOnly = true) {
    try {
      const count = () => ((sdk.DataModel.Venues.getById({ venueId }) || {}).externalProviderIds || []).length;
      const before = count();
      sdk.Editing.setSelection({ selection: { ids: [String(venueId)], objectType: 'venue' } });
      const d = await googleDetails(stop.id);
      const pc = d && d.plus_code;
      const queries = [searchName];
      if (pc && pc.compound_code) queries.push(`${searchName} ${pc.compound_code}`);
      else if (stop.place) queries.push(`${searchName} ${plusCode(stop.at).slice(4)} ${stop.place}`);
      for (const query of queries) {
        let auto = document.querySelector('.external-providers-control wz-autocomplete');
        if (!auto) {
          const addButton = await waitFor(() => document.querySelector('.external-providers-control wz-button.external-provider-add-new'));
          if (!addButton) return false;
          addButton.click();
          auto = await waitFor(() => document.querySelector('.external-providers-control wz-autocomplete'), 2000);
        }
        const field = auto && await waitFor(() => auto.shadowRoot.querySelector('#text-input').shadowRoot.querySelector('input'), 2000);
        if (!field) return false;
        field.focus();
        field.value = query;
        field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        const items = await waitFor(() => {
          const list = [...auto.shadowRoot.querySelectorAll('wz-menu-item')];
          return list.length ? list : null;
        }, 5000) || [];
        let item = items.find(e => e.getAttribute('item-id') === stop.id);
        if (!item) {
          for (const e of items.slice(0, 4)) {
            const x = await googleDetails(e.getAttribute('item-id'));
            const loc = x && x.geometry && x.geometry.location;
            const isTransit = (x && x.types || []).some(t => TRANSIT_TYPES.has(t));
            if (loc && isTransit === transitOnly && distance(stop.at, [loc.lng(), loc.lat()]) <= 10) { item = e; break; }
          }
        }
        if (item) {
          item.click();
          await sleep(1000);
          return count() > before;
        }
        field.value = '';
        field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        await sleep(300);
      }
      return false;
    } catch (e) {
      console.warn(SCRIPT_NAME, 'bus stop link failed', e);
      return false;
    }
  }

  /** A point dist metres from the nearest drivable road beside pt, on the side of `towards`
   *  (the farm). Bus stops stand off the road like other places, so their arrival point does too. */
  function besideRoad(pt, towards, dist) {
    const road = segmentsAround(pt, CFG.nearRadius).find(nearRoad);
    if (!road || !road.near.point) return pt;
    const P = projector(pt[0], pt[1]);
    const pts = road.seg.geometry.coordinates.map(c => P.to(c));
    const a = pts[road.near.i], b = pts[road.near.i + 1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const dx = (b[0] - a[0]) / len, dy = (b[1] - a[1]) / len;
    const q = road.near.xy, t = P.to(towards);
    const side = dx * (t[1] - q[1]) - dy * (t[0] - q[0]) >= 0 ? 1 : -1;
    return P.from([q[0] + side * -dy * dist, q[1] + side * dx * dist]);
  }

  /** Every Google transit stop with exactly this name within LINK_MAX_DIST of p. WME's search box
   *  shows only some of them (Viilupi has three, the search listed one), so Google's nearby search
   *  is asked directly. Returns [{id, at, dist}], or null when it can't be asked. */
  function sameNamedStops(name, p) {
    const g = pageWindow.google && pageWindow.google.maps && pageWindow.google.maps.places;
    if (!g) return Promise.resolve(null);
    return new Promise(resolve => {
      setTimeout(() => resolve(null), 8000);
      try {
        const svc = new g.PlacesService(document.createElement('div'));
        svc.nearbySearch({ location: new pageWindow.google.maps.LatLng(p[1], p[0]), radius: LINK_MAX_DIST, keyword: name, type: 'transit_station' },
          (res, status) => {
            if (status !== 'OK' && status !== 'ZERO_RESULTS') return resolve(null);
            resolve((res || []).filter(x => normStreet(x.name) === normStreet(name) && x.geometry && x.geometry.location).map(x => {
              const at = [x.geometry.location.lng(), x.geometry.location.lat()];
              return { id: x.place_id, at, dist: distance(p, at) };
            }));
          });
      } catch (e) { resolve(null); }
    });
  }

  /** Adds the bus stop for a farm's Google result, unless it is in Waze already. Returns a history
   *  text, or null when nothing was added. */
  async function addBusStop(rec, m) {
    // Stops from the search box, plus the ones only Google's nearby search knows.
    const stops = ((m && m.transit) || []).filter(c => c.at);
    const more = await sameNamedStops(rec.short, [rec.lon, rec.lat]);
    for (const c of more || []) {
      if (!stops.some(x => x.id === c.id || distance(x.at, c.at) < 2)) stops.push(c);
    }
    if (!stops.length) return null;
    const pt = [stops.reduce((a, c) => a + c.at[0], 0) / stops.length, stops.reduce((a, c) => a + c.at[1], 0) / stops.length];
    const name = `${rec.short} bussipeatus`;
    const there = sdk.DataModel.Venues.getAll().find(v => {
      const c = geomPoint(v.geometry);
      return c && distance(pt, c) <= 300 && (v.categories || []).includes('BUS_STATION')
        && normStreet(v.name).startsWith(normStreet(rec.short));
    });
    if (there) return `bussipeatus „${there.name}” on juba olemas`;
    if (!S.settings.busStops) {
      // Not added for you: still stop and say it's there, so it isn't missed.
      S.pauseAfter = { lon: pt[0], lat: pt[1], venueId: null, text: `Lähedal on Google'i bussipeatus „${rec.short}”, Waze'is seda pole – lisa see.` };
      return `lähedal on bussipeatus „${rec.short}”, Waze'is pole`;
    }
    const city = findCity(rec, segmentsAround(pt, CFG.nearRadius), true);
    // Not on the road: 20 m off it, on the farm's side (the arrival point then comes 10 m off).
    const spot = besideRoad(pt, [rec.lon, rec.lat], CFG.busStopOffset);
    const venueId = String(sdk.DataModel.Venues.addVenue({ category: 'BUS_STATION', geometry: pointGeom(spot) }));
    let arrival = null;
    try {
      sdk.DataModel.Venues.updateVenue({ venueId, name, lockRank: CFG.lockRank });
      arrival = arrivalFor(spot);
      if (arrival) setArrival(venueId, arrival.entry);
      if (!city.error) {
        sdk.DataModel.Venues.updateAddress({ venueId, addressData: placeAddress({ city: city.name, cityObj: city.city }, { streetName: '' }, rec) });
      }
    } catch (e) {
      try { sdk.DataModel.Venues.deleteVenue({ venueId }); } catch (e2) { /* already gone */ }
      throw e;
    }
    // Every direction's Google stop is linked to the one Waze place, nearest first.
    let linked = linkDirect(venueId, stops.map(st => st.id));
    if (linked === null) {
      linked = 0;
      for (const st of stops.slice().sort((a, b) => a.dist - b.dist)) {
        if (await linkGoogleTo(venueId, rec.short, st)) linked++;
      }
    }
    sdk.Editing.setSelection({ selection: { ids: [venueId], objectType: 'venue' } });
    const links = linked === stops.length ? `${linked} Google linki` : `Google linke ${linked}/${stops.length}`;
    S.pauseAfter = { lon: spot[0], lat: spot[1], venueId, text: `Lisatud „${name}” (${links})` + ' – kontrolli.' };
    // Its own line in "Viimati tehtud", with its own dot on the map.
    logEvent({ adr_id: `${rec.adr_id}-bus`, short: name, lon: spot[0], lat: spot[1] }, 'green',
      `bussipeatus talu „${rec.short}” kõrval (${links})` + (arrival ? '' : ', sissepääsuta – teed ei leitud'));
    return `lisatud „${name}” (${links})`;
  }

  // ------------------------------------------------------------------ map

  const LAYER = 'ee-aadressid';
  const LOG_LAYER = 'ee-aadressid-logi';
  const LOG_MAX = 60;

  /**
   * Remembers what happened to an address, with the reason, so nothing the script does on its own
   * goes unexplained: shown in "Viimati tehtud" and as a small dot on the map.
   */
  function logEvent(rec, color, text) {
    S.log = S.log.filter(e => e.adr_id !== rec.adr_id);
    S.log.push({ adr_id: rec.adr_id, short: rec.short, lon: rec.lon, lat: rec.lat, color, text });
    if (S.log.length > LOG_MAX) S.log.shift();
    drawLog();
  }

  /** Log entry for a decision the script made without you. */
  function logDecision(rec, d) {
    if (d.action === 'held') return logEvent(rec, 'held', `ootel: ${d.text}`);
    if (d.status === 'exists') return logEvent(rec, 'grey', `vahele: ${d.text}`);
    return logEvent(rec, d.color === 'red' ? 'red' : 'grey', `vahele: ${d.text}`);
  }

  function drawLog() {
    try {
      sdk.Map.removeAllFeaturesFromLayer({ layerName: LOG_LAYER });
      for (const e of S.log) {
        sdk.Map.addFeatureToLayer({
          layerName: LOG_LAYER,
          feature: { id: `l${e.adr_id}`, type: 'Feature', geometry: pointGeom([e.lon, e.lat]), properties: { color: COLORS[e.color] || COLORS.grey } },
        });
      }
    } catch (e) { /* the dots are a help only */ }
  }

  function initLayer() {
    try {
      sdk.Map.addLayer({
        layerName: LAYER,
        styleContext: {
          color: ({ feature }) => (feature && feature.properties && feature.properties.color) || COLORS.grey,
          radius: ({ feature }) => (feature && feature.properties && feature.properties.role === 'target') ? 5 : 9,
        },
        styleRules: [{
          style: {
            pointRadius: '${radius}', fillColor: '${color}', fillOpacity: 0.35,
            strokeColor: '${color}', strokeWidth: 3,
          },
        }],
      });
      sdk.Map.addLayer({
        layerName: LOG_LAYER,
        styleContext: { color: ({ feature }) => (feature && feature.properties && feature.properties.color) || COLORS.grey },
        styleRules: [{ style: { pointRadius: 4, fillColor: '${color}', fillOpacity: 0.9, strokeColor: '#ffffff', strokeWidth: 1 } }],
      });
    } catch (e) {
      console.warn(SCRIPT_NAME, 'layer', e);
    }
  }

  function drawCurrent(rec, d) {
    try {
      sdk.Map.removeAllFeaturesFromLayer({ layerName: LAYER });
      const color = COLORS[d ? d.color : 'grey'] || COLORS.grey;
      sdk.Map.addFeatureToLayer({
        layerName: LAYER,
        feature: { id: `a${rec.adr_id}`, type: 'Feature', geometry: pointGeom([rec.lon, rec.lat]), properties: { color, role: 'address' } },
      });
      if (d && d.target) {
        sdk.Map.addFeatureToLayer({
          layerName: LAYER,
          feature: { id: `t${rec.adr_id}`, type: 'Feature', geometry: pointGeom(d.target), properties: { color, role: 'target' } },
        });
      }
    } catch (e) { /* drawing is a help only */ }
  }

  // WME loads an area in several fetches, and its first map-data-loaded event comes before the
  // roads and places do (measured: event at 0.8 s, roads 1.1 s, places 1.16 s, last event 1.18 s).
  // So both kinds of event count as activity: after moving, the script waits for the first
  // map-data-loaded event and then until neither event has come for a short quiet period.
  let lastDataArrival = 0;
  let dataEvents = false;

  function noteDataArrival(ev) {
    if (!ev || ev.dataModelName === 'segments' || ev.dataModelName === 'venues') lastDataArrival = Date.now();
  }

  function trackDataArrivals() {
    try {
      sdk.Events.trackDataModelEvents({ dataModelName: 'segments' });
      sdk.Events.trackDataModelEvents({ dataModelName: 'venues' });
      sdk.Events.trackDataModelEvents({ dataModelName: 'segmentHouseNumbers' });
      sdk.Events.on({ eventName: 'wme-data-model-objects-added', eventHandler: noteDataArrival });
      sdk.Events.on({ eventName: 'wme-map-data-loaded', eventHandler: () => noteDataArrival(null) });
      dataEvents = true;
    } catch (e) {
      console.warn(SCRIPT_NAME, 'data-model events unavailable, using a fixed wait', e);
    }
  }

  /** Resolves once no map data has arrived for `quiet` ms, or at `deadline`. */
  function dataQuiet(quiet, deadline) {
    return new Promise(resolve => {
      const check = () => {
        const wait = Math.min(lastDataArrival + quiet, deadline) - Date.now();
        if (wait <= 0) resolve(); else setTimeout(check, wait);
      };
      check();
    });
  }

  /** Waits until WME has stopped loading map data (returns at once when nothing is arriving). */
  async function settle() {
    if (dataEvents) await dataQuiet(CFG.dataQuiet, Date.now() + CFG.dataWait);
  }

  function centreDistance(rec) {
    const c = sdk.Map.getMapCenter();
    return distance([c.lon, c.lat], [rec.lon, rec.lat]);
  }

  async function moveTo(rec, force = false) {
    if (!force && inView(rec)) { await settle(); return; }   // after you pan, data may still be arriving
    const deadline = Date.now() + CFG.dataWait;
    const loaded = sdk.Events.once({ eventName: 'wme-map-data-loaded' });
    sdk.Map.setMapCenter({ lonLat: { lon: rec.lon, lat: rec.lat }, zoomLevel: CFG.zoom });
    await Promise.race([loaded, sleep(CFG.dataWait)]);
    noteDataArrival(null);                       // the first load event starts the quiet period
    if (dataEvents) await dataQuiet(CFG.dataQuiet, deadline);
    else await sleep(1000);
  }

  /** In view = inside the visible map at editing zoom, at least viewMargin from its edges, so the
   *  roads around the address are loaded. (Before, this was a 250 m circle round the centre, which
   *  reached past the screen's edges.) */
  function inView(rec) {
    try {
      if (sdk.Map.getZoomLevel() < CFG.zoom) return false;
      const [left, bottom, right, top] = sdk.Map.getMapExtent();
      const P = projector(rec.lon, rec.lat);
      const [x1, y1] = P.to([left, bottom]), [x2, y2] = P.to([right, top]);
      const m = CFG.viewMargin;
      return x1 <= -m && x2 >= m && y1 <= -m && y2 >= m;
    } catch (e) {
      return false;
    }
  }

  // ------------------------------------------------------------------ queue flow

  const ACTIONS = new Set(['hn', 'rpp', 'venue', 'move', 'fixStreet', 'hnToRpp', 'rppToHn', 'tidy']);

  function pending(rec) {
    return !S.progress[rec.adr_id];
  }

  async function show(index, { move = true } = {}) {
    if (index < 0 || index >= S.queue.length) {
      S.current = null;
      render('Järjekord on läbi.');
      return null;
    }
    S.pos = index;
    const rec = S.queue[index];
    S.current = { rec, decision: null, applied: false };
    render('Kontrollin…');
    if (move) await moveTo(rec);
    let d = await evaluate(rec);
    if (move && d.color !== 'green' && centreDistance(rec) > CFG.recheckCentered) {
      // Not green while off-centre: check again with the map centred on it, in case roads
      // around it weren't loaded.
      await moveTo(rec, true);
      if (S.current !== null && S.current.rec !== rec) return null;
      d = await evaluate(rec);
    }
    if (move && d.noRoad) {
      // "No road nearby" is usually an area WME hadn't finished loading: wait longer, check again.
      await sleep(1500);
      await settle();
      if (S.current !== null && S.current.rec !== rec) return null;
      d = await evaluate(rec);
    }
    S.current.decision = d;
    if (d.status === 'exists') { setProgress(rec.adr_id, 'exists'); rememberCity(rec, d); }
    if (d.action === 'held') holdForStreet(rec);
    drawCurrent(rec, d);
    render('');
    return d;
  }

  function nextIndex(from) {
    for (let i = from + 1; i < S.queue.length; i++) if (pending(S.queue[i])) return i;
    return -1;
  }

  /** Go: apply the proposal, or move on when there is nothing (more) to do. */
  /**
   * Checks the current address again on the live map. If the proposal changed (you added or
   * named a road, moved something), the card is updated and true is returned, so nothing is
   * added from an outdated proposal.
   */
  async function refreshCurrent() {
    const cur = S.current;
    if (!cur || cur.applied) return false;
    const before = cur.decision;
    const fresh = await evaluate(cur.rec);
    if (S.current !== cur || cur.applied) return false;
    cur.decision = fresh;
    if (fresh.status === 'exists') setProgress(cur.rec.adr_id, 'exists');
    drawCurrent(cur.rec, fresh);
    const changed = !before || before.action !== fresh.action || before.text !== fresh.text;
    if (changed) render('Kaart muutus – ettepanek uuendatud.');
    return changed;
  }

  async function go() {
    const cur = S.current;
    // In auto mode "Järgmine" (after you checked a stop, e.g. a new bus stop) carries the run on.
    const done = !cur || cur.applied || !cur.decision || !ACTIONS.has(cur.decision.action);
    if (done && S.settings.mode === 'auto' && !S.running) return runAuto();
    if (!cur) return show(nextIndex(S.pos));
    if (!cur.applied && cur.decision && ACTIONS.has(cur.decision.action) && await refreshCurrent()) return null;
    const d = cur.decision;
    if (d && !cur.applied && ACTIONS.has(d.action)) {
      try {
        const text = await applyAndLink(cur.rec, d, false);
        cur.applied = true;
        setProgress(cur.rec.adr_id, 'added');
        logEvent(cur.rec, 'green', text);
        if (pauseForCheck()) return null;
        if (d.action === 'hn') {
          render('Majanumber lisatud.');
          // In auto mode that stops at green, a confirmed green addition continues the run.
          if (S.settings.mode === 'auto' && S.settings.autoStopGreen && d.color === 'green') return runAuto();
          return show(nextIndex(S.pos));
        }
        if (d.action === 'move') { render('Nihutatud – kontrolli ja vajuta Järgmine.'); return null; }
        if (d.action === 'fixStreet') { render('Tänav parandatud – kontrolli ja vajuta Järgmine.'); return null; }
        if (S.settings.mode === 'auto' && S.settings.autoStopGreen && d.color === 'green') {
          render(d.action === 'tidy' ? 'Korrastatud.' : 'Lisatud.');
          return runAuto();
        }
        if (d.action === 'tidy') { render('Korrastatud.'); return show(nextIndex(S.pos)); }
        render('Lisatud – kontrolli ja vajuta Järgmine.');
      } catch (e) {
        render(`Viga: ${e.message || e}`);
      }
      return null;
    }
    return show(nextIndex(S.pos));
  }

  /** Adds the proposal; a new venue then gets its Google link where the choice is clear.
   *  Returns the history text. */
  async function applyAndLink(rec, d, auto) {
    const id = apply(rec, d, { auto });
    rememberCity(rec, d);
    const needsLink = (d.action === 'venue') || (d.action === 'tidy' && d.fix.google);
    if (!needsLink || !id) return d.text;
    const link = await linkGoogle(id, rec.short, [rec.lon, rec.lat], !auto, rec);
    let bus = null;
    try { bus = await addBusStop(rec, lastGoogleMatch); } catch (e) {
      bus = `bussipeatust ei saanud lisada: ${e.message || e}`;
      S.pauseAfter = { lon: rec.lon, lat: rec.lat, venueId: null, text: `Lähedal on bussipeatus „${rec.short}”, aga selle lisamine ebaõnnestus – lisa käsitsi.` };
    }
    if (auto && !S.pauseAfter) { try { sdk.Editing.clearSelection(); } catch (e) { /* ignore */ } }
    return [d.text, link, bus].filter(Boolean).join('; ');
  }

  /** "Lisa" on a card with nothing to add: you know better than the script; add the address,
   *  ignoring what blocked it. */
  async function forceAdd() {
    const cur = S.current;
    if (!cur || cur.applied) return null;
    const fresh = await evaluate(cur.rec, { force: true });
    if (S.current !== cur) return null;
    if (!ACTIONS.has(fresh.action)) { render(`Ei saa lisada: ${fresh.text}`); return null; }
    cur.decision = fresh;
    drawCurrent(cur.rec, fresh);
    try {
      const text = await applyAndLink(cur.rec, fresh, false);
      cur.applied = true;
      setProgress(cur.rec.adr_id, 'added');
      logEvent(cur.rec, 'green', `lisatud käsitsi: ${text}`);
      if (pauseForCheck()) return null;
      render('Lisatud – kontrolli ja vajuta Järgmine.');
    } catch (e) {
      render(`Viga: ${e.message || e}`);
    }
    return null;
  }

  /** Instead of the proposed RPP: a house number on the address's own street. */
  /** An existing RPP for this address (e.g. one auto mode just added) can become a house number. */
  function hnSwitch(cur) {
    const d = cur && cur.decision;
    if (!d || cur.applied || cur.rec.kind !== 'street' || d.action === 'rppToHn') return null;
    const e = d.existing;
    return e && e.kind === 'venue' && e.residential && !e.covered ? 'convert' : null;
  }

  /** "Muuda majanumbriks": replaces the existing RPP with a house number on its own street. */
  async function convertRppToHn() {
    const cur = S.current;
    if (!hnSwitch(cur)) return null;
    const existing = cur.decision.existing;
    if (existing.images) { render(`Ei muudeta: RPP-l on ${existing.images} pilti, need kaoksid.`); return null; }
    const hn = await evaluate(cur.rec, { asHn: true });
    if (S.current !== cur) return null;
    if (hn.action !== 'hn') { render(`Majanumbrit ei saa lisada: ${hn.text}`); return null; }
    const d = { ...hn, action: 'rppToHn', existing };
    try {
      apply(cur.rec, d);
      cur.applied = true;
      cur.decision = d;
      setProgress(cur.rec.adr_id, 'added');
      logEvent(cur.rec, 'green', `RPP muudetud majanumbriks: ${hn.text}`);
      drawCurrent(cur.rec, d);
      render('RPP asendatud majanumbriga – kontrolli.');
    } catch (e) {
      render(`Viga: ${e.message || e}`);
    }
    return null;
  }

  async function addAsHouseNumber() {
    const cur = S.current;
    if (hnSwitch(cur)) return convertRppToHn();
    if (!cur || cur.applied || !cur.decision || !cur.decision.hnAlt) return null;
    if (await refreshCurrent() && !cur.decision.hnAlt) return null;
    const d = cur.decision;
    try {
      apply(cur.rec, d, { asHouseNumber: true });
      cur.applied = true;
      setProgress(cur.rec.adr_id, 'added');
      logEvent(cur.rec, 'green', `majanumber tänavale ${d.hnAlt.street} (RPP asemel)`);
      render(`Majanumber lisatud tänavale ${d.hnAlt.street}.`);
      if (S.settings.mode === 'auto') return runAuto();
      return show(nextIndex(S.pos));
    } catch (e) {
      render(`Viga: ${e.message || e}`);
      return null;
    }
  }

  /** Can the current card be switched to an RPP? Before adding a house number, or when the
   *  address already has a house number in Waze (e.g. one auto mode just added). */
  function rppSwitch(cur) {
    const d = cur && cur.decision;
    if (!d || cur.applied || cur.rec.kind !== 'street') return null;
    if (d.action === 'hn') return 'new';
    if (d.action !== 'hnToRpp' && d.existing && d.existing.kind === 'hn' && !d.existing.covered) return 'convert';
    return null;
  }

  /** "RPP-ks": an RPP instead of the house number; an existing house number is replaced. */
  async function addAsRpp() {
    const cur = S.current;
    const how = rppSwitch(cur);
    if (!how) return null;
    const rpp = await evaluate(cur.rec, { asRpp: true });
    if (S.current !== cur) return null;
    if (rpp.action !== 'rpp') { render(`RPP-d ei saa lisada: ${rpp.text}`); return null; }
    const d = how === 'convert' ? { ...rpp, action: 'hnToRpp', existing: cur.decision.existing } : rpp;
    try {
      apply(cur.rec, d);
      rememberCity(cur.rec, rpp);
      cur.applied = true;
      cur.decision = d;
      setProgress(cur.rec.adr_id, 'added');
      logEvent(cur.rec, 'green', how === 'convert' ? `majanumber muudetud RPP-ks: ${rpp.text}` : rpp.text);
      drawCurrent(cur.rec, d);
      if (how === 'convert') { render('Majanumber asendatud RPP-ga – kontrolli.'); return null; }
      render('RPP lisatud majanumbri asemel.');
      if (S.settings.mode === 'auto') return runAuto();
      return show(nextIndex(S.pos));
    } catch (e) {
      render(`Viga: ${e.message || e}`);
      return null;
    }
  }

  /** Skips every open address of the current street (it isn't in Waze and you won't add it now). */
  function skipStreet() {
    const cur = S.current;
    if (!cur || cur.rec.kind !== 'street') return null;
    const same = r => r.kind === 'street' && r.street === cur.rec.street && r.settlement === cur.rec.settlement;
    let n = 0;
    for (const r of S.queue) if (same(r) && pending(r)) { setProgress(r.adr_id, 'skipped'); n++; }
    logEvent(cur.rec, 'grey', `tänav ${cur.rec.street} jäeti vahele (${n} aadressi)`);
    render(`${cur.rec.street}: ${n} aadressi jäeti vahele.`);
    if (S.settings.mode === 'auto') return runAuto();
    return show(nextIndex(S.pos));
  }

  /** Selects the place in Waze that made the script skip this address, to check or delete it. */
  function selectExisting() {
    const e = S.current && S.current.decision && S.current.decision.existing;
    if (!e) return;
    if (e.coords) sdk.Map.setMapCenter({ lonLat: { lon: e.coords[0], lat: e.coords[1] }, zoomLevel: CFG.zoom });
    if (e.kind === 'venue') {
      try { sdk.Editing.setSelection({ selection: { ids: [String(e.id)], objectType: 'venue' } }); }
      catch (err) { render(`Ei saanud valida: ${err.message || err}`); }
    } else {
      render('Majanumber on kaardil märgitud ringiga.');
    }
  }

  /** After a bus stop was added: show it and stop, so you can check it. True when paused. */
  function pauseForCheck() {
    const b = S.pauseAfter;
    if (!b) return false;
    S.pauseAfter = null;
    try { sdk.Map.setMapCenter({ lonLat: { lon: b.lon, lat: b.lat }, zoomLevel: CFG.zoom }); } catch (e) { /* ignore */ }
    if (b.venueId) { try { sdk.Editing.setSelection({ selection: { ids: [String(b.venueId)], objectType: 'venue' } }); } catch (e) { /* ignore */ } }
    render(`🚌 ${b.text} ` + (S.settings.mode === 'auto' ? 'Siis vajuta Jätka või Järgmine – töö jätkub.' : 'Siis vajuta Järgmine.'));
    return true;
  }

  /** Back to the current address after scrolling away; nothing is checked again. */
  function jumpToCurrent() {
    const cur = S.current;
    if (!cur) return;
    sdk.Map.setMapCenter({ lonLat: { lon: cur.rec.lon, lat: cur.rec.lat }, zoomLevel: CFG.zoom });
    drawCurrent(cur.rec, cur.decision);
  }

  /** You know this address is already in Waze. */
  function markExists() {
    if (S.current) { setProgress(S.current.rec.adr_id, 'exists'); logEvent(S.current.rec, 'grey', 'märgitud olemasolevaks'); }
    return show(nextIndex(S.pos));
  }

  function skip() {
    if (S.current) { setProgress(S.current.rec.adr_id, 'skipped'); logEvent(S.current.rec, 'grey', 'jäetud vahele'); }
    return show(nextIndex(S.pos));
  }

  function back() {
    for (let i = S.pos - 1; i >= 0; i--) {
      const st = S.progress[S.queue[i].adr_id];
      if (st !== 'done' && st !== 'added') return show(i);
    }
    return null;
  }

  function saveLimitReached() {
    try { return sdk.Editing.getUnsavedChangesCount() >= CFG.saveEvery; } catch (e) { return false; }
  }

  /** Accept every green address in view, without moving the map. */
  async function acceptGreenInView() {
    if (S.running) return;
    S.running = true;
    let added = 0;
    try {
      await settle();
      for (const rec of S.queue.slice()) {
        if (!pending(rec) || !inView(rec)) continue;
        if (saveLimitReached()) { render('Salvesta enne jätkamist (100 muudatust).'); break; }
        const d = await evaluate(rec);
        if (d.status === 'exists') { setProgress(rec.adr_id, 'exists'); rememberCity(rec, d); logDecision(rec, d); continue; }
        if (d.action === 'held') { holdForStreet(rec); logDecision(rec, d); continue; }
        if (d.color !== 'green') { logEvent(rec, d.color, `jäi sulle: ${d.text}`); continue; }
        try { const text = await applyAndLink(rec, d, true); setProgress(rec.adr_id, 'added'); logEvent(rec, 'green', text); added++; }
        catch (e) { logEvent(rec, 'red', `viga: ${e.message || e}`); console.warn(SCRIPT_NAME, e); }
        if (S.pauseAfter) { S.running = false; pauseForCheck(); return; }
      }
    } finally {
      S.running = false;
    }
    render(`Vaates lisati või nihutati ${added}.`);
  }

  /** Jump to the next pending address that is outside the current view. */
  function nextArea() {
    for (let i = 0; i < S.queue.length; i++) {
      const rec = S.queue[i];
      if (pending(rec) && !inView(rec)) return show(i);
    }
    render('Rohkem alasid pole.');
    return null;
  }

  /**
   * Next address for auto mode. A street is always finished in its order (odd numbers up, then
   * even back down) before another one starts. Which street comes next: one with an address in
   * view, the first of them alphabetically; otherwise the next street in the list. A street is
   * always started from its first open address, also when only a later one is in view.
   */
  function nextAutoIndex(open) {
    const key = r => (r.kind === 'street' ? `s|${r.street}` : `p|${r.adr_id}`);
    const cur = S.current && S.current.rec;
    if (cur && cur.kind === 'street') {
      const k = key(cur);
      const same = S.queue.findIndex(r => open(r) && key(r) === k);
      if (same >= 0) return same;
    }
    let i = S.queue.findIndex(r => open(r) && inView(r));
    if (i < 0) i = S.queue.findIndex(open);
    if (i < 0) return -1;
    const k = key(S.queue[i]);
    return S.queue.findIndex(r => open(r) && key(r) === k);
  }

  /** Auto mode: green addresses one after another, area by area. */
  async function runAuto() {
    if (S.running) return;
    S.running = true;
    S.stop = false;
    const seen = new Set();          // addresses looked at in this run
    const open = r => pending(r) && !seen.has(r.adr_id);
    render('Automaatrežiim töötab – Esc peatab.');
    try {
      while (!S.stop) {
        if (saveLimitReached()) { render('Peatatud: salvesta (100 muudatust).'); break; }
        // Addresses already in view first (alphabetical among them), then the next one in the list.
        const i = nextAutoIndex(open);
        if (i < 0) {
          S.current = null;
          try { sdk.Map.removeAllFeaturesFromLayer({ layerName: LAYER }); } catch (e) { /* ignore */ }
          render('Järjekord on läbi – kõik aadressid on üle vaadatud.');
          break;
        }
        seen.add(S.queue[i].adr_id);
        const d = await show(i);
        if (!d) break;
        if (d.action === 'held') {
          // The street isn't in Waze: stop, so you can name the segment (the card then updates)
          // or skip the address or the whole street.
          logEvent(S.current.rec, 'held', `peatus: ${d.text}`);
          render('Peatatud: tänavat pole Waze\'is – nimeta segment, „Jäta tänav vahele“ või „Jäta vahele“.');
          break;
        }
        if (d.action === 'none') { logDecision(S.current.rec, d); continue; }   // nothing to add
        if (d.color !== 'green') { logEvent(S.current.rec, d.color, `peatus: ${d.text}`); render('Peatatud: see aadress vajab sind.'); break; }
        if (S.settings.autoStopGreen) { render('Peatatud: vaata üle ja vajuta Lisa – töö jätkub ise.'); break; }
        const text = await applyAndLink(S.current.rec, d, true);
        S.current.applied = true;
        setProgress(S.current.rec.adr_id, 'added');
        logEvent(S.current.rec, 'green', text);
        if (S.pauseAfter) { pauseForCheck(); break; }
        render();
        await sleep(CFG.autoPause);
      }
    } catch (e) {
      render(`Peatatud vea tõttu: ${e.message || e}`);
    } finally {
      S.running = false;
      render();              // show the buttons for a stopped run
    }
  }

  // ------------------------------------------------------------------ data

  function dataUrl(path) {
    const base = (S.settings.dataUrl || '').replace(/\/?$/, '/');
    return base + path;
  }

  /** WME's content-security policy blocks page requests to GitHub, so data comes
   *  through Tampermonkey's own request function. */
  function fetchJson(path) {
    const url = dataUrl(path);
    if (typeof GM_xmlhttpRequest === 'undefined') {
      return fetch(url, { cache: 'no-cache' }).then(r => { if (!r.ok) throw new Error(`${r.status} ${path}`); return r.json(); });
    }
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, headers: { 'Cache-Control': 'no-cache' }, timeout: 60000,
        onload: r => {
          if (r.status < 200 || r.status >= 300) { reject(new Error(`${r.status} ${path}`)); return; }
          try { resolve(JSON.parse(r.responseText)); } catch (e) { reject(e); }
        },
        onerror: () => reject(new Error(`võrguviga: ${path}`)),
        ontimeout: () => reject(new Error(`aegus: ${path}`)),
      });
    });
  }

  async function loadIndex() {
    if (!S.settings.dataUrl) { render('Lisa seadetes andmete aadress.'); return; }
    try {
      S.index = await fetchJson('index.json');
      render(`Andmed: väljavõte ${S.index.extract_date}, ${S.index.total} aadressi.`);
    } catch (e) {
      render(`Andmeid ei saanud: ${e.message}`);
    }
  }

  async function loadSettlement(county, municipality, settlement) {
    const entry = S.index.counties[county][municipality];
    render('Laadin…');
    const recs = await fetchJson(entry.file);
    // Every street address of the municipality, to tell a neighbour's address from an old one.
    S.adsKeys = new Set(recs.filter(r => r.kind === 'street').map(r => `${normStreet(r.street)}|${normNum(r.house)}`));
    const chosen = recs.filter(r => (r.settlement || '') === settlement);
    const unconfirmed = loadProgress(county, municipality);
    S.queue = orderQueue(chosen);
    S.pos = -1;
    S.current = null;
    save('last', { county, municipality, settlement });
    const left = S.queue.filter(pending).length;
    render(`${settlement}: ${S.queue.length} aadressi, ${left} tegemata`
      + (left < S.queue.length ? ' – jätkad sealt, kus pooleli jäi' : '')
      + (unconfirmed ? `; ${unconfirmed} salvestamata lisamist kontrollitakse uuesti` : '') + '.');
  }

  // ------------------------------------------------------------------ sidebar

  let pane = null;
  let message = '';

  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // WME's own components (wz-*) and icon font (w-icon), so the tab looks like the rest of WME
  // and follows its light and dark themes. Every button keeps its text, in case an icon is
  // renamed in a later WME.
  const icon = name => `<i class="w-icon w-icon-${name}"></i>`;
  const btn = (action, label, iconName, color = 'secondary') =>
    `<wz-button data-a="${action}" color="${color}" size="sm">${icon(iconName)} ${label}</wz-button>`;

  function primaryButton(cur, color) {
    const label = primaryLabel(cur);
    const iconName = { 'Lisa': 'checkmark', 'Nihuta': 'location-update-fill', 'Paranda tänav': 'map-edit', 'Muuda RPP-ks': 'home',
      'Muuda majanumbriks': 'road', 'Korrasta': 'toolbox' }[label] || 'chevron-right';
    return btn('go', label, iconName, color);
  }

  function render(msg) {
    if (msg !== undefined) message = msg;
    if (!pane) return;
    // Don't redraw under an open list you're choosing from; redraw when you leave it.
    const focused = document.activeElement;
    if (focused && focused.tagName === 'SELECT' && pane.contains(focused)) {
      focused.addEventListener('blur', () => setTimeout(() => render(), 0), { once: true });
      return;
    }
    const last = load('last', {});
    const counties = S.index ? Object.keys(S.index.counties) : [];
    const munis = S.index && last.county && S.index.counties[last.county] ? Object.keys(S.index.counties[last.county]) : [];
    const setts = S.index && last.county && last.municipality && S.index.counties[last.county] && S.index.counties[last.county][last.municipality]
      ? Object.keys(S.index.counties[last.county][last.municipality].settlements) : [];
    // Plain browser lists: they open on the last choice and jump to a name when you type letters
    // (WME's own list does neither).
    const select = (k, label, list, sel) =>
      `<label class="eea-select"><span>${label}</span><select data-k="${k}"${list.length ? '' : ' disabled'}>`
      + `<option value=""${sel ? '' : ' selected'}>Vali…</option>`
      + list.map(v => `<option value="${esc(v)}"${v === sel ? ' selected' : ''}>${esc(v)}</option>`).join('') + '</select></label>';

    const done = S.queue.filter(r => !pending(r)).length;
    const added = S.queue.filter(r => S.progress[r.adr_id] === 'added').length;
    const cur = S.current;
    const d = cur && cur.decision;
    let unsaved = 0;
    try { unsaved = sdk.Editing.getUnsavedChangesCount(); } catch (e) { /* ignore */ }
    const mode = S.settings.mode;
    const missing = Object.entries(S.missing).filter(([, ids]) => ids.some(id => S.progress[id] !== 'done'));
    const color = d ? d.color : 'grey';
    const radio = (value, label) => `<wz-radio-button name="eea-mode" value="${value}"${mode === value ? ' checked' : ''}>${label}</wz-radio-button>`;

    let buttons;
    if (S.running) {
      buttons = btn('stop', 'Peata (Esc)', 'audio-stop-fill', 'primary');
    } else {
      const top = mode === 'view' ? btn('accept', 'Lisa rohelised vaates', 'checkmark-double', 'primary') + btn('area', 'Järgmine ala', 'chevron-double-right')
        : mode === 'auto' ? btn('auto', cur ? 'Jätka' : 'Käivita', 'audio-play-fill', 'primary') : '';
      buttons = (top ? `<div class="eea-btnrow">${top}</div>` : '')
        + '<div class="eea-btnrow">'
        + (mode === 'off' ? btn('back', 'Tagasi', 'chevron-left', 'text') : '')
        + btn('skip', 'Jäta vahele', 'chevron-double-right', 'text')
        + (cur ? btn('exists', 'On olemas', 'location-check-fill', 'text') : '')
        + (d && !cur.applied && d.hnAlt ? btn('asHn', `Majanumbriks (${esc(d.hnAlt.street)})`, 'home') : '')
        + (hnSwitch(cur) ? btn('asHn', 'Muuda majanumbriks', 'road', 'text') : '')
        + (rppSwitch(cur) ? btn('asRpp', rppSwitch(cur) === 'convert' ? 'Muuda RPP-ks' : 'RPP-ks', 'home', 'text') : '')
        + (d && !cur.applied && d.action === 'held' ? btn('skipStreet', 'Jäta tänav vahele', 'chevron-double-right', 'text') : '')
        + (d && !cur.applied && !ACTIONS.has(d.action) ? btn('force', 'Lisa', 'plus', 'text') : '')
        + primaryButton(cur, mode === 'off' ? 'primary' : 'secondary')
        + '</div>';
    }

    pane.innerHTML = `
      <div class="eea">
        <div class="eea-title">${icon('home')} EE aadressid</div>
        <div class="eea-area">
          ${select('county', 'Maakond', counties, last.county)}
          ${select('municipality', 'Omavalitsus', munis, last.municipality)}
          ${select('settlement', 'Asula', setts, last.settlement)}
          ${btn('load', 'Laadi', 'refresh')}
        </div>
        <div class="eea-meta">
          ${S.queue.length ? `<span>${done} / ${S.queue.length} tehtud${added ? ` · ${added} salvestamata` : ''}</span>` : ''}
          ${unsaved ? `<span class="${unsaved >= CFG.saveEvery ? 'eea-warn' : ''}">${icon(unsaved >= CFG.saveEvery ? 'alert-warning' : 'map-edit')} muudatusi ${unsaved}${unsaved >= CFG.saveEvery ? ' – salvesta!' : ''}</span>` : ''}
        </div>
        <wz-radio-group class="eea-modes" layout="vertical">${radio('off', 'Käsitsi')}${radio('view', 'Rohelised vaates')}${radio('auto', 'Automaatne')}</wz-radio-group>
        <div class="eea-card eea-${color}">
          ${cur ? `<div class="eea-addr eea-jump" data-a="jump" title="Näita kaardil">${icon(STATUS_ICON[color] || 'info')} ${esc(cur.rec.short)} ${icon('current-location')}</div>
                   <div class="eea-sub">${esc(cur.rec.settlement || '')} · ${cur.rec.kind === 'street' ? 'tänavaaadress' : 'kohanimi'}${cur.rec.obj_type === 'CU' ? ' · ADS-is ainult krunt, hoonet pole' : ''}${cur.rec.pending ? ' · ootel' : ''}</div>
                   <div class="eea-dec">${d ? esc(d.text) : 'Kontrollin…'}</div>
                   ${d && d.existing ? `<div class="eea-link eea-existing" data-a="selectExisting">${icon('location')} ${d.existing.kind === 'venue' ? 'Vali olemasolev koht' : 'Näita olemasolevat majanumbrit'}</div>` : ''}`
                : `<div class="eea-sub">${S.queue.length && !S.queue.some(pending) ? 'Kõik selle asula aadressid on üle vaadatud.' : 'Vali asula, vajuta Laadi ja siis Järgmine.'}</div>`}
        </div>
        <div class="eea-buttons">${buttons}</div>
        <div class="eea-msg">${esc(message)}</div>
        <details class="eea-log"${S.log.length ? ' open' : ''}><summary>${icon('history')} Viimati tehtud (${S.log.length})</summary>
          ${S.log.slice(-25).reverse().map(e => `<div class="eea-item eea-link eea-log-${e.color}" data-log="${e.adr_id}">${icon(STATUS_ICON[e.color] || 'info')} <b>${esc(e.short)}</b> – ${esc(e.text)}</div>`).join('') || '<div class="eea-sub">Veel pole midagi.</div>'}
        </details>
        <details${missing.length ? ' open' : ''}><summary>${icon('road')} Puuduvad tänavad (${missing.length})</summary>
          ${missing.map(([k, ids]) => `<div class="eea-item eea-link" data-street="${esc(k)}">${icon('location')} ${esc(k.replace('|', ': '))} – ${ids.length}</div>`).join('') || '<div class="eea-sub">Pole.</div>'}
          ${missing.length ? `<div class="eea-btnrow">${btn('recheck', 'Kontrolli uuesti', 'recheck')}</div>` : ''}
        </details>
        <details><summary>${icon('location')} Google lingid üle vaadata (${S.linkReview.length})</summary>
          ${S.linkReview.slice().reverse().map(e => `<div class="eea-item eea-link" data-review="${e.adr_id}" data-lon="${e.lon}" data-lat="${e.lat}">${icon(e.linked ? 'checkmark' : 'alert-warning')} <b>${esc(e.short)}</b> (${esc(e.settlement || '')}) – ${esc(e.text)}</div>`).join('') || '<div class="eea-sub">Pole.</div>'}
          ${S.linkReview.length ? `<div class="eea-btnrow">${btn('clearReview', 'Tühjenda', 'trash', 'text')}</div>` : ''}
        </details>
        <details><summary>${icon('info')} Nimede erinevused (${S.mismatches.length})</summary>
          ${S.mismatches.slice(-30).reverse().map(m => `<div class="eea-item">${esc(m.ads)} ↔ ${esc(m.waze.join(', ') || '–')}</div>`).join('')}
          ${S.mismatches.length ? `<div class="eea-btnrow">${btn('copy', 'Kopeeri kõik', 'copy')}${btn('clearlog', 'Tühjenda', 'trash', 'text')}</div>` : ''}
        </details>
        <details><summary>${icon('settings')} Seaded</summary>
          <wz-text-input data-k="dataUrl" label="Andmete aadress" value="${esc(S.settings.dataUrl)}"
            placeholder="https://raw.githubusercontent.com/kasutaja/repo/main/data/"></wz-text-input>
          <wz-text-input data-k="offsetEast" type="number" step="0.5" label="Uue majanumbri ja koha nihe idasse (m)" value="${esc(S.settings.offsetEast)}"></wz-text-input>
          <wz-text-input data-k="offsetNorth" type="number" step="0.5" label="…ja põhja (m)" value="${esc(S.settings.offsetNorth)}"></wz-text-input>
          <wz-toggle-switch data-k="autoStopGreen"${S.settings.autoStopGreen ? ' checked' : ''}>Automaatne peatub ka rohelistel (Lisa jätkab ise)</wz-toggle-switch>
          <wz-toggle-switch data-k="busStops"${S.settings.busStops ? ' checked' : ''}>Lisa talu kõrval olev sama nimega bussipeatus ise (väljas: ainult peatu ja teata)</wz-toggle-switch>
          <wz-toggle-switch data-k="offerMoves"${S.settings.offerMoves ? ' checked' : ''}>Paku olemasolevate RPP-de ja kohtade nihutamist (alati kinnitusega)</wz-toggle-switch>
          <div class="eea-btnrow">${btn('saveSettings', 'Salvesta', 'checkmark', 'primary')}${btn('resetSettlement', 'Lähtesta selle asula edenemine', 'undo', 'text')}</div>
        </details>
      </div>`;
  }

  /** "Lisa"/"Nihuta" while there is something to do here, otherwise "Järgmine". */
  function primaryLabel(cur) {
    const d = cur && cur.decision;
    if (!d || cur.applied || !ACTIONS.has(d.action)) return 'Järgmine';
    if (d.action === 'move') return 'Nihuta';
    if (d.action === 'fixStreet') return 'Paranda tänav';
    if (d.action === 'hnToRpp') return 'Muuda RPP-ks';
    if (d.action === 'rppToHn') return 'Muuda majanumbriks';
    if (d.action === 'tidy') return 'Korrasta';
    return 'Lisa';
  }

  async function onClick(ev) {
    const a = ev.target.closest('[data-a]');
    const street = ev.target.closest('[data-street]');
    const review = ev.target.closest('[data-review]');
    if (review) {
      // Go to the venue; remove it from the list once you have looked at it (click again later = gone).
      sdk.Map.setMapCenter({ lonLat: { lon: Number(review.dataset.lon), lat: Number(review.dataset.lat) }, zoomLevel: CFG.zoom });
      S.linkReview = S.linkReview.filter(e => String(e.adr_id) !== review.dataset.review);
      save('linkReview', S.linkReview);
      render('Koht kaardil – kontrolli Google linki.');
      return;
    }
    const logged = ev.target.closest('[data-log]');
    if (logged) {
      // Show that address on the map with its current card.
      const id = logged.dataset.log;
      const i = S.queue.findIndex(r => String(r.adr_id) === id);
      if (i >= 0) show(i);
      return;
    }
    if (street) {
      const ids = S.missing[street.dataset.street] || [];
      const i = S.queue.findIndex(r => ids.includes(r.adr_id));
      if (i >= 0) show(i);
      return;
    }
    if (!a) return;
    const act = a.dataset.a;
    const val = k => (pane.querySelector(`[data-k="${k}"]`) || {}).value || '';
    if (act === 'load') {
      if (!val('settlement')) return;
      await loadSettlement(val('county'), val('municipality'), val('settlement'));
    } else if (act === 'go') go();
    else if (act === 'skip') skip();
    else if (act === 'exists') markExists();
    else if (act === 'jump') jumpToCurrent();
    else if (act === 'asHn') addAsHouseNumber();
    else if (act === 'asRpp') addAsRpp();
    else if (act === 'skipStreet') skipStreet();
    else if (act === 'selectExisting') selectExisting();
    else if (act === 'force') forceAdd();
    else if (act === 'back') back();
    else if (act === 'accept') acceptGreenInView();
    else if (act === 'area') nextArea();
    else if (act === 'auto') runAuto();
    else if (act === 'stop') { S.stop = true; }
    else if (act === 'recheck') {
      // Held addresses go back into the queue; they are checked again when reached.
      S.missing = {};
      save('missing', S.missing);
      render('Puuduvate tänavate aadressid kontrollitakse uuesti.');
    } else if (act === 'copy') {
      const text = S.mismatches.map(m => `${m.address}\t${m.ads}\t${m.waze.join(', ')}`).join('\n');
      navigator.clipboard.writeText(text).then(() => render('Kopeeritud.'));
    } else if (act === 'clearReview') {
      S.linkReview = [];
      save('linkReview', S.linkReview);
      render();
    } else if (act === 'clearlog') {
      S.mismatches = [];
      save('mismatches', S.mismatches);
      render();
    } else if (act === 'saveSettings') {
      S.settings.dataUrl = val('dataUrl').trim();
      S.settings.offsetEast = parseFloat(val('offsetEast')) || 0;
      S.settings.offsetNorth = parseFloat(val('offsetNorth')) || 0;
      S.settings.offerMoves = !!(pane.querySelector('[data-k="offerMoves"]') || {}).checked;
      S.settings.busStops = !!(pane.querySelector('[data-k="busStops"]') || {}).checked;
      S.settings.autoStopGreen = !!(pane.querySelector('[data-k="autoStopGreen"]') || {}).checked;
      save('settings', S.settings);
      await loadIndex();
    } else if (act === 'resetSettlement') {
      for (const r of S.queue) delete S.progress[r.adr_id];
      if (S.progressKey) save(S.progressKey, S.progress);
      render('Asula edenemine lähtestatud.');
    }
  }

  function onChange(ev) {
    const k = ev.target.dataset && ev.target.dataset.k;
    if (ev.target.name === 'eea-mode' || ev.target.getAttribute && ev.target.getAttribute('name') === 'eea-mode') {
      if (!ev.target.checked) return;            // only the option switched on
      S.settings.mode = ev.target.value;
      S.stop = true;
      save('settings', S.settings);
      render();
      return;
    }
    if (k === 'county' || k === 'municipality' || k === 'settlement') {
      const last = load('last', {});
      last[k] = ev.target.value;
      if (k === 'county') { last.municipality = ''; last.settlement = ''; }
      if (k === 'municipality') last.settlement = '';
      save('last', last);
      ev.target.blur();          // the blur redraws, with the next list filled
      render();
    }
  }

  const CSS = `
    .eea { font-size: 13px; color: var(--content_default); display: flex; flex-direction: column; gap: 10px; padding-bottom: 12px; }
    .eea .w-icon { font-size: 16px; vertical-align: -3px; }
    .eea-title { font-size: 16px; font-weight: 600; color: var(--content_default); }
    .eea-area { display: flex; flex-direction: column; gap: 6px; }
    .eea-area wz-button { align-self: flex-start; }
    .eea-meta { display: flex; flex-wrap: wrap; gap: 4px 12px; color: var(--content_p2); font-size: 12px; }
    .eea-warn { color: var(--alarming_variant); font-weight: 600; }
    .eea-modes { display: block; }
    .eea-card { background: var(--surface_default); border-radius: 8px; padding: 10px 12px; border-left: 4px solid var(--hairline); }
    .eea-card.eea-green { border-left-color: var(--safe); }
    .eea-card.eea-yellow { border-left-color: var(--cautious_variant); }
    .eea-card.eea-red { border-left-color: var(--alarming); }
    .eea-card.eea-held { border-left-color: #7a5cc7; }
    .eea-green .eea-addr .w-icon { color: var(--safe); }
    .eea-yellow .eea-addr .w-icon { color: var(--cautious_variant); }
    .eea-red .eea-addr .w-icon { color: var(--alarming); }
    .eea-held .eea-addr .w-icon { color: #7a5cc7; }
    .eea-grey .eea-addr .w-icon { color: var(--content_p3); }
    .eea-addr { font-weight: 600; font-size: 14px; }
    .eea-jump { cursor: pointer; }
    .eea-jump:hover { color: var(--primary_variant); }
    .eea-jump .w-icon-current-location { color: var(--leading_icon); font-size: 14px; }
    .eea-sub { color: var(--content_p3); font-size: 12px; margin-top: 2px; }
    .eea-dec { margin-top: 6px; color: var(--content_p1); }
    .eea-existing { margin-top: 6px; font-size: 12px; }
    .eea-buttons, .eea-btnrow { display: flex; flex-wrap: wrap; gap: 6px; }
    .eea-buttons { flex-direction: column; }
    .eea-msg { min-height: 1.2em; color: var(--content_p2); font-size: 12px; }
    .eea details { border-top: 1px solid var(--separator_default); padding-top: 8px; }
    .eea summary { cursor: pointer; font-weight: 600; color: var(--content_p1); list-style-position: inside; }
    .eea details > *:not(summary) { margin-top: 6px; }
    .eea-item { padding: 2px 0; color: var(--content_p1); }
    .eea-link { cursor: pointer; color: var(--primary_variant); }
    .eea-link:hover { text-decoration: underline; }
    .eea-log .eea-item { color: var(--content_p1); font-size: 12px; }
    .eea-log-green .w-icon { color: var(--safe); }
    .eea-log-yellow .w-icon { color: var(--cautious_variant); }
    .eea-log-red .w-icon { color: var(--alarming); }
    .eea-log-held .w-icon { color: #7a5cc7; }
    .eea-log-grey .w-icon { color: var(--content_p3); }
    .eea wz-text-input, .eea wz-select { display: block; }
    .eea-select { display: flex; flex-direction: column; gap: 2px; font-size: 12px; color: var(--content_p2); }
    .eea-select select { font: inherit; font-size: 13px; color: var(--content_default); background: var(--background_default);
      border: 1px solid var(--hairline_strong, #c5c9cc); border-radius: 6px; padding: 6px 8px; height: 34px; }
    .eea-select select:focus { outline: 2px solid var(--primary, #0075e3); outline-offset: -1px; }
  `;

  // ------------------------------------------------------------------ start

  // Shortcuts never take keys another script (PIE, WME Toolbox, …) uses: they're registered a few
  // seconds after start, so the others are in first, and a key that is in use is left empty – set
  // your own in WME's keyboard shortcuts. Keys you change there are remembered for next time.
  const SHORTCUT_STORE = 'eea-shortcuts';

  function savedShortcuts() {
    try { return JSON.parse(localStorage.getItem(SHORTCUT_STORE) || '{}'); } catch (e) { return {}; }
  }

  function saveShortcuts() {
    try {
      const mine = {};
      for (const k of sdk.Shortcuts.getAllShortcuts()) mine[k.shortcutId] = k.shortcutKeys || '';
      if (Object.keys(mine).length) localStorage.setItem(SHORTCUT_STORE, JSON.stringify(mine));
    } catch (e) { /* ignore */ }
  }

  function shortcut(id, description, keys, callback) {
    const shortcutId = `${SCRIPT_ID}-${id}`;
    const saved = savedShortcuts();
    let want = shortcutId in saved ? (saved[shortcutId] || null) : keys;
    try { if (want && sdk.Shortcuts.areShortcutKeysInUse({ shortcutKeys: want })) want = null; } catch (e) { want = null; }
    try {
      sdk.Shortcuts.createShortcut({ shortcutId, description: `${SCRIPT_NAME}: ${description}`, shortcutKeys: want, callback });
    } catch (e) {
      try {
        sdk.Shortcuts.createShortcut({ shortcutId, description: `${SCRIPT_NAME}: ${description}`, shortcutKeys: null, callback });
      } catch (e2) { console.warn(SCRIPT_NAME, 'shortcut', id, e2); }
    }
  }

  function registerShortcuts() {
    // Defaults only where they are free. No Alt+R: PIE uses it.
    shortcut('go', 'lisa / järgmine', 'A+g', () => go());
    shortcut('exists', 'on olemas', 'A+e', () => markExists());
    shortcut('jump', 'näita aadressi kaardil', 'A+j', () => jumpToCurrent());
    shortcut('asHn', 'RPP asemel majanumber', 'A+h', () => addAsHouseNumber());
    shortcut('asRpp', 'lisa majanumbri asemel RPP', null, () => addAsRpp());
    shortcut('skip', 'jäta vahele', 'A+x', () => skip());
    shortcut('back', 'tagasi', 'A+b', () => back());
    shortcut('accept', 'lisa rohelised vaates', 'A+v', () => acceptGreenInView());
    shortcut('area', 'järgmine ala', 'A+n', () => nextArea());
    window.addEventListener('beforeunload', saveShortcuts);
    setInterval(saveShortcuts, 60000);
  }

  async function init() {
    const tab = await sdk.Sidebar.registerScriptTab();
    tab.tabLabel.innerHTML = '<i class="w-icon w-icon-home"></i> Aadressid';
    pane = tab.tabPane;
    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);
    pane.addEventListener('click', onClick);
    pane.addEventListener('change', onChange);

    initLayer();
    trackDataArrivals();
    setTimeout(registerShortcuts, 5000);   // after the other scripts have taken their keys
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && S.running) S.stop = true; });
    sdk.Events.on({ eventName: 'wme-save-finished', eventHandler: onSaved });
    // When you edit the map (add or name a road, move something), check the current address
    // again so the card and the arrival point follow the map.
    let editTimer = null;
    sdk.Events.on({ eventName: 'wme-after-edit', eventHandler: () => {
      clearTimeout(editTimer);
      editTimer = setTimeout(() => { if (!S.running) refreshCurrent().then(() => render()); }, 700);
    } });

    render();
    await loadIndex();
    // Pick up where you left off.
    const last = load('last', {});
    if (S.index && last.county && last.municipality && last.settlement
        && S.index.counties[last.county] && S.index.counties[last.county][last.municipality]) {
      try { await loadSettlement(last.county, last.municipality, last.settlement); }
      catch (e) { render(`Viimast asulat ei saanud laadida: ${e.message}`); }
    }
  }

  function boot() {
    if (!pageWindow.getWmeSdk) return;
    sdk = pageWindow.getWmeSdk({ scriptId: SCRIPT_ID, scriptName: SCRIPT_NAME });
    sdk.Events.once({ eventName: 'wme-ready' }).then(init).catch(e => console.error(SCRIPT_NAME, e));
  }

  if (pageWindow.SDK_INITIALIZED) pageWindow.SDK_INITIALIZED.then(boot);
  else if (typeof document !== 'undefined') document.addEventListener('wme-initialized', boot, { once: true });

  // For tests outside WME.
  if (typeof module !== 'undefined') {
    module.exports = { plusCode, addBusStop, hnSwitch, rppSwitch, nextAutoIndex, rememberCity, noteLinkReview, inView, flushProgress, chooseGoogleMatch, linkText, logEvent, logDecision, refreshCurrent, dataQuiet, _dataArrived: () => noteDataArrival(null), apply, placeSpot, entryPoint, normStreet, normCity, normCounty, wantedCity, nearestOnLine, orderQueue, houseKey, evaluate,
      loadProgress, onSaved, setProgress, _setSdk: s => { sdk = s; }, _state: S };
  }
})();
