// Cross-checks a certificate's event and organiser against public sources.
//
//   • Web search (Brave Search API or Google Programmable Search) when a key
//     is configured: looks for the event name together with the organiser.
//   • Wikipedia (no key needed): whether the organising institution exists.
//   • DNS: any website or email domain printed on the certificate resolves.
//
// Off unless EVENT_CROSSCHECK=on (it sends event and organiser names to
// third-party services). Only the event and organisation names are sent —
// never the student's name: if either contains it, it is removed first.
//
// Results (status):
//   confirmed       the event was found online (with the organiser, where given)
//   partial         the organiser exists, but the event itself has no public listing
//   conflicting     the event was found, but only for other years than the certificate
//   no_evidence     nothing found — NOT a sign the event didn't happen (small events often have no web presence)
//   not_performed   turned off, nothing to look up, or skipped for privacy
//   unavailable     the sources could not be reached, or a provider limit was hit
// A dead website domain printed on the certificate is reported separately
// (deadDomains). Nothing here ever rejects a certificate on its own.
import dns from 'dns/promises';

const TIMEOUT_MS = 4000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const cache = new Map();
const USER_AGENT = 'TrustTrace-CredentialVerifier/3.0 (certificate event cross-check)';

// Outbound budget per process, so a burst of uploads can't exceed provider
// limits; after a 429 the check pauses before asking again.
const MAX_LOOKUPS_PER_MINUTE = () => Math.max(1, Number(process.env.EVENT_CROSSCHECK_MAX_PER_MIN) || 20);
let windowStart = 0;
let lookupsInWindow = 0;
let pausedUntil = 0;

export function resetCrossCheckState() {
  cache.clear();
  windowStart = 0;
  lookupsInWindow = 0;
  pausedUntil = 0;
}

const STOPWORDS = new Set([
  'the', 'of', 'and', 'in', 'on', 'for', 'at', 'to', 'a', 'an', 'by', 'with', 'certificate', 'award', 'program',
  'programme', 'event', 'session', 'day', 'official', 'annual', 'edition', 'season'
]);

function tokens(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t) && !/^(19|20)\d{2}$/.test(t));
}

// Share of the needle's meaningful words that appear in the haystack.
function coverage(needle, haystack) {
  const want = [...new Set(tokens(needle))];
  if (!want.length) return 0;
  const have = new Set(tokens(haystack));
  return want.filter((t) => have.has(t)).length / want.length;
}

const yearsIn = (text) => [...String(text || '').matchAll(/\b(19[89]\d|20\d\d)\b/g)].map((m) => Number(m[1]));

// Removes the student's name (any of its words of 3+ letters) from text that
// is about to leave the server.
export function redactPerson(text, personName) {
  const words = String(personName || '')
    .toLowerCase()
    .split(/[^a-zà-ÿ'-]+/i)
    .filter((w) => w.length >= 3 && !['bin', 'binti', 'bte', 'a/l', 'a/p'].includes(w));
  if (!words.length) return String(text || '').trim();
  const re = new RegExp(`\\b(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'gi');
  return String(text || '').replace(re, ' ').replace(/\s+/g, ' ').trim();
}

async function defaultGetJson(url, headers = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function defaultResolveDomain(domain) {
  try {
    const records = await Promise.any([dns.resolve4(domain), dns.resolveMx(domain), dns.resolve6(domain)]);
    return records.length > 0;
  } catch {
    return false;
  }
}

async function webSearch(query, getJson) {
  const brave = (process.env.BRAVE_SEARCH_API_KEY || '').trim();
  if (brave) {
    const data = await getJson(`https://api.search.brave.com/res/v1/web/search?count=8&q=${encodeURIComponent(query)}`, { 'X-Subscription-Token': brave });
    return { provider: 'Brave Search', results: (data.web?.results || []).map((r) => ({ title: r.title, url: r.url, snippet: r.description || '' })) };
  }
  const gKey = (process.env.GOOGLE_SEARCH_API_KEY || '').trim();
  const gCx = (process.env.GOOGLE_SEARCH_CX || '').trim();
  if (gKey && gCx) {
    const data = await getJson(`https://www.googleapis.com/customsearch/v1?num=8&key=${encodeURIComponent(gKey)}&cx=${encodeURIComponent(gCx)}&q=${encodeURIComponent(query)}`);
    return { provider: 'Google Search', results: (data.items || []).map((r) => ({ title: r.title, url: r.link, snippet: r.snippet || '' })) };
  }
  return null;
}

async function wikipediaLookup(name, getJson) {
  const data = await getJson(`https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=3&srsearch=${encodeURIComponent(name)}`);
  return (data.query?.search || []).map((r) => ({
    title: r.title,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(r.title.replace(/ /g, '_'))}`,
    snippet: String(r.snippet || '').replace(/<[^>]+>/g, '')
  }));
}

function domainsIn(text) {
  const found = new Set();
  const re = /\b(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+(?:com|org|net|edu|gov|my|sg|io|ai|dev|app|co|uk|au|in|id|ph|th|vn|cn|jp|kr|info|tech))\b/gi;
  let m;
  while ((m = re.exec(String(text || '')))) found.add(m[1].toLowerCase());
  const emails = String(text || '').match(/[a-z0-9._%+-]+@([a-z0-9.-]+\.[a-z]{2,})/gi) || [];
  for (const e of emails) found.add(e.split('@')[1].toLowerCase());
  return [...found].slice(0, 4);
}

function settle(promise) {
  return promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
}

const result = (status, detail, extra = {}) => ({ status, detail, evidence: [], deadDomains: [], domains: [], ...extra });

/**
 * crossCheckEvent({ eventName, issuer, text, studentName, certificateYear }, deps)
 *   certificateYear: the event (or issue) year printed on the certificate, for date comparison.
 *   deps (tests): { getJson(url, headers), resolveDomain(domain), now() }
 */
export async function crossCheckEvent({ eventName = '', issuer = '', text = '', studentName = '', certificateYear = null } = {}, deps = {}) {
  if (process.env.EVENT_CROSSCHECK !== 'on') {
    return result('not_performed', 'Online cross-check is turned off on this server.', { performed: false });
  }
  const getJson = deps.getJson || defaultGetJson;
  const resolveDomain = deps.resolveDomain || defaultResolveDomain;
  const now = deps.now ? deps.now() : Date.now();

  // Never send the student's name: strip it from what will be searched.
  const event = redactPerson(eventName, studentName).slice(0, 120);
  const org = redactPerson(issuer, studentName).slice(0, 120);
  if (!event && !org) return result('not_performed', 'No event or organiser name was readable, so nothing was looked up.', { performed: false });

  const key = `${event}|${org}|${certificateYear || ''}`.toLowerCase();
  const hit = cache.get(key);
  if (hit && hit.expires > now) return hit.value;

  if (now < pausedUntil) return result('unavailable', 'The online sources asked us to slow down; the check was skipped for now.', { performed: false });
  if (now - windowStart > 60000) {
    windowStart = now;
    lookupsInWindow = 0;
  }
  if (lookupsInWindow >= MAX_LOOKUPS_PER_MINUTE()) return result('unavailable', 'Too many online look-ups in the last minute; the check was skipped for now.', { performed: false });
  lookupsInWindow += 1;

  const query = [event && `"${event}"`, org].filter(Boolean).join(' ');
  const domains = domainsIn(redactPerson(text, studentName));
  const [search, wiki, dnsChecks] = await Promise.all([
    settle(query ? webSearch(query, getJson) : Promise.resolve(null)),
    settle(org ? wikipediaLookup(org, getJson) : Promise.resolve([])),
    Promise.all(domains.map(async (d) => ({ domain: d, resolves: await resolveDomain(d).catch(() => false) })))
  ]);
  const rateLimited = [search, wiki].some((r) => !r.ok && r.error?.status === 429);
  if (rateLimited) pausedUntil = now + 5 * 60000;

  const evidence = [];
  const eventHits = [];
  let issuerFound = false;
  let organiserWithEvent = false;
  const searchConfigured = Boolean(search.ok && search.value);
  const sources = [];
  if (searchConfigured) sources.push(search.value.provider);
  if (wiki.ok) sources.push('Wikipedia');

  if (searchConfigured) {
    for (const r of search.value.results) {
      const blob = `${r.title} ${r.snippet} ${r.url}`;
      if (event && coverage(event, blob) >= 0.75) {
        eventHits.push({ ...r, years: yearsIn(`${r.title} ${r.snippet}`) });
        if (org && coverage(org, blob) >= 0.5) organiserWithEvent = true;
        evidence.push({ kind: 'event', title: r.title, url: r.url });
      } else if (org && coverage(org, blob) >= 0.75) {
        issuerFound = true;
        if (evidence.length < 4) evidence.push({ kind: 'issuer', title: r.title, url: r.url });
      }
    }
  }
  if (wiki.ok) {
    for (const r of wiki.value) {
      if (org && coverage(org, `${r.title} ${r.snippet}`) >= 0.75) {
        issuerFound = true;
        evidence.push({ kind: 'issuer', title: r.title, url: r.url });
        break;
      }
    }
  }
  const deadDomains = dnsChecks.filter((d) => !d.resolves).map((d) => d.domain);
  const liveDomains = dnsChecks.filter((d) => d.resolves).map((d) => d.domain);
  if (liveDomains.length) issuerFound = true;

  // Date comparison: event pages that state a year, none within a year of the certificate's.
  const datedHits = eventHits.filter((h) => h.years.length);
  const yearMatches = certificateYear ? datedHits.filter((h) => h.years.some((y) => Math.abs(y - certificateYear) <= 1)) : datedHits;
  const otherYears = [...new Set(datedHits.flatMap((h) => h.years))].sort();

  let status;
  let detail;
  if (!search.ok && !wiki.ok && !dnsChecks.length) {
    status = 'unavailable';
    detail = rateLimited ? 'An online source asked us to slow down; the check was skipped for now.' : 'Could not reach online sources; the check was skipped.';
  } else if (eventHits.length && certificateYear && datedHits.length && !yearMatches.length) {
    status = 'conflicting';
    detail = `"${event}" was found online, but only for ${otherYears.join(', ')}, not ${certificateYear} as on the certificate. It may be a recurring event whose ${certificateYear} edition isn't listed, so a person should check.`;
  } else if (eventHits.length) {
    status = 'confirmed';
    detail = `"${event}" was found online${organiserWithEvent ? ` together with ${org}` : org ? `; ${org} was not named alongside it, so the organiser is not confirmed` : ''}.`;
  } else if (issuerFound) {
    status = 'partial';
    detail = `${org || liveDomains[0]} is a real organisation${event ? '; the event itself has no public listing (common for smaller events)' : ''}.`;
  } else {
    status = 'no_evidence';
    detail = `No public record of ${event ? `"${event}"` : 'this event'}${org ? ` or ${org}` : ''} was found. Not finding an event online is not evidence that it didn't happen.`;
  }
  if (deadDomains.length) detail += ` The website ${deadDomains.join(', ')} printed on the certificate does not exist.`;

  const value = {
    status,
    detail,
    performed: status !== 'unavailable',
    provider: sources.join(' + ') || 'DNS',
    evidence: evidence.slice(0, 4),
    domains: dnsChecks,
    deadDomains,
    searchConfigured,
    certificateYear: certificateYear || null,
    yearsFoundOnline: otherYears
  };
  if (status !== 'unavailable') cache.set(key, { value, expires: now + CACHE_TTL_MS });
  return value;
}
