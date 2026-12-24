import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../utils/db';
import { parseSearchQuery, type SearchPage, searchPages } from '../utils/history/search';
import type { SearchResult } from '../utils/history/types';
import { pageRecord } from './factories';

const BASE_TIME = new Date(2025, 8, 1).getTime();

describe('search', () => {
  beforeEach(async () => {
    await db.pages.clear();
    await db.visits.clear();
    await db.activity.clear();
    await db.meta.clear();
  });

  it('parses plain terms, site filters, and dates', () => {
    const parsed = parseSearchQuery('react site:example.com after:2025-09-01 before:2025-09-30');

    expect(parsed.terms).toEqual(['react']);
    expect(parsed.site).toBe('example.com');
    expect(parsed.after).toBe(new Date(2025, 8, 1).getTime());
    expect(parsed.before).toBe(new Date(2025, 8, 30).getTime());
  });

  it('finds pages by title, URL, and host', async () => {
    await db.pages.bulkPut([
      pageRecord('https://example.com/react', new Date(2025, 8, 25).getTime(), {
        title: 'React docs',
      }),
      pageRecord('https://other.test/vue', new Date(2025, 8, 24).getTime(), { title: 'Vue docs' }),
    ]);

    const page = await searchPages('react');

    expect(page.results).toHaveLength(1);
    expect(page.results[0]?.page.title).toBe('React docs');
    expect(page.total).toBe(1);
    expect(page.truncated).toBe(false);
  });

  it('filters by site and date range', async () => {
    await db.pages.bulkPut([
      pageRecord('https://example.com/a', new Date(2025, 8, 25).getTime(), { title: 'Alpha' }),
      pageRecord('https://sub.example.com/b', new Date(2025, 8, 26).getTime(), { title: 'Beta' }),
      pageRecord('https://other.test/c', new Date(2025, 8, 27).getTime(), { title: 'Gamma' }),
    ]);

    const siteResults = await searchPages('site:example.com');
    const dateResults = await searchPages('after:2025-09-26 before:2025-09-27');

    expect(siteResults.results).toHaveLength(2);
    expect(dateResults.results).toHaveLength(1);
    expect(dateResults.results[0]?.page.title).toBe('Beta');
  });

  it('reports when results are truncated by the display limit', async () => {
    await db.pages.bulkPut([
      pageRecord('https://example.com/a', new Date(2025, 8, 25).getTime(), { title: 'Alpha' }),
      pageRecord('https://example.com/b', new Date(2025, 8, 26).getTime(), { title: 'Beta' }),
      pageRecord('https://example.com/c', new Date(2025, 8, 27).getTime(), { title: 'Gamma' }),
    ]);

    const page = await searchPages('example.com', 2);

    expect(page.results).toHaveLength(2);
    expect(page.total).toBe(3);
    expect(page.truncated).toBe(true);
  });

  it('returns results newest first', async () => {
    await db.pages.bulkPut([
      pageRecord('https://example.com/old', new Date(2025, 8, 1).getTime()),
      pageRecord('https://example.com/new', new Date(2025, 8, 3).getTime()),
      pageRecord('https://example.com/mid', new Date(2025, 8, 2).getTime()),
    ]);

    const page = await searchPages('example.com');

    expect(page.results.map((result) => result.page.url)).toEqual([
      'https://example.com/new',
      'https://example.com/mid',
      'https://example.com/old',
    ]);
  });

  it('counts every match beyond the scan batch size and the display limit', async () => {
    await db.pages.bulkPut(distinctPages(2500));

    const page = await searchPages('example.com', 1200);

    expect(page.results).toHaveLength(1200);
    expect(page.results[0]?.latestVisitTime).toBe(BASE_TIME + 2499);
    expect(page.results[1199]?.latestVisitTime).toBe(BASE_TIME + 1300);
    expect(page.total).toBe(2500);
    expect(page.truncated).toBe(true);
  });

  it('reads pages that share a timestamp across batch boundaries exactly once', async () => {
    const tied = Array.from({ length: 2500 }, (_, index) =>
      pageRecord(`https://example.com/tied/${index}`, BASE_TIME),
    );
    await db.pages.bulkPut([
      ...tied,
      ...distinctPages(600).map((page) => ({
        ...page,
        lastVisitTime: page.lastVisitTime + 1,
      })),
      pageRecord('https://example.com/older', BASE_TIME - 1),
    ]);

    const page = await searchPages('example.com', 5000);
    const urls = page.results.map((result) => result.page.url);

    expect(page.total).toBe(3101);
    expect(new Set(urls).size).toBe(3101);
    expect(urls.at(-1)).toBe('https://example.com/older');
  });

  it('treats after as inclusive and before as exclusive', async () => {
    const after = new Date(2025, 8, 26).getTime();
    const before = new Date(2025, 8, 27).getTime();
    await db.pages.bulkPut([
      pageRecord('https://example.com/too-old', after - 1),
      pageRecord('https://example.com/first', after),
      pageRecord('https://example.com/last', before - 1),
      pageRecord('https://example.com/too-new', before),
    ]);

    const page = await searchPages('after:2025-09-26 before:2025-09-27');

    expect(page.results.map((result) => result.page.url)).toEqual([
      'https://example.com/last',
      'https://example.com/first',
    ]);
  });

  it('reports progress during the scan and ends on the final page', async () => {
    await db.pages.bulkPut(distinctPages(2500));
    const totals: number[] = [];
    let last: SearchPage | undefined;

    const page = await searchPages('example.com', 500, {
      onProgress: (progress) => {
        totals.push(progress.total);
        last = progress;
      },
    });

    expect(totals).toEqual([1000, 2000, 2500]);
    expect(last).toEqual(page);
  });

  it('keeps the results array once the display limit is reached', async () => {
    await db.pages.bulkPut(distinctPages(2500));
    const seen: SearchResult[][] = [];

    await searchPages('example.com', 500, {
      onProgress: (progress) => seen.push(progress.results),
    });

    expect(seen).toHaveLength(3);
    expect(seen[1]).toBe(seen[0]);
    expect(seen[2]).toBe(seen[0]);
  });

  it('stops scanning when aborted', async () => {
    await db.pages.bulkPut(distinctPages(2500));
    const controller = new AbortController();
    const totals: number[] = [];

    const page = await searchPages('example.com', 500, {
      signal: controller.signal,
      onProgress: (progress) => {
        totals.push(progress.total);
        controller.abort();
      },
    });

    expect(totals).toEqual([1000]);
    expect(page.total).toBe(1000);
  });
});

function distinctPages(count: number) {
  return Array.from({ length: count }, (_, index) =>
    pageRecord(`https://example.com/${index}`, BASE_TIME + index),
  );
}
