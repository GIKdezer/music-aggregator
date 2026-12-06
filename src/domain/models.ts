export type ProviderId = "spotify" | "yandex" | "vk" | "youtube-music" | "apple-music";

export type ConnectionStatus =
  | "connected"
  | "limited"
  | "disconnected"
  | "error";

export type TrackAvailability =
  | "available"
  | "metadata-only"
  | "unavailable";

export interface ProviderCapabilities {
  canListPlaylists: boolean;
  canLoadTracks: boolean;
  canPlay: boolean;
  canPause: boolean;
  canSeek: boolean;
  canControlExternalPlayer: boolean;
}

export interface Track {
  id: string;
  source: ProviderId;
  nativeId: string;
  uri: string;
  title: string;
  artists: string[];
  album: string;
  durationMs: number;
  artworkUrl?: string;
  artistUrls?: string[];
  artistIds?: string[];
  artistArtworkUrl?: string;
  clipIds?: string[];
  albumUrl?: string;
  albumId?: string;
  playlistPosition?: number;
  isrc?: string;
  externalUrl?: string;
  availability: TrackAvailability;
}

export interface Playlist {
  id: string;
  source: ProviderId;
  nativeId: string;
  name: string;
  ownerName: string;
  description: string;
  trackIds: string[];
  artworkUrl?: string;
  externalUrl?: string;
  isPrivate?: boolean;
  ownerId?: string;
  collaborative?: boolean;
  /** true, если плейлистом владеет пользователь или он collaborative (можно добавлять треки) */
  canEdit?: boolean;
  capabilities: ProviderCapabilities;
}

export interface ProviderConnection {
  providerId: ProviderId;
  status: ConnectionStatus;
  accountLabel: string;
  summary: string;
  capabilities: ProviderCapabilities;
  lastError?: string;
}

export interface PlaybackRef {
  source: ProviderId;
  nativeTrackId: string;
  uri: string;
}

export interface PlaybackContext {
  /** spotify:playlist:… / spotify:album:… — очередь ведёт сам Spotify */
  contextUri?: string;
  /** явный список треков (Любимые песни, топ-треки, результаты поиска) — вместо contextUri */
  uris?: string[];
  /** Метаданные очереди для встроенного видеоплеера. */
  videoTracks?: Track[];
  offset: number;
}

export interface ArtistSummary {
  id: string;
  source: ProviderId;
  name: string;
  imageUrl?: string;
  genres: string[];
}

export interface AlbumSummary {
  id: string;
  source: ProviderId;
  name: string;
  artistNames: string[];
  artworkUrl?: string;
  releaseYear: string;
  albumType: string;
  totalTracks: number;
}

export interface ArtistPage {
  artist: ArtistSummary;
  topTracks: Track[];
  /** пояснение, если топ-треки получены обходным путём или недоступны */
  topTracksNote?: string;
  albums: AlbumSummary[];
  albumsNote?: string;
}

export interface AlbumPage {
  album: AlbumSummary & { uri: string; releaseDate: string; artists: Array<{ id: string; name: string }> };
  tracks: Track[];
}

export interface SearchResults {
  query: string;
  tracks: Track[];
  artists: ArtistSummary[];
  albums: AlbumSummary[];
  /** есть ли ещё треки (для кнопки «ещё») */
  moreTracks: boolean;
  nextTrackOffset: number;
}

export interface PlaybackState {
  status: "idle" | "playing" | "paused" | "error";
  track: PlaybackRef | null;
  progressMs: number;
  durationMs: number;
  message: string;
}

export const PROVIDER_BADGES: Record<ProviderId, string> = {
  spotify: "[SP]",
  yandex: "[YM]",
  vk: "[VK]",
  "youtube-music": "[YT]",
  "apple-music": "[AM]",
};

export const PROVIDER_NAMES: Record<ProviderId, string> = {
  spotify: "Spotify",
  yandex: "Яндекс Музыка",
  vk: "ВКонтакте",
  "youtube-music": "YouTube Music",
  "apple-music": "Apple Music",
};

