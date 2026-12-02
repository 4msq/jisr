import { DateTime } from 'luxon';

export interface CurrentTimeResult {
  timezone: string;
  time24: string;
  time12Ar: string;
  dateIso: string;
  dateGregorianAr: string;
  dateHijriAr: string;
  dayNameAr: string;
  spokenSummaryAr: string;
}

export interface WeatherForecastDay {
  date: string;
  dayNameAr: string;
  conditionAr: string;
  maxC: number;
  minC: number;
  rainChancePct: number | null;
}

export interface WeatherResult {
  city: string;
  country: string;
  temperatureC: number;
  feelsLikeC: number;
  humidityPct: number;
  windKmh: number;
  conditionAr: string;
  todayMaxC: number | null;
  todayMinC: number | null;
  forecast: WeatherForecastDay[];
  source: 'open-meteo' | 'wttr';
  spokenSummaryAr: string;
}

export interface WebSearchHit {
  title: string;
  snippet: string;
  url: string;
}

export interface WebSearchResult {
  query: string;
  instantAnswer: string | null;
  wikipediaSummary: string | null;
  results: WebSearchHit[];
  spokenHint: string;
}

const KNOWN_CITIES: Record<string, { nameAr: string; countryAr: string; lat: number; lon: number }> = {
  الرياض: { nameAr: 'الرياض', countryAr: 'السعودية', lat: 24.7136, lon: 46.6753 },
  riyadh: { nameAr: 'الرياض', countryAr: 'السعودية', lat: 24.7136, lon: 46.6753 },
  جدة: { nameAr: 'جدة', countryAr: 'السعودية', lat: 21.4858, lon: 39.1925 },
  جده: { nameAr: 'جدة', countryAr: 'السعودية', lat: 21.4858, lon: 39.1925 },
  jeddah: { nameAr: 'جدة', countryAr: 'السعودية', lat: 21.4858, lon: 39.1925 },
  الدمام: { nameAr: 'الدمام', countryAr: 'السعودية', lat: 26.4207, lon: 50.0888 },
  dammam: { nameAr: 'الدمام', countryAr: 'السعودية', lat: 26.4207, lon: 50.0888 },
  الخبر: { nameAr: 'الخبر', countryAr: 'السعودية', lat: 26.2172, lon: 50.1971 },
  khobar: { nameAr: 'الخبر', countryAr: 'السعودية', lat: 26.2172, lon: 50.1971 },
  مكة: { nameAr: 'مكة المكرمة', countryAr: 'السعودية', lat: 21.3891, lon: 39.8579 },
  مكه: { nameAr: 'مكة المكرمة', countryAr: 'السعودية', lat: 21.3891, lon: 39.8579 },
  'مكة المكرمة': { nameAr: 'مكة المكرمة', countryAr: 'السعودية', lat: 21.3891, lon: 39.8579 },
  mecca: { nameAr: 'مكة المكرمة', countryAr: 'السعودية', lat: 21.3891, lon: 39.8579 },
  makkah: { nameAr: 'مكة المكرمة', countryAr: 'السعودية', lat: 21.3891, lon: 39.8579 },
  المدينة: { nameAr: 'المدينة المنورة', countryAr: 'السعودية', lat: 24.5247, lon: 39.5692 },
  المدينه: { nameAr: 'المدينة المنورة', countryAr: 'السعودية', lat: 24.5247, lon: 39.5692 },
  'المدينة المنورة': { nameAr: 'المدينة المنورة', countryAr: 'السعودية', lat: 24.5247, lon: 39.5692 },
  medina: { nameAr: 'المدينة المنورة', countryAr: 'السعودية', lat: 24.5247, lon: 39.5692 },
  أبها: { nameAr: 'أبها', countryAr: 'السعودية', lat: 18.2164, lon: 42.5053 },
  ابها: { nameAr: 'أبها', countryAr: 'السعودية', lat: 18.2164, lon: 42.5053 },
  abha: { nameAr: 'أبها', countryAr: 'السعودية', lat: 18.2164, lon: 42.5053 },
  الطائف: { nameAr: 'الطائف', countryAr: 'السعودية', lat: 21.2703, lon: 40.4158 },
  الطايف: { nameAr: 'الطائف', countryAr: 'السعودية', lat: 21.2703, lon: 40.4158 },
  taif: { nameAr: 'الطائف', countryAr: 'السعودية', lat: 21.2703, lon: 40.4158 },
  تبوك: { nameAr: 'تبوك', countryAr: 'السعودية', lat: 28.3838, lon: 36.555 },
  tabuk: { nameAr: 'تبوك', countryAr: 'السعودية', lat: 28.3838, lon: 36.555 },
  حائل: { nameAr: 'حائل', countryAr: 'السعودية', lat: 27.5114, lon: 41.7208 },
  حايل: { nameAr: 'حائل', countryAr: 'السعودية', lat: 27.5114, lon: 41.7208 },
  القصيم: { nameAr: 'بريدة (القصيم)', countryAr: 'السعودية', lat: 26.326, lon: 43.975 },
  بريدة: { nameAr: 'بريدة', countryAr: 'السعودية', lat: 26.326, lon: 43.975 },
  بريده: { nameAr: 'بريدة', countryAr: 'السعودية', lat: 26.326, lon: 43.975 },
  جازان: { nameAr: 'جازان', countryAr: 'السعودية', lat: 16.8892, lon: 42.5511 },
  نجران: { nameAr: 'نجران', countryAr: 'السعودية', lat: 17.4933, lon: 44.1277 },
  ينبع: { nameAr: 'ينبع', countryAr: 'السعودية', lat: 24.0895, lon: 38.0618 },
  الجبيل: { nameAr: 'الجبيل', countryAr: 'السعودية', lat: 27.0046, lon: 49.646 },
  الأحساء: { nameAr: 'الأحساء', countryAr: 'السعودية', lat: 25.3833, lon: 49.5833 },
  الاحساء: { nameAr: 'الأحساء', countryAr: 'السعودية', lat: 25.3833, lon: 49.5833 },
  دبي: { nameAr: 'دبي', countryAr: 'الإمارات', lat: 25.2048, lon: 55.2708 },
  dubai: { nameAr: 'دبي', countryAr: 'الإمارات', lat: 25.2048, lon: 55.2708 },
  أبوظبي: { nameAr: 'أبوظبي', countryAr: 'الإمارات', lat: 24.4539, lon: 54.3773 },
  ابوظبي: { nameAr: 'أبوظبي', countryAr: 'الإمارات', lat: 24.4539, lon: 54.3773 },
  الدوحة: { nameAr: 'الدوحة', countryAr: 'قطر', lat: 25.2854, lon: 51.531 },
  الدوحه: { nameAr: 'الدوحة', countryAr: 'قطر', lat: 25.2854, lon: 51.531 },
  الكويت: { nameAr: 'الكويت', countryAr: 'الكويت', lat: 29.3759, lon: 47.9774 },
  المنامة: { nameAr: 'المنامة', countryAr: 'البحرين', lat: 26.2285, lon: 50.586 },
  مسقط: { nameAr: 'مسقط', countryAr: 'عُمان', lat: 23.588, lon: 58.3829 },
  القاهرة: { nameAr: 'القاهرة', countryAr: 'مصر', lat: 30.0444, lon: 31.2357 },
  القاهره: { nameAr: 'القاهرة', countryAr: 'مصر', lat: 30.0444, lon: 31.2357 },
  cairo: { nameAr: 'القاهرة', countryAr: 'مصر', lat: 30.0444, lon: 31.2357 },
  عمان: { nameAr: 'عمّان', countryAr: 'الأردن', lat: 31.9454, lon: 35.9284 },
  لندن: { nameAr: 'لندن', countryAr: 'المملكة المتحدة', lat: 51.5072, lon: -0.1276 },
  london: { nameAr: 'لندن', countryAr: 'المملكة المتحدة', lat: 51.5072, lon: -0.1276 },
  إسطنبول: { nameAr: 'إسطنبول', countryAr: 'تركيا', lat: 41.0082, lon: 28.9784 },
  اسطنبول: { nameAr: 'إسطنبول', countryAr: 'تركيا', lat: 41.0082, lon: 28.9784 },
};

function wmoCodeToArabic(code: number): string {
  if (code === 0) return 'صافي ومشمس';
  if (code === 1) return 'صافي غالبًا';
  if (code === 2) return 'غائم جزئيًا';
  if (code === 3) return 'غائم كليًا';
  if (code === 45 || code === 48) return 'ضباب';
  if (code >= 51 && code <= 55) return 'رذاذ خفيف';
  if (code >= 56 && code <= 57) return 'رذاذ متجمد';
  if (code === 61) return 'أمطار خفيفة';
  if (code === 63) return 'أمطار متوسطة';
  if (code === 65) return 'أمطار غزيرة';
  if (code >= 66 && code <= 67) return 'أمطار متجمدة';
  if (code >= 71 && code <= 77) return 'ثلوج';
  if (code >= 80 && code <= 82) return 'زخات مطر';
  if (code >= 85 && code <= 86) return 'زخات ثلجية';
  if (code === 95) return 'عاصفة رعدية';
  if (code >= 96) return 'عاصفة رعدية مع بَرَد';
  return 'معتدل';
}

function normalizeCityKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^(?:في|ب|الطقس في|طقس|جو|الجو في)\s+/i, '')
    .replace(/[؟?،,.!]/g, '')
    .trim();
}

async function fetchWithTimeout(url: string, timeoutMs = 4500, headers?: Record<string, string>): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: ac.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'ar,en;q=0.8',
        ...headers,
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

export function getCurrentTimeInfo(timezone = 'Asia/Riyadh', nowDate: Date = new Date()): CurrentTimeResult {
  const tz = timezone?.trim() || 'Asia/Riyadh';
  let dt = DateTime.fromJSDate(nowDate).setZone(tz);
  if (!dt.isValid) {
    dt = DateTime.fromJSDate(nowDate).setZone('Asia/Riyadh');
  }
  const jsDate = dt.toJSDate();
  const hour24 = dt.hour;
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  const minuteStr = String(dt.minute).padStart(2, '0');
  const periodAr = hour24 < 12 ? 'صباحًا' : 'مساءً';
  const time12Ar = `${hour12}:${minuteStr} ${periodAr}`;
  const time24 = dt.toFormat('HH:mm');
  const dateIso = dt.toISODate() || nowDate.toISOString().slice(0, 10);

  const dayNameAr = new Intl.DateTimeFormat('ar-SA', { weekday: 'long', timeZone: dt.zoneName || 'Asia/Riyadh' }).format(
    jsDate
  );
  const dateGregorianAr = new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: dt.zoneName || 'Asia/Riyadh',
  }).format(jsDate);
  const dateHijriAr = new Intl.DateTimeFormat('ar-SA-u-ca-islamic-umalqura', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: dt.zoneName || 'Asia/Riyadh',
  }).format(jsDate);

  const spokenSummaryAr = `الساعة الآن ${time12Ar}، اليوم ${dayNameAr} الموافق ${dateGregorianAr} (${dateHijriAr}).`;

  return {
    timezone: dt.zoneName || tz,
    time24,
    time12Ar,
    dateIso,
    dateGregorianAr,
    dateHijriAr,
    dayNameAr,
    spokenSummaryAr,
  };
}

async function resolveCityCoords(
  cityInput?: string
): Promise<{ nameAr: string; countryAr: string; lat: number; lon: number }> {
  const cleaned = normalizeCityKey(cityInput || '');
  if (!cleaned) {
    // Auto-detect city via IP quickly, fallback to Riyadh
    try {
      const geoRes = await fetchWithTimeout('http://ip-api.com/json/?fields=status,city,country,lat,lon', 1800);
      if (geoRes.ok) {
        const g = (await geoRes.json()) as {
          status?: string;
          city?: string;
          country?: string;
          lat?: number;
          lon?: number;
        };
        if (g.status === 'success' && typeof g.lat === 'number' && typeof g.lon === 'number') {
          const mapped = g.city ? KNOWN_CITIES[g.city.toLowerCase()] : undefined;
          return {
            nameAr: mapped?.nameAr || g.city || 'الرياض',
            countryAr: mapped?.countryAr || g.country || 'السعودية',
            lat: g.lat,
            lon: g.lon,
          };
        }
      }
    } catch {
      // fallback to Riyadh
    }
    return KNOWN_CITIES['الرياض'];
  }

  if (KNOWN_CITIES[cleaned]) {
    return KNOWN_CITIES[cleaned];
  }

  // Try Open-Meteo Geocoding API (supports Arabic & English)
  for (const lang of ['ar', 'en']) {
    try {
      const res = await fetchWithTimeout(
        `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cleaned)}&count=1&language=${lang}&format=json`,
        3500
      );
      if (res.ok) {
        const data = (await res.json()) as {
          results?: Array<{ name?: string; country?: string; latitude?: number; longitude?: number }>;
        };
        const hit = data.results?.[0];
        if (hit && typeof hit.latitude === 'number' && typeof hit.longitude === 'number') {
          return {
            nameAr: hit.name || cityInput!.trim(),
            countryAr: hit.country || '',
            lat: hit.latitude,
            lon: hit.longitude,
          };
        }
      }
    } catch {
      // try next language
    }
  }

  return KNOWN_CITIES['الرياض'];
}

const WEATHER_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_CACHE_TTL_MS = 2 * 60 * 1000;
const weatherCache = new Map<string, { value: WeatherResult; expiresAt: number }>();
const searchCache = new Map<string, { value: WebSearchResult; expiresAt: number }>();

function setBoundedCache<T>(map: Map<string, { value: T; expiresAt: number }>, key: string, value: T, ttlMs: number) {
  if (map.size >= 100) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

export function clearWebToolsCache() {
  weatherCache.clear();
  searchCache.clear();
}

export async function getWeatherInfo(cityInput?: string): Promise<WeatherResult> {
  const cacheKey = normalizeCityKey(cityInput || 'الرياض') || 'الرياض';
  const cached = weatherCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const loc = await resolveCityCoords(cityInput);

  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}` +
      `&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max` +
      `&timezone=auto&forecast_days=3`;
    const res = await fetchWithTimeout(url, 4500);
    if (res.ok) {
      const data = (await res.json()) as {
        current?: {
          temperature_2m?: number;
          relative_humidity_2m?: number;
          apparent_temperature?: number;
          weather_code?: number;
          wind_speed_10m?: number;
        };
        daily?: {
          time?: string[];
          weather_code?: number[];
          temperature_2m_max?: number[];
          temperature_2m_min?: number[];
          precipitation_probability_max?: Array<number | null>;
        };
      };
      const cur = data.current;
      if (cur && typeof cur.temperature_2m === 'number') {
        const tempC = Math.round(cur.temperature_2m);
        const feelsC = Math.round(cur.apparent_temperature ?? cur.temperature_2m);
        const hum = Math.round(cur.relative_humidity_2m ?? 0);
        const wind = Math.round(cur.wind_speed_10m ?? 0);
        const condAr = wmoCodeToArabic(cur.weather_code ?? 0);

        const forecast: WeatherForecastDay[] = [];
        const dates = data.daily?.time || [];
        for (let i = 0; i < dates.length; i++) {
          const dStr = dates[i];
          const dayNameAr = (() => {
            try {
              return new Intl.DateTimeFormat('ar-SA', { weekday: 'long' }).format(new Date(`${dStr}T12:00:00Z`));
            } catch {
              return dStr;
            }
          })();
          forecast.push({
            date: dStr,
            dayNameAr,
            conditionAr: wmoCodeToArabic(data.daily?.weather_code?.[i] ?? 0),
            maxC: Math.round(data.daily?.temperature_2m_max?.[i] ?? tempC),
            minC: Math.round(data.daily?.temperature_2m_min?.[i] ?? tempC),
            rainChancePct: data.daily?.precipitation_probability_max?.[i] ?? null,
          });
        }

        const todayMaxC = forecast[0]?.maxC ?? null;
        const todayMinC = forecast[0]?.minC ?? null;
        const rangeText =
          todayMaxC !== null && todayMinC !== null ? `، العظمى ${todayMaxC} والصغرى ${todayMinC}` : '';
        const spokenSummaryAr = `الطقس في ${loc.nameAr} الآن ${condAr} ودرجة الحرارة ${tempC} درجة مئوية (الإحساس ${feelsC})${rangeText}، الرطوبة ${hum}% والرياح ${wind} كم في الساعة.`;

        const result: WeatherResult = {
          city: loc.nameAr,
          country: loc.countryAr,
          temperatureC: tempC,
          feelsLikeC: feelsC,
          humidityPct: hum,
          windKmh: wind,
          conditionAr: condAr,
          todayMaxC,
          todayMinC,
          forecast,
          source: 'open-meteo',
          spokenSummaryAr,
        };
        setBoundedCache(weatherCache, cacheKey, result, WEATHER_CACHE_TTL_MS);
        return result;
      }
    }
  } catch {
    // fallback to wttr.in
  }

  // Fallback: wttr.in JSON
  const wttrTarget = encodeURIComponent(cityInput?.trim() || loc.nameAr);
  const res = await fetchWithTimeout(`https://wttr.in/${wttrTarget}?format=j1&lang=ar`, 5000);
  if (!res.ok) {
    throw new Error('تعذر جلب بيانات الطقس حاليًا');
  }
  const j = (await res.json()) as {
    current_condition?: Array<{
      temp_C?: string;
      FeelsLikeC?: string;
      humidity?: string;
      windspeedKmph?: string;
      lang_ar?: Array<{ value?: string }>;
      weatherDesc?: Array<{ value?: string }>;
    }>;
  };
  const c = j.current_condition?.[0];
  const tempC = Number(c?.temp_C ?? 0);
  const feelsC = Number(c?.FeelsLikeC ?? tempC);
  const hum = Number(c?.humidity ?? 0);
  const wind = Number(c?.windspeedKmph ?? 0);
  const condAr = c?.lang_ar?.[0]?.value || c?.weatherDesc?.[0]?.value || 'معتدل';
  return {
    city: loc.nameAr,
    country: loc.countryAr,
    temperatureC: tempC,
    feelsLikeC: feelsC,
    humidityPct: hum,
    windKmh: wind,
    conditionAr: condAr,
    todayMaxC: null,
    todayMinC: null,
    forecast: [],
    source: 'wttr',
    spokenSummaryAr: `الطقس في ${loc.nameAr} الآن ${condAr} ودرجة الحرارة ${tempC} درجة مئوية، الرطوبة ${hum}% والرياح ${wind} كم في الساعة.`,
  };
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(parseInt(num, 10)));
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchDdgInstant(query: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(
      `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`,
      3000
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      AbstractText?: string;
      Answer?: string;
      Definition?: string;
      RelatedTopics?: Array<{ Text?: string }>;
    };
    const direct = data.Answer?.trim() || data.AbstractText?.trim() || data.Definition?.trim();
    if (direct) return direct.slice(0, 700);
    const firstTopic = data.RelatedTopics?.find((t) => typeof t.Text === 'string' && t.Text.trim().length > 20)?.Text;
    return firstTopic ? firstTopic.slice(0, 500) : null;
  } catch {
    return null;
  }
}

async function fetchDdgHtmlHits(query: string, maxResults = 5): Promise<WebSearchHit[]> {
  try {
    const res = await fetchWithTimeout(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
      4500,
      { Accept: 'text/html' }
    );
    if (!res.ok) return [];
    const html = await res.text();
    const hits: WebSearchHit[] = [];

    // Match result blocks cleanly
    const resultRegex = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/div>)/gi;
    let m: RegExpExecArray | null;
    while ((m = resultRegex.exec(html)) !== null && hits.length < maxResults) {
      let href = decodeHtmlEntities(m[1] || '');
      const uddg = href.match(/[?&]uddg=([^&]+)/);
      if (uddg) {
        try {
          href = decodeURIComponent(uddg[1]);
        } catch {
          // keep raw
        }
      }
      const title = stripTags(m[2] || '');
      const snippet = stripTags(m[3] || m[4] || '');
      if (title && (snippet || href)) {
        hits.push({ title: title.slice(0, 160), snippet: snippet.slice(0, 340), url: href });
      }
    }
    return hits;
  } catch {
    return [];
  }
}

async function fetchWikipediaSummary(query: string): Promise<string | null> {
  const hasArabic = /[\u0600-\u06FF]/.test(query);
  const langs = hasArabic ? ['ar', 'en'] : ['en', 'ar'];
  for (const lang of langs) {
    try {
      const searchRes = await fetchWithTimeout(
        `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=1&utf8=1&format=json`,
        3000
      );
      if (!searchRes.ok) continue;
      const searchJson = (await searchRes.json()) as {
        query?: { search?: Array<{ title?: string; snippet?: string }> };
      };
      const top = searchJson.query?.search?.[0];
      if (!top?.title) continue;
      const sumRes = await fetchWithTimeout(
        `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(top.title)}`,
        3000
      );
      if (sumRes.ok) {
        const sumJson = (await sumRes.json()) as { extract?: string; title?: string };
        if (sumJson.extract && sumJson.extract.trim().length > 30) {
          return `${sumJson.title || top.title}: ${sumJson.extract.trim().slice(0, 600)}`;
        }
      }
      if (top.snippet) {
        return `${top.title}: ${stripTags(top.snippet)}`;
      }
    } catch {
      // try next lang
    }
  }
  return null;
}

export async function performWebSearch(query: string, maxResults = 5): Promise<WebSearchResult> {
  const cleanQuery = query.trim();
  const cacheKey = `${cleanQuery.toLowerCase()}::${maxResults}`;
  const cached = searchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const [instantAnswer, results, wikipediaSummary] = await Promise.all([
    fetchDdgInstant(cleanQuery),
    fetchDdgHtmlHits(cleanQuery, maxResults),
    fetchWikipediaSummary(cleanQuery),
  ]);

  const spokenHint =
    'استخدم هذه النتائج للإجابة المباشرة على سؤال المستخدم بصوتك أو نصيًا بإيجاز ودقة، ولا تفتح المتصفح على جهاز المستخدم إلا إذا طلب منك صراحةً فتح الموقع أو المتصفح.';

  const out: WebSearchResult = {
    query: cleanQuery,
    instantAnswer,
    wikipediaSummary,
    results,
    spokenHint,
  };
  setBoundedCache(searchCache, cacheKey, out, SEARCH_CACHE_TTL_MS);
  return out;
}
