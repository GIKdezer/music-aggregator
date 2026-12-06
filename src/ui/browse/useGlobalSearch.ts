import { useCallback, useEffect, useRef, useState } from "react";
import { PROVIDER_BADGES, type SearchResults } from "../../domain/models";
import { spotifyAdapter } from "../../providers/spotify/SpotifyAdapter";
import { yandexAdapter } from "../../providers/yandexMusic/YandexMusicAdapter";
import { vkAdapter } from "../../providers/vk/VkAdapter";
import { searchYouTube } from "../../providers/youtubeMusic/YouTubeMusicAdapter";

export type SearchStatus = "idle" | "loading" | "ready" | "error";
export type SearchProvider = "spotify" | "yandex" | "vk" | "youtube-music";
export const SEARCH_PROVIDERS: SearchProvider[] = ["spotify", "yandex", "vk", "youtube-music"];
type SearchSource = "all" | SearchProvider;

const MIN_QUERY = 2;
const DEBOUNCE_MS = 450;

/** Состояние глобального поиска живёт в App, чтобы возврат со страницы артиста/альбома не терял результаты. */
export function useGlobalSearch(spotifyEnabled: boolean, vkEnabled: boolean, youtubeEnabled: boolean) {
  const [source, setSourceState] = useState<SearchSource>("all");
  const [query, setQueryState] = useState("");
  const [results, setResults] = useState<SearchResults | null>(null);
  const [status, setStatus] = useState<SearchStatus>("idle");
  const [error, setError] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const requestId = useRef(0);
  const timer = useRef<number | null>(null);
  const available: Record<SearchProvider, boolean> = { spotify: spotifyEnabled, yandex: true, vk: vkEnabled, "youtube-music": youtubeEnabled };
  const enabled = source === "all" || available[source];

  const cancel = useCallback(() => {
    requestId.current += 1;
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  }, []);

  const setQuery = useCallback((value: string) => {
    if (value.trim() !== query.trim()) {
      cancel();
      setResults(null);
      setError("");
    }
    setQueryState(value);
  }, [cancel, query]);

  const setSource = useCallback((value: SearchSource) => {
    if (value === source) return;
    cancel();
    setResults(null);
    setError("");
    setSourceState(value);
  }, [cancel, source]);

  const run = useCallback(async (text: string) => {
    const q = text.trim();
    if (!enabled || q.length < MIN_QUERY) return;
    cancel();
    const id = requestId.current;
    setStatus("loading");
    setError("");
    const providers = [
      { id: "spotify", enabled: spotifyEnabled, search: (query: string) => spotifyAdapter.search(query) },
      { id: "yandex", enabled: true, search: (query: string) => yandexAdapter.search(query) },
      { id: "vk", enabled: vkEnabled, search: (query: string) => vkAdapter.search(query) },
      { id: "youtube-music", enabled: youtubeEnabled, search: searchYouTube },
    ] as const;
    const requests = providers.filter((provider) => provider.enabled && (source === "all" || source === provider.id));
    const pages = new Map<number, SearchResults>();
    const failures = new Map<number, string>();
    await Promise.all(requests.map(async ({ id: provider, search }, index) => {
      try {
        pages.set(index, await search(q));
      } catch (reason) {
        failures.set(index, `${PROVIDER_BADGES[provider]} ${reason instanceof Error ? reason.message : String(reason)}`);
      }
      if (id !== requestId.current) return;
      const completed = requests.flatMap((_, position) => pages.get(position) ?? []);
      setResults(completed.length ? {
        query: q, tracks: completed.flatMap((page) => page.tracks), artists: completed.flatMap((page) => page.artists),
        albums: completed.flatMap((page) => page.albums), moreTracks: completed.some((page) => page.moreTracks),
        nextTrackOffset: completed.find((page) => page.moreTracks)?.nextTrackOffset ?? 0,
      } : null);
      setError([...failures.values()].join(" · "));
      if (pages.size + failures.size === requests.length) setStatus(pages.size ? "ready" : "error");
    }));
  }, [cancel, enabled, source, spotifyEnabled, vkEnabled, youtubeEnabled]);

  useEffect(() => {
    const q = query.trim();
    if (!enabled || q.length < MIN_QUERY) {
      setStatus("idle");
      setResults(null);
      setError("");
      return;
    }
    setStatus("loading");
    timer.current = window.setTimeout(() => void run(q), DEBOUNCE_MS);
    return cancel;
  }, [cancel, enabled, query, run]);

  const submit = useCallback(() => void run(query), [query, run]);

  const loadMoreTracks = useCallback(async () => {
    if (!spotifyEnabled || status !== "ready" || !results || results.query !== query.trim() || !results.moreTracks || loadingMore) return;
    const id = requestId.current;
    setLoadingMore(true);
    try {
      const page = await spotifyAdapter.search(results.query, results.nextTrackOffset);
      if (id !== requestId.current) return;
      setResults((current) => current && current.query === page.query
        ? {
            ...current,
            tracks: [...current.tracks, ...page.tracks.filter((track) => !current.tracks.some((item) => item.id === track.id))],
            moreTracks: page.moreTracks,
            nextTrackOffset: page.nextTrackOffset,
          }
        : current);
    } catch (searchError) {
      if (id === requestId.current) setError(searchError instanceof Error ? searchError.message : String(searchError));
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, query, results, spotifyEnabled, status]);

  const clear = useCallback(() => {
    cancel();
    setQueryState("");
    setResults(null);
    setStatus("idle");
    setError("");
  }, [cancel]);

  return { enabled, available, source, setSource, query, setQuery, results, status, error, loadingMore, submit, loadMoreTracks, clear, minQuery: MIN_QUERY };
}

export type GlobalSearch = ReturnType<typeof useGlobalSearch>;
