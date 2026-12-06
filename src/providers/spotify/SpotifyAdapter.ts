import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AlbumPage,
  AlbumSummary,
  ArtistPage,
  ArtistSummary,
  PlaybackRef,
  PlaybackContext,
  Playlist,
  ProviderCapabilities,
  ProviderConnection,
  SearchResults,
  Track,
} from "../../domain/models";
import type {
  ProviderPlaybackTransport,
  TransportSnapshot,
} from "../../playback/PlaybackCoordinator";

const REDIRECT_URI = "http://127.0.0.1:43821/callback";
const API_ROOT = "https://api.spotify.com/v1";
const TOKEN_URL = "https://accounts.spotify.com/api/token";
const OAUTH_SCOPES = [
  "playlist-read-private",
  "playlist-read-collaborative",
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-email",
  "user-read-private",
  "user-library-read",
  "user-library-modify",
  "playlist-modify-public",
  "playlist-modify-private",
  "streaming",
].join(" ");
const REQUIRED_OAUTH_SCOPES = OAUTH_SCOPES.split(" ");
export const SPOTIFY_LIKED_PLAYLIST_ID = "spotify:liked-songs";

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
  canControlExternalPlayer: true,
};

export interface SpotifyDevice {
  id: string | null;
  name: string;
  type: string;
  is_active: boolean;
  is_private_session: boolean;
  is_restricted: boolean;
  volume_percent: number | null;
}

export interface SpotifyAdapterSnapshot {
  connection: ProviderConnection;
  playlists: Playlist[];
  tracksByPlaylist: Record<string, Track[]>;
  loadingPlaylists: boolean;
  loadingPlaylistId: string | null;
  authorizing: boolean;
  error: string;
  devices: SpotifyDevice[];
  sdkStatus: "idle" | "loading" | "ready" | "error" | "not-ready";
  sdkMessage: string;
  volume: number;
  shuffle: boolean;
  repeat: "off" | "context" | "track";
  /** scopes, которые Spotify реально выдал текущему токену (пусто, пока неизвестно) */
  grantedScopes: string[];
  /** обязательные scopes, которых нет в токене */
  missingScopes: string[];
  /** Spotify вернул 403 «Insufficient client scope» — нужна повторная авторизация */
  scopeIssue: boolean;
}

interface SpotifyTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
}

interface SpotifyPage<T> {
  items: T[];
  next: string | null;
  total: number;
}

interface SpotifyPlaylistResponse {
  id: string;
  name: string;
  description?: string | null;
  uri: string;
  public?: boolean | null;
  collaborative?: boolean;
  external_urls?: { spotify?: string };
  images?: Array<{ url: string; width?: number | null; height?: number | null }>;
  owner?: { display_name?: string | null; id?: string | null };
  items?: { total?: number };
  tracks?: { total?: number };
}

interface SpotifyImage { url: string; width?: number | null; height?: number | null }

interface SpotifyArtist {
  id?: string;
  uri?: string;
  name: string;
  genres?: string[];
  images?: SpotifyImage[];
  external_urls?: { spotify?: string };
}

interface SpotifyAlbumResponse {
  id: string;
  uri: string;
  name: string;
  album_type?: string;
  release_date?: string;
  total_tracks?: number;
  images?: SpotifyImage[];
  artists?: SpotifyArtist[];
  external_urls?: { spotify?: string };
  tracks?: SpotifyPage<SpotifyTrackResponse>;
}

interface SpotifySearchResponse {
  tracks?: SpotifyPage<SpotifyTrackResponse | null>;
  artists?: SpotifyPage<SpotifyArtist | null>;
  albums?: SpotifyPage<SpotifyAlbumResponse | null>;
}

interface SpotifyTrackResponse {
  id: string;
  uri: string;
  name: string;
  type?: string;
  duration_ms: number;
  artists: SpotifyArtist[];
  album: {
    name: string;
    id?: string;
    uri?: string;
    external_urls?: { spotify?: string };
    images?: Array<{ url: string; width?: number | null; height?: number | null }>;
  };
  external_urls?: { spotify?: string };
  external_ids?: { isrc?: string };
}

interface SpotifyPlaylistItem {
  item?: SpotifyTrackResponse | null;
  track?: SpotifyTrackResponse | null;
}

interface SpotifyPlayerSdkState {
  paused: boolean;
  position: number;
  duration: number;
  track_window: {
    current_track: SpotifyTrackResponse;
  };
}

interface SpotifyPlayerSdk {
  connect(): Promise<boolean>;
  disconnect(): void;
  addListener(name: string, callback: (payload: Record<string, unknown> | SpotifyPlayerSdkState | null) => void): boolean;
  pause(): Promise<void>;
  resume(): Promise<void>;
  seek(positionMs: number): Promise<void>;
  setVolume(volume: number): Promise<void>;
  getCurrentState(): Promise<SpotifyPlayerSdkState | null>;
}

interface SpotifySdkConstructor {
  new(options: {
    name: string;
    volume: number;
    getOAuthToken: (callback: (token: string) => void) => void;
  }): SpotifyPlayerSdk;
}

declare global {
  interface Window {
    Spotify?: { Player: SpotifySdkConstructor };
    onSpotifyWebPlaybackSDKReady?: () => void;
  }
}

interface OAuthCallback {
  state: string;
  code?: string;
  error?: string;
}

interface SpotifyPlaybackResponse {
  is_playing: boolean;
  progress_ms: number | null;
  item?: SpotifyTrackResponse | null;
  repeat_state?: "off" | "context" | "track";
  shuffle_state?: boolean;
  device?: SpotifyDevice;
}

const initialConnection: ProviderConnection = {
  providerId: "spotify",
  status: "disconnected",
  accountLabel: "",
  summary: "Аккаунт Spotify не подключён",
  capabilities: disconnectedCapabilities,
};

const initialSnapshot: SpotifyAdapterSnapshot = {
  connection: initialConnection,
  playlists: [],
  tracksByPlaylist: {},
  loadingPlaylists: false,
  loadingPlaylistId: null,
  authorizing: false,
  error: "",
  devices: [],
  sdkStatus: "idle",
  sdkMessage: "",
  volume: 0.72,
  shuffle: false,
  repeat: "off",
  grantedScopes: [],
  missingScopes: [],
  scopeIssue: false,
};

class SpotifyApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter?: string | null,
    /** исходный текст ошибки из тела ответа Spotify */
    readonly rawMessage: string = message,
    /** 403 из-за нехватки scopes */
    readonly scopeProblem: boolean = false,
  ) {
    super(message);
    this.name = "SpotifyApiError";
  }
}

const trimReason = (text: string): string => text.replace(/[.\s]+$/, "");

const SCOPE_HINT = "Не хватает разрешений Spotify (scope). Нажмите «↻ разрешения Spotify» и подтвердите все пункты.";

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string; state: string }> {
  const verifier = encodeBase64Url(crypto.getRandomValues(new Uint8Array(64)));
  const state = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return {
    verifier,
    state,
    challenge: encodeBase64Url(new Uint8Array(digest)),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function displayApiError(error: unknown, context: "library" | "playback" | "generic" = "generic"): string {
  if (!(error instanceof SpotifyApiError)) return errorText(error);
  if (error.scopeProblem) return SCOPE_HINT;
  if (error.status === 401) return "Spotify отклонил сессию. Отключите аккаунт и авторизуйтесь снова.";
  if (error.status === 403 && context === "playback") {
    return "Spotify запретил запуск. Проверьте Premium у владельца приложения и откройте Spotify на активном устройстве.";
  }
  if (error.status === 403 && context === "library") {
    return "Spotify ограничил доступ. Проверьте Premium у владельца Development Mode и allowlist; треки доступны для своих плейлистов или плейлистов, где вы соавтор.";
  }
  if (error.status === 404 && context === "playback") {
    return "Активное устройство Spotify не найдено. Откройте приложение Spotify или дождитесь готовности встроенного плеера.";
  }
  if (error.status === 429) {
    return "Spotify ограничил частоту запросов. Повторите позже" + (error.retryAfter ? " (через " + error.retryAfter + " с)." : ".");
  }
  return error.message;
}

function entityId(entity: { id?: string; uri?: string; external_urls?: { spotify?: string } } | undefined, type: "artist" | "album") {
  if (entity?.id) return entity.id;
  const uri = entity?.uri?.split(":");
  if (uri?.[0] === "spotify" && uri[1] === type && uri[2]) return uri[2];
  return entity?.external_urls?.spotify?.match(new RegExp(`^https://open\\.spotify\\.com/(?:intl-[^/]+/)?${type}/([a-zA-Z0-9]+)`))?.[1];
}

function mapTrack(track: SpotifyTrackResponse): Track {
  const artists = (track.artists ?? []).filter(artist => artist.name);
  return {
    id: "spotify:" + track.id,
    source: "spotify",
    nativeId: track.id,
    uri: track.uri,
    title: track.name,
    artists: artists.map(artist => artist.name),
    album: track.album?.name ?? "",
    durationMs: track.duration_ms ?? 0,
    artworkUrl: track.album?.images?.[0]?.url,
    artistUrls: artists.map(artist => artist.external_urls?.spotify ?? ""),
    artistIds: artists.map(artist => entityId(artist, "artist") ?? ""),
    albumUrl: track.album?.external_urls?.spotify,
    albumId: entityId(track.album, "album"),
    isrc: track.external_ids?.isrc,
    externalUrl: track.external_urls?.spotify,
    availability: track.id ? "available" : "unavailable",
  };
}

function mapPlaylist(playlist: SpotifyPlaylistResponse, userId: string): Playlist {
  const ownerId = playlist.owner?.id ?? undefined;
  const collaborative = Boolean(playlist.collaborative);
  return {
    id: "spotify:playlist:" + playlist.id,
    source: "spotify",
    nativeId: playlist.id,
    name: playlist.name,
    ownerName: playlist.owner?.display_name || playlist.owner?.id || "Spotify",
    description: playlist.description ?? "",
    trackIds: [],
    artworkUrl: playlist.images?.[0]?.url,
    externalUrl: playlist.external_urls?.spotify,
    isPrivate: playlist.public === false,
    ownerId,
    collaborative,
    // если профиль не удалось загрузить, не блокируем: Spotify сам вернёт точную причину
    canEdit: userId ? ownerId === userId || collaborative : true,
    capabilities: connectedCapabilities,
  };
}

function bestImage(images?: SpotifyImage[]): string | undefined {
  return images?.[0]?.url;
}

function mapArtistSummary(artist: SpotifyArtist): ArtistSummary {
  return {
    id: artist.id ?? "",
    source: "spotify",
    name: artist.name,
    imageUrl: bestImage(artist.images),
    genres: artist.genres ?? [],
  };
}

function mapAlbumSummary(album: SpotifyAlbumResponse): AlbumSummary {
  return {
    id: album.id,
    source: "spotify",
    name: album.name,
    artistNames: album.artists?.map((artist) => artist.name).filter(Boolean) ?? [],
    artworkUrl: bestImage(album.images),
    releaseYear: (album.release_date ?? "").slice(0, 4),
    albumType: album.album_type ?? "album",
    totalTracks: album.total_tracks ?? 0,
  };
}

function likedSongsPlaylist(): Playlist {
  return {
    id: SPOTIFY_LIKED_PLAYLIST_ID,
    source: "spotify",
    nativeId: "liked-songs",
    name: "Любимые песни",
    ownerName: "Spotify",
    description: "Сохранённые в Spotify треки",
    trackIds: [],
    artworkUrl: undefined,
    externalUrl: "https://open.spotify.com/collection/tracks",
    isPrivate: true,
    capabilities: connectedCapabilities,
  };
}

export class SpotifyAdapter implements ProviderPlaybackTransport {
  private snapshot: SpotifyAdapterSnapshot = initialSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly trackRequests = new Map<string, Promise<Track[]>>();
  private readonly artistCache = new Map<string, Promise<ArtistPage>>();
  private readonly albumCache = new Map<string, Promise<AlbumPage>>();
  private userId = "";
  private clientId = "";
  private accessToken = "";
  private accessExpiresAt = 0;
  private tokenRequest: Promise<string> | null = null;
  private restoreRequest: Promise<void> | null = null;
  private sdkRequest: Promise<void> | null = null;
  private sdk: SpotifyPlayerSdk | null = null;
  private sdkDeviceId: string | null = null;
  private currentTrack: Track | null = null;
  private playbackStatus: TransportSnapshot["status"] = "idle";
  private playbackPositionMs = 0;
  private playbackDurationMs = 0;
  private lastProgressAt = performance.now();
  private pendingVolumeTimer: number | null = null;
  private pendingVolumeResolve: (() => void) | null = null;
  private pendingVolumeReject: ((reason: unknown) => void) | null = null;

  getStoreSnapshot = (): SpotifyAdapterSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  async restoreSession(clientId: string): Promise<void> {
    if (!clientId.trim()) return;
    if (this.restoreRequest) return this.restoreRequest;
    this.restoreRequest = this.restore(clientId.trim()).finally(() => {
      this.restoreRequest = null;
    });
    return this.restoreRequest;
  }

  async connect(clientIdValue: string): Promise<void> {
    const clientId = clientIdValue.trim();
    this.validateClientId(clientId);
    this.clientId = clientId;
    this.patch({ authorizing: true, error: "", connection: { ...initialConnection, summary: "Ожидаю разрешение Spotify в системном браузере…" } });

    try {
      const { verifier, challenge, state } = await createPkcePair();
      const code = await this.requestAuthorization(clientId, challenge, state);
      const tokens = await this.exchangeAuthorizationCode(clientId, code, verifier);
      await this.acceptTokenResponse(tokens);
      await this.finishConnection();
    } catch (error) {
      const message = errorText(error);
      this.patch({
        authorizing: false,
        error: message,
        connection: { ...initialConnection, status: "error", lastError: message, summary: message },
      });
      throw error;
    }
  }

  async reauthorizeScopes(): Promise<void> {
    if (!this.clientId) throw new Error("Сначала подключите Spotify с Client ID.");
    this.patch({ authorizing: true, error: "", sdkMessage: "Запрашиваю актуальные разрешения Spotify…" });
    try {
      const { verifier, challenge, state } = await createPkcePair();
      const code = await this.requestAuthorization(this.clientId, challenge, state, true);
      const tokens = await this.exchangeAuthorizationCode(this.clientId, code, verifier);
      const granted = tokens.scope ? new Set(tokens.scope.split(/\s+/)) : null;
      const missing = granted ? REQUIRED_OAUTH_SCOPES.filter((scope) => !granted.has(scope)) : [];
      if (missing.length > 0) {
        throw new Error(`Spotify не выдал разрешения: ${missing.join(", ")}. Повторите авторизацию и подтвердите все пункты.`);
      }
      if (!tokens.refresh_token) {
        throw new Error("Spotify не вернул новый refresh token. Старая сессия сохранена; повторите обновление разрешений.");
      }

      await this.acceptTokenResponse(tokens);
      this.sdk?.disconnect();
      this.sdk = null;
      this.sdkDeviceId = null;
      this.sdkRequest = null;
      this.patch({ authorizing: false, error: "", scopeIssue: false, sdkStatus: "idle", sdkMessage: "Разрешения обновлены · перезапускаю Web Playback SDK…" });
      await this.initializeSdk();
      await Promise.allSettled([this.refreshDevices(), this.loadPlaylists()]);
    } catch (error) {
      const message = errorText(error);
      this.patch({ authorizing: false, error: message, sdkStatus: "error", sdkMessage: message });
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    if (this.clientId) {
      await invoke("spotify_delete_refresh_token", { clientId: this.clientId });
    }
    this.sdk?.disconnect();
    this.sdk = null;
    this.sdkDeviceId = null;
    this.accessToken = "";
    this.accessExpiresAt = 0;
    this.userId = "";
    this.artistCache.clear();
    this.albumCache.clear();
    this.currentTrack = null;
    this.playbackStatus = "idle";
    this.playbackPositionMs = 0;
    this.playbackDurationMs = 0;
    this.patch({ ...initialSnapshot, connection: initialConnection });
  }

  async reloadPlaylists(): Promise<void> {
    await this.loadPlaylists();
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
    const likedSongs = playlist.id === SPOTIFY_LIKED_PLAYLIST_ID;
    try {
      const tracks: Track[] = [];
      let playlistPosition = 0;
      let next: string | null = likedSongs
        ? `${API_ROOT}/me/tracks?limit=50`
        : `${API_ROOT}/playlists/${encodeURIComponent(playlist.nativeId)}/items?limit=50`;
      while (next) {
        const page: SpotifyPage<SpotifyPlaylistItem> = await this.api<SpotifyPage<SpotifyPlaylistItem>>(next);
        for (const entry of page.items ?? []) {
          const item = entry.item ?? entry.track;
          if (item?.id && item.uri?.startsWith("spotify:track:")) tracks.push({ ...mapTrack(item), playlistPosition });
          playlistPosition += 1;
        }
        next = page.next;
      }
      const tracksByPlaylist = { ...this.snapshot.tracksByPlaylist, [playlist.id]: tracks };
      const playlists = this.snapshot.playlists.map((item) => item.id === playlist.id
        ? { ...item, trackIds: tracks.map((track) => track.id) }
        : item);
      this.patch({ tracksByPlaylist, playlists, loadingPlaylistId: null });
      return tracks;
    } catch (error) {
      const apiError = error instanceof SpotifyApiError ? error : null;
      const message = likedSongs && apiError?.status === 403 && !apiError.scopeProblem
        ? `Spotify (403) не отдал «Любимые песни»: ${trimReason(apiError.rawMessage)}. Если это про scope — нажмите «↻ разрешения Spotify» и подтвердите user-library-read.`
        : errorText(error);
      this.patch({ loadingPlaylistId: null, error: message });
      throw new Error(message);
    }
  }

  // ---------- страницы артиста / альбома и глобальный поиск (всё внутри приложения) ----------

  async resolveTrackEntity(track: Track, type: "artist" | "album", index = 0): Promise<string> {
    const read = (item: Track) => type === "artist" ? item.artistIds?.[index] : item.albumId;
    const known = read(track);
    if (known) return known;
    const full = await this.api<SpotifyTrackResponse>(`${API_ROOT}/tracks/${encodeURIComponent(track.nativeId)}`, {}, "library");
    const id = read(mapTrack(full));
    if (!id) throw new Error(`Spotify не указал ${type === "artist" ? "артиста" : "альбом"} для этой записи.`);
    return id;
  }

  async getArtistArtwork(id: string): Promise<string | undefined> {
    const artist = await this.api<SpotifyArtist>(`${API_ROOT}/artists/${encodeURIComponent(id)}`, {}, "library");
    return artist.images?.[0]?.url;
  }

  getArtistPage(id: string): Promise<ArtistPage> {
    const cached = this.artistCache.get(id);
    if (cached) return cached;
    const request = this.fetchArtistPage(id).catch((error: unknown) => {
      this.artistCache.delete(id);
      throw error;
    });
    this.artistCache.set(id, request);
    return request;
  }

  getAlbumPage(id: string): Promise<AlbumPage> {
    const cached = this.albumCache.get(id);
    if (cached) return cached;
    const request = this.fetchAlbumPage(id).catch((error: unknown) => {
      this.albumCache.delete(id);
      throw error;
    });
    this.albumCache.set(id, request);
    return request;
  }

  /** GET /v1/search?type=track,artist,album. С Feb 2026 limit ≤ 10: «ещё» работает через offset (только треки). */
  async search(query: string, offset = 0): Promise<SearchResults> {
    const q = query.trim();
    if (!q) throw new Error("Введите запрос для поиска.");
    const type = offset > 0 ? "track" : "track,artist,album";
    const response = await this.api<SpotifySearchResponse>(
      `${API_ROOT}/search?q=${encodeURIComponent(q)}&type=${encodeURIComponent(type)}&limit=10&offset=${offset}`,
      {},
      "library",
    );
    const trackItems = (response?.tracks?.items ?? []).filter((item): item is SpotifyTrackResponse => Boolean(item?.id && item.uri));
    const artists = (response?.artists?.items ?? [])
      .filter((item): item is SpotifyArtist => Boolean(item?.id))
      .map(mapArtistSummary);
    const albums = (response?.albums?.items ?? [])
      .filter((item): item is SpotifyAlbumResponse => Boolean(item?.id))
      .map(mapAlbumSummary);
    return {
      query: q,
      tracks: trackItems.map((item) => mapTrack(item)),
      artists,
      albums,
      moreTracks: Boolean(response?.tracks?.next),
      nextTrackOffset: offset + (response?.tracks?.items?.length ?? 0),
    };
  }

  private async fetchArtistPage(id: string): Promise<ArtistPage> {
    const encoded = encodeURIComponent(id);
    const [artistResult, topResult, albumsResult] = await Promise.allSettled([
      this.api<SpotifyArtist>(`${API_ROOT}/artists/${encoded}`, {}, "library"),
      this.api<{ tracks?: SpotifyTrackResponse[] }>(`${API_ROOT}/artists/${encoded}/top-tracks`, {}, "library"),
      this.fetchArtistAlbums(id),
    ]);
    if (artistResult.status === "rejected") throw artistResult.reason;
    const artist = mapArtistSummary({ ...artistResult.value, id });

    let topTracks: Track[] = [];
    let topTracksNote: string | undefined;
    if (topResult.status === "fulfilled") {
      topTracks = (topResult.value?.tracks ?? []).filter((item) => item?.id && item.uri).map((item) => mapTrack(item));
    }
    if (topTracks.length === 0) {
      // GET /artists/{id}/top-tracks убран из Development Mode (миграция Feb 2026): берём лучшие совпадения поиска.
      const reason = topResult.status === "rejected" ? errorText(topResult.reason) : "пустой ответ";
      try {
        topTracks = await this.searchArtistTracks(artist);
        topTracksNote = topTracks.length > 0
          ? "/top-tracks недоступен в Development Mode — показаны треки артиста из поиска Spotify."
          : `Топ-треки недоступны (${reason}).`;
      } catch (error) {
        topTracksNote = `Топ-треки недоступны (${reason}; поиск: ${errorText(error)}).`;
      }
    }

    return {
      artist,
      topTracks,
      topTracksNote,
      albums: albumsResult.status === "fulfilled" ? albumsResult.value : [],
      albumsNote: albumsResult.status === "rejected" ? `Альбомы не загрузились: ${errorText(albumsResult.reason)}` : undefined,
    };
  }

  private async searchArtistTracks(artist: ArtistSummary): Promise<Track[]> {
    const query = `artist:"${artist.name.replace(/"/g, "")}"`;
    const response = await this.api<SpotifySearchResponse>(
      `${API_ROOT}/search?q=${encodeURIComponent(query)}&type=track&limit=10`,
      {},
      "library",
    );
    return (response?.tracks?.items ?? [])
      .filter((item): item is SpotifyTrackResponse => Boolean(item?.id && item.uri))
      .filter((item) => item.artists?.some((entry) => entry.id === artist.id))
      .map((item) => mapTrack(item));
  }

  private async fetchArtistAlbums(id: string): Promise<AlbumSummary[]> {
    const albums: AlbumSummary[] = [];
    let next: string | null = `${API_ROOT}/artists/${encodeURIComponent(id)}/albums?limit=10`;
    while (next) {
      const response: SpotifyPage<SpotifyAlbumResponse> = await this.api<SpotifyPage<SpotifyAlbumResponse>>(next, {}, "library");
      albums.push(...(response.items ?? []).filter((item) => item?.id).map(mapAlbumSummary));
      next = response.next;
    }
    return [...new Map(albums.map(album => [album.id, album])).values()];
  }

  private async fetchAlbumPage(id: string): Promise<AlbumPage> {
    const album = await this.api<SpotifyAlbumResponse>(`${API_ROOT}/albums/${encodeURIComponent(id)}`, {}, "library");
    const items: SpotifyTrackResponse[] = [...(album.tracks?.items ?? [])];
    let next = album.tracks?.next ?? null;
    while (next) {
      const response: SpotifyPage<SpotifyTrackResponse> = await this.api<SpotifyPage<SpotifyTrackResponse>>(next, {}, "library");
      items.push(...(response.items ?? []));
      next = response.next;
    }
    // у треков внутри альбома нет поля album — подставляем его, чтобы обложка/ссылки работали как везде
    const albumRef = { id: album.id, name: album.name, images: album.images, external_urls: album.external_urls };
    const tracks = items
      .filter((item) => item?.id && item.uri)
      .map((item, index) => ({ ...mapTrack({ ...item, type: item.type ?? "track", album: albumRef }), playlistPosition: index }));
    const summary = mapAlbumSummary(album);
    return {
      album: {
        ...summary,
        uri: album.uri,
        releaseDate: album.release_date ?? "",
        artists: (album.artists ?? []).map((artist) => ({ id: artist.id ?? "", name: artist.name })),
      },
      tracks,
    };
  }

  async refreshDevices(): Promise<void> {
    const response = await this.api<{ devices: SpotifyDevice[] }>(`${API_ROOT}/me/player/devices`);
    const devices = response?.devices ?? [];
    const externalActive = devices.find((device) => device.is_active);
    const sdkReady = Boolean(this.sdkDeviceId);
    this.patch({
      devices,
      connection: {
        ...this.snapshot.connection,
        summary: sdkReady
          ? "встроенный Spotify player готов · Premium"
          : externalActive
            ? "подключено · активное устройство: " + externalActive.name
            : "подключено · откройте Spotify на устройстве для Connect",
      },
    });
  }

  async syncPlayback(): Promise<void> {
    if (this.snapshot.connection.status !== "connected") return;
    if (this.sdk && this.sdkDeviceId) {
      const state = await this.sdk.getCurrentState().catch(() => null);
      if (state) {
        this.acceptSdkState(state);
        return;
      }
    }
    try {
      const state = await this.api<SpotifyPlaybackResponse>(`${API_ROOT}/me/player`);
      if (!state) {
        this.setPlayback({ status: "idle", positionMs: 0, durationMs: 0, track: null });
        return;
      }
      const track = state.item?.type === "track" ? mapTrack(state.item) : null;
      this.setPlayback({
        status: state.is_playing ? "playing" : "paused",
        positionMs: state.progress_ms ?? 0,
        durationMs: track?.durationMs ?? 0,
        track,
      });
      this.patch({
        shuffle: Boolean(state.shuffle_state),
        repeat: state.repeat_state ?? this.snapshot.repeat,
        devices: state.device ? [state.device, ...this.snapshot.devices.filter((item) => item.id !== state.device?.id)] : this.snapshot.devices,
      });
    } catch (error) {
      this.patch({ error: displayApiError(error, "playback") });
    }
  }

  async play(reference: PlaybackRef, context?: PlaybackContext): Promise<void> {
    const deviceId = await this.requireTargetDevice();
    await this.api<void>(`${API_ROOT}/me/player/play?device_id=${encodeURIComponent(deviceId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        context?.contextUri
          ? { context_uri: context.contextUri, offset: { position: context.offset }, position_ms: 0 }
          : context?.uris && context.uris.length > 0
            ? { uris: context.uris.slice(0, 100), offset: { position: context.offset }, position_ms: 0 }
            : { uris: [reference.uri] },
      ),
    }, "playback");
    const track = this.findTrack(reference.uri) ?? (this.currentTrack?.uri === reference.uri ? this.currentTrack : null);
    this.setPlayback({ status: "playing", positionMs: 0, durationMs: track?.durationMs ?? 0, track });
  }

  async saveTrackToLibrary(track: Track): Promise<void> {
    this.assertSpotifyTrack(track);
    try {
      await this.api<void>(`${API_ROOT}/me/library`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uris: [track.uri] }),
      }, "library");
      const tracksByPlaylist = { ...this.snapshot.tracksByPlaylist };
      delete tracksByPlaylist[SPOTIFY_LIKED_PLAYLIST_ID];
      this.patch({ tracksByPlaylist });
    } catch (error) {
      if (error instanceof SpotifyApiError && error.status === 403 && !error.scopeProblem) {
        throw new Error(`Spotify (403) не разрешил сохранить трек: ${trimReason(error.rawMessage)}. Проверьте user-library-modify («↻ разрешения Spotify»).`);
      }
      throw error;
    }
  }

  async appendTrack(track: Track) {
    await this.api<void>(`${API_ROOT}/me/player/queue?uri=${encodeURIComponent(track.uri)}`, { method: "POST" }, "playback");
  }

  async addTrackToPlaylist(track: Track, playlist: Playlist): Promise<void> {
    this.assertSpotifyTrack(track);
    if (playlist.source !== "spotify") throw new Error("Можно добавлять треки только в плейлист Spotify.");
    if (playlist.id === SPOTIFY_LIKED_PLAYLIST_ID) {
      await this.saveTrackToLibrary(track);
      return;
    }
    try {
      await this.api<void>(`${API_ROOT}/playlists/${encodeURIComponent(playlist.nativeId)}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uris: [track.uri] }),
      }, "library");
      const tracksByPlaylist = { ...this.snapshot.tracksByPlaylist };
      delete tracksByPlaylist[playlist.id];
      this.patch({ tracksByPlaylist });
    } catch (error) {
      if (error instanceof SpotifyApiError && !error.scopeProblem) {
        const name = `«${playlist.name}»`;
        if (error.status === 403) {
          throw new Error(`Spotify (403) не разрешил менять ${name}: ${trimReason(error.rawMessage)}. Плейлист должен быть вашим или collaborative, а токен — иметь playlist-modify-public/private.`);
        }
        if (error.status === 404) throw new Error(`Плейлист ${name} не найден или недоступен (404: ${trimReason(error.rawMessage)}).`);
        if (error.status === 400) throw new Error(`Spotify (400) отклонил добавление в ${name}: ${trimReason(error.rawMessage)}.`);
      }
      throw error;
    }
  }

  async pause(): Promise<void> {
    const deviceId = await this.requireTargetDevice();
    await this.api<void>(`${API_ROOT}/me/player/pause?device_id=${encodeURIComponent(deviceId)}`, { method: "PUT" }, "playback");
    this.setPlayback({ status: "paused", positionMs: this.getPositionMs(), durationMs: this.playbackDurationMs, track: this.currentTrack });
  }

  async resume(): Promise<void> {
    const deviceId = await this.requireTargetDevice();
    await this.api<void>(`${API_ROOT}/me/player/play?device_id=${encodeURIComponent(deviceId)}`, { method: "PUT" }, "playback");
    this.setPlayback({ status: "playing", positionMs: this.getPositionMs(), durationMs: this.playbackDurationMs, track: this.currentTrack });
  }

  async seek(positionMs: number): Promise<void> {
    const deviceId = await this.requireTargetDevice();
    await this.api<void>(`${API_ROOT}/me/player/seek?position_ms=${Math.round(positionMs)}&device_id=${encodeURIComponent(deviceId)}`, { method: "PUT" }, "playback");
    this.setPlayback({ status: this.playbackStatus, positionMs, durationMs: this.playbackDurationMs, track: this.currentTrack });
  }

  async previous(): Promise<void> {
    const deviceId = await this.requireTargetDevice();
    await this.api<void>(`${API_ROOT}/me/player/previous?device_id=${encodeURIComponent(deviceId)}`, { method: "POST" }, "playback");
  }

  async next(): Promise<void> {
    const deviceId = await this.requireTargetDevice();
    await this.api<void>(`${API_ROOT}/me/player/next?device_id=${encodeURIComponent(deviceId)}`, { method: "POST" }, "playback");
  }

  async setVolume(volume: number): Promise<void> {
    const normalized = Math.min(1, Math.max(0, volume));
    this.patch({ volume: normalized });
    if (this.sdk && this.sdkDeviceId) {
      this.cancelPendingVolume();
      await this.sdk.setVolume(normalized);
      return;
    }
    this.cancelPendingVolume();
    await new Promise<void>((resolve, reject) => {
      this.pendingVolumeResolve = resolve;
      this.pendingVolumeReject = reject;
      this.pendingVolumeTimer = window.setTimeout(() => {
        this.pendingVolumeTimer = null;
        const resolvePending = this.pendingVolumeResolve;
        const rejectPending = this.pendingVolumeReject;
        this.pendingVolumeResolve = null;
        this.pendingVolumeReject = null;
        void this.setConnectVolume(Math.round(normalized * 100)).then(
          () => resolvePending?.(),
          (error: unknown) => rejectPending?.(error),
        );
      }, 240);
    });
  }

  async setShuffle(enabled: boolean): Promise<void> {
    const deviceId = await this.requireTargetDevice();
    await this.api<void>(`${API_ROOT}/me/player/shuffle?state=${enabled}&device_id=${encodeURIComponent(deviceId)}`, { method: "PUT" }, "playback");
    this.patch({ shuffle: enabled });
  }

  async setRepeat(mode: "off" | "context" | "track"): Promise<void> {
    const deviceId = await this.requireTargetDevice();
    await this.api<void>(`${API_ROOT}/me/player/repeat?state=${mode}&device_id=${encodeURIComponent(deviceId)}`, { method: "PUT" }, "playback");
    this.patch({ repeat: mode });
  }

  getPositionMs(): number {
    if (this.playbackStatus !== "playing") return this.playbackPositionMs;
    return Math.min(this.playbackDurationMs, this.playbackPositionMs + Math.max(0, performance.now() - this.lastProgressAt));
  }

  getSnapshot(): TransportSnapshot {
    return {
      status: this.playbackStatus,
      positionMs: this.getPositionMs(),
      durationMs: this.playbackDurationMs,
      track: this.currentTrack,
      message: this.snapshot.error || undefined,
    };
  }

  private async restore(clientId: string): Promise<void> {
    this.validateClientId(clientId);
    this.clientId = clientId;
    try {
      const refreshToken = await invoke<string | null>("spotify_get_refresh_token", { clientId });
      if (!refreshToken) return;
      await this.refreshAccessToken(refreshToken);
      await this.finishConnection();
    } catch (error) {
      const message = errorText(error);
      this.patch({
        error: message,
        connection: { ...initialConnection, status: "error", lastError: message, summary: "Не удалось восстановить Spotify: " + message },
      });
    }
  }

  private async requestAuthorization(clientId: string, challenge: string, state: string, forceConsent = false): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let unlisten: UnlistenFn | undefined;
      let settled = false;
      const timer = window.setTimeout(() => finish(new Error("Spotify OAuth: время ожидания callback истекло.")), 180_000);
      const finish = (error?: Error, code?: string) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        unlisten?.();
        if (error) reject(error);
        else if (code) resolve(code);
        else reject(new Error("Spotify OAuth callback не вернул код авторизации."));
      };

      void listen<OAuthCallback>("spotify-auth-callback", (event) => {
        const payload = event.payload;
        if (payload.state !== state) return;
        if (payload.error) finish(new Error("Spotify OAuth: " + payload.error));
        else if (payload.code) finish(undefined, payload.code);
        else finish(new Error("Spotify вернул пустой callback."));
      }).then((stopListening) => {
        unlisten = stopListening;
        if (settled) {
          unlisten();
          return;
        }
        return invoke("spotify_begin_oauth", { clientId, codeChallenge: challenge, state, forceConsent });
      }).catch((error: unknown) => finish(new Error(errorText(error))));
    });
  }

  private async exchangeAuthorizationCode(clientId: string, code: string, verifier: string): Promise<SpotifyTokenResponse> {
    const body = new URLSearchParams({
      client_id: clientId,
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    });
    return this.fetchToken(body);
  }

  private async refreshAccessToken(refreshToken?: string): Promise<string> {
    if (this.tokenRequest) return this.tokenRequest;
    this.tokenRequest = (async () => {
      let currentRefresh = refreshToken;
      if (!currentRefresh) {
        currentRefresh = await invoke<string | null>("spotify_get_refresh_token", { clientId: this.clientId }) ?? undefined;
      }
      if (!currentRefresh) throw new Error("В Credential Manager нет refresh token. Подключите Spotify заново.");
      const body = new URLSearchParams({
        client_id: this.clientId,
        grant_type: "refresh_token",
        refresh_token: currentRefresh,
      });
      const tokens = await this.fetchToken(body);
      // Refresh tokens retain the original grant; only the authorization flow can add scopes.
      await this.acceptTokenResponse(tokens);
      return this.accessToken;
    })().finally(() => {
      this.tokenRequest = null;
    });
    return this.tokenRequest;
  }

  private async fetchToken(body: URLSearchParams): Promise<SpotifyTokenResponse> {
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    const payload = await response.json().catch(() => ({})) as SpotifyTokenResponse & { error?: string; error_description?: string };
    if (!response.ok || !payload.access_token) {
      throw new Error("Spotify token exchange: " + (payload.error_description || payload.error || response.statusText));
    }
    return payload;
  }

  private async acceptTokenResponse(tokens: SpotifyTokenResponse): Promise<void> {
    this.accessToken = tokens.access_token;
    this.accessExpiresAt = Date.now() + Math.max(1, tokens.expires_in - 45) * 1000;
    if (tokens.scope) {
      const granted = tokens.scope.split(/\s+/).filter(Boolean);
      this.patch({ grantedScopes: granted, missingScopes: REQUIRED_OAUTH_SCOPES.filter((scope) => !granted.includes(scope)) });
    }
    if (tokens.refresh_token) {
      await invoke("spotify_store_refresh_token", { clientId: this.clientId, refreshToken: tokens.refresh_token });
    }
  }

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.accessExpiresAt) return this.accessToken;
    return this.refreshAccessToken();
  }

  private async finishConnection(): Promise<void> {
    this.patch({
      authorizing: false,
      error: "",
      connection: {
        providerId: "spotify",
        status: "connected",
        accountLabel: "Spotify",
        summary: "подключено · проверяю библиотеку и устройства",
        capabilities: connectedCapabilities,
      },
    });
    await this.loadProfile();
    await Promise.allSettled([this.loadPlaylists(), this.refreshDevices()]);
    void this.initializeSdk().catch((error: unknown) => {
      const message = errorText(error);
      this.patch({ sdkStatus: "error", sdkMessage: message });
    });
  }

  private async loadProfile(): Promise<void> {
    try {
      const me = await this.api<{ id?: string; display_name?: string | null }>(`${API_ROOT}/me`);
      this.userId = me?.id ?? "";
      const label = me?.display_name || me?.id || "Spotify";
      this.patch({ connection: { ...this.snapshot.connection, accountLabel: label } });
    } catch {
      this.userId = "";
    }
  }

  private async loadPlaylists(): Promise<void> {
    this.patch({ loadingPlaylists: true, error: "" });
    try {
      const playlists: Playlist[] = [];
      let next: string | null = `${API_ROOT}/me/playlists?limit=50`;
      while (next) {
        const page: SpotifyPage<SpotifyPlaylistResponse> = await this.api<SpotifyPage<SpotifyPlaylistResponse>>(next, {}, "library");
        playlists.push(...(page.items ?? []).filter(item => item?.id).map((item) => mapPlaylist(item, this.userId)));
        next = page.next;
        this.patch({ playlists: [likedSongsPlaylist(), ...playlists] });
      }
      const library = [likedSongsPlaylist(), ...playlists];
      this.patch({ playlists: library, tracksByPlaylist: {}, loadingPlaylists: false });
      if (playlists.length === 0) this.patch({ connection: { ...this.snapshot.connection, summary: "подключено · своих плейлистов не найдено" } });
    } catch (error) {
      const message = displayApiError(error, "library");
      this.patch({ loadingPlaylists: false, error: message, connection: { ...this.snapshot.connection, lastError: message, summary: message } });
    }
  }

  private async initializeSdk(): Promise<void> {
    if (this.sdkRequest) return this.sdkRequest;
    this.sdkRequest = (async () => {
      this.patch({ sdkStatus: "loading", sdkMessage: "Загружаю Spotify Web Playback SDK…" });
      await this.loadSdkScript();
      const Player = window.Spotify?.Player;
      if (!Player) throw new Error("Spotify SDK не появился в WebView2.");
      const player = new Player({
        name: "Music Aggregator · WebView2",
        volume: this.snapshot.volume,
        getOAuthToken: (callback) => {
          void this.getAccessToken().then(callback).catch((error: unknown) => {
            this.patch({ sdkStatus: "error", sdkMessage: errorText(error) });
          });
        },
      });
      this.sdk = player;
      player.addListener("ready", (payload) => {
        const deviceId = payload && "device_id" in payload ? String(payload.device_id) : "";
        this.sdkDeviceId = deviceId || null;
        this.patch({ sdkStatus: "ready", sdkMessage: "Web Playback SDK готов · Spotify Connect" });
        void this.refreshDevices().catch(() => undefined);
      });
      player.addListener("not_ready", () => {
        this.sdkDeviceId = null;
        this.patch({ sdkStatus: "not-ready", sdkMessage: "Встроенное устройство Spotify не готово" });
      });
      player.addListener("initialization_error", (payload) => {
        const message = payload && "message" in payload ? String(payload.message) : "WebView2 не поддержал DRM/EME.";
        this.patch({ sdkStatus: "error", sdkMessage: "SDK: " + message });
      });
      player.addListener("authentication_error", (payload) => {
        const message = payload && "message" in payload ? String(payload.message) : "Spotify не принял токен.";
        const detail = /invalid token scopes/i.test(message)
          ? "Токен Spotify выдан без нужных scopes. Нажмите «обновить разрешения Spotify» в панели источника."
          : "SDK auth: " + message;
        this.patch({ sdkStatus: "error", sdkMessage: detail });
      });
      player.addListener("account_error", (payload) => {
        const message = payload && "message" in payload ? String(payload.message) : "Требуется Spotify Premium.";
        this.patch({ sdkStatus: "error", sdkMessage: "SDK account: " + message });
      });
      player.addListener("playback_error", (payload) => {
        const message = payload && "message" in payload ? String(payload.message) : "Spotify не смог декодировать аудио.";
        this.patch({ error: "Spotify playback: " + message });
      });
      player.addListener("player_state_changed", (payload) => {
        this.acceptSdkState(payload && "track_window" in payload ? payload as SpotifyPlayerSdkState : null);
      });
      const connected = await player.connect();
      if (!connected) throw new Error("Spotify Web Playback SDK не подключился. Проверьте WebView2/DRM или используйте активное устройство Spotify Connect.");
    })().finally(() => {
      this.sdkRequest = null;
    });
    return this.sdkRequest;
  }

  private loadSdkScript(): Promise<void> {
    if (window.Spotify?.Player) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeout = window.setTimeout(() => finish(new Error("Spotify SDK не загрузился. Проверьте доступ к sdk.scdn.co.")), 20_000);
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };
      window.onSpotifyWebPlaybackSDKReady = () => finish();
      let script = document.querySelector<HTMLScriptElement>('script[data-spotify-web-playback-sdk="true"]');
      if (!script) {
        script = document.createElement("script");
        script.src = "https://sdk.scdn.co/spotify-player.js";
        script.async = true;
        script.dataset.spotifyWebPlaybackSdk = "true";
        script.onerror = () => finish(new Error("Не удалось загрузить Spotify Web Playback SDK."));
        document.head.appendChild(script);
      } else {
        script.addEventListener("error", () => finish(new Error("Не удалось загрузить Spotify Web Playback SDK.")), { once: true });
      }
    });
  }

  private acceptSdkState(state: SpotifyPlayerSdkState | null): void {
    if (!state) {
      this.setPlayback({ status: "idle", positionMs: 0, durationMs: 0, track: null });
      return;
    }
    const track = state.track_window?.current_track ? mapTrack(state.track_window.current_track) : null;
    this.setPlayback({
      status: state.paused ? "paused" : "playing",
      positionMs: state.position,
      durationMs: state.duration,
      track,
    });
  }

  private setPlayback(state: { status: TransportSnapshot["status"]; positionMs: number; durationMs: number; track: Track | null }): void {
    this.playbackStatus = state.status;
    this.playbackPositionMs = Math.max(0, state.positionMs);
    this.playbackDurationMs = Math.max(0, state.durationMs);
    this.currentTrack = state.track;
    this.lastProgressAt = performance.now();
    if (this.snapshot.error) this.snapshot = { ...this.snapshot, error: "" };
    for (const listener of this.listeners) listener();
  }

  private async requireTargetDevice(): Promise<string> {
    const token = await this.getAccessToken();
    void token;
    if (this.sdkDeviceId) return this.sdkDeviceId;
    const activeDevice = this.snapshot.devices.find((device) => device.is_active && device.id);
    if (activeDevice?.id) return activeDevice.id;
    await this.refreshDevices();
    const refreshed = this.snapshot.devices.find((device) => device.is_active && device.id);
    if (refreshed?.id) return refreshed.id;
    throw new SpotifyApiError("Не найдено активное устройство. Откройте Spotify на ПК/телефоне или дождитесь готовности встроенного Spotify SDK.", 404);
  }

  private async setConnectVolume(percent: number): Promise<void> {
    const deviceId = await this.requireTargetDevice();
    await this.api<void>(`${API_ROOT}/me/player/volume?volume_percent=${percent}&device_id=${encodeURIComponent(deviceId)}`, { method: "PUT" }, "playback");
  }

  private cancelPendingVolume(): void {
    if (this.pendingVolumeTimer !== null) window.clearTimeout(this.pendingVolumeTimer);
    this.pendingVolumeTimer = null;
    const resolvePending = this.pendingVolumeResolve;
    this.pendingVolumeResolve = null;
    this.pendingVolumeReject = null;
    resolvePending?.();
  }

  private findTrack(uri: string): Track | null {
    for (const tracks of Object.values(this.snapshot.tracksByPlaylist)) {
      const track = tracks.find((item) => item.uri === uri);
      if (track) return track;
    }
    return null;
  }

  private assertSpotifyTrack(track: Track): void {
    if (track.source !== "spotify" || !track.nativeId || !track.uri.startsWith("spotify:track:")) {
      throw new Error("Эта операция доступна только для трека Spotify.");
    }
  }

  private async api<T>(url: string, init: RequestInit = {}, context: "generic" | "library" | "playback" = "generic", retry401 = true): Promise<T> {
    const token = await this.getAccessToken();
    const headers = new Headers(init.headers);
    headers.set("Authorization", "Bearer " + token);
    const response = await fetch(url, { ...init, headers });
    if (response.status === 401 && retry401) {
      this.accessExpiresAt = 0;
      await this.refreshAccessToken();
      return this.api<T>(url, init, context, false);
    }
    if (response.status === 204) return undefined as T;
    const payload = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    if (!response.ok) {
      const rawMessage = payload?.error?.message || response.statusText || "Запрос Spotify завершился ошибкой.";
      const retryAfter = response.headers.get("Retry-After");
      const scopeProblem = response.status === 403 && /scope/i.test(rawMessage);
      const apiError = new SpotifyApiError(rawMessage, response.status, retryAfter, rawMessage, scopeProblem);
      if (scopeProblem && !this.snapshot.scopeIssue) this.patch({ scopeIssue: true });
      throw new SpotifyApiError(displayApiError(apiError, context), response.status, retryAfter, rawMessage, scopeProblem);
    }
    return payload as T;
  }

  private validateClientId(clientId: string): void {
    if (!/^[A-Za-z0-9_-]{10,128}$/.test(clientId)) {
      throw new Error("Введите корректный Spotify Client ID из Spotify Developer Dashboard.");
    }
  }

  private patch(patch: Partial<SpotifyAdapterSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }
}

export const spotifyAdapter = new SpotifyAdapter();
