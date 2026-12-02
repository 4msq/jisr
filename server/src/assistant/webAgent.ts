import { performWebSearch } from './webTools.js';

export interface WebAgentPageExtract {
  url: string;
  title: string;
  prices: string[];
  structuredItems: Array<{ name?: string; price?: string; currency?: string; availability?: string }>;
  excerpt: string;
}

export interface WebAgentResult {
  query: string;
  targetUrl?: string;
  instantAnswer?: string;
  pagesRead: number;
  pages: WebAgentPageExtract[];
  searchSnippets: Array<{ title: string; url: string; snippet: string }>;
  spokenHint: string;
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractPricesFromText(text: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /(?:SAR|SR|USD|AED|EUR)\s*\d[\d,]*(?:\.\d{1,2})?/gi,
    /\d[\d,]*(?:\.\d{1,2})?\s*(?:SAR|SR|ريال(?:\s*سعودي)?|ر\.س|دولار|درهم|USD|AED)/gi,
    /\$\s*\d[\d,]*(?:\.\d{1,2})?/g,
  ];
  for (const re of patterns) {
    const matches = text.match(re);
    if (matches) {
      for (const m of matches.slice(0, 8)) {
        found.add(m.replace(/\s+/g, ' ').trim());
      }
    }
  }
  return Array.from(found).slice(0, 10);
}

function extractJsonLdItems(html: string): Array<{ name?: string; price?: string; currency?: string; availability?: string }> {
  const out: Array<{ name?: string; price?: string; currency?: string; availability?: string }> = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && out.length < 8) {
    try {
      const parsed = JSON.parse(m[1].trim()) as unknown;
      const walk = (node: unknown) => {
        if (!node || out.length >= 8) return;
        if (Array.isArray(node)) {
          for (const item of node) walk(item);
          return;
        }
        if (typeof node === 'object') {
          const obj = node as Record<string, unknown>;
          if (obj.offers && typeof obj.offers === 'object') {
            const offers = Array.isArray(obj.offers) ? obj.offers[0] : obj.offers;
            const o = offers as Record<string, unknown>;
            if (o && (o.price !== undefined || o.lowPrice !== undefined)) {
              out.push({
                name: typeof obj.name === 'string' ? obj.name.slice(0, 90) : undefined,
                price: String(o.price ?? o.lowPrice ?? ''),
                currency: typeof o.priceCurrency === 'string' ? o.priceCurrency : undefined,
                availability: typeof o.availability === 'string' ? o.availability.split('/').pop() : undefined,
              });
            }
          } else if (obj.price !== undefined) {
            out.push({
              name: typeof obj.name === 'string' ? obj.name.slice(0, 90) : undefined,
              price: String(obj.price),
              currency: typeof obj.priceCurrency === 'string' ? obj.priceCurrency : undefined,
            });
          }
          if (Array.isArray(obj['@graph'])) walk(obj['@graph']);
          if (Array.isArray(obj.itemListElement)) walk(obj.itemListElement);
        }
      };
      walk(parsed);
    } catch {
      // skip invalid JSON-LD
    }
  }
  return out;
}

async function fetchAndExtractPage(url: string): Promise<WebAgentPageExtract | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 6500);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'ar-SA,ar;q=0.9,en-US;q=0.8,en;q=0.7',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('text/') && !ct.includes('json') && !ct.includes('xml')) return null;

    const raw = (await res.text()).slice(0, 260_000);
    const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).slice(0, 120) : url;
    const structuredItems = extractJsonLdItems(raw);

    const cleaned = decodeHtmlEntities(
      raw
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
        .replace(/<(?:nav|footer|header|svg)[\s\S]*?<\/(?:nav|footer|header|svg)>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
    );

    const prices = extractPricesFromText(cleaned);
    return {
      url,
      title,
      prices,
      structuredItems,
      excerpt: cleaned.slice(0, 1800),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function runBackgroundWebAgent(
  query: string,
  opts: { targetUrl?: string; maxPages?: number } = {}
): Promise<WebAgentResult> {
  const maxPages = Math.max(1, Math.min(4, Math.round(opts.maxPages ?? 3)));

  if (opts.targetUrl && opts.targetUrl.trim()) {
    const url = /^https?:\/\//i.test(opts.targetUrl.trim())
      ? opts.targetUrl.trim()
      : `https://${opts.targetUrl.trim()}`;
    const page = await fetchAndExtractPage(url);
    return {
      query,
      targetUrl: url,
      pagesRead: page ? 1 : 0,
      pages: page ? [page] : [],
      searchSnippets: [],
      spokenHint: 'اقرأ النتائج المستخلصة من الصفحة ولخّص الخلاصة والأرقام بدقة دون فتح المتصفح.',
    };
  }

  const search = await performWebSearch(query, 6);
  const candidateUrls: string[] = [];
  const seenHosts = new Set<string>();
  for (const r of search.results) {
    if (!r.url || !/^https?:\/\//i.test(r.url)) continue;
    try {
      const host = new URL(r.url).hostname.replace(/^www\./, '');
      if (seenHosts.has(host)) continue;
      seenHosts.add(host);
      candidateUrls.push(r.url);
      if (candidateUrls.length >= maxPages) break;
    } catch {
      // ignore invalid URL
    }
  }

  const fetched = await Promise.all(candidateUrls.map((u) => fetchAndExtractPage(u)));
  const pages = fetched.filter((p): p is WebAgentPageExtract => p !== null);

  return {
    query,
    instantAnswer: search.instantAnswer || undefined,
    pagesRead: pages.length,
    pages,
    searchSnippets: search.results.slice(0, 5).map((r) => ({
      title: r.title,
      url: r.url,
      snippet: r.snippet,
    })),
    spokenHint:
      'تمت قراءة الصفحات بالخلفية بنجاح دون فتح المتصفح. لخّص للمستخدم أفضل النتائج والأسعار والمقارنة بدقة ووضوح.',
  };
}
