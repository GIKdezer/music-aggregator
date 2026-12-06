import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { youtubeTransport } from "../../providers/youtubeMusic/YouTubeTransport";
import { playbackCoordinator } from "../../playback/PlaybackCoordinator";
import type { Track } from "../../domain/models";

const SHOW_VIDEO_KEY = "music-aggregator.youtube-show-video";
export function readShowYoutubeVideo(): boolean {
  try { return localStorage.getItem(SHOW_VIDEO_KEY) === "1"; } catch { return false; }
}
export function writeShowYoutubeVideo(value: boolean) {
  try { if (value) localStorage.setItem(SHOW_VIDEO_KEY, "1"); else localStorage.removeItem(SHOW_VIDEO_KEY); } catch { /* хранилище недоступно */ }
}

export function YouTubePlayer({ track, generation, onClose, showVideo = false }: {track: Track; generation: number; onClose: () => void; showVideo?: boolean}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const ready = useRef(false);
  const initialVideo = useRef(track.nativeId);
  const [url, setUrl] = useState("");
  const origin = url ? new URL(url).origin : "";
  useEffect(() => {
    let active = true;
    void invoke<string>("youtube_player_page").then(page => {
      if (active) setUrl(page + "#" + initialVideo.current);
    }, () => {
      if (active) {
        youtubeTransport.event(youtubeTransport.generationId, { type: "error", value: "local-player" });
        playbackCoordinator.refreshProgress();
      }
    });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!origin) return;
    function selectVideo() {
      const post = (message: object) => frame.current?.contentWindow?.postMessage(message, origin);
      youtubeTransport.attach((type, value) => post({ type, value }), (selected, id, play) =>
        post({ type: "select", videoId: selected.nativeId, generation: id, play }));
    }
    if (ready.current) selectVideo();
    const timeout = window.setTimeout(() => {
      if (ready.current) return;
      youtubeTransport.event(generation, {type:"error", value:"timeout"});
      playbackCoordinator.refreshProgress();
    }, 20000);
    function receive(event: MessageEvent) {
      if (event.origin !== origin || event.source !== frame.current?.contentWindow || !event.data) return;
      if (event.data.type === "ready") {
        window.clearTimeout(timeout);
        ready.current = true;
        selectVideo();
      } else {
        if (event.data.generation !== generation && (ready.current || event.data.type !== "error")) return;
        if (event.data.type === "error") window.clearTimeout(timeout);
        youtubeTransport.event(generation, event.data);
        if (event.data.type !== "progress") playbackCoordinator.refreshProgress();
      }
    }
    window.addEventListener("message", receive);
    return () => { window.clearTimeout(timeout); window.removeEventListener("message", receive); };
  }, [generation, origin]);
  // Режим «как Spotify»: видео не показывается, звук идёт из скрытого плеера YouTube.
  // Окно появляется только когда нужно действие пользователя (автозапуск заблокирован или ошибка).
  const snapshot = youtubeTransport.getSnapshot();
  const needsAttention = snapshot.status === "error"
    || (snapshot.status === "paused" && !youtubeTransport.getPositionMs());
  const audioOnly = !needsAttention && !showVideo;
  return <section className={audioOnly ? "youtube-dock is-audio-only" : "youtube-dock"} aria-label="Встроенный плеер YouTube" inert={audioOnly}>
    <header><span>[YT] {track.title}</span><button type="button" className="ap-btn" onClick={onClose} aria-label="Остановить и закрыть YouTube">✕</button></header>
    {url && <iframe ref={frame} title={track.title} src={url} sandbox="allow-scripts allow-same-origin allow-presentation"
      allow="autoplay; encrypted-media" referrerPolicy="strict-origin-when-cross-origin" />}
    {snapshot.status === "error" && <p role="alert">{snapshot.message}</p>}
    {snapshot.status === "paused" && !youtubeTransport.getPositionMs() && <p>Нажмите ▶ в окне YouTube для запуска.</p>}
  </section>;
}
