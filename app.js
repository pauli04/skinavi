'use strict';
/*
 * SkiNavi – Karte, Routing über Pisten & Lifte, Standort teilen.
 * Daten: © OpenStreetMap-Mitwirkende (ODbL) via Overpass-API.
 * Höhen: Mapzen/Tilezen Terrain Tiles (AWS Open Data).
 */
(() => {
  // ------------------------------------------------------------------
  // Einstellungen
  // ------------------------------------------------------------------
  const CFG = {
    radius: 10000,            // Umkreis (m) für OSM-Daten
    reloadDist: 6000,         // neu laden, wenn man sich so weit vom Ladezentrum entfernt
    overpass: [
      'https://overpass-api.de/api/interpreter',
      'https://overpass.kumi.systems/api/interpreter',
      'https://overpass.private.coffee/api/interpreter',
    ],
    demZoom: 12,              // Zoomstufe der Höhenkacheln
    snapDist: 40,             // Lücken im Netz bis zu dieser Distanz (m) überbrücken
    walkUphillMax: 15,        // max. Höhenmeter bergauf für eine Überbrückung
    connectCount: 6,          // Start/Ziel an so viele nächste Netzpunkte anbinden
    liftWalkStart: 5000,      // Start zusätzlich an Talstationen bis zu dieser Distanz (m) anbinden
    liftWalkGoal: 1500,       // Ziel zusätzlich an Bergstationen bis zu dieser Distanz (m) anbinden
    hutMaxDist: 250,          // Gastronomie zählt als Hütte, wenn so nah am Netz
    parkingMaxDist: 500,      // Parkplätze nur so nah am Netz
    speed: { ski: 7, walk: 0.9 },
    geoTimeout: 20000,        // so lange auf einen Standort warten, dann Meldung
  };

  const LIFT_TYPES = {
    cable_car: { name: 'Seilbahn', speed: 8 },
    gondola: { name: 'Gondelbahn', speed: 5 },
    mixed_lift: { name: 'Kombibahn', speed: 5 },
    chair_lift: { name: 'Sessellift', speed: 4 },
    drag_lift: { name: 'Schlepplift', speed: 3 },
    't-bar': { name: 'Schlepplift', speed: 3 },
    'j-bar': { name: 'Schlepplift', speed: 3 },
    platter: { name: 'Tellerlift', speed: 3 },
    rope_tow: { name: 'Seillift', speed: 2 },
    magic_carpet: { name: 'Förderband', speed: 1 },
  };
  const LIFT_WAIT = 90; // Sekunden Wartezeit pro Liftfahrt (für die Routenwahl)

  const DIFF = {
    blue: { color: '#2f8cff', word: 'blau' },
    red: { color: '#ff3b3b', word: 'rot' },
    black: { color: '#000000', word: 'schwarz' },
    unknown: { color: '#7d8794', word: 'ohne Farbe' },
  };

  // ------------------------------------------------------------------
  // Zustand & DOM
  // ------------------------------------------------------------------
  const state = {
    me: null, meMarker: null, firstFix: false,
    shared: null, sharedMarker: null, autoRouted: false,
    loading: false, loadCenter: null, loadToken: 0,
    graph: null, data: null,
    dataLayer: null, routeLayer: null, goalMarker: null, selectedEl: null,
  };
  const $ = (id) => document.getElementById(id);
  const els = {
    status: $('status'), sheet: $('sheet'), kicker: $('sheet-kicker'), title: $('sheet-title'),
    sub: $('sheet-sub'), body: $('sheet-body'), close: $('sheet-close'), toast: $('toast'),
    locate: $('btn-locate'), share: $('btn-share'),
  };

  // ------------------------------------------------------------------
  // Karte
  // ------------------------------------------------------------------
  const map = L.map('map', { zoomControl: false, preferCanvas: true }).setView([47.1, 11.2], 7);
  map.attributionControl.setPrefix('<a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>');
  // OSM-Standardkacheln, per CSS-Filter abgedunkelt (siehe style.css)
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    className: 'dark-tiles',
    attribution:
      '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>-Mitwirkende' +
      ' · Höhen: <a href="https://github.com/tilezen/joerd/blob/master/docs/attribution.md" target="_blank" rel="noopener">Mapzen Terrain Tiles</a>',
  }).addTo(map);

  map.createPane('pistes').style.zIndex = 410;
  map.createPane('lifts').style.zIndex = 420;
  map.createPane('route').style.zIndex = 430;
  const rPistes = L.canvas({ pane: 'pistes' });
  const rLifts = L.canvas({ pane: 'lifts', tolerance: 14 });
  const rRoute = L.canvas({ pane: 'route' });

  // ------------------------------------------------------------------
  // UI-Helfer
  // ------------------------------------------------------------------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function setStatus(text, { spin = false, error = false } = {}) {
    if (!text) { els.status.hidden = true; return; }
    els.status.hidden = false;
    els.status.className = 'status' + (error ? ' error' : '');
    els.status.innerHTML = (spin ? '<span class="spin"></span>' : '') + '<span>' + esc(text) + '</span>';
  }

  let toastTimer = null;
  function toast(text) {
    els.toast.textContent = text;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { els.toast.hidden = true; }, 2600);
  }

  function showSheet({ kicker = '', title = '', sub = '', body = '' }) {
    els.kicker.textContent = kicker;
    els.title.textContent = title;
    els.sub.textContent = sub;
    els.sub.hidden = !sub;
    els.body.innerHTML = body;
    els.sheet.hidden = false;
    document.body.classList.add('sheet-open');
    updateSheetHeight();
  }
  function hideSheet() {
    els.sheet.hidden = true;
    document.body.classList.remove('sheet-open');
  }
  function updateSheetHeight() {
    document.documentElement.style.setProperty('--sheet-h', els.sheet.hidden ? '0px' : els.sheet.offsetHeight + 'px');
  }
  if ('ResizeObserver' in window) new ResizeObserver(updateSheetHeight).observe(els.sheet);

  els.close.addEventListener('click', () => {
    hideSheet();
    clearRoute();
  });

  const fmtDist = (m) => (m >= 1000 ? (m / 1000).toFixed(1).replace('.', ',') + ' km' : Math.max(10, Math.round(m / 10) * 10) + ' m');

  // ------------------------------------------------------------------
  // Geometrie
  // ------------------------------------------------------------------
  const RAD = Math.PI / 180;
  function dist(aLat, aLon, bLat, bLon) {
    const x = (bLon - aLon) * RAD * Math.cos(((aLat + bLat) / 2) * RAD);
    const y = (bLat - aLat) * RAD;
    return Math.sqrt(x * x + y * y) * 6371000;
  }
  function polyLen(coords) {
    let s = 0;
    for (let i = 1; i < coords.length; i++) s += dist(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
    return s;
  }

  // Einfaches Raster für Nachbarsuche
  class Grid {
    constructor(lat0, cell = 50) {
      this.cell = cell;
      this.dLat = cell / 111320;
      this.dLon = cell / (111320 * Math.cos(lat0 * RAD));
      this.m = new Map();
    }
    key(i, j) { return i + ':' + j; }
    add(n) {
      const k = this.key(Math.floor(n.lat / this.dLat), Math.floor(n.lon / this.dLon));
      let a = this.m.get(k);
      if (!a) this.m.set(k, (a = []));
      a.push(n);
    }
    near(lat, lon, r) {
      const ci = Math.floor(lat / this.dLat), cj = Math.floor(lon / this.dLon);
      const k = Math.ceil(r / this.cell);
      const out = [];
      for (let i = ci - k; i <= ci + k; i++) {
        for (let j = cj - k; j <= cj + k; j++) {
          const a = this.m.get(this.key(i, j));
          if (!a) continue;
          for (const n of a) {
            const d = dist(lat, lon, n.lat, n.lon);
            if (d <= r) out.push({ n, d });
          }
        }
      }
      return out;
    }
  }

  // ------------------------------------------------------------------
  // Höhendaten (Terrarium-Kacheln)
  // ------------------------------------------------------------------
  class Dem {
    constructor(z) { this.z = z; this.tiles = new Map(); }
    xy(lat, lon) {
      const n = 2 ** this.z;
      const x = ((lon + 180) / 360) * n;
      const lr = lat * RAD;
      const y = ((1 - Math.log(Math.tan(lr) + 1 / Math.cos(lr)) / Math.PI) / 2) * n;
      return [x, y];
    }
    async load(points) {
      const keys = new Set();
      for (const [lat, lon] of points) {
        const [x, y] = this.xy(lat, lon);
        keys.add(Math.floor(x) + '/' + Math.floor(y));
      }
      await Promise.all([...keys].map((k) => this.loadTile(k)));
    }
    loadTile(k) {
      return new Promise((resolve) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          try {
            const c = document.createElement('canvas');
            c.width = c.height = 256;
            const ctx = c.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(img, 0, 0);
            this.tiles.set(k, ctx.getImageData(0, 0, 256, 256).data);
          } catch (e) { /* ohne Höhe weiter */ }
          resolve();
        };
        img.onerror = () => resolve();
        img.src = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${this.z}/${k}.png`;
      });
    }
    elev(lat, lon) {
      const [x, y] = this.xy(lat, lon);
      const fx = Math.floor(x), fy = Math.floor(y);
      const d = this.tiles.get(fx + '/' + fy);
      if (!d) return null;
      const px = Math.min(255, Math.floor((x - fx) * 256));
      const py = Math.min(255, Math.floor((y - fy) * 256));
      const i = (py * 256 + px) * 4;
      return d[i] * 256 + d[i + 1] + d[i + 2] / 256 - 32768;
    }
  }

  // ------------------------------------------------------------------
  // OSM-Daten laden
  // ------------------------------------------------------------------
  function buildQuery(lat, lon, r) {
    const a = `(around:${Math.round(r)},${lat.toFixed(5)},${lon.toFixed(5)})`;
    return `[out:json][timeout:90];
(
  way["piste:type"~"downhill"]${a};
  way["aerialway"]${a};
);
out body geom;
node["aerialway"="station"]${a};
out body;
relation["piste:type"~"downhill"]${a};
out body;
(
  nwr["tourism"~"^(alpine_hut|wilderness_hut)$"]${a};
  nwr["amenity"~"^(restaurant|cafe|bar|pub|fast_food|biergarten)$"]${a};
  nwr["amenity"="parking"]${a};
);
out center tags;`;
  }

  async function fetchOverpass(query) {
    let lastErr = null;
    for (let round = 0; round < 4; round++) {
      if (round > 0) {
        setStatus('OSM-Server ausgelastet, neuer Versuch …', { spin: true });
        await new Promise((r) => setTimeout(r, 2000 * 2 ** (round - 1)));
      }
      for (const url of CFG.overpass) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 100000);
        try {
          const res = await fetch(url, {
            method: 'POST',
            body: 'data=' + encodeURIComponent(query),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
            signal: ctrl.signal,
          });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const json = await res.json();
          if (!json.elements || (json.remark && /runtime error|timed out/i.test(json.remark))) {
            throw new Error(json.remark || 'Ungültige Antwort');
          }
          return json;
        } catch (e) {
          lastErr = e;
        } finally {
          clearTimeout(timer);
        }
      }
    }
    throw lastErr || new Error('Overpass nicht erreichbar');
  }

  function diffOf(d) {
    switch (d) {
      case 'novice': case 'easy': return 'blue';
      case 'intermediate': return 'red';
      case 'advanced': case 'expert': case 'freeride': case 'extreme': return 'black';
      default: return 'unknown';
    }
  }

  function parse(json) {
    const pistes = [], areas = [], lifts = [], rels = [], pois = [];
    const stations = new Set();
    for (const el of json.elements) {
      const t = el.tags || {};
      if (el.type === 'way' && el.geometry && el.nodes) {
        const geom = el.geometry.map((g) => [g.lat, g.lon]);
        if (t['piste:type'] && /downhill/.test(t['piste:type'])) {
          const closed = el.nodes.length > 3 && el.nodes[0] === el.nodes[el.nodes.length - 1];
          if (t.area === 'yes' || (closed && t.area !== 'no')) areas.push({ id: el.id, geom, tags: t });
          else pistes.push({ id: el.id, nodes: el.nodes.slice(), geom, tags: t });
        } else if (t.aerialway && LIFT_TYPES[t.aerialway] && el.nodes.length >= 2) {
          lifts.push({ id: el.id, nodes: el.nodes, geom, tags: t });
        }
        continue;
      }
      if (el.type === 'node' && t.aerialway === 'station') stations.add(el.id);
      if (el.type === 'relation' && t['piste:type']) { rels.push(el); continue; }
      const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
      if (lat == null || lon == null) continue;
      if (/^(alpine_hut|wilderness_hut)$/.test(t.tourism || '') ||
          /^(restaurant|cafe|bar|pub|fast_food|biergarten)$/.test(t.amenity || '')) {
        pois.push({ kind: 'hut', key: el.type + el.id, lat, lon, tags: t });
      } else if (t.amenity === 'parking' && !/^(private|no)$/.test(t.access || '')) {
        pois.push({ kind: 'parking', key: el.type + el.id, lat, lon, tags: t });
      }
    }

    // Name/Nummer/Schwierigkeit aus Pisten-Relationen übernehmen
    const relTags = new Map();
    for (const r of rels) {
      for (const m of r.members || []) if (m.type === 'way' && !relTags.has(m.ref)) relTags.set(m.ref, r.tags || {});
    }
    for (const p of [...pistes, ...areas]) {
      const t = p.tags, rt = relTags.get(p.id) || {};
      p.diff = diffOf(t['piste:difficulty'] || rt['piste:difficulty']);
      p.ref = t['piste:ref'] || t.ref || rt['piste:ref'] || rt.ref || '';
      p.name = t['piste:name'] || t.name || rt['piste:name'] || rt.name || '';
    }
    for (const l of lifts) {
      l.type = LIFT_TYPES[l.tags.aerialway];
      l.name = l.tags.name || '';
      l.label = l.name || l.type.name;
    }
    return { pistes, areas, lifts, stations, pois };
  }

  function parseDuration(v) {
    if (!v) return null;
    let m;
    if ((m = /^(\d+(?:\.\d+)?)$/.exec(v))) return parseFloat(m[1]) * 60;
    if ((m = /^(\d+):(\d{1,2})$/.exec(v))) return (parseInt(m[1], 10) * 60 + parseInt(m[2], 10)) * 60;
    if ((m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(v))) return (+(m[1] || 0)) * 3600 + (+(m[2] || 0)) * 60 + (+(m[3] || 0));
    return null;
  }

  // ------------------------------------------------------------------
  // Wegenetz
  // ------------------------------------------------------------------
  function buildGraph(data, dem, lat0) {
    const N = new Map();
    const node = (id, c) => {
      let n = N.get(id);
      if (!n) N.set(id, (n = { id, lat: c[0], lon: c[1], out: [], ele: undefined }));
      return n;
    };
    const ele = (n) => {
      if (n.ele === undefined) n.ele = dem.elev(n.lat, n.lon);
      return n.ele;
    };

    // Pisten: nur bergab. Richtung per Höhe, sonst OSM-Zeichenrichtung.
    for (const p of data.pistes) {
      const a = p.geom[0], b = p.geom[p.geom.length - 1];
      const e0 = dem.elev(a[0], a[1]), e1 = dem.elev(b[0], b[1]);
      if (e0 != null && e1 != null && Math.abs(e0 - e1) >= 5 && e1 > e0) {
        p.nodes.reverse();
        p.geom.reverse();
      }
      for (let i = 0; i < p.nodes.length - 1; i++) {
        const u = node(p.nodes[i], p.geom[i]), v = node(p.nodes[i + 1], p.geom[i + 1]);
        if (u === v) continue;
        const coords = [p.geom[i], p.geom[i + 1]];
        const len = polyLen(coords);
        u.out.push({ to: v, kind: 'piste', way: p, len, cost: len / CFG.speed.ski, coords });
      }
      p.startNode = N.get(p.nodes[0]);
      p.endNode = N.get(p.nodes[p.nodes.length - 1]);
    }

    // Lifte: nur in Fahrtrichtung (OSM: Tal → Berg), Ein-/Ausstieg nur an Stationen
    for (const l of data.lifts) {
      const stops = [0];
      for (let i = 1; i < l.nodes.length - 1; i++) if (data.stations.has(l.nodes[i])) stops.push(i);
      stops.push(l.nodes.length - 1);
      const total = polyLen(l.geom);
      const dur = parseDuration(l.tags.duration);
      l.stopNodes = stops.map((i) => node(l.nodes[i], l.geom[i]));
      for (let s = 0; s < stops.length - 1; s++) {
        const coords = l.geom.slice(stops[s], stops[s + 1] + 1);
        const len = polyLen(coords);
        const ride = dur ? dur * (len / (total || 1)) : len / l.type.speed;
        const u = l.stopNodes[s], v = l.stopNodes[s + 1];
        if (u === v) continue;
        u.out.push({ to: v, kind: 'lift', way: l, len, cost: ride + LIFT_WAIT, coords });
      }
      l.bottom = l.stopNodes[0];
    }

    const nodes = [...N.values()];
    const grid = new Grid(lat0);
    for (const n of nodes) grid.add(n);

    // Lücken überbrücken: Liftstationen und Pistenenden mit nahen Netzpunkten verbinden
    const linked = new Set();
    const hasEdge = (u, v) => u.out.some((e) => e.to === v);
    const addWalk = (u, v, d) => {
      const eu = ele(u), ev = ele(v);
      if (eu != null && ev != null && ev - eu > CFG.walkUphillMax) return;
      if (hasEdge(u, v)) return;
      u.out.push({ to: v, kind: 'walk', len: d, cost: d / CFG.speed.walk, coords: [[u.lat, u.lon], [v.lat, v.lon]] });
    };
    const anchors = new Set();
    for (const p of data.pistes) { anchors.add(p.startNode); anchors.add(p.endNode); }
    for (const l of data.lifts) for (const s of l.stopNodes) anchors.add(s);
    for (const a of anchors) {
      if (!a) continue;
      for (const { n: b, d } of grid.near(a.lat, a.lon, CFG.snapDist)) {
        if (b === a) continue;
        const key = a.id < b.id ? a.id + '-' + b.id : b.id + '-' + a.id;
        if (linked.has(key)) continue;
        linked.add(key);
        addWalk(a, b, d);
        addWalk(b, a, d);
      }
    }

    // Ein-/Ausstiegsstationen der Lifte (für die Anbindung von Start und Ziel)
    const boardNodes = new Set(), arriveNodes = new Set();
    for (const n of nodes) for (const e of n.out) if (e.kind === 'lift') { boardNodes.add(n); arriveNodes.add(e.to); }

    return { nodes, grid, N, boardNodes: [...boardNodes], arriveNodes: [...arriveNodes] };
  }

  // ------------------------------------------------------------------
  // Routing (Dijkstra)
  // ------------------------------------------------------------------
  class Heap {
    constructor() { this.a = []; }
    get size() { return this.a.length; }
    push(item) {
      const a = this.a; a.push(item);
      let i = a.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (a[p][0] <= a[i][0]) break;
        [a[p], a[i]] = [a[i], a[p]]; i = p;
      }
    }
    pop() {
      const a = this.a, top = a[0], last = a.pop();
      if (a.length) {
        a[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < a.length && a[l][0] < a[m][0]) m = l;
          if (r < a.length && a[r][0] < a[m][0]) m = r;
          if (m === i) break;
          [a[m], a[i]] = [a[i], a[m]]; i = m;
        }
      }
      return top;
    }
  }

  // Nächstgelegene Netzpunkte (Start/Ziel liegen oft neben der Piste)
  function nearestNodes(g, lat, lon, k) {
    let r = 150, found = [];
    while (r <= 6000) {
      found = g.grid.near(lat, lon, r);
      if (found.length >= k) break;
      r *= 2;
    }
    if (!found.length) {
      found = g.nodes.map((n) => ({ n, d: dist(lat, lon, n.lat, n.lon) }));
    }
    found.sort((a, b) => a.d - b.d);
    const nearest = found.slice(0, k);
    // nur Punkte, die nicht wesentlich weiter weg sind als der nächste
    const lim = nearest.length ? nearest[0].d + 150 : 0;
    return nearest.filter((x) => x.d <= lim);
  }

  // Nächste Punkte aus einer Liste (z. B. Talstationen) bis maxDist
  function nearestOf(list, lat, lon, k, maxDist) {
    return list
      .map((n) => ({ n, d: dist(lat, lon, n.lat, n.lon) }))
      .filter((x) => x.d <= maxDist)
      .sort((a, b) => a.d - b.d)
      .slice(0, k);
  }
  function mergeCandidates(...lists) {
    const m = new Map();
    for (const l of lists) for (const x of l) if (!m.has(x.n) || x.d < m.get(x.n).d) m.set(x.n, x);
    return [...m.values()];
  }

  function findRoute(g, from, goal) {
    // Start: nächste Netzpunkte + nächste Talstationen (falls die nahen Punkte eine Sackgasse sind,
    // z. B. das Ende der Talabfahrt im Ort)
    const starts = mergeCandidates(
      nearestNodes(g, from.lat, from.lng, CFG.connectCount),
      nearestOf(g.boardNodes, from.lat, from.lng, 4, CFG.liftWalkStart),
    );
    let ends;
    if (goal.node) ends = [{ n: goal.node, d: 0 }];
    else {
      // Ziel: nächste Netzpunkte + nächste Bergstationen (falls die nahen Punkte nur Pistenanfänge sind)
      ends = mergeCandidates(
        nearestNodes(g, goal.latlng.lat, goal.latlng.lng, CFG.connectCount),
        nearestOf(g.arriveNodes, goal.latlng.lat, goal.latlng.lng, 4, CFG.liftWalkGoal),
      );
    }
    if (!starts.length || !ends.length) return null;

    const endCost = new Map(ends.map((e) => [e.n, e]));
    const dist = new Map(), prev = new Map(), done = new Set();
    const heap = new Heap();
    for (const s of starts) {
      const c = s.d / CFG.speed.walk;
      if (!dist.has(s.n) || c < dist.get(s.n)) {
        dist.set(s.n, c);
        prev.set(s.n, { start: s });
        heap.push([c, s.n]);
      }
    }
    let best = Infinity, bestEnd = null;
    while (heap.size) {
      const [c, u] = heap.pop();
      if (done.has(u)) continue;
      done.add(u);
      if (c >= best) break;
      const e = endCost.get(u);
      if (e) {
        const total = c + e.d / CFG.speed.walk;
        if (total < best) { best = total; bestEnd = e; }
      }
      for (const edge of u.out) {
        const nc = c + edge.cost;
        if (nc < (dist.get(edge.to) ?? Infinity)) {
          dist.set(edge.to, nc);
          prev.set(edge.to, { edge, from: u });
          heap.push([nc, edge.to]);
        }
      }
    }
    if (!bestEnd) return null;

    // Pfad zurückverfolgen
    const edges = [];
    let cur = bestEnd.n, startInfo = null;
    for (;;) {
      const p = prev.get(cur);
      if (p.start) { startInfo = p.start; break; }
      edges.push(p.edge);
      cur = p.from;
    }
    edges.reverse();
    const sN = startInfo.n, eN = bestEnd.n;
    const full = [];
    full.push({ kind: 'walk', len: startInfo.d, coords: [[from.lat, from.lng], [sN.lat, sN.lon]] });
    full.push(...edges);
    if (!goal.node) full.push({ kind: 'walk', len: bestEnd.d, coords: [[eN.lat, eN.lon], [goal.latlng.lat, goal.latlng.lng]] });
    return full;
  }

  // Schritte zusammenfassen: Piste 3 → Lift → Piste 4
  function pisteTitle(p) {
    if (p.ref) return 'Piste ' + p.ref + (p.name && p.name !== p.ref ? ' · ' + p.name : '');
    if (p.name) return p.name;
    return 'Piste (' + DIFF[p.diff].word + ')';
  }
  function buildSteps(edges) {
    const groups = [];
    for (const e of edges) {
      let key;
      if (e.kind === 'piste') key = 'p|' + (e.way.ref || e.way.name || '') + '|' + e.way.diff + '|' + ((e.way.ref || e.way.name) ? '' : e.way.id);
      else if (e.kind === 'lift') key = 'l|' + e.way.id;
      else key = 'w';
      const last = groups[groups.length - 1];
      if (last && last.key === key) {
        last.len += e.len;
        last.edges.push(e);
      } else {
        groups.push({ key, kind: e.kind, way: e.way, len: e.len, edges: [e] });
      }
    }
    // Unbenannte Pisten gleicher Farbe hintereinander zusammenfassen
    const merged = [];
    for (const g of groups) {
      const last = merged[merged.length - 1];
      if (last && g.kind === 'piste' && last.kind === 'piste' && !g.way.ref && !g.way.name &&
          !last.way.ref && !last.way.name && g.way.diff === last.way.diff) {
        last.len += g.len; last.edges.push(...g.edges);
      } else merged.push(g);
    }
    // Sehr kurze Pisten-/Fußstücke nicht als eigenen Schritt aufführen (auf der Karte bleiben sie sichtbar)
    const steps = merged.filter((g) => g.kind === 'lift' || g.len >= 40);
    // Danach gleiche Nachbarn erneut zusammenführen
    const out = [];
    for (const s of steps) {
      const last = out[out.length - 1];
      if (last && last.key === s.key && s.kind !== 'walk') { last.len += s.len; last.edges.push(...s.edges); }
      else out.push({ ...s });
    }
    return out;
  }

  // ------------------------------------------------------------------
  // Darstellung der Daten
  // ------------------------------------------------------------------
  const HUT_SVG = '<svg viewBox="0 0 24 24" width="17" height="17"><path d="M3 12 12 4l9 8" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 11v8h12v-8" fill="currentColor"/></svg>';

  function drawData(data) {
    if (state.dataLayer) state.dataLayer.remove();
    const layer = L.layerGroup().addTo(map);
    state.dataLayer = layer;

    for (const a of data.areas) {
      L.polygon(a.geom, { renderer: rPistes, interactive: false, color: DIFF[a.diff].color, weight: 1, opacity: 0.35, fillOpacity: 0.12 }).addTo(layer);
    }
    // Schwarze Pisten erhalten auf dunkler Karte einen hellen Rand
    for (const p of data.pistes) {
      if (p.diff === 'black') {
        L.polyline(p.geom, { renderer: rPistes, interactive: false, color: '#d9dee5', weight: 6.5, opacity: 0.95 }).addTo(layer);
        L.polyline(p.geom, { renderer: rPistes, interactive: false, color: '#000', weight: 3.5 }).addTo(layer);
      } else {
        L.polyline(p.geom, { renderer: rPistes, interactive: false, color: DIFF[p.diff].color, weight: 4, opacity: 0.95 }).addTo(layer);
      }
    }
    for (const l of data.lifts) {
      const target = () => ({ type: 'lift', kicker: 'Route zum Lift', name: l.label, node: l.bottom, latlng: L.latLng(l.bottom.lat, l.bottom.lon), sub: 'Ziel: Talstation' });
      L.polyline(l.geom, { renderer: rLifts, interactive: false, color: '#0b0f14', weight: 6 }).addTo(layer);
      const line = L.polyline(l.geom, { renderer: rLifts, color: '#ffd23f', weight: 2.5 }).addTo(layer);
      line.on('click', (ev) => { L.DomEvent.stop(ev); selectTarget(target()); });
      for (const s of l.stopNodes) {
        const c = L.circleMarker([s.lat, s.lon], { renderer: rLifts, radius: 4.5, color: '#0b0f14', weight: 2, fillColor: '#ffd23f', fillOpacity: 1 }).addTo(layer);
        c.on('click', (ev) => { L.DomEvent.stop(ev); selectTarget(target()); });
      }
    }
    for (const poi of data.pois) {
      const isHut = poi.kind === 'hut';
      const icon = L.divIcon({
        className: '',
        html: `<div class="poi ${isHut ? 'poi-hut' : 'poi-park'}">${isHut ? HUT_SVG : 'P'}</div>`,
        iconSize: [30, 30], iconAnchor: [15, 15],
      });
      const m = L.marker([poi.lat, poi.lon], { icon, keyboard: false, title: poi.tags.name || '' }).addTo(layer);
      m.on('click', () => {
        selectTarget({
          type: poi.kind,
          kicker: isHut ? 'Route zur Hütte' : 'Route zum Parkplatz',
          name: poi.tags.name || (isHut ? 'Hütte' : 'Parkplatz'),
          latlng: L.latLng(poi.lat, poi.lon),
          el: m.getElement()?.firstChild,
        });
      });
    }
  }

  // ------------------------------------------------------------------
  // Laden & Aufbau
  // ------------------------------------------------------------------
  async function loadArea() {
    let center = state.me || state.shared;
    if (!center || state.loading) return;
    let radius = CFG.radius;
    if (state.me && state.shared) {
      const d = state.me.distanceTo(state.shared);
      if (d > radius - 3000 && d < 30000) {
        center = L.latLng((state.me.lat + state.shared.lat) / 2, (state.me.lng + state.shared.lng) / 2);
        radius = Math.min(d / 2 + 4000, 20000);
      }
    }
    state.loading = true;
    const token = ++state.loadToken;
    try {
      setStatus('Lade Skigebiet aus OpenStreetMap …', { spin: true });
      const json = await fetchOverpass(buildQuery(center.lat, center.lng, radius));
      if (token !== state.loadToken) return;
      const data = parse(json);
      if (!data.pistes.length && !data.lifts.length) {
        state.loadCenter = center;
        state.graph = null;
        if (state.dataLayer) state.dataLayer.remove();
        setStatus('Hier in der Nähe wurde kein Skigebiet gefunden.', { error: true });
        return;
      }
      setStatus('Berechne Wegenetz …', { spin: true });
      const dem = new Dem(CFG.demZoom);
      const pts = [];
      for (const p of data.pistes) { pts.push(p.geom[0], p.geom[p.geom.length - 1]); }
      for (const l of data.lifts) { pts.push(l.geom[0], l.geom[l.geom.length - 1]); }
      await dem.load(pts);
      const graph = buildGraph(data, dem, center.lat);

      // Hütten & Parkplätze nur in der Nähe des Skigebiets
      data.pois = data.pois.filter((p) => {
        const r = p.kind === 'hut' ? CFG.hutMaxDist : CFG.parkingMaxDist;
        return graph.grid.near(p.lat, p.lon, r).length > 0;
      });

      state.data = data;
      state.graph = graph;
      state.loadCenter = center;
      drawData(data);
      setStatus('');
      maybeAutoRoute();
    } catch (e) {
      console.error(e);
      setStatus('Kartendaten konnten nicht geladen werden. Bitte später neu öffnen.', { error: true });
    } finally {
      if (token === state.loadToken) state.loading = false;
    }
  }

  // ------------------------------------------------------------------
  // Route anzeigen
  // ------------------------------------------------------------------
  function clearRoute() {
    if (state.routeLayer) { state.routeLayer.remove(); state.routeLayer = null; }
    if (state.goalMarker) { state.goalMarker.remove(); state.goalMarker = null; }
    if (state.selectedEl) { state.selectedEl.classList.remove('selected'); state.selectedEl = null; }
  }

  function selectTarget(t) {
    clearRoute();
    if (t.el) { t.el.classList.add('selected'); state.selectedEl = t.el; }
    if (t.type === 'lift') {
      state.goalMarker = L.marker(t.latlng, {
        icon: L.divIcon({ className: '', html: '<div class="goal-ring"></div>', iconSize: [22, 22], iconAnchor: [11, 11] }),
        interactive: false, keyboard: false,
      }).addTo(map);
    }
    if (!state.graph) {
      showSheet({ kicker: t.kicker, title: t.name, body: '<p class="msg">Die Pisten und Lifte werden noch geladen. Bitte einen Moment warten und das Ziel erneut antippen.</p>' });
      return;
    }
    if (!state.me) {
      showSheet({ kicker: t.kicker, title: t.name, body: '<p class="msg">Dein Standort ist noch nicht bekannt. Bitte den Standortzugriff erlauben, dann wird die Route berechnet.</p>' });
      return;
    }
    const edges = findRoute(state.graph, state.me, t);
    if (!edges) {
      showSheet({ kicker: t.kicker, title: t.name, body: '<p class="msg error">Keine Route gefunden. Wahrscheinlich fehlen in OpenStreetMap Verbindungen zwischen Pisten und Liften, oder das Ziel liegt außerhalb des geladenen Gebiets.</p>' });
      return;
    }
    const steps = buildSteps(edges);
    const total = edges.reduce((s, e) => s + (e.len || 0), 0);
    const lifts = steps.filter((s) => s.kind === 'lift').length;
    showSheet({
      kicker: t.kicker,
      title: t.name,
      sub: (t.sub ? t.sub + ' · ' : '') + fmtDist(total) + (lifts ? ` · ${lifts} ${lifts === 1 ? 'Lift' : 'Lifte'}` : ''),
      body: stepsHtml(steps, t),
    });
    drawRoute(edges);
  }

  function stepsHtml(steps, t) {
    const li = steps.map((s) => {
      if (s.kind === 'piste') {
        const p = s.way;
        const badge = p.ref && p.ref.length <= 3 ? esc(p.ref) : '↓';
        return `<li class="step"><div class="step-ico ${p.diff}">${badge}</div><div class="step-main"><div class="step-title">${esc(pisteTitle(p))}</div><div class="step-meta">Abfahrt ${DIFF[p.diff].word} · ${fmtDist(s.len)}</div></div></li>`;
      }
      if (s.kind === 'lift') {
        const l = s.way;
        const title = l.name ? l.name : l.type.name;
        const meta = (l.name ? l.type.name + ' · ' : '') + 'Bergfahrt · ' + fmtDist(s.len);
        return `<li class="step"><div class="step-ico lift">↑</div><div class="step-main"><div class="step-title">${esc(title)}</div><div class="step-meta">${esc(meta)}</div></div></li>`;
      }
      return `<li class="step"><div class="step-ico walk">⋯</div><div class="step-main"><div class="step-title">Zu Fuß</div><div class="step-meta">${fmtDist(s.len)}</div></div></li>`;
    });
    li.push(`<li class="step"><div class="step-ico goal">★</div><div class="step-main"><div class="step-title">${esc(t.name)}</div><div class="step-meta">Ziel erreicht</div></div></li>`);
    return `<ol class="steps">${li.join('')}</ol>`;
  }

  // Route hervorheben (alle Kanten, auch kurze Fußwege) und Karte darauf ausrichten
  function drawRoute(edges) {
    const layer = L.layerGroup().addTo(map);
    state.routeLayer = layer;
    const glow = [], walks = [];
    let segment = [];
    const flush = () => { if (segment.length > 1) glow.push(segment); segment = []; };
    for (const e of edges) {
      if (e.kind === 'walk') {
        flush();
        walks.push(e.coords);
      } else {
        if (segment.length) {
          const last = segment[segment.length - 1];
          if (last[0] !== e.coords[0][0] || last[1] !== e.coords[0][1]) { flush(); }
        }
        if (!segment.length) segment.push(...e.coords);
        else segment.push(...e.coords.slice(1));
      }
    }
    flush();
    for (const w of walks) L.polyline(w, { renderer: rRoute, interactive: false, color: '#c8ff2e', weight: 4, dashArray: '2 9', lineCap: 'round' }).addTo(layer);
    for (const g of glow) {
      L.polyline(g, { renderer: rRoute, interactive: false, color: '#c8ff2e', weight: 16, opacity: 0.22, lineJoin: 'round' }).addTo(layer);
      L.polyline(g, { renderer: rRoute, interactive: false, color: '#c8ff2e', weight: 6, opacity: 1, lineJoin: 'round', lineCap: 'round' }).addTo(layer);
    }
    const all = edges.flatMap((e) => e.coords);
    if (all.length) {
      const sheetH = els.sheet.hidden ? 0 : els.sheet.offsetHeight;
      map.fitBounds(L.latLngBounds(all), { paddingTopLeft: [30, 80], paddingBottomRight: [80, sheetH + 30], maxZoom: 16 });
    }
  }

  // ------------------------------------------------------------------
  // GPS-Standort
  // ------------------------------------------------------------------
  function onPos(p) {
    const ll = L.latLng(p.coords.latitude, p.coords.longitude);
    state.me = ll;
    if (!state.meMarker) {
      state.meMarker = L.marker(ll, {
        icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [20, 20], iconAnchor: [10, 10] }),
        interactive: false, keyboard: false, zIndexOffset: 1000,
      }).addTo(map);
    } else {
      state.meMarker.setLatLng(ll);
    }
    if (!state.firstFix) {
      state.firstFix = true;
      clearTimeout(state.geoTimer);
      if (!state.shared) map.setView(ll, 14);
      state.loadToken++; // ggf. laufendes Laden um geteilten Punkt verwerfen
      state.loading = false;
      loadArea();
      return;
    }
    if (state.loadCenter && !state.loading && ll.distanceTo(state.loadCenter) > CFG.reloadDist) loadArea();
    else maybeAutoRoute();
  }

  const GEO_MSG = {
    denied: 'Kein Standortzugriff. Bitte im Browser erlauben (am Mac zusätzlich: Systemeinstellungen → Datenschutz & Sicherheit → Ortungsdienste).',
    unavailable: 'Standort nicht verfügbar. Sind die Ortungsdienste am Gerät eingeschaltet?',
    timeout: 'Kein Standort gefunden. Bitte Ortungsdienste prüfen oder unter freien Himmel gehen. Die Suche läuft im Hintergrund weiter.',
  };

  // Kein Standort: klare Meldung statt endlos zu laden; die Suche läuft weiter
  function geoFailed(msg) {
    if (state.me) return;
    clearTimeout(state.geoTimer);
    setStatus(msg, { error: true });
    if (state.shared && !state.graph && !state.loading) loadArea();
  }

  function onPosErr(err) {
    if (state.me) return;
    if (err.code === 1) geoFailed(GEO_MSG.denied);
    else if (err.code === 2) geoFailed(GEO_MSG.unavailable);
    else geoFailed(GEO_MSG.timeout);
  }

  function startGeo() {
    if (!('geolocation' in navigator)) {
      geoFailed('Dein Browser liefert keinen Standort.');
      return;
    }
    setStatus('Suche GPS-Standort …', { spin: true });
    // Falls der Browser gar nicht antwortet (z. B. Abfrage nie beantwortet)
    state.geoTimer = setTimeout(() => geoFailed(GEO_MSG.timeout), CFG.geoTimeout);
    navigator.geolocation.watchPosition(onPos, onPosErr, { enableHighAccuracy: true, maximumAge: 5000, timeout: CFG.geoTimeout });
  }

  // Testmodus: ?test=47.70,14.15 simuliert einen festen Standort (ohne GPS)
  function readTestPos() {
    const v = new URLSearchParams(location.search).get('test');
    const m = v && /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(v);
    if (!m) return null;
    const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return null;
    return { lat, lon };
  }

  els.locate.addEventListener('click', () => {
    if (state.me) map.setView(state.me, Math.max(map.getZoom(), 15));
    else toast('Standort noch nicht bekannt');
  });

  // ------------------------------------------------------------------
  // Standort teilen (Link, kein Server)
  // ------------------------------------------------------------------
  function shareUrl(ll) {
    return location.origin + location.pathname + '#ziel=' + ll.lat.toFixed(5) + ',' + ll.lng.toFixed(5);
  }

  els.share.addEventListener('click', async () => {
    if (!state.me) { toast('Standort noch nicht bekannt'); return; }
    const url = shareUrl(state.me);
    const text = 'Hier bin ich. Öffne den Link, um zu mir navigiert zu werden:';
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Mein Standort', text, url });
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
    }
    clearRoute();
    showSheet({
      kicker: 'Standort teilen',
      title: 'Link zu deinem Standort',
      body:
        `<input class="linkbox" id="share-link" readonly value="${esc(url)}">` +
        `<button class="btn" id="share-copy">Link kopieren</button>` +
        `<a class="btn secondary" style="text-decoration:none" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(text + ' ' + url)}">Per WhatsApp senden</a>`,
    });
    $('share-copy').addEventListener('click', async () => {
      const inp = $('share-link');
      try { await navigator.clipboard.writeText(url); }
      catch (e) { inp.select(); document.execCommand('copy'); }
      toast('Link kopiert');
    });
  });

  function readShared() {
    const m = /ziel=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/.exec(location.hash);
    if (!m) return null;
    const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return null;
    return L.latLng(lat, lon);
  }

  function sharedTarget() {
    return { type: 'shared', kicker: 'Route zum geteilten Standort', name: 'Geteilter Standort', latlng: state.shared };
  }

  function setShared(ll) {
    state.shared = ll;
    state.autoRouted = false;
    if (state.sharedMarker) state.sharedMarker.remove();
    if (!ll) return;
    state.sharedMarker = L.marker(ll, {
      icon: L.divIcon({ className: '', html: '<div class="shared-pin"></div>', iconSize: [34, 34], iconAnchor: [17, 34] }),
      keyboard: false, zIndexOffset: 900, title: 'Geteilter Standort',
    }).addTo(map);
    state.sharedMarker.on('click', () => selectTarget(sharedTarget()));
    map.setView(ll, 14);
  }

  function maybeAutoRoute() {
    if (state.shared && !state.autoRouted && state.graph && state.me) {
      state.autoRouted = true;
      selectTarget(sharedTarget());
    }
  }

  window.addEventListener('hashchange', () => {
    const ll = readShared();
    if (!ll) return;
    setShared(ll);
    if (state.me && state.loadCenter && ll.distanceTo(state.loadCenter) > CFG.radius - 1000) loadArea();
    else maybeAutoRoute();
  });

  // ------------------------------------------------------------------
  // Start
  // ------------------------------------------------------------------
  setShared(readShared());
  const testPos = readTestPos();
  if (testPos) {
    document.body.classList.add('test-mode');
    toast('Testmodus: Standort simuliert');
    onPos({ coords: { latitude: testPos.lat, longitude: testPos.lon, accuracy: 5 } });
  } else {
    startGeo();
  }
})();
