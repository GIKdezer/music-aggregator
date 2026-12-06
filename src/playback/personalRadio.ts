import type { Track } from "../domain/models";
import { spotifyAdapter } from "../providers/spotify/SpotifyAdapter";
import { yandexAdapter } from "../providers/yandexMusic/YandexMusicAdapter";
import { searchYouTube } from "../providers/youtubeMusic/YouTubeMusicAdapter";
import { vkAdapter } from "../providers/vk/VkAdapter";

type Listen = Pick<Track, "id" | "source" | "artists">;
const historyKey = "music-aggregator.radio.recent";
function history(): Listen[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(historyKey) ?? "[]");
    return Array.isArray(saved) ? saved.filter(item => item && typeof item.id === "string"
      && Array.isArray(item.artists) && item.artists.every((name: unknown) => typeof name === "string")).slice(0, 60) : [];
  } catch { return []; }
}

export function rememberListen({id, source, artists}: Track) {
  try { localStorage.setItem(historyKey, JSON.stringify([{id, source, artists}, ...history().filter(item => item.id !== id)].slice(0, 60))); }
  catch { /* Хранилище истории необязательно для воспроизведения. */ }
}

export async function radioBatch(seed: Track, library: Track[], excluded: Set<string>) {
  const recent = history().filter(item => item.source === seed.source);
  const libraryTracks = library.filter(item => item.source === seed.source && item.availability === "available");
  const normalize = (name: string) => name.toLocaleLowerCase().replace(/(?:\s*-\s*topic|vevo)$/i, "").trim();
  const artists = new Set(seed.artists.map(normalize));
  const matches = (track: Track) => track.artists.some(name => artists.has(normalize(name)));
  const collaborators = libraryTracks.filter(matches).flatMap(track => track.artists).filter(name => !artists.has(normalize(name)));
  const queryArtists = [...new Set([...seed.artists, ...collaborators])];
  const similar = seed.source === "yandex" ? await yandexAdapter.similarTracks(seed).catch(() => []) : [];
  const recommended = new Set(similar.map(item => item.id));
  const pool = new Map([...libraryTracks.filter(matches), ...similar].map(item => [item.id, item]));
  let failure: unknown;
  for (const artist of queryArtists.slice(0, 3)) {
    if ([...pool.keys()].filter(id => !excluded.has(id) && id !== seed.id).length >= 40) break;
    try {
      let offset = 0;
      for (let page = 0; page < 6; page++) {
        const results = seed.source === "spotify" ? await spotifyAdapter.search('artist:"' + artist.replace(/"/g, "") + '"', offset)
          : seed.source === "youtube-music" ? await searchYouTube(artist)
          : seed.source === "vk" ? await vkAdapter.search(artist) : await yandexAdapter.search(artist);
        for (const track of results.tracks) {
          if (track.artists.some(name => normalize(name) === normalize(artist))) pool.set(track.id, track);
        }
        if (!results.moreTracks || results.nextTrackOffset <= offset) break;
        offset = results.nextTrackOffset;
      }
    } catch (error) { failure = error; }
  }
  const played = new Set(recent.map(item => item.id));
  const ranked = [...pool.values()].filter(item => item.availability === "available" && item.id !== seed.id && !excluded.has(item.id))
    .map(track => ({track, score: (recommended.has(track.id) ? 3 : matches(track) ? 2 : 1)
      + Number(!!seed.albumId && seed.albumId === track.albumId) * 0.4 - Number(played.has(track.id)) + Math.random() * 0.5}))
    .sort((a, b) => b.score - a.score);
  if (!ranked.length && failure) throw failure;
  return ranked.slice(0, 40).map(item => item.track);
}
