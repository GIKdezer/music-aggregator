import type { PlaybackContext, PlaybackRef, Track } from "../../domain/models";
import type { ProviderPlaybackTransport, TransportSnapshot } from "../../playback/PlaybackCoordinator";

type Command = (type: "play" | "pause" | "seek" | "volume", value?: number) => void;

class YouTubeTransport implements ProviderPlaybackTransport {
  private queue: Track[] = [];
  private index = 0;
  private generation = 0;
  private widgetSession = 0;
  private send?: Command;
  private wantsPlay = false;
  private repeat: "off" | "context" | "track" = "off";
  private state: TransportSnapshot = { status: "idle", positionMs: 0, durationMs: 0 };
  volume = 0.8;
  shuffle = false;

  get generationId() { return this.generation; }
  get sessionId() { return this.widgetSession; }
  getSnapshot = () => this.state;
  getPositionMs = () => this.state.positionMs;

  async play(reference: PlaybackRef, context?: PlaybackContext, track?: Track) {
    if (!track || !/^[\w-]{11}$/.test(reference.nativeTrackId)) throw new Error("YouTube вернул некорректный ID видео.");
    if (this.state.status === "error") this.widgetSession++;
    this.queue = context?.videoTracks?.length ? [...context.videoTracks] : [track];
    this.index = this.queue[context?.offset ?? 0]?.id === track.id ? context?.offset ?? 0 : this.queue.findIndex(item => item.id === track.id);
    if (this.index < 0) { this.queue = [track]; this.index = 0; }
    this.load();
  }

  private load() {
    this.send = undefined;
    this.generation++;
    this.wantsPlay = true;
    this.state = { track: this.queue[this.index], status: "idle", positionMs: 0, durationMs: 0, message: "Загрузка плеера YouTube…" };
  }

  appendTrack(track: Track) { this.queue.push(track); }

  stop() {
    this.send?.("pause");
    this.send = undefined;
    this.generation++;
    this.queue = [];
    this.wantsPlay = false;
    this.state = { status: "idle", positionMs: 0, durationMs: 0 };
  }

  attach(send: Command, select: (track: Track, generation: number, play: boolean) => void) {
    if (!this.state.track) return;
    this.send = send;
    select(this.state.track, this.generation, this.wantsPlay);
    send("volume", this.volume * 100);
  }

  event(generation: number, data: {type?: string; value?: unknown; seconds?: number; duration?: number; volume?: number}) {
    if (generation !== this.generation) return;
    if (data.type === "progress") {
      if (Number.isFinite(data.volume)) this.volume = Math.min(1, Math.max(0, data.volume! / 100));
      this.state = { ...this.state, positionMs: (data.seconds || 0) * 1000, durationMs: (data.duration || 0) * 1000 };
    } else if (data.type === "state") {
      if (data.value === 0) {
        this.state = { ...this.state, status: "idle", message: "YouTube · очередь закончилась" };
        if (this.repeat === "track") this.load();
        else void this.next();
      } else if (data.value === 1 || data.value === 2) {
        const playing = data.value === 1;
        this.wantsPlay = playing;
        this.state = { ...this.state, status: playing ? "playing" : "paused", message: playing ? "YouTube · воспроизведение" : "YouTube · пауза" };
      }
    } else if (data.type === "blocked") {
      this.state = { ...this.state, status: "paused", message: "Нажмите ▶ в окне YouTube для запуска." };
    } else if (data.type === "error") {
      const reason = data.value === 101 || data.value === 150 ? "Владелец запретил встроенное воспроизведение."
        : data.value === 100 ? "Видео удалено или доступно только владельцу."
        : data.value === 153 ? "YouTube не подтвердил идентификатор приложения."
        : "Видеоплеер не загрузился. Проверьте подключение и повторите запуск.";
      this.state = { ...this.state, status: "error", message: `YouTube (${data.value}) · ${reason}` };
    }
  }

  private step(direction: number) {
    const count = this.queue.length;
    if (!count) return;
    let next = this.index + direction;
    if (this.shuffle && count > 1) next = (this.index + 1 + Math.floor(Math.random() * (count - 1))) % count;
    if (this.repeat === "context") next = (next + count) % count;
    if (next < 0 || next >= count) return;
    this.index = next;
    this.load();
  }
  async previous() { if (this.state.positionMs > 3000 || this.index === 0) await this.seek(0); else this.step(-1); }
  async next() { this.step(1); }
  async pause() {
    this.wantsPlay = false;
    this.send?.("pause");
    this.state = { ...this.state, status: "paused", message: "YouTube · пауза" };
  }
  async resume() { this.wantsPlay = true; this.send?.("play"); }
  async seek(ms: number) { this.send?.("seek", ms / 1000); }
  async setVolume(value: number) { this.volume = value; this.send?.("volume", value * 100); }
  async setShuffle(value: boolean) { this.shuffle = value; }
  async setRepeat(mode: "off" | "context" | "track") { this.repeat = mode; }
}

export const youtubeTransport = new YouTubeTransport();
