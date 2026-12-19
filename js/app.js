/* ==========================================================================
   Skylark Weather — app.js
   Data sources (no API key required):
     - Weather + hourly + daily: https://api.open-meteo.com/v1/forecast
     - Air quality:              https://air-quality-api.open-meteo.com/v1/air-quality
     - City search:              https://geocoding-api.open-meteo.com/v1/search
     - GPS -> place name:        https://api.bigdatacloud.net/data/reverse-geocode-client
     - Weather alerts:           https://api.weather.gov/alerts (US), https://api.weather.gc.ca weather-alerts (Canada)
     - Aurora Kp forecast:       https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json
   ========================================================================== */

const state = {
  unit: 'C',
  lat: null, lon: null, placeName: '', countryCode: '', modelLabel: '',
  rawWeather: null, rawAqi: null, rawKp: null, alerts: [], openAlerts: new Set(),
  chartData: null, activeMetric: 'temp', selectedHour: 0, selectedTime: null,
  chartConfig: null,
  lastResults: [],
  lastRefresh: 0,
  isDemo: false,
  loadInFlight: false,
  lastAttemptAt: 0,
  refreshFailures: 0,
};

let dom = {};
let toastTimer = null;
let searchDebounceTimer = null;
let deferredInstallPrompt = null;
let loadSeq = 0;    // increments per loadLocation call; stale loads check it and bail
let suggestSeq = 0; // same idea for search suggestions
const AUTO_REFRESH_MS = 2 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10000;
const REFRESH_BACKOFF_MAX_MS = 15 * 60 * 1000;

/* ---------------------------------------------------------------------- */
/* Lookup tables                                                          */
/* ---------------------------------------------------------------------- */

const WMO_CODES = {
  0: ['Clear sky', 'clear'], 1: ['Mainly clear', 'clear'],
  2: ['Partly cloudy', 'clouds'], 3: ['Overcast', 'clouds'],
  45: ['Fog', 'fog'], 48: ['Freezing fog', 'fog'],
  51: ['Light drizzle', 'drizzle'], 53: ['Drizzle', 'drizzle'], 55: ['Dense drizzle', 'drizzle'],
  56: ['Freezing drizzle', 'drizzle'], 57: ['Freezing drizzle', 'drizzle'],
  61: ['Slight rain', 'rain'], 63: ['Rain', 'rain'], 65: ['Heavy rain', 'rain'],
  66: ['Freezing rain', 'rain'], 67: ['Freezing rain', 'rain'],
  71: ['Slight snow', 'snow'], 73: ['Snow', 'snow'], 75: ['Heavy snow', 'snow'], 77: ['Snow grains', 'snow'],
  80: ['Rain showers', 'rain'], 81: ['Rain showers', 'rain'], 82: ['Violent rain showers', 'rain'],
  85: ['Snow showers', 'snow'], 86: ['Heavy snow showers', 'snow'],
  95: ['Thunderstorm', 'storm'], 96: ['Thunderstorm with hail', 'storm'], 99: ['Severe thunderstorm', 'storm'],
};

function weatherCodeInfo(code) {
  const e = WMO_CODES[code] || ['Unsettled', 'clouds'];
  return { label: e[0], category: e[1] };
}

function aqiCategory(v) {
  if (v == null || Number.isNaN(v)) return { label: '—', color: '#9aa4b2' };
  if (v <= 50) return { label: 'Good', color: '#4cb782' };
  if (v <= 100) return { label: 'Moderate', color: '#f0a93c' };
  if (v <= 150) return { label: 'Unhealthy (sensitive)', color: '#ff8a5b' };
  if (v <= 200) return { label: 'Unhealthy', color: '#e8615c' };
  if (v <= 300) return { label: 'Very unhealthy', color: '#b25bd0' };
  return { label: 'Hazardous', color: '#7a2048' };
}

function uvCategory(v) {
  if (v == null) return '—';
  if (v <= 2) return 'Low';
  if (v <= 5) return 'Moderate';
  if (v <= 7) return 'High';
  if (v <= 10) return 'Very high';
  return 'Extreme';
}

const EMOJI = {
  clear: ['🌙', '☀️'], clouds: ['☁️', '⛅'], fog: ['🌫️', '🌫️'],
  drizzle: ['🌦️', '🌦️'], rain: ['🌧️', '🌧️'], snow: ['❄️', '❄️'], storm: ['⛈️', '⛈️'],
};
function emojiFor(category, isDay) {
  const pair = EMOJI[category] || EMOJI.clouds;
  return pair[isDay ? 1 : 0];
}

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

// Missing readings (null/NaN from the APIs) display as "—", never as 0.
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function degToCompass(deg) { return isNum(deg) ? COMPASS[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16] : '—'; }

// Every string that came from the user or a third-party API goes through this
// before it reaches innerHTML (search results, alert text).
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Open-Meteo's moon_phase is a 0..1 fraction of the synodic month (0/1 = new, 0.5 = full).
function moonPhaseInfo(fraction) {
  if (fraction == null) return { label: '—', emoji: '🌙' };
  const f = ((fraction % 1) + 1) % 1;
  if (f < 0.03 || f >= 0.97) return { label: 'New moon', emoji: '🌑' };
  if (f < 0.22) return { label: 'Waxing crescent', emoji: '🌒' };
  if (f < 0.28) return { label: 'First quarter', emoji: '🌓' };
  if (f < 0.47) return { label: 'Waxing gibbous', emoji: '🌔' };
  if (f < 0.53) return { label: 'Full moon', emoji: '🌕' };
  if (f < 0.72) return { label: 'Waning gibbous', emoji: '🌖' };
  if (f < 0.78) return { label: 'Last quarter', emoji: '🌗' };
  return { label: 'Waning crescent', emoji: '🌘' };
}

/* ---------------------------------------------------------------------- */
/* Unit + formatting helpers                                              */
/* ---------------------------------------------------------------------- */

function cToF(c) { return c * 9 / 5 + 32; }
function kmhToMph(k) { return k / 1.60934; }

function formatTemp(c) { return isNum(c) ? Math.round(state.unit === 'F' ? cToF(c) : c) : '—'; }
function windUnitLabel() { return state.unit === 'F' ? 'mph' : 'km/h'; }
function formatWind(kmh) { return isNum(kmh) ? Math.round(state.unit === 'F' ? kmhToMph(kmh) : kmh) : '—'; }
// Precipitation amount label. Open-Meteo's probability (ensemble) and amount
// (main model run) often disagree: a 35% chance can come with 0.0 mm, and
// amounts under 0.05 mm round to 0.0. Show "trace" for those instead of a
// misleading zero when precipitation is actually possible.
function formatPrecip(mm, chance) {
  if (!isNum(mm)) return '—';
  const roundsToZero = state.unit === 'F' ? mm / 25.4 < 0.005 : mm < 0.05;
  if (mm > 0 && roundsToZero) return 'trace';
  if (mm === 0 && isNum(chance) && chance >= 20) return 'trace possible';
  return state.unit === 'F' ? (mm / 25.4).toFixed(2) + ' in' : mm.toFixed(1) + ' mm';
}
function formatPressure(hpa) { return isNum(hpa) ? (state.unit === 'F' ? (hpa * 0.02953).toFixed(2) + ' inHg' : Math.round(hpa) + ' hPa') : '—'; }
function formatVisibility(m) {
  if (m == null) return '—';
  if (state.unit === 'F') { const mi = m / 1609.34; return mi >= 10 ? '10+ mi' : mi.toFixed(1) + ' mi'; }
  const km = m / 1000; return km >= 10 ? '10+ km' : km.toFixed(1) + ' km';
}
function visibilityNote(m) {
  if (m == null) return '';
  if (m >= 10000) return 'clear';
  if (m >= 4000) return 'slight haze';
  if (m >= 1000) return 'reduced';
  return 'very low';
}

function parseLocal(str) { return new Date(str); }
function hourLabel(d) { return d.toLocaleTimeString([], { hour: 'numeric' }); }

function findNowIndex(times, currentTimeStr) {
  const cur = parseLocal(currentTimeStr).getTime();
  let idx = 0;
  for (let i = 0; i < times.length; i++) {
    if (parseLocal(times[i]).getTime() <= cur) idx = i; else break;
  }
  return idx;
}

/* ---------------------------------------------------------------------- */
/* Networking                                                             */
/* ---------------------------------------------------------------------- */

// Every network call gets a deadline: without one, a hanging request leaves
// the loading state (or a silent refresh) stuck forever.
async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Pick the forecast model that is most accurate for the location's country.
// Open-Meteo's default "best_match" chooses by resolution/availability and
// can pick a foreign model (e.g. US GFS for Canada, which undercalls snow
// chances). Regional models are verified against the national service.
const MODEL_BY_COUNTRY = {
  CA: ['gem_seamless', 'Environment Canada GEM'],
  US: ['gfs_seamless', 'NOAA GFS'],
  GB: ['ukmo_seamless', 'UK Met Office'],
  IE: ['ukmo_seamless', 'UK Met Office'],
  DE: ['icon_seamless', 'DWD ICON'], AT: ['icon_seamless', 'DWD ICON'],
  CH: ['icon_seamless', 'DWD ICON'], PL: ['icon_seamless', 'DWD ICON'],
  FR: ['meteofrance_seamless', 'Météo-France'],
  DK: ['dmi_seamless', 'DMI'], NO: ['metno_seamless', 'MET Norway'],
  SE: ['metno_seamless', 'MET Norway'], FI: ['metno_seamless', 'MET Norway'],
  NL: ['knmi_seamless', 'KNMI'], BE: ['knmi_seamless', 'KNMI'],
  CZ: ['chmi_aladin_seamless', 'ČHMÚ ALADIN'], SK: ['chmi_aladin_seamless', 'ČHMÚ ALADIN'],
  JP: ['jma_seamless', 'JMA'],
};
function pickModel(countryCode) {
  const hit = MODEL_BY_COUNTRY[String(countryCode || '').toUpperCase()];
  return hit ? { id: hit[0], label: hit[1] } : { id: 'best_match', label: 'Open-Meteo best match' };
}

// Regional models omit some series (UV, visibility, sometimes PoP). Fill any
// null reading in the primary payload from the best_match payload so no
// panel renders blank; real regional readings are never overwritten.
function mergeWeatherPayloads(primary, fallback) {
  if (!primary || !fallback) return primary || fallback;
  const fill = (a, b) => {
    if (!a || !b) return;
    Object.keys(b).forEach((key) => {
      if (Array.isArray(b[key])) {
        if (!Array.isArray(a[key])) { a[key] = b[key]; return; }
        a[key] = a[key].map((v, i) => (v == null ? (b[key][i] ?? null) : v));
      } else if (a[key] == null && b[key] != null) {
        a[key] = b[key];
      }
    });
  };
  fill(primary.current, fallback.current);
  fill(primary.hourly, fallback.hourly);
  fill(primary.daily, fallback.daily);
  return primary;
}

async function fetchWeather(lat, lon, countryCode) {
  const model = pickModel(countryCode);
  state.modelLabel = model.label;
  const build = (modelId) => {
    const params = new URLSearchParams({
      latitude: lat, longitude: lon,
      current: ['temperature_2m', 'relative_humidity_2m', 'apparent_temperature', 'is_day', 'precipitation',
        'weather_code', 'cloud_cover', 'pressure_msl', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m'].join(','),
      hourly: ['temperature_2m', 'apparent_temperature', 'precipitation_probability', 'precipitation', 'rain', 'showers',
        'snowfall', 'weather_code', 'relative_humidity_2m', 'wind_speed_10m', 'wind_gusts_10m', 'uv_index', 'visibility',
        'cloud_cover', 'is_day'].join(','),
      daily: ['temperature_2m_max', 'temperature_2m_min', 'uv_index_max', 'precipitation_probability_max', 'precipitation_sum', 'sunrise', 'sunset', 'moonrise', 'moonset', 'moon_phase'].join(','),
      timezone: 'auto', forecast_days: '3', wind_speed_unit: 'kmh', models: modelId,
    });
    return fetchWithTimeout(`https://api.open-meteo.com/v1/forecast?${params.toString()}`)
      .then((res) => { if (!res.ok) throw new Error('weather_fetch_failed'); return res.json(); });
  };
  if (model.id === 'best_match') return normalizeWeatherPayload(await build('best_match'));
  const [primary, fallback] = await Promise.allSettled([build(model.id), build('best_match')]);
  if (primary.status !== 'fulfilled') {
    // Regional model unavailable here: best_match alone still beats an error.
    if (fallback.status === 'fulfilled') {
      state.modelLabel = 'Open-Meteo best match';
      return normalizeWeatherPayload(fallback.value);
    }
    throw new Error('weather_fetch_failed');
  }
  const merged = fallback.status === 'fulfilled'
    ? mergeWeatherPayloads(primary.value, fallback.value)
    : primary.value;
  return normalizeWeatherPayload(merged);
}

// Guarantee the shape render() and the charts rely on: every hourly series
// the app reads exists, is as long as hourly.time, and holds numbers or
// null (never undefined/NaN). Open-Meteo occasionally omits a series or
// returns null readings; downstream code treats null as "no reading".
const HOURLY_SERIES = ['temperature_2m', 'apparent_temperature', 'precipitation_probability', 'precipitation',
  'rain', 'showers', 'snowfall', 'weather_code', 'relative_humidity_2m', 'wind_speed_10m', 'wind_gusts_10m',
  'uv_index', 'visibility', 'cloud_cover', 'is_day'];
const DAILY_SERIES = ['temperature_2m_max', 'temperature_2m_min', 'uv_index_max', 'moon_phase'];

function normalizeWeatherPayload(data) {
  if (!data || typeof data !== 'object') return data;
  const hourly = data.hourly || (data.hourly = {});
  const n = Array.isArray(hourly.time) ? hourly.time.length : 0;
  HOURLY_SERIES.forEach((key) => {
    const arr = Array.isArray(hourly[key]) ? hourly[key] : [];
    hourly[key] = Array.from({ length: n }, (_, i) => (isNum(arr[i]) ? arr[i] : null));
  });
  const daily = data.daily || (data.daily = {});
  DAILY_SERIES.forEach((key) => {
    const arr = Array.isArray(daily[key]) ? daily[key] : [];
    daily[key] = arr.map((v) => (isNum(v) ? v : null));
    if (!daily[key].length) daily[key] = [null];
  });
  return data;
}

async function fetchAQI(lat, lon) {
  const params = new URLSearchParams({
    latitude: lat, longitude: lon,
    current: 'us_aqi',
    hourly: 'us_aqi',
    timezone: 'auto', forecast_days: '3',
  });
  const res = await fetchWithTimeout(`https://air-quality-api.open-meteo.com/v1/air-quality?${params.toString()}`);
  if (!res.ok) throw new Error('aqi_fetch_failed');
  return res.json();
}

// NOAA SWPC planetary Kp: observed + forecast in 3-hour UTC blocks, ~3 days ahead.
// Normalised to [{ t: epoch ms (block start), kp, predicted }].
async function fetchKp() {
  const res = await fetchWithTimeout('https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json');
  if (!res.ok) throw new Error('kp_fetch_failed');
  const raw = await res.json();
  // Older versions of this product were an array of arrays with a header row.
  const rows = Array.isArray(raw[0]) ? raw.slice(1).map(([time_tag, kp, observed]) => ({ time_tag, kp, observed })) : raw;
  return rows
    // time_tag is UTC without a zone suffix today; strip one if SWPC adds it,
    // otherwise the appended 'Z' would make the parse NaN.
    .map((r) => ({ t: Date.parse(String(r.time_tag).replace(/Z$/, '') + 'Z'), kp: Number(r.kp), predicted: r.observed === 'predicted' }))
    .filter((r) => Number.isFinite(r.t) && Number.isFinite(r.kp));
}

/* ---------------------------------------------------------------------- */
/* Official weather alerts                                                */
/* ---------------------------------------------------------------------- */

// Only national services that allow direct browser (CORS) requests:
// US National Weather Service and Environment and Climate Change Canada.
// Both are queried for North America and merged; each returns nothing
// (or a 400, for NWS) outside its own country.
// Normalised alert: { id, title, level: 'red'|'orange'|'yellow'|'info', area, source, start, end, description, instruction }.
function inAlertCoverage(lat, lon) {
  return lat >= 17 && lat <= 84 && lon >= -180 && lon <= -50;
}

const NWS_LEVEL = { Extreme: 'red', Severe: 'orange', Moderate: 'yellow', Minor: 'info', Unknown: 'info' };

async function fetchNwsAlerts(lat, lon) {
  const res = await fetchWithTimeout(`https://api.weather.gov/alerts/active?status=actual&point=${lat.toFixed(4)},${lon.toFixed(4)}`);
  if (res.status === 400 || res.status === 404) return []; // point outside NWS coverage
  if (!res.ok) throw new Error('nws_alerts_failed');
  const data = await res.json();
  return (data.features || []).map(({ properties: p }) => ({
    id: p.id,
    title: p.event,
    level: NWS_LEVEL[p.severity] || 'info',
    area: p.areaDesc,
    source: p.senderName || 'US National Weather Service',
    start: p.onset || p.effective,
    end: p.ends || p.expires,
    description: p.description || p.headline || '',
    instruction: p.instruction || '',
  }));
}

async function fetchEcccAlerts(lat, lon) {
  // A tiny bbox around the point returns every alert region polygon that covers it.
  const d = 0.01;
  const params = new URLSearchParams({ f: 'json', limit: '50', bbox: [lon - d, lat - d, lon + d, lat + d].join(',') });
  const res = await fetchWithTimeout(`https://api.weather.gc.ca/collections/weather-alerts/items?${params.toString()}`);
  if (!res.ok) throw new Error('eccc_alerts_failed');
  const data = await res.json();
  const now = Date.now();
  return (data.features || [])
    // Dedupe key: full feature id + area + alert name. Keying on the id
    // prefix alone could collapse distinct alerts that share a prefix.
    .map(({ id, properties: p }) => p && ({ id: `${id}|${p.feature_name_en || ''}|${p.alert_name_en || ''}`, p }))
    .filter((a) => a && a.p.status_en !== 'ended' && Date.parse(a.p.expiration_datetime) > now)
    .map(({ id, p }) => ({
      id,
      title: (p.alert_name_en || p.alert_short_name_en || 'Weather alert').replace(/^./, (c) => c.toUpperCase()),
      level: p.risk_colour_en || (p.alert_type === 'warning' ? 'orange' : p.alert_type === 'statement' ? 'info' : 'yellow'),
      area: p.feature_name_en,
      source: 'Environment Canada',
      start: p.validity_datetime,
      end: p.event_end_datetime || p.expiration_datetime,
      description: p.alert_text_en || '',
      instruction: '',
    }));
}

const ALERT_RANK = { red: 0, orange: 1, yellow: 2, info: 3 };

// Resolves to [] when there's nothing (or no coverage); null only when every source failed.
async function fetchAlerts(lat, lon) {
  if (!inAlertCoverage(lat, lon)) return [];
  const results = await Promise.allSettled([fetchNwsAlerts(lat, lon), fetchEcccAlerts(lat, lon)]);
  if (results.every((r) => r.status === 'rejected')) return null;
  const seen = new Set();
  return results
    .flatMap((r) => (r.status === 'fulfilled' ? r.value : []))
    .filter((a) => (seen.has(a.id) ? false : seen.add(a.id)))
    .sort((a, b) => (ALERT_RANK[a.level] ?? 3) - (ALERT_RANK[b.level] ?? 3));
}

/* ---------------------------------------------------------------------- */
/* Aurora                                                                 */
/* ---------------------------------------------------------------------- */

// Geomagnetic north pole (centred-dipole approximation, IGRF epoch 2025).
const GEOMAG_POLE = { lat: 80.8, lon: -72.6 };
const KP_BLOCK_MS = 3 * 60 * 60 * 1000;

function geomagneticLatitude(lat, lon) {
  const rad = Math.PI / 180;
  const s = Math.sin(lat * rad) * Math.sin(GEOMAG_POLE.lat * rad)
    + Math.cos(lat * rad) * Math.cos(GEOMAG_POLE.lat * rad) * Math.cos((lon - GEOMAG_POLE.lon) * rad);
  return Math.asin(Math.max(-1, Math.min(1, s))) / rad;
}

// The oval's equatorward edge sits overhead at roughly 66.5° - 2.05·Kp magnetic
// latitude; from the ground it can be seen low on the poleward horizon a few
// degrees (≈1.5 Kp) further out. Tuned against the usual rules of thumb
// (Toronto ~5, New York ~6–7, London ~5, Oslo ~2). Returns Kp for a horizon view.
function kpNeededForHorizon(magLat) {
  return Math.max(0, (66.5 - Math.abs(magLat)) / 2.05 - 1.5);
}

function kpLevelLabel(kp) {
  if (kp == null) return 'unavailable';
  if (kp >= 9) return 'G5 extreme storm';
  if (kp >= 8) return 'G4 severe storm';
  if (kp >= 7) return 'G3 strong storm';
  if (kp >= 6) return 'G2 storm';
  if (kp >= 5) return 'G1 storm';
  if (kp >= 4) return 'active';
  return 'quiet';
}

function kpAt(kpSeries, utcMs) {
  if (!kpSeries) return null;
  const block = kpSeries.find((r) => utcMs >= r.t && utcMs < r.t + KP_BLOCK_MS);
  return block ? block.kp : null;
}

// Open-Meteo hourly times are wall-clock strings in the location's timezone
// (demo data uses real ISO instants instead).
function hourUtcMs(timeStr, utcOffsetSeconds) {
  if (/Z$|[+-]\d\d:\d\d$/.test(timeStr)) return Date.parse(timeStr);
  return Date.parse(timeStr + 'Z') - (utcOffsetSeconds || 0) * 1000;
}

// Per-hour chance (0–100) of seeing aurora: geomagnetic reach × clear sky × darkness.
function auroraHourly(weather, kpSeries, start, count) {
  const hourly = weather.hourly;
  const needed = kpNeededForHorizon(geomagneticLatitude(state.lat, state.lon));
  const out = [];
  for (let i = start; i < Math.min(hourly.time.length, start + count); i++) {
    const kp = kpAt(kpSeries, hourUtcMs(hourly.time[i], weather.utc_offset_seconds));
    const cloud = hourly.cloud_cover ? hourly.cloud_cover[i] : null;
    const dark = hourly.is_day ? hourly.is_day[i] === 0 : false;
    let chance = null;
    if (kp != null) {
      const reach = 1 / (1 + Math.exp(-1.6 * (kp - needed - 0.5)));
      chance = dark ? Math.min(95, 100 * reach * (1 - (cloud == null ? 50 : cloud) / 100)) : 0;
    }
    out.push({ index: i, kp, cloud, dark, chance });
  }
  return { needed, hours: out };
}

const DEMO_WEATHER_PRESETS = [
  { id: 'warm-clear', label: 'Warm + clear', weatherCode: 1, category: 'clear', temp: 28, feelsLike: 29, windKph: 12, humidity: 38, precip: 0, uv: 7, visibility: 14000, aqi: 36 },
  { id: 'rainy-mild', label: 'Rainy + mild', weatherCode: 61, category: 'rain', temp: 14, feelsLike: 13, windKph: 23, humidity: 76, precip: 3.2, uv: 2, visibility: 7000, aqi: 82 },
  { id: 'snow-cold', label: 'Snow + below freezing', weatherCode: 71, category: 'snow', temp: -4, feelsLike: -9, windKph: 18, humidity: 81, precip: 2.6, uv: 0, visibility: 4200, aqi: 58 },
  { id: 'storm-windy', label: 'Storm + windy', weatherCode: 95, category: 'storm', temp: 18, feelsLike: 15, windKph: 42, humidity: 70, precip: 8.5, uv: 3, visibility: 3200, aqi: 92 },
  { id: 'fog-cool', label: 'Fog + cool', weatherCode: 45, category: 'fog', temp: 6, feelsLike: 4, windKph: 9, humidity: 88, precip: 0, uv: 1, visibility: 1800, aqi: 44 },
  { id: 'hot-clear', label: 'Hot + clear', weatherCode: 0, category: 'clear', temp: 33, feelsLike: 35, windKph: 10, humidity: 30, precip: 0, uv: 10, visibility: 16000, aqi: 48 },
  { id: 'cold-clear', label: 'Cold + clear', weatherCode: 1, category: 'clear', temp: -8, feelsLike: -14, windKph: 16, humidity: 62, precip: 0, uv: 1, visibility: 9000, aqi: 62 },
];

function makeDemoWeatherPayload(preset) {
  const now = new Date();
  const toIso = (offsetHours) => new Date(now.getTime() + offsetHours * 60 * 60 * 1000).toISOString();
  const times = Array.from({ length: 48 }, (_, i) => toIso(i));
  const hourlyTemperatures = Array.from({ length: 48 }, (_, i) => preset.temp + Math.sin(i / 3.3) * 4.5);
  const hourlyFeels = Array.from({ length: 48 }, (_, i) => preset.feelsLike + Math.sin((i + 1) / 3.7) * 3.2);
  const hourlyPop = Array.from({ length: 48 }, (_, i) => Math.max(0, Math.min(100, preset.category === 'rain' ? 60 + Math.sin(i / 2.6) * 25 : preset.category === 'storm' ? 75 + Math.sin(i / 2.1) * 18 : preset.category === 'snow' ? 45 + Math.sin(i / 2.8) * 25 : 10 + i * 0.8)));
  const hourlyPrecip = Array.from({ length: 48 }, (_, i) => preset.precip > 0 ? Math.max(0, preset.precip * (0.45 + (Math.cos(i / 2.6) + 1) / 4)) : 0);
  const hourlyWind = Array.from({ length: 48 }, (_, i) => Math.max(0, preset.windKph + Math.sin(i / 2.2) * 6));
  const hourlyGust = Array.from({ length: 48 }, (_, i) => Math.max(0, preset.windKph * 1.4 + Math.sin(i / 1.7) * 10));
  const hourlyHumidity = Array.from({ length: 48 }, (_, i) => preset.humidity + Math.sin((i + 3) / 2.4) * 18);
  const hourlyUv = Array.from({ length: 48 }, (_, i) => Math.max(0, preset.uv + Math.sin(i / 2.1) * 2));
  const hourlyVisibility = Array.from({ length: 48 }, (_, i) => Math.max(200, preset.visibility + Math.sin(i / 2.8) * 2500));
  const hourlyCloud = Array.from({ length: 48 }, (_, i) => Math.max(0, Math.min(100, preset.category === 'clear' ? 18 + Math.sin(i / 4) * 12 : 68 + Math.sin(i / 4) * 20)));
  const weatherCodes = Array.from({ length: 48 }, () => preset.weatherCode);

  const dailyMax = Math.max(...hourlyTemperatures);
  const dailyMin = Math.min(...hourlyTemperatures);
  // Straddle "now" (rather than starting in the future) so the demo sun shows
  // up mid-arc immediately instead of failing the rise/set check and hiding.
  const sunrise = new Date(now.getTime() - 5 * 60 * 60 * 1000).toISOString();
  const sunset = new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString();
  const moonrise = new Date(now.getTime() + 14 * 60 * 60 * 1000).toISOString();
  const moonset = new Date(now.getTime() + 26 * 60 * 60 * 1000).toISOString();

  return {
    latitude: 0,
    longitude: 0,
    current: {
      time: now.toISOString(),
      temperature_2m: preset.temp,
      apparent_temperature: preset.feelsLike,
      relative_humidity_2m: preset.humidity,
      precipitation: preset.precip,
      weather_code: preset.weatherCode,
      cloud_cover: 45,
      pressure_msl: 1016,
      wind_speed_10m: preset.windKph,
      wind_direction_10m: 180,
      wind_gusts_10m: preset.windKph * 1.5,
      is_day: 1,
    },
    hourly: {
      time: times,
      temperature_2m: hourlyTemperatures,
      apparent_temperature: hourlyFeels,
      precipitation_probability: hourlyPop,
      precipitation: hourlyPrecip,
      rain: preset.category === 'snow' ? hourlyPrecip.map(() => 0) : hourlyPrecip,
      showers: hourlyPrecip.map(() => 0),
      snowfall: preset.category === 'snow' ? hourlyPrecip : hourlyPrecip.map(() => 0),
      weather_code: weatherCodes,
      relative_humidity_2m: hourlyHumidity,
      wind_speed_10m: hourlyWind,
      wind_gusts_10m: hourlyGust,
      uv_index: hourlyUv,
      visibility: hourlyVisibility,
      cloud_cover: hourlyCloud,
      is_day: Array.from({ length: 48 }, (_, i) => (new Date(times[i]).getUTCHours() >= 6 && new Date(times[i]).getUTCHours() < 18) ? 1 : 0),
    },
    daily: {
      temperature_2m_max: [dailyMax],
      temperature_2m_min: [dailyMin],
      uv_index_max: [Math.max(...hourlyUv)],
      precipitation_probability_max: [Math.max(...hourlyPop)],
      precipitation_sum: [hourlyPrecip.reduce((sum, value) => sum + value, 0)],
      sunrise: [sunrise],
      sunset: [sunset],
      moonrise: [moonrise],
      moonset: [moonset],
      moon_phase: [0.42],
    },
  };
}

async function geocodeSearch(name) {
  const trimmed = name.trim();
  const slug = trimmed.toLowerCase();
  if (slug.includes('weather lab') || slug.includes('skylark test') || slug.includes('test weather') || slug.includes('demo weather')) {
    return DEMO_WEATHER_PRESETS.map((preset, index) => ({
      name: `Skylark Weather Lab — ${preset.label}`,
      admin1: 'Demo mode',
      country: 'Test',
      latitude: 0,
      longitude: 0,
      isDemo: true,
      demoMode: preset.id,
      demoIndex: index,
    }));
  }

  const params = new URLSearchParams({ name, count: '8', language: 'en', format: 'json' });
  const res = await fetchWithTimeout(`https://geocoding-api.open-meteo.com/v1/search?${params.toString()}`);
  if (!res.ok) throw new Error('geocode_failed');
  const data = await res.json();
  return data.results || [];
}

async function reverseGeocodeLabel(lat, lon) {
  const res = await fetchWithTimeout(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`);
  if (!res.ok) throw new Error('reverse_failed');
  const data = await res.json();
  const city = data.city || data.locality || data.principalSubdivision;
  const country = data.countryName;
  const label = city && country ? `${city}, ${country}` : (city || country || 'Your location');
  return { label, countryCode: data.countryCode || '' };
}

function formatPlaceLabel(r) {
  const bits = [r.name];
  if (r.country) bits.push(r.country);
  else if (r.admin1) bits.push(r.admin1);
  return bits.join(', ');
}

function loadDemoWeatherPreset(modeId, label) {
  const preset = DEMO_WEATHER_PRESETS.find((item) => item.id === modeId) || DEMO_WEATHER_PRESETS[0];
  // Demo data must not be overwritten by the auto-refresh loop (which would
  // otherwise fetch real weather for lat/lon 0,0 after two minutes), and any
  // real load still in flight is superseded.
  loadSeq++;
  state.loadInFlight = false;
  state.isDemo = true;
  state.refreshFailures = 0;
  const payload = makeDemoWeatherPayload(preset);
  state.lat = 0;
  state.lon = 0;
  state.placeName = label || `Skylark Weather Lab — ${preset.label}`;
  state.rawWeather = payload;
  state.selectedTime = null;
  state.openAlerts.clear();
  state.alerts = preset.category === 'storm' ? [{
    id: 'demo-storm', title: 'Severe thunderstorm warning', level: 'orange', area: 'Skylark Weather Lab',
    source: 'Demo data', start: new Date().toISOString(), end: new Date(Date.now() + 4 * 3600000).toISOString(),
    description: 'Thunderstorms capable of damaging wind gusts near 90 km/h and heavy rain are moving through the area.',
    instruction: 'Move indoors and away from windows. Secure loose objects outdoors.',
  }] : [];
  const blockStart = Math.floor(Date.now() / (3 * 3600000)) * 3 * 3600000;
  state.rawKp = Array.from({ length: 20 }, (_, i) => ({ t: blockStart + i * 3 * 3600000, kp: Math.max(0, 3 + Math.sin(i / 2) * 2.5), predicted: true }));
  state.rawAqi = {
    current: { us_aqi: preset.aqi },
    hourly: { time: payload.hourly.time, us_aqi: Array.from({ length: 24 }, (_, i) => Math.max(10, preset.aqi + Math.sin(i / 2.7) * 18)) },
  };
  state.lastRefresh = Date.now();
  // Reveal the hourly section before rendering into it — the chart canvas
  // reads its own clientWidth/clientHeight, which are 0 while its container
  // is still display:none, so drawing into it first produces a blank chart
  // that only fixes itself once something (e.g. a tab click) re-renders it.
  showState('content');
  render();
  scheduleAutoRefresh();
}

/* ---------------------------------------------------------------------- */
/* Persistence                                                            */
/* ---------------------------------------------------------------------- */

function saveLastLocation(loc) { try { localStorage.setItem('skylark:last', JSON.stringify(loc)); } catch (_) {} }
function loadLastLocation() { try { const raw = localStorage.getItem('skylark:last'); return raw ? JSON.parse(raw) : null; } catch (_) { return null; } }

/* ---------------------------------------------------------------------- */
/* UI state panels + toast                                                */
/* ---------------------------------------------------------------------- */

function showState(name) {
  if (dom.stateLoading) dom.stateLoading.style.display = name === 'loading' ? 'flex' : 'none';
  if (dom.stateError) dom.stateError.style.display = name === 'error' ? 'flex' : 'none';
  const contentDisplay = name === 'content' ? '' : 'none';
  if (dom.hero) dom.hero.style.display = contentDisplay;
  if (dom.hourlySection) dom.hourlySection.style.display = contentDisplay;
  if (dom.guidanceSection) dom.guidanceSection.style.display = contentDisplay;
  if (dom.appFooter) dom.appFooter.style.display = contentDisplay;
  if (dom.modelName && state.modelLabel) dom.modelName.textContent = state.modelLabel;
}

function showNotice({ title, body, actionLabel, action }) {
  dom.errorTitle.textContent = title;
  dom.errorBody.textContent = body;
  if (actionLabel) {
    dom.errorRetry.textContent = actionLabel;
    dom.errorRetry.style.display = '';
    dom.errorRetry.onclick = action;
  } else {
    dom.errorRetry.style.display = 'none';
    dom.errorRetry.onclick = null;
  }
  showState('error');
}

function toast(msg) {
  dom.toast.textContent = msg;
  dom.toast.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => dom.toast.classList.remove('is-visible'), 3600);
}

function setLocateBusy(busy) { dom.locateBtn.classList.toggle('is-busy', busy); }

/* ---------------------------------------------------------------------- */
/* Location flow                                                          */
/* ---------------------------------------------------------------------- */

async function loadLocation(lat, lon, label, options = {}) {
  const { silent = false, refreshOnly = false } = options;
  // A newer load (city search, GPS, retry) supersedes any load still in
  // flight: the older one checks its sequence number after awaiting and
  // discards its result instead of overwriting the newer location.
  const seq = ++loadSeq;
  state.loadInFlight = true;
  state.lastAttemptAt = Date.now();
  state.isDemo = false;
  if (!silent) {
    showState('loading');
    dom.loadingTitle.textContent = 'Finding your sky…';
  }
  try {
    const weatherPromise = fetchWeather(lat, lon, options.countryCode ?? state.countryCode);
    const aqiPromise = fetchAQI(lat, lon).catch(() => null);
    const kpPromise = fetchKp().catch(() => null);
    const alertsPromise = fetchAlerts(lat, lon).catch(() => null);
    const [weatherData, aqiData, kpData, alerts] = await Promise.all([weatherPromise, aqiPromise, kpPromise, alertsPromise]);
    if (seq !== loadSeq) return; // superseded while fetching
    if (!refreshOnly) { state.selectedTime = null; state.openAlerts.clear(); }
    // On a refresh, a failed alerts fetch keeps the last list rather than hiding active warnings.
    if (alerts || !refreshOnly) state.alerts = alerts || [];
    state.lat = lat; state.lon = lon; state.placeName = label;
    if (options.countryCode !== undefined) state.countryCode = options.countryCode;
    state.rawWeather = weatherData; state.rawAqi = aqiData;
    // Keep the last good Kp forecast if only this refresh's fetch failed.
    if (kpData || !refreshOnly) state.rawKp = kpData;
    const recovered = state.refreshFailures > 0;
    state.refreshFailures = 0;
    state.lastRefresh = Date.now();
    // Reveal the hourly section before rendering into it — see the note in
    // loadDemoWeatherPreset for why the order matters for the chart canvas.
    if (!silent && !refreshOnly) showState('content');
    render();
    if (recovered && silent) toast('Back online — weather updated.');
    if (!state.rawWeather || !state.rawWeather.current) return;
    scheduleAutoRefresh();
  } catch (err) {
    if (seq !== loadSeq) return; // superseded; the newer load owns the UI now
    state.refreshFailures += 1;
    if (silent) {
      // Toast once, then retry quietly on the backoff schedule below.
      if (state.refreshFailures === 1) toast('Weather refresh failed — trying again soon.');
      return;
    }
    showNotice({
      title: "Couldn't load the forecast",
      body: 'Check your connection and try again.',
      actionLabel: 'Try again',
      action: () => loadLocation(lat, lon, label),
    });
  } finally {
    if (seq === loadSeq) state.loadInFlight = false;
  }
}

async function refreshWeatherData() {
  if (state.lat == null || state.lon == null || state.isDemo || state.loadInFlight) return;
  await loadLocation(state.lat, state.lon, state.placeName, { silent: true, refreshOnly: true });
}

function refreshIfStale() {
  if (document.visibilityState !== 'visible') return;
  if (state.lat == null || state.lon == null || state.isDemo || state.loadInFlight) return;
  const now = Date.now();
  // After failures, back off exponentially (30s, 60s, 120s, … capped) from
  // the last attempt instead of retrying on every 15-second tick.
  const requiredGap = state.refreshFailures > 0
    ? Math.min(REFRESH_BACKOFF_MAX_MS, 30000 * 2 ** (state.refreshFailures - 1))
    : AUTO_REFRESH_MS;
  const since = state.refreshFailures > 0 ? now - state.lastAttemptAt : now - state.lastRefresh;
  if (since >= requiredGap) refreshWeatherData();
}

function scheduleAutoRefresh() {
  clearInterval(state.autoRefreshTimer);
  state.autoRefreshTimer = setInterval(refreshIfStale, 15000);
}

function useMyLocation() {
  if (!('geolocation' in navigator)) { toast('Location access is not available in this browser.'); return; }
  setLocateBusy(true);
  showState('loading');
  dom.loadingTitle.textContent = 'Finding your location…';
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      const { latitude: lat, longitude: lon } = pos.coords;
      let label = 'Your location';
      let countryCode = '';
      try { ({ label, countryCode } = await reverseGeocodeLabel(lat, lon)); } catch (_) {}
      setLocateBusy(false);
      saveLastLocation({ lat, lon, label, countryCode });
      loadLocation(lat, lon, label, { countryCode });
    },
    (err) => {
      setLocateBusy(false);
      const messages = {
        1: 'Location access was denied.',
        2: "Couldn't determine your location.",
        3: 'The location request timed out.',
      };
      showNotice({
        title: messages[err.code] || 'Location unavailable',
        body: 'Search for a city above instead.',
        actionLabel: 'Try location again',
        action: useMyLocation,
      });
    },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 }
  );
}

function selectResult(r) {
  dom.searchInput.value = '';
  if (r.isDemo) {
    const presetId = r.demoMode || 'warm-clear';
    const label = r.name || `Skylark Weather Lab — ${presetId}`;
    loadDemoWeatherPreset(presetId, label);
    return;
  }

  const label = formatPlaceLabel(r);
  const countryCode = r.country_code || '';
  saveLastLocation({ lat: r.latitude, lon: r.longitude, label, countryCode });
  loadLocation(r.latitude, r.longitude, label, { countryCode });
}

/* ---------------------------------------------------------------------- */
/* Guidance rules                                                         */
/* ---------------------------------------------------------------------- */

function clothingGuidance(feelsLike, windKph) {
  let body, tone = 'good';
  if (feelsLike >= 28) body = 'Light clothing — a t-shirt and shorts will feel right. Stay hydrated in the heat.';
  else if (feelsLike >= 22) body = 'T-shirt weather. Pack a light layer in case the evening cools down.';
  else if (feelsLike >= 16) body = 'A long-sleeve shirt or a light jacket is comfortable today.';
  else if (feelsLike >= 10) { body = 'Jacket weather — add a sweater underneath for comfort.'; tone = 'caution'; }
  else if (feelsLike >= 4) { body = 'A warm coat, plus a hat and gloves for longer stretches outside.'; tone = 'caution'; }
  else if (feelsLike >= -5) { body = "Heavy winter coat, thermal layers, gloves and a hat — it's properly cold."; tone = 'alert'; }
  else { body = 'Extreme cold. Bundle up in full winter gear and keep time outside short.'; tone = 'alert'; }
  if (windKph >= 25 && feelsLike < 18) body += ' The wind will cut through, so add a windproof outer layer.';
  return { icon: 'ic-shirt', title: 'What to wear', body, tone };
}

function umbrellaGuidance(popNext6, precipNow) {
  if (precipNow > 0) return { icon: 'ic-umbrella', title: 'Umbrella', body: "It's coming down now — bring an umbrella or a hooded jacket.", tone: 'alert' };
  if (popNext6 >= 60) return { icon: 'ic-umbrella', title: 'Umbrella', body: `Rain is likely soon (${Math.round(popNext6)}% chance) — bring an umbrella.`, tone: 'alert' };
  if (popNext6 >= 30) return { icon: 'ic-umbrella', title: 'Umbrella', body: `A chance of rain later (${Math.round(popNext6)}%) — worth keeping one handy.`, tone: 'caution' };
  return { icon: 'ic-umbrella', title: 'Umbrella', body: 'No rain expected soon — leave the umbrella at home.', tone: 'good' };
}

function activityGuidance(feelsLike, windKph, aqiUS, popNext6, isDay) {
  const reasons = [];
  if (feelsLike < 2 || feelsLike > 32) reasons.push('the temperature is extreme');
  if (windKph >= 35) reasons.push('winds are strong');
  if (aqiUS != null && aqiUS > 100) reasons.push('air quality is poor');
  if (popNext6 >= 60) reasons.push('rain is likely');
  if (!isDay) reasons.push("it's dark — stick to lit routes");
  if (!reasons.length) return { icon: 'ic-walk', title: 'Walk or run', body: 'Conditions look pleasant — a good time for a walk or run outside.', tone: 'good' };
  return { icon: 'ic-walk', title: 'Walk or run', body: `Take it easy outside today — ${reasons.join(' and ')}.`, tone: reasons.length > 1 ? 'alert' : 'caution' };
}

function trekGuidance(feelsLike, uvMax, visibilityM, windKph, popNext6) {
  const notes = [];
  let tone = 'good';
  if (visibilityM != null && visibilityM < 2000) { notes.push('visibility is low — stick to familiar trails'); tone = 'caution'; }
  if (uvMax >= 8) { notes.push('UV is very high — sunscreen and a hat are a must'); tone = 'caution'; }
  if (windKph >= 40) { notes.push('winds are strong on higher ground'); tone = 'alert'; }
  if (popNext6 >= 60) { notes.push('rain is likely — pack a waterproof layer'); tone = 'caution'; }
  if (feelsLike < -5 || feelsLike > 34) { notes.push('temperatures are extreme for a long hike'); tone = 'alert'; }
  if (!notes.length) return { icon: 'ic-tree', title: 'Trekking & hikes', body: 'Good conditions for a longer hike — pack water and enjoy the trail.', tone: 'good' };
  return { icon: 'ic-tree', title: 'Trekking & hikes', body: `Doable, but plan around it: ${notes.join('; ')}.`, tone };
}

function carWashGuidance(popMax24, precipSum24) {
  if (precipSum24 > 0.5 || popMax24 >= 50) return { icon: 'ic-car', title: 'Car wash', body: 'Skip it for now — rain is likely within the next 24 hours.', tone: 'caution' };
  return { icon: 'ic-car', title: 'Car wash', body: 'Good day for it — no rain expected in the next 24 hours.', tone: 'good' };
}

function uvGuidance(uvMax) {
  if (uvMax >= 11) return { icon: 'ic-sun', title: 'Sun & UV', body: 'Extreme UV — avoid the sun between 10am–4pm and cover up fully.', tone: 'alert' };
  if (uvMax >= 8) return { icon: 'ic-sun', title: 'Sun & UV', body: 'Very high UV — sunscreen, sunglasses and shade during midday.', tone: 'alert' };
  if (uvMax >= 6) return { icon: 'ic-sun', title: 'Sun & UV', body: "High UV — wear sunscreen if you'll be outside for a while.", tone: 'caution' };
  if (uvMax >= 3) return { icon: 'ic-sun', title: 'Sun & UV', body: 'Moderate UV — sunscreen is a good idea around midday.', tone: 'caution' };
  return { icon: 'ic-sun', title: 'Sun & UV', body: 'Low UV today — minimal sun protection needed.', tone: 'good' };
}

function aqiGuidance(aqiUS) {
  const cat = aqiCategory(aqiUS);
  if (aqiUS == null) return { icon: 'ic-lungs', title: 'Air quality', body: 'Air quality data is unavailable for this location right now.', tone: 'good' };
  let body, tone;
  if (aqiUS <= 50) { body = 'Air quality is good — a great day to be outside.'; tone = 'good'; }
  else if (aqiUS <= 100) { body = 'Air quality is acceptable, though unusually sensitive people should take it easy.'; tone = 'good'; }
  else if (aqiUS <= 150) { body = 'Sensitive groups (asthma, heart or lung conditions) should limit prolonged outdoor exertion.'; tone = 'caution'; }
  else if (aqiUS <= 200) { body = 'Air quality is unhealthy — consider limiting time outdoors, especially strenuous activity.'; tone = 'alert'; }
  else { body = 'Air quality is very poor — stay indoors where possible and keep windows closed.'; tone = 'alert'; }
  return { icon: 'ic-lungs', title: `Air quality — ${cat.label}`, body, tone };
}

function renderGuidance(ctx) {
  const cards = [
    clothingGuidance(ctx.feelsLike, ctx.windKph),
    umbrellaGuidance(ctx.popNext6, ctx.precipNow),
    activityGuidance(ctx.feelsLike, ctx.windKph, ctx.aqiUS, ctx.popNext6, ctx.isDay),
    trekGuidance(ctx.feelsLike, ctx.uvMax, ctx.visibilityNow, ctx.windKph, ctx.popNext6),
    carWashGuidance(ctx.popMax24, ctx.precipSum24),
    uvGuidance(ctx.uvMax),
    aqiGuidance(ctx.aqiUS),
  ];
  dom.guidanceGrid.innerHTML = cards.map((c) => `
    <div class="g-card panel tone-${c.tone}">
      <div class="g-card-icon"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><use href="#${c.icon}"/></svg></div>
      <div class="g-card-title">${c.title}</div>
      <div class="g-card-body">${c.body}</div>
    </div>`).join('');
}

/* ---------------------------------------------------------------------- */
/* Hourly strip + charts                                                  */
/* ---------------------------------------------------------------------- */

function renderHourStrip(hourly, nowIndex) {
  const items = [];
  const end = Math.min(hourly.time.length, nowIndex + 48);
  for (let i = nowIndex; i < end; i++) {
    const d = parseLocal(hourly.time[i]);
    const label = i === nowIndex ? 'Now' : hourLabel(d);
    const cat = weatherCodeInfo(hourly.weather_code[i]).category;
    const emoji = emojiFor(cat, hourly.is_day[i] === 1);
    const t = formatTemp(hourly.temperature_2m[i]);
    const pop = hourly.precipitation_probability ? hourly.precipitation_probability[i] : null;
    items.push(`<button type="button" class="hour-card ${i === nowIndex ? 'is-now' : ''} ${i === state.selectedHour ? 'is-selected' : ''}" data-hour-index="${i}" aria-pressed="${i === state.selectedHour}" aria-label="${label}, ${t} degrees">
      <span class="hour-time">${label}</span>
      <span class="hour-icon" aria-hidden="true" style="font-size:22px;line-height:1">${emoji}</span>
      <span class="hour-temp">${t}°</span>
      ${pop != null && pop >= 20 ? `<span class="hour-pop">${Math.round(pop)}%</span>` : '<span class="hour-pop">&nbsp;</span>'}
    </button>`);
  }
  dom.hourStrip.innerHTML = items.join('');
}

// Open-Meteo's precipitation_probability covers any precipitation (rain,
// showers, or snow), so split it into rain and snow chances per hour using
// the forecast amounts: liquid (rain + showers, mm) vs snowfall (cm, which
// at the usual 10:1 ratio is roughly mm of water). When both amounts are
// zero but a chance remains, fall back to the weather code, then to
// temperature. The two chances always sum back to the original probability.
const SNOW_WEATHER_CODES = new Set([71, 73, 75, 77, 85, 86]);
const FREEZING_RAIN_CODES = new Set([56, 57, 66, 67]);

function splitPrecipChance(probability, liquidMm, snowfallCm, weatherCode, tempC) {
  if (!isNum(probability)) return [null, null];
  const liquid = isNum(liquidMm) ? liquidMm : 0;
  const snowWater = isNum(snowfallCm) ? snowfallCm : 0;
  let snowShare;
  if (liquid + snowWater > 0) snowShare = snowWater / (liquid + snowWater);
  else if (SNOW_WEATHER_CODES.has(weatherCode)) snowShare = 1;
  else if (FREEZING_RAIN_CODES.has(weatherCode)) snowShare = 0;
  else snowShare = isNum(tempC) && tempC <= 0 ? 1 : 0;
  const snowChance = Math.round(probability * snowShare);
  return [probability - snowChance, snowChance];
}

function buildChartDatasets(hourly, nowIndex, aqiHourly, nowIndexAqi) {
  const n = Math.min(48, hourly.time.length - nowIndex);
  const labels = [], temp = [], feels = [], pop = [], rainChance = [], snowChance = [], precipMm = [], wind = [], gust = [], hum = [], uv = [], aqi = [], clouds = [];
  const aurora = auroraHourly(state.rawWeather, state.rawKp, nowIndex, n).hours;
  for (let k = 0; k < n; k++) {
    const i = nowIndex + k;
    const d = parseLocal(hourly.time[i]);
    labels.push(k === 0 ? 'Now' : hourLabel(d));
    // Missing readings stay null so charts draw gaps instead of zero dips.
    const convTemp = (v) => (!isNum(v) ? null : state.unit === 'F' ? cToF(v) : v);
    const convWind = (v) => (!isNum(v) ? null : state.unit === 'F' ? kmhToMph(v) : v);
    const numOrNull = (v) => (isNum(v) ? v : null);
    temp.push(convTemp(hourly.temperature_2m[i]));
    feels.push(convTemp(hourly.apparent_temperature[i]));
    pop.push(numOrNull(hourly.precipitation_probability[i]));
    const at = (arr) => (Array.isArray(arr) ? arr[i] : null);
    const liquid = (numOrNull(at(hourly.rain)) || 0) + (numOrNull(at(hourly.showers)) || 0);
    const [rainC, snowC] = splitPrecipChance(
      hourly.precipitation_probability[i], liquid, at(hourly.snowfall), hourly.weather_code[i], hourly.temperature_2m[i]);
    rainChance.push(rainC);
    snowChance.push(snowC);
    precipMm.push(numOrNull(hourly.precipitation[i]));
    wind.push(convWind(hourly.wind_speed_10m[i]));
    gust.push(convWind(hourly.wind_gusts_10m[i]));
    hum.push(numOrNull(hourly.relative_humidity_2m[i]));
    uv.push(numOrNull(hourly.uv_index[i]));
    clouds.push(numOrNull(hourly.cloud_cover[i]));
    const ai = nowIndexAqi + k;
    aqi.push(aqiHourly && aqiHourly.us_aqi && ai < aqiHourly.us_aqi.length ? numOrNull(aqiHourly.us_aqi[ai]) : null);
  }
  return {
    labels, temp, feels, pop, rainChance, snowChance, precipMm, wind, gust, hum, uv, aqi, clouds,
    auroraChance: aurora.map((h) => (isNum(h.chance) ? h.chance : null)), kp: aurora.map((h) => h.kp),
    sourceStart: nowIndex,
  };
}

function syncChartSelection(metric) {
  const activeMetric = metric || 'temp';
  state.activeMetric = activeMetric;
  document.querySelectorAll('.chart-tab').forEach((button) => {
    const isSelected = button.dataset.metric === activeMetric;
    button.setAttribute('aria-selected', String(isSelected));
  });
}

function renderChart(metric, { animate = true } = {}) {
  const allowed = ['temp', 'precip', 'wind', 'humidity', 'uv', 'aqi', 'clouds', 'aurora'];
  const activeMetric = allowed.includes(metric) ? metric : 'temp';
  state.activeMetric = activeMetric;
  syncChartSelection(activeMetric);
  const cd = state.chartData;
  if (!cd) return;
  const windUnit = windUnitLabel();
  let config;
  if (metric === 'temp') {
    config = {
      type: 'line', labels: cd.labels, nowIndex: 0, yFormat: (v) => Math.round(v) + '°',
      series: [{ name: 'Temperature', color: '#ff8a5b', data: cd.temp }, { name: 'Feels like', color: '#5bc8ff', data: cd.feels }],
      gridColor: 'rgba(255,255,255,0.5)', textColor: '#ffffff',
    };
    dom.chartLegend.innerHTML = legendDot('#ff8a5b', 'Temperature') + legendDot('#5bc8ff', 'Feels like');
  } else if (metric === 'precip') {
    config = {
      type: 'bar', labels: cd.labels, nowIndex: 0, yFormat: (v) => Math.round(v) + '%',
      series: [
        { name: 'Chance of rain', color: '#5bc8ff', data: cd.rainChance, stack: true },
        { name: 'Chance of snow', color: '#f2f7fd', data: cd.snowChance, stack: true, hideWhenZero: true },
      ],
      extraRows: [
        { name: 'Precipitation', color: '#8fd0ff', data: cd.precipMm, format: (v, i) => formatPrecip(v, cd.pop[i]) },
      ],
      gridColor: 'rgba(255,255,255,0.5)', textColor: '#ffffff',
    };
    dom.chartLegend.innerHTML = legendDot('#5bc8ff', 'Chance of rain')
      + (cd.snowChance.some((v) => v > 0) ? legendDot('#f2f7fd', 'Chance of snow') : '');
  } else if (metric === 'wind') {
    config = {
      type: 'line', labels: cd.labels, nowIndex: 0, yFormat: (v) => Math.round(v),
      series: [{ name: 'Wind', color: '#4cb782', data: cd.wind }, { name: 'Gusts', color: '#e8615c', data: cd.gust }],
      gridColor: 'rgba(255,255,255,0.5)', textColor: '#ffffff',
    };
    dom.chartLegend.innerHTML = legendDot('#4cb782', `Wind (${windUnit})`) + legendDot('#e8615c', 'Gusts');
  } else if (metric === 'humidity') {
    config = {
      type: 'line', labels: cd.labels, nowIndex: 0, yFormat: (v) => Math.round(v) + '%',
      series: [{ name: 'Humidity', color: '#5bc8ff', data: cd.hum }],
      gridColor: 'rgba(255,255,255,0.5)', textColor: '#ffffff',
    };
    dom.chartLegend.innerHTML = legendDot('#5bc8ff', 'Relative humidity');
  } else if (metric === 'uv') {
    config = {
      type: 'bar', labels: cd.labels, nowIndex: 0, yFormat: (v) => Math.round(v),
      series: [{ name: 'UV index', color: '#f0a93c', data: cd.uv }],
      gridColor: 'rgba(255,255,255,0.5)', textColor: '#ffffff',
    };
    dom.chartLegend.innerHTML = legendDot('#f0a93c', 'UV index');
  } else if (metric === 'aqi') {
    const barColors = cd.aqi.map((v) => aqiCategory(v).color);
    config = {
      type: 'bar', labels: cd.labels, nowIndex: 0, yFormat: (v) => Math.round(v),
      series: [{ name: 'US AQI', color: '#9aa4b2', data: cd.aqi, barColors }],
      gridColor: 'rgba(255,255,255,0.5)', textColor: '#ffffff',
    };
    dom.chartLegend.innerHTML = legendDot('#4cb782', 'Good') + legendDot('#f0a93c', 'Moderate') + legendDot('#e8615c', 'Unhealthy');
  } else if (metric === 'clouds') {
    config = {
      type: 'line', labels: cd.labels, nowIndex: 0, yFormat: (v) => Math.round(v) + '%',
      series: [{ name: 'Cloud cover', color: '#b8c4d6', data: cd.clouds }],
      gridColor: 'rgba(255,255,255,0.5)', textColor: '#ffffff',
    };
    dom.chartLegend.innerHTML = legendDot('#b8c4d6', 'Cloud cover');
  } else if (metric === 'aurora') {
    config = {
      type: 'bar', labels: cd.labels, nowIndex: 0, yFormat: (v) => Math.round(v) + '%', minYMax: 10,
      series: [{ name: 'Aurora chance', color: '#5be3a1', data: cd.auroraChance }],
      extraRows: [
        { name: 'Kp', color: '#b48cff', data: cd.kp, format: (v) => (v == null ? '—' : v.toFixed(1)) },
        { name: 'Clouds', color: '#b8c4d6', data: cd.clouds, format: (v) => (v == null ? '—' : `${Math.round(v)}%`) },
      ],
      gridColor: 'rgba(255,255,255,0.5)', textColor: '#ffffff',
    };
    dom.chartLegend.innerHTML = state.rawKp
      ? legendDot('#5be3a1', 'Chance to see aurora (dark hours)')
      : legendDot('#9aa4b2', 'Kp forecast unavailable');
  }
  config.selectedIndex = state.selectedHour - cd.sourceStart;
  state.chartConfig = config;
  Charts.render(dom.chartCanvas, config, { animate });
}
function renderAlerts(timeZone) {
  const alerts = state.alerts || [];
  dom.alertsList.hidden = alerts.length === 0;
  if (!alerts.length) { dom.alertsList.innerHTML = ''; return; }
  // Alert times are absolute instants; show them in the location's own timezone.
  const fmt = (iso) => {
    if (!iso) return null;
    const opts = { weekday: 'short', hour: 'numeric', minute: '2-digit' };
    try { return new Date(iso).toLocaleString([], { ...opts, timeZone }); } catch (_) { return new Date(iso).toLocaleString([], opts); }
  };
  const para = (text) => escapeHtml(text.trim()).split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, ' ')}</p>`).join('');
  dom.alertsList.innerHTML = alerts.map((a) => {
    const startMs = Date.parse(a.start);
    const when = a.end ? `${startMs > Date.now() ? `From ${fmt(a.start)} · ` : ''}Until ${fmt(a.end)}` : '';
    return `<details class="alert-card level-${escapeHtml(a.level)}" data-alert-id="${escapeHtml(a.id)}" ${state.openAlerts.has(a.id) ? 'open' : ''}>
      <summary>
        <svg class="alert-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-alert"/></svg>
        <span class="alert-head">
          <span class="alert-title">${escapeHtml(a.title)}</span>
          ${when ? `<span class="alert-meta">${escapeHtml(when)}</span>` : ''}
        </span>
        <svg class="alert-chevron" viewBox="0 0 24 24" fill="none" aria-hidden="true"><use href="#ic-chevron-down"/></svg>
      </summary>
      <div class="alert-body">
        ${para(a.description)}
        ${a.instruction ? `<p class="alert-instruction"><strong>What to do:</strong> ${escapeHtml(a.instruction.trim()).replace(/\n+/g, ' ')}</p>` : ''}
        <p class="alert-source">${escapeHtml(a.source)}${a.area ? ' · ' + escapeHtml(a.area) : ''}</p>
      </div>
    </details>`;
  }).join('');
}

function renderAuroraChips(weather, nowIndex) {
  const { needed, hours } = auroraHourly(weather, state.rawKp, nowIndex, 24);
  const fmtHour = (i) => (i === nowIndex ? 'now' : hourLabel(parseLocal(weather.hourly.time[i])));
  const avg = (vals) => (vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null);

  const kps = hours.map((h) => h.kp).filter((v) => v != null);
  const kpPeak = kps.length ? Math.max(...kps) : null;
  dom.auroraKp.textContent = kpPeak == null ? '—' : kpPeak.toFixed(1);
  dom.auroraKpSub.textContent = kpPeak == null ? 'forecast unavailable' : `24h peak · ${kpLevelLabel(kpPeak)}`;

  dom.auroraKpNeeded.textContent = needed > 9 ? '9+' : needed.toFixed(1);
  dom.auroraKpNeededSub.textContent = needed > 9 ? 'too far from the pole' : 'for a view on the horizon';

  const cloudAll = avg(hours.map((h) => h.cloud).filter((v) => v != null));
  const cloudNight = avg(hours.filter((h) => h.dark && h.cloud != null).map((h) => h.cloud));
  dom.auroraCloudiness.textContent = cloudAll == null ? '—' : `${Math.round(cloudAll)}%`;
  dom.auroraCloudinessSub.textContent = cloudNight == null ? '24h avg · no dark hours' : `24h avg · ${Math.round(cloudNight)}% after dark`;

  const best = hours.filter((h) => h.chance != null).reduce((a, h) => (!a || h.chance > a.chance ? h : a), null);
  dom.auroraChance.textContent = best ? `${Math.round(best.chance)}%` : '—';
  let note = 'needs Kp forecast';
  if (best) {
    if (!hours.some((h) => h.dark)) note = 'no dark hours';
    else if (best.chance >= 1) note = `best around ${fmtHour(best.index)}`;
    else if (kpPeak != null && kpPeak < needed - 1) note = 'activity too low here';
    else note = 'clouds in the way';
  }
  dom.auroraChanceSub.textContent = note;
}

function legendDot(color, label) { return `<span><i class="legend-dot" style="background:${color}"></i>${label}</span>`; }

/* ---------------------------------------------------------------------- */
/* Main render                                                            */
/* ---------------------------------------------------------------------- */

function render() {
  const weatherData = state.rawWeather;
  const aqiData = state.rawAqi;
  const cur = weatherData.current;
  const hourly = weatherData.hourly;
  const daily = weatherData.daily;

  const nowIndex = findNowIndex(hourly.time, cur.time);
  const info = weatherCodeInfo(cur.weather_code);
  const isDay = cur.is_day === 1;

  const nowIndexAqi = aqiData && aqiData.hourly ? findNowIndex(aqiData.hourly.time, aqiData.current.time) : 0;
  const sunrise = daily.sunrise && daily.sunrise[0] ? parseLocal(daily.sunrise[0]) : null;
  const sunset = daily.sunset && daily.sunset[0] ? parseLocal(daily.sunset[0]) : null;
  // Moonset can fall after midnight and come back null for "today" in the daily
  // array — fall back to tomorrow's row so a late-setting moon still shows.
  const moonrise = daily.moonrise && daily.moonrise[0] ? parseLocal(daily.moonrise[0]) : null;
  const moonsetRaw = (daily.moonset && (daily.moonset[0] || daily.moonset[1])) || null;
  const moonset = moonsetRaw ? parseLocal(moonsetRaw) : null;
  const moonPhase = daily.moon_phase ? daily.moon_phase[0] : null;
  const moonInfo = moonPhaseInfo(moonPhase);

  // --- header / location ---
  dom.heroLocation.textContent = state.placeName;
  renderAlerts(weatherData.timezone);
  dom.heroUpdated.textContent = 'Updated ' + parseLocal(cur.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  dom.sunTimes.textContent = `${sunrise ? 'Sunrise ' + sunrise.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'Sunrise —'} · ${sunset ? 'Sunset ' + sunset.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'Sunset —'}`;
  if (dom.moonTimes) {
    dom.moonTimes.textContent = `${moonInfo.emoji} ${moonInfo.label} · ${moonrise ? 'Moonrise ' + moonrise.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'Moonrise —'} · ${moonset ? 'Moonset ' + moonset.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'Moonset —'}`;
  }

  // --- hero temperature ---
  dom.tempValue.textContent = formatTemp(cur.temperature_2m);
  dom.tempUnitLabel.textContent = state.unit === 'F' ? '°F' : '°C';
  dom.conditionLabel.textContent = info.label;
  dom.feelsLike.textContent = `Feels like ${formatTemp(cur.apparent_temperature)}°`;
  dom.hiTemp.textContent = `H: ${formatTemp(daily.temperature_2m_max[0])}°`;
  dom.loTemp.textContent = `L: ${formatTemp(daily.temperature_2m_min[0])}°`;

  // --- chips ---
  const popSlice = hourly.precipitation_probability.slice(nowIndex, Math.min(hourly.time.length, nowIndex + 24));
  const precipSlice = hourly.precipitation.slice(nowIndex, Math.min(hourly.time.length, nowIndex + 24));
  const maxNum = (arr) => arr.reduce((m, v) => (isNum(v) && v > m ? v : m), 0);
  const popNext6 = maxNum(popSlice.slice(0, Math.min(6, popSlice.length)));
  const popMax24 = maxNum(popSlice);
  const precipSum24 = precipSlice.reduce((a, b) => a + (isNum(b) ? b : 0), 0);
  const uvNow = isNum(hourly.uv_index[nowIndex]) ? hourly.uv_index[nowIndex] : null;
  const uvMax = daily.uv_index_max ? daily.uv_index_max[0] : uvNow;
  const visibilityNow = hourly.visibility ? hourly.visibility[nowIndex] : null;
  const aqiUS = aqiData && aqiData.current ? aqiData.current.us_aqi : null;
  renderAuroraChips(weatherData, nowIndex);

  dom.chipPrecip.textContent = formatPrecip(cur.precipitation);
  dom.chipPrecipSub.textContent = cur.precipitation > 0 ? 'falling now' : (popNext6 >= 10 ? `${Math.round(popNext6)}% chance later` : 'none expected');

  dom.chipWind.textContent = `${formatWind(cur.wind_speed_10m)} ${windUnitLabel()}`;
  dom.chipWindSub.textContent = degToCompass(cur.wind_direction_10m);
  dom.chipGust.textContent = `${formatWind(cur.wind_gusts_10m)} ${windUnitLabel()}`;
  dom.chipHumidity.textContent = isNum(cur.relative_humidity_2m) ? `${Math.round(cur.relative_humidity_2m)}%` : '—';

  const aqiCat = aqiCategory(aqiUS);
  dom.chipAqi.textContent = aqiUS != null ? Math.round(aqiUS) : '—';
  dom.chipAqiSub.textContent = aqiCat.label;
  dom.aqiDot.style.background = aqiCat.color;

  dom.chipUv.textContent = uvNow != null ? Math.round(uvNow) : '—';
  dom.chipUvSub.textContent = uvCategory(uvNow);
  dom.chipPressure.textContent = formatPressure(cur.pressure_msl);
  dom.chipVisibility.textContent = formatVisibility(visibilityNow);
  dom.chipVisibilitySub.textContent = visibilityNote(visibilityNow);

  // --- scene + mascot ---
  document.body.className = `is-${isDay ? 'day' : 'night'} weather-${info.category}`;
  WeatherScene.setScene({
    category: info.category, code: cur.weather_code, isDay,
    windKph: cur.wind_speed_10m, precipMm: cur.precipitation, feelsLike: cur.apparent_temperature,
    sunrise, sunset, moonrise, moonset, moonPhase, now: parseLocal(cur.time),
  });

  // --- hourly strip + charts ---
  // Auto-refresh re-renders every few minutes; keep the user's picked hour
  // (matched by timestamp) and tab rather than snapping back to "Now".
  const keptHour = state.selectedTime ? hourly.time.indexOf(state.selectedTime) : -1;
  state.selectedHour = keptHour >= nowIndex && keptHour < nowIndex + 48 ? keptHour : nowIndex;
  state.selectedTime = hourly.time[state.selectedHour];
  renderHourStrip(hourly, nowIndex);
  state.chartData = buildChartDatasets(hourly, nowIndex, aqiData ? aqiData.hourly : null, nowIndexAqi);
  syncChartSelection(state.activeMetric);
  renderChart(state.activeMetric);

  // --- guidance ---
  renderGuidance({
    feelsLike: cur.apparent_temperature, windKph: cur.wind_speed_10m,
    popNext6, popMax24, precipNow: cur.precipitation, precipSum24,
    uvMax, visibilityNow, aqiUS, isDay,
  });

  document.title = `${formatTemp(cur.temperature_2m)}° · ${state.placeName} — Skylark`;
}

/* ---------------------------------------------------------------------- */
/* Search UI                                                              */
/* ---------------------------------------------------------------------- */

function closeResults() {
  suggestSeq++; // any suggestion fetch still in flight is now stale
  dom.resultsPanel.classList.remove('is-open');
  dom.resultsPanel.innerHTML = '';
}

function renderResultsPanel(results, q) {
  if (!results.length) {
    dom.resultsPanel.innerHTML = `<div class="r-empty">No matches for "${escapeHtml(q)}"</div>`;
    dom.resultsPanel.classList.add('is-open');
    return;
  }
  state.lastResults = results;
  // Place names come from a third-party API — escape before innerHTML.
  dom.resultsPanel.innerHTML = results.map((r, idx) => `
    <button type="button" data-idx="${idx}" role="option">
      <div class="r-place">${escapeHtml(r.name)}</div>
      <div class="r-region">${escapeHtml([r.admin1, r.country].filter(Boolean).join(', '))}</div>
    </button>`).join('');
  dom.resultsPanel.classList.add('is-open');
  dom.resultsPanel.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const r = state.lastResults[Number(btn.dataset.idx)];
      closeResults();
      dom.searchInput.value = '';
      selectResult(r);
    });
  });
}

// Decides what pressing Enter should do with a result set. Auto-select only
// when the choice is unambiguous: exactly one result, or exactly one result
// whose name matches the query exactly. Several same-name cities (the many
// Londons) must show the list — picking the first exact match would silently
// choose the wrong one.
function pickSubmitResult(results, q) {
  if (!results.length) return { action: 'none' };
  const exact = results.filter((r) => r.name && r.name.toLowerCase() === q.toLowerCase());
  if (exact.length === 1) return { action: 'select', result: exact[0] };
  if (results.length === 1) return { action: 'select', result: results[0] };
  return { action: 'list' };
}

async function doSuggest(q) {
  const seq = ++suggestSeq;
  try {
    const results = await geocodeSearch(q);
    // A newer keystroke (or closing the panel) superseded this request;
    // rendering now would overwrite fresher suggestions with stale ones.
    if (seq !== suggestSeq) return;
    if (dom.searchInput.value.trim() !== q) return;
    renderResultsPanel(results, q);
  } catch (_) { /* silent — suggestions are best-effort */ }
}

/* ---------------------------------------------------------------------- */
/* Install prompt                                                         */
/* ---------------------------------------------------------------------- */

function isStandaloneDisplay() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

function installDismissedRecently() {
  const raw = localStorage.getItem('skylark:installDismissedAt');
  if (!raw) return false;
  return (Date.now() - Number(raw)) < 14 * 24 * 60 * 60 * 1000;
}

function showInstallBanner(mode) {
  if (isStandaloneDisplay() || installDismissedRecently()) return;
  dom.installBanner.classList.add('is-visible');
  if (mode === 'ios') {
    dom.installCopy.textContent = 'Install Skylark: tap Share, then "Add to Home Screen".';
    dom.installBtn.style.display = 'none';
  } else {
    dom.installCopy.textContent = 'Install Skylark for one-tap weather from your home screen.';
    dom.installBtn.style.display = '';
  }
}

function wireInstallPrompt() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    showInstallBanner('android');
  });
  dom.installBtn.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    dom.installBanner.classList.remove('is-visible');
  });
  dom.installDismiss.addEventListener('click', () => {
    dom.installBanner.classList.remove('is-visible');
    localStorage.setItem('skylark:installDismissedAt', String(Date.now()));
  });
  window.addEventListener('appinstalled', () => { dom.installBanner.classList.remove('is-visible'); });

  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream;
  if (isIOS && !isStandaloneDisplay()) {
    setTimeout(() => showInstallBanner('ios'), 4000);
  }
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
  // The service worker takes over instantly on deploy (skipWaiting + clients.claim
  // in sw.js), but a tab that's already open keeps showing the HTML it loaded
  // with until it reloads — without this it can look like a new deploy "didn't
  // take" (stale footer version, missing features) until the user manually
  // refreshes twice.
  let reloadedForUpdate = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloadedForUpdate) return;
    reloadedForUpdate = true;
    window.location.reload();
  });
}

/* ---------------------------------------------------------------------- */
/* Version badge                                                          */
/* ---------------------------------------------------------------------- */

function applyVersionText(text) {
  if (dom.appVersion) dom.appVersion.textContent = text;
}

async function updateAppVersion() {
  const versionMeta = document.querySelector('meta[name="app-version"]');
  applyVersionText(versionMeta ? versionMeta.content : 'dev');

  // The meta tag above is a manually-set fallback and easy to forget to bump.
  // On a GitHub Pages project site (owner.github.io/repo/) we can instead ask
  // GitHub which commit is actually live, so the footer never lags behind.
  const hostMatch = location.hostname.match(/^([^.]+)\.github\.io$/i);
  const repo = location.pathname.split('/').filter(Boolean)[0];
  if (!hostMatch || !repo) return;
  const owner = hostMatch[1];

  const cacheKey = 'skylark:versionCache';
  try {
    const cached = JSON.parse(localStorage.getItem(cacheKey) || 'null');
    if (cached && cached.owner === owner && cached.repo === repo && Date.now() - cached.at < 30 * 60 * 1000) {
      applyVersionText(cached.sha);
      return;
    }
  } catch (_) {}

  try {
    const res = await fetchWithTimeout(`https://api.github.com/repos/${owner}/${repo}/commits?per_page=1`, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return;
    const data = await res.json();
    const sha = data && data[0] && data[0].sha ? data[0].sha.slice(0, 7) : null;
    if (!sha) return;
    applyVersionText(sha);
    try { localStorage.setItem(cacheKey, JSON.stringify({ owner, repo, sha, at: Date.now() })); } catch (_) {}
  } catch (_) { /* offline or rate-limited — keep the static fallback */ }
}

/* ---------------------------------------------------------------------- */
/* Wiring + bootstrap                                                     */
/* ---------------------------------------------------------------------- */

function cacheDom() {
  const byId = (id) => document.getElementById(id);
  dom = {
    stateLoading: byId('state-loading'), stateError: byId('state-error'),
    loadingTitle: byId('loading-title'), errorTitle: byId('error-title'), errorBody: byId('error-body'), errorRetry: byId('error-retry'),
    hero: byId('hero'), hourlySection: byId('hourly-section'), guidanceSection: byId('guidance-section'), appFooter: byId('app-footer'),
    heroLocation: byId('hero-location'), heroUpdated: byId('hero-updated'),
    tempValue: byId('temp-value'), tempUnitLabel: byId('temp-unit-label'), conditionLabel: byId('condition-label'),
    feelsLike: byId('feels-like'), hiTemp: byId('hi-temp'), loTemp: byId('lo-temp'), appVersion: byId('app-version'), modelName: byId('model-name'),
    chipPrecip: byId('chip-precip'), chipPrecipSub: byId('chip-precip-sub'),
    chipWind: byId('chip-wind'), chipWindSub: byId('chip-wind-sub'), chipGust: byId('chip-gust'),
    chipHumidity: byId('chip-humidity'), chipAqi: byId('chip-aqi'), chipAqiSub: byId('chip-aqi-sub'), aqiDot: byId('aqi-dot'),
    chipUv: byId('chip-uv'), chipUvSub: byId('chip-uv-sub'), chipPressure: byId('chip-pressure'),
    chipVisibility: byId('chip-visibility'), chipVisibilitySub: byId('chip-visibility-sub'),
    hourStrip: byId('hour-strip'), chartCanvas: byId('chart-canvas'), chartLegend: byId('chart-legend'), chartTooltip: byId('chart-tooltip'),
    alertsList: byId('alerts-list'),
    auroraKp: byId('aurora-kp'), auroraKpSub: byId('aurora-kp-sub'),
    auroraKpNeeded: byId('aurora-kp-needed'), auroraKpNeededSub: byId('aurora-kp-needed-sub'),
    auroraCloudiness: byId('aurora-cloudiness'), auroraCloudinessSub: byId('aurora-cloudiness-sub'),
    auroraChance: byId('aurora-chance'), auroraChanceSub: byId('aurora-chance-sub'),
    guidanceGrid: byId('guidance-grid'), sunTimes: byId('sun-times'), moonTimes: byId('moon-times'),
    searchForm: byId('search-form'), searchInput: byId('search-input'), resultsPanel: byId('results-panel'),
    locateBtn: byId('locate-btn'), unitC: byId('unit-c'), unitF: byId('unit-f'), scrollCue: byId('scroll-cue'),
    installBanner: byId('install-banner'), installBtn: byId('install-btn'), installDismiss: byId('install-dismiss'), installCopy: byId('install-copy'),
    toast: byId('toast'),
  };
}

function setUnit(u) {
  if (state.unit === u) return;
  state.unit = u;
  try { localStorage.setItem('skylark:unit', u); } catch (_) {}
  dom.unitC.setAttribute('aria-pressed', String(u === 'C'));
  dom.unitF.setAttribute('aria-pressed', String(u === 'F'));
  if (state.rawWeather) render();
}

function wireEvents() {
  dom.searchForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = dom.searchInput.value.trim();
    if (q.length < 2) return;
    closeResults();
    try {
      const results = await geocodeSearch(q);
      const pick = pickSubmitResult(results, q);
      if (pick.action === 'none') { toast(`No matches for "${q}"`); return; }
      if (pick.action === 'select') { selectResult(pick.result); return; }
      renderResultsPanel(results, q);
      const first = dom.resultsPanel.querySelector('button');
      if (first) first.focus();
    } catch (_) { toast('Search failed — check your connection.'); }
  });

  dom.searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeResults(); return; }
    if (e.key === 'ArrowDown' && dom.resultsPanel.classList.contains('is-open')) {
      const first = dom.resultsPanel.querySelector('button');
      if (first) { e.preventDefault(); first.focus(); }
    }
  });

  dom.searchInput.addEventListener('input', () => {
    clearTimeout(searchDebounceTimer);
    const q = dom.searchInput.value.trim();
    if (q.length < 2) { closeResults(); return; }
    searchDebounceTimer = setTimeout(() => doSuggest(q), 320);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) closeResults();
  });

  dom.locateBtn.addEventListener('click', useMyLocation);
  dom.unitC.addEventListener('click', () => setUnit('C'));
  dom.unitF.addEventListener('click', () => setUnit('F'));

  dom.scrollCue.addEventListener('click', () => {
    dom.hourlySection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  document.querySelectorAll('.chart-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const metric = btn.dataset.metric;
      syncChartSelection(metric);
      renderChart(metric);
    });
  });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (state.chartData) renderChart(state.activeMetric, { animate: false }); }, 200);
  });

  dom.chartCanvas.addEventListener('pointermove', showChartTooltip);
  dom.chartCanvas.addEventListener('pointerleave', hideChartTooltip);
  dom.chartCanvas.addEventListener('click', (event) => {
    const index = chartIndexAtEvent(event);
    if (index == null) return;
    selectHour(state.chartData.sourceStart + index, { scrollStrip: true });
    showChartTooltip(event);
  });
  // 'toggle' doesn't bubble, so listen in the capture phase.
  dom.alertsList.addEventListener('toggle', (event) => {
    const card = event.target.closest('[data-alert-id]');
    if (!card) return;
    if (card.open) state.openAlerts.add(card.dataset.alertId); else state.openAlerts.delete(card.dataset.alertId);
  }, true);
  dom.hourStrip.addEventListener('click', (event) => {
    const button = event.target.closest('[data-hour-index]');
    if (!button) return;
    selectHour(Number(button.dataset.hourIndex));
  });
}

function selectHour(index, { scrollStrip = false } = {}) {
  state.selectedHour = index;
  state.selectedTime = state.rawWeather.hourly.time[index];
  syncHourSelection(scrollStrip);
  renderChart(state.activeMetric, { animate: false });
}

function syncHourSelection(scrollStrip) {
  dom.hourStrip.querySelectorAll('[data-hour-index]').forEach((button) => {
    const selected = Number(button.dataset.hourIndex) === state.selectedHour;
    button.classList.toggle('is-selected', selected);
    button.setAttribute('aria-pressed', String(selected));
    if (selected && scrollStrip) {
      // Centre the card horizontally without nudging the page vertically.
      const strip = dom.hourStrip.getBoundingClientRect();
      const card = button.getBoundingClientRect();
      dom.hourStrip.scrollBy({ left: card.left - strip.left - (strip.width - card.width) / 2, behavior: 'smooth' });
    }
  });
}

function chartIndexAtEvent(event) {
  if (!state.chartData) return null;
  return Charts.indexAt(dom.chartCanvas, event.clientX, state.chartData.labels.length);
}

function chartValueLabel(metric, value) {
  if (value == null || Number.isNaN(value)) return '—';
  if (metric === 'temp') return `${Math.round(value)}°`;
  if (metric === 'precip') return `${Math.round(value)}%`;
  if (metric === 'wind') return `${Math.round(value)} ${windUnitLabel()}`;
  if (metric === 'humidity') return `${Math.round(value)}%`;
  if (metric === 'uv') return `${Math.round(value)}`;
  if (metric === 'aqi') return `${Math.round(value)}`;
  if (metric === 'clouds' || metric === 'aurora') return `${Math.round(value)}%`;
  return `${Math.round(value)}`;
}

// Tooltip rows for one chart index. A series flagged hideWhenZero (the snow
// chance) is omitted while its value is 0 or missing; other rows always
// show, including a 0% rain chance.
function chartTooltipRows(config, metric, index) {
  const row = (color, name, value) => `<span class="tt-row"><i class="tt-dot" style="background:${color}"></i>${name}: <strong>${value}</strong></span>`;
  return config.series
    .filter((s) => !(s.hideWhenZero && !(s.data[index] > 0)))
    .map((s) => row((s.barColors && s.barColors[index]) || s.color, s.name, chartValueLabel(metric, s.data[index])))
    .concat((config.extraRows || []).map((r) => row(r.color, r.name, r.format(r.data[index], index))))
    .join('');
}

function showChartTooltip(event) {
  if (!state.chartData || !state.chartConfig) return;
  const rect = dom.chartCanvas.getBoundingClientRect();
  const index = chartIndexAtEvent(event);
  const metric = state.activeMetric || 'temp';
  const time = state.chartData.labels[index];
  const rows = chartTooltipRows(state.chartConfig, metric, index);

  // Snap the tooltip to the data point (drawn by Charts.hover) instead of the raw pointer.
  const anchor = Charts.hover(index) || { x: event.clientX - rect.left, y: rect.height / 2 };
  const tip = dom.chartTooltip;
  tip.innerHTML = `<span class="tt-time">${time}</span>${rows}`;
  const half = tip.offsetWidth / 2;
  tip.style.left = `${Math.min(Math.max(anchor.x, half), rect.width - half)}px`;
  // Flip below the point near the top so it doesn't cover the tabs.
  const below = anchor.y < tip.offsetHeight + 12;
  tip.classList.toggle('below', below);
  tip.style.top = `${anchor.y}px`;
  tip.classList.add('visible');
}

function hideChartTooltip() {
  dom.chartTooltip.classList.remove('visible');
  Charts.hover(null);
}

function bootstrapLocation() {
  const params = new URLSearchParams(window.location.search);
  const demoMode = params.get('demo');
  if (demoMode) {
    const preset = DEMO_WEATHER_PRESETS.find((item) => item.id === demoMode) || DEMO_WEATHER_PRESETS[0];
    loadDemoWeatherPreset(preset.id, `Skylark Weather Lab — ${preset.label}`);
    return;
  }

  const saved = loadLastLocation();
  if (saved && typeof saved.lat === 'number' && typeof saved.lon === 'number') {
    loadLocation(saved.lat, saved.lon, saved.label || 'Your location', { countryCode: saved.countryCode || '' });
    return;
  }
  showNotice({
    title: 'Welcome to Skylark',
    body: 'Search a city above, or allow location access to see your local sky.',
    actionLabel: 'Use my location',
    action: useMyLocation,
  });
}

document.addEventListener('DOMContentLoaded', () => {
  cacheDom();
  updateAppVersion();

  const savedUnit = (() => { try { return localStorage.getItem('skylark:unit'); } catch (_) { return null; } })();
  if (savedUnit === 'F' || savedUnit === 'C') {
    state.unit = savedUnit;
    dom.unitC.setAttribute('aria-pressed', String(savedUnit === 'C'));
    dom.unitF.setAttribute('aria-pressed', String(savedUnit === 'F'));
  }

  // Background tabs get their setInterval throttled hard by the browser (especially
  // on mobile), so the periodic tick alone can't be trusted to catch up promptly —
  // also check the moment the tab/window is actually looked at again.
  document.addEventListener('visibilitychange', refreshIfStale);
  window.addEventListener('focus', refreshIfStale);
  window.addEventListener('pageshow', refreshIfStale);

  wireEvents();
  WeatherScene.init(document.getElementById('scene-canvas'), document.getElementById('sky-a'), document.getElementById('sky-b'));
  registerServiceWorker();
  wireInstallPrompt();
  bootstrapLocation();
});
