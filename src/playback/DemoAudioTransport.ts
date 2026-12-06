import type { DemoTrack } from "./demoCatalog";

const SAMPLE_RATE = 22050;
const BEAT_SECONDS = 0.5;

function midiToHz(note: number): number {
  return 440 * Math.pow(2, (note - 69) / 12);
}

export class DemoAudioTransport {
  private context: AudioContext | null = null;
  private source: AudioBufferSourceNode | null = null;
  private activeTrack: DemoTrack | null = null;
  private startedAt = 0;
  private pausedAt = 0;
  private readonly buffers = new Map<string, AudioBuffer>();
  private onEnded: (() => void) | null = null;

  setOnEnded(callback: () => void): void {
    this.onEnded = callback;
  }

  async play(track: DemoTrack, offsetSeconds = 0): Promise<void> {
    const AudioContextConstructor = window.AudioContext;
    if (!AudioContextConstructor) {
      throw new Error("Web Audio API недоступен в этом WebView.");
    }

    this.context ??= new AudioContextConstructor({ latencyHint: "interactive" });
    await this.context.resume();
    this.stopSource();

    const durationSeconds = track.durationMs / 1000;
    const offset = Math.min(Math.max(0, offsetSeconds), durationSeconds);
    this.activeTrack = track;
    this.pausedAt = offset;

    if (offset >= durationSeconds) {
      this.pausedAt = durationSeconds;
      this.onEnded?.();
      return;
    }

    const source = this.context.createBufferSource();
    const gain = this.context.createGain();
    source.buffer = this.getOrCreateBuffer(track);
    gain.gain.value = 0.62;
    source.connect(gain);
    gain.connect(this.context.destination);
    this.source = source;
    this.startedAt = this.context.currentTime - offset;
    source.onended = () => {
      if (this.source !== source) return;
      this.source = null;
      this.pausedAt = durationSeconds;
      this.onEnded?.();
    };
    source.start(0, offset);
  }

  async resume(): Promise<void> {
    if (!this.activeTrack) throw new Error("Не выбран локальный демо-трек.");
    await this.play(this.activeTrack, this.pausedAt);
  }

  pause(): number {
    this.pausedAt = this.getPositionSeconds();
    this.stopSource();
    return this.pausedAt;
  }

  async seek(positionSeconds: number, shouldPlay: boolean): Promise<number> {
    if (!this.activeTrack) return 0;
    const durationSeconds = this.activeTrack.durationMs / 1000;
    const position = Math.min(Math.max(0, positionSeconds), durationSeconds);
    if (shouldPlay && position < durationSeconds) {
      await this.play(this.activeTrack, position);
    } else {
      this.stopSource();
      this.pausedAt = position;
      if (position >= durationSeconds) this.onEnded?.();
    }
    return position;
  }

  getPositionSeconds(): number {
    if (this.source && this.context) {
      const duration = (this.activeTrack?.durationMs ?? 0) / 1000;
      return Math.min(duration, Math.max(0, this.context.currentTime - this.startedAt));
    }
    return this.pausedAt;
  }

  stop(): void {
    this.stopSource();
    this.activeTrack = null;
    this.pausedAt = 0;
  }

  async dispose(): Promise<void> {
    this.stop();
    this.buffers.clear();
    const context = this.context;
    this.context = null;
    if (context && context.state !== "closed") await context.close();
  }

  private stopSource(): void {
    const source = this.source;
    this.source = null;
    if (!source) return;
    source.onended = null;
    try {
      source.stop();
    } catch {
      // The node may already have reached its natural end.
    }
    source.disconnect();
  }

  private getOrCreateBuffer(track: DemoTrack): AudioBuffer {
    const cached = this.buffers.get(track.id);
    if (cached) return cached;
    if (!this.context) throw new Error("AudioContext ещё не создан.");

    const length = Math.ceil((track.durationMs / 1000) * SAMPLE_RATE);
    const buffer = this.context.createBuffer(1, length, SAMPLE_RATE);
    const samples = buffer.getChannelData(0);
    const measureSeconds = BEAT_SECONDS * 4;

    for (let index = 0; index < length; index += 1) {
      const time = index / SAMPLE_RATE;
      const beatPosition = time % BEAT_SECONDS;
      const step = Math.floor(time / BEAT_SECONDS) % track.notes.length;
      const note = track.notes[step];
      const melodyEnvelope = note < 0
        ? 0
        : Math.min(1, beatPosition / 0.018) * Math.min(1, (BEAT_SECONDS - beatPosition) / 0.075);
      const melodyHz = note < 0 ? 0 : midiToHz(note);
      const root = track.roots[Math.floor(time / measureSeconds) % track.roots.length];
      const bassHz = midiToHz(root - 12);
      const chordThirdHz = midiToHz(root + 3);
      const chordFifthHz = midiToHz(root + 7);
      const pulse = 0.82 + 0.18 * Math.sin(2 * Math.PI * time * 2);
      const melody = melodyHz === 0
        ? 0
        : (Math.sin(2 * Math.PI * melodyHz * time) * 0.19
          + Math.sin(2 * Math.PI * melodyHz * 2 * time) * 0.035) * melodyEnvelope;
      const bass = Math.sin(2 * Math.PI * bassHz * time) * 0.065 * pulse;
      const chord = (
        Math.sin(2 * Math.PI * chordThirdHz * time)
        + Math.sin(2 * Math.PI * chordFifthHz * time)
      ) * 0.018;
      samples[index] = Math.tanh(melody + bass + chord) * 0.72;
    }

    this.buffers.set(track.id, buffer);
    return buffer;
  }
}

