import { invoke } from "@tauri-apps/api/core";
import type { PlaybackContext, PlaybackRef, Playlist, ProviderConnection, SearchResults, Track } from "../../domain/models";
import type { ProviderPlaybackTransport, TransportSnapshot } from "../../playback/PlaybackCoordinator";

export const VK_MUSIC_URL = "https://vk.com/music";
export const VK_BLOCKED_CLIENT_ID = "6121396";
export const VK_BLOCKED_APPLICATION_MESSAGE = "VK заблокировал это OAuth-приложение. Используйте Client ID своего активного приложения с доступом к аудио.";
const LIBRARY_ID = "vk:library";
const capabilities = {
  canListPlaylists: true, canLoadTracks: true, canPlay: true, canPause: true,
  canSeek: true, canControlExternalPlayer: false,
};
const disconnected: ProviderConnection = {
  providerId: "vk", status: "disconnected", accountLabel: "", summary: "Аккаунт VK не подключён.",
  capabilities: { ...capabilities, canListPlaylists: false, canLoadTracks: false, canPlay: false, canPause: false, canSeek: false },
};

interface Account { id: number; first_name?: string; last_name?: string }
interface AudioItem { id: number; owner_id: number; title: string; artist: string; duration: number; url?: string }
interface PlaylistItem { id: number; owner_id: number; title: string; description?: string; access_key?: string }
interface Page<T> { items: T[]; count: number }
type LibraryMethod = "audio.get" | "audio.getPlaylists";
interface VkTrack { track: Track; url?: string }
type Repeat = "off" | "context" | "track";
const initial = {
  connection: disconnected, playlists: [] as Playlist[], tracksByPlaylist: {} as Record<string, Track[]>,
  loadingPlaylistId: null as string | null, loadingPlaylists: false, authorizing: false, error: "", searchError: "",
  volume: 0.72, shuffle: false, repeat: "off" as Repeat,
};

function mapTrack(item: AudioItem): VkTrack {
  const nativeId = `${item.owner_id}_${item.id}`;
  const id = "vk:audio:" + nativeId;
  const url = item.url?.trim();
  const streamUrl = url && /^https?:\/\//i.test(url) && !url.includes("audio_api_unavailable") ? url : undefined;
  return {
    url: streamUrl,
    track: {
      id, nativeId, source: "vk", uri: id, title: item.title, artists: [item.artist], album: "",
      durationMs: item.duration * 1000, externalUrl: `https://vk.com/audio${nativeId}`,
      availability: streamUrl ? "available" : "metadata-only",
    },
  };
}

function vkError(error: unknown) {
  const raw = error instanceof Error ? error.message : String(error);
  return { limited: raw.startsWith("VK_AUDIO_LIMITED: "), message: raw.replace(/^VK_AUDIO_LIMITED: /, "") };
}

class VkAdapter implements ProviderPlaybackTransport {
  private snapshot = initial;
  private readonly listeners = new Set<() => void>();
  private readonly catalog = new Map<string, VkTrack>();
  private readonly searchCatalog = new Map<string, VkTrack>();
  private readonly playlistParams = new Map<string, { ownerId: number; playlistId?: number; accessKey?: string }>();
  private readonly pending = new Map<string, Promise<Track[]>>();
  private session = 0;
  private audio: HTMLAudioElement | null = null;
  private queue: VkTrack[] = [];
  private index = 0;
  private failed = false;

  getStoreSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private patch(update: Partial<typeof initial>) {
    this.snapshot = { ...this.snapshot, ...update };
    for (const listener of this.listeners) listener();
  }

  private reset() {
    this.session += 1;
    this.audio?.pause();
    this.audio?.removeAttribute("src");
    this.audio?.load();
    this.queue = [];
    this.failed = false;
    this.catalog.clear();
    this.searchCatalog.clear();
    this.playlistParams.clear();
    this.pending.clear();
    this.patch(initial);
  }

  async disconnect() {
    await invoke("vk_disconnect");
    this.reset();
  }

  async restoreSession() {
    await this.initialize("vk_restore");
  }

  async connect(input: string) {
    let token = input.trim();
    if (token.startsWith("{")) {
      let response: { error?: unknown; error_description?: unknown } | null = null;
      try { response = JSON.parse(token); } catch { /* The input may be an incomplete response. */ }
      if (response?.error_description === "application is blocked") throw new Error(VK_BLOCKED_APPLICATION_MESSAGE);
      throw new Error("Вставьте токен VK или адрес перенаправления после успешной авторизации.");
    }
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(token)) {
      let redirect: URL;
      try { redirect = new URL(token); } catch { throw new Error("Проверьте адрес перенаправления VK."); }
      const fragment = new URLSearchParams(redirect.hash.slice(1));
      const description = fragment.get("error_description") ?? redirect.searchParams.get("error_description");
      if (description === "application is blocked" || redirect.searchParams.get("client_id") === VK_BLOCKED_CLIENT_ID) {
        throw new Error(VK_BLOCKED_APPLICATION_MESSAGE);
      }
      if (fragment.has("error") || redirect.searchParams.has("error")) {
        throw new Error("VK отклонил авторизацию. Проверьте настройки своего OAuth-приложения.");
      }
      token = fragment.get("access_token") ?? redirect.searchParams.get("access_token") ?? "";
    }
    if (!token) throw new Error("Вставьте access_token или адрес перенаправления с токеном.");
    await this.initialize("vk_connect", { token });
  }

  private async initialize(command: "vk_connect" | "vk_restore", args?: { token: string }) {
    this.reset();
    const session = this.session;
    this.patch({ authorizing: true, loadingPlaylists: true });
    try {
      const account = await invoke<Account | null>(command, args);
      if (!account || session !== this.session) return;
      const accountLabel = [account.first_name, account.last_name].filter(Boolean).join(" ") || String(account.id);
      const connection = { ...disconnected, accountLabel };
      this.patch({ connection });
      const params = { ownerId: account.id };
      const [audio, lists] = await Promise.allSettled([
        this.pages<AudioItem>("audio.get", {}),
        this.pages<PlaylistItem>("audio.getPlaylists", params),
      ]);
      if (session !== this.session) return;
      const library = this.playlist(LIBRARY_ID, "library", "Мои аудиозаписи", accountLabel, VK_MUSIC_URL);
      const messages = [audio, lists].flatMap((result) => result.status === "rejected" ? [vkError(result.reason)] : []);
      const error = messages.map(({ message }) => message).join(" · ");
      const playlists = lists.status === "fulfilled" ? lists.value.map((item) => {
        const key = `${item.owner_id}_${item.id}`;
        const id = "vk:playlist:" + key;
        this.playlistParams.set(id, { ownerId: item.owner_id, playlistId: item.id, accessKey: item.access_key });
        return { ...this.playlist(id, key, item.title, accountLabel, `https://vk.com/music/playlist/${key}`), description: item.description ?? "" };
      }) : [];
      const audioLoaded = audio.status === "fulfilled";
      const tracks = audioLoaded ? this.remember(audio.value) : [];
      const status = audioLoaded || playlists.length > 0
        ? "connected"
        : messages.some(({ limited }) => limited) ? "limited" : "error";
      const summary = error || (tracks.length === 0 ? "VK сообщил, что в «Моих аудиозаписях» нет треков." : "VK подключён.");
      this.patch({
        connection: { ...connection, status, summary, capabilities: status === "connected" ? capabilities : disconnected.capabilities },
        playlists: [{ ...library, trackIds: tracks.map((track) => track.id) }, ...playlists],
        tracksByPlaylist: { [library.id]: tracks },
        error,
      });
    } catch (error) {
      if (session === this.session) this.handleError(error);
    } finally {
      if (session === this.session) this.patch({ authorizing: false, loadingPlaylists: false });
    }
  }

  private handleError(error: unknown, updateStatus = true): string {
    const { message, limited } = vkError(error);
    if (limited) {
      const accountLabel = this.snapshot.connection.accountLabel;
      this.reset();
      this.patch({ connection: { ...disconnected, accountLabel, status: "limited", summary: message }, error: message });
    } else if (updateStatus) {
      this.patch({ connection: { ...disconnected, status: "error", summary: message }, error: message });
    }
    return message;
  }

  private playlist(id: string, nativeId: string, name: string, ownerName: string, externalUrl: string): Playlist {
    return { id, nativeId, source: "vk", name, ownerName, externalUrl, capabilities, description: "", trackIds: [], canEdit: false };
  }

  private async pages<T>(method: LibraryMethod, params: { ownerId?: number; playlistId?: number; accessKey?: string }) {
    const items: T[] = [];
    const session = this.session;
    while (session === this.session) {
      const page = await invoke<Page<T>>("vk_audio", { method, ...params, offset: items.length });
      if (!Array.isArray(page?.items) || !Number.isSafeInteger(page.count) || page.count < 0) {
        throw new Error(`VK ${method}: API вернул неожиданный формат списка.`);
      }
      if (!page.items.length && items.length < page.count) {
        throw new Error(`VK ${method}: API сообщил о ${page.count} записях, но перестал возвращать элементы списка.`);
      }
      items.push(...page.items);
      if (!page.items.length || items.length >= page.count) break;
    }
    return items;
  }

  private remember(items: AudioItem[], catalog = this.catalog): Track[] {
    return items.map((item) => {
      const entry = mapTrack(item);
      catalog.delete(entry.track.uri);
      catalog.set(entry.track.uri, entry);
      return entry.track;
    });
  }

  async search(query: string): Promise<SearchResults> {
    const session = this.session;
    try {
      const result = await invoke<Page<AudioItem>>("vk_audio", { method: "audio.search", query });
      if (session !== this.session) throw new Error("Подключение VK изменилось.");
      if (this.snapshot.searchError) this.patch({ searchError: "" });
      const tracks = this.remember(result.items, this.searchCatalog);
      for (const uri of this.searchCatalog.keys()) {
        if (this.searchCatalog.size <= 500) break;
        this.searchCatalog.delete(uri);
      }
      return { query, tracks, artists: [], albums: [], moreTracks: false, nextTrackOffset: 0 };
    } catch (error) {
      if (session !== this.session) throw new Error("Подключение VK изменилось.");
      const { message } = vkError(error);
      this.patch({ searchError: message });
      throw new Error(message);
    }
  }

  async loadTracks(playlist: Playlist): Promise<Track[]> {
    const cached = this.snapshot.tracksByPlaylist[playlist.id];
    if (cached) return cached;
    const pending = this.pending.get(playlist.id);
    if (pending) return pending;
    const params = this.playlistParams.get(playlist.id);
    if (!params) throw new Error("Плейлист VK недоступен.");
    const session = this.session;
    this.patch({ loadingPlaylistId: playlist.id, error: "" });
    const request = this.pages<AudioItem>("audio.get", params).then((items) => {
      if (session !== this.session) return [];
      const tracks = this.remember(items);
      this.patch({ tracksByPlaylist: { ...this.snapshot.tracksByPlaylist, [playlist.id]: tracks } });
      return tracks;
    }).catch((error: unknown) => {
      if (session !== this.session) return [];
      const message = this.handleError(error, false);
      this.patch({ error: message });
      throw new Error(message);
    }).finally(() => {
      if (session !== this.session) return;
      this.pending.delete(playlist.id);
      if (this.snapshot.loadingPlaylistId === playlist.id) this.patch({ loadingPlaylistId: null });
    });
    this.pending.set(playlist.id, request);
    return request;
  }

  private lookup(uri: string) {
    const result = this.searchCatalog.get(uri);
    return result?.url ? result : this.catalog.get(uri) ?? result;
  }
  appendTrack(track: Track) {
    const entry = this.lookup(track.uri);
    if (!entry?.url) throw new Error("VK не предоставил поток для следующего трека.");
    this.queue.push(entry);
  }
  async play(reference: PlaybackRef, context?: PlaybackContext) {
    const entry = this.lookup(reference.uri);
    if (!entry?.url) throw new Error("VK не предоставил поток для этого трека. Откройте его в VK.");
    this.queue = (context?.uris ?? [reference.uri]).map(uri => this.lookup(uri)).filter((item): item is VkTrack => !!item?.url);
    this.index = this.queue.findIndex(({ track }) => track.uri === reference.uri);
    if (this.index < 0) {
      this.queue = [entry];
      this.index = 0;
    }
    await this.start(entry);
  }

  private async start(entry: VkTrack) {
    if (!entry.url) throw new Error("VK не предоставил поток для этого трека. Откройте его в VK.");
    if (!this.audio) {
      this.audio = new Audio();
      this.audio.onended = () => { void this.step(1, true).catch(() => undefined); };
      this.audio.onerror = () => { this.failed = true; };
    }
    this.failed = false;
    this.audio.volume = this.snapshot.volume;
    this.audio.loop = this.snapshot.repeat === "track";
    this.audio.src = entry.url;
    try {
      await this.audio.play();
    } catch {
      this.failed = true;
      throw new Error("Поток VK не воспроизводится. Откройте трек в VK.");
    }
  }

  private async step(direction: number, auto = false) {
    const length = this.queue.length;
    if (!length) return;
    let next = this.index + direction;
    if (this.snapshot.shuffle && length > 1) next = (this.index + 1 + Math.floor(Math.random() * (length - 1))) % length;
    if (this.snapshot.repeat === "context") next = (next + length) % length;
    if (next < 0 || next >= length) {
      if (!auto && next < 0) await this.seek(0);
      return;
    }
    this.index = next;
    await this.start(this.queue[next]);
  }

  async pause() { this.audio?.pause(); }
  async resume() { await this.audio?.play(); }
  async seek(positionMs: number) { if (this.audio) this.audio.currentTime = Math.max(0, positionMs / 1000); }
  async previous() { await this.step(-1); }
  async next() { await this.step(1); }
  async setVolume(volume: number) {
    const value = Math.max(0, Math.min(1, volume));
    if (this.audio) this.audio.volume = value;
    this.patch({ volume: value });
  }
  async setShuffle(shuffle: boolean) { this.patch({ shuffle }); }
  async setRepeat(repeat: Repeat) {
    if (this.audio) this.audio.loop = repeat === "track";
    this.patch({ repeat });
  }
  getPositionMs() { return (this.audio?.currentTime ?? 0) * 1000; }
  getSnapshot(): TransportSnapshot {
    const track = this.queue[this.index]?.track;
    return {
      track, positionMs: this.getPositionMs(), durationMs: track?.durationMs ?? 0,
      status: this.failed ? "error" : !track || this.audio?.ended ? "idle" : this.audio?.paused ? "paused" : "playing",
      message: this.failed ? "Поток VK не воспроизводится. Откройте трек в VK." : undefined,
    };
  }
}

export const vkAdapter = new VkAdapter();
