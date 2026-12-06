import { invoke } from "@tauri-apps/api/core";
import type { Playlist, ProviderCapabilities, ProviderConnection, SearchResults, Track } from "../../domain/models";

interface Snippet {
  title?: string;
  description?: string;
  channelTitle?: string;
  videoOwnerChannelTitle?: string;
  resourceId?: { videoId?: string };
  thumbnails?: { medium?: { url?: string }; default?: { url?: string } };
}

interface YouTubeAccount { label: string; warning?: string }

const libraryCapabilities: ProviderCapabilities = {
  canListPlaylists: true, canLoadTracks: true, canPlay: true, canPause: true,
  canSeek: true, canControlExternalPlayer: false,
};

const initial = {
  account: null as YouTubeAccount | null,
  authorizing: false,
  loadingPlaylists: false,
  loadingPlaylistId: null as string | null,
  error: "",
  playlists: [] as Playlist[],
  tracksByPlaylist: {} as Record<string, Track[]>,
};

// Просмотр доступного встроенного видео не требует токена Data API.
export const youtubePlaybackConnection: ProviderConnection = {
  providerId: "youtube-music", status: "connected", accountLabel: "YouTube",
  summary: "Встроенный плеер YouTube", capabilities: libraryCapabilities,
};

function mapVideo(videoId: string | undefined, snippet?: Snippet): Track[] {
  if (!videoId || !/^[\w-]{11}$/.test(videoId) || !snippet?.title) return [];
  const artist = snippet.videoOwnerChannelTitle ?? snippet.channelTitle;
  return [{
    id: `youtube:${videoId}`, nativeId: videoId, uri: `youtube:video:${videoId}`, source: "youtube-music",
    title: new DOMParser().parseFromString(snippet.title, "text/html").body.textContent ?? snippet.title,
    artists: artist ? [artist] : [],
    durationMs: 0, album: "",
    artworkUrl: snippet.thumbnails?.medium?.url ?? snippet.thumbnails?.default?.url,
    externalUrl: `https://music.youtube.com/watch?v=${videoId}`,
    availability: "available",
  }];
}

export async function searchYouTube(query: string): Promise<SearchResults> {
  const { items } = await invoke<{ items?: Array<{ id?: { videoId?: string }; snippet?: Snippet }> }>("youtube_search", { query });
  const tracks = (items ?? []).flatMap(({ id, snippet }) => mapVideo(id?.videoId, snippet));
  return { query, tracks, artists: [], albums: [], moreTracks: false, nextTrackOffset: 0 };
}

class YouTubeMusicAdapter {
  private snapshot = initial;
  private readonly listeners = new Set<() => void>();
  private readonly pending = new Map<string, Promise<Track[]>>();
  private session = 0;

  getStoreSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private patch(update: Partial<typeof initial>) {
    this.snapshot = { ...this.snapshot, ...update };
    for (const listener of this.listeners) listener();
  }

  private message(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }

  async restoreSession() {
    await this.initialize("youtube_account");
  }

  async connect(clientJson: string) {
    await this.initialize("youtube_connect", { clientJson });
  }

  private async initialize(command: "youtube_account" | "youtube_connect", args?: { clientJson: string }) {
    if (this.snapshot.authorizing) return;
    const session = ++this.session;
    this.pending.clear();
    this.patch({ ...initial, authorizing: true });
    try {
      const account = await invoke<YouTubeAccount | null>(command, args);
      if (!account || session !== this.session) return;
      this.patch({ account });
      await this.reloadPlaylists();
    } catch (error) {
      if (session === this.session) this.patch({ error: this.message(error) });
    } finally {
      if (session === this.session) this.patch({ authorizing: false });
    }
  }

  async disconnect() {
    await invoke("youtube_disconnect");
    this.session += 1;
    this.pending.clear();
    this.patch(initial);
  }

  async reloadPlaylists() {
    const account = this.snapshot.account;
    if (!account || this.snapshot.loadingPlaylists) return;
    const session = this.session;
    this.patch({ loadingPlaylists: true, error: "" });
    try {
      const items = await invoke<Array<{ id?: string; snippet?: Snippet }>>("youtube_library", { playlistId: null });
      if (session !== this.session) return;
      const playlists = items.flatMap<Playlist>(({ id, snippet }) => !id || !snippet?.title ? [] : [{
        id: `youtube:playlist:${id}`, nativeId: id, name: snippet.title, source: "youtube-music",
        description: snippet.description ?? "", trackIds: [], ownerName: snippet.channelTitle || account.label,
        artworkUrl: snippet.thumbnails?.medium?.url ?? snippet.thumbnails?.default?.url,
        externalUrl: `https://www.youtube.com/playlist?list=${encodeURIComponent(id)}`,
        canEdit: false, capabilities: libraryCapabilities,
      }]);
      this.patch({ playlists });
    } catch (error) {
      if (session === this.session) this.patch({ error: this.message(error) });
    } finally {
      if (session === this.session) this.patch({ loadingPlaylists: false });
    }
  }

  async loadTracks(playlist: Playlist): Promise<Track[]> {
    const existing = this.snapshot.tracksByPlaylist[playlist.id] ?? this.pending.get(playlist.id);
    if (existing) return existing;
    const session = this.session;
    this.patch({ loadingPlaylistId: playlist.id, error: "" });
    const request = invoke<Array<{ snippet?: Snippet }>>("youtube_library", { playlistId: playlist.nativeId })
      .then((items) => {
        const tracks = items.flatMap(({ snippet }) => mapVideo(snippet?.resourceId?.videoId, snippet));
        if (session === this.session) this.patch({ tracksByPlaylist: { ...this.snapshot.tracksByPlaylist, [playlist.id]: tracks } });
        return tracks;
      })
      .catch((error: unknown) => {
        if (session === this.session) this.patch({ error: this.message(error) });
        throw error;
      })
      .finally(() => {
        if (session !== this.session) return;
        this.pending.delete(playlist.id);
        if (this.snapshot.loadingPlaylistId === playlist.id) this.patch({ loadingPlaylistId: null });
      });
    this.pending.set(playlist.id, request);
    return request;
  }
}

export const youtubeMusicAdapter = new YouTubeMusicAdapter();
