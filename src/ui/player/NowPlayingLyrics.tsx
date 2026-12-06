import { useEffect, useMemo, useRef, useState } from "react";
import type { Track } from "../../domain/models";

const LRCLIB_API = "https://lrclib.net/api";
// Онлайн-тексты отправляют название, исполнителя, альбом и длительность на сторонний сервис, поэтому включаются явно.
const LYRICS_ONLINE_KEY = "music-aggregator.lyrics-online";
function readLyricsConsent(): boolean {
  try { return localStorage.getItem(LYRICS_ONLINE_KEY) === "1"; } catch { return false; }
}
function writeLyricsConsent(value: boolean) {
  try { if (value) localStorage.setItem(LYRICS_ONLINE_KEY, "1"); else localStorage.removeItem(LYRICS_ONLINE_KEY); } catch { /* хранилище недоступно */ }
}
const translationCache = new Map<string, Promise<string[]>>();

interface LyricsRecord {
  trackName: string;
  artistName: string;
  duration: number;
  plainLyrics: string | null;
  syncedLyrics: string | null;
}

interface LyricLine {
  timeMs: number;
  text: string;
}

type LyricsResult =
  | { kind: "synced"; lines: LyricLine[] }
  | { kind: "plain"; text: string }
  | { kind: "missing" };

type TranslationMode = 0 | 1 | 2;

function parseLrc(value: string): LyricLine[] {
  let metadataOffsetMs = 0;
  const parsed: LyricLine[] = [];

  for (const rawLine of value.split(/\r?\n/)) {
    const offsetTag = rawLine.match(/^\[offset:([+-]?\d+)\]/i);
    if (offsetTag) {
      metadataOffsetMs = Number(offsetTag[1]);
      continue;
    }
    const text = rawLine.replace(/\[\d{2}:\d{2}(?:[.:]\d{1,3})?\]/g, "").trim();
    const matches = [...rawLine.matchAll(/\[(\d{2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    for (const match of matches) {
      const fraction = match[3] ? Number(`0.${match[3]}`) : 0;
      const timeMs = (Number(match[1]) * 60 + Number(match[2]) + fraction) * 1000;
      parsed.push({ timeMs, text });
    }
  }

  return parsed
    .map((line) => ({ ...line, timeMs: Math.max(0, line.timeMs - metadataOffsetMs) }))
    .sort((a, b) => a.timeMs - b.timeMs);
}

function normalize(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

async function requestJson<T>(url: string, signal?: AbortSignal): Promise<{ response: Response; data: T | null }> {
  const response = await fetch(url, { signal, headers: { Accept: "application/json" } });
  const data = await response.json().catch(() => null) as T | null;
  return { response, data };
}

function bestSearchMatch(records: LyricsRecord[], track: Track): LyricsRecord | null {
  const title = normalize(track.title);
  const artists = track.artists.map(normalize);
  const targetDuration = Math.round(track.durationMs / 1000);
  const scored = records.map((record) => {
    const candidateTitle = normalize(record.trackName);
    const candidateArtist = normalize(record.artistName);
    const titleMatch = candidateTitle === title;
    const artistMatch = Boolean(candidateArtist) && artists.some((artist) => artist && (candidateArtist === artist || candidateArtist.includes(artist) || artist.includes(candidateArtist)));
    const durationDelta = Math.abs(record.duration - targetDuration);
    return { record, titleMatch, artistMatch, durationDelta, score: (titleMatch ? 4 : 0) + (artistMatch ? 3 : 0) + (durationDelta <= 2 ? 3 : durationDelta <= 8 ? 1 : 0) };
  });
  scored.sort((a, b) => b.score - a.score || a.durationDelta - b.durationDelta);
  const top = scored[0];
  return top && top.titleMatch && (top.artistMatch || top.durationDelta <= 2) ? top.record : null;
}

async function findLyrics(track: Track, signal: AbortSignal): Promise<LyricsResult> {
  const duration = Math.round(track.durationMs / 1000);
  if (!track.title.trim() || !track.artists[0]?.trim()) return { kind: "missing" };

  const signature = new URLSearchParams({ track_name: track.title, artist_name: track.artists[0] });
  if (track.album) signature.set("album_name", track.album);
  if (duration >= 1 && duration <= 3600) signature.set("duration", String(duration));

  const exact = await requestJson<LyricsRecord>(`${LRCLIB_API}/get?${signature}`, signal);
  let record: LyricsRecord | null = exact.response.ok ? exact.data : null;
  if (!exact.response.ok && exact.response.status !== 404) {
    throw new Error(exact.response.status === 429 ? "LRCLIB: слишком частые запросы, попробуйте позже." : `LRCLIB ответил ${exact.response.status}.`);
  }

  if (!record) {
    const search = new URLSearchParams({ track_name: track.title, artist_name: track.artists[0] });
    const result = await requestJson<LyricsRecord[]>(`${LRCLIB_API}/search?${search}`, signal);
    if (!result.response.ok) {
      throw new Error(result.response.status === 429 ? "LRCLIB: слишком частые запросы, попробуйте позже." : `LRCLIB ответил ${result.response.status}.`);
    }
    record = bestSearchMatch(Array.isArray(result.data) ? result.data : [], track);
  }

  if (!record) return { kind: "missing" };
  const synced = record.syncedLyrics ? parseLrc(record.syncedLyrics) : [];
  if (synced.length > 0) return { kind: "synced", lines: synced };
  if (record.plainLyrics?.trim()) return { kind: "plain", text: record.plainLyrics.trim() };
  return { kind: "missing" };
}

function sourceLines(result: LyricsResult): string[] {
  if (result.kind === "synced") return result.lines.map((line) => line.text);
  if (result.kind === "plain") return result.text.split(/\r?\n/);
  return [];
}

function isRussian(lines: string[]): boolean {
  const text = lines.join(" ");
  const cyrillic = (text.match(/[\u0400-\u04ff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z\u00c0-\u024f]/g) ?? []).length;
  return cyrillic > 0 && cyrillic >= (cyrillic + latin) * 0.6;
}

async function googleTranslate(text: string): Promise<string> {
  const query = new URLSearchParams({ client: "gtx", sl: "auto", tl: "ru", dt: "t", q: text });
  const { response, data } = await requestJson<unknown>(`https://translate.googleapis.com/translate_a/single?${query}`);
  if (!response.ok || !Array.isArray(data) || !Array.isArray(data[0])) throw new Error(`Google Translate ответил ${response.status}.`);
  return (data[0] as unknown[][]).map((part) => typeof part[0] === "string" ? part[0] : "").join("");
}

async function myMemoryTranslate(text: string): Promise<string> {
  const query = new URLSearchParams({ q: text, langpair: "Autodetect|ru" });
  const { response, data } = await requestJson<{ responseData?: { translatedText?: string } }>(`https://api.mymemory.translated.net/get?${query}`);
  const translated = data?.responseData?.translatedText?.trim();
  if (!response.ok || !translated || /MYMEMORY WARNING|INVALID|QUERY LENGTH/i.test(translated)) {
    throw new Error(`MyMemory ответил ${response.status || "без перевода"}.`);
  }
  const decode = document.createElement("textarea");
  decode.innerHTML = translated;
  return decode.value;
}

async function translateLines(lines: string[]): Promise<string[]> {
  const translated = [...lines];
  const indices = lines.map((line, index) => line.trim() ? index : -1).filter((index) => index >= 0);
  if (indices.length === 0) return translated;

  const chunks: number[][] = [];
  let chunk: number[] = [];
  let length = 0;
  for (const index of indices) {
    const lineLength = lines[index].length + 1;
    if (chunk.length > 0 && length + lineLength > 900) {
      chunks.push(chunk);
      chunk = [];
      length = 0;
    }
    chunk.push(index);
    length += lineLength;
  }
  if (chunk.length) chunks.push(chunk);

  let googleSucceeded = false;
  try {
    for (const indicesInChunk of chunks) {
      const output = (await googleTranslate(indicesInChunk.map((index) => lines[index]).join("\n"))).split(/\r?\n/);
      if (output.length !== indicesInChunk.length) throw new Error("Переводчик изменил разметку строк.");
      indicesInChunk.forEach((index, lineIndex) => { translated[index] = output[lineIndex].trim() || lines[index]; });
    }
    googleSucceeded = true;
  } catch {
    // Переводим построчно резервным сервисом, чтобы исходная синхронизация сохранилась.
  }

  if (!googleSucceeded) {
    let cursor = 0;
    let succeeded = 0;
    const workers = Array.from({ length: 3 }, async () => {
      while (cursor < indices.length) {
        const index = indices[cursor++];
        try {
          translated[index] = await myMemoryTranslate(lines[index].slice(0, 450));
          succeeded += 1;
        } catch {
          translated[index] = lines[index];
        }
      }
    });
    await Promise.all(workers);
    if (succeeded !== indices.length) {
      throw new Error(succeeded === 0
        ? "Перевод недоступен. Проверьте подключение к интернету и попробуйте ещё раз."
        : "Перевелись не все строки. Попробуйте ещё раз позже.");
    }
  }

  return translated;
}

function getTranslation(track: Track, lines: string[]): Promise<string[]> {
  const cached = translationCache.get(track.id);
  if (cached) return cached;
  const request = translateLines(lines).catch((error: unknown) => {
    translationCache.delete(track.id);
    throw error;
  });
  translationCache.set(track.id, request);
  return request;
}

interface NowPlayingLyricsProps {
  track: Track | null;
  positionMs: number;
  onSeek: (positionMs: number) => void;
}

export function NowPlayingLyrics({ track, positionMs, onSeek }: NowPlayingLyricsProps) {
  const [result, setResult] = useState<LyricsResult | null>(null);
  const [resultTrackId, setResultTrackId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [translationMode, setTranslationMode] = useState<TranslationMode>(0);
  const [translation, setTranslation] = useState<{ trackId: string; lines: string[] } | null>(null);
  const [translationState, setTranslationState] = useState<"idle" | "loading" | "ready" | "russian" | "error">("idle");
  const [translationError, setTranslationError] = useState("");
  const activeLineRef = useRef<HTMLButtonElement>(null);
  const [online, setOnline] = useState(readLyricsConsent);

  useEffect(() => {
    setTranslationMode(0);
    setTranslation(null);
    setTranslationState("idle");
    setTranslationError("");
    setError("");
    setResult(null);
    setResultTrackId(null);
    if (!track || !online) {
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    void findLyrics(track, controller.signal)
      .then((value) => {
        setResult(value);
        setResultTrackId(track.id);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Не удалось загрузить текст.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [track?.id, online]);

  const activeResult = resultTrackId === track?.id ? result : null;
  const linesForTranslation = useMemo(() => activeResult ? sourceLines(activeResult) : [], [activeResult]);

  useEffect(() => {
    if (translationMode === 0 || !track || !activeResult || activeResult.kind === "missing") return;
    let active = true;
    if (isRussian(linesForTranslation)) {
      setTranslationState("russian");
      setTranslationError("");
      return () => { active = false; };
    }
    setTranslationState("loading");
    setTranslationError("");
    void getTranslation(track, linesForTranslation)
      .then((lines) => {
        if (!active) return;
        setTranslation({ trackId: track.id, lines });
        setTranslationState("ready");
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setTranslationState("error");
        setTranslationError(cause instanceof Error ? cause.message : "Не удалось перевести текст.");
      });
    return () => { active = false; };
  }, [activeResult, linesForTranslation, track?.id, translationMode]);

  const activeIndex = useMemo(() => {
    if (activeResult?.kind !== "synced") return -1;
    for (let index = activeResult.lines.length - 1; index >= 0; index -= 1) {
      if (activeResult.lines[index].timeMs <= positionMs) return index;
    }
    return -1;
  }, [activeResult, positionMs]);

  useEffect(() => {
    activeLineRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeIndex]);

  const modeLabel = translationMode === 0 ? "перевод: выкл" : translationMode === 1 ? "перевод: ru + orig" : "перевод: только ru";
  const translatedLines = translation && translation.trackId === track?.id ? translation.lines : null;
  const cycleTranslation = () => setTranslationMode((mode) => mode === 0 ? 1 : mode === 1 ? 2 : 0);

  return (
    <section className="lyrics-panel" aria-label="Текст песни">
      <header className="lyrics-heading">
        <span><b>&gt;</b> lyrics</span>
        <div className="lyrics-tools">
          {translationState === "russian" && translationMode !== 0 && <span className="lyrics-translation-status">уже на русском</span>}
          {translationState === "loading" && <span className="lyrics-translation-status">перевод…</span>}
          {translationState === "error" && <span className="lyrics-translation-status is-error" title={translationError}>ошибка перевода</span>}
          {online && <button type="button" className="lyrics-translate" onClick={() => { writeLyricsConsent(false); setOnline(false); }} title="Выключить загрузку текстов из интернета">онлайн: вкл</button>}
          {online && <button type="button" className="lyrics-translate" onClick={cycleTranslation} aria-label="Переключить перевод текста" title={translationError || "Перевод на русский"}>
            {modeLabel}
          </button>}
        </div>
      </header>
      <div className="lyrics-scroll" aria-live="polite" aria-busy={loading || translationState === "loading"}>
        {!online && <div className="lyrics-message">
          <p>Тексты загружаются с lrclib.net: туда уходят название трека, исполнитель, альбом и длительность. По умолчанию выключено.</p>
          <button type="button" className="lyrics-translate" onClick={() => { writeLyricsConsent(true); setOnline(true); }}>включить онлайн-тексты</button>
        </div>}
        {online && !track && <p className="lyrics-message">Выберите трек, чтобы загрузить текст.</p>}
        {loading && <p className="lyrics-message">Загружаю текст из LRCLIB…</p>}
        {error && <p className="lyrics-message is-error">{error}</p>}
        {!loading && !error && activeResult?.kind === "missing" && <p className="lyrics-message">Текст не найден.</p>}
        {!loading && !error && activeResult?.kind === "plain" && (
          <div className="lyrics-plain">
            {activeResult.text.split(/\r?\n/).map((line, index) => (
              <p key={`${index}-${line}`}>
                {translationMode === 2 && translatedLines ? translatedLines[index] : line || " "}
                {translationMode === 1 && translatedLines && translatedLines[index] !== line && <span className="lyrics-translated">{translatedLines[index]}</span>}
              </p>
            ))}
          </div>
        )}
        {!loading && !error && activeResult?.kind === "synced" && (
          <div className="lyrics-lines">
            {activeResult.lines.map((line, index) => (
              <button
                type="button"
                key={`${line.timeMs}-${index}`}
                ref={index === activeIndex ? activeLineRef : null}
                className={`lyrics-line${index === activeIndex ? " is-current" : ""}`}
                aria-current={index === activeIndex ? "true" : undefined}
                aria-label={`Перейти к строке на ${Math.floor(line.timeMs / 60000)}:${String(Math.floor(line.timeMs / 1000) % 60).padStart(2, "0")}`}
                title="Перейти к этому месту"
                onClick={() => onSeek(line.timeMs)}
              >
                <span className="lyrics-prefix" aria-hidden="true">{index === activeIndex ? "> " : "  "}</span>
                <span className="lyrics-original">{translationMode === 2 && translatedLines ? translatedLines[index] : line.text || "…"}</span>
                {translationMode === 1 && translatedLines && translatedLines[index] !== line.text && <span className="lyrics-translated">{translatedLines[index]}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
