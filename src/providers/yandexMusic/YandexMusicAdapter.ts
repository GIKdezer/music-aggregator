import { invoke } from "@tauri-apps/api/core";
import type {
  ArtistPage, AlbumPage, AlbumSummary,
  PlaybackContext,
  PlaybackRef,
  Playlist,
  ProviderCapabilities,
  ProviderConnection,
  SearchResults,
  Track,
} from "../../domain/models";
import type { ProviderPlaybackTransport, TransportSnapshot } from "../../playback/PlaybackCoordinator";

export const YANDEX_LIKES_PLAYLIST_ID = "yandex:likes";
const LIKES_KIND = "3"; // «Мне нравится» в списке плейлистов Яндекса имеет kind=3 — берём его отдельно через /likes/tracks
const TRACK_BATCH = 100;

const disconnectedCapabilities: ProviderCapabilities = {
  canListPlaylists: false,
  canLoadTracks: false,
  canPlay: false,
  canPause: false,
  canSeek: false,
  canControlExternalPlayer: false,
};

const connectedCapabilities: ProviderCapabilities = {
  canListPlaylists: true,
  canLoadTracks: true,
  canPlay: true,
  canPause: true,
  canSeek: true,
  canControlExternalPlayer: false,
};

type Id = string | number;

interface YmStatusResponse {
  result?: { account?: { uid?: Id; login?: string; displayName?: string; fullName?: string } };
}

interface YmArtist { id?: Id; name?: string; cover?: { uri?: string }; genres?: string[] }
interface YmAlbum { id?: Id; title?: string; coverUri?: string; year?: number; artists?: YmArtist[]; trackCount?: number; type?: string }

export interface YmTrack {
  id: Id;
  realId?: string;
  title?: string;
  version?: string;
  available?: boolean;
  clipIds?: Id[];
  durationMs?: number;
  artists?: YmArtist[];
  albums?: YmAlbum[];
  coverUri?: string;
  ogImage?: string;
}

interface YmPlaylist {
  kind: Id;
  title?: string;
  description?: string;
  trackCount?: number;
  visibility?: string;
  owner?: { uid?: Id; login?: string; name?: string };
  cover?: { uri?: string; itemsUri?: string[] };
  ogImage?: string;
}

interface YmTrackShort { id: Id; albumId?: Id; timestamp?: string; track?: YmTrack }

export interface YandexAdapterSnapshot {
  connection: ProviderConnection;
  playlists: Playlist[];
  tracksByPlaylist: Record<string, Track[]>;
  loadingPlaylists: boolean;
  loadingPlaylistId: string | null;
  authorizing: boolean;
  error: string;
  volume: number;
  shuffle: boolean;
  repeat: "off" | "context" | "track";
}

const initialConnection: ProviderConnection = {
  providerId: "yandex",
  status: "disconnected",
  accountLabel: "",
  summary: "Аккаунт Яндекс Музыки не подключён",
  capabilities: disconnectedCapabilities,
};

const initialSnapshot: YandexAdapterSnapshot = {
  connection: initialConnection,
  playlists: [],
  tracksByPlaylist: {},
  loadingPlaylists: false,
  loadingPlaylistId: null,
  authorizing: false,
  error: "",
  volume: 0.72,
  shuffle: false,
  repeat: "off",
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function displayError(error: unknown): string {
  const text = errorText(error);
  if (/HTTP 40[13]/.test(text)) return "Яндекс отклонил токен (" + text + "). Подключите аккаунт заново.";
  if (/HTTP 429/.test(text)) return "Яндекс ограничил частоту запросов. Повторите позже.";
  return text;
}

/** avatars.yandex.net отдаёт шаблон «host/path/%%» — подставляем нужный размер. */
export function yandexCoverUrl(uri: string | undefined, size = "400x400"): string | undefined {
  if (!uri) return undefined;
  const resolved = uri.replace("%%", size);
  return /^https?:\/\//.test(resolved) ? resolved : "https://" + resolved;
}

export function mapYandexTrack(track: YmTrack): Track | null {
  const nativeId = String(track.realId ?? track.id ?? "");
  if (!nativeId || !track.title) return null;
  const album = track.albums?.[0];
  const title = track.version ? `${track.title} (${track.version})` : track.title;
  return {
    id: "yandex:" + nativeId,
    source: "yandex",
    nativeId,
    uri: "yandex:track:" + nativeId,
    title,
    artists: track.artists?.map((artist) => artist.name ?? "").filter(Boolean) ?? [],
    artistIds: track.artists?.flatMap((artist) => artist.id === undefined ? [] : [String(artist.id)]),
    artistArtworkUrl: yandexCoverUrl(track.artists?.[0]?.cover?.uri),
    clipIds: track.clipIds?.map(String),
    album: album?.title ?? "",
    albumId: album?.id === undefined ? undefined : String(album.id),
    durationMs: track.durationMs ?? 0,
    artworkUrl: yandexCoverUrl(track.coverUri ?? album?.coverUri ?? track.ogImage),
    externalUrl: album?.id !== undefined
      ? `https://music.yandex.ru/album/${album.id}/track/${nativeId}`
      : undefined,
    availability: track.available === false ? "unavailable" : "available",
  };
}

function mapYandexPlaylist(playlist: YmPlaylist, fallbackOwner: string, uid: string): Playlist {
  const kind = String(playlist.kind);
  const cover = playlist.cover?.uri ?? playlist.cover?.itemsUri?.[0] ?? playlist.ogImage;
  const ownerName = playlist.owner?.name || playlist.owner?.login || fallbackOwner;
  return {
    id: "yandex:playlist:" + kind,
    source: "yandex",
    nativeId: kind,
    name: playlist.title || "Плейлист " + kind,
    ownerName,
    description: playlist.description ?? "",
    trackIds: [],
    artworkUrl: yandexCoverUrl(cover),
    externalUrl: playlist.owner?.login ? `https://music.yandex.ru/users/${playlist.owner.login}/playlists/${kind}` : undefined,
    isPrivate: playlist.visibility === "private",
    ownerId: playlist.owner?.uid !== undefined ? String(playlist.owner.uid) : undefined,
    canEdit: String(playlist.owner?.uid ?? uid) === uid,
    capabilities: connectedCapabilities,
  };
}

function likesPlaylist(login: string): Playlist {
  return {
    id: YANDEX_LIKES_PLAYLIST_ID,
    source: "yandex",
    nativeId: "likes",
    name: "Мне нравится",
    ownerName: login || "Яндекс Музыка",
    description: "Треки, отмеченные в Яндекс Музыке",
    trackIds: [],
    isPrivate: true,
    canEdit: false,
    capabilities: connectedCapabilities,
  };
}

export class YandexMusicAdapter implements ProviderPlaybackTransport {
  private snapshot: YandexAdapterSnapshot = initialSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly trackRequests = new Map<string, Promise<Track[]>>();
  private readonly searchTracks = new Map<string, Track>();
  private uid = "";
  private login = "";
  private audioElement: HTMLAudioElement | null = null;
  private queue: Track[] = [];
  private queueIndex = 0;
  private currentTrack: Track | null = null;
  private status: TransportSnapshot["status"] = "idle";
  private message = "";
  private loadToken = 0;

  getStoreSnapshot = (): YandexAdapterSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  // ---------- подключение ----------

  async restoreSession(): Promise<void> {
    try {
      const status = await invoke<YmStatusResponse | null>("ym_restore");
      if (!status) return;
      this.acceptStatus(status);
      void this.loadPlaylists();
    } catch (error) {
      const message = displayError(error);
      this.patch({
        error: message,
        connection: { ...initialConnection, status: "error", lastError: message, summary: "Не удалось восстановить Яндекс Музыку: " + message },
      });
    }
  }

  /** token — OAuth-токен (допускается строка вида «OAuth …» или URL с #access_token=…). */
  async connect(rawToken: string): Promise<void> {
    const token = extractToken(rawToken);
    this.patch({ authorizing: true, error: "" });
    try {
      const status = await invoke<YmStatusResponse>("ym_connect", { token });
      this.acceptStatus(status);
      this.patch({ authorizing: false });
      await this.loadPlaylists();
    } catch (error) {
      const message = displayError(error);
      this.patch({ authorizing: false, error: message, connection: { ...initialConnection, status: "error", lastError: message, summary: message } });
      throw new Error(message);
    }
  }

  async disconnect(): Promise<void> {
    this.stopAudio();
    await invoke("ym_disconnect");
    this.uid = "";
    this.login = "";
    this.queue = [];
    this.currentTrack = null;
    this.status = "idle";
    this.trackRequests.clear();
    this.searchTracks.clear();
    this.patch({ ...initialSnapshot, connection: initialConnection });
  }

  async reloadPlaylists(): Promise<void> {
    await this.loadPlaylists();
  }

  private acceptStatus(status: YmStatusResponse): void {
    const account = status.result?.account;
    if (account?.uid === undefined) throw new Error("Яндекс не вернул uid аккаунта.");
    this.uid = String(account.uid);
    this.login = account.login ?? account.displayName ?? account.fullName ?? this.uid;
    this.patch({
      error: "",
      connection: {
        providerId: "yandex",
        status: "connected",
        accountLabel: this.login,
        summary: "подключено · " + this.login + " · неофициальный Music API",
        capabilities: connectedCapabilities,
      },
    });
  }

  // ---------- библиотека ----------

  private async api<T>(method: "GET" | "POST", path: string, query?: Array<[string, string]>, form?: Array<[string, string]>): Promise<T> {
    try {
      return await invoke<T>("ym_api", { method, path, query: query ?? null, form: form ?? null });
    } catch (error) {
      throw new Error(displayError(error));
    }
  }

  private async loadPlaylists(): Promise<void> {
    if (!this.uid) return;
    this.patch({ loadingPlaylists: true, error: "" });
    try {
      const response = await this.api<{ result?: YmPlaylist[] }>("GET", `/users/${this.uid}/playlists/list`);
      const playlists = (response.result ?? [])
        .filter((item) => String(item.kind) !== LIKES_KIND)
        .map((item) => mapYandexPlaylist(item, this.login, this.uid));
      this.patch({
        playlists: [likesPlaylist(this.login), ...playlists],
        tracksByPlaylist: {},
        loadingPlaylists: false,
      });
      this.trackRequests.clear();
    } catch (error) {
      const message = errorText(error);
      this.patch({ loadingPlaylists: false, error: message, connection: { ...this.snapshot.connection, lastError: message } });
    }
  }

  async loadTracks(playlist: Playlist): Promise<Track[]> {
    const cached = this.snapshot.tracksByPlaylist[playlist.id];
    if (cached) return cached;
    const pending = this.trackRequests.get(playlist.id);
    if (pending) return pending;
    const request = this.fetchPlaylistTracks(playlist).finally(() => this.trackRequests.delete(playlist.id));
    this.trackRequests.set(playlist.id, request);
    return request;
  }

  private async fetchPlaylistTracks(playlist: Playlist): Promise<Track[]> {
    this.patch({ loadingPlaylistId: playlist.id, error: "" });
    try {
      let tracks: Track[];
      if (playlist.id === YANDEX_LIKES_PLAYLIST_ID) {
        const response = await this.api<{ result?: { library?: { tracks?: YmTrackShort[] } } }>("GET", `/users/${this.uid}/likes/tracks`);
        const entries = [...(response.result?.library?.tracks ?? [])]
          .sort((a, b) => (Date.parse(b.timestamp ?? "") || 0) - (Date.parse(a.timestamp ?? "") || 0)); // новые сверху
        tracks = await this.resolveTracks(entries);
      } else {
        const owner = playlist.ownerId ?? this.uid;
        const response = await this.api<{ result?: { tracks?: YmTrackShort[] } }>("GET", `/users/${owner}/playlists/${encodeURIComponent(playlist.nativeId)}`);
        tracks = await this.resolveTracks(response.result?.tracks ?? []);
      }
      tracks = tracks.map((track, index) => ({ ...track, playlistPosition: index }));
      const tracksByPlaylist = { ...this.snapshot.tracksByPlaylist, [playlist.id]: tracks };
      const playlists = this.snapshot.playlists.map((item) => item.id === playlist.id ? { ...item, trackIds: tracks.map((track) => track.id) } : item);
      this.patch({ tracksByPlaylist, playlists, loadingPlaylistId: null });
      return tracks;
    } catch (error) {
      const message = errorText(error);
      this.patch({ loadingPlaylistId: null, error: message });
      throw new Error(message);
    }
  }

  /** Короткие записи (только id) догружаются через POST /tracks; порядок исходного списка сохраняется. */
  private async resolveTracks(entries: YmTrackShort[]): Promise<Track[]> {
    const resolved = new Map<string, Track>();
    const missing: YmTrackShort[] = [];
    for (const entry of entries) {
      const mapped = entry.track ? mapYandexTrack(entry.track) : null;
      if (mapped) resolved.set(String(entry.id), mapped);
      else missing.push(entry);
    }
    const batches: YmTrackShort[][] = [];
    for (let index = 0; index < missing.length; index += TRACK_BATCH) batches.push(missing.slice(index, index + TRACK_BATCH));
    for (let index = 0; index < batches.length; index += 3) {
      const group = batches.slice(index, index + 3);
      const responses = await Promise.all(group.map((batch) => this.api<{ result?: YmTrack[] }>(
        "POST",
        "/tracks",
        undefined,
        [["track-ids", batch.map((entry) => (entry.albumId !== undefined ? `${entry.id}:${entry.albumId}` : String(entry.id))).join(",")]],
      )));
      for (const response of responses) {
        for (const raw of response.result ?? []) {
          const mapped = mapYandexTrack(raw);
          if (mapped) resolved.set(String(raw.id), mapped);
        }
      }
    }
    const ordered: Track[] = [];
    for (const entry of entries) {
      const track = resolved.get(String(entry.id));
      if (track) ordered.push(track);
    }
    return ordered;
  }

  async getTrackClips(track: Track): Promise<Array<{ id: string; playerId: string; title: string }>> {
    const trackId = track.nativeId.split(":")[0];
    if (!/^\d+$/.test(trackId)) return [];
    const query = [...track.artists, track.title].join(" ");
    const clipIds = [...new Set(track.clipIds ?? [])].filter((id) => /^\d+$/.test(id)).slice(0, 25);
    const clips = await invoke<Array<{ clipId?: Id; playerId?: Id; title?: string }>>("ym_track_clips", { trackId, clipIds, query });
    return clips.flatMap((clip) => {
      const id = String(clip.clipId ?? "");
      const playerId = String(clip.playerId ?? "");
      return id && /^[\w-]{1,128}$/.test(playerId) ? [{ id, playerId, title: clip.title || track.title }] : [];
    });
  }

  async getArtistArtwork(id: string): Promise<string | undefined> {
    const { result } = await this.api<{ result?: YmArtist[] }>("POST", "/artists", undefined, [["artist-ids", id]]);
    return yandexCoverUrl(result?.[0]?.cover?.uri);
  }

  private pageTracks(items: YmTrack[]) {
    const tracks = items.map(mapYandexTrack).filter((track): track is Track => !!track);
    for (const track of tracks) this.searchTracks.set(track.uri, track);
    return tracks;
  }

  private albumSummary(album: YmAlbum): AlbumSummary {
    return { id: "yandex:" + album.id, source: "yandex", name: album.title ?? "",
      artistNames: (album.artists ?? []).map(a => a.name ?? ""), artworkUrl: yandexCoverUrl(album.coverUri),
      releaseYear: String(album.year ?? ""), albumType: album.type ?? "album", totalTracks: album.trackCount ?? 0 };
  }

  async similarTracks(track: Track) {
    const {result} = await this.api<{result?: {similarTracks?: YmTrack[]}}>("GET", "/tracks/" + encodeURIComponent(track.nativeId) + "/similar");
    return this.pageTracks(result?.similarTracks ?? []);
  }

  async getArtistPage(key: string): Promise<ArtistPage> {
    const { result } = await invoke<{result: {artist: YmArtist; popularTracks?: YmTrack[]; albums?: YmAlbum[]; alsoAlbums?: YmAlbum[]}}>(
      "ym_catalog_page", { kind: "artist", id: key.slice(7) });
    if (!result?.artist?.name) throw new Error("Яндекс не вернул страницу артиста.");
    const albums = [...(result.albums ?? []), ...(result.alsoAlbums ?? [])].filter(a => a.id != null);
    return { artist: {id: key, source: "yandex", name: result.artist.name, genres: result.artist.genres ?? [], imageUrl: yandexCoverUrl(result.artist.cover?.uri)},
      topTracks: this.pageTracks(result.popularTracks ?? []), albums: [...new Map(albums.map(a => [a.id, this.albumSummary(a)])).values()] };
  }

  async getAlbumPage(key: string): Promise<AlbumPage> {
    const { result } = await invoke<{result: YmAlbum & {volumes?: YmTrack[][]}}>("ym_catalog_page", {kind: "album", id: key.slice(7)});
    if (!result?.title) throw new Error("Яндекс не вернул страницу альбома.");
    return { album: {...this.albumSummary(result), uri: key, releaseDate: String(result.year ?? ""),
      artists: (result.artists ?? []).map(a => ({id: a.id == null ? "" : "yandex:" + a.id, name: a.name ?? ""}))},
      tracks: this.pageTracks((result.volumes ?? []).flat().map(t => ({...t, albums: t.albums?.length ? t.albums : [result]}))) };
  }

  async search(query: string): Promise<SearchResults> {
    const response = await invoke<{ result: {
      tracks?: { results?: YmTrack[] };
      artists?: { results?: YmArtist[] };
      albums?: { results?: YmAlbum[] };
    } }>("ym_search", { query });
    const { tracks, artists, albums } = response.result;
    const mappedTracks = (tracks?.results ?? []).map(mapYandexTrack).filter((track): track is Track => track !== null);
    for (const track of mappedTracks) {
      this.searchTracks.delete(track.uri);
      this.searchTracks.set(track.uri, track);
    }
    for (const uri of this.searchTracks.keys()) {
      if (this.searchTracks.size <= 500) break;
      this.searchTracks.delete(uri);
    }
    return {
      query, tracks: mappedTracks, moreTracks: false, nextTrackOffset: 0,
      artists: (artists?.results ?? []).flatMap((artist) => artist.id === undefined || !artist.name ? [] : [{
        id: "yandex:" + artist.id, source: "yandex", name: artist.name,
        imageUrl: yandexCoverUrl(artist.cover?.uri), genres: artist.genres ?? [],
      }]),
      albums: (albums?.results ?? []).flatMap((album) => album.id === undefined || !album.title ? [] : [{
        id: "yandex:" + album.id, source: "yandex", name: album.title,
        artistNames: (album.artists ?? []).flatMap((artist) => artist.name ? [artist.name] : []),
        artworkUrl: yandexCoverUrl(album.coverUri), releaseYear: String(album.year ?? ""),
        albumType: album.type ?? "album", totalTracks: album.trackCount ?? 0,
      }]),
    };
  }

  async addTrackToPlaylist(track: Track, playlist: Playlist): Promise<void> {
    if (track.source !== "yandex" || playlist.source !== "yandex" || !playlist.canEdit || !this.uid
      || (playlist.ownerId && playlist.ownerId !== this.uid)) {
      throw new Error("Выберите свой плейлист Яндекс Музыки.");
    }
    if (!track.albumId) throw new Error("Яндекс Музыка не вернула альбом трека.");
    const path = `/users/${this.uid}/playlists/${encodeURIComponent(playlist.nativeId)}`;
    const { result } = await this.api<{ result?: { revision?: number } }>("GET", path);
    if (result?.revision === undefined) throw new Error("Яндекс Музыка не вернула ревизию плейлиста.");
    const diff = JSON.stringify([{ op: "insert", at: 0, tracks: [{ id: track.nativeId, albumId: track.albumId }] }]);
    const changed = await this.api<{ result?: unknown }>("POST", path + "/change", undefined, [
      ["kind", playlist.nativeId], ["revision", String(result.revision)], ["diff", diff],
    ]);
    if (!changed.result) throw new Error("Яндекс Музыка не подтвердила добавление трека.");
    await this.trackRequests.get(playlist.id)?.catch(() => undefined);
    const tracksByPlaylist = { ...this.snapshot.tracksByPlaylist };
    delete tracksByPlaylist[playlist.id];
    this.patch({ tracksByPlaylist });
  }

  async likeTrack(track: Track): Promise<void> {
    if (track.source !== "yandex") throw new Error("Эта операция доступна только для трека Яндекс Музыки.");
    await this.api<unknown>("POST", `/users/${this.uid}/likes/tracks/add-multiple`, undefined, [["track-ids", track.nativeId]]);
    const tracksByPlaylist = { ...this.snapshot.tracksByPlaylist };
    delete tracksByPlaylist[YANDEX_LIKES_PLAYLIST_ID];
    this.patch({ tracksByPlaylist });
  }

  // ---------- воспроизведение: HTML5 <audio>, временная ссылка берётся у Rust и нигде не сохраняется ----------

  private get audio(): HTMLAudioElement {
    if (!this.audioElement) {
      const element = new Audio();
      element.preload = "auto";
      element.volume = this.snapshot.volume;
      element.addEventListener("playing", () => this.setStatus("playing", "Яндекс Музыка · воспроизведение"));
      element.addEventListener("pause", () => {
        if (!element.ended && this.status === "playing") this.setStatus("paused", "Яндекс Музыка · пауза");
      });
      element.addEventListener("ended", () => void this.step(1, true));
      element.addEventListener("error", () => {
        if (!element.getAttribute("src")) return;
        this.setStatus("error", "Яндекс Музыка: аудио не загрузилось (ссылка устарела или трек недоступен)");
      });
      this.audioElement = element;
    }
    return this.audioElement;
  }

  private stopAudio(): void {
    this.loadToken += 1;
    if (this.audioElement) {
      this.audioElement.pause();
      this.audioElement.removeAttribute("src");
      this.audioElement.load();
    }
  }

  private setStatus(status: TransportSnapshot["status"], message: string): void {
    this.status = status;
    this.message = message;
    this.patch({});
  }

  private async startTrack(track: Track): Promise<void> {
    this.stopAudio();
    const token = this.loadToken;
    this.currentTrack = track;
    this.setStatus("idle", "Яндекс Музыка · получаю ссылку на аудио…");
    let url: string;
    try {
      url = await invoke<string>("ym_stream_url", { trackId: track.nativeId });
    } catch (error) {
      if (token === this.loadToken) this.setStatus("error", displayError(error));
      throw new Error(displayError(error));
    }
    if (token !== this.loadToken) return;
    const audio = this.audio;
    audio.src = url; // временная ссылка живёт только в элементе <audio>
    audio.volume = this.snapshot.volume;
    try {
      await audio.play();
    } catch (error) {
      const message = "Яндекс Музыка: не удалось начать воспроизведение (" + errorText(error) + ")";
      if (token === this.loadToken) this.setStatus("error", message);
      throw new Error(message);
    }
  }

  appendTrack(track: Track) { this.queue.push(track); }

  async play(reference: PlaybackRef, context?: PlaybackContext): Promise<void> {
    const catalog = new Map(this.searchTracks);
    for (const tracks of Object.values(this.snapshot.tracksByPlaylist)) {
      for (const track of tracks) catalog.set(track.uri, track);
    }
    const queue = (context?.uris ?? [reference.uri]).map((uri) => catalog.get(uri))
      .filter((item): item is Track => item !== undefined);
    if (queue.length === 0) throw new Error("Трек Яндекс Музыки не найден в загруженных плейлистах.");
    let index = context?.offset ?? 0;
    if (queue[index]?.uri !== reference.uri) index = queue.findIndex((item) => item.uri === reference.uri);
    if (index < 0) throw new Error("Выбранный трек отсутствует в очереди Яндекс Музыки.");
    this.queue = queue;
    this.queueIndex = index;
    await this.startTrack(queue[index]);
  }

  /** Переход по очереди. auto=true — трек доиграл сам (учитываются repeat/shuffle). */
  private async step(direction: 1 | -1, auto: boolean): Promise<void> {
    const length = this.queue.length;
    if (length === 0) return;
    try {
      if (auto && this.snapshot.repeat === "track") {
        this.audio.currentTime = 0;
        await this.audio.play();
        return;
      }
      const candidates = Array.from({ length }, (_, index) => index)
        .filter((index) => index !== this.queueIndex && this.queue[index].availability === "available");
      const ordered = direction === 1 ? candidates : candidates.reverse();
      const ahead = ordered.filter((index) => (index - this.queueIndex) * direction > 0);
      const behind = ordered.filter((index) => (index - this.queueIndex) * direction < 0);
      const remaining = this.snapshot.shuffle
        ? ordered
        : this.snapshot.repeat === "context" ? [...ahead, ...behind] : ahead;
      let lastError: unknown;
      while (remaining.length) {
        const index = this.snapshot.shuffle ? Math.floor(Math.random() * remaining.length) : 0;
        const [next] = remaining.splice(index, 1);
        this.queueIndex = next;
        const request = this.startTrack(this.queue[next]);
        const attemptToken = this.loadToken;
        try {
          await request;
          return;
        } catch (error) {
          if (attemptToken !== this.loadToken) return;
          lastError = error;
        }
      }
      if (lastError) throw lastError;
      if (auto) this.setStatus("idle", "Яндекс Музыка · очередь закончилась");
      else if (direction < 0) await this.seek(0);
    } catch (error) {
      this.setStatus("error", errorText(error));
      if (!auto) throw error;
    }
  }

  async pause(): Promise<void> {
    if (this.status === "idle") this.loadToken += 1;
    this.audio.pause();
    this.setStatus("paused", "Яндекс Музыка · пауза");
  }

  async resume(): Promise<void> {
    if (this.currentTrack && !this.audio.getAttribute("src")) {
      await this.startTrack(this.currentTrack);
      return;
    }
    await this.audio.play();
  }

  async seek(positionMs: number): Promise<void> {
    this.audio.currentTime = Math.max(0, positionMs / 1000);
  }

  async previous(): Promise<void> {
    if (this.audio.currentTime > 3 || this.queue.length === 0) {
      this.audio.currentTime = 0;
      return;
    }
    await this.step(-1, false);
  }

  async next(): Promise<void> {
    await this.step(1, false);
  }

  async setVolume(volume: number): Promise<void> {
    const normalized = Math.min(1, Math.max(0, volume));
    this.patch({ volume: normalized });
    if (this.audioElement) this.audioElement.volume = normalized;
  }

  async setShuffle(enabled: boolean): Promise<void> {
    this.patch({ shuffle: enabled });
  }

  async setRepeat(mode: "off" | "context" | "track"): Promise<void> {
    this.patch({ repeat: mode });
  }

  getPositionMs(): number {
    return this.audioElement ? Math.round(this.audioElement.currentTime * 1000) : 0;
  }

  getSnapshot(): TransportSnapshot {
    const audioDuration = this.audioElement?.duration;
    const durationMs = audioDuration && Number.isFinite(audioDuration)
      ? Math.round(audioDuration * 1000)
      : this.currentTrack?.durationMs ?? 0;
    return {
      status: this.status,
      positionMs: this.getPositionMs(),
      durationMs,
      track: this.currentTrack,
      message: this.status === "error" ? this.message : undefined,
    };
  }

  private patch(patch: Partial<YandexAdapterSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }
}

/** Принимает чистый токен, «OAuth <token>» или полный redirect-URL с #access_token=…; */
export function extractToken(raw: string): string {
  const text = raw.trim();
  const match = text.match(/access_token=([A-Za-z0-9._-]+)/);
  if (match) return match[1];
  return text.replace(/^OAuth\s+/i, "").trim();
}

export const yandexAdapter = new YandexMusicAdapter();
