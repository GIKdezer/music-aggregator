import { useEffect, useState } from "react";
import {
  PROVIDER_BADGES,
  type AlbumPage,
  type AlbumSummary,
  type ArtistPage,
  type ArtistSummary,
  type PlaybackContext,
  type Track,
} from "../../domain/models";
import { yandexAdapter } from "../../providers/yandexMusic/YandexMusicAdapter";
import { spotifyAdapter } from "../../providers/spotify/SpotifyAdapter";
import { SEARCH_PROVIDERS, type GlobalSearch, type SearchProvider } from "./useGlobalSearch";

export interface BrowseActions {
  playingTrackId?: string;
  selectedTrackId?: string | null;
  onBack: () => void;
  canGoBack: boolean;
  onPlay: (track: Track, context?: PlaybackContext) => void;
  onOpenArtist: (id: string) => void;
  onOpenAlbum: (id: string) => void;
  onTrackMenu: (track: Track, x: number, y: number) => void;
  onOpenExternal: (url: string) => void;
}

function formatTime(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  return Math.floor(totalSeconds / 60) + ":" + String(totalSeconds % 60).padStart(2, "0");
}

/** Окно из ≤100 URI вокруг выбранного трека: Spotify сам ведёт очередь и next/prev. */
export function urisContext(tracks: Track[], index: number): PlaybackContext {
  const start = Math.max(0, index - 20);
  const window = tracks.slice(start, start + 100);
  return { uris: window.map((item) => item.uri), offset: index - start,
    videoTracks: tracks[index]?.source === "youtube-music" ? window : undefined };
}

function BackBar({ actions, label }: { actions: BrowseActions; label: string }) {
  return (
    <div className="browse-topbar">
      <button type="button" className="ap-btn browse-back" disabled={!actions.canGoBack} onClick={actions.onBack}>‹ назад</button>
      <span className="browse-path"><span className="prompt">&gt;</span> {label}</span>
    </div>
  );
}

function TrackRows({
  tracks,
  actions,
  contextFor,
  startIndex = 0,
}: {
  tracks: Track[];
  actions: BrowseActions;
  contextFor: (track: Track, index: number) => PlaybackContext | undefined;
  startIndex?: number;
}) {
  return (
    <div role="list">
      {tracks.map((track, index) => {
        const isPlaying = actions.playingTrackId === track.id;
        return (
          <button
            type="button"
            role="listitem"
            key={`${track.id}:${index}`}
            className={"track-row has-badge" + (actions.selectedTrackId === track.id ? " is-selected" : "") + (isPlaying ? " is-playing" : "")}
            data-nav-item="track"
            data-item-id={track.id}
            onClick={() => actions.onPlay(track, contextFor(track, index + startIndex))}
            onContextMenu={(event) => {
              event.preventDefault();
              actions.onTrackMenu(track, event.clientX, event.clientY);
            }}
          >
            <span className="track-number">{isPlaying ? "▶" : String(index + 1 + startIndex).padStart(2, "0")}</span>
            <span className="track-copy">
              <strong>{track.title}</strong>
              <span>{track.artists.join(", ")} · {track.album}</span>
            </span>
            <span className="provider-badge">{PROVIDER_BADGES[track.source]}</span>
            <span className="track-duration">{track.source === "youtube-music" ? "▶" : formatTime(track.durationMs)}</span>
          </button>
        );
      })}
    </div>
  );
}

function ArtistRow({ artist, onOpen }: { artist: ArtistSummary; onOpen: (id: string) => void }) {
  return (
    <button type="button" className="entity-row" data-nav-item="entity" onClick={() => onOpen(artist.id)}>
      <span className="entity-thumb is-round">{artist.imageUrl ? <img src={artist.imageUrl} alt="" referrerPolicy="no-referrer" /> : <span aria-hidden="true">♪</span>}</span>
      <span className="entity-copy">
        <strong>{artist.name}</strong>
        <span>ARTIST{artist.genres.length > 0 ? " · " + artist.genres.slice(0, 3).join(", ") : ""}</span>
      </span>
      <span className="provider-badge">{PROVIDER_BADGES[artist.source]}</span>
    </button>
  );
}

function AlbumRow({ album, onOpen }: { album: AlbumSummary; onOpen: (id: string) => void }) {
  const meta = [album.albumType.toUpperCase(), album.releaseYear, album.totalTracks ? `${album.totalTracks} tracks` : ""].filter(Boolean).join(" · ");
  return (
    <button type="button" className="entity-row" data-nav-item="entity" onClick={() => onOpen(album.id)}>
      <span className="entity-thumb">{album.artworkUrl ? <img src={album.artworkUrl} alt="" referrerPolicy="no-referrer" /> : <span aria-hidden="true">▤</span>}</span>
      <span className="entity-copy">
        <strong>{album.name}</strong>
        <span>{album.artistNames.join(", ")}{album.artistNames.length > 0 ? " · " : ""}{meta}</span>
      </span>
      <span className="provider-badge">{PROVIDER_BADGES[album.source]}</span>
    </button>
  );
}

type Loadable<T> = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; data: T };

function useLoadable<T>(key: string, load: () => Promise<T>): Loadable<T> {
  const [state, setState] = useState<Loadable<T>>({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    load().then(
      (data) => { if (!cancelled) setState({ status: "ready", data }); },
      (error: unknown) => { if (!cancelled) setState({ status: "error", message: error instanceof Error ? error.message : String(error) }); },
    );
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state;
}

export function ArtistView({ artistId, actions }: { artistId: string; actions: BrowseActions }) {
  const state = useLoadable<ArtistPage>(artistId, () => (artistId.startsWith("yandex:") ? yandexAdapter : spotifyAdapter).getArtistPage(artistId));
  const page = state.status === "ready" ? state.data : null;
  return (
    <>
      <BackBar actions={actions} label={page ? `artist/${page.artist.name}` : "artist"} />
      <div className="browse-scroll">
        {state.status === "loading" && <div className="empty-state">$ loading artist…</div>}
        {state.status === "error" && <div className="empty-state error-text">$ {state.message}</div>}
        {page && (
          <>
            <section className="playlist-header browse-header">
              <div className="cover-frame is-round">
                {page.artist.imageUrl ? <img src={page.artist.imageUrl} alt="" referrerPolicy="no-referrer" /> : <span aria-hidden="true">♪</span>}
              </div>
              <div className="playlist-heading">
                <span className="playlist-kind">ARTIST <span>{PROVIDER_BADGES[page.artist.source]}</span></span>
                <h1>{page.artist.name}</h1>
                {page.artist.genres.length > 0 && <p><span className="prompt">&gt;</span> {page.artist.genres.slice(0, 4).join(" · ")}</p>}
                <div className="playlist-links">
                  <span>{page.topTracks.length} top tracks · {page.albums.length} releases</span>
                  <button
                    type="button"
                    className="playlist-play ap-btn"
                    disabled={page.topTracks.length === 0}
                    onClick={() => actions.onPlay(page.topTracks[0], urisContext(page.topTracks, 0))}
                  >▶ play top</button>
                </div>
              </div>
            </section>
            <h2 className="browse-section-title">$ top_tracks</h2>
            {page.topTracks.length > 0
              ? <TrackRows tracks={page.topTracks} actions={actions} contextFor={(_track, index) => urisContext(page.topTracks, index)} />
              : <div className="empty-state">$ треки не получены</div>}
            {page.topTracksNote && <div className="browse-note">&gt; {page.topTracksNote}</div>}
            <h2 className="browse-section-title">$ albums</h2>
            {page.albums.map((album) => <AlbumRow key={album.id} album={album} onOpen={actions.onOpenAlbum} />)}
            {page.albums.length === 0 && <div className="empty-state">$ альбомы не найдены</div>}
            {page.albumsNote && <div className="browse-note error-text">&gt; {page.albumsNote}</div>}
          </>
        )}
      </div>
    </>
  );
}

export function AlbumView({ albumId, actions }: { albumId: string; actions: BrowseActions }) {
  const state = useLoadable<AlbumPage>(albumId, () => (albumId.startsWith("yandex:") ? yandexAdapter : spotifyAdapter).getAlbumPage(albumId));
  const page = state.status === "ready" ? state.data : null;
  return (
    <>
      <BackBar actions={actions} label={page ? `album/${page.album.name}` : "album"} />
      <div className="browse-scroll">
        {state.status === "loading" && <div className="empty-state">$ loading album…</div>}
        {state.status === "error" && <div className="empty-state error-text">$ {state.message}</div>}
        {page && (
          <>
            <section className="playlist-header browse-header">
              <div className="cover-frame">
                {page.album.artworkUrl ? <img src={page.album.artworkUrl} alt="" referrerPolicy="no-referrer" /> : <span aria-hidden="true">▤</span>}
              </div>
              <div className="playlist-heading">
                <span className="playlist-kind">{page.album.albumType.toUpperCase()} <span>{PROVIDER_BADGES[page.album.source]}</span></span>
                <h1>{page.album.name}</h1>
                <p>
                  <span className="prompt">&gt;</span>{" "}
                  {page.album.artists.map((artist, index) => (
                    <span key={`${artist.id}:${index}`}>
                      {index > 0 && ", "}
                      {artist.id
                        ? <button type="button" className="inline-link" onClick={() => actions.onOpenArtist(artist.id)}>{artist.name}</button>
                        : artist.name}
                    </span>
                  ))}
                  {page.album.releaseDate ? ` · ${page.album.releaseDate}` : ""}
                </p>
                <div className="playlist-links">
                  <span>{page.tracks.length} tracks</span>
                  <button
                    type="button"
                    className="playlist-play ap-btn"
                    disabled={page.tracks.length === 0}
                    onClick={() => actions.onPlay(page.tracks[0], page.album.source === "yandex" ? urisContext(page.tracks, 0) : { contextUri: page.album.uri, offset: 0 })}
                  >▶ play album</button>
                </div>
              </div>
            </section>
            <TrackRows
              tracks={page.tracks}
              actions={actions}
              contextFor={(_track, index) => page.album.source === "yandex" ? urisContext(page.tracks, index) : ({ contextUri: page.album.uri, offset: index })}
            />
          </>
        )}
      </div>
    </>
  );
}

export function SearchView({ search, actions, onConnect }: {
  search: GlobalSearch;
  actions: BrowseActions;
  onConnect: (source: SearchProvider) => void;
}) {
  const { status, error, query, minQuery } = search;
  const trimmed = query.trim();
  const results = search.results?.query === trimmed ? search.results : null;
  return (
    <>
      <BackBar actions={actions} label={`search/${trimmed || "…"}`} />
      <div className="browse-scroll">
        <div className="browse-note search-links" role="group" aria-label="Источники поиска">
          <button type="button" className="ap-btn" aria-pressed={search.source === "all"} onClick={() => search.setSource("all")}>Все</button>
          {SEARCH_PROVIDERS.map((provider) => (
            <button key={provider} type="button" className="ap-btn" aria-pressed={search.source === provider}
              onClick={() => search.setSource(provider)}>
              {PROVIDER_BADGES[provider]}{search.available[provider] ? "" : " · вход"}
            </button>
          ))}
        </div>
        {search.source !== "all" && !search.enabled && (
          <div className="empty-state">
            <p>{search.source === "youtube-music" ? "Войдите через Google или настройте ключ YouTube Data API." : "Подключите этот источник для поиска в плеере."}</p>
            <button className="ap-btn" type="button" onClick={() => {
              if (search.source !== "all") onConnect(search.source);
            }}>Подключить {PROVIDER_BADGES[search.source]}</button>
          </div>
        )}
        {trimmed.length < minQuery && <div className="empty-state">$ введите минимум {minQuery} символа для поиска</div>}
        {trimmed.length >= minQuery && status === "loading" && !results && <div className="empty-state">$ searching…</div>}
        {status === "error" && <div className="empty-state error-text">$ {error}</div>}
        {results && trimmed.length >= minQuery && (
          <>
            {status === "loading" && <div className="browse-note">&gt; обновляю результаты…</div>}
            <h2 className="browse-section-title">$ tracks <span>{results.tracks.length}</span></h2>
            {results.tracks.length > 0
              ? <TrackRows tracks={results.tracks} actions={actions} contextFor={(track) => {
                  const sourceTracks = results.tracks.filter((item) => item.source === track.source);
                  return urisContext(sourceTracks, sourceTracks.indexOf(track));
                }} />
              : status === "ready" && <div className="empty-state">$ треков не найдено</div>}
            {results.moreTracks && (
              <div className="browse-more">
                <button type="button" className="ap-btn" disabled={search.loadingMore || status === "loading"} onClick={() => void search.loadMoreTracks()}>
                  {search.loadingMore ? "loading…" : "↓ ещё треки"}
                </button>
              </div>
            )}
            <h2 className="browse-section-title">$ artists <span>{results.artists.length}</span></h2>
            {results.artists.map((artist) => <ArtistRow key={artist.id} artist={artist} onOpen={actions.onOpenArtist} />)}
            {results.artists.length === 0 && <div className="empty-state">$ артистов не найдено</div>}
            <h2 className="browse-section-title">$ albums <span>{results.albums.length}</span></h2>
            {results.albums.map((album) => <AlbumRow key={album.id} album={album} onOpen={actions.onOpenAlbum} />)}
            {results.albums.length === 0 && <div className="empty-state">$ альбомов не найдено</div>}
          </>
        )}
        {error && status !== "error" && <div className="browse-note error-text">&gt; {error}</div>}
      </div>
    </>
  );
}
