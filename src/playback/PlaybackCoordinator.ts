import type {
  PlaybackRef,
  PlaybackContext,
  ProviderConnection,
  ProviderId,
  Track,
} from "../domain/models";
import { PROVIDER_NAMES } from "../domain/models";
import { spotifyAdapter } from "../providers/spotify/SpotifyAdapter";
import { yandexAdapter } from "../providers/yandexMusic/YandexMusicAdapter";
import { vkAdapter } from "../providers/vk/VkAdapter";
import { youtubeTransport } from "../providers/youtubeMusic/YouTubeTransport";

export type PlaybackStatus = "idle" | "playing" | "paused" | "unavailable" | "error";

export type PlaybackRoute = {
  kind: "provider";
  track: Track;
  reference: PlaybackRef;
  context?: PlaybackContext;
};

export interface TransportSnapshot {
  status: "idle" | "playing" | "paused" | "error";
  positionMs: number;
  durationMs: number;
  track?: Track | null;
  message?: string;
}

export interface ProviderPlaybackTransport {
  play(reference: PlaybackRef, context?: PlaybackContext, track?: Track): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  seek(positionMs: number): Promise<void>;
  previous(): Promise<void>;
  next(): Promise<void>;
  setVolume(volume: number): Promise<void>;
  setShuffle(enabled: boolean): Promise<void>;
  setRepeat(mode: "off" | "context" | "track"): Promise<void>;
  getPositionMs(): number;
  getSnapshot(): TransportSnapshot;
  stop?(): void;
}

export interface PlaybackSnapshot {
  route: PlaybackRoute | null;
  status: PlaybackStatus;
  positionMs: number;
  durationMs: number;
  message: string;
}

const initialSnapshot: PlaybackSnapshot = {
  route: null,
  status: "idle",
  positionMs: 0,
  durationMs: 0,
  message: "Подключите Spotify, чтобы начать воспроизведение.",
};

export class PlaybackCoordinator {
  private snapshot: PlaybackSnapshot = initialSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly transports: Partial<Record<ProviderId, ProviderPlaybackTransport>>;
  private playQueue = Promise.resolve();
  private pendingPlays = 0;

  constructor(transports: Partial<Record<ProviderId, ProviderPlaybackTransport>>) {
    this.transports = transports;
  }

  getSnapshot = (): PlaybackSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  async playProviderTrack(track: Track, connection: ProviderConnection, context?: PlaybackContext): Promise<void> {
    this.pendingPlays += 1;
    const request = this.playQueue.then(() => this.startTrack(track, connection, context));
    this.playQueue = request.catch(() => undefined);
    try {
      await request;
    } finally {
      this.pendingPlays -= 1;
    }
  }

  private async startTrack(track: Track, connection: ProviderConnection, context?: PlaybackContext): Promise<void> {
    const transport = this.transports[track.source];
    const route = { kind: "provider" as const, track, reference: this.referenceFor(track), context };

    const label = PROVIDER_NAMES[track.source];
    if (connection.status !== "connected" || !transport) {
      this.publish({
        route,
        status: "unavailable",
        positionMs: 0,
        durationMs: track.durationMs,
        message: connection.lastError || connection.summary || "Источник не подключён.",
      });
      return;
    }

    this.publish({
      route,
      status: "idle",
      positionMs: 0,
      durationMs: track.durationMs,
      message: `Запрашиваю воспроизведение ${label}…`,
    });
    try {
      await this.stopOtherTransports(track.source);
      await transport.play(route.reference, route.context, track);
      this.publish({
        route,
        status: track.source === "youtube-music" ? transport.getSnapshot().status : "playing",
        positionMs: 0,
        durationMs: track.durationMs,
        message: track.source === "youtube-music" ? "Загрузка плеера YouTube…" : `${label} · воспроизведение запущено`,
      });
    } catch (error) {
      this.publish({
        route,
        status: "error",
        positionMs: 0,
        durationMs: track.durationMs,
        message: this.errorText(error),
      });
    }
  }

  async togglePlayback(): Promise<void> {
    if (this.pendingPlays || this.snapshot.status === "unavailable") return;
    const route = this.snapshot.route;
    if (!route) {
      this.publish({ ...this.snapshot, message: "Выберите трек из плейлиста." });
      return;
    }
    const transport = this.transports[route.track.source];
    if (!transport) {
      this.publish({ ...this.snapshot, status: "unavailable", message: "Playback transport не подключён." });
      return;
    }

    try {
      if (this.snapshot.status === "playing") {
        await transport.pause();
        this.publish({ ...this.snapshot, status: "paused", message: `${PROVIDER_NAMES[route.track.source]} · пауза` });
      } else if (this.snapshot.status === "paused") {
        await transport.resume();
        this.publish({ ...this.snapshot, status: "playing", message: `${PROVIDER_NAMES[route.track.source]} · воспроизведение` });
      } else {
        await this.stopOtherTransports(route.track.source);
        await transport.play(route.reference, route.context, route.track);
        this.publish({ ...this.snapshot, status: "playing", positionMs: 0, message: `${PROVIDER_NAMES[route.track.source]} · воспроизведение` });
      }
    } catch (error) {
      this.publish({ ...this.snapshot, status: "error", message: this.errorText(error) });
    }
  }

  async seek(positionMs: number): Promise<void> {
    const route = this.snapshot.route;
    if (!route || this.snapshot.durationMs <= 0) return;
    const transport = this.transports[route.track.source];
    if (!transport) return;
    const position = Math.min(Math.max(0, positionMs), this.snapshot.durationMs);
    try {
      await transport.seek(position);
      this.publish({ ...this.snapshot, positionMs: position, message: `${PROVIDER_NAMES[route.track.source]} · позиция обновлена` });
    } catch (error) {
      this.publish({ ...this.snapshot, status: "error", message: this.errorText(error) });
    }
  }

  async skip(direction: -1 | 1): Promise<void> {
    if (this.pendingPlays || this.snapshot.status === "unavailable") return;
    const route = this.snapshot.route;
    if (!route) {
      this.publish({ ...this.snapshot, message: "Сначала выберите трек." });
      return;
    }
    const transport = this.transports[route.track.source];
    if (!transport) return;
    try {
      if (direction < 0) await transport.previous();
      else await transport.next();
      this.refreshProgress();
    } catch (error) {
      this.publish({ ...this.snapshot, status: "error", message: this.errorText(error) });
    }
  }

  async setVolume(volume: number): Promise<void> {
    const transport = this.transportForCurrentTrack();
    if (!transport) return;
    try {
      await transport.setVolume(Math.min(1, Math.max(0, volume)));
    } catch (error) {
      this.publish({ ...this.snapshot, message: this.errorText(error) });
    }
  }

  async setShuffle(enabled: boolean): Promise<void> {
    const transport = this.transportForCurrentTrack();
    if (!transport) return;
    try {
      await transport.setShuffle(enabled);
      this.publish({ ...this.snapshot, message: `${PROVIDER_NAMES[this.snapshot.route?.track.source ?? "spotify"]} · shuffle ${enabled ? "включён" : "выключен"}` });
    } catch (error) {
      this.publish({ ...this.snapshot, message: this.errorText(error) });
    }
  }

  async setRepeat(mode: "off" | "context" | "track"): Promise<void> {
    const transport = this.transportForCurrentTrack();
    if (!transport) return;
    try {
      await transport.setRepeat(mode);
      this.publish({ ...this.snapshot, message: `${PROVIDER_NAMES[this.snapshot.route?.track.source ?? "spotify"]} · repeat ${mode}` });
    } catch (error) {
      this.publish({ ...this.snapshot, message: this.errorText(error) });
    }
  }

  refreshProgress(): void {
    if (this.pendingPlays || this.snapshot.status === "unavailable") return;
    let route = this.snapshot.route;
    if (!route) {
      const external = this.transports.spotify?.getSnapshot();
      if (!external?.track) return;
      route = {
        kind: "provider",
        track: external.track,
        reference: this.referenceFor(external.track),
      };
      this.publish({
        route,
        status: external.status,
        positionMs: external.positionMs,
        durationMs: external.durationMs || external.track.durationMs,
        message: external.message || "Spotify · активное устройство",
      });
      return;
    }
    const transport = this.transports[route.track.source];
    if (!transport) return;
    const external = transport.getSnapshot();
    if (route.track.source !== "youtube-music" && this.snapshot.status === "error" && (external.status === "idle" || external.track?.id !== route.track.id)) return;
    const currentTrack = external.track ?? route.track;
    this.publish({
      ...this.snapshot,
      route: { ...route, track: currentTrack, reference: this.referenceFor(currentTrack) },
      status: external.status,
      positionMs: Math.min(external.positionMs, external.durationMs || this.snapshot.durationMs),
      durationMs: external.durationMs || currentTrack.durationMs,
      message: external.message || this.snapshot.message,
    });
  }

  clear(): void {
    this.transportForCurrentTrack()?.stop?.();
    this.publish(initialSnapshot);
  }

  /** Единственный активный источник: при переключении провайдера прежний транспорт ставится на паузу. */
  private async stopOtherTransports(active: ProviderId): Promise<void> {
    for (const [source, transport] of Object.entries(this.transports) as Array<[ProviderId, ProviderPlaybackTransport | undefined]>) {
      if (source === active || !transport) continue;
      const state = transport.getSnapshot();
      if (state.status === "playing" || (state.status === "idle" && state.track && source === "yandex")) {
        await transport.pause().catch(() => undefined);
      }
    }
  }

  private transportForCurrentTrack(): ProviderPlaybackTransport | null {
    const route = this.snapshot.route;
    return route ? this.transports[route.track.source] ?? null : null;
  }

  private referenceFor(track: Track): PlaybackRef {
    return { source: track.source, nativeTrackId: track.nativeId, uri: track.uri };
  }

  private errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private publish(snapshot: PlaybackSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

export const playbackCoordinator = new PlaybackCoordinator({ spotify: spotifyAdapter, yandex: yandexAdapter, vk: vkAdapter, "youtube-music": youtubeTransport });
