import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { CSSProperties, FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  PROVIDER_BADGES,
  PROVIDER_NAMES,
  type PlaybackContext,
  type Playlist,
  type Track,
} from "./domain/models";
import { playbackCoordinator } from "./playback/PlaybackCoordinator";
import { usePersonalRadio } from "./playback/usePersonalRadio";
import { SPOTIFY_LIKED_PLAYLIST_ID, spotifyAdapter } from "./providers/spotify/SpotifyAdapter";
import { yandexAdapter } from "./providers/yandexMusic/YandexMusicAdapter";
import { youtubeMusicAdapter, youtubePlaybackConnection } from "./providers/youtubeMusic/YouTubeMusicAdapter";
import { youtubeTransport } from "./providers/youtubeMusic/YouTubeTransport";
import { YouTubePlayer, readShowYoutubeVideo, writeShowYoutubeVideo } from "./ui/player/YouTubePlayer";
import type { ProviderPlaybackTransport } from "./playback/PlaybackCoordinator";
import { AsciiArtwork } from "./ui/player/AsciiArtwork";
import { VK_BLOCKED_APPLICATION_MESSAGE, VK_BLOCKED_CLIENT_ID, VK_MUSIC_URL, vkAdapter } from "./providers/vk/VkAdapter";
import { accentFromPixels } from "./ui/player/artworkColor";
import { AlbumView, ArtistView, SearchView, urisContext, type BrowseActions } from "./ui/browse/BrowseViews";
import { useGlobalSearch } from "./ui/browse/useGlobalSearch";
import { NowPlayingLyrics } from "./ui/player/NowPlayingLyrics";

const DEFAULT_ACCENT = "rgb(60,220,110)";
const DEFAULT_ACCENT_DIM = "rgba(60,220,110,.30)";
const CLIENT_ID_KEY = "music-aggregator.spotify.client-id";

function formatTime(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  return Math.floor(totalSeconds / 60) + ":" + String(totalSeconds % 60).padStart(2, "0");
}

function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable='true']")) || target.isContentEditable;
}

interface TrackMenuState {
  track: Track;
  x: number;
  y: number;
  addingToPlaylist: boolean;
}

type View =
  | { kind: "playlist" }
  | { kind: "search" }
  | { kind: "artist"; id: string }
  | { kind: "album"; id: string };

interface VideoPreview {
  playerId: string;
  title: string;
}

function getAccentFromCover(image: HTMLImageElement): { accent: string; dim: string } {
  const grid = 128;
  const canvas = document.createElement("canvas");
  canvas.width = grid;
  canvas.height = grid;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return { accent: DEFAULT_ACCENT, dim: DEFAULT_ACCENT_DIM };

  try {
    context.drawImage(image, 0, 0, grid, grid);
    const { accent, dim } = accentFromPixels(context.getImageData(0, 0, grid, grid).data);
    return { accent, dim };
  } catch {
    // CDN обложки может запретить чтение пикселей canvas — оставляем стандартный зелёный.
    return { accent: DEFAULT_ACCENT, dim: DEFAULT_ACCENT_DIM };
  }
}

function App() {
  const spotify = useSyncExternalStore(
    spotifyAdapter.subscribe,
    spotifyAdapter.getStoreSnapshot,
    spotifyAdapter.getStoreSnapshot,
  );
  const yandex = useSyncExternalStore(
    yandexAdapter.subscribe,
    yandexAdapter.getStoreSnapshot,
    yandexAdapter.getStoreSnapshot,
  );
  const playback = useSyncExternalStore(
    playbackCoordinator.subscribe,
    playbackCoordinator.getSnapshot,
    playbackCoordinator.getSnapshot,
  );

  const vk = useSyncExternalStore(vkAdapter.subscribe, vkAdapter.getStoreSnapshot, vkAdapter.getStoreSnapshot);
  const youtube = useSyncExternalStore(youtubeMusicAdapter.subscribe, youtubeMusicAdapter.getStoreSnapshot, youtubeMusicAdapter.getStoreSnapshot);
  const [vkDialogOpen, setVkDialogOpen] = useState(false);
  const [vkToken, setVkToken] = useState("");
  const [vkClientId, setVkClientId] = useState("");
  const [vkOAuthError, setVkOAuthError] = useState("");
  const [youtubeEnabled, setYoutubeEnabled] = useState(false);
  const [youtubeKey, setYoutubeKey] = useState("");
  const [youtubeError, setYoutubeError] = useState("");
  const [youtubeConnectOpen, setYoutubeConnectOpen] = useState(false);
  const [youtubeClientJson, setYoutubeClientJson] = useState("");
  const [youtubeClientFile, setYoutubeClientFile] = useState("");
  const [youtubeFileError, setYoutubeFileError] = useState("");
  const [youtubeFileLoading, setYoutubeFileLoading] = useState(false);
  const youtubeFileRequest = useRef(0);
  const [youtubeConfigured, setYoutubeConfigured] = useState(false);
  const [videoPreview, setVideoPreview] = useState<VideoPreview | null>(null);
  const [clipResults, setClipResults] = useState<{ trackId: string; clips: Awaited<ReturnType<typeof yandexAdapter.getTrackClips>> }>();
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);
  const [clientId, setClientId] = useState(() => localStorage.getItem(CLIENT_ID_KEY) ?? "");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [youtubeShowVideo, setYoutubeShowVideo] = useState(readShowYoutubeVideo);
  const [yandexDialogOpen, setYandexDialogOpen] = useState(false);
  const [yandexToken, setYandexToken] = useState("");
  const [yandexClientId, setYandexClientId] = useState("");
  const [nowPlayingOpen, setNowPlayingOpen] = useState(false);
  const [toast, setToast] = useState("");
  const [trackSearch, setTrackSearch] = useState("");
  const [trackMenu, setTrackMenu] = useState<TrackMenuState | null>(null);
  const [savedTrackIds, setSavedTrackIds] = useState<Set<string>>(() => new Set());
  const [accent, setAccent] = useState({ accent: DEFAULT_ACCENT, dim: DEFAULT_ACCENT_DIM });
  const [viewStack, setViewStack] = useState<View[]>([{ kind: "playlist" }]);
  const view = viewStack[viewStack.length - 1];
  const search = useGlobalSearch(
    spotify.connection.status === "connected",
    vk.connection.status === "connected" || (vk.connection.status === "limited" && Boolean(vk.connection.accountLabel)),
    youtubeEnabled || !!youtube.account,
  );
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimer = useRef<number | null>(null);
  const nowPlayingCloseRef = useRef<HTMLButtonElement | null>(null);
  const trackMenuRef = useRef<HTMLDivElement | null>(null);

  const allPlaylists = useMemo(() => {
    const [vkLibrary, ...vkPlaylists] = vk.playlists;
    return [...(vkLibrary ? [vkLibrary] : []), ...spotify.playlists, ...yandex.playlists, ...vkPlaylists, ...youtube.playlists];
  }, [spotify.playlists, yandex.playlists, vk.playlists, youtube.playlists]);
  const tracksByPlaylist = useMemo(
    () => ({ ...spotify.tracksByPlaylist, ...yandex.tracksByPlaylist, ...vk.tracksByPlaylist, ...youtube.tracksByPlaylist }),
    [spotify.tracksByPlaylist, yandex.tracksByPlaylist, vk.tracksByPlaylist, youtube.tracksByPlaylist],
  );
  const loadingPlaylistId = spotify.loadingPlaylistId ?? yandex.loadingPlaylistId ?? vk.loadingPlaylistId ?? youtube.loadingPlaylistId;
  const selectedPlaylist = useMemo(
    () => allPlaylists.find((playlist) => playlist.id === selectedPlaylistId) ?? null,
    [selectedPlaylistId, allPlaylists],
  );
  const listError = selectedPlaylist?.source === "yandex" ? yandex.error : selectedPlaylist?.source === "vk" ? vk.error : selectedPlaylist?.source === "youtube-music" ? youtube.error : spotify.error;
  const editablePlaylists = useMemo(
    () => allPlaylists.filter((playlist) => playlist.source === trackMenu?.track.source && playlist.id !== SPOTIFY_LIKED_PLAYLIST_ID && playlist.canEdit !== false),
    [allPlaylists, trackMenu?.track.source],
  );
  const scopeProblem = spotify.connection.status === "connected" && (spotify.missingScopes.length > 0 || spotify.scopeIssue);
  const visibleTracks = selectedPlaylist
    ? tracksByPlaylist[selectedPlaylist.id] ?? []
    : [];
  const filteredTracks = useMemo(() => {
    const query = trackSearch.trim().toLocaleLowerCase();
    if (!query) return visibleTracks;
    return visibleTracks.filter((track) => [track.title, track.artists.join(" "), track.album]
      .join(" ")
      .toLocaleLowerCase()
      .includes(query));
  }, [trackSearch, visibleTracks]);
  const selectedTrack = visibleTracks.find((track) => track.id === selectedTrackId) ?? visibleTracks[0] ?? null;
  const currentTrack = playback.route?.track ?? null;
  const activeSource = playback.route?.track.source ?? "spotify";
  const playerState = activeSource === "youtube-music" ? youtubeTransport : activeSource === "yandex" ? yandex : activeSource === "vk" ? vk : spotify;
  const displayTrack = currentTrack ?? selectedTrack;
  const clipTrack = trackMenu?.track ?? (nowPlayingOpen ? displayTrack : null);
  const clips = clipResults && clipResults.trackId === clipTrack?.id ? clipResults.clips : [];
  const artistSource = displayTrack?.source;
  const artistId = displayTrack?.artistIds?.[0];
  const artistKey = artistId ? `${artistSource}:${artistId}` : "";
  const [artistPhoto, setArtistPhoto] = useState<{ key: string; url?: string }>();
  const artworkUrl = displayTrack?.artworkUrl;
  const vinylArtworkUrl = displayTrack?.artistArtworkUrl || (artistKey && artistPhoto?.key === artistKey ? artistPhoto.url : undefined);
  const providerState = playback.status === "playing"
    ? "PLAYING"
    : playback.status === "paused"
      ? "PAUSED"
      : playback.status === "error"
        ? "ERROR"
        : playback.status === "unavailable"
          ? "UNAVAILABLE"
          : playback.route || spotify.connection.status === "connected"
            ? "READY"
            : "DISCONNECTED";

  const showToast = useCallback((message: string) => {
    if (!message) return;
    setToast(message);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), 4600);
  }, []);

  const runAction = useCallback(async (action: () => Promise<unknown>) => {
    const before = playbackCoordinator.getSnapshot();
    try {
      await action();
      const state = playbackCoordinator.getSnapshot();
      if (state.status === "error" || state.status === "unavailable" || (!before.route && !state.route && before.message !== state.message)) {
        showToast(state.message);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [showToast]);

  const runPlayerAction = useCallback(async (action: (adapter: ProviderPlaybackTransport) => Promise<unknown>) => {
    const source = playbackCoordinator.getSnapshot().route?.track.source ?? "spotify";
    if (source === "spotify" && spotifyAdapter.getStoreSnapshot().connection.status !== "connected") {
      showToast("Сначала подключите Spotify в левой панели.");
      return;
    }
    try {
      await action(source === "youtube-music" ? youtubeTransport : source === "yandex" ? yandexAdapter : source === "vk" ? vkAdapter : spotifyAdapter);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [showToast]);

  const runSpotifyAction = useCallback(async (action: () => Promise<unknown>) => {
    if (spotifyAdapter.getStoreSnapshot().connection.status !== "connected") {
      showToast("Сначала подключите Spotify в левой панели.");
      return;
    }
    try {
      await action();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [showToast]);

  useEffect(() => {
    const savedClientId = localStorage.getItem(CLIENT_ID_KEY);
    if (savedClientId) void spotifyAdapter.restoreSession(savedClientId);
    void yandexAdapter.restoreSession();
    void vkAdapter.restoreSession();
    void youtubeMusicAdapter.restoreSession();
    void invoke<boolean>("youtube_has_key").then(setYoutubeEnabled, (error: unknown) => setYoutubeError(String(error)));
    void invoke<boolean>("youtube_oauth_configured").then(setYoutubeConfigured, (error: unknown) => setYoutubeError(String(error)));
    const progressTimer = window.setInterval(() => playbackCoordinator.refreshProgress(), 400);
    const spotifyTimer = window.setInterval(() => void spotifyAdapter.syncPlayback(), 3000);
    return () => {
      window.clearInterval(progressTimer);
      window.clearInterval(spotifyTimer);
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!nowPlayingOpen || !artistId || (artistSource !== "spotify" && artistSource !== "yandex")) return;
    let active = true;
    const adapter = artistSource === "spotify" ? spotifyAdapter : yandexAdapter;
    void adapter.getArtistArtwork(artistId).then(
      (url) => { if (active) setArtistPhoto({ key: artistKey, url }); },
      () => undefined,
    );
    return () => { active = false; };
  }, [artistId, artistKey, artistSource, nowPlayingOpen]);

  useEffect(() => {
    if (clipTrack?.source !== "yandex") return;
    let active = true;
    void yandexAdapter.getTrackClips(clipTrack).then(
      (items) => { if (active) setClipResults({ trackId: clipTrack.id, clips: items }); },
      () => undefined,
    );
    return () => { active = false; };
  }, [clipTrack]);

  useEffect(() => {
    if (!trackMenu) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !trackMenuRef.current?.contains(event.target)) setTrackMenu(null);
    };
    window.addEventListener("pointerdown", closeOutside);
    return () => window.removeEventListener("pointerdown", closeOutside);
  }, [trackMenu]);

  useEffect(() => {
    if (!selectedPlaylistId && allPlaylists.length > 0) {
      setSelectedPlaylistId(allPlaylists[0].id);
    } else if (selectedPlaylistId && !allPlaylists.some((playlist) => playlist.id === selectedPlaylistId)) {
      setSelectedPlaylistId(allPlaylists[0]?.id ?? null);
    }
  }, [selectedPlaylistId, allPlaylists]);

  useEffect(() => {
    if (!selectedPlaylist) {
      setSelectedTrackId(null);
      return;
    }
    const tracks = tracksByPlaylist[selectedPlaylist.id];
    if (!tracks) {
      const loader = selectedPlaylist.source === "yandex" ? yandexAdapter
        : selectedPlaylist.source === "vk" ? vkAdapter
        : selectedPlaylist.source === "youtube-music" ? youtubeMusicAdapter
        : spotifyAdapter;
      void loader.loadTracks(selectedPlaylist).catch((error: unknown) => showToast(error instanceof Error ? error.message : String(error)));
      setSelectedTrackId(null);
      return;
    }
    if (!tracks.some((track) => track.id === selectedTrackId)) {
      setSelectedTrackId(tracks[0]?.id ?? null);
    }
  }, [selectedPlaylist, selectedTrackId, tracksByPlaylist, showToast]);

  useEffect(() => {
    let cancelled = false;
    if (!artworkUrl) {
      setAccent({ accent: DEFAULT_ACCENT, dim: DEFAULT_ACCENT_DIM });
      return;
    }
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => {
      if (!cancelled) setAccent(getAccentFromCover(image));
    };
    image.onerror = () => {
      if (!cancelled) setAccent({ accent: DEFAULT_ACCENT, dim: DEFAULT_ACCENT_DIM });
    };
    image.src = artworkUrl;
    return () => {
      cancelled = true;
      image.onload = null;
      image.onerror = null;
    };
  }, [artworkUrl]);

  useEffect(() => {
    if (nowPlayingOpen) nowPlayingCloseRef.current?.focus();
  }, [nowPlayingOpen]);

  const pushView = useCallback((next: View) => {
    setViewStack((stack) => {
      const top = stack[stack.length - 1];
      if (top.kind === next.kind && (next.kind === "search" || ("id" in top && "id" in next && top.id === next.id))) return stack;
      return [...stack, next].slice(-30);
    });
  }, []);

  const goBack = useCallback(() => {
    setViewStack((stack) => (stack.length > 1 ? stack.slice(0, -1) : stack));
  }, []);

  const openArtist = useCallback((id: string) => {
    setTrackMenu(null);
    setNowPlayingOpen(false);
    pushView({ kind: "artist", id });
  }, [pushView, showToast]);

  const openAlbum = useCallback((id: string) => {
    setTrackMenu(null);
    setNowPlayingOpen(false);
    pushView({ kind: "album", id });
  }, [pushView, showToast]);

  const openSearch = useCallback(() => {
    setNowPlayingOpen(false);
    pushView({ kind: "search" });
    window.requestAnimationFrame(() => searchInputRef.current?.focus());
  }, [pushView]);

  const openYoutubeConnect = useCallback(() => {
    setYoutubeError("");
    setYoutubeConnectOpen(true);
  }, []);

  const closeYoutubeConnect = useCallback(() => {
    if (youtube.authorizing) return;
    youtubeFileRequest.current += 1;
    setYoutubeFileLoading(false);
    setYoutubeClientJson("");
    setYoutubeClientFile("");
    setYoutubeFileError("");
    setYoutubeKey("");
    setYoutubeConnectOpen(false);
  }, [youtube.authorizing]);

  const selectPlaylist = useCallback((playlist: Playlist) => {
    setSelectedPlaylistId(playlist.id);
    setSelectedTrackId(null);
    setViewStack([{ kind: "playlist" }]);
  }, []);

  const openVideo = useCallback(async (video: VideoPreview) => {
    const state = playbackCoordinator.getSnapshot();
    if (state.route?.track.source === "youtube-music") await youtubeTransport.pause();
    else if (state.status === "playing") await runAction(() => playbackCoordinator.togglePlayback());
    setVideoPreview(video);
  }, [runAction]);

  const openYandexClip = useCallback((clip: { playerId: string; title: string }) => {
    setTrackMenu(null);
    void openVideo({ playerId: clip.playerId, title: clip.title });
  }, [openVideo]);

  const startProviderTrack = useCallback(async (track: Track, context?: PlaybackContext) => {
    if (track.source === "yandex" && yandexAdapter.getStoreSnapshot().connection.status !== "connected") {
      showToast("Подключите Яндекс Музыку для воспроизведения.");
      setYandexDialogOpen(true);
      return false;
    }
    setSelectedTrackId(track.id);
    const connection = track.source === "yandex"
      ? yandexAdapter.getStoreSnapshot().connection
      : track.source === "vk" ? vkAdapter.getStoreSnapshot().connection
      : track.source === "youtube-music" ? youtubePlaybackConnection : spotifyAdapter.getStoreSnapshot().connection;
    if (track.source === "vk" && track.availability !== "available") {
      showToast("VK не предоставил поток. В меню трека можно открыть его в VK.");
      return;
    }
    await playbackCoordinator.playProviderTrack(track, connection, context);
    const snapshot = playbackCoordinator.getSnapshot();
    if (snapshot.status === "error" || snapshot.status === "unavailable") showToast(snapshot.message);
    return (snapshot.status === "playing" || (track.source === "youtube-music" && snapshot.status === "idle")) && snapshot.route?.track.id === track.id;
  }, [showToast]);

  const radio = usePersonalRadio(playback, tracksByPlaylist, startProviderTrack, showToast);
  const cancelRadio = radio.cancel;
  const playWithContext = useCallback((track: Track, context?: PlaybackContext) => {
    cancelRadio();
    return startProviderTrack(track, context);
  }, [cancelRadio, startProviderTrack]);

  function startRadio(seed?: Track) {
    setTrackMenu(null);
    const canPlay = (item: Track) => item.availability === "available" && (
      item.source === "spotify" ? spotify.connection.status === "connected" :
      item.source === "yandex" ? yandex.connection.status === "connected" :
      item.source === "vk" ? vk.connection.status === "connected" : item.source === "youtube-music");
    const track = seed ?? [currentTrack, selectedTrack, ...(search.results?.tracks ?? []), ...Object.values(tracksByPlaylist).flat()]
      .find((item): item is Track => !!item && canPlay(item));
    if (!track || !canPlay(track)) {
      showToast("Для волны выберите доступную песню подключённого источника.");
      if (!track) openSearch();
      return;
    }
    void radio.start(track);
  }

  const playTrack = useCallback(async (track: Track, playlist = selectedPlaylist) => {
    const playlistTracks = playlist ? tracksByPlaylist[playlist.id] ?? [] : [];
    let context: PlaybackContext | undefined;
    if (playlist?.source === "youtube-music" && track.source === "youtube-music") {
      const index = playlistTracks.findIndex(item => item.id === track.id);
      if (index >= 0) context = { videoTracks: playlistTracks, offset: index };
    } else if (playlist?.source === track.source && (track.source === "yandex" || track.source === "vk")) {
      const position = track.playlistPosition ?? -1;
      const index = playlistTracks[position]?.id === track.id ? position : playlistTracks.findIndex((item) => item.id === track.id);
      if (index >= 0) context = { uris: playlistTracks.map((item) => item.uri), offset: index };
    } else if (playlist?.source === "spotify" && track.source === "spotify") {
      if (playlist.id === SPOTIFY_LIKED_PLAYLIST_ID) {
        // «Любимые песни» — не контекст Spotify: ставим в очередь окно из URI вокруг выбранного трека
        const index = playlistTracks.findIndex((item) => item.id === track.id);
        if (index >= 0) context = urisContext(playlistTracks, index);
      } else {
        const offset = track.playlistPosition ?? playlistTracks.findIndex((item) => item.id === track.id);
        if (offset >= 0) context = { contextUri: `spotify:playlist:${playlist.nativeId}`, offset };
      }
    }
    await playWithContext(track, context);
  }, [playWithContext, selectedPlaylist, tracksByPlaylist]);

  const playPlaylist = useCallback(async (playlist: Playlist) => {
    const track = tracksByPlaylist[playlist.id]?.find((item) => item.availability === "available");
    if (!track) {
      showToast("В плейлисте пока нет доступных для воспроизведения треков.");
      return;
    }
    await playTrack(track, playlist);
  }, [playTrack, showToast, tracksByPlaylist]);

  const togglePlayer = useCallback(() => runAction(() => {
    if (playbackCoordinator.getSnapshot().route) return playbackCoordinator.togglePlayback();
    if (selectedTrack) return playTrack(selectedTrack);
    showToast("Выберите трек из плейлиста или поиска.");
    return Promise.resolve();
  }), [playTrack, runAction, selectedTrack, showToast]);

  const seekLyricsLine = useCallback(async (positionMs: number) => {
    if (!playbackCoordinator.getSnapshot().route && displayTrack) await playTrack(displayTrack);
    if (playbackCoordinator.getSnapshot().route) {
      await runAction(() => playbackCoordinator.seek(positionMs));
    }
  }, [displayTrack, playTrack, runAction]);

  const writeTrackAction = useCallback(async (action: () => Promise<void>, successMessage: string, source: "spotify" | "yandex" = "spotify") => {
    setTrackMenu(null);
    const connection = (source === "yandex" ? yandexAdapter : spotifyAdapter).getStoreSnapshot().connection;
    if (connection.status !== "connected") {
      showToast(`Сначала подключите ${PROVIDER_NAMES[source]}.`);
      return false;
    }
    try {
      await action();
      showToast(successMessage);
      return true;
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
      return false;
    }
  }, [showToast]);

  const shareTrack = useCallback(async (track: Track) => {
    setTrackMenu(null);
    const url = track.externalUrl ?? (track.source === "yandex"
      ? `https://music.yandex.ru/track/${encodeURIComponent(track.nativeId)}`
      : `https://open.spotify.com/track/${encodeURIComponent(track.nativeId)}`);
    try {
      await navigator.clipboard.writeText(url);
      showToast("Ссылка на трек скопирована.");
    } catch {
      showToast("Не удалось записать ссылку в буфер обмена.");
    }
  }, [showToast]);

  const connectYandex = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    try {
      await yandexAdapter.connect(yandexToken);
      setYandexDialogOpen(false);
      setYandexToken("");
      showToast("Яндекс Музыка подключена · загружаю библиотеку");
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [showToast, yandexToken]);

  const disconnectYandex = useCallback(async () => {
    try {
      if (playbackCoordinator.getSnapshot().route?.track.source === "yandex") playbackCoordinator.clear();
      await yandexAdapter.disconnect();
      setSelectedPlaylistId(null);
      setSelectedTrackId(null);
      showToast("Яндекс Музыка отключена · токен удалён из Windows Credential Manager");
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [showToast]);

  const openYandexOAuth = useCallback(async () => {
    const id = yandexClientId.trim();
    if (!/^[A-Za-z0-9]{10,64}$/.test(id)) {
      showToast("Введите Client ID приложения с oauth.yandex.ru или вставьте готовый токен.");
      return;
    }
    try {
      await invoke("open_external_url", { url: `https://oauth.yandex.ru/authorize?response_type=token&client_id=${id}` });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [showToast, yandexClientId]);

  const connectSpotify = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const id = clientId.trim();
    localStorage.setItem(CLIENT_ID_KEY, id);
    setSettingsOpen(false);
    try {
      await spotifyAdapter.connect(id);
      showToast("Spotify подключён · загружаю библиотеку");
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [clientId, showToast]);

  const disconnectSpotify = useCallback(async () => {
    try {
      await spotifyAdapter.disconnect();
      if (playbackCoordinator.getSnapshot().route?.track.source === "spotify") playbackCoordinator.clear();
      localStorage.removeItem(CLIENT_ID_KEY);
      setClientId("");
      setSelectedPlaylistId(null);
      setSelectedTrackId(null);
      showToast("Spotify отключён · токен удалён из Windows Credential Manager");
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [showToast]);

  const reauthorizeSpotifyScopes = useCallback(async () => {
    try {
      await spotifyAdapter.reauthorizeScopes();
      showToast("Разрешения Spotify обновлены.");
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [showToast]);

  const toggleFullscreen = useCallback(async () => {
    try {
      const appWindow = getCurrentWindow();
      await appWindow.setFullscreen(!(await appWindow.isFullscreen()));
    } catch {
      showToast("Полноэкранный режим доступен в desktop-приложении Tauri.");
    }
  }, [showToast]);

  const controlWindow = (action: "minimize" | "toggleMaximize" | "close") => {
    try {
      const appWindow = getCurrentWindow();
      const request = action === "minimize"
        ? appWindow.minimize()
        : action === "toggleMaximize"
          ? appWindow.toggleMaximize()
          : appWindow.close();
      void request.catch(() => showToast("Управление окном доступно в приложении Tauri."));
    } catch {
      showToast("Управление окном доступно в приложении Tauri.");
    }
  };

  const handleKeyDown = useCallback((event: KeyboardEvent) => {
    if (event.key === "F11") {
      event.preventDefault();
      if (!event.repeat) void toggleFullscreen();
      return;
    }
    if (youtubeConnectOpen) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeYoutubeConnect();
      }
      return;
    }
    if (videoPreview) {
      if (event.key === "Escape") {
        event.preventDefault();
        setVideoPreview(null);
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      openSearch();
      return;
    }
    if (isTextEntryTarget(event.target)) return;
    if (event.key === "Escape") {
      if (trackMenu) {
        event.preventDefault();
        setTrackMenu(null);
      } else if (nowPlayingOpen) {
        event.preventDefault();
        setNowPlayingOpen(false);
      } else if (settingsOpen) {
        event.preventDefault();
        setSettingsOpen(false);
      } else if (vkDialogOpen) {
        event.preventDefault();
        setVkDialogOpen(false);
      } else if (yandexDialogOpen) {
        event.preventDefault();
        setYandexDialogOpen(false);
      }
      return;
    }
    if (settingsOpen || yandexDialogOpen || vkDialogOpen) return;
    if (event.altKey && event.key === "ArrowLeft") {
      event.preventDefault();
      goBack();
      return;
    }
    if (event.key === "/" && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      openSearch();
      return;
    }
    if (event.altKey && event.key.toLowerCase() === "l") {
      event.preventDefault();
      setNowPlayingOpen((open) => !open);
      return;
    }
    if (event.code === "Space") {
      event.preventDefault();
      void togglePlayer();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const current = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-nav-item]") : null;
      const scope = current?.dataset.navItem ?? "track";
      const items = Array.from(document.querySelectorAll<HTMLElement>('[data-nav-item="' + scope + '"]'));
      if (items.length === 0) return;
      const currentIndex = current ? items.indexOf(current) : -1;
      const step = event.key === "ArrowDown" ? 1 : -1;
      const nextIndex = currentIndex < 0 ? (step > 0 ? 0 : items.length - 1) : (currentIndex + step + items.length) % items.length;
      event.preventDefault();
      items[nextIndex].focus();
      return;
    }
    if (event.key === "Enter") {
      const current = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-nav-item]") : null;
      const itemId = current?.dataset.itemId;
      if (current?.dataset.navItem === "playlist") {
        const playlist = allPlaylists.find((item) => item.id === itemId);
        if (playlist) {
          event.preventDefault();
          selectPlaylist(playlist);
        }
      } else if (current?.dataset.navItem === "track" && view.kind === "playlist") {
        const track = filteredTracks.find((item) => item.id === itemId);
        if (track) {
          event.preventDefault();
          void playTrack(track);
        }
      }
    }
  }, [filteredTracks, goBack, nowPlayingOpen, openSearch, playTrack, selectPlaylist, settingsOpen, allPlaylists, toggleFullscreen, togglePlayer, trackMenu, view.kind, yandexDialogOpen, vkDialogOpen, youtubeConnectOpen, closeYoutubeConnect, videoPreview]);

  useEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleKeyDown]);

  const shellStyle = {
    "--accent": accent.accent,
    "--accent-dim": accent.dim,
    "--progress": `${playback.durationMs > 0 ? (playback.positionMs / playback.durationMs) * 100 : 0}%`,
    "--volume": `${Math.round(playerState.volume * 100)}%`,
  } as CSSProperties;
  const playbackTrack = playback.route?.track ?? null;
  const statusText = playback.route ? playback.message : spotify.error || yandex.error || vk.error || spotify.sdkMessage || spotify.connection.summary;
  const browseActions: BrowseActions = {
    playingTrackId: playback.status === "playing" ? playbackTrack?.id : undefined,
    selectedTrackId,
    canGoBack: viewStack.length > 1,
    onBack: goBack,
    onPlay: (track, context) => {
      void playWithContext(track, context).then((playing) => {
        if (playing && view.kind === "search" && track.source !== "youtube-music") setNowPlayingOpen(true);
      });
    },
    onOpenArtist: openArtist,
    onOpenAlbum: openAlbum,
    onOpenExternal: (url) => { void runAction(() => invoke("open_external_url", { url })); },
    onTrackMenu: (track, x, y) => {
      setSelectedTrackId(track.id);
      setTrackMenu({ track, x, y, addingToPlaylist: false });
    },
  };

  return (
    <div className="app-shell" style={shellStyle} data-playing={playback.status === "playing"}>
      <header className="ap-term-bar">
        <div className="ap-dots" aria-hidden="true"><i /><i /><i /></div>
        <div className="term-command" data-tauri-drag-region>
          <span>diniyar@music-aggregator:</span><b>~$</b> ./library
        </div>
        <div className="ap-hint">F11 · Space · Alt+L</div>
        <div className="window-controls" aria-label="Управление окном">
          <button type="button" aria-label="Свернуть" onClick={() => controlWindow("minimize")}>_</button>
          <button type="button" aria-label="Развернуть" onClick={() => controlWindow("toggleMaximize")}>□</button>
          <button type="button" className="window-close" aria-label="Закрыть" onClick={() => controlWindow("close")}>✕</button>
        </div>
      </header>

      <div className="workspace">
        <aside className="sidebar" aria-label="Источники и плейлисты">
          <section className="sidebar-block">
            <h2>$ sources</h2>
            <div className="source-row spotify-source">
              <span className="source-badge">[SP]</span>
              <div className="source-copy">
                <strong>Spotify</strong>
                <span className={"source-status status-" + spotify.connection.status}>
                  {spotify.connection.status === "connected" ? "connected" : spotify.authorizing ? "authorizing" : spotify.connection.status}
                </span>
                {spotify.connection.status === "connected" && <small>{spotify.connection.accountLabel} · {spotify.devices.find((device) => device.is_active)?.name ?? "device pending"}</small>}
              </div>
              {spotify.connection.status === "connected" ? (
                <button className="mini-action" type="button" onClick={() => void disconnectSpotify()}>disconnect</button>
              ) : (
                <button className="connect-action" type="button" disabled={spotify.authorizing} onClick={() => setSettingsOpen(true)}>
                  {spotify.authorizing ? "authorizing…" : "[+ подключить SP]"}
                </button>
              )}
            </div>
            {spotify.connection.status === "connected" && (
              <div className="source-tools">
                <button type="button" onClick={openSearch}>⌕ поиск по Spotify · Ctrl+K</button>
                <button type="button" onClick={() => void runAction(() => spotifyAdapter.reloadPlaylists())}>↻ обновить плейлисты</button>
                <button type="button" onClick={() => void runAction(() => spotifyAdapter.refreshDevices())}>↻ устройства</button>
                <button type="button" disabled={spotify.authorizing} onClick={() => void reauthorizeSpotifyScopes()}>↻ разрешения Spotify</button>
              </div>
            )}
            <div className="source-row spotify-source">
              <span className="source-badge">[YM]</span>
              <div className="source-copy">
                <strong>Яндекс Музыка</strong>
                <span className={"source-status status-" + yandex.connection.status}>
                  {yandex.connection.status === "connected" ? "connected" : yandex.authorizing ? "authorizing" : yandex.connection.status}
                </span>
                {yandex.connection.status === "connected" && <small>{yandex.connection.accountLabel} · unofficial API</small>}
              </div>
              {yandex.connection.status === "connected" ? (
                <button className="mini-action" type="button" onClick={() => void disconnectYandex()}>disconnect</button>
              ) : (
                <button className="connect-action" type="button" disabled={yandex.authorizing} onClick={() => setYandexDialogOpen(true)}>
                  {yandex.authorizing ? "authorizing…" : "[+ подключить YM]"}
                </button>
              )}
            </div>
            {yandex.connection.status === "connected" && (
              <div className="source-tools">
                <button type="button" onClick={() => void runAction(() => yandexAdapter.reloadPlaylists())}>↻ обновить плейлисты YM</button>
              </div>
            )}
            <div className="source-row">
              <span className="source-badge">[VK]</span>
              <div className="source-copy">
                <strong>ВКонтакте</strong>
                <span className={"source-status status-" + vk.connection.status}>{vk.authorizing ? "authorizing" : vk.connection.status}</span>
                {vk.connection.accountLabel && <small>{vk.connection.accountLabel}</small>}
                <small className="vk-source-message">{vk.error || vk.searchError || vk.connection.summary}</small>
              </div>
              {vk.connection.status === "connected" || vk.connection.status === "limited" ? (
                <button className="mini-action" type="button" onClick={() => void runAction(async () => {
                  await vkAdapter.disconnect();
                  if (playbackCoordinator.getSnapshot().route?.track.source === "vk") playbackCoordinator.clear();
                })}>disconnect</button>
              ) : <button className="connect-action" type="button" disabled={vk.authorizing} onClick={() => setVkDialogOpen(true)}>[+ подключить VK]</button>}
            </div>
            {(vk.connection.status === "limited" || (vk.connection.accountLabel && (vk.error || vk.searchError))) && <div className="source-tools">
              <button type="button" onClick={() => void runAction(() => invoke("open_external_url", { url: VK_MUSIC_URL }))}>↗ Открыть в VK</button>
              <button type="button" onClick={() => {
                if (playbackCoordinator.getSnapshot().route?.track.source === "vk") playbackCoordinator.clear();
                setVkDialogOpen(true);
              }}>↻ Переподключить VK</button>
            </div>}
            <div className="source-row">
              <span className="source-badge">[YT]</span>
              <div className="source-copy">
                <strong>YouTube Music</strong>
                <small>{youtube.account?.label ?? (youtube.authorizing ? "Ожидаем вход в Google…" : "Аккаунт Google не подключён")}</small>
              </div>
              {youtube.account ? (
                <button type="button" className="mini-action" aria-haspopup="dialog" onClick={openYoutubeConnect}>Аккаунт</button>
              ) : (
                <button type="button" className="connect-action" aria-haspopup="dialog" onClick={openYoutubeConnect}>Войти через Google</button>
              )}
            </div>
            {youtube.account && <div className="source-tools">
              <button type="button" disabled={youtube.loadingPlaylists} onClick={() => void youtubeMusicAdapter.reloadPlaylists()}>↻ Плейлисты</button>
            </div>}
            {youtube.account && (youtube.error || youtube.account.warning) && (
              <p className="sidebar-message error-text" role="alert">{youtube.error || youtube.account.warning}</p>
            )}
            {youtube.account && !youtube.loadingPlaylists && !youtube.error && youtube.playlists.length === 0 && (
              <p className="sidebar-message">У этого канала нет собственных плейлистов YouTube.</p>
            )}
          </section>

          <section className="playlist-section">
            <div className="radio-controls">
              <button type="button" className="ap-btn" onClick={() => startRadio()}>≈ {radio.label ? "Обновить волну" : "Моя волна"}</button>
              {radio.label && <button type="button" className="ap-btn" aria-label="Остановить волну" onClick={radio.stop}>■</button>}
              {radio.label && <small role="status">{radio.label}</small>}
            </div>
            <h2>$ playlists <span>{allPlaylists.length}</span></h2>
            <nav className="playlist-list" aria-label="Плейлисты">
              {allPlaylists.map((playlist) => (
                <button
                  type="button"
                  className={"playlist-row" + (selectedPlaylist?.id === playlist.id ? " is-selected" : "")}
                  key={playlist.id}
                  data-nav-item="playlist"
                  data-item-id={playlist.id}
                  aria-current={selectedPlaylist?.id === playlist.id ? "page" : undefined}
                  onFocus={() => setSelectedPlaylistId(playlist.id)}
                  onClick={() => selectPlaylist(playlist)}
                >
                  <span className="playlist-caret">{selectedPlaylist?.id === playlist.id ? ">" : " "}</span>
                  <span className="playlist-name">{playlist.name}</span>
                  <span className="provider-badge">{PROVIDER_BADGES[playlist.source]}</span>
                </button>
              ))}
            </nav>
            {(spotify.loadingPlaylists || yandex.loadingPlaylists || vk.loadingPlaylists || youtube.loadingPlaylists) && <div className="sidebar-message">$ loading playlists…</div>}
            {!spotify.loadingPlaylists && !yandex.loadingPlaylists && !vk.loadingPlaylists && !youtube.loadingPlaylists && search.enabled && allPlaylists.length === 0 && (
              <div className="sidebar-message">$ no playlists</div>
            )}
            {!search.enabled && <div className="sidebar-message">$ подключите музыкальный источник, чтобы загрузить библиотеку</div>}
          </section>
          <div className="sidebar-bottom">
            <span className="prompt">&gt;</span> {search.enabled ? "Музыкальная библиотека" : "No connected account"}
          </div>
        </aside>

        <main className="main-panel">
          <form
            className="global-search"
            role="search"
            onSubmit={(event) => {
              event.preventDefault();
              if (search.query.trim()) pushView({ kind: "search" });
              search.submit();
            }}
          >
            <label htmlFor="global-search">&gt; search</label>
            <input
              id="global-search"
              ref={searchInputRef}
              type="search"
              value={search.query}
              onChange={(event) => {
                const value = event.currentTarget.value;
                search.setQuery(value);
                if (value.trim()) pushView({ kind: "search" });
              }}
              placeholder="Поиск музыки · Ctrl+K"
              autoComplete="off"
              spellCheck={false}
              aria-label="Глобальный поиск по музыкальным каталогам"
            />
            {search.query && <button type="button" onClick={() => search.clear()}>очистить</button>}
          </form>
          {scopeProblem && (
            <div className="scope-banner" role="alert">
              <span>
                [!] {spotify.missingScopes.length > 0
                  ? `Токен выдан без разрешений: ${spotify.missingScopes.join(", ")}.`
                  : "Spotify ответил 403: не хватает разрешений (scope)."}{" "}
                Для «Любимых песен» и добавления в плейлист нужны user-library-read/modify и playlist-modify-public/private.
              </span>
              <button className="ap-btn" type="button" disabled={spotify.authorizing} onClick={() => void reauthorizeSpotifyScopes()}>
                {spotify.authorizing ? "waiting…" : "↻ переавторизовать"}
              </button>
            </div>
          )}
          {view.kind === "search" ? (
            <SearchView search={search} actions={browseActions} onConnect={(source) => {
              if (source === "youtube-music") openYoutubeConnect();
              if (source === "spotify") setSettingsOpen(true);
              if (source === "vk") setVkDialogOpen(true);
            }} />
          ) : view.kind === "artist" ? (
            <ArtistView key={view.id} artistId={view.id} actions={browseActions} />
          ) : view.kind === "album" ? (
            <AlbumView key={view.id} albumId={view.id} actions={browseActions} />
          ) : selectedPlaylist ? (
            <div className="playlist-scroll">
              <section className="playlist-header">
                <div className="cover-frame">
                  {selectedPlaylist.artworkUrl
                    ? <img src={selectedPlaylist.artworkUrl} alt="" referrerPolicy="no-referrer" />
                    : <span aria-hidden="true">♪</span>}
                </div>
                <div className="playlist-heading">
                  <span className="playlist-kind">PLAYLIST <span>{PROVIDER_BADGES[selectedPlaylist.source]}</span></span>
                  <h1>{selectedPlaylist.name}</h1>
                  <p><span className="prompt">&gt;</span> {selectedPlaylist.ownerName} · {PROVIDER_NAMES[selectedPlaylist.source]}</p>
                  <div className="playlist-links">
                    {selectedPlaylist.externalUrl && selectedPlaylist.source !== "youtube-music" && <a href={selectedPlaylist.externalUrl} target="_blank" rel="noreferrer">{PROVIDER_NAMES[selectedPlaylist.source]} ↗</a>}
                    <span>{visibleTracks.length} tracks</span>
                    {selectedPlaylist.id !== SPOTIFY_LIKED_PLAYLIST_ID && <button className="playlist-play ap-btn" type="button" disabled={visibleTracks.length === 0 || loadingPlaylistId === selectedPlaylist.id} onClick={() => void playPlaylist(selectedPlaylist)}>▶ Слушать плейлист</button>}
                  </div>
                </div>
              </section>
              <div className="track-search">
                <label htmlFor="track-search">&gt; find</label>
                <input
                  id="track-search"
                  type="search"
                  value={trackSearch}
                  onChange={(event) => setTrackSearch(event.currentTarget.value)}
                  placeholder="название, исполнитель или альбом"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="Поиск по трекам плейлиста"
                />
                {trackSearch && <button type="button" onClick={() => setTrackSearch("")}>очистить</button>}
                <span className="track-search-count">{filteredTracks.length}/{visibleTracks.length}</span>
              </div>
              <div className="track-heading" aria-hidden="true"><span>#</span><span>TRACK</span><span>TIME</span></div>
              <div className="track-list" role="list" aria-label={selectedPlaylist.name}>
                {loadingPlaylistId === selectedPlaylist.id && <div className="empty-state">$ loading tracks…</div>}
                {filteredTracks.map((track) => {
                  const index = visibleTracks.findIndex((item) => item.id === track.id);
                  const isSelected = selectedTrack?.id === track.id;
                  const isPlaying = playbackTrack?.id === track.id && playback.status === "playing";
                  return (
                    <button
                      type="button"
                      role="listitem"
                      className={"track-row" + (isSelected ? " is-selected" : "") + (isPlaying ? " is-playing" : "")}
                      key={track.id}
                      data-nav-item="track"
                      data-item-id={track.id}
                      onFocus={() => setSelectedTrackId(track.id)}
                      onClick={() => void playTrack(track)}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        setSelectedTrackId(track.id);
                        setTrackMenu({ track, x: event.clientX, y: event.clientY, addingToPlaylist: false });
                      }}
                    >
                      <span className="track-number">{isPlaying ? "▶" : String(index + 1).padStart(2, "0")}</span>
                      <span className="track-copy">
                        <strong>{track.title}</strong>
                        <span>{track.artists.join(", ")} · {track.album}</span>
                      </span>
                      <span className="track-duration">{formatTime(track.durationMs)}</span>
                    </button>
                  );
                })}
                {selectedPlaylist && !loadingPlaylistId && visibleTracks.length === 0 && !listError && (
                  <div className="empty-state">$ в плейлисте нет доступных треков</div>
                )}
                {!loadingPlaylistId && visibleTracks.length > 0 && filteredTracks.length === 0 && (
                  <div className="empty-state">$ по запросу «{trackSearch}» ничего не найдено</div>
                )}
                {listError && <div className="empty-state error-text">$ {listError}</div>}
              </div>
            </div>
          ) : (
            <section className="library-empty">
              <div className="empty-mark">[SP]</div>
              <h1>{spotify.connection.status === "connected" ? "Выберите плейлист" : "Музыкальная библиотека"}</h1>
              <p>{spotify.connection.status === "connected"
                ? "Откройте список слева, чтобы загрузить треки."
                : "Подключите Spotify, чтобы загрузить реальные плейлисты и треки."}</p>
              {spotify.connection.status !== "connected" && (
                <button className="ap-btn" type="button" onClick={() => setSettingsOpen(true)}>[+ подключить SP]</button>
              )}
            </section>
          )}
          <div className="main-status-line" role="status" aria-live="polite">
            <span><span className="prompt">&gt;</span> {statusText || spotify.connection.summary}</span>
            <span className="keyboard-hint">↑ ↓ SELECT · ENTER PLAY · SPACE PAUSE · ALT+L NOW PLAYING</span>
          </div>
        </main>
      </div>

      {trackMenu && (
        <div
          className="track-context-menu"
          role="menu"
          aria-label={`Действия: ${trackMenu.track.title}`}
          ref={trackMenuRef}
          style={{ left: Math.max(8, Math.min(trackMenu.x, window.innerWidth - 288)), top: Math.max(8, Math.min(trackMenu.y, window.innerHeight - 320)) }}
          onContextMenu={(event) => event.preventDefault()}
        >
          <div className="track-context-heading">{trackMenu.track.title}</div>
          <button type="button" role="menuitem" onClick={() => startRadio(trackMenu.track)}>≈ Волна по этой песне</button>
          {clips.map((clip) => (
            <button key={clip.id} type="button" role="menuitem" onClick={() => openYandexClip(clip)}>▶ Клип · {clip.title}</button>
          ))}
          {trackMenu.track.source === "youtube-music" ? (
            <button type="button" role="menuitem" onClick={() => {
              const { track } = trackMenu;
              setTrackMenu(null);
              void playWithContext(track);
            }}>▶ Смотреть в плеере</button>
          ) : trackMenu.track.source === "vk" ? (
            <>
              <button type="button" role="menuitem" onClick={() => {
                setTrackMenu(null);
                void runAction(() => invoke("open_external_url", { url: trackMenu.track.externalUrl ?? VK_MUSIC_URL }));
              }}>↗ Открыть в VK</button>
              <button type="button" role="menuitem" onClick={() => void shareTrack(trackMenu.track)}>↗ Поделиться ссылкой</button>
            </>
          ) : trackMenu.track.source === "yandex" ? (
            <>
              {trackMenu.track.artistIds?.map((id, i) => <button key={id} role="menuitem" onClick={() => openArtist("yandex:" + id)}>♪ {trackMenu.track.artists[i]}</button>)}
              {trackMenu.track.albumId && <button role="menuitem" onClick={() => openAlbum("yandex:" + trackMenu.track.albumId)}>▤ Перейти в альбом</button>}
              <button type="button" role="menuitem" disabled={savedTrackIds.has(trackMenu.track.id)} onClick={() => {
                const trackId = trackMenu.track.id;
                void writeTrackAction(() => yandexAdapter.likeTrack(trackMenu.track), "Трек добавлен в «Мне нравится» Яндекс Музыки.", "yandex")
                  .then((saved) => { if (saved) setSavedTrackIds((current) => new Set(current).add(trackId)); });
              }}>
                {savedTrackIds.has(trackMenu.track.id) ? "✓ В «Мне нравится»" : "♡ Мне нравится"}
              </button>
              <button type="button" role="menuitem" onClick={() => void shareTrack(trackMenu.track)}>↗ Поделиться ссылкой</button>
            </>
          ) : (
            <>
          <button type="button" role="menuitem" disabled={savedTrackIds.has(trackMenu.track.id)} onClick={() => {
            const trackId = trackMenu.track.id;
            void writeTrackAction(() => spotifyAdapter.saveTrackToLibrary(trackMenu.track), "Трек добавлен в избранное Spotify.")
              .then((saved) => { if (saved) setSavedTrackIds((current) => new Set(current).add(trackId)); });
          }}>
            {savedTrackIds.has(trackMenu.track.id) ? "✓ В избранном" : "♡ Добавить в избранное"}
          </button>
          <button type="button" role="menuitem" onClick={() => void shareTrack(trackMenu.track)}>↗ Поделиться ссылкой</button>
          {(trackMenu.track.artists.length ? trackMenu.track.artists : [""]).map((artist, index, artists) => (
            <button key={index} type="button" role="menuitem" onClick={() => {
              setTrackMenu(null);
              void runAction(async () => openArtist(await spotifyAdapter.resolveTrackEntity(trackMenu.track, "artist", index)));
            }}>
              ♪ Перейти к артисту{artists.length > 1 ? ` · ${artist}` : ""}
            </button>
          ))}
          <button type="button" role="menuitem" onClick={() => {
            setTrackMenu(null);
            void runAction(async () => openAlbum(await spotifyAdapter.resolveTrackEntity(trackMenu.track, "album")));
          }}>▤ Перейти в альбом</button>
            </>
          )}
          {(trackMenu.track.source === "spotify" || trackMenu.track.source === "yandex") && <>
          <button type="button" role="menuitem" onClick={() => setTrackMenu((current) => current ? { ...current, addingToPlaylist: !current.addingToPlaylist } : null)}>
            {trackMenu.addingToPlaylist ? "‹ Назад" : "+ Добавить в плейлист"}
          </button>
          {trackMenu.addingToPlaylist && (
            <div className="track-context-submenu" role="group" aria-label="Выбрать плейлист">
              {editablePlaylists.map((playlist) => (
                <button key={playlist.id} type="button" role="menuitem" onClick={() => void writeTrackAction(
                  () => playlist.source === "yandex"
                    ? yandexAdapter.addTrackToPlaylist(trackMenu.track, playlist)
                    : spotifyAdapter.addTrackToPlaylist(trackMenu.track, playlist),
                  `«${trackMenu.track.title}» добавлен в «${playlist.name}».`,
                  playlist.source === "yandex" ? "yandex" : "spotify",
                )}>
                  <span>{playlist.name}</span><small>{PROVIDER_BADGES[playlist.source]}</small>
                </button>
              ))}
              {editablePlaylists.length === 0 && <span className="track-context-empty">Нет доступных для редактирования плейлистов</span>}
            </div>
          )}
          </>}
        </div>
      )}

      <footer className="ap-bar" aria-label="Плеер">
        <div className="now-playing">
          <div className="now-playing-art">
            {playbackTrack?.artworkUrl
              ? <img src={playbackTrack.artworkUrl} alt="" referrerPolicy="no-referrer" />
              : <span aria-hidden="true">♪</span>}
          </div>
          <div className="now-playing-copy">
            <strong title={displayTrack?.title}>{displayTrack?.title ?? "Выберите трек"}</strong>
            <span className="now-playing-meta">
              {displayTrack && <span className="provider-badge">{PROVIDER_BADGES[displayTrack.source]}</span>}
              <span className="now-playing-by">{displayTrack ? displayTrack.artists.join(", ") : spotify.connection.summary}</span>
            </span>
          </div>
        </div>

        <div className="player-center">
          <div className="ap-ctrls">
            <button type="button" className={"ap-btn" + (playerState.shuffle ? " active" : "")} onClick={() => void runPlayerAction((adapter) => adapter.setShuffle(!playerState.shuffle))}>⇄ shuffle</button>
            <button type="button" className="ap-btn" onClick={() => void runAction(() => playbackCoordinator.skip(-1))}>⏮ prev</button>
            <button type="button" className="ap-btn ap-play" onClick={() => void togglePlayer()}>
              {playback.status === "playing" ? "❚❚ pause" : "▶ play"}
            </button>
            <button type="button" className="ap-btn" onClick={() => void runAction(() => playbackCoordinator.skip(1))}>next ⏭</button>
          </div>
          <div className="ap-progress-row">
            <span>{formatTime(playback.positionMs)}</span>
            <input
              className="segment-range progress-range"
              type="range"
              min={0}
              max={Math.max(1, playback.durationMs)}
              step={1000}
              value={Math.min(playback.positionMs, playback.durationMs || 1)}
              aria-label="Позиция воспроизведения"
              disabled={!playbackTrack || playback.durationMs <= 0}
              onChange={(event) => void runAction(() => playbackCoordinator.seek(Number(event.currentTarget.value)))}
            />
            <span>{formatTime(playback.durationMs)}</span>
          </div>
          <div className="player-status" aria-live="polite">
            <span className={"status-led status-led-" + playback.status} />
            <span>{providerState}</span>
            <span className="status-divider">·</span>
            <span>{activeSource === "youtube-music" ? "YOUTUBE" : activeSource === "yandex" ? "YANDEX MUSIC · HTML5 AUDIO" : activeSource === "vk" ? "VK · HTML5 AUDIO" : spotify.sdkStatus === "ready" ? "WEB PLAYER" : spotify.devices.find((device) => device.is_active)?.name ?? "SPOTIFY CONNECT"}</span>
            {activeSource === "spotify" && spotify.connection.status === "connected" && <button className="status-refresh" type="button" onClick={() => void runAction(() => spotifyAdapter.refreshDevices())}>↻</button>}
          </div>
        </div>

        <div className="volume-control">
          <button
            className="now-playing-open ap-btn"
            type="button"
            onClick={() => setNowPlayingOpen((open) => !open)}
            aria-label={nowPlayingOpen ? "Закрыть экран Сейчас играет" : "Открыть экран Сейчас играет"}
            title="Сейчас играет · Alt+L"
          >&gt;_</button>
          <span>vol</span>
          <input
            className="segment-range volume-range"
            type="range"
            min={0}
            max={100}
            value={Math.round(playerState.volume * 100)}
            aria-label="Громкость"
            onChange={(event) => void runPlayerAction((adapter) => adapter.setVolume(Number(event.currentTarget.value) / 100))}
          />
          <span>{Math.round(playerState.volume * 100)}%</span>
        </div>
      </footer>

      {nowPlayingOpen && (
        <section
          className="now-playing-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Сейчас играет"
          onContextMenu={(event) => {
            if (!displayTrack) return;
            event.preventDefault();
            setTrackMenu({ track: displayTrack, x: event.clientX, y: event.clientY, addingToPlaylist: false });
          }}
        >
          <div className="now-playing-topline">
            <span><b>&gt;</b> now_playing</span>
            <button ref={nowPlayingCloseRef} className="ap-btn now-playing-close" type="button" aria-label="Закрыть экран Сейчас играет" title="Закрыть · Esc" onClick={() => setNowPlayingOpen(false)}>
              &gt;_
            </button>
          </div>
          <div className="now-playing-stage">
            <div className="artwork-orbit">
              <AsciiArtwork
                accent={accent.accent}
                artworkUrl={artworkUrl}
                vinylArtworkUrl={vinylArtworkUrl}
                title={displayTrack?.title ?? "обложка"}
                playing={playback.status === "playing"}
              />
            </div>
            <div className="now-playing-details">
              <div className="now-playing-kicker">{displayTrack ? PROVIDER_BADGES[displayTrack.source] : "[--]"} · CURRENT TRACK</div>
              <h1>{displayTrack?.title ?? "Ничего не выбрано"}</h1>
              <p className="now-playing-artist">{displayTrack?.artists.join(", ") ?? "Выберите трек из библиотеки"}</p>
              <p className="now-playing-album">{displayTrack?.album ?? selectedPlaylist?.name ?? "Music Aggregator"}</p>
              <div className="now-playing-visualizer" aria-hidden="true">
                {Array.from({ length: 28 }, (_, index) => <i key={index} />)}
              </div>
              <div className="now-playing-live" role="status" aria-live="polite">
                <span className={"status-led status-led-" + playback.status} />
                <strong>{providerState}</strong>
                <span>·</span>
                <span>{playback.message || (spotify.sdkStatus === "ready" ? "Spotify Web Playback SDK" : spotify.sdkMessage || "Spotify Connect")}</span>
              </div>
              {clipTrack?.id === displayTrack?.id && clips.length > 0 && (
                <div className="search-links now-playing-clips" aria-label="Клипы">
                  {clips.map((clip) => (
                    <button className="ap-btn" key={clip.id} type="button" onClick={() => openYandexClip(clip)}>▶ Клип · {clip.title}</button>
                  ))}
                </div>
              )}
              <NowPlayingLyrics track={displayTrack} positionMs={playback.positionMs} onSeek={(positionMs) => void seekLyricsLine(positionMs)} />
            </div>
          </div>
          <div className="now-playing-controls">
            <div className="now-playing-controls-row">
              <button type="button" className={"ap-btn" + (playerState.shuffle ? " active" : "")} onClick={() => void runPlayerAction((adapter) => adapter.setShuffle(!playerState.shuffle))}>⇄ shuffle</button>
              <button type="button" className="ap-btn" onClick={() => void runAction(() => playbackCoordinator.skip(-1))}>⏮ prev</button>
              <button
                type="button"
                className="ap-btn ap-play"
                onClick={() => void togglePlayer()}
              >{playback.status === "playing" ? "❚❚ pause" : "▶ play"}</button>
              <button type="button" className="ap-btn" onClick={() => void runAction(() => playbackCoordinator.skip(1))}>next ⏭</button>
            </div>
            <div className="now-playing-progress">
              <span>{formatTime(playback.positionMs)}</span>
              <input
                className="segment-range progress-range"
                type="range"
                min={0}
                max={Math.max(1, playback.durationMs)}
                step={1000}
                value={Math.min(playback.positionMs, playback.durationMs || 1)}
                aria-label="Позиция воспроизведения"
                disabled={!playbackTrack || playback.durationMs <= 0}
                onChange={(event) => void runAction(() => playbackCoordinator.seek(Number(event.currentTarget.value)))}
              />
              <span>{formatTime(playback.durationMs)}</span>
            </div>
            <div className="now-playing-volume">
              <span>vol</span>
              <input
                className="segment-range volume-range"
                type="range"
                min={0}
                max={100}
                value={Math.round(playerState.volume * 100)}
                aria-label="Громкость"
                onChange={(event) => void runPlayerAction((adapter) => adapter.setVolume(Number(event.currentTarget.value) / 100))}
              />
              <span>{Math.round(playerState.volume * 100)}%</span>
            </div>
          </div>
        </section>
      )}

      {toast && <div className="terminal-toast" role="status" aria-live="polite"><span className="prompt">&gt;</span> {toast}</div>}

      {playbackTrack?.source === "youtube-music" && <YouTubePlayer key={youtubeTransport.sessionId} track={playbackTrack} showVideo={youtubeShowVideo}
        generation={youtubeTransport.generationId} onClose={() => { radio.cancel(); playbackCoordinator.clear(); }} />}

      {videoPreview && (
        <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setVideoPreview(null);
        }}>
          <section className="spotify-dialog youtube-preview" role="dialog" aria-modal="true" aria-labelledby="youtube-preview-title">
            <div className="dialog-titlebar">
              <span className="ap-dots"><i /><i /><i /></span><span>Яндекс Музыка</span>
              <button type="button" autoFocus aria-label="Закрыть" onClick={() => setVideoPreview(null)}>✕</button>
            </div>
            <h2 id="youtube-preview-title">{videoPreview.title}</h2>
            <iframe key={videoPreview.playerId} title={videoPreview.title}
              src={`https://frontend.vh.yandex.ru/player/${videoPreview.playerId}`}
              referrerPolicy="strict-origin-when-cross-origin" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowFullScreen />
          </section>
        </div>
      )}

      {youtubeConnectOpen && (
        <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) closeYoutubeConnect();
        }}>
          <section className="spotify-dialog youtube-dialog" role="dialog" aria-modal="true" aria-labelledby="youtube-dialog-title">
            <div className="dialog-titlebar">
              <span className="ap-dots"><i /><i /><i /></span><span>youtube://connect</span>
              <button type="button" autoFocus aria-label="Закрыть" disabled={youtube.authorizing} onClick={closeYoutubeConnect}>✕</button>
            </div>
            <h2 id="youtube-dialog-title">YouTube · Вход через Google</h2>
            <label className="youtube-video-toggle">
              <input type="checkbox" checked={youtubeShowVideo} onChange={(event) => { writeShowYoutubeVideo(event.currentTarget.checked); setYoutubeShowVideo(event.currentTarget.checked); }} />
              {" "}Показывать окно с видео (по умолчанию только звук)
            </label>
            {youtube.account ? (
              <>
                <p>Подключён канал «{youtube.account.label}». Его плейлисты появятся в левой панели.</p>
                <button className="ap-btn" type="button" onClick={() => {
                  setYoutubeError("");
                  void youtubeMusicAdapter.disconnect().then(() => {
                    void invoke<boolean>("youtube_oauth_configured").then(setYoutubeConfigured, (error: unknown) => setYoutubeError(String(error)));
                  }, (error: unknown) => setYoutubeError(String(error)));
                }}>Отключить аккаунт</button>
              </>
            ) : (
              <form className="youtube-key" onSubmit={(event) => {
                event.preventDefault();
                setYoutubeError("");
                void youtubeMusicAdapter.connect(youtubeClientJson).then(() => {
                  if (youtubeMusicAdapter.getStoreSnapshot().account) {
                    setYoutubeConfigured(true);
                    setYoutubeClientJson("");
                    setYoutubeClientFile("");
                  }
                });
              }}>
                <p>Google откроет окно согласия в системном браузере. После подтверждения плеер получит ответ автоматически.</p>
                {youtubeConfigured
                  ? <small>Клиент Google уже настроен. При необходимости можно выбрать другой файл.</small>
                  : <small>Включите YouTube Data API v3 и скачайте JSON OAuth-клиента типа Desktop app.</small>}
                <small>При ошибке 403 access_denied добавьте выбранный аккаунт в «Тестовые пользователи» в том же проекте Google Cloud и повторите вход.</small>
                <label htmlFor="youtube-client-file">Файл OAuth-клиента Google {youtubeConfigured && "(необязательно)"}</label>
                <input id="youtube-client-file" type="file" accept=".json,application/json" disabled={youtube.authorizing} onChange={(event) => {
                  const input = event.currentTarget;
                  const file = input.files?.[0];
                  const request = ++youtubeFileRequest.current;
                  setYoutubeFileLoading(false);
                  setYoutubeClientJson("");
                  setYoutubeClientFile("");
                  setYoutubeFileError("");
                  if (!file) return;
                  if (file.size > 16384) {
                    input.value = "";
                    setYoutubeFileError("Скачайте JSON клиента типа Desktop app из Google Cloud.");
                    return;
                  }
                  setYoutubeFileLoading(true);
                  void file.text().then(async (value) => {
                    if (request !== youtubeFileRequest.current) return;
                    await invoke("youtube_validate_oauth_client", { clientJson: value });
                    if (request !== youtubeFileRequest.current) return;
                    setYoutubeClientJson(value);
                    setYoutubeClientFile(file.name);
                  }).catch((error: unknown) => {
                    if (request !== youtubeFileRequest.current) return;
                    input.value = "";
                    setYoutubeFileError(typeof error === "string" ? error : "Не удалось прочитать файл OAuth-клиента.");
                  }).finally(() => {
                    if (request === youtubeFileRequest.current) setYoutubeFileLoading(false);
                  });
                }} />
                {youtubeClientFile && <small>Выбран файл {youtubeClientFile}</small>}
                {youtubeFileError && <div className="dialog-error" role="alert">{youtubeFileError}</div>}
                <div className="dialog-actions">
                  <button className="inline-link" type="button" onClick={() => browseActions.onOpenExternal("https://console.cloud.google.com/apis/library/youtube.googleapis.com")}>Включить API ↗</button>
                  <button className="inline-link" type="button" onClick={() => browseActions.onOpenExternal("https://console.cloud.google.com/auth/clients")}>Создать OAuth-клиент ↗</button>
                  <button className="inline-link" type="button" onClick={() => browseActions.onOpenExternal("https://console.cloud.google.com/auth/audience")}>Тестовые пользователи ↗</button>
                  {youtube.authorizing && <button className="ap-btn" type="button" onClick={() => {
                    void invoke("youtube_cancel_connect").catch((error: unknown) => setYoutubeError(String(error)));
                  }}>Отменить вход</button>}
                  <button className="ap-btn ap-play" type="submit" disabled={youtube.authorizing || youtubeFileLoading || (!youtubeConfigured && !youtubeClientJson.trim())}>
                    {youtube.authorizing ? "Ожидаем Google…" : "Продолжить в браузере ↗"}
                  </button>
                </div>
              </form>
            )}
            {youtube.error && <div className="dialog-error" role="alert">{youtube.error}</div>}
            <details className="youtube-key">
              <summary>{youtubeEnabled ? "Ключ поиска YouTube сохранён" : "Поиск YouTube без входа"}</summary>
              <form onSubmit={(event) => {
                event.preventDefault();
                setYoutubeError("");
                void invoke("youtube_set_key", { apiKey: youtubeKey.trim() }).then(() => {
                  setYoutubeEnabled(true);
                  setYoutubeKey("");
                  if (youtubeEnabled || youtube.account) search.submit();
                }, (error: unknown) => setYoutubeError(String(error)));
              }}>
                <label htmlFor="youtube-api-key">Ключ YouTube Data API v3</label>
                <input id="youtube-api-key" type="password" autoComplete="off" value={youtubeKey} onChange={(event) => setYoutubeKey(event.target.value)} />
                <div className="search-links">
                  <button className="ap-btn" type="submit" disabled={!youtubeKey.trim()}>Сохранить</button>
                  {youtubeEnabled && <button className="ap-btn" type="button" onClick={() => {
                    setYoutubeError("");
                    void invoke("youtube_set_key", { apiKey: null }).then(() => setYoutubeEnabled(false), (error: unknown) => setYoutubeError(String(error)));
                  }}>Удалить ключ</button>}
                  <button className="inline-link" type="button" onClick={() => browseActions.onOpenExternal("https://console.cloud.google.com/apis/library/youtube.googleapis.com")}>Включить API ↗</button>
                </div>
              </form>
            </details>
            {youtubeError && <div className="dialog-error" role="alert">{youtubeError}</div>}
          </section>
        </div>
      )}

      {vkDialogOpen && (
        <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !vk.authorizing) setVkDialogOpen(false);
        }}>
          <form className="spotify-dialog" role="dialog" aria-modal="true" aria-labelledby="vk-dialog-title" onSubmit={(event) => {
            event.preventDefault();
            setVkOAuthError("");
            void vkAdapter.connect(vkToken).then(() => {
              setVkToken("");
              const { connection, playlists } = vkAdapter.getStoreSnapshot();
              if (connection.status === "connected" || connection.status === "limited") {
                setVkDialogOpen(false);
                if (playlists[0]) selectPlaylist(playlists[0]);
              }
            }).catch((error: unknown) => setVkOAuthError(error instanceof Error ? error.message : String(error)));
          }}>
            <div className="dialog-titlebar"><span className="ap-dots"><i /><i /><i /></span><span>vk://connect</span><button type="button" aria-label="Закрыть" onClick={() => { setVkToken(""); setVkDialogOpen(false); }}>✕</button></div>
            <h2 id="vk-dialog-title">Подключить ВКонтакте</h2>
            <p>Откройте OAuth для своего приложения VK с доступом к аудио. После авторизации вставьте access_token или полный адрес перенаправления с токеном. Токен хранится в Windows Credential Manager.</p>
            <label htmlFor="vk-token">Токен или redirect-URL</label>
            <input id="vk-token" type="password" autoComplete="off" autoFocus value={vkToken} onChange={(event) => setVkToken(event.target.value)} />
            <label htmlFor="vk-client-id">ID своего приложения VK</label>
            <input id="vk-client-id" inputMode="numeric" value={vkClientId} onChange={(event) => {
              setVkClientId(event.target.value);
              setVkOAuthError("");
            }} />
            <div className="dialog-actions">
              <button className="ap-btn" type="button" onClick={() => {
                const id = vkClientId.trim() || import.meta.env.VITE_VK_CLIENT_ID?.trim();
                if (!id || !/^\d+$/.test(id)) {
                  setVkOAuthError("Введите числовой Client ID своего приложения VK или вставьте готовый токен.");
                  return;
                }
                if (id === VK_BLOCKED_CLIENT_ID) {
                  setVkOAuthError(VK_BLOCKED_APPLICATION_MESSAGE);
                  return;
                }
                setVkOAuthError("");
                const url = `https://oauth.vk.ru/authorize?client_id=${id}&display=page&redirect_uri=https://oauth.vk.com/blank.html&scope=audio,offline&response_type=token&v=5.131`;
                void invoke("open_external_url", { url }).catch((error: unknown) => {
                  const message = error instanceof Error ? error.message : String(error);
                  setVkOAuthError(`Не удалось открыть VK OAuth. ${message}`);
                });
              }}>↗ Открыть VK OAuth</button>
              <button className="ap-btn ap-play" type="submit" disabled={vk.authorizing || !vkToken.trim()}>{vk.authorizing ? "checking…" : "connect"}</button>
            </div>
            <button className="inline-link" type="button" onClick={() => {
              void invoke("open_external_url", { url: VK_MUSIC_URL }).catch((error: unknown) => {
                setVkOAuthError(`Не удалось открыть VK Музыку. ${String(error)}`);
              });
            }}>↗ Открыть VK Музыку в браузере</button>
            {vkOAuthError && <div className="dialog-error" role="alert">{vkOAuthError}</div>}
            {vk.error && <div className="dialog-error" role="alert">{vk.error}</div>}
          </form>
        </div>
      )}

      {yandexDialogOpen && (
        <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setYandexDialogOpen(false);
        }}>
          <form className="spotify-dialog" role="dialog" aria-modal="true" aria-labelledby="yandex-dialog-title" onSubmit={(event) => void connectYandex(event)}>
            <div className="dialog-titlebar"><span className="ap-dots"><i /><i /><i /></span><span>yandex://connect</span><button type="button" aria-label="Закрыть" onClick={() => setYandexDialogOpen(false)}>✕</button></div>
            <h2 id="yandex-dialog-title">Подключить Яндекс Музыку</h2>
            <p>Вставьте OAuth-токен Яндекса (можно целиком redirect-URL с <code>#access_token=…</code>). Токен проверяется через <code>/account/status</code> и хранится в Windows Credential Manager; запросы к Music API идут через Rust, интерфейс токен не видит. API неофициальный и может измениться.</p>
            <label htmlFor="yandex-token">OAuth-токен</label>
            <input
              id="yandex-token"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={yandexToken}
              onChange={(event) => setYandexToken(event.currentTarget.value)}
              placeholder="y0_… или https://…#access_token=…"
              required
            />
            <label htmlFor="yandex-client-id" style={{ marginTop: 14 }}>Client ID приложения (необязательно)</label>
            <input
              id="yandex-client-id"
              autoComplete="off"
              spellCheck={false}
              value={yandexClientId}
              onChange={(event) => setYandexClientId(event.currentTarget.value)}
              placeholder="для кнопки «открыть OAuth Яндекса»"
            />
            <div className="redirect-note">Вход через Яндекс ID сам по себе не гарантирует доступ к Music API: приложение должно быть допущено к Яндекс Музыке.</div>
            <div className="dialog-actions">
              <button className="ap-btn" type="button" onClick={() => setYandexDialogOpen(false)}>cancel</button>
              <button className="ap-btn" type="button" onClick={() => void openYandexOAuth()}>открыть OAuth Яндекса ↗</button>
              <button className="ap-btn ap-play" type="submit" disabled={yandex.authorizing || !yandexToken.trim()}>{yandex.authorizing ? "checking…" : "connect"}</button>
            </div>
            {yandex.error && <div className="dialog-error" role="alert">&gt; {yandex.error}</div>}
          </form>
        </div>
      )}

      {settingsOpen && (
        <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setSettingsOpen(false);
        }}>
          <form className="spotify-dialog" role="dialog" aria-modal="true" aria-labelledby="spotify-dialog-title" onSubmit={(event) => void connectSpotify(event)}>
            <div className="dialog-titlebar"><span className="ap-dots"><i /><i /><i /></span><span>spotify://connect</span><button type="button" aria-label="Закрыть" onClick={() => setSettingsOpen(false)}>✕</button></div>
            <h2 id="spotify-dialog-title">Подключить Spotify</h2>
            <p>Введите Client ID приложения из Spotify Developer Dashboard. Client Secret не нужен: используется Authorization Code with PKCE.</p>
            <label htmlFor="spotify-client-id">Client ID</label>
            <input
              id="spotify-client-id"
              autoComplete="off"
              spellCheck={false}
              value={clientId}
              onChange={(event) => setClientId(event.currentTarget.value)}
              placeholder="xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
              required
            />
            <div className="redirect-note">Добавьте Redirect URI в настройках Spotify:<code>http://127.0.0.1:43821/callback</code></div>
            <div className="dialog-actions">
              <button className="ap-btn" type="button" onClick={() => setSettingsOpen(false)}>cancel</button>
              <button className="ap-btn ap-play" type="submit" disabled={spotify.authorizing}>{spotify.authorizing ? "waiting…" : "authorize Spotify ↗"}</button>
            </div>
            {spotify.error && <div className="dialog-error" role="alert">&gt; {spotify.error}</div>}
          </form>
        </div>
      )}
    </div>
  );
}

export default App;
