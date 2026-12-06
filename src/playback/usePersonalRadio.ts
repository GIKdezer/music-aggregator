import { useCallback, useEffect, useRef, useState } from "react";
import type { PlaybackContext, Track } from "../domain/models";
import { playbackCoordinator, type PlaybackSnapshot } from "./PlaybackCoordinator";
import { radioBatch, rememberListen } from "./personalRadio";
import { spotifyAdapter } from "../providers/spotify/SpotifyAdapter";
import { vkAdapter } from "../providers/vk/VkAdapter";
import { yandexAdapter } from "../providers/yandexMusic/YandexMusicAdapter";
import { youtubeTransport } from "../providers/youtubeMusic/YouTubeTransport";

type Start = (track: Track, context: PlaybackContext) => Promise<boolean | undefined>;
type Station = { seed: Track; tail: Track; pending: Track[]; used: Set<string>; extending: boolean };

export function usePersonalRadio(playback: PlaybackSnapshot, library: Record<string, Track[]>, startTrack: Start, notify: (message: string) => void) {
  const [label, setLabel] = useState("");
  const version = useRef(0);
  const station = useRef<Station | null>(null);
  const track = playback.route?.track;
  const lastListen = useRef("");
  useEffect(() => {
    if (playback.status === "playing" && track && track.id !== lastListen.current) {
      lastListen.current = track.id;
      rememberListen(track);
    }
  }, [playback.status, track]);

  const cancel = useCallback(() => {
    version.current++;
    station.current = null;
    setLabel("");
  }, []);

  const start = useCallback(async (seed: Track) => {
    cancel();
    const request = version.current;
    setLabel("Подбираю музыку…");
    try {
      const batch = await radioBatch(seed, Object.values(library).flat(), new Set());
      if (request !== version.current) return;
      const first = [seed, ...batch.slice(0, 30)];
      const active: Station = { seed, tail: first[first.length - 1], pending: batch.slice(30),
        used: new Set(first.map(item => item.id)), extending: false };
      station.current = active;
      const started = await startTrack(seed, { offset: 0, uris: first.map(item => item.uri), videoTracks: seed.source === "youtube-music" ? first : undefined });
      if (request !== version.current) return;
      if (!started) { cancel(); return; }
      setLabel(seed.artists.join(", ") || seed.title);
    } catch (error) {
      if (request !== version.current) return;
      cancel();
      notify(error instanceof Error ? error.message : String(error));
    }
  }, [cancel, library, notify, startTrack]);

  const trackId = track?.id;
  useEffect(() => {
    const active = station.current;
    if (!active || active.extending || playback.status !== "playing" || trackId !== active.tail.id) return;
    active.extending = true;
    const extend = async () => {
      if (!active.pending.length) {
        active.pending = await radioBatch(active.seed, Object.values(library).flat(), active.used);
      }
      const next = active.pending.shift();
      if (station.current !== active) return;
      if (!next) { cancel(); notify("Доступные треки этой волны закончились."); return; }
      const adapter = next.source === "spotify" ? spotifyAdapter : next.source === "vk" ? vkAdapter
        : next.source === "youtube-music" ? youtubeTransport : yandexAdapter;
      const state = playbackCoordinator.getSnapshot();
      if (state.route?.track.id !== active.tail.id) { active.pending.unshift(next); return; }
      if (state.status === "idle") {
        await startTrack(next, {offset: 0, uris: [next.uri]});
      } else {
        await adapter.appendTrack(next);
      }
      active.tail = next;
      active.used.add(next.id);
      for (const following of active.pending.splice(0, 14)) {
        if (station.current !== active) break;
        await adapter.appendTrack(following);
        active.tail = following;
        active.used.add(following.id);
      }
    };
    void extend().catch(error => {
      if (station.current === active) { cancel(); notify(error instanceof Error ? error.message : String(error)); }
    }).finally(() => { active.extending = false; });
  }, [cancel, label, library, notify, playback.status, startTrack, trackId]);
  function stop() {
    const state = playbackCoordinator.getSnapshot();
    const ownsTrack = !!state.route && station.current?.used.has(state.route.track.id);
    cancel();
    if (!ownsTrack) return;
    if (state.route?.track.source === "youtube-music") void youtubeTransport.pause();
    else if (state.status === "playing") void playbackCoordinator.togglePlayback();
  }
  return { label, start, cancel, stop };
}
