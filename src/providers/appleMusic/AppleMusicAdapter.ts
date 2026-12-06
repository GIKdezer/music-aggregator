import { createUnavailableProviderAdapter } from "../shared/createUnavailableProviderAdapter";

export const appleMusicAdapter = createUnavailableProviderAdapter(
  "apple-music",
  "Apple Music пока не настроен: нужны Apple Developer token и авторизация MusicKit с Music User Token. Каталог и воспроизведение следует подключать через официальный Apple Music API / MusicKit JS; токены и WebView2 playback ещё не настроены.",
);
