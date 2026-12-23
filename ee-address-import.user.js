// ==UserScript==
// @name         EE aadressid
// @namespace    ee-waze-aadressid
// @version      0.12.2
// @description  Eesti hooneaadresside lisamine WME-sse: majanumbrid, RPP-d ja kohad
// @match        https://www.waze.com/*editor*
// @match        https://beta.waze.com/*editor*
// @exclude      https://www.waze.com/*user/editor*
// @exclude      https://www.waze.com/dashboard/editor*
// @exclude      https://beta.waze.com/*user/editor*
// @exclude      https://beta.waze.com/dashboard/editor*
// @grant        GM_info
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      raw.githubusercontent.com
// @connect      script.google.com
// @connect      script.googleusercontent.com
// @connect      lihtsaltmats.github.io
// @connect      greasyfork.org
// @require      https://greasyfork.org/scripts/24851-wazewrap/code/WazeWrap.js
// @require      https://update.greasyfork.org/scripts/509664/WME%20Utils%20-%20Bootstrap.js
// @updateURL    https://raw.githubusercontent.com/LihtsaltMats/addresses-to-wme/main/ee-address-import.user.js
// @downloadURL  https://raw.githubusercontent.com/LihtsaltMats/addresses-to-wme/main/ee-address-import.user.js
// ==/UserScript==

/* global GM_info, GM_xmlhttpRequest, GM_getValue, GM_setValue, unsafeWindow, bootstrap, WazeWrap */

(function () {
  'use strict';

  const SCRIPT_ID = 'ee-aadressid';
  const SCRIPT_NAME = 'EE aadressid';
  const SCRIPT_VERSION = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '';
  const UPDATE_MESSAGE = 'Asünkroonne WME SDK, kaardirakenduse sünkroonimine, ADS muudatuste režiim ja jagatud edenemine.';
  const STORE = 'eeAddr.';
  const ESTONIA_COUNTRY_ID = 67;
  const DEFAULT_TRACKER_URL = 'https://script.google.com/macros/s/AKfycbx5spSI_Yi8y0G-y9rkYh7VHsaHytbcA829C6L8rHW7CM3Kh0o_rWDjGcKkXKM50-Df7Q/exec';
  const TRACKER_CELLS_URL = 'https://lihtsaltmats.github.io/WME-Eesti-kinnistud/data/initial_state.json';

  function parseDeepLinkHash(hash) {
    if (typeof hash !== 'string' || !hash.startsWith('#eea=')) {
      return null;
    }
    try {
      const decoded = decodeURIComponent(hash.slice(5));
      const parts = decoded.split('|');
      if (parts.length < 3 || !parts[0] || !parts[1] || !parts[2]) {
        return null;
      }
      const mode = parts[3] === 'changes' ? 'changes' : 'full';
      return { county: parts[0], municipality: parts[1], settlement: parts[2], mode };
    } catch (_err) {
      return null;
    }
  }

  // Capture #eea=... immediately before WME's router can rewrite the URL.
  let pendingDeepLink = null;
  if (typeof location !== 'undefined' && location.hash) {
    pendingDeepLink = parseDeepLinkHash(location.hash);
    if (pendingDeepLink && typeof history !== 'undefined' && history.replaceState) {
      try {
        history.replaceState(null, '', location.pathname + location.search);
      } catch (_err) {
        // Ignore history restriction.
      }
    }
  }

  function encodeDeltaIds(ids) {
    if (!ids || !ids.length) {
      return '';
    }
    const nums = [...new Set(ids.map(Number).filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
    if (!nums.length) {
      return '';
    }
    const parts = [nums[0].toString(36)];
    for (let i = 1; i < nums.length; i++) {
      parts.push((nums[i] - nums[i - 1]).toString(36));
    }
    return parts.join(',');
  }

  function decodeDeltaIds(str) {
    if (typeof str !== 'string' || !str) {
      return [];
    }
    const parts = str.split(',');
    const out = [];
    let acc = 0;
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i] || !/^[0-9a-z]+$/i.test(parts[i])) {
        return [];
      }
      const delta = parseInt(parts[i], 36);
      if (!Number.isFinite(delta) || delta <= 0) {
        return [];
      }
      acc += delta;
      out.push(acc);
    }
    return out;
  }

  function asulaKey(county, municipality, settlement) {
    if (!county || !municipality || !settlement) {
      return '';
    }
    return `${county}|${municipality}|${settlement}`;
  }

  function todayIso() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function formatEtDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    return m ? `${m[3]}.${m[2]}.${m[1]}` : String(iso || '');
  }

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
    venueAutoMax: 50,       // m: place-name venue auto-adds when a road is this close
    viewMargin: 100,        // m: inside visible map so surrounding roads are loaded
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

  const NEAREST_ROAD_TYPES = new Set([1, 2, 3, 4, 6, 7, 8, 17, 20, 22]);
  const isDrivableRoad = seg => NEAREST_ROAD_TYPES.has(seg.roadType);
  const nearRoad = s => isDrivableRoad(s.seg);
  // Type 5 ("End point path") can carry a street name; walkways (9) and non-routable paths (10) cannot.
  const WALK_ROAD_TYPES = new Set([5]);
  const STREET_ROAD_TYPES = new Set([1, 2, 3, 4, 6, 7, 8, 17, 20, 22, ...WALK_ROAD_TYPES]);

  const COLORS = { green: '#1bab50', yellow: '#e37400', red: '#e42828', held: '#7a5cc7', grey: '#90959c' };
  const STATUS_ICON = { green: 'checkmark', yellow: 'alert-warning', red: 'alert-danger', held: 'road', grey: 'info' };

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function runAsync(fn) {
    Promise.resolve().then(fn).catch(err => console.error(SCRIPT_NAME, err));
  }
  // The page's window: Google Places and optional direct link fallback live there.
  const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : (typeof window !== 'undefined' ? window : {});

  // Tampermonkey's own storage: survives closing the browser and has no 5 MB limit.
  const hasGM = typeof GM_getValue !== 'undefined' && typeof GM_setValue !== 'undefined';
  function validStoredValue(val, fallback) {
    if (val === undefined || val === null) {
      return fallback;
    }
    if (Array.isArray(fallback)) {
      return Array.isArray(val) ? val : fallback;
    }
    if (fallback && typeof fallback === 'object') {
      return (typeof val === 'object' && !Array.isArray(val)) ? val : fallback;
    }
    return val;
  }

  function load(key, fallback) {
    try {
      if (hasGM) {
        return validStoredValue(GM_getValue(STORE + key), fallback);
      }
      const v = localStorage.getItem(STORE + key);
      return v ? validStoredValue(JSON.parse(v), fallback) : fallback;
    } catch (e) {
      return fallback;
    }
  }
  function save(key, value) {
    try {
      if (hasGM) {
        GM_setValue(STORE + key, value);
      } else {
        localStorage.setItem(STORE + key, JSON.stringify(value));
      }
    } catch (e) {
      console.warn('EE aadressid: could not store', key, e);
    }
  }

  function normStreet(s) {
    return (s || '').normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/ tn$/, '');
  }

  function normCity(s) {
    return (s || '').normalize('NFC').toLowerCase().replace(/\s*\(.*\)\s*$/, '')
      .replace(/\s+(küla|alevik|alev|linn|linnaosa|k|k\.|ak|ak\.|al|al\.)$/, '').trim();
  }

  function wantedCity(rec) {
    const s = rec.settlement || '';
    if (/ linnaosa$/.test(s)) {
      return normCity(rec.municipality);
    }
    return normCity(s);
  }

  function projector(lon0, lat0) {
    const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110540;
    return {
      to: ([lon, lat]) => [(lon - lon0) * kx, (lat - lat0) * ky],
      from: ([x, y]) => [lon0 + x / kx, lat0 + y / ky],
    };
  }

  function nearestOnLine(coords, p) {
    const P = projector(p[0], p[1]);
    let best = { dist: Infinity, point: null };
    for (let i = 0; i < coords.length - 1; i++) {
      const [ax, ay] = P.to(coords[i]), [bx, by] = P.to(coords[i + 1]);
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
      let t = len2 ? -(ax * dx + ay * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const x = ax + t * dx, y = ay + t * dy, d = Math.hypot(x, y);
      if (d < best.dist) {
        best = { dist: d, xy: [x, y], point: P.from([x, y]), i, t };
      }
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
   * Arrival point on the place's side of the road (entryOffset m out, at most halfway),
   * pulled back entryEndBack m from road ends and vertices.
   */
  function entryPoint(near, p) {
    const P = projector(p[0], p[1]);
    const coords = near.coords;
    if (!coords || coords.length < 2) {
      return near.point;
    }
    const pts = coords.map(c => P.to(c));
    const lens = pts.slice(1).map((q, k) => Math.hypot(q[0] - pts[k][0], q[1] - pts[k][1]));
    const total = lens.reduce((a, b) => a + b, 0);
    if (total < 0.5) {
      return near.point;
    }
    let s = lens.slice(0, near.i).reduce((a, b) => a + b, 0) + near.t * lens[near.i];
    const back = Math.min(CFG.entryEndBack, total / 2);
    if (s < 1) {
      s = back;
    } else if (s > total - 1) {
      s = total - back;
    } else {
      const atVertex = (near.t < 0.001 && near.i > 0) || (near.t > 0.999 && near.i < lens.length - 1);
      if (atVertex) {
        s = Math.max(back, Math.min(total - back, s));
      }
    }
    let k = 0, acc = 0;
    while (k < lens.length - 1 && acc + lens[k] < s) {
      acc += lens[k];
      k++;
    }
    const f = lens[k] ? (s - acc) / lens[k] : 0;
    const a = pts[k], b = pts[k + 1];
    const x = a[0] + f * (b[0] - a[0]), y = a[1] + f * (b[1] - a[1]);
    const dl = lens[k] || 1, dx = (b[0] - a[0]) / dl, dy = (b[1] - a[1]) / dl;
    const cross = dx * (0 - y) - dy * (0 - x);
    const side = cross >= 0 ? 1 : -1;
    const off = Math.min(CFG.entryOffset, Math.hypot(x, y) / 2);
    return P.from([x + side * -dy * off, y + side * dx * off]);
  }

  function geomPoint(g) {
    if (!g) {
      return null;
    }
    if (g.type === 'Point') {
      return g.coordinates;
    }
    const ring = g.type === 'Polygon' ? g.coordinates[0] : null;
    if (!ring || !ring.length) {
      return null;
    }
    const n = ring.length;
    return [ring.reduce((s, c) => s + c[0], 0) / n, ring.reduce((s, c) => s + c[1], 0) / n];
  }

  const pointGeom = c => ({ type: 'Point', coordinates: c });

  function placeSpot(p) {
    const east = Number(S.settings.offsetEast) || 0, north = Number(S.settings.offsetNorth) || 0;
    return projector(p[0], p[1]).from([east, north]);
  }

  function houseKey(h) {
    const m = /^(\d+)(.*)$/.exec(h || '');
    return m ? [parseInt(m[1], 10), m[2].startsWith('/') ? 1 : 0, m[2]] : [1e9, 0, h || ''];
  }
  function cmpKey(a, b) {
    for (let i = 0; i < a.length; i++) {
      if (a[i] < b[i]) {
        return -1;
      }
      if (a[i] > b[i]) {
        return 1;
      }
    }
    return 0;
  }

  /** Queue order: Estonian alphabetical by street/place; each street runs odd up, then even down. */
  function orderQueue(recs) {
    const streets = new Map(), runs = [];
    for (const r of recs) {
      if (r.kind === 'street') {
        if (!streets.has(r.street)) {
          streets.set(r.street, []);
        }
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

  const DEFAULT_SETTINGS = {
    dataUrl: 'https://raw.githubusercontent.com/LihtsaltMats/addresses-to-wme/main/data/',
    trackerUrl: DEFAULT_TRACKER_URL,
    trackerPin: '',
    areaFilter: 'all',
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
    activeArea: null,                     // { county, municipality, settlement }
    queueMode: 'full',                    // 'full' | 'changes'
    sharedResetAt: '',
    justMarkedGreen: false,
    progressDirty: false,
    trackerBusy: false,
    loadSeq: 0,
    tracker: {
      loaded: false,
      cells: {},                          // asulaKey -> "A2"
      statuses: {},                       // asulaKey -> "default" | "yellow" | "green"
      dates: {},                          // asulaKey -> "YYYY-MM-DD"
      stale: {},                          // asulaKey -> true (previously green, downgraded by ADS-Bot)
      progress: {},                       // asulaKey -> { done, skipped, total, updatedAt }
      changesSummary: null,
      monthCache: {},
      countsCache: new Map(),
    },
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
    unsaved: 0,
    running: false,
    stop: false,
    pickerOpen: false,
    drawerTab: null,                      // 'log' | 'review' | 'settings' | null
  };

  let targetLockRank = CFG.lockRank;
  let unsavedSeq = 0;
  let trackerGen = 0;
  let progressVersion = 0;
  let editTimer = null;
  let editBusy = false;

  async function refreshUnsaved(shouldRender = false) {
    if (!sdk?.Editing?.getUnsavedChangesCount) {
      return S.unsaved;
    }
    const seq = ++unsavedSeq;
    let count = 0;
    try {
      count = await sdk.Editing.getUnsavedChangesCount();
    } catch (_err) {
      return S.unsaved;
    }
    if (seq !== unsavedSeq) {
      return S.unsaved;
    }
    const changed = count !== S.unsaved;
    S.unsaved = count;
    if (shouldRender && changed) {
      render();
    }
    return count;
  }

  function invalidateTrackerCounts() {
    S.tracker.countsCache.clear();
  }

  const settlementKey = rec => asulaKey(rec.county, rec.municipality, rec.settlement);
  const activeAreaKey = () => (S.activeArea ? settlementKey(S.activeArea) : '');

  function progressMetaKey(county, municipality, settlement) {
    return `progressMeta:${asulaKey(county, municipality, settlement)}`;
  }

  function saveProgressMeta(area, resetAt) {
    save(progressMetaKey(area.county, area.municipality, area.settlement), {
      savedAt: new Date().toISOString(),
      resetAt: resetAt || '',
    });
  }

  function pendingChangesFor(county, municipality, settlement) {
    const empty = { entries: [], months: [], added: 0, renamed: 0, deleted: 0, total: 0 };
    const summary = S.tracker.changesSummary;
    if (!summary || !summary.by_settlement) {
      return empty;
    }
    const key = asulaKey(county, municipality, settlement);
    const status = S.tracker.statuses[key] || 'default';
    if (status !== 'yellow' || !S.tracker.stale[key]) {
      return empty;
    }
    const list = summary.by_settlement[key];
    if (!Array.isArray(list) || !list.length) {
      return empty;
    }
    const checkedDate = S.tracker.dates[key] || '';
    const entries = list.filter(e => {
      const effectiveDate = e.published || e.date;
      return !checkedDate || (effectiveDate && effectiveDate > checkedDate);
    });
    if (!entries.length) {
      return empty;
    }
    let added = 0;
    let renamed = 0;
    let deleted = 0;
    const months = [];
    for (const e of entries) {
      added += Number(e.added) || 0;
      renamed += Number(e.renamed) || 0;
      deleted += Number(e.deleted) || 0;
      if (e.month && !months.includes(e.month)) {
        months.push(e.month);
      }
    }
    return { entries, months, added, renamed, deleted, total: added + renamed + deleted };
  }

  function settlementMatchesFilter(county, municipality, settlement, filter) {
    if (!filter || filter === 'all') {
      return true;
    }
    const key = asulaKey(county, municipality, settlement);
    const status = S.tracker.statuses[key] || 'default';
    if (filter === 'changed') {
      return status === 'yellow' && pendingChangesFor(county, municipality, settlement).total > 0;
    }
    if (filter === 'yellow') {
      return status === 'yellow';
    }
    if (filter === 'unmarked') {
      return status === 'default';
    }
    return true;
  }

  function areaCounts(county, municipality) {
    const cacheKey = `${county || ''}|${municipality || ''}`;
    if (S.tracker.countsCache.has(cacheKey)) {
      return S.tracker.countsCache.get(cacheKey);
    }
    let total = 0;
    let green = 0;
    let yellow = 0;
    let changed = 0;
    if (!S.index || !S.index.counties) {
      return { total, green, yellow, changed };
    }
    const countyMap = county ? { [county]: S.index.counties[county] || {} } : S.index.counties;
    for (const [mk, munis] of Object.entries(countyMap)) {
      const muniMap = municipality ? { [municipality]: munis[municipality] } : munis;
      for (const [ov, entry] of Object.entries(muniMap)) {
        if (!entry || !entry.settlements) {
          continue;
        }
        for (const sett of Object.keys(entry.settlements)) {
          total += 1;
          const st = S.tracker.statuses[asulaKey(mk, ov, sett)] || 'default';
          if (st === 'green') {
            green += 1;
          } else if (st === 'yellow') {
            yellow += 1;
            if (pendingChangesFor(mk, ov, sett).total > 0) {
              changed += 1;
            }
          }
        }
      }
    }
    const res = { total, green, yellow, changed };
    S.tracker.countsCache.set(cacheKey, res);
    return res;
  }

  function filteredAreaLists(last) {
    if (!S.index || !S.index.counties) {
      return { counties: [], munis: [], setts: [] };
    }
    const filter = S.tracker.loaded ? (S.settings.areaFilter || 'all') : 'all';
    const counties = Object.keys(S.index.counties).filter(mk => {
      if (filter === 'all' || mk === last.county) {
        return true;
      }
      return Object.entries(S.index.counties[mk]).some(([ov, info]) =>
        Object.keys(info.settlements || {}).some(st => settlementMatchesFilter(mk, ov, st, filter))
      );
    });
    const rawMunis = last.county && S.index.counties[last.county] ? Object.keys(S.index.counties[last.county]) : [];
    const munis = rawMunis.filter(ov => {
      if (filter === 'all' || ov === last.municipality) {
        return true;
      }
      const info = S.index.counties[last.county][ov];
      return Object.keys(info.settlements || {}).some(st => settlementMatchesFilter(last.county, ov, st, filter));
    });
    const rawSetts = last.county && last.municipality && S.index.counties[last.county] && S.index.counties[last.county][last.municipality]
      ? Object.keys(S.index.counties[last.county][last.municipality].settlements)
      : [];
    const setts = rawSetts.filter(st => filter === 'all' || st === last.settlement || settlementMatchesFilter(last.county, last.municipality, st, filter));
    return { counties, munis, setts };
  }

  // Debounce storage writes because large municipality progress objects are big.
  let progressTimer = null;
  if (!S.settings.dataUrl && DEFAULT_SETTINGS.dataUrl) {
    S.settings.dataUrl = DEFAULT_SETTINGS.dataUrl;
  }
  function flushProgress() {
    clearTimeout(progressTimer);
    progressTimer = null;
    if (S.progressKey) {
      save(S.progressKey, S.progress);
    }
  }
  function pruneMissing(ids) {
    const drop = new Set(ids.map(String));
    if (!drop.size) {
      return;
    }
    let changed = false;
    for (const [k, list] of Object.entries(S.missing)) {
      const rest = list.filter(x => !drop.has(String(x)));
      if (rest.length !== list.length) {
        if (rest.length) {
          S.missing[k] = rest;
        } else {
          delete S.missing[k];
        }
        changed = true;
      }
    }
    if (changed) {
      save('missing', S.missing);
    }
  }
  function setProgress(id, status) {
    S.progress[id] = status;
    S.progressDirty = true;
    progressVersion++;
    if (status === 'done' || status === 'exists' || status === 'skipped') {
      pruneMissing([id]);
    }
    if (!progressTimer) {
      progressTimer = setTimeout(flushProgress, 2000);
    }
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('beforeunload', flushProgress);
  }

  /** Drops unconfirmed 'added' entries so they are re-checked on the live map. */
  function loadProgressKey(key) {
    flushProgress();
    S.progressKey = key;
    const stored = load(key, {});
    let unconfirmed = 0;
    for (const [id, st] of Object.entries(stored)) {
      if (st === 'added') {
        delete stored[id];
        unconfirmed++;
      }
    }
    S.progress = stored;
    save(key, S.progress);
    return unconfirmed;
  }

  function loadProgress(county, municipality) {
    return loadProgressKey(`progress:${county}|${municipality}`);
  }

  function maybePushSharedProgress() {
    if (S.progressDirty && S.queueMode === 'full' && S.activeArea && (S.settings.trackerPin || '').trim()) {
      return pushSharedProgress();
    }
    return Promise.resolve(null);
  }

  function onSaved(ev) {
    if (!ev || ev.success !== true) {
      render('Salvestamine ebaõnnestus – proovi uuesti. Salvestamata lisamised kontrollitakse järgmisel laadimisel uuesti.');
      return;
    }
    const confirmedIds = [];
    for (const [id, st] of Object.entries(S.progress)) {
      if (st === 'added') {
        S.progress[id] = 'done';
        confirmedIds.push(id);
      }
    }
    if (confirmedIds.length) {
      S.progressDirty = true;
      progressVersion++;
      pruneMissing(confirmedIds);
    }
    // WME reassigns temporary IDs on save: drop venue and unsaved-segment HN handles; switch saved-segment HNs to fetch lookup.
    for (const e of S.log) {
      if (e.created?.kind === 'venue') {
        e.created = null;
      } else if (e.created?.kind === 'hn') {
        if (!(e.created.segmentId > 0)) {
          e.created = null;
        } else {
          e.created.id = null;
        }
      }
    }
    if (S.progressKey) {
      save(S.progressKey, S.progress);
    }
    if (S.activeArea && S.queueMode === 'full') {
      saveProgressMeta(S.activeArea, S.sharedResetAt);
    }
    clearTimeout(editTimer);
    editTimer = null;
    ++unsavedSeq;
    S.unsaved = 0;
    render(confirmedIds.length ? `Salvestatud: ${confirmedIds.length} aadressi kinnitatud.` : undefined);
    runAsync(() => refreshUnsaved(true));
    void maybePushSharedProgress();
  }

  async function segmentNames(segmentId) {
    try {
      const a = await sdk.DataModel.Segments.getAddress({ segmentId });
      const names = [];
      if (a && a.street && a.street.name) {
        names.push(a.street.name);
      }
      for (const alt of (a && a.altStreets) || []) {
        if (alt.street && alt.street.name) {
          names.push(alt.street.name);
        }
      }
      return { names, city: a && a.city && a.city.name };
    } catch (_err) {
      return { names: [], city: null };
    }
  }

  async function nearestSegment(pt, radius, filter = null) {
    let best = null;
    for (const seg of await sdk.DataModel.Segments.getAll()) {
      if (!seg.geometry?.coordinates) {
        continue;
      }
      if (filter && !filter(seg)) {
        continue;
      }
      const near = nearestOnLine(seg.geometry.coordinates, pt);
      if (radius && near.dist > radius) {
        continue;
      }
      if (!best || near.dist < best.near.dist) {
        best = { seg, near };
      }
    }
    return best;
  }

  async function segmentsAround(p, radius) {
    const hits = [];
    for (const seg of await sdk.DataModel.Segments.getAll()) {
      if (!seg.geometry?.coordinates) {
        continue;
      }
      const near = nearestOnLine(seg.geometry.coordinates, p);
      if (radius && near.dist > radius) {
        continue;
      }
      hits.push({ seg, near });
    }
    const namesList = await Promise.all(hits.map(h => segmentNames(h.seg.id)));
    const out = hits.map((h, i) => ({ seg: h.seg, near: h.near, ...namesList[i] }));
    return out.sort((a, b) => a.near.dist - b.near.dist);
  }

  function normCounty(s) {
    return (s || '').normalize('NFC').toLowerCase().replace(/ maakond$/, '').replace(/maa$/, '').trim();
  }

  function settlementBegun(rec) {
    return S.queue.some(r => r.settlement === rec.settlement && r.county === rec.county
      && ['done', 'added', 'exists'].includes(S.progress[r.adr_id]));
  }

  function cityType(name) {
    const m = /\s+(küla|k\.?|alevik|ak\.?|alev|al\.?|linn)\s*(\(.*\))?$/i.exec((name || '').normalize('NFC').toLowerCase());
    if (!m) {
      return null;
    }
    const t = m[1].replace('.', '');
    return { k: 'küla', ak: 'alevik', al: 'alev' }[t] || t;
  }

  /** When a county has same-named settlements (Otepää linn/küla), plain Waze names stand for the largest one. */
  function plainNameType(rec) {
    const munis = S.index?.counties?.[rec.county];
    if (!munis) {
      return null;
    }
    const want = wantedCity(rec), types = new Set();
    let n = 0;
    for (const m of Object.values(munis)) {
      for (const name of Object.keys(m.settlements || {})) {
        if (normCity(name) === want) {
          n++;
          types.add(cityType(name));
        }
      }
    }
    if (n < 2) {
      return null;
    }
    return ['linn', 'alev', 'alevik', 'küla'].find(t => types.has(t)) || null;
  }

  function cityFits(rec, cityName) {
    if (normCity(cityName) !== wantedCity(rec)) {
      return false;
    }
    const rt = cityType(rec.settlement), ct = cityType(cityName);
    if (ct) {
      return !rt || ct === rt;
    }
    const top = plainNameType(rec);
    return !top || !rt || rt === top;
  }

  function cityNameFor(rec) {
    const s = rec.settlement || '';
    if (/ linnaosa$/.test(s)) {
      return (rec.municipality || '').replace(/ linn$/, '');
    }
    return s.replace(/ (küla|alevik|alev|linn)$/, '');
  }

  async function stateIdFor(rec) {
    try {
      const states = await sdk.DataModel.States.getAll();
      const st = states.find(x => x.name && normCounty(x.name) === normCounty(rec.county));
      return st ? st.id : null;
    } catch (_err) {
      return null;
    }
  }

  /** Remembers the Waze city name this settlement uses once an address is added or found. */
  async function rememberCity(rec, d) {
    if (!rec || !d) {
      return;
    }
    let name = d.city || d.existing?.cityName || null;
    if (!name && d.segmentId) {
      try {
        const a = await sdk.DataModel.Segments.getAddress({ segmentId: d.segmentId });
        name = a?.city?.name;
      } catch (_err) {
        // Segment not loaded.
      }
    }
    if (!name || !cityFits(rec, name)) {
      return;
    }
    const key = settlementKey(rec);
    if (S.cityMemo[key] === name) {
      return;
    }
    S.cityMemo[key] = name;
    save('cityMemo', S.cityMemo);
  }

  /** Fallback when WME has not loaded a matching city in the current viewport. */
  async function missingCity(rec, want, loadedCities) {
    const memo = S.cityMemo[settlementKey(rec)];
    const munis = S.index?.counties?.[rec.county];
    if (!munis && !memo) {
      return { error: `asulat „${rec.settlement}” pole Waze'is` };
    }
    let sameName = 0;
    for (const m of Object.values(munis || {})) {
      for (const name of Object.keys(m.settlements || {})) {
        if (normCity(name) === want) {
          sameName++;
        }
      }
    }
    const ambiguous = sameName > 1 && !memo;
    const stateId = await stateIdFor(rec);
    const any = (loadedCities || []).find(c => c.countryId != null);
    const cityObj = { stateId, countryId: any ? any.countryId : ESTONIA_COUNTRY_ID };
    if (memo) {
      return { name: memo, city: cityObj };
    }
    const top = plainNameType(rec), rt = cityType(rec.settlement);
    const name = top && rt && rt !== top ? rec.settlement : cityNameFor(rec);
    if (ambiguous) {
      return {
        name, city: cityObj, created: true,
        note: `linna „${name}” ei leitud, maakonnas on ${sameName} sama nimega asulat – kontrolli linna`,
      };
    }
    if (settlementBegun(rec)) {
      return { name, city: cityObj };
    }
    return { name, city: cityObj, created: true, note: `linna „${name}” ei leitud – lisatakse` };
  }

  async function findCity(rec, nearby) {
    const want = wantedCity(rec);
    if (!want) {
      return { error: 'aadressil pole asulat' };
    }
    const county = normCounty(rec.county);
    const allCities = await sdk.DataModel.Cities.getAll();
    const named = allCities.filter(c => c.name && cityFits(rec, c.name));
    let matches = named;
    if (county && named.length) {
      const stateIds = [...new Set(named.map(c => c.stateId).filter(id => id != null))];
      const stateMap = new Map();
      await Promise.all(stateIds.map(async stateId => {
        try {
          stateMap.set(stateId, await sdk.DataModel.States.getById({ stateId }));
        } catch (_err) {
          stateMap.set(stateId, null);
        }
      }));
      matches = named.filter(c => {
        if (c.stateId == null) {
          return true;
        }
        const st = stateMap.get(c.stateId);
        return !st || !st.name || normCounty(st.name) === county;
      });
    }
    if (!matches.length) {
      return missingCity(rec, want, allCities);
    }
    const memo = S.cityMemo[settlementKey(rec)];
    const remembered = memo && matches.find(c => c.name === memo);
    if (remembered) {
      return { name: remembered.name, city: remembered };
    }
    for (const s of nearby) {
      const hit = matches.find(c => c.name === s.city);
      if (hit) {
        return { name: hit.name, city: hit };
      }
    }
    if (matches.length === 1) {
      return { name: matches[0].name, city: matches[0] };
    }
    const p = [rec.lon, rec.lat];
    const byDistance = matches
      .filter(c => c.geometry?.coordinates)
      .map(c => ({ c, d: distance(p, c.geometry.coordinates) }))
      .sort((a, b) => a.d - b.d);
    const pick = byDistance.length ? byDistance[0].c : matches[0];
    return { name: pick.name, city: pick };
  }

  const isTaluName = (name, short) => normStreet(name) === normStreet(`${short} talu`);
  const normNum = h => (h || '').toLowerCase().replace(/\s+/g, '');

  // Natural features with the farm's name never count as the farm address; FARM venues do.
  const NATURE_CATEGORIES = new Set(['ISLAND', 'SEA_LAKE_POOL', 'RIVER_STREAM', 'FOREST_GROVE', 'CANAL',
    'SWAMP_MARSH', 'DAM', 'PARK', 'BEACH']);
  const isNature = v => (v.categories || []).some(c => NATURE_CATEGORIES.has(c));

  function streetAliases(want, segs) {
    const out = new Set([want]);
    for (const s of segs) {
      if (s.names.some(n => normStreet(n) === want)) {
        for (const n of s.names) {
          out.add(normStreet(n));
        }
      }
    }
    return out;
  }

  function adsHasAddress(street, house) {
    return Boolean(S.adsKeys && street && S.adsKeys.has(`${normStreet(street)}|${normNum(house)}`));
  }

  function baseNumber(h) {
    const m = /^([^/]+)\/.+$/.exec(h || '');
    return m ? m[1] : null;
  }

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
    const maxRadius = base ? Math.max(CFG.venueRadius, CFG.partRadius) : CFG.venueRadius;
    const candidates = [];
    for (const v of await sdk.DataModel.Venues.getAll()) {
      const c = geomPoint(v.geometry);
      if (!c) {
        continue;
      }
      const dist = distance(p, c);
      if (dist > maxRadius) {
        continue;
      }
      // For a street address only an RPP counts as the address: a shop or other business with
      // the same address (Coop Kõpu kauplus at Tipu 4) is not the address itself.
      if (rec.kind === 'street' && !v.isResidential) {
        continue;
      }
      if (rec.kind === 'place' && (dist > CFG.venueRadius || isNature(v))) {
        continue;
      }
      candidates.push({ v, c, dist });
    }
    const addresses = await Promise.all(candidates.map(async ({ v }) => {
      try {
        return await sdk.DataModel.Venues.getAddress({ venueId: v.id });
      } catch (_err) {
        return null;
      }
    }));
    for (let idx = 0; idx < candidates.length; idx++) {
      const { v, c, dist } = candidates[idx];
      const a = addresses[idx];
      // Point places (RPPs and venues) are moved onto the number, so editors can see where the
      // address is, also when a venue later becomes a house with a number. Area places stay.
      const hit = (exact, text) => ({ exact, text, kind: 'venue', id: v.id, dist, coords: c,
        canMove: v.geometry.type === 'Point', navigationPoints: v.navigationPoints || [],
        name: v.name || '', categories: v.categories || [], images: (v.images || []).length, lockRank: v.lockRank, links: (v.externalProviderIds || []).length, residential: !!v.isResidential,
        cityName: a && a.city && a.city.name, streetName: a && a.street && a.street.name });
      const street = a && a.street && a.street.name ? normStreet(a.street.name) : '';
      if (rec.kind === 'place') {
        if (normStreet(v.name) === normStreet(rec.short)) {
          return hit(true, `koht „${v.name}” on juba olemas`);
        }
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
        if (onStreet(street)) {
          return hit(true, `koht aadressiga ${rec.short} on juba olemas`);
        }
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
          const hnSeg = h.segmentId != null ? streetSegs.find(s => s.seg.id === h.segmentId)?.seg : null;
          let onStreetRoad = false;
          if (hnSeg) {
            onStreetRoad = STREET_ROAD_TYPES.has(hnSeg.roadType);
          } else {
            onStreetRoad = streetSegs.some(s => STREET_ROAD_TYPES.has(s.seg.roadType));
          }
          return { exact: true, text: `majanumber ${rec.house} on juba tänaval`, kind: 'hn', id: h.id, dist, canMove: false,
            onStreetRoad,
            coords: h.geometry && h.geometry.coordinates,
            stopPoint: h.fractionPoint && h.fractionPoint.coordinates };
        }
        const part = base && !covered && hns.find(x => coversPart(x.number, base));
        if (part) {
          covered = { exact: true, covered: true, kind: 'hn', id: part.id, dist: 0, canMove: false,
            text: `kuulub aadressi ${rec.street} ${base} alla (majanumber ${part.number} on olemas) – eraldi pole vaja` };
        }
      } catch (_err) {
        // No house numbers loaded for these segments.
      }
    }
    return covered || loose;
  }

  async function arrivalFor(pt) {
    const road = await nearestSegment(pt, CFG.nearRadius, isDrivableRoad);
    if (!road) {
      return null;
    }
    const { names } = await segmentNames(road.seg.id);
    return { entry: entryPoint(road.near, pt), road: names[0] || 'nimetu' };
  }

  async function canVenue(venueId, permission) {
    if (!sdk?.DataModel?.Venues?.hasPermissions) {
      return true;
    }
    try {
      return Boolean(await sdk.DataModel.Venues.hasPermissions({ venueId: String(venueId), permission }));
    } catch (_err) {
      return false;
    }
  }

  const lockLabel = () => `L${targetLockRank + 1}`;
  const lockWrong = found => found && found.kind === 'venue' && (found.lockRank || 0) !== targetLockRank;

  async function setLock(found) {
    if (lockWrong(found)) {
      await sdk.DataModel.Venues.updateVenue({ venueId: String(found.id), lockRank: targetLockRank });
    }
  }

  /** Compares an existing place against current standards; moves an existing arrival point only if fixing something else. */
  async function placeFixes(found, rec, nearby, nearest, p) {
    const fixes = [], fix = {};
    if (found.kind !== 'venue' || !found.canMove) {
      return { fixes, fix };
    }
    const named = !found.residential && rec.kind === 'place';
    const farmTalu = (found.categories || []).includes('FARM') && isTaluName(found.name, rec.short);
    if (named && !farmTalu && found.name !== rec.short) {
      fixes.push(`nimi „${found.name || ''}” → „${rec.short}”`);
      fix.name = rec.short;
    }
    if (lockWrong(found)) {
      fixes.push(`lukk ${lockLabel()}`);
      fix.lock = true;
    }
    // Arrival point is computed from the venue's real position, which may be across the road from ADS.
    const arrival = found.coords ? await arrivalFor(found.coords)
      : (nearest ? { entry: entryPoint(nearest.near, p), road: nearest.names[0] || 'nimetu' } : null);
    const entry = arrival && arrival.entry;
    const hadArrival = found.navigationPoints.length > 0;
    if (!hadArrival && entry) {
      fixes.push(`sissepääs teelt ${arrival.road}`);
      fix.entry = entry;
    }
    if (named && !found.links) {
      fixes.push('Google link');
      fix.google = true;
    }
    const city = await findCity(rec, nearby || []);
    const certain = !city.error && !city.note && !city.created;
    const cityWrong = certain ? found.cityName !== city.name : (!found.cityName && !city.error);
    const streetWrong = named && Boolean(found.streetName);
    if (cityWrong || streetWrong) {
      const parts = [];
      if (cityWrong) {
        parts.push(found.cityName ? `linn „${found.cityName}” → „${city.name}”` : `linn ${city.name}`);
      }
      if (streetWrong) {
        parts.push(`tänav „${found.streetName}” eemaldatakse`);
      }
      fixes.push(`aadress (${parts.join(', ')})`);
      fix.address = {
        city: cityWrong ? city : { name: found.cityName, city: null },
        streetName: named ? '' : (found.streetName || ''),
        houseNumber: named ? undefined : rec.house,
      };
    }
    if (hadArrival && entry && fixes.length) {
      const primary = found.navigationPoints.find(n => n.isPrimary) || found.navigationPoints[0];
      const at = primary?.point?.coordinates;
      if (!at || distance(at, entry) > CFG.navKeep) {
        fixes.push(`sissepääs teele ${arrival.road}`);
        fix.entry = entry;
      }
    }
    return { fixes, fix };
  }

  async function existingDecision(found, rec, p, nearest, nearby) {
    const shown = { existing: found, target: found.coords || null };
    if (!found.exact) {
      return { color: 'red', action: 'none', text: found.text, ...shown };
    }
    if (found.covered) {
      return { color: 'grey', action: 'none', text: found.text, status: 'exists', ...shown };
    }
    const canEditProps = found.kind === 'venue' && found.canMove && await canVenue(found.id, 'EDIT_PROPERTIES');
    const spot = placeSpot(p);
    const off = found.coords ? distance(spot, found.coords) : 0;
    if (S.settings.offerMoves && canEditProps && off > CFG.nudgeMin && found.dist <= CFG.nudgeMax
        && await canVenue(found.id, 'EDIT_GEOMETRY')) {
      const entry = nearest ? entryPoint(nearest.near, p) : null;
      const primary = found.navigationPoints.find(n => n.isPrimary) || found.navigationPoints[0];
      const navOk = !entry || (primary?.point && distance(primary.point.coordinates, entry) <= CFG.navKeep);
      return {
        color: 'yellow', action: 'move', existing: found, spot, newEntry: navOk ? null : entry,
        target: navOk ? null : entry,
        text: `${found.text}; nihuta ${off.toFixed(1)} m oma kohale`
          + (navOk ? ', sissepääs on korras' : `; uus sissepääs ${nearest.names[0] || 'nimetu'} tee äärde`)
          + (lockWrong(found) ? `, lukk ${lockLabel()}` : ''),
      };
    }
    if (canEditProps) {
      const { fixes, fix } = await placeFixes(found, rec, nearby, nearest, p);
      if (fixes.length) {
        return {
          color: 'green', action: 'tidy', existing: found, fix,
          target: fix.entry || found.coords || null,
          text: `${found.text}; korrasta: ${fixes.join(', ')}`,
        };
      }
    }
    return { color: 'grey', action: 'none', text: found.text, status: 'exists', ...shown };
  }

  async function evaluateDeleted(rec, p, nearby) {
    let ownNamed = [];
    let aliases = null;
    if (rec.kind === 'street') {
      const want = normStreet(rec.street);
      ownNamed = nearby.filter(s => s.names.some(n => normStreet(n) === want));
      const allSegs = ownNamed.length ? ownNamed : await segmentsAround(p, 0);
      aliases = streetAliases(want, allSegs);
    }
    const found = await findExisting(rec, p, ownNamed, aliases);
    if (!found || !found.exact || found.covered) {
      return {
        color: 'grey',
        action: 'none',
        status: 'exists',
        text: "ADS-ist kustutatud – Waze'is puudub",
      };
    }
    let desc = '';
    if (found.kind === 'hn') {
      desc = `majanumber ${rec.house} on Waze'is olemas`;
    } else if (found.residential) {
      desc = `RPP „${rec.short}” on Waze'is olemas`;
    } else {
      desc = `koht „${found.name || rec.short}” on Waze'is olemas`;
    }
    if (found.images) {
      desc += ` (${found.images} pilti)`;
    }
    if (found.kind === 'venue' && !(await canVenue(found.id, 'DELETE'))) {
      return {
        color: 'red',
        action: 'none',
        existing: found,
        target: found.coords || null,
        text: `ADS-ist kustutatud – ${desc} (kustutamiseks puudub õigus)`,
      };
    }
    return {
      color: 'red',
      action: 'delete',
      existing: found,
      target: found.coords || null,
      text: `ADS-ist kustutatud – ${desc}`,
    };
  }

  async function evaluate(rec, opts = {}) {
    const d = await evaluateBase(rec, opts);
    // Renamed records never auto-add silently so the editor can check or update the old Waze item.
    if (rec._change === 'renamed' && d && d.color === 'green') {
      const note = rec._oldShort ? `ümber nimetatud (${rec._oldShort} ➔ ${rec.short}): ` : 'ümber nimetatud: ';
      return { ...d, color: 'yellow', text: note + d.text };
    }
    return d;
  }

  async function decideStreetPlacement(rec, p, nearby, roads, nearest, own, allSegs, { asRpp, force }) {
    const want = normStreet(rec.street);
    const carries = s => s.names.some(n => normStreet(n) === want);
    const ownNearest = own[0] || null;
    if (!asRpp && ownNearest && (!nearest || ownNearest.near.dist <= nearest.near.dist + CFG.sameRoadSlack)) {
      const ownDist = Math.round(ownNearest.near.dist);
      if (ownNearest.near.dist > CFG.hnMaxDist) {
        const city = await findCity(rec, nearby);
        if (city.error) {
          return { color: 'red', action: 'none', text: city.error };
        }
        return {
          color: 'yellow', action: 'rpp', city: city.name, cityObj: city.city, streetName: ownNearest.names[0],
          entry: entryPoint(ownNearest.near, p), target: ownNearest.near.point,
          hnAlt: { segmentId: ownNearest.seg.id, street: ownNearest.names[0], dist: ownDist },
          text: `RPP: tänav ${ownNearest.names[0]} on ${ownDist} m kaugusel – kas lisada juurdesõidutee?`
            + (city.note ? `; ${city.note}` : ''),
        };
      }
      // Prefer a nearby segment of this street carrying the address's settlement city.
      const fits = x => Boolean(x.city && cityFits(rec, x.city));
      let seg = ownNearest;
      if (!fits(seg)) {
        const alt = own.find(x => fits(x) && x.near.dist <= ownNearest.near.dist + 15 && x.near.dist <= CFG.hnMaxDist);
        if (alt) {
          seg = alt;
        }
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
    const anywhere = ownNearest || (await allSegs()).find(carries);
    if (!anywhere && !force) {
      return { color: 'held', action: 'held', text: `tänavat „${rec.street}” pole Waze'is – nimeta segment` };
    }
    const city = await findCity(rec, nearby);
    if (city.error) {
      return { color: 'red', action: 'none', text: city.error };
    }
    if (!nearest && !force) {
      return { color: 'red', action: 'none', text: 'lähedal pole sõidetavat teed', noRoad: true };
    }
    const streetName = anywhere ? anywhere.names[0] : (rec.street || '').replace(/ tn$/, '');
    const rppAuto = !force && anywhere && nearest && nearest.near.dist <= CFG.venueAutoMax && !city.note;
    return {
      color: rppAuto ? 'green' : 'yellow', action: 'rpp', city: city.name, cityObj: city.city, streetName,
      entry: nearest ? entryPoint(nearest.near, p) : null, target: nearest ? nearest.near.point : null,
      hnAlt: anywhere ? { segmentId: anywhere.seg.id, street: streetName, dist: Math.round(anywhere.near.dist) } : null,
      text: (asRpp ? `RPP tänavale ${streetName} (majanumbri asemel)`
        : nearest ? `RPP: lähim tee on ${nearest.names[0] || 'nimetu'} (${Math.round(nearest.near.dist)} m), mitte ${rec.street}`
        : `RPP tänavale ${streetName}, teed pole lähedal`)
        + (nearest && nearest.near.dist > CFG.venueAutoMax ? ' – tee on kaugel, kas lisada juurdesõidutee?' : '')
        + (city.note ? `; ${city.note}` : ''),
    };
  }

  async function evaluateBase(rec, opts = {}) {
    const asRpp = Boolean(opts.asRpp);
    const force = Boolean(opts.force) || asRpp;
    const p = [rec.lon, rec.lat];
    const nearby = await segmentsAround(p, CFG.nearRadius);
    if (rec._change === 'deleted') {
      return evaluateDeleted(rec, p, nearby);
    }
    const roads = nearby.filter(nearRoad);
    const nearest = roads[0] || null;

    if (rec.kind === 'street') {
      const want = normStreet(rec.street);
      const carries = s => s.names.some(n => normStreet(n) === want);
      // Any named segment (including non-drivable types like Runway/Taxiway) can hold existing house numbers.
      const ownNamed = nearby.filter(carries);
      const own = ownNamed.filter(s => STREET_ROAD_TYPES.has(s.seg.roadType));
      let wide = null;
      const allSegs = () => wide || (wide = segmentsAround(p, 0));
      if (opts.asHn) {
        const seg = own[0] || (await allSegs()).find(carries);
        if (!seg) {
          return { color: 'held', action: 'held', text: `tänavat „${rec.street}” pole Waze'is – nimeta segment` };
        }
        return {
          color: 'green', action: 'hn', segmentId: seg.seg.id, target: seg.near.point,
          text: `majanumber ${rec.house} tänavale ${seg.names[0]} (${Math.round(seg.near.dist)} m, RPP asemel)`,
        };
      }
      let found = null;
      if (!force) {
        const aliases = streetAliases(want, ownNamed.length ? nearby : await allSegs());
        found = await findExisting(rec, p, ownNamed, aliases);
      }
      if (found && !found.exact && found.kind === 'venue' && await canVenue(found.id, 'EDIT_PROPERTIES')) {
        const named = own[0] || (await allSegs()).find(carries);
        if (named) {
          const city = await findCity(rec, nearby);
          if (!city.error) {
            const streetName = named.names[0];
            return {
              color: 'yellow', action: 'fixStreet', existing: found, streetName, city: city.name, cityObj: city.city,
              text: `numbriga ${rec.house} koht on ${Math.round(found.dist)} m kaugusel tänaval „${found.street || 'puudub'}”;`
                + ` ADS-is on tänav „${rec.street}” – paranda tänav` + (lockWrong(found) ? `, lukk ${lockLabel()}` : ''),
            };
          }
        }
      }
      if (found && found.exact && found.kind === 'hn' && !found.covered && found.onStreetRoad) {
        const would = await decideStreetPlacement(rec, p, nearby, roads, nearest, own, allSegs, { asRpp: false, force: true });
        if (would.action === 'rpp') {
          return {
            ...would, color: 'yellow', action: 'hnToRpp', existing: found, hnAlt: null,
            target: found.coords || would.target,
            text: `majanumber ${rec.house} on tänaval, kuid ${would.text.replace(/^RPP: /, '')} – muuda RPP-ks`,
          };
        }
      }
      if (found && found.exact && found.kind === 'venue' && found.residential && !found.covered) {
        const would = await decideStreetPlacement(rec, p, nearby, roads, nearest, own, allSegs, { asRpp: false, force: true });
        if (would.action === 'hn' && found.images) {
          const dec = await existingDecision(found, rec, p, nearest, nearby);
          return { ...dec, text: `${dec.text}; majanumbriks ei muudeta, sest RPP-l on ${found.images} pilti` };
        }
        if (would.action === 'hn' && await canVenue(found.id, 'DELETE')) {
          return {
            ...would, color: 'yellow', action: 'rppToHn', existing: found,
            text: `RPP aadressiga ${rec.short} on olemas, kuid ${would.text} – muuda majanumbriks`,
          };
        }
      }
      if (found) {
        return existingDecision(found, rec, p, nearest, nearby);
      }
      return decideStreetPlacement(rec, p, nearby, roads, nearest, own, allSegs, { asRpp, force });
    }

    const found = force ? null : await findExisting(rec, p, []);
    if (found) {
      return existingDecision(found, rec, p, nearest, nearby);
    }
    const city = await findCity(rec, nearby);
    if (city.error) {
      return { color: 'red', action: 'none', text: city.error };
    }
    const roadDist = nearest ? Math.round(nearest.near.dist) : null;
    const auto = nearest && nearest.near.dist <= CFG.venueAutoMax && !city.note;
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
    if (S.mismatches.some(m => m.adr_id === rec.adr_id)) {
      return;
    }
    S.mismatches.push({ adr_id: rec.adr_id, address: rec.full, ads: rec.street, waze: [...new Set(wazeNames)].slice(0, 3) });
    if (S.mismatches.length > 300) {
      S.mismatches.splice(0, S.mismatches.length - 300);
    }
    save('mismatches', S.mismatches);
  }

  function holdForStreet(rec) {
    const key = `${rec.settlement}|${rec.street}`;
    const list = S.missing[key] || [];
    if (!list.includes(rec.adr_id)) {
      list.push(rec.adr_id);
    }
    S.missing[key] = list;
    save('missing', S.missing);
  }

  /** Builds raw addressData with stateId and countryId, which WME requires alongside cityName. */
  async function placeAddress(d, extra, rec) {
    let c = d.cityObj || {};
    let stateId = c.stateId ?? null;
    let countryId = c.countryId ?? null;
    if (stateId == null && rec) {
      stateId = await stateIdFor(rec);
    }
    let cities = null;
    if ((stateId == null || countryId == null) && d.city) {
      try {
        cities = await sdk.DataModel.Cities.getAll();
      } catch (_err) {
        cities = [];
      }
      const loaded = cities.find(x => x.name === d.city && (x.stateId == null || stateId == null || x.stateId === stateId));
      if (loaded) {
        stateId = stateId ?? loaded.stateId;
        countryId = countryId ?? loaded.countryId;
      }
    }
    if (stateId == null) {
      try {
        const st = await sdk.DataModel.States.getTopState();
        stateId = st?.id ?? null;
      } catch (_err) {
        // Top state unavailable.
      }
    }
    if (countryId == null) {
      if (!cities) {
        try {
          cities = await sdk.DataModel.Cities.getAll();
        } catch (_err) {
          cities = [];
        }
      }
      countryId = cities.find(x => x.countryId != null)?.countryId ?? ESTONIA_COUNTRY_ID;
    }
    const a = { cityName: d.city, ...extra, countryId };
    if (stateId != null) {
      a.stateId = stateId;
    }
    return a;
  }

  /** Adds a house number, returns its local WME ID from data-model events, and optionally moves its stop point. */
  async function addHouseNumberWithId(args, at = null) {
    let off = null;
    let timer = null;
    let resolveId = null;
    const waitForId = new Promise(resolve => { resolveId = resolve; });
    try {
      off = sdk.Events.on({ eventName: 'wme-data-model-objects-added', eventHandler: e => {
        if (e && e.dataModelName === 'segmentHouseNumbers' && e.objectIds && e.objectIds.length) {
          resolveId(String(e.objectIds[e.objectIds.length - 1]));
        }
      } });
    } catch (_err) {
      off = null;
    }
    try {
      await sdk.DataModel.HouseNumbers.addHouseNumber(args);
      if (!off) {
        return null;
      }
      const newId = await Promise.race([
        waitForId,
        new Promise(resolve => { timer = setTimeout(() => resolve(null), at ? 1500 : 300); }),
      ]);
      if (!newId) {
        if (at) {
          console.warn(SCRIPT_NAME, 'stop point not kept: new house number not seen');
        }
        return null;
      }
      if (at) {
        try {
          await sdk.DataModel.HouseNumbers.moveHouseNumberFractionPoint({
            houseNumberId: newId,
            fractionPoint: pointGeom(at),
          });
        } catch (e) {
          console.warn(SCRIPT_NAME, 'stop point not kept', e);
        }
      }
      return newId;
    } finally {
      clearTimeout(timer);
      if (off) {
        off();
      }
    }
  }

  async function setArrival(venueId, point) {
    await sdk.DataModel.Venues.replaceNavigationPoints({
      venueId,
      navigationPoints: [{ point: pointGeom(point), isEntry: true, isExit: true, isPrimary: true, name: '' }],
    });
  }

  async function createVenueWithRollback(category, spot, setup) {
    const venueId = String(await sdk.DataModel.Venues.addVenue({ category, geometry: pointGeom(spot) }));
    try {
      await setup(venueId);
      return venueId;
    } catch (e) {
      try {
        await sdk.DataModel.Venues.deleteVenue({ venueId });
      } catch (_e2) {
        // Venue already removed.
      }
      throw e;
    }
  }

  async function apply(rec, d, opts = {}) {
    const p = [rec.lon, rec.lat];
    if (d.action === 'rppToHn') {
      const nav = (d.existing.navigationPoints || []).find(n => n.isPrimary) || (d.existing.navigationPoints || [])[0];
      const at = nav?.point?.coordinates;
      const road = at ? await nearestSegment(at, 20) : null;
      const roadNames = road ? (await segmentNames(road.seg.id)).names : [];
      const keep = road && roadNames.some(n => normStreet(n) === normStreet(rec.street)) ? road.near.point : null;
      await addHouseNumberWithId({ number: rec.house, point: pointGeom(placeSpot(p)), segmentId: d.segmentId }, keep);
      await sdk.DataModel.Venues.deleteVenue({ venueId: String(d.existing.id) });
      return null;
    }
    if (d.action === 'tidy') {
      const venueId = String(d.existing.id);
      const changes = {};
      if (d.fix.name) {
        changes.name = d.fix.name;
      }
      if (d.fix.lock) {
        changes.lockRank = targetLockRank;
      }
      if (Object.keys(changes).length) {
        await sdk.DataModel.Venues.updateVenue({ venueId, ...changes });
      }
      if (d.fix.entry) {
        await setArrival(venueId, d.fix.entry);
      }
      if (d.fix.address) {
        const f = d.fix.address;
        const extra = { streetName: f.streetName };
        if (f.houseNumber) {
          extra.houseNumber = f.houseNumber;
        }
        const addressData = await placeAddress({ city: f.city.name, cityObj: f.city.city }, extra, rec);
        await sdk.DataModel.Venues.updateAddress({ venueId, addressData });
      }
      return venueId;
    }
    if (d.action === 'hnToRpp') {
      const sp = d.existing.stopPoint;
      const nearestRoad = await nearestSegment(p, CFG.nearRadius, isDrivableRoad);
      const nearestNames = nearestRoad ? (await segmentNames(nearestRoad.seg.id)).names : [];
      const ownIsNearest = nearestNames.some(n => normStreet(n) === normStreet(rec.street));
      const road = sp && ownIsNearest ? await nearestSegment(sp, 20) : null;
      if (road) {
        d = { ...d, entry: entryPoint(road.near, placeSpot(p)) };
      }
      const venueId = await apply(rec, { ...d, action: 'rpp' }, opts);
      try {
        await sdk.DataModel.HouseNumbers.deleteHouseNumber({ houseNumberId: String(d.existing.id) });
      } catch (e) {
        try {
          await sdk.DataModel.Venues.deleteVenue({ venueId });
        } catch (_e2) {
          // Ignore rollback failure.
        }
        throw e;
      }
      return venueId;
    }
    if (opts.asHouseNumber && d.hnAlt) {
      return addHouseNumberWithId({ number: rec.house, point: pointGeom(placeSpot(p)), segmentId: d.hnAlt.segmentId });
    }
    if (d.action === 'fixStreet') {
      const venueId = String(d.existing.id);
      const addressData = await placeAddress(d, { streetName: d.streetName, houseNumber: rec.house }, rec);
      await sdk.DataModel.Venues.updateAddress({ venueId, addressData });
      await setLock(d.existing);
      await sdk.Editing.setSelection({ selection: { ids: [venueId], objectType: 'venue' } });
      return null;
    }
    if (d.action === 'move') {
      const e = d.existing;
      const venueId = String(e.id);
      await sdk.DataModel.Venues.updateVenue({ venueId, geometry: pointGeom(d.spot) });
      if (d.newEntry) {
        await setArrival(venueId, d.newEntry);
      }
      await setLock(e);
      await sdk.Editing.setSelection({ selection: { ids: [venueId], objectType: 'venue' } });
      return null;
    }
    if (d.action === 'hn') {
      return addHouseNumberWithId({ number: rec.house, point: pointGeom(placeSpot(p)), segmentId: d.segmentId });
    }
    if (d.action === 'rpp' || d.action === 'venue') {
      const venueId = await createVenueWithRollback(
        d.action === 'rpp' ? 'RESIDENTIAL' : 'OTHER',
        placeSpot(p),
        async id => {
          if (d.action === 'rpp') {
            const addressData = await placeAddress(d, { streetName: d.streetName, houseNumber: rec.house }, rec);
            await sdk.DataModel.Venues.updateAddress({ venueId: id, addressData });
            if (targetLockRank > 0) {
              await sdk.DataModel.Venues.updateVenue({ venueId: id, lockRank: targetLockRank });
            }
          } else {
            await sdk.DataModel.Venues.updateVenue({ venueId: id, name: rec.short, lockRank: targetLockRank });
            const addressData = await placeAddress(d, { streetName: '' }, rec);
            await sdk.DataModel.Venues.updateAddress({ venueId: id, addressData });
          }
          if (d.entry) {
            await setArrival(id, d.entry);
          }
        }
      );
      if (!opts.auto && d.action !== 'venue') {
        await sdk.Editing.setSelection({ selection: { ids: [venueId], objectType: 'venue' } });
      }
      return venueId;
    }
    return null;
  }

  // WME SDK cannot write externalProviderIds, so Google linking uses WME's autocomplete UI and Google Places.
  const TRANSIT_TYPES = new Set(['transit_station', 'bus_station', 'train_station', 'subway_station', 'light_rail_station']);
  const LINK_MAX_DIST = 300;     // m
  const COPY_DIST = 50;          // m: same-named Google results this close together are one place

  async function waitFor(fn, ms = 4000, step = 150) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try {
        const v = fn();
        if (v) {
          return v;
        }
      } catch (_err) {
        // Element not mounted yet.
      }
      await sleep(step);
    }
    return null;
  }

  function chooseGoogleMatch(candidates) {
    const transit = candidates.filter(c => (c.types || []).some(t => TRANSIT_TYPES.has(t)) && c.dist != null && c.dist <= LINK_MAX_DIST);
    const fit = candidates.filter(c => !(c.types || []).some(t => TRANSIT_TYPES.has(t)) && c.dist != null && c.dist <= LINK_MAX_DIST)
      .sort((a, b) => a.dist - b.dist);
    if (!candidates.length) {
      return { pick: null, transit, reason: 'sama nimega Google kohta ei leitud' };
    }
    if (!fit.length) {
      return { pick: null, transit, reason: transit.length ? 'leiti ainult bussipeatus' : `sama nimega koht on üle ${LINK_MAX_DIST} m kaugusel` };
    }
    const apart = (a, b) => (a.at && b.at ? distance(a.at, b.at) : Infinity);
    const rivals = fit.slice(1).filter(c => apart(c, fit[0]) > COPY_DIST && c.dist <= 2 * fit[0].dist + 20);
    if (fit[0].dist > 10 && rivals.length) {
      return { pick: null, transit, reason: 'mitu sama nimega kohta lähestikku' };
    }
    const also = fit.slice(1).filter(c => apart(c, fit[0]) <= COPY_DIST);
    return { pick: fit[0], also, transit, reason: '' };
  }

  function googleDetails(placeId) {
    const g = pageWindow.google?.maps?.places;
    if (!g) {
      return Promise.resolve(null);
    }
    const svc = new g.PlacesService(document.createElement('div'));
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), 8000);
      try {
        svc.getDetails({ placeId, fields: ['types', 'geometry', 'plus_code'] }, (place, status) => {
          clearTimeout(timer);
          resolve(status === 'OK' ? place : null);
        });
      } catch (_err) {
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  function noteLinkReview(rec, m) {
    if (!rec || (m.pick && !m.transit.length)) {
      return;
    }
    S.linkReview = S.linkReview.filter(e => e.adr_id !== rec.adr_id);
    S.linkReview.push({
      adr_id: rec.adr_id, short: rec.short, settlement: rec.settlement, lon: rec.lon, lat: rec.lat,
      text: linkText(m), linked: Boolean(m.pick),
    });
    if (S.linkReview.length > 300) {
      S.linkReview.splice(0, S.linkReview.length - 300);
    }
    save('linkReview', S.linkReview);
  }

  function linkText(m) {
    const t = m.transit.map(c => `bussipeatus (${Math.round(c.dist)} m)`);
    const also = t.length ? `; lähedal ka ${t.join(', ')}` : '';
    const copies = m.alsoLinked ? ` + ${m.alsoLinked} sama koha koopia` : '';
    if (m.pick) {
      return `Google link valitud (${Math.round(m.pick.dist)} m)${copies}${also}`;
    }
    return `Google link jäi valimata: ${m.reason}${also}`;
  }

  /** Fast path for externalProviderIDs via WME internals; returns null to fall back to UI clicks if unavailable. */
  async function linkDirect(venueId, placeIds) {
    try {
      const W = pageWindow.W, req = pageWindow.require;
      if (!W || !req) {
        return null;
      }
      const UpdateObject = req('Waze/Action/UpdateObject');
      const venue = W.model.venues.getObjectById(venueId);
      if (!UpdateObject || !venue) {
        return null;
      }
      const sample = (venue.attributes.externalProviderIDs || [])[0]
        || (Object.values(W.model.venues.objects).find(v => (v.attributes.externalProviderIDs || []).length) || { attributes: {} })
          .attributes.externalProviderIDs?.[0];
      if (!sample) {
        return null;
      }
      const Link = sample.constructor;
      const have = venue.attributes.externalProviderIDs || [];
      const idOf = l => (l.attributes ? l.attributes.uuid : l.uuid);
      const add = [...new Set(placeIds)].filter(id => id && !have.some(l => idOf(l) === id)).map(id => new Link({ uuid: id }));
      if (!add.length) {
        return 0;
      }
      W.model.actionManager.add(new UpdateObject(venue, { externalProviderIDs: [...have, ...add] }));
      const now = ((await sdk.DataModel.Venues.getById({ venueId })) || {}).externalProviderIds || [];
      return add.filter(l => now.includes(idOf(l))).length;
    } catch (e) {
      console.warn(SCRIPT_NAME, 'direct Google link failed', e);
      return null;
    }
  }

  async function queryGoogleBox(query, reuseOpen = false) {
    let auto = reuseOpen ? document.querySelector('.external-providers-control wz-autocomplete') : null;
    if (!auto) {
      const addButton = await waitFor(() =>
        document.querySelector('.external-providers-control wz-button.external-provider-add-new')
        || document.querySelector('#venue-edit-general .external-providers-control wz-button'));
      if (!addButton) {
        return null;
      }
      addButton.click();
      auto = await waitFor(() => document.querySelector('.external-providers-control wz-autocomplete'), 2000);
    }
    const field = auto && await waitFor(() => auto.shadowRoot.querySelector('#text-input').shadowRoot.querySelector('input'), 2000);
    if (!field) {
      return null;
    }
    field.focus();
    field.value = query;
    field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    const items = await waitFor(() => {
      const list = [...auto.shadowRoot.querySelectorAll('wz-menu-item')];
      return list.length ? list : null;
    }, 5000) || [];
    return { field, items };
  }

  async function linkGoogle(venueId, name, p, leaveOpen, rec) {
    try {
      await sdk.Editing.setSelection({ selection: { ids: [String(venueId)], objectType: 'venue' } });
      const box = await queryGoogleBox(name, false);
      if (!box) {
        return null;
      }
      const { field, items } = box;
      const want = normStreet(name);
      const same = items.filter(e => normStreet((e.getAttribute('title') || '').split(',')[0]) === want).slice(0, 4);
      const candidates = await Promise.all(same.map(async e => {
        const id = e.getAttribute('item-id');
        const d = await googleDetails(id);
        const loc = d?.geometry?.location;
        return {
          id, el: e, types: d?.types || [],
          dist: loc ? distance(p, [loc.lng(), loc.lat()]) : null,
          at: loc ? [loc.lng(), loc.lat()] : null,
          place: ((e.getAttribute('title') || '').split(',')[1] || '').trim(),
        };
      }));
      const m = chooseGoogleMatch(candidates);
      if (m.pick) {
        const direct = await linkDirect(venueId, [m.pick.id, ...(m.also || []).map(c => c.id)]);
        if (direct !== null) {
          m.alsoLinked = Math.max(0, direct - 1);
          field.value = '';
          field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        } else {
          m.pick.el.click();
          await sleep(500);
          m.alsoLinked = 0;
          for (const c of m.also || []) {
            if (await linkGoogleTo(venueId, name, c, false)) {
              m.alsoLinked++;
            }
          }
        }
      } else if (!leaveOpen) {
        field.value = '';
        field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      } else {
        // WME clears the autocomplete input on blur, so re-apply the name to leave suggestions open.
        field.focus();
        field.value = name;
        field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      }
      noteLinkReview(rec, m);
      return { text: linkText(m), match: m };
    } catch (e) {
      console.warn(SCRIPT_NAME, 'Google link failed', e);
      return null;
    }
  }

  function plusCode([lon, lat]) {
    const A = '23456789CFGHJMPQRVWX';
    let la = Math.min(Math.max(lat, -90), 90 - 1e-10) + 90, lo = (((lon + 180) % 360) + 360) % 360;
    let code = '', res = 20;
    for (let i = 0; i < 5; i++) {
      const a = Math.floor(la / res), b = Math.floor(lo / res);
      code += A[a] + A[b];
      la -= a * res;
      lo -= b * res;
      res /= 20;
      if (i === 3) {
        code += '+';
      }
    }
    return code;
  }

  /** Links a venue to a specific Google stop; falls back to name + plus code when name search hides a namesake. */
  async function linkGoogleTo(venueId, searchName, stop, transitOnly = true) {
    try {
      const count = async () => (((await sdk.DataModel.Venues.getById({ venueId })) || {}).externalProviderIds || []).length;
      const before = await count();
      await sdk.Editing.setSelection({ selection: { ids: [String(venueId)], objectType: 'venue' } });
      const d = await googleDetails(stop.id);
      const pc = d?.plus_code;
      const queries = [searchName];
      if (pc && pc.compound_code) {
        queries.push(`${searchName} ${pc.compound_code}`);
      } else if (stop.place) {
        queries.push(`${searchName} ${plusCode(stop.at).slice(4)} ${stop.place}`);
      }
      for (const query of queries) {
        const box = await queryGoogleBox(query, true);
        if (!box) {
          return false;
        }
        const { field, items } = box;
        let item = items.find(e => e.getAttribute('item-id') === stop.id);
        if (!item) {
          for (const e of items.slice(0, 4)) {
            const x = await googleDetails(e.getAttribute('item-id'));
            const loc = x?.geometry?.location;
            const isTransit = (x?.types || []).some(t => TRANSIT_TYPES.has(t));
            if (loc && isTransit === transitOnly && distance(stop.at, [loc.lng(), loc.lat()]) <= 10) {
              item = e;
              break;
            }
          }
        }
        if (item) {
          item.click();
          await sleep(1000);
          return (await count()) > before;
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

  async function besideRoad(pt, towards, dist) {
    const road = await nearestSegment(pt, CFG.nearRadius, isDrivableRoad);
    if (!road?.near.point) {
      return pt;
    }
    const P = projector(pt[0], pt[1]);
    const pts = road.seg.geometry.coordinates.map(c => P.to(c));
    const a = pts[road.near.i], b = pts[road.near.i + 1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const dx = (b[0] - a[0]) / len, dy = (b[1] - a[1]) / len;
    const q = road.near.xy, t = P.to(towards);
    const side = dx * (t[1] - q[1]) - dy * (t[0] - q[0]) >= 0 ? 1 : -1;
    return P.from([q[0] + side * -dy * dist, q[1] + side * dx * dist]);
  }

  function sameNamedStops(name, p) {
    const g = pageWindow.google?.maps?.places;
    if (!g) {
      return Promise.resolve(null);
    }
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), 8000);
      try {
        const svc = new g.PlacesService(document.createElement('div'));
        svc.nearbySearch(
          { location: new pageWindow.google.maps.LatLng(p[1], p[0]), radius: LINK_MAX_DIST, keyword: name, type: 'transit_station' },
          (res, status) => {
            clearTimeout(timer);
            if (status !== 'OK' && status !== 'ZERO_RESULTS') {
              resolve(null);
              return;
            }
            resolve((res || []).filter(x => normStreet(x.name) === normStreet(name) && x.geometry?.location).map(x => {
              const at = [x.geometry.location.lng(), x.geometry.location.lat()];
              return { id: x.place_id, at, dist: distance(p, at) };
            }));
          }
        );
      } catch (_err) {
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  async function addBusStop(rec, m) {
    const stops = ((m && m.transit) || []).filter(c => c.at);
    const more = await sameNamedStops(rec.short, [rec.lon, rec.lat]);
    for (const c of more || []) {
      if (!stops.some(x => x.id === c.id || distance(x.at, c.at) < 2)) {
        stops.push(c);
      }
    }
    if (!stops.length) {
      return null;
    }
    const pt = [stops.reduce((a, c) => a + c.at[0], 0) / stops.length, stops.reduce((a, c) => a + c.at[1], 0) / stops.length];
    const name = `${rec.short} bussipeatus`;
    const there = (await sdk.DataModel.Venues.getAll()).find(v => {
      const c = geomPoint(v.geometry);
      return c && distance(pt, c) <= 300 && (v.categories || []).includes('BUS_STATION')
        && normStreet(v.name).startsWith(normStreet(rec.short));
    });
    if (there) {
      return `bussipeatus „${there.name}” on juba olemas`;
    }
    if (!S.settings.busStops) {
      S.pauseAfter = { lon: pt[0], lat: pt[1], venueId: null, text: `Lähedal on Google'i bussipeatus „${rec.short}”, Waze'is seda pole – lisa see.` };
      return `lähedal on bussipeatus „${rec.short}”, Waze'is pole`;
    }
    const nearbyStopSegs = await segmentsAround(pt, CFG.nearRadius);
    const city = await findCity(rec, nearbyStopSegs);
    const spot = await besideRoad(pt, [rec.lon, rec.lat], CFG.busStopOffset);
    let arrival = null;
    const venueId = await createVenueWithRollback('BUS_STATION', spot, async id => {
      await sdk.DataModel.Venues.updateVenue({ venueId: id, name, lockRank: targetLockRank });
      arrival = await arrivalFor(spot);
      if (arrival) {
        await setArrival(id, arrival.entry);
      }
      if (!city.error) {
        const addressData = await placeAddress({ city: city.name, cityObj: city.city }, { streetName: '' }, rec);
        await sdk.DataModel.Venues.updateAddress({ venueId: id, addressData });
      }
    });
    let linked = await linkDirect(venueId, stops.map(st => st.id));
    if (linked === null) {
      linked = 0;
      for (const st of stops.slice().sort((a, b) => a.dist - b.dist)) {
        if (await linkGoogleTo(venueId, rec.short, st)) {
          linked++;
        }
      }
    }
    await sdk.Editing.setSelection({ selection: { ids: [venueId], objectType: 'venue' } });
    const links = linked === stops.length ? `${linked} Google linki` : `Google linke ${linked}/${stops.length}`;
    S.pauseAfter = { lon: spot[0], lat: spot[1], venueId, text: `Lisatud „${name}” (${links}) – kontrolli.` };
    logEvent({ adr_id: `${rec.adr_id}-bus`, short: name, lon: spot[0], lat: spot[1] }, 'green',
      `bussipeatus talu „${rec.short}” kõrval (${links})` + (arrival ? '' : ', sissepääsuta – teed ei leitud'),
      { kind: 'venue', id: String(venueId) });
    return `lisatud „${name}” (${links})`;
  }

  const LAYER = 'ee-aadressid';
  const LOG_LAYER = 'ee-aadressid-logi';
  const LOG_MAX = 60;

  const layerState = new Map();

  function writeLayer(layerName, features) {
    let st = layerState.get(layerName);
    if (!st) {
      st = { chain: Promise.resolve(), gen: 0 };
      layerState.set(layerName, st);
    }
    const gen = ++st.gen;
    st.chain = st.chain.then(async () => {
      if (gen !== st.gen || !sdk || !sdk.Map) {
        return;
      }
      try {
        await sdk.Map.removeAllFeaturesFromLayer({ layerName });
        if (gen !== st.gen) {
          return;
        }
        if (features.length) {
          await sdk.Map.addFeaturesToLayer({ layerName, features });
        }
      } catch (_err) {
        // Overlays are a visual helper only.
      }
    });
    return st.chain;
  }

  /**
   * Remembers what happened to an address, with the reason, so nothing the script does on its own
   * goes unexplained: shown in "Ajalugu" and as a small dot on the map.
   */
  function logEvent(rec, color, text, created = null) {
    S.log = S.log.filter(e => e.adr_id !== rec.adr_id);
    S.log.push({ adr_id: rec.adr_id, short: rec.short, lon: rec.lon, lat: rec.lat, color, text, created, progressKey: S.progressKey });
    if (S.log.length > LOG_MAX) {
      S.log.shift();
    }
    void drawLog();
  }

  /** Log entry for a decision the script made without you. */
  function logDecision(rec, d) {
    if (d.action === 'held') {
      return logEvent(rec, 'held', `ootel: ${d.text}`);
    }
    if (d.status === 'exists') {
      return logEvent(rec, 'grey', `vahele: ${d.text}`);
    }
    return logEvent(rec, d.color === 'red' ? 'red' : 'grey', `vahele: ${d.text}`);
  }

  function drawLog() {
    const features = S.log.map(e => ({
      id: `l${e.adr_id}`,
      type: 'Feature',
      geometry: pointGeom([e.lon, e.lat]),
      properties: { color: COLORS[e.color] || COLORS.grey },
    }));
    return writeLayer(LOG_LAYER, features);
  }

  async function initLayer() {
    try {
      await Promise.all([
        sdk.Map.addLayer({
          layerName: LAYER,
          styleContext: {
            color: ({ feature }) => (feature && feature.properties && feature.properties.color) || COLORS.grey,
            radius: ({ feature }) => (feature && feature.properties && feature.properties.role === 'target') ? 5 : 9,
          },
          styleRules: [{
            style: {
              pointRadius: '${radius}', fillColor: '${color}', fillOpacity: 0.35,
              strokeColor: '${color}', strokeWidth: 3, pointerEvents: 'none',
            },
          }],
        }),
        sdk.Map.addLayer({
          layerName: LOG_LAYER,
          styleContext: { color: ({ feature }) => (feature && feature.properties && feature.properties.color) || COLORS.grey },
          styleRules: [{ style: { pointRadius: 4, fillColor: '${color}', fillOpacity: 0.9, strokeColor: '#ffffff', strokeWidth: 1, pointerEvents: 'none' } }],
        }),
      ]);
    } catch (e) {
      console.warn(SCRIPT_NAME, 'layer', e);
    }
  }

  function clearCurrentLayer() {
    return writeLayer(LAYER, []);
  }

  function drawCurrent(rec, d) {
    const color = COLORS[d ? d.color : 'grey'] || COLORS.grey;
    const features = [{
      id: `a${rec.adr_id}`,
      type: 'Feature',
      geometry: pointGeom([rec.lon, rec.lat]),
      properties: { color, role: 'address' },
    }];
    if (d && d.target) {
      features.push({
        id: `t${rec.adr_id}`,
        type: 'Feature',
        geometry: pointGeom(d.target),
        properties: { color, role: 'target' },
      });
    }
    return writeLayer(LAYER, features);
  }

  // WME fires map-data-loaded before segments/venues finish arriving; wait for both to go quiet.
  let lastDataArrival = 0;
  let dataEvents = false;

  function noteDataArrival(ev) {
    if (!ev || ev.dataModelName === 'segments' || ev.dataModelName === 'venues') {
      lastDataArrival = Date.now();
    }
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

  function dataQuiet(quiet, deadline) {
    return new Promise(resolve => {
      const check = () => {
        const wait = Math.min(lastDataArrival + quiet, deadline) - Date.now();
        if (wait <= 0) {
          resolve();
        } else {
          setTimeout(check, wait);
        }
      };
      check();
    });
  }

  async function settle() {
    if (dataEvents) {
      await dataQuiet(CFG.dataQuiet, Date.now() + CFG.dataWait);
    }
  }

  async function centreDistance(rec) {
    const c = await sdk.Map.getMapCenter();
    return distance([c.lon, c.lat], [rec.lon, rec.lat]);
  }

  async function moveTo(rec, force = false) {
    if (!force && await inView(rec)) {
      await settle();
      return;
    }
    const deadline = Date.now() + CFG.dataWait;
    let off = null;
    let timer = null;
    const loaded = new Promise(resolve => {
      try {
        off = sdk.Events.on({ eventName: 'wme-map-data-loaded', eventHandler: () => resolve() });
      } catch (_err) {
        off = null;
      }
      if (!off) {
        resolve();
        return;
      }
      timer = setTimeout(resolve, CFG.dataWait);
    });
    try {
      await sdk.Map.setMapCenter({ lonLat: { lon: rec.lon, lat: rec.lat }, zoomLevel: CFG.zoom });
      await loaded;
    } finally {
      clearTimeout(timer);
      if (off) {
        off();
      }
    }
    noteDataArrival(null);
    if (dataEvents) {
      await dataQuiet(CFG.dataQuiet, deadline);
    } else {
      await sleep(1000);
    }
  }

  function pointInExtent(rec, extent) {
    const [left, bottom, right, top] = extent;
    const P = projector(rec.lon, rec.lat);
    const [x1, y1] = P.to([left, bottom]);
    const [x2, y2] = P.to([right, top]);
    const m = CFG.viewMargin;
    return x1 <= -m && x2 >= m && y1 <= -m && y2 >= m;
  }

  async function getViewExtent() {
    try {
      const [zoom, extent] = await Promise.all([sdk.Map.getZoomLevel(), sdk.Map.getMapExtent()]);
      if (zoom < CFG.zoom || !Array.isArray(extent) || extent.length < 4) {
        return null;
      }
      return extent;
    } catch (_err) {
      return null;
    }
  }

  async function inView(rec) {
    const extent = await getViewExtent();
    return extent ? pointInExtent(rec, extent) : false;
  }

  const ACTIONS = new Set(['hn', 'rpp', 'venue', 'move', 'fixStreet', 'hnToRpp', 'rppToHn', 'tidy']);

  function pending(rec) {
    return !S.progress[rec.adr_id];
  }

  async function show(index, { move = true } = {}) {
    if (index < 0 || index >= S.queue.length) {
      S.current = null;
      void clearCurrentLayer();
      render('Järjekord on läbi.');
      return null;
    }
    S.pos = index;
    const rec = S.queue[index];
    const cur = { rec, decision: null, applied: false };
    S.current = cur;
    render('Kontrollin…');
    if (move) {
      await moveTo(rec);
    }
    if (S.current !== cur) {
      return null;
    }
    let d = await evaluate(rec);
    if (S.current !== cur) {
      return null;
    }
    if (move && d.color !== 'green') {
      const dist = await centreDistance(rec);
      if (S.current !== cur) {
        return null;
      }
      if (dist > CFG.recheckCentered) {
        await moveTo(rec, true);
        if (S.current !== cur) {
          return null;
        }
        d = await evaluate(rec);
        if (S.current !== cur) {
          return null;
        }
      }
    }
    if (move && d.noRoad) {
      await sleep(1500);
      await settle();
      if (S.current !== cur) {
        return null;
      }
      d = await evaluate(rec);
    }
    if (S.current !== cur) {
      return null;
    }
    cur.decision = d;
    if (d.status === 'exists') {
      setProgress(rec.adr_id, 'exists');
      await rememberCity(rec, d);
      if (S.current !== cur) {
        return null;
      }
    }
    if (d.action === 'held') {
      holdForStreet(rec);
    }
    void drawCurrent(rec, d);
    render('');
    return d;
  }

  function nextIndex(from) {
    for (let i = from + 1; i < S.queue.length; i++) {
      if (pending(S.queue[i])) {
        return i;
      }
    }
    return -1;
  }

  let refreshGen = 0;

  async function refreshCurrent() {
    const cur = S.current;
    if (!cur || cur.applied || !cur.decision) {
      return false;
    }
    const gen = ++refreshGen;
    const before = cur.decision;
    const fresh = await evaluate(cur.rec);
    if (gen !== refreshGen || S.current !== cur || cur.applied) {
      return false;
    }
    cur.decision = fresh;
    if (fresh.status === 'exists') {
      setProgress(cur.rec.adr_id, 'exists');
    }
    void drawCurrent(cur.rec, fresh);
    const changed = before.action !== fresh.action || before.text !== fresh.text;
    if (changed) {
      render('Kaart muutus – ettepanek uuendatud.');
    }
    return changed;
  }

  async function runEdit(fn, errPrefix = 'Viga') {
    if (S.running || editBusy) {
      return null;
    }
    let followUp = null;
    editBusy = true;
    clearTimeout(editTimer);
    editTimer = null;
    render();
    try {
      followUp = await fn();
    } catch (e) {
      render(`${errPrefix}: ${e.message || e}`);
    } finally {
      clearTimeout(editTimer);
      editTimer = null;
      editBusy = false;
      if (!followUp) {
        render();
      }
    }
    if (followUp === 'auto') {
      return runAuto();
    }
    if (followUp === 'next') {
      return show(nextIndex(S.pos));
    }
    return null;
  }

  async function go() {
    if (S.running || editBusy) {
      return null;
    }
    const cur = S.current;
    const done = !cur || cur.applied || !cur.decision || !ACTIONS.has(cur.decision.action);
    if (done) {
      return S.settings.mode === 'auto' ? runAuto() : show(nextIndex(S.pos));
    }
    return runEdit(async () => {
      if (await refreshCurrent() || S.current !== cur) {
        return null;
      }
      const d = cur.decision;
      if (!d || cur.applied || !ACTIONS.has(d.action)) {
        return 'next';
      }
      const pKey = S.progressKey;
      const { text, created } = await applyAndLink(cur.rec, d, false);
      cur.applied = true;
      if (S.progressKey === pKey) {
        setProgress(cur.rec.adr_id, 'added');
      }
      logEvent(cur.rec, 'green', text, created);
      await refreshUnsaved(false);
      if (S.current !== cur) {
        return null;
      }
      if (await pauseForCheck()) {
        return null;
      }
      if (d.action === 'hn') {
        render('Majanumber lisatud.');
        return (S.settings.mode === 'auto' && S.settings.autoStopGreen && d.color === 'green') ? 'auto' : 'next';
      }
      if (d.action === 'move') {
        render('Nihutatud – kontrolli ja vajuta Järgmine.');
        return null;
      }
      if (d.action === 'fixStreet') {
        render('Tänav parandatud – kontrolli ja vajuta Järgmine.');
        return null;
      }
      if (S.settings.mode === 'auto' && S.settings.autoStopGreen && d.color === 'green') {
        render(d.action === 'tidy' ? 'Korrastatud.' : 'Lisatud.');
        return 'auto';
      }
      if (d.action === 'tidy') {
        render('Korrastatud.');
        return 'next';
      }
      render('Lisatud – kontrolli ja vajuta Järgmine.');
      return null;
    });
  }

  async function applyAndLink(rec, d, auto) {
    const id = await apply(rec, d, { auto });
    await rememberCity(rec, d);
    let created = null;
    if ((d.action === 'venue' || d.action === 'rpp') && id) {
      created = { kind: 'venue', id: String(id) };
    } else if (d.action === 'hn') {
      created = { kind: 'hn', id: id ? String(id) : null, segmentId: d.segmentId, number: rec.house };
    }
    const needsLink = (d.action === 'venue') || (d.action === 'tidy' && d.fix.google);
    if (!needsLink || !id) {
      return { text: d.text, created };
    }
    const linked = await linkGoogle(id, rec.short, [rec.lon, rec.lat], !auto, rec);
    let bus = null;
    try {
      bus = await addBusStop(rec, linked ? linked.match : null);
    } catch (e) {
      bus = `bussipeatust ei saanud lisada: ${e.message || e}`;
      S.pauseAfter = { lon: rec.lon, lat: rec.lat, venueId: null, text: `Lähedal on bussipeatus „${rec.short}”, aga selle lisamine ebaõnnestus – lisa käsitsi.` };
    }
    if (auto && !S.pauseAfter) {
      try {
        await sdk.Editing.clearSelection();
      } catch (_err) {
        // Ignore clear-selection failure.
      }
    }
    return { text: [d.text, linked ? linked.text : null, bus].filter(Boolean).join('; '), created };
  }

  async function forceAdd() {
    const cur = S.current;
    if (!cur || cur.applied) {
      return null;
    }
    return runEdit(async () => {
      const fresh = await evaluate(cur.rec, { force: true });
      if (S.current !== cur || cur.applied) {
        return null;
      }
      if (!ACTIONS.has(fresh.action)) {
        render(`Ei saa lisada: ${fresh.text}`);
        return null;
      }
      cur.decision = fresh;
      void drawCurrent(cur.rec, fresh);
      const pKey = S.progressKey;
      const { text, created } = await applyAndLink(cur.rec, fresh, false);
      cur.applied = true;
      if (S.progressKey === pKey) {
        setProgress(cur.rec.adr_id, 'added');
      }
      logEvent(cur.rec, 'green', `lisatud käsitsi: ${text}`, created);
      await refreshUnsaved(false);
      if (S.current !== cur) {
        return null;
      }
      if (await pauseForCheck()) {
        return null;
      }
      render('Lisatud – kontrolli ja vajuta Järgmine.');
      return null;
    });
  }

  function hnSwitch(cur) {
    const d = cur && cur.decision;
    if (!d || cur.applied || cur.rec.kind !== 'street' || cur.rec._change === 'deleted' || d.action === 'rppToHn') {
      return null;
    }
    const e = d.existing;
    return e && e.kind === 'venue' && e.residential && !e.covered ? 'convert' : null;
  }

  async function convertRppToHn() {
    const cur = S.current;
    if (!hnSwitch(cur)) {
      return null;
    }
    return runEdit(async () => {
      await refreshCurrent();
      if (S.current !== cur || !hnSwitch(cur)) {
        return null;
      }
      const existing = cur.decision.existing;
      if (existing.images) {
        render(`Ei muudeta: RPP-l on ${existing.images} pilti, need kaoksid.`);
        return null;
      }
      if (!(await canVenue(existing.id, 'DELETE'))) {
        render('Koha kustutamiseks puudub õigus.');
        return null;
      }
      const hn = await evaluate(cur.rec, { asHn: true });
      if (S.current !== cur || cur.applied) {
        return null;
      }
      if (hn.action !== 'hn') {
        render(`Majanumbrit ei saa lisada: ${hn.text}`);
        return null;
      }
      const d = { ...hn, action: 'rppToHn', existing };
      const pKey = S.progressKey;
      await apply(cur.rec, d);
      cur.applied = true;
      cur.decision = d;
      if (S.progressKey === pKey) {
        setProgress(cur.rec.adr_id, 'added');
      }
      logEvent(cur.rec, 'green', `RPP muudetud majanumbriks: ${hn.text}`);
      await refreshUnsaved(false);
      if (S.current !== cur) {
        return null;
      }
      void drawCurrent(cur.rec, d);
      render('RPP asendatud majanumbriga – kontrolli.');
      return null;
    });
  }

  async function addAsHouseNumber() {
    const cur = S.current;
    if (hnSwitch(cur)) {
      return convertRppToHn();
    }
    if (!cur || cur.applied || !cur.decision?.hnAlt) {
      return null;
    }
    return runEdit(async () => {
      await refreshCurrent();
      if (S.current !== cur || cur.applied || !cur.decision?.hnAlt) {
        return null;
      }
      const d = cur.decision;
      const pKey = S.progressKey;
      const hnId = await apply(cur.rec, d, { asHouseNumber: true });
      cur.applied = true;
      if (S.progressKey === pKey) {
        setProgress(cur.rec.adr_id, 'added');
      }
      logEvent(cur.rec, 'green', `majanumber tänavale ${d.hnAlt.street} (RPP asemel)`,
        { kind: 'hn', id: hnId ? String(hnId) : null, segmentId: d.hnAlt.segmentId, number: cur.rec.house });
      await refreshUnsaved(false);
      if (S.current !== cur) {
        return null;
      }
      render(`Majanumber lisatud tänavale ${d.hnAlt.street}.`);
      return S.settings.mode === 'auto' ? 'auto' : 'next';
    });
  }

  function rppSwitch(cur) {
    const d = cur && cur.decision;
    if (!d || cur.applied || cur.rec.kind !== 'street' || cur.rec._change === 'deleted') {
      return null;
    }
    if (d.action === 'hn') {
      return 'new';
    }
    if (d.action !== 'hnToRpp' && d.existing && d.existing.kind === 'hn' && !d.existing.covered) {
      return 'convert';
    }
    return null;
  }

  async function addAsRpp() {
    const cur = S.current;
    if (!rppSwitch(cur)) {
      return null;
    }
    return runEdit(async () => {
      await refreshCurrent();
      const how = S.current === cur ? rppSwitch(cur) : null;
      if (!how) {
        return null;
      }
      const rpp = await evaluate(cur.rec, { asRpp: true });
      if (S.current !== cur || cur.applied) {
        return null;
      }
      if (rpp.action !== 'rpp') {
        render(`RPP-d ei saa lisada: ${rpp.text}`);
        return null;
      }
      const d = how === 'convert' ? { ...rpp, action: 'hnToRpp', existing: cur.decision.existing } : rpp;
      const pKey = S.progressKey;
      const venueId = await apply(cur.rec, d);
      await rememberCity(cur.rec, rpp);
      cur.applied = true;
      cur.decision = d;
      if (S.progressKey === pKey) {
        setProgress(cur.rec.adr_id, 'added');
      }
      const created = how === 'new' && venueId ? { kind: 'venue', id: String(venueId) } : null;
      logEvent(cur.rec, 'green', how === 'convert' ? `majanumber muudetud RPP-ks: ${rpp.text}` : rpp.text, created);
      await refreshUnsaved(false);
      if (S.current !== cur) {
        return null;
      }
      void drawCurrent(cur.rec, d);
      if (how === 'convert') {
        render('Majanumber asendatud RPP-ga – kontrolli.');
        return null;
      }
      render('RPP lisatud majanumbri asemel.');
      return S.settings.mode === 'auto' ? 'auto' : 'next';
    });
  }

  function skipStreet() {
    if (S.running || editBusy) {
      return null;
    }
    const cur = S.current;
    if (!cur || cur.rec.kind !== 'street') {
      return null;
    }
    const same = r => r.kind === 'street' && r.street === cur.rec.street && r.settlement === cur.rec.settlement;
    let n = 0;
    for (const r of S.queue) {
      if (same(r) && pending(r)) {
        setProgress(r.adr_id, 'skipped');
        n++;
      }
    }
    logEvent(cur.rec, 'grey', `tänav ${cur.rec.street} jäeti vahele (${n} aadressi)`);
    render(`${cur.rec.street}: ${n} aadressi jäeti vahele.`);
    if (S.settings.mode === 'auto') {
      return runAuto();
    }
    return show(nextIndex(S.pos));
  }

  async function deleteExisting() {
    const cur = S.current;
    const d = cur && cur.decision;
    if (!cur || cur.applied || !d || d.action !== 'delete' || !d.existing) {
      return null;
    }
    return runEdit(async () => {
      await refreshCurrent();
      if (S.current !== cur || cur.applied || cur.decision?.action !== 'delete' || !cur.decision.existing) {
        return null;
      }
      const e = cur.decision.existing;
      if (e.kind === 'venue' && e.images) {
        const ok = typeof window !== 'undefined' && window.confirm
          ? window.confirm(`Kohal „${e.name || cur.rec.short}” on ${e.images} pilti. Kas kustutad selle ikkagi Waze'ist?`)
          : true;
        if (!ok) {
          return null;
        }
      }
      const pKey = S.progressKey;
      if (e.kind === 'hn') {
        await sdk.DataModel.HouseNumbers.deleteHouseNumber({ houseNumberId: String(e.id) });
      } else {
        await sdk.DataModel.Venues.deleteVenue({ venueId: String(e.id) });
      }
      cur.applied = true;
      if (S.progressKey === pKey) {
        setProgress(cur.rec.adr_id, 'added');
      }
      logEvent(cur.rec, 'green', "kustutatud Waze'ist (ADS-ist eemaldatud)");
      await refreshUnsaved(false);
      if (S.current !== cur) {
        return null;
      }
      render("Kustutatud Waze'ist.");
      return S.settings.mode === 'auto' ? 'auto' : 'next';
    }, 'Kustutamine ebaõnnestus');
  }

  async function selectExisting() {
    const e = S.current?.decision?.existing;
    if (!e) {
      return;
    }
    if (e.coords) {
      await sdk.Map.setMapCenter({ lonLat: { lon: e.coords[0], lat: e.coords[1] }, zoomLevel: CFG.zoom });
    }
    if (e.kind === 'venue') {
      try {
        await sdk.Editing.setSelection({ selection: { ids: [String(e.id)], objectType: 'venue' } });
      } catch (err) {
        render(`Ei saanud valida: ${err.message || err}`);
      }
    } else {
      render('Majanumber on kaardil märgitud ringiga.');
    }
  }

  async function pauseForCheck() {
    const b = S.pauseAfter;
    if (!b) {
      return false;
    }
    S.pauseAfter = null;
    try {
      await sdk.Map.setMapCenter({ lonLat: { lon: b.lon, lat: b.lat }, zoomLevel: CFG.zoom });
    } catch (_err) {
      // Ignore map move failure.
    }
    if (b.venueId) {
      try {
        await sdk.Editing.setSelection({ selection: { ids: [String(b.venueId)], objectType: 'venue' } });
      } catch (_err) {
        // Ignore selection failure.
      }
    }
    render(`🚌 ${b.text} ` + (S.settings.mode === 'auto' ? 'Siis vajuta Jätka või Järgmine – töö jätkub.' : 'Siis vajuta Järgmine.'));
    return true;
  }

  async function jumpToCurrent() {
    const cur = S.current;
    if (!cur) {
      return;
    }
    await sdk.Map.setMapCenter({ lonLat: { lon: cur.rec.lon, lat: cur.rec.lat }, zoomLevel: CFG.zoom });
    void drawCurrent(cur.rec, cur.decision);
  }

  function skip() {
    if (S.running || editBusy || !S.current) {
      return null;
    }
    setProgress(S.current.rec.adr_id, 'skipped');
    logEvent(S.current.rec, 'grey', 'jäetud vahele');
    return show(nextIndex(S.pos));
  }

  function prevBackIndex() {
    for (let i = S.pos - 1; i >= 0; i--) {
      const st = S.progress[S.queue[i].adr_id];
      if (st !== 'done' && st !== 'added') {
        return i;
      }
    }
    return -1;
  }

  function back() {
    if (S.running || editBusy) {
      return null;
    }
    const i = prevBackIndex();
    return i >= 0 ? show(i) : null;
  }

  function deleteLoggedObject(adrId) {
    return runEdit(async () => {
      const entry = S.log.find(e => String(e.adr_id) === String(adrId));
      if (!entry?.created) {
        return null;
      }
      if (entry.created.kind === 'venue') {
        let venue = await sdk.DataModel.Venues.getById({ venueId: entry.created.id });
        if (!venue) {
          await moveTo(entry, true);
          if (!entry.created) {
            render('Koht salvestati – kustuta see kaardilt käsitsi.');
            return null;
          }
          venue = await sdk.DataModel.Venues.getById({ venueId: entry.created.id });
        }
        if (!venue) {
          render('Kohta ei leitud kaardilt (võib olla juba kustutatud).');
          return null;
        }
        if (!(await canVenue(entry.created.id, 'DELETE'))) {
          render('Koha kustutamiseks puudub õigus.');
          return null;
        }
        await sdk.DataModel.Venues.deleteVenue({ venueId: entry.created.id });
      } else {
        const spot = placeSpot([entry.lon, entry.lat]);
        const findNearestHn = async () => {
          try {
            const hns = await sdk.DataModel.HouseNumbers.fetchHouseNumbers({ segmentIds: [entry.created.segmentId] });
            const matches = (hns || []).filter(x => normNum(x.number) === normNum(entry.created.number));
            if (!matches.length) {
              return null;
            }
            return matches.reduce((best, cur) => {
              const bestDist = best.geometry?.coordinates ? distance(spot, best.geometry.coordinates) : Infinity;
              const curDist = cur.geometry?.coordinates ? distance(spot, cur.geometry.coordinates) : Infinity;
              return curDist < bestDist ? cur : best;
            });
          } catch (_err) {
            return null;
          }
        };

        let deleted = false;
        if (entry.created.id) {
          try {
            await sdk.DataModel.HouseNumbers.deleteHouseNumber({ houseNumberId: entry.created.id });
            deleted = true;
          } catch (_err) {
            await moveTo(entry, true);
            if (!entry.created) {
              render('Majanumber salvestati uuele segmendile – kustuta see kaardilt käsitsi.');
              return null;
            }
            if (entry.created.id) {
              await sdk.DataModel.HouseNumbers.deleteHouseNumber({ houseNumberId: entry.created.id });
              deleted = true;
            }
          }
        }
        if (!deleted) {
          let hn = await findNearestHn();
          if (!hn) {
            await moveTo(entry, true);
            if (!entry.created) {
              render('Majanumbrit ei leitud kaardilt (võib olla juba kustutatud).');
              return null;
            }
            hn = await findNearestHn();
          }
          if (!hn) {
            render('Majanumbrit ei leitud kaardilt (võib olla juba kustutatud).');
            return null;
          }
          try {
            await sdk.DataModel.HouseNumbers.deleteHouseNumber({ houseNumberId: String(hn.id) });
          } catch (_err) {
            await moveTo(entry, true);
            if (!entry.created) {
              render('Majanumbrit ei leitud kaardilt (võib olla juba kustutatud).');
              return null;
            }
            const freshHn = await findNearestHn();
            if (!freshHn) {
              render('Majanumbrit ei leitud kaardilt (võib olla juba kustutatud).');
              return null;
            }
            await sdk.DataModel.HouseNumbers.deleteHouseNumber({ houseNumberId: String(freshHn.id) });
          }
        }
      }

      S.log = S.log.filter(e => e !== entry);
      void drawLog();
      if (S.linkReview.some(e => String(e.adr_id) === String(entry.adr_id))) {
        S.linkReview = S.linkReview.filter(e => String(e.adr_id) !== String(entry.adr_id));
        save('linkReview', S.linkReview);
      }
      if (!entry.progressKey || entry.progressKey === S.progressKey) {
        if (S.progress[entry.adr_id] !== undefined) {
          delete S.progress[entry.adr_id];
          if (S.progressKey) {
            save(S.progressKey, S.progress);
          }
          S.progressDirty = true;
          progressVersion++;
        }
      } else {
        const stored = load(entry.progressKey, {});
        if (stored[entry.adr_id] !== undefined) {
          delete stored[entry.adr_id];
          save(entry.progressKey, stored);
        }
      }
      if (S.current && String(S.current.rec.adr_id) === String(entry.adr_id)) {
        S.current.applied = false;
        await refreshCurrent();
      }
      await refreshUnsaved(false);
      render(`Kustutatud Waze'ist: ${entry.short}.`);
      return null;
    }, 'Kustutamine ebaõnnestus');
  }

  async function saveLimitReached() {
    return (await refreshUnsaved(false)) >= CFG.saveEvery;
  }

  async function acceptGreenInView() {
    if (S.running || editBusy) {
      return;
    }
    S.running = true;
    S.stop = false;
    const startKey = S.progressKey;
    let added = 0;
    let limitHit = false;
    let paused = false;
    let failedMsg = '';
    render('Lisan rohelisi vaates – Esc peatab.');
    try {
      await settle();
      if (!S.stop && S.progressKey === startKey) {
        const extent = await getViewExtent();
        const candidates = extent ? S.queue.filter(r => pending(r) && pointInExtent(r, extent)) : [];
        for (const rec of candidates) {
          if (S.stop || S.progressKey !== startKey) {
            break;
          }
          if (!pending(rec)) {
            continue;
          }
          if (await saveLimitReached()) {
            limitHit = true;
            render('Salvesta enne jätkamist (100 muudatust).');
            break;
          }
          const d = await evaluate(rec);
          if (S.stop || S.progressKey !== startKey) {
            break;
          }
          if (d.status === 'exists') {
            setProgress(rec.adr_id, 'exists');
            if (S.current && S.current.rec.adr_id === rec.adr_id) {
              S.current.decision = d;
            }
            await rememberCity(rec, d);
            logDecision(rec, d);
            continue;
          }
          if (d.action === 'held') {
            holdForStreet(rec);
            logDecision(rec, d);
            continue;
          }
          if (d.color !== 'green') {
            logEvent(rec, d.color, `jäi sulle: ${d.text}`);
            continue;
          }
          try {
            const { text, created } = await applyAndLink(rec, d, true);
            if (S.progressKey === startKey) {
              setProgress(rec.adr_id, 'added');
            }
            if (S.current && S.current.rec.adr_id === rec.adr_id) {
              S.current.applied = true;
            }
            logEvent(rec, 'green', text, created);
            added++;
          } catch (e) {
            logEvent(rec, 'red', `viga: ${e.message || e}`);
            console.warn(SCRIPT_NAME, e);
          }
          if (S.pauseAfter) {
            paused = true;
            break;
          }
        }
        await refreshUnsaved(false);
      }
    } catch (e) {
      failedMsg = `Peatatud vea tõttu: ${e.message || e}`;
    } finally {
      S.running = false;
    }
    if (paused) {
      await pauseForCheck();
    } else if (failedMsg) {
      render(failedMsg);
    } else if (limitHit) {
      render();
    } else if (S.stop) {
      render(`Peatatud. Vaates lisati või nihutati ${added}.`);
    } else {
      render(`Vaates lisati või nihutati ${added}.`);
    }
  }

  async function nextArea() {
    if (S.running || editBusy) {
      return null;
    }
    const extent = await getViewExtent();
    for (let i = 0; i < S.queue.length; i++) {
      const rec = S.queue[i];
      if (pending(rec) && (!extent || !pointInExtent(rec, extent))) {
        return show(i);
      }
    }
    render('Rohkem alasid pole.');
    return null;
  }

  /** Picks the next street in view alphabetically (always starting from its first open address) or next in queue. */
  async function nextAutoIndex(open) {
    const key = r => (r.kind === 'street' ? `s|${r.street}` : `p|${r.adr_id}`);
    const cur = S.current && S.current.rec;
    if (cur && cur.kind === 'street') {
      const k = key(cur);
      const same = S.queue.findIndex(r => open(r) && key(r) === k);
      if (same >= 0) {
        return same;
      }
    }
    const extent = await getViewExtent();
    let i = extent ? S.queue.findIndex(r => open(r) && pointInExtent(r, extent)) : -1;
    if (i < 0) {
      i = S.queue.findIndex(open);
    }
    if (i < 0) {
      return -1;
    }
    const k = key(S.queue[i]);
    return S.queue.findIndex(r => open(r) && key(r) === k);
  }

  async function runAuto() {
    if (S.running || editBusy) {
      return;
    }
    S.running = true;
    S.stop = false;
    const seen = new Set();
    const open = r => pending(r) && !seen.has(r.adr_id);
    render('Automaatrežiim töötab – Esc peatab.');
    try {
      while (!S.stop) {
        if (await saveLimitReached()) {
          render('Peatatud: salvesta (100 muudatust).');
          break;
        }
        if (S.stop) {
          break;
        }
        const i = await nextAutoIndex(open);
        if (S.stop) {
          break;
        }
        if (i < 0) {
          S.current = null;
          void clearCurrentLayer();
          render('Järjekord on läbi – kõik aadressid on üle vaadatud.');
          break;
        }
        seen.add(S.queue[i].adr_id);
        const startKey = S.progressKey;
        const d = await show(i);
        const cur = S.current;
        if (S.stop || !d || !cur || S.progressKey !== startKey) {
          break;
        }
        if (d.action === 'held') {
          logEvent(cur.rec, 'held', `peatus: ${d.text}`);
          render('Peatatud: tänavat pole Waze\'is – nimeta segment, „Jäta tänav vahele“ või „Jäta vahele“.');
          break;
        }
        if (d.action === 'none') {
          logDecision(cur.rec, d);
          continue;
        }
        if (d.color !== 'green') {
          logEvent(cur.rec, d.color, `peatus: ${d.text}`);
          render('Peatatud: see aadress vajab sind.');
          break;
        }
        if (S.settings.autoStopGreen) {
          render('Peatatud: vaata üle ja vajuta Lisa – töö jätkub ise.');
          break;
        }
        const { text, created } = await applyAndLink(cur.rec, d, true);
        cur.applied = true;
        if (S.progressKey !== startKey) {
          break;
        }
        setProgress(cur.rec.adr_id, 'added');
        logEvent(cur.rec, 'green', text, created);
        await refreshUnsaved(false);
        if (S.pauseAfter) {
          await pauseForCheck();
          break;
        }
        if (S.stop || S.current !== cur) {
          break;
        }
        render();
        await sleep(CFG.autoPause);
      }
    } catch (e) {
      render(`Peatatud vea tõttu: ${e.message || e}`);
    } finally {
      await refreshUnsaved(false);
      S.running = false;
      render();
    }
  }

  function dataUrl(path) {
    const base = (S.settings.dataUrl || '').replace(/\/?$/, '/');
    return base + path;
  }

  function requestJson(url, opts = {}) {
    const method = opts.method || 'GET';
    const baseHeaders = method === 'GET' ? { 'Cache-Control': 'no-cache' } : {};
    const headers = Object.assign(baseHeaders, opts.headers || {});
    if (typeof GM_xmlhttpRequest === 'undefined') {
      return fetch(url, { method, headers, body: opts.body, cache: 'no-cache' }).then(r => {
        if (!r.ok) {
          throw new Error(`${r.status} ${url}`);
        }
        return r.json();
      });
    }
    return new Promise((resolve, reject) => {
      const isAppsScript = /^https:\/\/script\.google(?:usercontent)?\.com\//.test(url);
      GM_xmlhttpRequest({
        method,
        url,
        headers,
        data: opts.body,
        anonymous: isAppsScript,
        timeout: opts.timeout || 60000,
        onload: r => {
          if (r.status < 200 || r.status >= 300) {
            reject(new Error(`${r.status} ${url}`));
            return;
          }
          try {
            resolve(JSON.parse(r.responseText));
          } catch (e) {
            reject(e);
          }
        },
        onerror: () => reject(new Error(`võrguviga: ${url}`)),
        ontimeout: () => reject(new Error(`aegus: ${url}`)),
      });
    });
  }

  function postTracker(body) {
    const trackerUrl = (S.settings.trackerUrl || DEFAULT_TRACKER_URL).trim();
    const pin = (S.settings.trackerPin || '').trim();
    if (!trackerUrl || !pin) {
      return null;
    }
    return requestJson(trackerUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(Object.assign({}, body, { pin })),
      timeout: 30000,
    });
  }

  /** WME's content-security policy blocks page requests to GitHub, so data comes
   *  through Tampermonkey's own request function. */
  function fetchJson(path) {
    return requestJson(dataUrl(path));
  }

  async function loadTrackerData() {
    const trackerUrl = (S.settings.trackerUrl || DEFAULT_TRACKER_URL).trim();
    const tasks = [
      requestJson(TRACKER_CELLS_URL, { timeout: 25000 }),
      trackerUrl ? requestJson(trackerUrl, { timeout: 25000 }) : Promise.resolve(null),
      S.settings.dataUrl ? fetchJson('changes-summary.json') : Promise.resolve(null),
    ];
    const [cellsRes, liveRes, summaryRes] = await Promise.allSettled(tasks);
    if (cellsRes.status === 'fulfilled' && cellsRes.value && cellsRes.value.units) {
      const cells = {};
      for (const arr of Object.values(cellsRes.value.units)) {
        if (Array.isArray(arr) && arr.length >= 5 && arr[4]) {
          cells[`${arr[2]}|${arr[1]}|${arr[0]}`] = arr[4];
        }
      }
      S.tracker.cells = cells;
    }
    const hasCells = Object.keys(S.tracker.cells).length > 0;
    if (hasCells && liveRes.status === 'fulfilled' && liveRes.value && liveRes.value.ok && liveRes.value.cells) {
      const liveCells = liveRes.value.cells;
      const liveDates = liveRes.value.dates || {};
      const liveStale = (liveRes.value.stale && typeof liveRes.value.stale === 'object') ? liveRes.value.stale : {};
      const statuses = {};
      const dates = {};
      const stale = {};
      for (const [key, cell] of Object.entries(S.tracker.cells)) {
        statuses[key] = liveCells[cell] || 'default';
        if (liveDates[cell]) {
          dates[key] = liveDates[cell];
        }
        if (statuses[key] === 'yellow' && liveStale[cell]) {
          stale[key] = true;
        }
      }
      S.tracker.statuses = statuses;
      S.tracker.dates = dates;
      S.tracker.stale = stale;
      S.tracker.progress = (liveRes.value.progress && typeof liveRes.value.progress === 'object')
        ? liveRes.value.progress
        : {};
      S.tracker.loaded = true;
    }
    if (summaryRes.status === 'fulfilled' && summaryRes.value && summaryRes.value.by_settlement) {
      S.tracker.changesSummary = summaryRes.value;
    }
    invalidateTrackerCounts();
    render();
  }

  function mergeSharedProgress(shared, queueIds, localMeta, metaKey) {
    if (!shared || !shared.ok) {
      return { resetDropped: false, merged: 0 };
    }
    const queueSet = new Set(queueIds.map(Number));
    const resetAt = shared.resetAt || '';
    const knownResetAt = (localMeta && typeof localMeta.resetAt === 'string') ? localMeta.resetAt : '';
    let resetDropped = false;
    if (resetAt && (!knownResetAt || knownResetAt < resetAt)) {
      for (const id of queueSet) {
        if (S.progress[id] !== undefined) {
          delete S.progress[id];
          resetDropped = true;
        }
      }
    }
    S.sharedResetAt = resetAt;
    const sharedDone = decodeDeltaIds(shared.d);
    const sharedSkipped = decodeDeltaIds(shared.s);
    const resolvedIds = [];
    let merged = 0;
    for (const id of sharedDone) {
      if (queueSet.has(id)) {
        resolvedIds.push(id);
        if (S.progress[id] !== 'done' && S.progress[id] !== 'exists') {
          S.progress[id] = 'done';
          merged += 1;
        }
      }
    }
    for (const id of sharedSkipped) {
      if (queueSet.has(id)) {
        resolvedIds.push(id);
        if (!S.progress[id]) {
          S.progress[id] = 'skipped';
          merged += 1;
        }
      }
    }
    if (resolvedIds.length) {
      pruneMissing(resolvedIds);
    }
    if (resetDropped || merged > 0 || (resetAt && knownResetAt !== resetAt)) {
      if (S.progressKey) {
        save(S.progressKey, S.progress);
      }
      if (metaKey) {
        save(metaKey, { savedAt: new Date().toISOString(), resetAt });
      }
    }
    return { resetDropped, merged };
  }

  async function fetchSharedProgress(county, municipality, settlement) {
    const trackerUrl = (S.settings.trackerUrl || DEFAULT_TRACKER_URL).trim();
    const key = asulaKey(county, municipality, settlement);
    if (!trackerUrl || !key) {
      return null;
    }
    try {
      const sep = trackerUrl.includes('?') ? '&' : '?';
      return await requestJson(
        `${trackerUrl}${sep}action=progress&asula=${encodeURIComponent(key)}`,
        { timeout: 20000 }
      );
    } catch (_err) {
      return null;
    }
  }

  async function pushSharedProgress() {
    if (!S.activeArea || S.queueMode !== 'full') {
      return null;
    }
    const area = { ...S.activeArea };
    const key = settlementKey(area);
    const doneIds = [];
    const skippedIds = [];
    for (const r of S.queue) {
      const st = S.progress[r.adr_id];
      if (st === 'done' || st === 'exists') {
        doneIds.push(r.adr_id);
      } else if (st === 'skipped') {
        skippedIds.push(r.adr_id);
      }
    }
    if (!doneIds.length && !skippedIds.length) {
      return null;
    }
    const gen = trackerGen;
    const ver = progressVersion;
    const req = postTracker({
      action: 'saveProgress',
      asula: key,
      d: encodeDeltaIds(doneIds),
      s: encodeDeltaIds(skippedIds),
      total: S.queue.length,
      baseResetAt: S.sharedResetAt || '',
    });
    if (!req) {
      return null;
    }
    try {
      const res = await req;
      if (gen !== trackerGen) {
        return res;
      }
      const stillActive = activeAreaKey() === key;
      if (!res || !res.ok) {
        if (stillActive) {
          if (res && res.error === 'Progress was reset') {
            render('Jagatud edenemine lähtestati mujal – vajuta Laadi uue seisu saamiseks.');
          } else if (res && res.error) {
            render(`Jagatud edenemise viga: ${res.error}`);
          }
        }
        return res;
      }
      S.tracker.progress[key] = {
        done: res.done,
        skipped: res.skipped,
        total: res.total,
        updatedAt: res.updatedAt,
      };
      if (stillActive) {
        S.sharedResetAt = res.resetAt || '';
        if (progressVersion === ver) {
          S.progressDirty = false;
        }
      }
      saveProgressMeta(area, res.resetAt || '');
      return res;
    } catch (_err) {
      return null;
    }
  }

  function clearLocalSettlementProgress() {
    for (const r of S.queue) {
      delete S.progress[r.adr_id];
    }
    if (S.progressKey) {
      save(S.progressKey, S.progress);
    }
    S.progressDirty = false;
    S.pos = -1;
    S.current = null;
    void clearCurrentLayer();
    S.justMarkedGreen = false;
  }

  async function resetSharedProgress() {
    if (S.trackerBusy) {
      return null;
    }
    if (!S.activeArea || S.queueMode !== 'full') {
      render('Jagatud edenemist saab lähtestada ainult täisrežiimis.');
      return null;
    }
    const pin = (S.settings.trackerPin || '').trim();
    if (!pin) {
      render('Lisa seadetes Tracker PIN jagatud edenemise lähtestamiseks.');
      return null;
    }
    const area = { ...S.activeArea };
    const key = settlementKey(area);
    const ok = typeof window !== 'undefined' && window.confirm
      ? window.confirm(`Kas lähtestad asula „${area.settlement}” jagatud edenemise kõigi toimetajate jaoks?`)
      : true;
    if (!ok) {
      return null;
    }
    S.trackerBusy = true;
    trackerGen++;
    render('Lähtestan jagatud edenemist…');
    try {
      const res = await postTracker({
        action: 'resetProgress',
        asula: key,
        total: S.queue.length,
      });
      if (!res || !res.ok) {
        render(`Jagatud lähtestamine ebaõnnestus: ${(res && res.error) || 'viga'}`);
        return res;
      }
      const stillActive = S.queueMode === 'full' && activeAreaKey() === key;
      delete S.tracker.progress[key];
      saveProgressMeta(area, res.resetAt || '');
      if (stillActive) {
        S.sharedResetAt = res.resetAt || '';
        clearLocalSettlementProgress();
        render('Jagatud ja kohalik edenemine lähtestatud.');
      }
      return res;
    } catch (err) {
      render(`Jagatud lähtestamine ebaõnnestus: ${err.message || err}`);
      return null;
    } finally {
      S.trackerBusy = false;
      render();
    }
  }

  async function markAreaGreen() {
    if (S.trackerBusy || S.running || editBusy) {
      return null;
    }
    const pin = (S.settings.trackerPin || '').trim();
    if (!pin || !S.activeArea) {
      render('Lisa seadetes Tracker PIN kaardil märkimiseks.');
      return null;
    }
    const area = { ...S.activeArea };
    const key = settlementKey(area);
    if (S.queueMode === 'changes' && !S.tracker.stale[key]) {
      render('Ainult muudatused ei muuda seda asulat roheliseks – kasuta täisasula laadimist (Laadi täis).');
      return null;
    }
    const cell = S.tracker.cells[key];
    if (!cell) {
      render('Sellel asulal puudub tabeli lahter.');
      return null;
    }
    const today = todayIso();
    S.trackerBusy = true;
    trackerGen++;
    render('Märgin kaardil roheliseks…');
    try {
      const res = await postTracker({
        action: 'set',
        cell,
        status: 'green',
        date: today,
        asula: key,
      });
      if (!res || !res.ok) {
        render(`Kaardil märkimine ebaõnnestus: ${(res && res.error) || 'viga'}`);
        return res;
      }
      S.tracker.statuses[key] = 'green';
      S.tracker.dates[key] = today;
      delete S.tracker.stale[key];
      delete S.tracker.progress[key];
      invalidateTrackerCounts();
      const newResetAt = res.updatedAt || new Date().toISOString();
      saveProgressMeta(area, newResetAt);
      if (activeAreaKey() === key) {
        S.sharedResetAt = newResetAt;
        S.progressDirty = false;
        S.justMarkedGreen = true;
        render(`„${area.settlement}” märgitud roheliseks (${formatEtDate(today)}).`);
      }
      return res;
    } catch (err) {
      render(`Kaardil märkimine ebaõnnestus: ${err.message || err}`);
      return null;
    } finally {
      S.trackerBusy = false;
      render();
    }
  }

  function buildChangedQueue(monthDatas, county, municipality, settlement) {
    const key = asulaKey(county, municipality, settlement);
    const match = r => r && settlementKey(r) === key;
    // Key by adr_id in chronological month order so a later change overrides an earlier one.
    const byId = new Map();
    for (const data of monthDatas) {
      for (const r of (data.added || [])) {
        if (match(r)) {
          byId.set(r.adr_id, { ...r, _change: 'added' });
        }
      }
      for (const g of (data.renamed || [])) {
        const oldList = g.old || [];
        const newList = g.new || [];
        const oldShort = oldList.map(r => r.short || r.full).join(', ');
        let anyNewInSettlement = false;
        for (const r of newList) {
          if (match(r)) {
            anyNewInSettlement = true;
            byId.set(r.adr_id, { ...r, _change: 'renamed', _oldShort: oldShort });
          }
        }
        // Drop superseded old adr_id from earlier months, or flag as deleted if moved out of this settlement.
        if (anyNewInSettlement) {
          const newIds = new Set(newList.map(r => r.adr_id));
          for (const r of oldList) {
            if (!newIds.has(r.adr_id)) {
              byId.delete(r.adr_id);
            }
          }
        } else {
          for (const r of oldList) {
            if (match(r)) {
              byId.set(r.adr_id, { ...r, _change: 'deleted' });
            }
          }
        }
      }
      for (const r of (data.deleted || [])) {
        if (match(r)) {
          byId.set(r.adr_id, { ...r, _change: 'deleted' });
        }
      }
    }
    return orderQueue([...byId.values()]);
  }

  function activateQueue(area, queueMode, recs, allMuniRecs) {
    S.adsKeys = new Set(allMuniRecs.filter(r => r.kind === 'street').map(r => `${normStreet(r.street)}|${normNum(r.house)}`));
    S.activeArea = area;
    S.pickerOpen = false;
    S.queueMode = queueMode;
    S.progressDirty = false;
    S.justMarkedGreen = false;
    S.queue = recs;
    S.pos = -1;
    S.current = null;
    void clearCurrentLayer();
    save('last', area);
  }

  async function loadChangesForSettlement(county, municipality, settlement) {
    if (S.running || editBusy || !S.index?.counties?.[county]?.[municipality]) {
      return;
    }
    const pend = pendingChangesFor(county, municipality, settlement);
    if (!pend.months.length) {
      render('Selles asulas pole uuemaid ADS muudatusi.');
      return;
    }
    void maybePushSharedProgress();
    const entry = S.index.counties[county][municipality];
    const seq = ++S.loadSeq;
    render('Laadin muudatusi…');
    try {
      const [muniRecs, ...monthDatas] = await Promise.all([
        fetchJson(entry.file),
        ...pend.months.map(async m => {
          if (!S.tracker.monthCache[m]) {
            S.tracker.monthCache[m] = await fetchJson(`changes/${m}.json`);
          }
          return S.tracker.monthCache[m];
        }),
      ]);
      if (seq !== S.loadSeq) {
        return;
      }
      loadProgressKey(`changes:${asulaKey(county, municipality, settlement)}:${pend.months.join(',')}`);
      S.sharedResetAt = '';
      activateQueue({ county, municipality, settlement }, 'changes', buildChangedQueue(monthDatas, county, municipality, settlement), muniRecs);
      const left = S.queue.filter(pending).length;
      render(`${settlement} (ainult muudatused ${pend.months.join(', ')}): ${S.queue.length} aadressi, ${left} tegemata.`);
    } catch (e) {
      if (seq === S.loadSeq) {
        render(`Muudatuste laadimine ebaõnnestus: ${e.message || e}`);
      }
    }
  }

  function nextWorkSettlement() {
    if (!S.activeArea || !S.index?.counties) {
      return null;
    }
    const { county, municipality, settlement } = S.activeArea;
    const info = S.index.counties[county]?.[municipality];
    if (!info || !info.settlements) {
      return null;
    }
    const names = Object.keys(info.settlements);
    const curIdx = names.indexOf(settlement);
    const ordered = curIdx >= 0 ? [...names.slice(curIdx + 1), ...names.slice(0, curIdx)] : names;
    const filter = S.tracker.loaded ? (S.settings.areaFilter || 'all') : 'all';
    for (const name of ordered) {
      const st = S.tracker.statuses[asulaKey(county, municipality, name)] || 'default';
      if (st === 'green') {
        continue;
      }
      if (filter === 'all' || settlementMatchesFilter(county, municipality, name, filter)) {
        return { county, municipality, settlement: name };
      }
    }
    return null;
  }

  async function loadIndex() {
    if (!S.settings.dataUrl) {
      render('Lisa seadetes andmete aadress.');
      return;
    }
    try {
      S.index = await fetchJson('index.json');
      invalidateTrackerCounts();
      render(`Andmed: väljavõte ${formatEtDate(S.index.extract_date)}, ${S.index.total} aadressi.`);
    } catch (e) {
      render(`Andmeid ei saanud: ${e.message}`);
    }
  }

  async function loadSettlement(county, municipality, settlement) {
    if (S.running || editBusy || !S.index?.counties?.[county]?.[municipality]) {
      return;
    }
    const targetKey = asulaKey(county, municipality, settlement);
    const sameActive = activeAreaKey() === targetKey;
    const entry = S.index.counties[county][municipality];
    const seq = ++S.loadSeq;
    render('Laadin…');
    try {
      if (sameActive) {
        await maybePushSharedProgress();
      } else {
        void maybePushSharedProgress();
      }
      if (seq !== S.loadSeq) {
        return;
      }
      const [recs, shared] = await Promise.all([
        fetchJson(entry.file),
        fetchSharedProgress(county, municipality, settlement),
      ]);
      if (seq !== S.loadSeq) {
        return;
      }
      const chosen = recs.filter(r => (r.settlement || '') === settlement);
      const unconfirmed = loadProgress(county, municipality);
      const mKey = progressMetaKey(county, municipality, settlement);
      const localMeta = load(mKey, {});
      S.sharedResetAt = (localMeta && typeof localMeta.resetAt === 'string') ? localMeta.resetAt : '';
      const syncInfo = mergeSharedProgress(shared, chosen.map(r => r.adr_id), localMeta, mKey);
      activateQueue({ county, municipality, settlement }, 'full', orderQueue(chosen), recs);
      const left = S.queue.filter(pending).length;
      render(`${settlement}: ${S.queue.length} aadressi, ${left} tegemata`
        + (syncInfo.merged ? ` (jagatud +${syncInfo.merged})` : '')
        + (syncInfo.resetDropped ? ' (lähtestatud)' : '')
        + (left < S.queue.length ? ' – jätkad sealt, kus pooleli jäi' : '')
        + (unconfirmed ? `; ${unconfirmed} salvestamata lisamist kontrollitakse uuesti` : '') + '.');
    } catch (e) {
      if (seq === S.loadSeq) {
        render(`Laadimine ebaõnnestus: ${e.message || e}`);
      }
    }
  }

  let pane = null;
  let message = '';
  let blurRenderPending = false;
  let panePointerDown = false;
  let deferBlurUntilPointerUp = false;

  function finishPanePointer() {
    panePointerDown = false;
    window.removeEventListener('pointerup', finishPanePointer);
    window.removeEventListener('pointercancel', finishPanePointer);
    if (deferBlurUntilPointerUp) {
      deferBlurUntilPointerUp = false;
      blurRenderPending = false;
      setTimeout(() => render(), 0);
    }
  }

  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const icon = name => `<i class="w-icon w-icon-${name}"></i>`;
  const btn = (action, label, iconName, color = 'secondary', disabled = false) =>
    `<button type="button" class="eea-btn eea-btn-${color}" data-a="${action}"${disabled ? ' disabled' : ''}>${icon(iconName)} <span>${label}</span></button>`;

  const PRIMARY_META = {
    move: ['Nihuta', 'location-update-fill'],
    fixStreet: ['Paranda tänav', 'map-edit'],
    hnToRpp: ['RPP-ks', 'home'],
    rppToHn: ['Majanumbriks', 'road'],
    tidy: ['Korrasta', 'toolbox'],
  };

  function primaryButton(cur, color, disabled = false) {
    const d = cur && cur.decision;
    let label = 'Järgmine';
    let iconName = 'chevron-right';
    if (d && !cur.applied && ACTIONS.has(d.action)) {
      [label, iconName] = PRIMARY_META[d.action] || ['Lisa', 'checkmark'];
    }
    return btn('go', label, iconName, color, disabled);
  }

  function canMarkAreaGreen(queueFinished, activeMissingCount) {
    const activeKey = activeAreaKey();
    if (!queueFinished || !activeKey || S.justMarkedGreen || activeMissingCount > 0) {
      return false;
    }
    if (S.tracker.statuses[activeKey] === 'green') {
      return false;
    }
    const added = S.queue.filter(r => S.progress[r.adr_id] === 'added').length;
    if ((S.unsaved || 0) > 0 || added > 0) {
      return false;
    }
    const changesCanMarkGreen = S.queueMode === 'full' || Boolean(S.tracker.stale[activeKey]);
    return changesCanMarkGreen && Boolean((S.settings.trackerPin || '').trim()) && Boolean(S.tracker.cells[activeKey]);
  }

  async function loadArea(area, preferChanges) {
    if (!area) {
      return;
    }
    const { county, municipality, settlement } = area;
    const useChanges = preferChanges && pendingChangesFor(county, municipality, settlement).total > 0;
    if (useChanges) {
      await loadChangesForSettlement(county, municipality, settlement);
    } else {
      await loadSettlement(county, municipality, settlement);
    }
  }

  function renderPicker(busy) {
    if (S.activeArea && !S.pickerOpen) {
      const activeKey = activeAreaKey();
      const status = S.tracker.loaded ? (S.tracker.statuses[activeKey] || 'default') : '';
      let dot = '';
      if (status === 'green') {
        dot = '🟢 ';
      } else if (status === 'yellow') {
        dot = '🟡 ';
      } else if (status) {
        dot = '⚪ ';
      }
      const activePend = pendingChangesFor(S.activeArea.county, S.activeArea.municipality, S.activeArea.settlement);
      const shortCounty = (S.activeArea.county || '').replace(/ maakond$/, ' mk');
      const pendTag = activePend.total > 0 ? ` <span class="eea-muted">(+${activePend.total})</span>` : '';
      const reloadAttrs = busy ? ' disabled' : ' title="Laadi uuesti"';
      return `<div class="eea-area-bar">`
        + `<div class="eea-area-info">`
        + `<div class="eea-area-name">${dot}${esc(S.activeArea.settlement)}${pendTag}</div>`
        + `<div class="eea-area-sub">${esc(S.activeArea.municipality)} · ${esc(shortCounty)}</div>`
        + `</div>`
        + `<div class="eea-area-acts">`
        + `<button type="button" class="eea-mini-btn" data-a="reloadActive" aria-label="Laadi uuesti"${reloadAttrs}>${icon('refresh')}</button>`
        + `<button type="button" class="eea-mini-btn" data-a="togglePicker"${busy ? ' disabled' : ''}>Muuda</button>`
        + `</div>`
        + `</div>`;
    }

    const last = load('last', {});
    const { counties, munis, setts } = filteredAreaLists(last);
    const fmtCounty = mk => {
      if (!S.tracker.loaded) {
        return mk;
      }
      const c = areaCounts(mk, '');
      return `${mk} (${c.green}/${c.total}${c.changed ? ` · 🟡 ${c.changed}` : ''})`;
    };
    const fmtMuni = ov => {
      if (!S.tracker.loaded) {
        return ov;
      }
      const c = areaCounts(last.county, ov);
      return `${ov} (${c.green}/${c.total}${c.changed ? ` · 🟡 ${c.changed}` : ''})`;
    };
    const fmtSett = st => {
      const cnt = S.index?.counties?.[last.county]?.[last.municipality]?.settlements?.[st] || 0;
      if (!S.tracker.loaded) {
        return st;
      }
      const key = asulaKey(last.county, last.municipality, st);
      const status = S.tracker.statuses[key] || 'default';
      const pend = pendingChangesFor(last.county, last.municipality, st);
      const prog = status !== 'green' ? S.tracker.progress[key] : null;
      if (status === 'green') {
        return `🟢 ${st} (${cnt})`;
      }
      if (status === 'yellow' && pend.total > 0) {
        return `🟡 ${st} (+${pend.total})`;
      }
      if (status === 'yellow') {
        return `🟡 ${st} (${cnt})`;
      }
      if (prog && (prog.done > 0 || prog.skipped > 0)) {
        return `◐ ${st} (${prog.done + prog.skipped}/${prog.total || cnt})`;
      }
      return `⚪ ${st} (${cnt})`;
    };
    const select = (k, label, list, sel, fmt) =>
      `<label class="eea-select"><span>${label}</span><select data-k="${k}"${list.length ? '' : ' disabled'}>`
      + `<option value=""${sel ? '' : ' selected'}>Vali…</option>`
      + list.map(v => `<option value="${esc(v)}"${v === sel ? ' selected' : ''}>${esc(fmt ? fmt(v) : v)}</option>`).join('') + '</select></label>';

    const selectedSett = last.settlement && setts.includes(last.settlement) ? last.settlement : '';
    let selPend = { total: 0 };
    if (last.county && last.municipality && selectedSett) {
      selPend = pendingChangesFor(last.county, last.municipality, selectedSett);
    }
    const allCounts = S.tracker.loaded ? areaCounts('', '') : null;
    const curFilter = S.settings.areaFilter || 'all';
    const filterBtn = (val, label) =>
      `<button type="button" class="eea-chip${curFilter === val ? ' active' : ''}" data-filter="${val}" aria-pressed="${curFilter === val}">${label}</button>`;
    let filterBar = '';
    if (S.tracker.loaded) {
      const changedLabel = `🟡 Muudatused${allCounts?.changed ? ` (${allCounts.changed})` : ''}`;
      filterBar = `<div class="eea-filter-bar" role="group" aria-label="Asulate filter">`
        + filterBtn('all', 'Kõik')
        + filterBtn('changed', changedLabel)
        + filterBtn('yellow', '🟡 Kollased')
        + filterBtn('unmarked', '⚪ Tegemata')
        + '</div>';
    }
    const loadDisabled = busy || !selectedSett;
    let loadBtns = btn('load', 'Laadi', 'refresh', 'primary', loadDisabled);
    if (selPend.total > 0) {
      loadBtns = `<div class="eea-grid2">${btn('load', 'Laadi täis', 'refresh', 'secondary', loadDisabled)}${btn('loadChanges', `Muudatused (+${selPend.total})`, 'alert-warning', 'primary', loadDisabled)}</div>`;
    }
    const closeBtn = S.activeArea
      ? `<button type="button" class="eea-text-btn" data-a="togglePicker"${busy ? ' disabled' : ''}>Sulge ✕</button>`
      : '';
    return `<div class="eea-area">`
      + `<div class="eea-area-head"><span>Vali asula</span>${closeBtn}</div>`
      + filterBar
      + select('county', 'Maakond', counties, last.county, fmtCounty)
      + select('municipality', 'Omavalitsus', munis, last.municipality, fmtMuni)
      + select('settlement', 'Asula', setts, selectedSett, fmtSett)
      + loadBtns
      + `</div>`;
  }

  function renderControls(cur, mode, busy) {
    const canSkip = Boolean(cur) && !busy;
    const canBack = !busy && prevBackIndex() >= 0;
    const skipBtn = btn('skip', 'Jäta vahele', 'chevron-double-right', 'secondary', !canSkip);
    const row2 = mode === 'view'
      ? `<div class="eea-grid2">${skipBtn}${primaryButton(cur, 'secondary', busy)}</div>`
      : `<div class="eea-grid2">${btn('back', 'Tagasi', 'chevron-left', 'secondary', !canBack)}${skipBtn}</div>`;

    let row1 = '';
    if (S.running) {
      row1 = btn('stop', 'Peata (Esc)', 'audio-stop-fill', 'primary');
    } else if (mode === 'auto') {
      row1 = `<div class="eea-grid2">${btn('auto', cur ? 'Jätka' : 'Käivita', 'audio-play-fill', 'primary', editBusy)}${primaryButton(cur, 'secondary', editBusy)}</div>`;
    } else if (mode === 'view') {
      row1 = `<div class="eea-grid2">${btn('accept', 'Lisa vaates', 'checkmark', 'primary', editBusy)}${btn('area', 'Järgmine ala', 'chevron-double-right', 'secondary', editBusy)}</div>`;
    } else {
      row1 = primaryButton(cur, 'primary', editBusy);
    }
    return `<div class="eea-controls">${row1}${row2}</div>`;
  }

  function renderCardFooter(cur) {
    const d = cur?.decision;
    if (!cur || !d || cur.applied || S.running) {
      return '';
    }
    const abtn = (action, label, iconName, btnColor = 'secondary') => btn(action, label, iconName, btnColor, editBusy);
    const items = [];
    if (d.action === 'delete') {
      items.push(abtn('deleteExisting', "Kustuta Waze'ist", 'trash', 'danger'));
    }
    if (d.hnAlt) {
      items.push(abtn('asHn', `Majanumbriks (${esc(d.hnAlt.street)})`, 'home', 'secondary'));
    }
    if (hnSwitch(cur)) {
      items.push(abtn('asHn', 'Muuda majanumbriks', 'road', 'text'));
    }
    const rppMode = rppSwitch(cur);
    if (rppMode) {
      items.push(abtn('asRpp', rppMode === 'convert' ? 'Muuda RPP-ks' : 'RPP-ks', 'home', 'text'));
    }
    if (d.action === 'held') {
      items.push(abtn('skipStreet', 'Jäta tänav vahele', 'chevron-double-right', 'text'));
    }
    if (cur.rec._change !== 'deleted' && !ACTIONS.has(d.action)) {
      items.push(abtn('force', 'Lisa käsitsi', 'plus', 'text'));
    }
    if (!items.length) {
      return '';
    }
    return `<div class="eea-card-foot">${items.join('')}</div>`;
  }

  function renderDrawer(missing, activeMissing, busy) {
    const activeSet = new Set(activeMissing.map(([k]) => k));
    const otherMissing = missing.filter(([k]) => !activeSet.has(k));
    const reviewCount = missing.length + S.linkReview.length + S.mismatches.length;
    const tabBtn = (id, label, alert = false) => {
      const cls = `eea-tab${S.drawerTab === id ? ' active' : ''}${alert ? ' eea-tab-alert' : ''}`;
      return `<button type="button" class="${cls}" data-tab="${id}" aria-pressed="${S.drawerTab === id}">${label}</button>`;
    };
    const bar = `<div class="eea-tabs" role="group" aria-label="Lisapaneelid">`
      + tabBtn('log', `Ajalugu${S.log.length ? ` (${S.log.length})` : ''}`)
      + tabBtn('review', `Tegevused${reviewCount ? ` (${reviewCount})` : ''}`, activeMissing.length > 0)
      + tabBtn('settings', 'Sätted')
      + `</div>`;

    if (!S.drawerTab) {
      return `<div class="eea-drawer">${bar}</div>`;
    }

    let body = '';
    if (S.drawerTab === 'log') {
      const delAttrs = busy ? ' disabled' : ' title="Kustuta Waze\'ist"';
      const rows = S.log.slice(-25).reverse().map(e => {
        let delBtn = '';
        if (e.created) {
          delBtn = `<button type="button" class="eea-row-del" data-del-log="${esc(e.adr_id)}" aria-label="Kustuta Waze'ist"${delAttrs}>${icon('trash')}</button>`;
        }
        return `<div class="eea-log-row">`
          + `<div class="eea-item eea-link eea-log-${e.color}" data-log="${esc(e.adr_id)}">${icon(STATUS_ICON[e.color] || 'info')} <b>${esc(e.short)}</b> – ${esc(e.text)}</div>`
          + delBtn
          + `</div>`;
      }).join('');
      body = `<div class="eea-log">${rows || '<div class="eea-sub">Veel pole midagi.</div>'}</div>`;
    } else if (S.drawerTab === 'review') {
      const sections = [];
      if (missing.length) {
        const activeRows = activeMissing.map(([k, ids]) =>
          `<div class="eea-item eea-link" data-street="${esc(k)}">${icon('location')} ${esc(k.replace('|', ': '))} – ${ids.length}</div>`
        ).join('');
        let otherRows = '';
        if (otherMissing.length) {
          otherRows = `<div class="eea-sub eea-other-head">Teistes asulates (${otherMissing.length}):</div>`
            + otherMissing.map(([k, ids]) => `<div class="eea-item eea-muted">${icon('location')} ${esc(k.replace('|', ': '))} – ${ids.length}</div>`).join('');
        }
        sections.push(
          `<div class="eea-sec">`
          + `<div class="eea-sec-head"><span>Puuduvad tänavad (${missing.length})</span>`
          + `<button type="button" class="eea-text-btn" data-a="recheck"${busy ? ' disabled' : ''}>${icon('recheck')} Kontrolli uuesti</button></div>`
          + activeRows + otherRows
          + `</div>`
        );
      }
      if (S.linkReview.length) {
        const rows = S.linkReview.slice().reverse().map(e =>
          `<div class="eea-item eea-link" data-review="${esc(e.adr_id)}" data-lon="${e.lon}" data-lat="${e.lat}">${icon(e.linked ? 'checkmark' : 'alert-warning')} <b>${esc(e.short)}</b> (${esc(e.settlement || '')}) – ${esc(e.text)}</div>`
        ).join('');
        sections.push(
          `<div class="eea-sec">`
          + `<div class="eea-sec-head"><span>Google lingid (${S.linkReview.length})</span>`
          + `<button type="button" class="eea-text-btn" data-a="clearReview">${icon('trash')} Tühjenda</button></div>`
          + rows
          + `</div>`
        );
      }
      if (S.mismatches.length) {
        const rows = S.mismatches.slice(-30).reverse().map(m =>
          `<div class="eea-item">${esc(m.ads)} ↔ ${esc(m.waze.join(', ') || '–')}</div>`
        ).join('');
        sections.push(
          `<div class="eea-sec">`
          + `<div class="eea-sec-head"><span>Nimede erinevused (${S.mismatches.length})</span>`
          + `<span class="eea-sec-acts">`
          + `<button type="button" class="eea-text-btn" data-a="copy">${icon('copy')} Kopeeri</button>`
          + `<button type="button" class="eea-text-btn" data-a="clearlog">${icon('trash')} Tühjenda</button>`
          + `</span></div>`
          + rows
          + `</div>`
        );
      }
      body = sections.join('') || '<div class="eea-sub">Pole midagi üle vaadata.</div>';
    } else if (S.drawerTab === 'settings') {
      const canResetShared = Boolean((S.settings.trackerPin || '').trim()) && S.activeArea && S.queueMode === 'full';
      body = `<div class="eea-settings">`
        + `<wz-text-input data-k="dataUrl" label="Andmete aadress" value="${esc(S.settings.dataUrl)}" placeholder="https://raw.githubusercontent.com/kasutaja/repo/main/data/"></wz-text-input>`
        + `<wz-text-input data-k="trackerPin" type="password" autocomplete="off" label="Tracker PIN" value="${esc(S.settings.trackerPin)}" placeholder="Toimetaja PIN"></wz-text-input>`
        + `<div class="eea-offset-grid">`
        + `<wz-text-input data-k="offsetEast" type="number" step="0.5" label="Nihe itta (m)" value="${esc(S.settings.offsetEast)}"></wz-text-input>`
        + `<wz-text-input data-k="offsetNorth" type="number" step="0.5" label="Nihe põhja (m)" value="${esc(S.settings.offsetNorth)}"></wz-text-input>`
        + `</div>`
        + `<wz-toggle-switch data-k="autoStopGreen"${S.settings.autoStopGreen ? ' checked' : ''}>Peata automaatne ka rohelistel</wz-toggle-switch>`
        + `<wz-toggle-switch data-k="busStops"${S.settings.busStops ? ' checked' : ''}>Lisa bussipeatused automaatselt</wz-toggle-switch>`
        + `<wz-toggle-switch data-k="offerMoves"${S.settings.offerMoves ? ' checked' : ''}>Paku olemasolevate nihutamist</wz-toggle-switch>`
        + `<div class="eea-btnrow">`
        + btn('saveSettings', 'Salvesta', 'checkmark', 'primary')
        + btn('resetSettlement', 'Lähtesta aadressid', 'undo', 'text', busy)
        + (canResetShared ? btn('resetSharedProgress', 'Lähtesta jagatud edenemine', 'trash', 'text', S.trackerBusy || busy) : '')
        + `</div>`
        + `</div>`;
    }

    return `<div class="eea-drawer">${bar}<div class="eea-drawer-body">${body}</div></div>`;
  }

  function render(msg) {
    if (msg !== undefined) {
      message = msg;
    }
    if (!pane) {
      return;
    }
    // Defer redraw while the user interacts with a select or text input inside our pane.
    const focused = document.activeElement;
    if (focused && (focused.tagName === 'SELECT' || focused.tagName === 'WZ-TEXT-INPUT' || focused.tagName === 'INPUT') && pane.contains(focused)) {
      if (!blurRenderPending) {
        blurRenderPending = true;
        focused.addEventListener('blur', () => {
          if (panePointerDown) {
            deferBlurUntilPointerUp = true;
            return;
          }
          blurRenderPending = false;
          setTimeout(() => render(), 0);
        }, { once: true });
      }
      return;
    }
    const done = S.queue.filter(r => !pending(r)).length;
    const added = S.queue.filter(r => S.progress[r.adr_id] === 'added').length;
    const cur = S.current;
    const d = cur && cur.decision;
    const unsaved = S.unsaved || 0;
    const mode = S.settings.mode;
    const busy = S.running || editBusy;
    const missing = Object.entries(S.missing).filter(([, ids]) =>
      ids.some(id => S.progress[id] !== 'done' && S.progress[id] !== 'exists' && S.progress[id] !== 'skipped')
    );
    const color = d ? d.color : 'grey';

    const queueFinished = S.queue.length > 0 && done === S.queue.length;
    const queueIdSet = new Set(S.queue.map(r => r.adr_id));
    const activeMissing = missing.filter(([, ids]) => ids.some(id => queueIdSet.has(id)));
    const activeKey = activeAreaKey();
    const alreadyGreen = Boolean(activeKey && S.tracker.statuses[activeKey] === 'green');
    const changesCanMarkGreen = S.queueMode === 'full' || Boolean(S.tracker.stale[activeKey]);
    const canMarkGreen = canMarkAreaGreen(queueFinished, activeMissing.length);
    const nextSett = queueFinished ? nextWorkSettlement() : null;
    let finishActions = '';
    if (queueFinished) {
      const parts = [];
      if (!S.justMarkedGreen) {
        if (!alreadyGreen && unsaved > 0) {
          parts.push('<div class="eea-sub">Salvesta WME-s enne kaardil roheliseks märkimist.</div>');
        } else if (unsaved === 0 && added > 0) {
          parts.push('<div class="eea-sub">Salvestamata lisamisi ei kinnitatud – salvesta või laadi asula uuesti.</div>');
        } else if (!alreadyGreen && activeMissing.length > 0) {
          parts.push('<div class="eea-sub">Lahenda selle asula puuduvad tänavad enne kaardil roheliseks märkimist.</div>');
        } else if (!alreadyGreen && !changesCanMarkGreen) {
          parts.push('<div class="eea-sub">Ainult muudatused ei muuda seda asulat roheliseks – kasuta täisasula laadimist (Laadi täis).</div>');
        }
      }
      if (canMarkGreen) {
        parts.push(btn('markGreen', 'Märgi kaardil roheliseks', 'checkmark', 'primary', S.trackerBusy || busy));
      }
      if (nextSett) {
        parts.push(btn('nextSettlement', `Järgmine asula (${esc(nextSett.settlement)})`, 'chevron-double-right', 'secondary', busy));
      }
      if (parts.length) {
        finishActions = `<div class="eea-finish">${parts.join('')}</div>`;
      }
    }

    let savePill = '';
    if (unsaved > 0) {
      const atLimit = unsaved >= CFG.saveEvery;
      savePill = `<span class="eea-save-pill${atLimit ? ' eea-warn' : ''}">${icon(atLimit ? 'alert-warning' : 'map-edit')} ${unsaved}/${CFG.saveEvery}${atLimit ? '!' : ''}</span>`;
    }

    let progressHtml = '';
    if (S.queue.length) {
      const pct = Math.round((done / S.queue.length) * 100);
      progressHtml = `<div class="eea-prog-wrap">`
        + `<div class="eea-meta">`
        + `<span>${done} / ${S.queue.length} tehtud${S.queueMode === 'changes' ? ' (muudatused)' : ''}${added ? ` · ${added} salvestamata` : ''}</span>`
        + `<span>${pct}%</span>`
        + `</div>`
        + `<div class="eea-prog"><div class="eea-prog-fill${pct === 100 ? ' eea-prog-done' : ''}" style="width:${pct}%"></div></div>`
        + `</div>`;
    }

    const modeBtn = (val, label) =>
      `<button type="button" class="eea-seg-btn${mode === val ? ' active' : ''}" data-mode="${val}" aria-pressed="${mode === val}">${label}</button>`;
    const modeBar = `<div class="eea-seg" role="group" aria-label="Töörežiim">`
      + modeBtn('off', 'Käsitsi')
      + modeBtn('view', 'Vaates')
      + modeBtn('auto', 'Automaatne')
      + `</div>`;

    let changeNote = '';
    if (cur?.rec._change === 'renamed' && cur.rec._oldShort) {
      changeNote = `<div class="eea-change-note">✏️ Muudetud: ${esc(cur.rec._oldShort)} ➔ ${esc(cur.rec.short)}</div>`;
    } else if (cur?.rec._change === 'deleted') {
      changeNote = '<div class="eea-change-note eea-del">🗑️ ADS-ist kustutatud</div>';
    }

    let cardHtml = '';
    if (cur) {
      const tags = [];
      if (cur.rec.obj_type === 'CU') {
        tags.push('<span class="eea-tag" title="ADS-is ainult krunt, hoonet pole">krunt</span>');
      }
      if (cur.rec.pending) {
        tags.push('<span class="eea-tag">ootel</span>');
      }
      const existingLink = d?.existing
        ? `<div class="eea-link eea-existing" data-a="selectExisting">${icon('location')} ${d.existing.kind === 'venue' ? 'Vali olemasolev koht' : 'Näita olemasolevat majanumbrit'}</div>`
        : '';
      cardHtml = `<div class="eea-card-head">`
        + `<div class="eea-addr eea-jump" data-a="jump" title="Näita kaardil">${icon(STATUS_ICON[color] || 'info')} ${esc(cur.rec.short)} ${icon('current-location')}</div>`
        + (tags.length ? `<div class="eea-tags">${tags.join('')}</div>` : '')
        + `</div>`
        + changeNote
        + `<div class="eea-dec">${d ? esc(d.text) : 'Kontrollin…'}</div>`
        + existingLink
        + renderCardFooter(cur);
    } else {
      let emptyText = 'Vali asula ja vajuta Laadi.';
      if (queueFinished) {
        emptyText = 'Kõik selle asula aadressid on üle vaadatud.';
      } else if (S.activeArea) {
        if (mode === 'auto') {
          emptyText = 'Asula on laetud – vajuta Käivita või Järgmine.';
        } else if (mode === 'view') {
          emptyText = 'Asula on laetud – vajuta Lisa vaates või Järgmine.';
        } else {
          emptyText = 'Asula on laetud – vajuta Järgmine.';
        }
      }
      cardHtml = `<div class="eea-sub">${emptyText}</div>`;
    }

    pane.innerHTML = `
      <div class="eea">
        <div class="eea-header">
          <div class="eea-title">${icon('home')} EE aadressid</div>
          ${savePill}
        </div>
        ${renderPicker(busy)}
        ${progressHtml}
        ${modeBar}
        ${renderControls(cur, mode, busy)}
        <div class="eea-card eea-${color}">
          ${cardHtml}
          ${finishActions}
        </div>
        ${message ? `<div class="eea-msg">${esc(message)}</div>` : ''}
        ${renderDrawer(missing, activeMissing, busy)}
      </div>`;
  }

  async function onClick(ev) {
    if (ev.target.closest('button:disabled')) {
      return;
    }
    const filterChip = ev.target.closest('[data-filter]');
    if (filterChip) {
      S.settings.areaFilter = filterChip.dataset.filter || 'all';
      save('settings', S.settings);
      render();
      return;
    }
    const modeBtn = ev.target.closest('[data-mode]');
    if (modeBtn) {
      const nextMode = modeBtn.dataset.mode;
      if (nextMode && nextMode !== S.settings.mode) {
        S.settings.mode = nextMode;
        S.stop = true;
        save('settings', S.settings);
        render();
      }
      return;
    }
    const tabBtn = ev.target.closest('[data-tab]');
    if (tabBtn) {
      const nextTab = tabBtn.dataset.tab || null;
      S.drawerTab = S.drawerTab === nextTab ? null : nextTab;
      render();
      return;
    }
    const a = ev.target.closest('[data-a]');
    const street = ev.target.closest('[data-street]');
    const review = ev.target.closest('[data-review]');
    if (review) {
      if (S.running || editBusy) {
        return;
      }
      await sdk.Map.setMapCenter({ lonLat: { lon: Number(review.dataset.lon), lat: Number(review.dataset.lat) }, zoomLevel: CFG.zoom });
      S.linkReview = S.linkReview.filter(e => String(e.adr_id) !== review.dataset.review);
      save('linkReview', S.linkReview);
      render('Koht kaardil – kontrolli Google linki.');
      return;
    }
    const delLog = ev.target.closest('[data-del-log]');
    if (delLog) {
      await deleteLoggedObject(delLog.dataset.delLog);
      return;
    }
    const logged = ev.target.closest('[data-log]');
    if (logged) {
      if (S.running || editBusy) {
        return;
      }
      const id = logged.dataset.log;
      const i = S.queue.findIndex(r => String(r.adr_id) === id);
      if (i >= 0) {
        await show(i);
      }
      return;
    }
    if (street) {
      if (S.running || editBusy) {
        return;
      }
      const ids = S.missing[street.dataset.street] || [];
      const i = S.queue.findIndex(r => ids.includes(r.adr_id));
      if (i >= 0) {
        await show(i);
      }
      return;
    }
    if (!a) {
      return;
    }
    const act = a.dataset.a;
    const val = k => (pane.querySelector(`[data-k="${k}"]`) || {}).value || '';
    if (act === 'togglePicker') {
      if (S.activeArea && !S.running && !editBusy) {
        S.pickerOpen = !S.pickerOpen;
        render();
      }
    } else if (act === 'reloadActive') {
      if (S.activeArea && !S.running && !editBusy) {
        await loadArea(S.activeArea, S.queueMode === 'changes');
      }
    } else if (act === 'load') {
      if (!val('settlement')) {
        return;
      }
      await loadSettlement(val('county'), val('municipality'), val('settlement'));
    } else if (act === 'loadChanges') {
      if (!val('settlement')) {
        return;
      }
      await loadChangesForSettlement(val('county'), val('municipality'), val('settlement'));
    } else if (act === 'markGreen') {
      await markAreaGreen();
    } else if (act === 'nextSettlement') {
      await loadArea(nextWorkSettlement(), S.queueMode === 'changes');
    } else if (act === 'deleteExisting') {
      await deleteExisting();
    } else if (act === 'go') {
      await go();
    } else if (act === 'skip') {
      await skip();
    } else if (act === 'jump') {
      await jumpToCurrent();
    } else if (act === 'asHn') {
      await addAsHouseNumber();
    } else if (act === 'asRpp') {
      await addAsRpp();
    } else if (act === 'skipStreet') {
      await skipStreet();
    } else if (act === 'selectExisting') {
      await selectExisting();
    } else if (act === 'force') {
      await forceAdd();
    } else if (act === 'back') {
      await back();
    } else if (act === 'accept') {
      await acceptGreenInView();
    } else if (act === 'area') {
      await nextArea();
    } else if (act === 'auto') {
      await runAuto();
    } else if (act === 'stop') {
      S.stop = true;
    } else if (act === 'recheck') {
      if (S.running || editBusy) {
        return;
      }
      S.missing = {};
      save('missing', S.missing);
      render('Puuduvate tänavate aadressid kontrollitakse uuesti.');
    } else if (act === 'copy') {
      const text = S.mismatches.map(m => `${m.address}\t${m.ads}\t${m.waze.join(', ')}`).join('\n');
      try {
        await navigator.clipboard.writeText(text);
        render('Kopeeritud.');
      } catch (_err) {
        render('Kopeerimine ebaõnnestus.');
      }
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
      S.settings.trackerPin = val('trackerPin').trim();
      S.settings.offsetEast = parseFloat(val('offsetEast')) || 0;
      S.settings.offsetNorth = parseFloat(val('offsetNorth')) || 0;
      S.settings.offerMoves = Boolean(pane.querySelector('[data-k="offerMoves"]')?.checked);
      S.settings.busStops = Boolean(pane.querySelector('[data-k="busStops"]')?.checked);
      S.settings.autoStopGreen = Boolean(pane.querySelector('[data-k="autoStopGreen"]')?.checked);
      save('settings', S.settings);
      await Promise.all([loadIndex(), loadTrackerData()]);
    } else if (act === 'resetSettlement') {
      if (S.running || editBusy) {
        return;
      }
      clearLocalSettlementProgress();
      render('Kohalik edenemine lähtestatud.');
    } else if (act === 'resetSharedProgress') {
      if (S.running || editBusy) {
        return;
      }
      await resetSharedProgress();
    }
  }

  function onChange(ev) {
    const k = ev.target.dataset && ev.target.dataset.k;
    if (k === 'county' || k === 'municipality' || k === 'settlement') {
      const last = load('last', {});
      last[k] = ev.target.value;
      if (k === 'county') {
        last.municipality = '';
        last.settlement = '';
      }
      if (k === 'municipality') {
        last.settlement = '';
      }
      save('last', last);
      ev.target.blur();
      render();
    }
  }

  const CSS = `
    .eea { font-size: 13px; color: var(--content_default); display: flex; flex-direction: column; gap: 8px; padding-block-end: 12px; }
    .eea .w-icon { font-size: 15px; vertical-align: -2px; }
    .eea-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .eea-title { font-size: 16px; font-weight: 600; color: var(--content_default); }
    .eea-save-pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--surface_default);
      border: 1px solid var(--hairline); color: var(--content_p2); white-space: nowrap; }
    .eea button:disabled { opacity: 0.4; cursor: default; text-decoration: none; }
    .eea-warn { color: var(--alarming_variant); border-color: var(--alarming); font-weight: 600; }
    .eea-area-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px;
      background: var(--surface_default); border: 1px solid var(--hairline); border-radius: 8px; padding: 7px 10px; }
    .eea-area-info { min-width: 0; flex: 1; }
    .eea-area-name { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .eea-area-sub { font-size: 11px; color: var(--content_p2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .eea-area-acts { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
    .eea-mini-btn { font: inherit; font-size: 12px; padding: 4px 8px; border-radius: 999px; cursor: pointer;
      border: 1px solid var(--hairline_strong, #c5c9cc); background: var(--background_default); color: var(--content_default);
      display: inline-flex; align-items: center; justify-content: center; line-height: 1.2; }
    .eea-text-btn { font: inherit; font-size: 11px; padding: 0; border: 0; background: transparent;
      color: var(--primary_variant); cursor: pointer; display: inline-flex; align-items: center; gap: 2px; }
    .eea-text-btn:hover:not(:disabled) { text-decoration: underline; }
    .eea-area { display: flex; flex-direction: column; gap: 6px; background: var(--surface_default);
      border: 1px solid var(--hairline); border-radius: 8px; padding: 8px 10px; }
    .eea-area-head { display: flex; align-items: center; justify-content: space-between; font-size: 12px; font-weight: 600; }
    .eea-prog-wrap { display: flex; flex-direction: column; gap: 4px; }
    .eea-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--content_p2); font-size: 12px; }
    .eea-prog { width: 100%; height: 5px; border-radius: 999px; background: var(--surface_default);
      border: 1px solid var(--hairline); overflow: hidden; }
    .eea-prog-fill { height: 100%; border-radius: 999px; background: var(--primary, #0075e3); }
    .eea-prog-fill.eea-prog-done { background: var(--safe); }
    .eea-seg { display: grid; grid-template-columns: repeat(3, 1fr); border: 1px solid var(--hairline_strong, #c5c9cc);
      border-radius: 8px; overflow: hidden; }
    .eea-seg-btn { font: inherit; font-size: 12px; padding: 5px 4px; border: 0; cursor: pointer; text-align: center;
      background: var(--background_default); color: var(--content_p1); white-space: nowrap; }
    .eea-seg-btn + .eea-seg-btn { border-inline-start: 1px solid var(--hairline); }
    .eea-seg-btn.active { background: var(--primary, #0075e3); color: var(--on_primary, #ffffff); }
    .eea-btn { font: inherit; font-size: 12px; font-weight: 500; padding: 6px 10px; border-radius: 999px; cursor: pointer;
      border: 1px solid transparent; display: inline-flex; align-items: center; justify-content: center; gap: 4px;
      line-height: 1.25; white-space: nowrap; min-width: 0; }
    .eea-btn span { overflow: hidden; text-overflow: ellipsis; }
    .eea-btn-primary { background: var(--primary, #0075e3); color: var(--on_primary, #ffffff); }
    .eea-btn-secondary { background: var(--surface_default); color: var(--primary_variant); border-color: var(--hairline); }
    .eea-btn-secondary:hover:not(:disabled) { background: var(--background_variant, var(--surface_default)); filter: brightness(0.96); }
    .eea-card .eea-btn-secondary, .eea-area .eea-btn-secondary { background: var(--background_default); border-color: var(--hairline_strong, #c5c9cc); }
    .eea-btn-danger { background: var(--alarming); color: #ffffff; }
    .eea-btn-primary:hover:not(:disabled), .eea-btn-danger:hover:not(:disabled) { filter: brightness(0.93); }
    .eea-btn-text { background: transparent; color: var(--primary_variant); padding: 4px 6px; }
    .eea-btn-text:hover:not(:disabled) { text-decoration: underline; }
    .eea-controls { display: flex; flex-direction: column; gap: 6px; }
    .eea-grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .eea-grid2 .eea-btn, .eea-finish .eea-btn { width: 100%; }
    .eea-card { background: var(--surface_default); border-radius: 8px; padding: 10px 12px; border-inline-start: 4px solid var(--hairline); }
    .eea-card.eea-green { border-inline-start-color: var(--safe); }
    .eea-card.eea-yellow { border-inline-start-color: var(--cautious_variant); }
    .eea-card.eea-red { border-inline-start-color: var(--alarming); }
    .eea-card.eea-held { border-inline-start-color: #7a5cc7; }
    .eea-green .eea-addr .w-icon { color: var(--safe); }
    .eea-yellow .eea-addr .w-icon { color: var(--cautious_variant); }
    .eea-red .eea-addr .w-icon { color: var(--alarming); }
    .eea-held .eea-addr .w-icon { color: #7a5cc7; }
    .eea-grey .eea-addr .w-icon { color: var(--content_p3); }
    .eea-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 6px; }
    .eea-addr { font-weight: 600; font-size: 14px; min-width: 0; }
    .eea-tags { display: flex; gap: 4px; flex-shrink: 0; }
    .eea-tag { font-size: 11px; padding: 1px 6px; border-radius: 4px; background: var(--background_default);
      border: 1px solid var(--hairline); color: var(--content_p2); }
    .eea-jump { cursor: pointer; }
    .eea-jump:hover { color: var(--primary_variant); }
    .eea-jump .w-icon-current-location { color: var(--leading_icon); font-size: 14px; }
    .eea-sub { color: var(--content_p3); font-size: 12px; margin-block-start: 2px; }
    .eea-dec { margin-block-start: 6px; color: var(--content_p1); }
    .eea-existing { margin-block-start: 6px; font-size: 12px; }
    .eea-card-foot { display: flex; flex-wrap: wrap; gap: 6px; margin-block-start: 8px; padding-block-start: 8px;
      border-block-start: 1px solid var(--separator_default); }
    .eea-btnrow { display: flex; flex-wrap: wrap; gap: 6px; }
    .eea-finish { display: flex; flex-direction: column; gap: 6px; margin-block-start: 8px; }
    .eea-msg { color: var(--content_p2); font-size: 12px; }
    .eea-drawer { display: flex; flex-direction: column; gap: 6px; padding-block-start: 2px; }
    .eea-tabs { display: grid; grid-template-columns: repeat(3, 1fr); border-block-end: 1px solid var(--separator_default); }
    .eea-tab { font: inherit; font-size: 12px; padding: 6px 2px; border: 0; border-block-end: 2px solid transparent;
      background: transparent; color: var(--content_p2); cursor: pointer; text-align: center;
      white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .eea-tab.active { color: var(--primary_variant); border-block-end-color: var(--primary, #0075e3); }
    .eea-tab.eea-tab-alert:not(.active) { color: var(--cautious_variant); }
    .eea-drawer-body { background: var(--background_default); border: 1px solid var(--hairline); border-radius: 8px; padding: 8px 10px; }
    .eea-sec + .eea-sec { margin-block-start: 8px; padding-block-start: 8px; border-block-start: 1px solid var(--separator_default); }
    .eea-sec-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12px; font-weight: 600; margin-block-end: 4px; }
    .eea-sec-acts { display: inline-flex; align-items: center; gap: 8px; }
    .eea-other-head { margin-block-start: 6px; }
    .eea-item { padding: 2px 0; color: var(--content_p1); font-size: 12px; }
    .eea-muted { color: var(--content_p3); }
    .eea-link { cursor: pointer; color: var(--primary_variant); }
    .eea-link:hover { text-decoration: underline; }
    .eea-log-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 6px; }
    .eea-log-row .eea-item { flex: 1; min-width: 0; }
    .eea-row-del { font: inherit; padding: 2px 4px; border: 0; background: transparent; color: var(--content_p3);
      cursor: pointer; flex-shrink: 0; border-radius: 4px; }
    .eea-row-del:hover:not(:disabled) { color: var(--alarming); }
    .eea-log .eea-item { color: var(--content_p1); }
    .eea-log-green .w-icon { color: var(--safe); }
    .eea-log-yellow .w-icon { color: var(--cautious_variant); }
    .eea-log-red .w-icon { color: var(--alarming); }
    .eea-log-held .w-icon { color: #7a5cc7; }
    .eea-log-grey .w-icon { color: var(--content_p3); }
    .eea-settings { display: flex; flex-direction: column; gap: 8px; }
    .eea-offset-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .eea-offset-grid wz-text-input { min-width: 0; }
    .eea wz-text-input { display: block; }
    .eea-select { display: flex; flex-direction: column; gap: 2px; font-size: 12px; color: var(--content_p2); }
    .eea-select select { font: inherit; font-size: 13px; color: var(--content_default); background: var(--background_default);
      border: 1px solid var(--hairline_strong, #c5c9cc); border-radius: 6px; padding: 6px 8px; height: 34px; }
    .eea-select select:focus { outline: 2px solid var(--primary, #0075e3); outline-offset: -1px; }
    .eea-filter-bar { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
    .eea-chip { font: inherit; font-size: 11px; padding: 4px 6px; border-radius: 6px; cursor: pointer; text-align: center;
      border: 1px solid var(--hairline_strong, #c5c9cc); background: var(--background_default); color: var(--content_p1);
      white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .eea-chip.active { background: var(--primary, #0075e3); border-color: var(--primary, #0075e3); color: var(--on_primary, #ffffff); }
    .eea-change-note { margin-block-start: 4px; font-size: 12px; color: var(--cautious_variant); }
    .eea-change-note.eea-del { color: var(--alarming); }
  `;

  // Delayed registration lets other WME scripts claim their default shortcuts first.
  const SHORTCUT_STORE = 'eea-shortcuts';

  function savedShortcuts() {
    try {
      const parsed = JSON.parse(localStorage.getItem(SHORTCUT_STORE) || '{}');
      return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
    } catch (_err) {
      return {};
    }
  }

  /** Convert WME's raw dialog rebind format ("<mask>,<keyCode>") back to SDK shortcut format. */
  function normalizeShortcutKeys(raw) {
    if (!raw || typeof raw !== 'string') {
      return '';
    }
    const trimmed = raw.trim();
    const m = /^(\d+),(\d+)$/.exec(trimmed);
    if (!m) {
      return trimmed;
    }
    const mask = Number(m[1]);
    const code = Number(m[2]);
    if (!Number.isInteger(code) || code <= 0) {
      return '';
    }
    const mods = `${mask & 4 ? 'A' : ''}${mask & 1 ? 'C' : ''}${mask & 2 ? 'S' : ''}`;
    return mods ? `${mods}+${code}` : String(code);
  }

  async function saveShortcuts() {
    try {
      const mine = {};
      for (const k of await sdk.Shortcuts.getAllShortcuts()) {
        mine[k.shortcutId] = normalizeShortcutKeys(k.shortcutKeys);
      }
      if (Object.keys(mine).length) {
        localStorage.setItem(SHORTCUT_STORE, JSON.stringify(mine));
      }
    } catch (_err) {
      // Ignore shortcut persistence failure.
    }
  }

  async function shortcut(id, description, keys, callback, saved, used) {
    const shortcutId = `${SCRIPT_ID}-${id}`;
    const safeCallback = () => runAsync(callback);
    let want = shortcutId in saved ? (normalizeShortcutKeys(saved[shortcutId]) || null) : keys;
    if (want && used.has(want)) {
      want = null;
    } else if (want) {
      used.add(want);
      try {
        if (await sdk.Shortcuts.areShortcutKeysInUse({ shortcutKeys: want })) {
          want = null;
        }
      } catch (_err) {
        want = null;
      }
    }
    try {
      await sdk.Shortcuts.createShortcut({ shortcutId, description: `${SCRIPT_NAME}: ${description}`, shortcutKeys: want, callback: safeCallback });
    } catch (_err) {
      try {
        await sdk.Shortcuts.createShortcut({ shortcutId, description: `${SCRIPT_NAME}: ${description}`, shortcutKeys: null, callback: safeCallback });
      } catch (e2) {
        console.warn(SCRIPT_NAME, 'shortcut', id, e2);
      }
    }
  }

  async function registerShortcuts() {
    // Alt+R is reserved by PIE.
    const saved = savedShortcuts();
    const used = new Set();
    const whenIdle = fn => () => {
      if (!S.running && !editBusy) {
        return fn();
      }
      return null;
    };
    const defs = [
      ['go', 'lisa / järgmine', 'A+g', whenIdle(() => go())],
      ['jump', 'näita aadressi kaardil', 'A+j', () => jumpToCurrent()],
      ['asHn', 'RPP asemel majanumber', 'A+h', whenIdle(() => addAsHouseNumber())],
      ['asRpp', 'lisa majanumbri asemel RPP', null, whenIdle(() => addAsRpp())],
      ['skip', 'jäta vahele', 'A+x', whenIdle(() => skip())],
      ['back', 'tagasi', 'A+b', whenIdle(() => back())],
      ['accept', 'lisa vaates', 'A+v', whenIdle(() => acceptGreenInView())],
      ['area', 'järgmine ala', 'A+n', whenIdle(() => nextArea())],
    ];
    await Promise.all(defs.map(([id, desc, keys, cb]) => shortcut(id, desc, keys, cb, saved, used)));
    await saveShortcuts();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        runAsync(saveShortcuts);
      }
    });
    setInterval(() => runAsync(saveShortcuts), 60000);
  }

  async function init() {
    try {
      const userInfo = await sdk.State?.getUserInfo?.();
      if (userInfo && Number.isFinite(userInfo.rank)) {
        targetLockRank = Math.min(CFG.lockRank, Math.max(0, userInfo.rank));
      }
    } catch (_err) {
      targetLockRank = CFG.lockRank;
    }
    const tab = await sdk.Sidebar.registerScriptTab();
    tab.tabLabel.innerHTML = '<i class="w-icon w-icon-home"></i> Aadressid';
    tab.tabLabel.title = SCRIPT_NAME;
    pane = tab.tabPane;
    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);
    pane.addEventListener('pointerdown', () => {
      panePointerDown = true;
      window.addEventListener('pointerup', finishPanePointer);
      window.addEventListener('pointercancel', finishPanePointer);
    });
    pane.addEventListener('click', ev => runAsync(() => onClick(ev)));
    pane.addEventListener('change', onChange);

    await initLayer();
    trackDataArrivals();
    setTimeout(() => runAsync(registerShortcuts), 5000);
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && S.running) {
        S.stop = true;
      }
    });
    sdk.Events.on({ eventName: 'wme-save-finished', eventHandler: onSaved });
    const scheduleEditRefresh = () => {
      if (S.running || editBusy) {
        return;
      }
      clearTimeout(editTimer);
      editTimer = setTimeout(() => {
        runAsync(async () => {
          if (S.running || editBusy) {
            return;
          }
          await refreshUnsaved(false);
          if (S.running || editBusy) {
            return;
          }
          await refreshCurrent();
          if (!S.running && !editBusy) {
            render();
          }
        });
      }, 700);
    };
    sdk.Events.on({ eventName: 'wme-after-edit', eventHandler: scheduleEditRefresh });
    sdk.Events.on({ eventName: 'wme-after-undo', eventHandler: scheduleEditRefresh });

    await refreshUnsaved(false);
    render();
    await Promise.all([loadIndex(), loadTrackerData()]);
    if (pendingDeepLink && S.index?.counties?.[pendingDeepLink.county]?.[pendingDeepLink.municipality]) {
      const dl = pendingDeepLink;
      pendingDeepLink = null;
      await loadArea(dl, dl.mode === 'changes');
      return;
    }
    const last = load('last', {});
    if (S.index?.counties?.[last.county]?.[last.municipality] && last.settlement) {
      await loadSettlement(last.county, last.municipality, last.settlement);
    }
  }

  async function start() {
    try {
      const dlUrl = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.downloadURL) || '';
      const rawMetaUrl = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.updateURL) || '';
      const httpDl = /^https?:\/\//i.test(dlUrl);
      const httpMeta = /^https?:\/\//i.test(rawMetaUrl);
      const hasUpdateMonitor = httpDl && (httpMeta || /\.user\.js$/i.test(dlUrl));
      const bootstrapOptions = {
        scriptId: SCRIPT_ID,
        scriptName: SCRIPT_NAME,
        mode: 'async',
      };
      if (hasUpdateMonitor) {
        // Raw GitHub URLs have no sibling .meta.js file; pass downloadUrl as metaUrl to avoid 404.
        const metaUrl = httpMeta
          ? rawMetaUrl
          : (/^https:\/\/raw\.githubusercontent\.com\//i.test(dlUrl) ? dlUrl : undefined);
        bootstrapOptions.scriptUpdateMonitor = { downloadUrl: dlUrl, metaUrl };
      } else {
        bootstrapOptions.useWazeWrap = true;
      }
      sdk = await bootstrap(bootstrapOptions);
      if (typeof WazeWrap !== 'undefined' && WazeWrap.Interface && WazeWrap.Interface.ShowScriptUpdate) {
        WazeWrap.Interface.ShowScriptUpdate(SCRIPT_NAME, SCRIPT_VERSION, UPDATE_MESSAGE, '', '');
      }
      await init();
    } catch (err) {
      console.error(`${SCRIPT_NAME}: Initialization failed.`, err);
    }
  }

  if (typeof bootstrap === 'function') {
    void start();
  }

  // For tests outside WME.
  if (typeof module !== 'undefined') {
    module.exports = { plusCode, addBusStop, hnSwitch, rppSwitch, nextAutoIndex, rememberCity, noteLinkReview, inView, flushProgress, chooseGoogleMatch, linkText, logEvent, logDecision, refreshCurrent, dataQuiet, _dataArrived: () => noteDataArrival(null), apply, placeSpot, entryPoint, normStreet, normCity, normCounty, wantedCity, nearestOnLine, orderQueue, houseKey, evaluate,
      parseDeepLinkHash, encodeDeltaIds, decodeDeltaIds, asulaKey, pendingChangesFor, settlementMatchesFilter, areaCounts, filteredAreaLists, mergeSharedProgress, buildChangedQueue, nextWorkSettlement, deleteExisting, pushSharedProgress, resetSharedProgress, markAreaGreen, loadTrackerData, invalidateTrackerCounts,
      drawCurrent, drawLog, clearCurrentLayer, refreshUnsaved, go, acceptGreenInView, convertRppToHn, addAsRpp, normalizeShortcutKeys, formatEtDate, canMarkAreaGreen, deleteLoggedObject,
      loadProgress, onSaved, setProgress, _setSdk: s => { sdk = s; }, _state: S };
  }
})();
