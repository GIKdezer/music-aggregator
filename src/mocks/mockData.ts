import type {
  Playlist,
  ProviderCapabilities,
  ProviderConnection,
  ProviderId,
  Track,
} from "../domain/models";

const mockMetadataOnly: ProviderCapabilities = {
  canListPlaylists: false,
  canLoadTracks: false,
  canPlay: false,
  canPause: false,
  canSeek: false,
  canControlExternalPlayer: false,
};

const disconnectedCapabilities: ProviderCapabilities = {
  canListPlaylists: false,
  canLoadTracks: false,
  canPlay: false,
  canPause: false,
  canSeek: false,
  canControlExternalPlayer: false,
};

export const mockConnections: ProviderConnection[] = [
  {
    providerId: "spotify",
    status: "disconnected",
    accountLabel: "mock cache",
    summary: "OAuth / SDK не подключены · показан fixture",
    capabilities: disconnectedCapabilities,
  },
  {
    providerId: "yandex",
    status: "limited",
    accountLabel: "mock cache",
    summary: "только fixture-метаданные · transport не подключён",
    capabilities: mockMetadataOnly,
  },
  {
    providerId: "vk",
    status: "disconnected",
    accountLabel: "mock cache",
    summary: "OAuth / audio transport не подключены",
    capabilities: disconnectedCapabilities,
  },
];

const makeTrack = (
  source: ProviderId,
  nativeId: string,
  title: string,
  artists: string[],
  album: string,
  durationMs: number,
  availability: Track["availability"] = "available",
): Track => ({
  id: source + ":" + nativeId,
  source,
  nativeId,
  uri: source + ":track:" + nativeId,
  title,
  artists,
  album,
  durationMs,
  availability,
});

export const mockTracks: Track[] = [
  makeTrack("spotify", "sp-001", "Night Drive", ["Chromatics"], "Kill for Love", 356000),
  makeTrack("spotify", "sp-002", "A Walk", ["Tycho"], "Dive", 316000),
  makeTrack("spotify", "sp-003", "Open Eye Signal", ["Jon Hopkins"], "Immunity", 478000),
  makeTrack("spotify", "sp-004", "Kerala", ["Bonobo"], "Migration", 213000),
  makeTrack("spotify", "sp-005", "Midnight City", ["M83"], "Hurry Up, We're Dreaming", 244000),
  makeTrack("spotify", "sp-006", "Weightless", ["Marconi Union"], "Ambient Transmissions Vol. 2", 485000),
  makeTrack("spotify", "sp-007", "Sunset Lover", ["Petit Biscuit"], "Presence", 237000),
  makeTrack("spotify", "sp-008", "Innerbloom", ["RÜFÜS DU SOL"], "Bloom", 578000),

  makeTrack("yandex", "ym-101", "Нежность", ["Молчат Дома"], "Этажи", 265000, "metadata-only"),
  makeTrack("yandex", "ym-102", "Кассета", ["Буерак"], "Корни", 211000, "metadata-only"),
  makeTrack("yandex", "ym-103", "Тоска", ["Аигел"], "1190", 231000, "metadata-only"),
  makeTrack("yandex", "ym-104", "Судно", ["Молчат Дома"], "Этажи", 161000, "metadata-only"),
  makeTrack("yandex", "ym-105", "Плак-Плак", ["Дайте танк (!)"], "Человеко-часы", 223000, "metadata-only"),

  makeTrack("vk", "vk-201", "Лето", ["Дельфин"], "Юность", 248000, "metadata-only"),
  makeTrack("vk", "vk-202", "Снег", ["АукцЫон"], "Птица", 294000, "metadata-only"),
  makeTrack("vk", "vk-203", "Линия жизни", ["Сплин"], "Гранатовый альбом", 238000, "metadata-only"),
  makeTrack("vk", "vk-204", "Город", ["Animal ДжаZ"], "Шаг вдох", 276000, "metadata-only"),
  makeTrack("vk", "vk-205", "Корабли", ["Мумий Тролль"], "Морская", 263000, "metadata-only"),
];

export const mockPlaylists: Playlist[] = [
  {
    id: "sp:playlist:after-hours",
    source: "spotify",
    nativeId: "after-hours",
    name: "After Hours",
    ownerName: "demo_user",
    description: "Ночной маршрут · электронное и медленное",
    trackIds: ["spotify:sp-001", "spotify:sp-002", "spotify:sp-003", "spotify:sp-004", "spotify:sp-005", "spotify:sp-006"],
    isPrivate: true,
    capabilities: disconnectedCapabilities,
  },
  {
    id: "sp:playlist:slow-motion",
    source: "spotify",
    nativeId: "slow-motion",
    name: "Slow Motion",
    ownerName: "demo_user",
    description: "Спокойный темп",
    trackIds: ["spotify:sp-002", "spotify:sp-006", "spotify:sp-007", "spotify:sp-008"],
    capabilities: disconnectedCapabilities,
  },
  {
    id: "yandex:playlist:indie",
    source: "yandex",
    nativeId: "indie",
    name: "Русский инди",
    ownerName: "Локальный кэш",
    description: "Сохранённая копия списка",
    trackIds: ["yandex:ym-101", "yandex:ym-102", "yandex:ym-103", "yandex:ym-104"],
    capabilities: mockMetadataOnly,
  },
  {
    id: "yandex:playlist:quiet",
    source: "yandex",
    nativeId: "quiet",
    name: "Тихая ночь",
    ownerName: "Локальный кэш",
    description: "Недоступно для запуска в демо",
    trackIds: ["yandex:ym-104", "yandex:ym-105"],
    capabilities: mockMetadataOnly,
  },
  {
    id: "vk:playlist:favorites",
    source: "vk",
    nativeId: "favorites",
    name: "Моя музыка",
    ownerName: "Сохранённые данные",
    description: "Локальный кэш · источник отключён",
    trackIds: ["vk:vk-201", "vk:vk-202", "vk:vk-203"],
    capabilities: disconnectedCapabilities,
  },
  {
    id: "vk:playlist:rock",
    source: "vk",
    nativeId: "rock",
    name: "Гитарная полка",
    ownerName: "Сохранённые данные",
    description: "Локальный кэш · источник отключён",
    trackIds: ["vk:vk-203", "vk:vk-204", "vk:vk-205"],
    capabilities: disconnectedCapabilities,
  },
];

export function getTracksForPlaylist(playlist: Playlist): Track[] {
  const tracksById = new Map(mockTracks.map((item) => [item.id, item]));
  return playlist.trackIds
    .map((trackId) => tracksById.get(trackId))
    .filter((item): item is Track => item !== undefined);
}

export function getConnection(providerId: ProviderId): ProviderConnection {
  const connection = mockConnections.find((item) => item.providerId === providerId);
  if (!connection) {
    throw new Error("Unknown mock provider: " + providerId);
  }
  return connection;
}

