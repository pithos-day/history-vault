import { parseDayKey, startOfDay } from '../date';
import { db } from '../db';
import type { PageRecord, SearchResult } from './types';

interface ParsedSearch {
  terms: string[];
  site?: string;
  after?: number;
  before?: number;
}

export interface SearchPage {
  results: SearchResult[];
  total: number;
  truncated: boolean;
}

interface SearchOptions {
  signal?: AbortSignal;
  onProgress?: (page: SearchPage) => void;
}

const SEARCH_RESULT_LIMIT = 500;
const SCAN_BATCH_SIZE = 1000;

export function normalizeSearchText(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('ja-JP');
}

export function parseSearchQuery(query: string): ParsedSearch {
  const terms: string[] = [];
  let site: string | undefined;
  let after: number | undefined;
  let before: number | undefined;

  for (const token of tokenize(query)) {
    if (token.startsWith('site:')) {
      const value = token
        .slice('site:'.length)
        .replace(/^https?:\/\//, '')
        .replace(/\/.*$/, '');
      if (value) site = normalizeSearchText(value);
      continue;
    }

    if (token.startsWith('after:')) {
      const parsed = parseDayKey(token.slice('after:'.length));
      if (parsed) after = startOfDay(parsed).getTime();
      continue;
    }

    if (token.startsWith('before:')) {
      const parsed = parseDayKey(token.slice('before:'.length));
      if (parsed) before = startOfDay(parsed).getTime();
      continue;
    }

    terms.push(normalizeSearchText(token));
  }

  return { terms, site, after, before };
}

export async function searchPages(
  query: string,
  limit = SEARCH_RESULT_LIMIT,
  { signal, onProgress }: SearchOptions = {},
): Promise<SearchPage> {
  const parsed = parseSearchQuery(query);
  if (
    parsed.terms.length === 0 &&
    !parsed.site &&
    parsed.after === undefined &&
    parsed.before === undefined
  ) {
    return { results: [], total: 0, truncated: false };
  }

  const collected: SearchResult[] = [];
  let results: SearchResult[] = [];
  let total = 0;
  let cursor: number | undefined;
  let seenAtCursor = 0;

  while (!signal?.aborted) {
    const batch = await readBatch(parsed, cursor, seenAtCursor);
    if (signal?.aborted) break;

    const totalBefore = total;
    for (const page of batch) {
      if (!matchesPage(page, parsed)) continue;
      total += 1;
      if (collected.length < limit) {
        collected.push({
          page,
          latestVisitTime: page.lastVisitTime,
          count: page.visitCount,
        });
      }
    }

    // Keep the array identity once the limit is reached so that count-only
    // updates do not make the list regroup its rows.
    if (collected.length !== results.length) results = [...collected];
    if (total !== totalBefore) onProgress?.({ results, total, truncated: total > limit });

    const oldest = batch[batch.length - 1]?.lastVisitTime;
    if (oldest === undefined || batch.length < SCAN_BATCH_SIZE) break;

    const tied = batch.filter((page) => page.lastVisitTime === oldest).length;
    seenAtCursor = oldest === cursor ? seenAtCursor + tied : tied;
    cursor = oldest;
  }

  return { results, total, truncated: total > limit };
}

/**
 * Reads one newest-first batch in its own short transaction, so a full scan
 * does not hold back vault writes. A batch can end among pages that share a
 * timestamp, so the next one resumes at that timestamp and skips those it has
 * already read.
 */
function readBatch(
  parsed: ParsedSearch,
  cursor: number | undefined,
  seenAtCursor: number,
): Promise<PageRecord[]> {
  return db.pages
    .where('lastVisitTime')
    .between(
      parsed.after ?? -Infinity,
      cursor ?? parsed.before ?? Infinity,
      true,
      cursor !== undefined,
    )
    .reverse()
    .offset(seenAtCursor)
    .limit(SCAN_BATCH_SIZE)
    .toArray();
}

function matchesPage(page: PageRecord, parsed: ParsedSearch): boolean {
  if (parsed.site) {
    const host = normalizeSearchText(page.host);
    if (host !== parsed.site && !host.endsWith(`.${parsed.site}`)) return false;
  }

  if (parsed.after !== undefined && page.lastVisitTime < parsed.after) return false;
  if (parsed.before !== undefined && page.lastVisitTime >= parsed.before) return false;

  return parsed.terms.every(
    (term) =>
      page.titleLower.includes(term) ||
      page.urlLower.includes(term) ||
      normalizeSearchText(page.host).includes(term),
  );
}

function tokenize(query: string): string[] {
  const tokens: string[] = [];
  const regex = /"([^"]+)"|(\S+)/g;

  for (const match of query.matchAll(regex)) {
    const token = match[1] ?? match[2];
    if (token) tokens.push(token);
  }

  return tokens;
}
