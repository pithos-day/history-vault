/* eslint-disable react-hooks/set-state-in-effect -- data fetching hooks reset loading state when inputs change. */
import { useEffect, useRef, useState } from 'react';
import { type SearchPage, searchPages } from '@/utils/history/search';
import type { SearchResult } from '@/utils/history/types';
import type { VaultRevision } from '@/utils/vault-events';

export function useSearch(
  query: string,
  revision: VaultRevision,
): { results: SearchResult[]; loading: boolean; total: number; truncated: boolean } {
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [total, setTotal] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const completedQueryRef = useRef<string | null>(null);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      completedQueryRef.current = null;
      setResults([]);
      setLoading(false);
      setTotal(0);
      setTruncated(false);
      return;
    }

    let active = true;
    const controller = new AbortController();
    // A finished query is refreshed in one swap: streaming it again on every
    // live update would shrink the list and lose the scroll position.
    const streaming = completedQueryRef.current !== trimmed;
    setLoading(true);
    if (streaming) setTotal(0);
    // Search results can change after any vault edit, so re-run on revision
    // changes even though the query does not read the revision itself.
    void revision;

    const applyPage = (page: SearchPage) => {
      setResults(page.results);
      setTotal(page.total);
      setTruncated(page.truncated);
    };

    const timer = setTimeout(() => {
      void searchPages(trimmed, undefined, {
        signal: controller.signal,
        onProgress: streaming ? applyPage : undefined,
      })
        .then((value) => {
          if (!active) return;
          completedQueryRef.current = trimmed;
          applyPage(value);
          setLoading(false);
        })
        .catch(() => {
          if (!active) return;
          completedQueryRef.current = null;
          setResults([]);
          setTotal(0);
          setTruncated(false);
          setLoading(false);
        });
    }, 150);

    return () => {
      active = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [query, revision]);

  return { results, loading, total, truncated };
}
