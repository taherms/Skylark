// Skylark behavioural tests — plain Node, no dependencies.
// Run: node tests/skylark.test.js
//
// Loads the real app/charts/scene sources in vm contexts with browser stubs
// and exercises the behaviours the code reviews fixed: search escaping,
// refresh races and backoff, suggestion sequencing, Enter-key choice,
// null-data handling, chart gaps, and the reduced-motion scene frame.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

let failures = 0;
let total = 0;
function check(name, cond) {
  total++;
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name);
  if (!cond) failures++;
}

/* ------------------------------------------------------------------ app */
async function appTests() {
  const src = read('js/app.js');
  const tests = `
;(async () => {
  const results = [];
  const check = (name, cond) => { results.push([name, !!cond]); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let renderCalls = 0;
  const toasts = [];
  render = () => { renderCalls++; };
  scheduleAutoRefresh = () => {};
  showState = () => {};
  toast = (m) => { toasts.push(m); };

  const panel = {
    _html: '',
    classList: { add() {}, remove() {}, contains: () => false },
    set innerHTML(v) { this._html = v; },
    get innerHTML() { return this._html; },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  dom = { resultsPanel: panel, searchInput: { value: '' }, loadingTitle: { textContent: '' } };

  const okJson = (body) => ({ ok: true, status: 200, json: async () => body });

  // Search-result escaping
  renderResultsPanel([{ name: '<img src=x onerror=alert(1)>', admin1: 'A&B', country: '"C"' }], 'q');
  check('result name escaped', panel.innerHTML.includes('&lt;img') && !panel.innerHTML.includes('<img'));
  check('region escaped', panel.innerHTML.includes('A&amp;B') && panel.innerHTML.includes('&quot;C&quot;'));
  renderResultsPanel([], '<script>alert(1)</script>');
  check('empty-query escaped', panel.innerHTML.includes('&lt;script&gt;') && !panel.innerHTML.includes('<script>'));

  // fetch timeout
  globalThis.fetch = (url, opts) => new Promise((_, rej) => {
    opts.signal.addEventListener('abort', () => rej(new Error('aborted')));
  });
  let timedOut = false;
  try { await fetchWithTimeout('https://example.invalid/', {}, 30); } catch (e) { timedOut = e.message === 'aborted'; }
  check('fetch timeout aborts', timedOut);

  // loadLocation race
  let forecastCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.open-meteo.com')) {
      forecastCalls++;
      const slow = u.includes('latitude=1&') || u.includes('latitude=1%');
      await sleep(slow ? 80 : 5);
      return okJson({ current: { temperature_2m: 20 }, hourly: { time: [] } });
    }
    if (u.includes('air-quality')) return okJson({ current: { us_aqi: 10 }, hourly: { time: [], us_aqi: [] } });
    if (u.includes('swpc')) return okJson([]);
    if (u.includes('weather.gov')) return okJson({ features: [] });
    if (u.includes('weather.gc.ca')) return okJson({ features: [] });
    throw new Error('unexpected url ' + u);
  };
  renderCalls = 0;
  const p1 = loadLocation(1, 1, 'Slow City');
  const p2 = loadLocation(2, 2, 'Fast City');
  await Promise.all([p1, p2]);
  check('race keeps newest location', state.placeName === 'Fast City' && state.lat === 2);
  check('race renders once', renderCalls === 1);
  check('loadInFlight cleared', state.loadInFlight === false);

  // Refresh failure backoff + recovery
  globalThis.fetch = async () => { throw new Error('offline'); };
  toasts.length = 0;
  await refreshWeatherData();
  check('failure counted', state.refreshFailures === 1);
  check('failure toasted once', toasts.length === 1);
  refreshIfStale();
  await sleep(20);
  check('backoff blocks immediate retry', state.refreshFailures === 1);
  state.lastAttemptAt = Date.now() - 31000;
  refreshIfStale();
  await sleep(30);
  check('retry after backoff', state.refreshFailures === 2);
  check('second failure not toasted', toasts.length === 1);
  state.lastAttemptAt = Date.now() - 31000;
  refreshIfStale();
  await sleep(20);
  check('60s backoff respected', state.refreshFailures === 2);
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.open-meteo.com')) return okJson({ current: { temperature_2m: 21 }, hourly: { time: [] } });
    if (u.includes('air-quality')) return okJson({ current: { us_aqi: 10 }, hourly: { time: [], us_aqi: [] } });
    if (u.includes('swpc')) return okJson([]);
    return okJson({ features: [] });
  };
  state.lastAttemptAt = Date.now() - 61000;
  refreshIfStale();
  await sleep(30);
  check('recovery resets failures', state.refreshFailures === 0);
  check('recovery toast shown', toasts.some((t) => t.includes('Back online')));

  // Suggestion race + close invalidation
  let geoCalls = 0;
  globalThis.fetch = async (url) => {
    geoCalls++;
    const slow = geoCalls === 1;
    await sleep(slow ? 80 : 5);
    return okJson({ results: [{ name: slow ? 'Oldtown' : 'Newtown', admin1: 'X', country: 'Y' }] });
  };
  dom.searchInput.value = 'old';
  const s1 = doSuggest('old');
  dom.searchInput.value = 'new';
  const s2 = doSuggest('new');
  await Promise.all([s1, s2]);
  check('suggestions keep newest', panel.innerHTML.includes('Newtown') && !panel.innerHTML.includes('Oldtown'));
  geoCalls = 0;
  dom.searchInput.value = 'old';
  const s3 = doSuggest('old');
  closeResults();
  await s3;
  check('closed panel stays closed', panel.innerHTML === '');

  // Demo mode is not auto-refreshed
  loadDemoWeatherPreset(DEMO_WEATHER_PRESETS[0].id, 'Lab');
  check('demo flag set', state.isDemo === true);
  let demoFetch = false;
  globalThis.fetch = async () => { demoFetch = true; throw new Error('should not fetch'); };
  await refreshWeatherData();
  refreshIfStale();
  await sleep(20);
  check('demo not refreshed', demoFetch === false);

  // Demo preset coverage: night, freezing rain, poor air
  check('preset ids unique', new Set(DEMO_WEATHER_PRESETS.map((p) => p.id)).size === DEMO_WEATHER_PRESETS.length);
  check('every preset payload has 48h series', DEMO_WEATHER_PRESETS.every((p) => {
    const q = makeDemoWeatherPayload(p);
    return q.hourly.time.length === 48 && q.hourly.temperature_2m.length === 48 && q.hourly.is_day.length === 48;
  }));
  const nightPreset = DEMO_WEATHER_PRESETS.find((p) => p.id === 'night-clear');
  const nightPayload = makeDemoWeatherPayload(nightPreset);
  check('night preset payload is night', nightPayload.current.is_day === 0 && nightPayload.hourly.is_day[0] === 0 && nightPayload.hourly.is_day[12] === 1);
  check('night preset sun/moon straddle now', Date.parse(nightPayload.daily.sunrise[0]) > Date.now()
    && Date.parse(nightPayload.daily.sunset[0]) < Date.now()
    && Date.parse(nightPayload.daily.moonrise[0]) < Date.now()
    && Date.parse(nightPayload.daily.moonset[0]) > Date.now());
  loadDemoWeatherPreset('night-clear', 'Lab');
  check('night preset uses aurora-testable latitude', state.lat === 64.8378 && state.lon === -147.7164);
  const nightAurora = auroraHourly(state.rawWeather, state.rawKp, 0, 24);
  check('night preset Kp needed is reachable', nightAurora.needed <= 4);
  check('night preset has dark hours with aurora chance', nightAurora.hours.some((h) => h.dark && h.chance > 0));
  check('day presets keep 0,0 coordinates', (() => { loadDemoWeatherPreset('warm-clear', 'Lab'); return state.lat === 0 && state.lon === 0; })());
  loadDemoWeatherPreset('freezing-rain', 'Lab');
  check('freezing rain demo alert is red', state.alerts.length === 1 && state.alerts[0].level === 'red' && state.alerts[0].id === 'demo-freezing-rain');
  check('freezing rain category is rain', weatherCodeInfo(66).category === 'rain' && weatherCodeInfo(66).label === 'Freezing rain');
  loadDemoWeatherPreset('storm-windy', 'Lab');
  check('storm demo alert preserved', state.alerts.length === 1 && state.alerts[0].level === 'orange' && state.alerts[0].id === 'demo-storm-windy');
  loadDemoWeatherPreset('poor-air', 'Lab');
  check('poor-air AQI is Unhealthy', aqiCategory(state.rawAqi.current.us_aqi).label === 'Unhealthy');
  check('poor-air UV is Extreme', uvCategory(11) === 'Extreme');

  // Enter-key submit choice
  const londons = [
    { name: 'London', admin1: 'England', country: 'United Kingdom' },
    { name: 'London', admin1: 'Ontario', country: 'Canada' },
    { name: 'London', admin1: 'Ohio', country: 'United States' },
  ];
  check('multiple same-name exact matches show list', pickSubmitResult(londons, 'London').action === 'list');
  check('single exact match among others selects it',
    pickSubmitResult([{ name: 'Mississauga' }, { name: 'Mississauga Beach' }], 'mississauga').action === 'select');
  check('single non-exact result selects it', pickSubmitResult([{ name: 'Toronto' }], 'toron').action === 'select');
  check('multiple non-exact results show list',
    pickSubmitResult([{ name: 'Springfield' }, { name: 'Springvale' }], 'spring').action === 'list');
  check('no results is none', pickSubmitResult([], 'zzzz').action === 'none');
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.open-meteo.com')) return okJson({ current: { temperature_2m: 20 }, hourly: { time: [] } });
    if (u.includes('air-quality')) return okJson({ current: { us_aqi: 10 }, hourly: { time: [], us_aqi: [] } });
    if (u.includes('swpc')) return okJson([]);
    return okJson({ features: [] });
  };
  dom.searchInput.value = 'London';
  selectResult({ name: 'London', admin1: 'Ontario', country: 'Canada', latitude: 2, longitude: 2 });
  check('selectResult clears search box', dom.searchInput.value === '');
  await sleep(30);

  // Null-data handling: formatters
  check('formatTemp(null) is dash', formatTemp(null) === '—');
  check('formatWind(null) is dash', formatWind(null) === '—');
  check('formatPrecip(null) is dash', formatPrecip(null) === '—');
  check('formatPressure(null) is dash', formatPressure(null) === '—');
  check('degToCompass(null) is dash', degToCompass(null) === '—');
  check('formatTemp(21.6) still rounds', formatTemp(21.6) === 22);

  // Null-data handling: payload normalization
  const payload = normalizeWeatherPayload({
    current: { temperature_2m: 10 },
    hourly: { time: ['2026-12-04T00:00', '2026-12-04T01:00', '2026-12-04T02:00'], temperature_2m: [5, NaN, 7] },
    daily: {},
  });
  check('normalize fills missing series', Array.isArray(payload.hourly.precipitation_probability)
    && payload.hourly.precipitation_probability.length === 3
    && payload.hourly.precipitation_probability.every((v) => v === null));
  check('normalize coerces NaN to null', payload.hourly.temperature_2m[1] === null && payload.hourly.temperature_2m[2] === 7);
  check('normalize pads daily series', Array.isArray(payload.daily.temperature_2m_max) && payload.daily.temperature_2m_max[0] === null);

  // Null-data handling: chart datasets keep gaps
  state.rawWeather = normalizeWeatherPayload({
    utc_offset_seconds: 0,
    current: { temperature_2m: 10 },
    hourly: {
      time: ['2026-12-04T00:00', '2026-12-04T01:00', '2026-12-04T02:00'],
      temperature_2m: [5, null, 7], apparent_temperature: [4, null, 6],
      precipitation_probability: [10, null, 30], precipitation: [0, null, 1],
      wind_speed_10m: [10, null, 12], wind_gusts_10m: [20, null, 22],
      relative_humidity_2m: [50, null, 60], uv_index: [1, null, 2], cloud_cover: [20, null, 40],
      weather_code: [1, 1, 1], is_day: [1, 1, 1], visibility: [10000, null, 9000],
    },
    daily: {},
  });
  state.rawKp = null;
  state.lat = 43.6; state.lon = -79.6;
  const cd = buildChartDatasets(state.rawWeather.hourly, 0, null, 0);
  check('chart temp keeps null gap', cd.temp[1] === null && cd.temp[0] === 5);
  check('chart pop keeps null gap', cd.pop[1] === null);
  check('aurora chance null without Kp', cd.auroraChance.every((v) => v === null));

  // Precipitation chance split into rain vs snow
  state.rawWeather = normalizeWeatherPayload({
    utc_offset_seconds: 0,
    current: { temperature_2m: 0 },
    hourly: {
      time: ['2026-12-04T00:00', '2026-12-04T01:00', '2026-12-04T02:00', '2026-12-04T03:00', '2026-12-04T04:00', '2026-12-04T05:00', '2026-12-04T06:00'],
      temperature_2m: [10, -3, 0, -1, 5, -2, 4], apparent_temperature: [10, -3, 0, -1, 5, -2, 4],
      precipitation_probability: [80, 80, 90, 60, 60, 50, null], precipitation: [2, 3, 2, 0, 0, 0, 0],
      rain: [2, 0, 1, 0, 0, 0, 0], showers: [0, 0, 0, 0, 0, 0, 0], snowfall: [0, 3, 1, 0, 0, 0, 0],
      weather_code: [61, 71, 71, 71, 61, 3, 1],
      wind_speed_10m: [10, 10, 10, 10, 10, 10, 10], wind_gusts_10m: [20, 20, 20, 20, 20, 20, 20],
      relative_humidity_2m: [50, 50, 50, 50, 50, 50, 50], uv_index: [1, 1, 1, 1, 1, 1, 1], cloud_cover: [20, 20, 20, 20, 20, 20, 20],
      is_day: [1, 1, 1, 1, 1, 1, 1], visibility: [10000, 10000, 10000, 10000, 10000, 10000, 10000],
    },
    daily: {},
  });
  const cd2 = buildChartDatasets(state.rawWeather.hourly, 0, null, 0);
  check('rain-only hour: all rain chance', cd2.rainChance[0] === 80 && cd2.snowChance[0] === 0);
  check('snow-only hour: all snow chance', cd2.rainChance[1] === 0 && cd2.snowChance[1] === 80);
  check('mixed hour splits by amount and sums to total', cd2.rainChance[2] === 45 && cd2.snowChance[2] === 45);
  check('zero amounts fall back to snow weather code', cd2.snowChance[3] === 60 && cd2.rainChance[3] === 0);
  check('zero amounts with rain code stay rain', cd2.rainChance[4] === 60 && cd2.snowChance[4] === 0);
  check('zero amounts fall back to sub-zero temperature', cd2.snowChance[5] === 50 && cd2.rainChance[5] === 0);
  check('missing probability stays null', cd2.rainChance[6] === null && cd2.snowChance[6] === null);

  // Tooltip rows: snow hidden at 0%, rain always shown
  const tipConfig = {
    series: [
      { name: 'Chance of rain', color: '#5bc8ff', data: [0, 30] },
      { name: 'Chance of snow', color: '#f2f7fd', data: [80, 0], hideWhenZero: true },
    ],
    extraRows: [{ name: 'Precipitation', color: '#8fd0ff', data: [2.5, 0], format: (v) => v.toFixed(1) + ' mm' }],
  };
  const rowsSnow = chartTooltipRows(tipConfig, 'precip', 0);
  const rowsRain = chartTooltipRows(tipConfig, 'precip', 1);
  check('tooltip shows rain 0% and snow 80%', rowsSnow.includes('Chance of rain: <strong>0%</strong>') && rowsSnow.includes('Chance of snow: <strong>80%</strong>'));
  check('tooltip hides snow row at 0%', rowsRain.includes('Chance of rain: <strong>30%</strong>') && !rowsRain.includes('Chance of snow'));
  check('tooltip keeps precipitation amount row', rowsSnow.includes('Precipitation: <strong>2.5 mm</strong>'));

  // Trace precipitation labels: ensemble chance vs main-run amount mismatch
  check('small amount rounds to trace, not 0.0 mm', formatPrecip(0.03, 80) === 'trace');
  check('zero amount with real chance is trace possible', formatPrecip(0, 35) === 'trace possible');
  check('zero amount with low chance stays 0.0 mm', formatPrecip(0, 10) === '0.0 mm');
  check('zero amount without chance stays 0.0 mm', formatPrecip(0) === '0.0 mm');
  check('measurable amount unchanged', formatPrecip(2.5, 90) === '2.5 mm' && formatPrecip(0.1, 50) === '0.1 mm');
  check('missing amount stays dash', formatPrecip(null, 90) === '—');

  // Kp parsing tolerates a Z suffix
  globalThis.fetch = async () => okJson([{ time_tag: '2026-12-04T00:00:00Z', kp: 3.5, observed: 'predicted' }]);
  const kp = await fetchKp();
  check('Kp Z-suffix parses', kp.length === 1 && Number.isFinite(kp[0].t) && kp[0].kp === 3.5);

  // ECCC dedupe: same id prefix, different areas both survive; exact dupes collapse
  const future = new Date(Date.now() + 3600000).toISOString();
  const feat = (id, area) => ({ id, properties: {
    status_en: 'issued', expiration_datetime: future, alert_name_en: 'snowfall warning',
    alert_type: 'warning', risk_colour_en: 'yellow', feature_name_en: area,
    validity_datetime: future, alert_text_en: 'text',
  } });
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('weather.gov')) return { ok: false, status: 400, json: async () => ({}) };
    return okJson({ features: [feat('abc_1', 'Toronto'), feat('abc_2', 'Peel'), feat('abc_1', 'Toronto')] });
  };
  const alerts = await fetchAlerts(43.6, -79.6);
  check('ECCC same-prefix alerts both kept, dupe collapsed', alerts.length === 2);

  globalThis.__results = results;
})().catch((e) => { globalThis.__results = [['harness error: ' + e.message, false]]; });
`;

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    URLSearchParams, AbortController,
    fetch: async () => { throw new Error('fetch not stubbed yet'); },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { userAgent: 'node', standalone: false },
    document: { addEventListener() {}, visibilityState: 'visible', querySelectorAll: () => [], getElementById: () => null },
    window: { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, navigator: { standalone: false }, location: { search: '' } },
    location: { search: '' },
    Charts: {}, WeatherScene: {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src + tests, sandbox, { filename: 'app.js' });
  await new Promise((r) => setTimeout(r, 1800));
  (sandbox.__results || [['app harness produced no results', false]]).forEach(([n, ok]) => check(n, ok));
}

/* --------------------------------------------------------------- charts */
function chartsTests() {
  const src = read('js/charts.js');
  const ops = [];
  const grad = { addColorStop() {} };
  const ctx = {
    canvas: null,
    save() {}, restore() {}, beginPath() {}, closePath() {},
    moveTo(x, y) { ops.push(['moveTo', x, y]); },
    lineTo(x, y) { ops.push(['lineTo', x, y]); },
    arc(x, y) { ops.push(['arc', x, y]); },
    arcTo() {}, stroke() {}, fill() { ops.push(['fill']); },
    fillRect() { ops.push(['fillRect']); }, clearRect() {}, fillText() {}, setLineDash() {}, setTransform() {},
    createLinearGradient: () => grad,
  };
  const canvas = { clientWidth: 600, clientHeight: 240, width: 0, height: 0, getContext: () => ctx, getBoundingClientRect: () => ({ left: 0, width: 600 }) };
  ctx.canvas = canvas;
  const sandbox = {
    console, setTimeout, clearTimeout, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    performance: { now: () => 0 },
    window: { devicePixelRatio: 1, matchMedia: () => ({ matches: true }) },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src + '\n;globalThis.Charts = Charts;', sandbox, { filename: 'charts.js' });
  const Charts = sandbox.Charts;
  const base = { labels: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], nowIndex: null, yFormat: (v) => String(Math.round(v)), gridColor: '#333', textColor: '#fff' };

  ops.length = 0;
  Charts.render(canvas, { ...base, type: 'line', series: [{ name: 'T', color: '#f00', data: [10, 12, null, 20, 22, null, 15] }] }, { animate: false });
  const lineTos = ops.filter((o) => o[0] === 'lineTo');
  const moveTos = ops.filter((o) => o[0] === 'moveTo');
  const arcs = ops.filter((o) => o[0] === 'arc');
  // x(i) = 30 + 562*i/6 for this canvas; nulls sit at i=2 (x≈217.3) and i=5 (x≈498.3).
  // No line segment may land on a null index, and the two real segments each
  // start with their own moveTo (4 grid moveTos + 2 segment starts = 6).
  check('line chart breaks at nulls', moveTos.length === 6
    && !lineTos.some((o) => Math.abs(o[1] - 217.33) < 1 || Math.abs(o[1] - 498.33) < 1));
  check('isolated point drawn as dot', arcs.length >= 1);
  check('no NaN coordinates', ops.every((o) => o.slice(1).every((v) => v === undefined || Number.isFinite(v))));

  ops.length = 0;
  Charts.render(canvas, { ...base, type: 'bar', series: [{ name: 'P', color: '#00f', data: [5, null, 0, 3, null, 2, 1] }] }, { animate: false });
  const fills = ops.filter((o) => o[0] === 'fill');
  check('bar chart skips nulls but draws real zeros (5 bars)', fills.length === 5);

  // Stacked bars: rain (blue) under snow (white); lower segments are plain
  // rects, the top segment is the rounded fill. Index 3 is all-null (gap).
  ops.length = 0;
  Charts.render(canvas, { ...base, labels: ['a', 'b', 'c', 'd'], type: 'bar', series: [
    { name: 'Chance of rain', color: '#5bc8ff', data: [50, 0, 30, null], stack: true },
    { name: 'Chance of snow', color: '#f2f7fd', data: [0, 40, 30, null], stack: true },
  ] }, { animate: false });
  const stackFills = ops.filter((o) => o[0] === 'fill').length;
  const stackRects = ops.filter((o) => o[0] === 'fillRect').length;
  check('stacked bars draw one top fill per non-gap index', stackFills === 3);
  check('stacked bars draw lower segment as plain rect', stackRects === 1);
  check('stacked bars produce no NaN coordinates', ops.every((o) => o.slice(1).every((v) => v === undefined || Number.isFinite(v))));

  ops.length = 0;
  Charts.render(canvas, { ...base, labels: ['a', 'b'], type: 'bar', series: [
    { name: 'Chance of rain', color: '#5bc8ff', data: [0, 20], stack: true },
    { name: 'Chance of snow', color: '#f2f7fd', data: [0, 0], stack: true },
  ] }, { animate: false });
  check('all-zero stack keeps baseline tick', ops.filter((o) => o[0] === 'fill').length === 2);

  ops.length = 0;
  let threw = false;
  try {
    Charts.render(canvas, { ...base, type: 'line', series: [{ name: 'T', color: '#f00', data: [null, null, null, null, null, null, null] }] }, { animate: false });
  } catch (_) { threw = true; }
  check('all-null line chart does not throw', !threw);
}

/* ---------------------------------------------------------------- scene */
function sceneTests() {
  const src = read('js/weather-scene.js');
  let clearRects = 0;
  let randomCalls = 0;
  const grad = { addColorStop() {} };
  // Canvas stub: every method is a no-op except clearRect (counted) and the
  // gradient factories, so new drawing calls never break the stub.
  const ctx = new Proxy({}, {
    get(t, p) {
      if (p === 'clearRect') return () => { clearRects++; };
      if (p === 'createLinearGradient' || p === 'createRadialGradient') return () => grad;
      if (p in t) return t[p];
      return () => {};
    },
    set(t, p, v) { t[p] = v; return true; },
  });
  const canvas = { clientWidth: 400, clientHeight: 300, width: 0, height: 0, getContext: () => ctx };
  const el = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, contains: () => false }, setAttribute() {} });
  const mascot = el();
  const sandbox = {
    console, setTimeout, clearTimeout, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    performance: { now: () => 1000 },
    Math: Object.create(Math, { random: { value: () => { randomCalls++; return 0.42; } } }),
    window: {
      devicePixelRatio: 1,
      matchMedia: () => ({ matches: true }), // prefers-reduced-motion
      addEventListener() {},
    },
    document: { getElementById: (id) => (id === 'mascot' ? mascot : null) },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src + '\n;globalThis.WeatherScene = WeatherScene;', sandbox, { filename: 'weather-scene.js' });
  const WeatherScene = sandbox.WeatherScene;

  WeatherScene.init(canvas, el(), el());
  const afterInit = clearRects;
  check('reduced-motion init draws one frame', afterInit >= 1);

  randomCalls = 0;
  WeatherScene.setScene({ category: 'snow', code: 71, isDay: false, windKph: 10, precipMm: 2, feelsLike: -5, now: new Date() });
  check('reduced-motion setScene redraws static frame', clearRects > afterInit);
  const firstSeedRandoms = randomCalls;

  const beforeSecond = clearRects;
  randomCalls = 0;
  WeatherScene.setScene({ category: 'snow', code: 71, isDay: false, windKph: 12, precipMm: 2, feelsLike: -4, now: new Date() });
  check('reduced-motion second setScene still redraws', clearRects > beforeSecond);
  check('unchanged scene shape does not reseed particles', randomCalls < firstSeedRandoms / 4);
}

(async () => {
  await appTests();
  chartsTests();
  sceneTests();
  console.log(failures === 0 ? `ALL ${total} TESTS PASSED` : `${failures}/${total} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})();
