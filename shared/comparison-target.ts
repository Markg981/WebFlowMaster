/**
 * Where one side of a comparison runs, when the comparison names addresses
 * (docs/superpowers/specs/2026-11-16-comparison-urls-design.md).
 *
 * A side's run sees `{{baseUrl}}` as its own address, and every address of the other version
 * written in a test's definition is replaced by its own before the test runs, so a test recorded
 * with a fixed address still opens the version this side is about. Pure: the frozen definitions
 * are never changed, only the copy a run hands to the runner.
 *
 * When a side's address is another address of the comparison plus query parameters (same origin
 * and path, e.g. a feature switch: `/operation?id=43` and `/operation?id=43&ng22=ncc`), those
 * parameters are added to every address of that origin and path in the test, whatever its own
 * query (`/operation?id=75` → `/operation?id=75&ng22=ncc`). Without it a test that opens another
 * record of the same page ran the other version on this side too (TD-032).
 */
import { normalizeComparisonUrl, type ComparisonRole, type ComparisonTarget } from './comparison';

export interface ComparisonAddresses {
  baselineUrl?: string | null;
  candidateUrl?: string | null;
  recordedUrl?: string | null;
}

/** The target of one side, or undefined when that side names no address. */
export function comparisonTargetFor(
  role: ComparisonRole,
  addresses: ComparisonAddresses,
): ComparisonTarget | undefined {
  const own = role === 'baseline' ? addresses.baselineUrl : addresses.candidateUrl;
  if (!own) return undefined;
  const url = normalizeComparisonUrl(own);
  const other = role === 'baseline' ? addresses.candidateUrl : addresses.baselineUrl;
  const rewriteFrom = [other, addresses.recordedUrl]
    .filter((value): value is string => !!value)
    .map(normalizeComparisonUrl)
    .filter((value, index, all) => value !== url && all.indexOf(value) === index)
    // Longest first, so `https://a/app` is not replaced inside `https://a/app-old` by a shorter rule.
    .sort((a, b) => b.length - a.length);
  const addQuery = queryAddedOver(url, rewriteFrom);
  return addQuery ? { url, rewriteFrom, addQuery } : { url, rewriteFrom };
}

/** Origin + path (no trailing `/`) and the `key=value` query parameters of an address, or null. */
function addressParts(value: string): { base: string; params: string[] } | null {
  try {
    const parsed = new URL(value);
    return {
      base: normalizeComparisonUrl(`${parsed.origin}${parsed.pathname}`),
      params: [...parsed.searchParams.entries()].map(([key, item]) => `${key}=${item}`),
    };
  } catch {
    return null;
  }
}

/**
 * The parameters `url` adds over another address with the same origin and path whose parameters it
 * all keeps: what makes this side's version (a feature switch). Null when there is none.
 */
function queryAddedOver(
  url: string,
  others: readonly string[],
): ComparisonTarget['addQuery'] | null {
  const own = addressParts(url);
  if (!own) return null;
  for (const other of others) {
    const parts = addressParts(other);
    if (!parts || parts.base !== own.base) continue;
    if (!parts.params.every((param) => own.params.includes(param))) continue;
    const params = own.params.filter((param) => !parts.params.includes(param));
    if (params.length > 0) return { base: own.base, params };
  }
  return null;
}

/**
 * `text` with every address in `rewriteFrom` replaced by the target's own. An address matches
 * only where it ends: `https://a/app` is replaced in `https://a/app/login` and `https://a/app?x`,
 * not in `https://a/application`.
 */
export function retargetText(text: string, target: ComparisonTarget): string {
  let out = text;
  for (const from of target.rewriteFrom) {
    if (!out.includes(from)) continue;
    const pattern = new RegExp(`${escapeRegExp(from)}(?=$|[/?#"'\`\\s<>()\\[\\]{},;|])`, 'g');
    out = out.replace(pattern, () => target.url);
  }
  if (target.addQuery) out = addQueryTo(out, target.addQuery);
  return out;
}

/**
 * Every address of `base` (any query, or none) in `text` with the missing `params` appended. An
 * address that already has them (the side's own address, just written above) is left as it is; a
 * longer path (`base/child`) is another page and is not touched.
 */
function addQueryTo(
  text: string,
  { base, params }: NonNullable<ComparisonTarget['addQuery']>,
): string {
  if (!text.includes(base)) return text;
  const pattern = new RegExp(
    `${escapeRegExp(base)}(\\?[^#"'\`\\s<>()\\[\\]{},;|]*)?(?=$|[#"'\`\\s<>()\\[\\]{},;|])`,
    'g',
  );
  return text.replace(pattern, (match: string, query: string | undefined) => {
    const have = query ? query.slice(1).split('&') : [];
    const missing = params.filter((param) => !have.includes(param));
    if (missing.length === 0) return match;
    return `${base}${query ? `${query}&` : '?'}${missing.join('&')}`;
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A copy of a test definition (or any JSON-like value) with every string retargeted. Values that
 * are not plain objects, arrays or strings (dates, numbers) are kept as they are.
 */
export function retargetDefinition<T>(value: T, target: ComparisonTarget | undefined): T {
  if (!target || (target.rewriteFrom.length === 0 && !target.addQuery)) return value;
  return walk(value, target) as T;
}

function walk(value: unknown, target: ComparisonTarget): unknown {
  if (typeof value === 'string') return retargetText(value, target);
  if (Array.isArray(value)) return value.map((item) => walk(item, target));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = walk(item, target);
    return out;
  }
  return value;
}

/** A side's name when it has no environment: the address's host, or the address itself. */
export function comparisonSideLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname && parsed.pathname !== '/'
      ? `${parsed.host}${parsed.pathname}`
      : parsed.host;
  } catch {
    return url;
  }
}
