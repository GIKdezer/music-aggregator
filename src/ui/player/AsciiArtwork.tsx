import { memo, useEffect, useRef, useState } from "react";
import { VinylArtwork } from "./VinylArtwork";

const GRID_SIZE = 128;
const CELL_SIZE = 7;
const RAMP = " .'`^\",:;Il!i><~+_-?][}{1)(|\\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$";

interface AsciiArtworkProps {
  artworkUrl?: string;
  vinylArtworkUrl?: string;
  title: string;
  playing: boolean;
  accent: string;
}

function parseRgb(value: string): [number, number, number] {
  const channels = value.match(/[\d.]+/g)?.slice(0, 3).map(Number);
  return channels?.length === 3 ? [channels[0], channels[1], channels[2]] : [60, 220, 110];
}

export const AsciiArtwork = memo(function AsciiArtwork({ artworkUrl, vinylArtworkUrl, title, playing, accent }: AsciiArtworkProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [renderState, setRenderState] = useState<"loading" | "ready" | "fallback">("loading");

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !artworkUrl) {
      setRenderState("fallback");
      return;
    }

    let cancelled = false;
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.referrerPolicy = "no-referrer";
    image.onload = () => {
      if (cancelled) return;
      const source = document.createElement("canvas");
      source.width = GRID_SIZE;
      source.height = GRID_SIZE;
      const sourceContext = source.getContext("2d", { willReadFrequently: true });
      const context = canvas.getContext("2d");
      if (!sourceContext || !context) {
        setRenderState("fallback");
        return;
      }

      try {
        sourceContext.drawImage(image, 0, 0, GRID_SIZE, GRID_SIZE);
        const pixels = sourceContext.getImageData(0, 0, GRID_SIZE, GRID_SIZE).data;
        const [accentR, accentG, accentB] = parseRgb(accent);
        canvas.width = GRID_SIZE * CELL_SIZE;
        canvas.height = GRID_SIZE * CELL_SIZE;
        context.fillStyle = "#040604";
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.font = `${CELL_SIZE}px "JetBrains Mono", "Cascadia Code", "Fira Code", Consolas, monospace`;
        context.textBaseline = "top";

        for (let y = 0; y < GRID_SIZE; y += 1) {
          for (let x = 0; x < GRID_SIZE; x += 1) {
            const offset = (y * GRID_SIZE + x) * 4;
            const red = pixels[offset];
            const green = pixels[offset + 1];
            const blue = pixels[offset + 2];
            const luminance = (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
            const rampIndex = Math.min(RAMP.length - 1, Math.floor(Math.pow(luminance, 0.85) * RAMP.length));
            const tint = Math.min(1, Math.max(0, luminance * 0.55 + 0.26));
            const mixedRed = Math.round(red * 0.32 + accentR * 0.68);
            const mixedGreen = Math.round(green * 0.32 + accentG * 0.68);
            const mixedBlue = Math.round(blue * 0.32 + accentB * 0.68);
            context.fillStyle = `rgba(${mixedRed},${mixedGreen},${mixedBlue},${tint})`;
            context.fillText(RAMP[rampIndex] ?? " ", x * CELL_SIZE, y * CELL_SIZE);
          }
        }
        setRenderState("ready");
      } catch {
        // If the artwork host blocks canvas access, show the original cover instead.
        setRenderState("fallback");
      }
    };
    image.onerror = () => setRenderState("fallback");
    setRenderState("loading");
    image.src = artworkUrl;

    return () => {
      cancelled = true;
      image.onload = null;
      image.onerror = null;
    };
  }, [accent, artworkUrl]);

  return (
    <div className="ascii-art-stage">
      <div className={`ascii-art-cube${playing ? " is-playing" : ""}`}>
        <div className="ascii-art-face ascii-art-front" role="img" aria-label={`ASCII-обложка: ${title}`}>
          {artworkUrl && (
            <img
              className={`ascii-art-fallback${renderState === "ready" ? " is-hidden" : ""}`}
              src={artworkUrl}
              alt=""
              referrerPolicy="no-referrer"
            />
          )}
          <canvas
            ref={canvasRef}
            className={`ascii-art-canvas${renderState === "ready" ? " is-visible" : ""}`}
            aria-hidden="true"
          />
          {renderState === "loading" && artworkUrl && <span className="ascii-art-state">RENDERING ART…</span>}
          {!artworkUrl && <span className="ascii-art-placeholder">♪</span>}
        </div>
        <div className="ascii-art-face ascii-art-back" aria-hidden="true">
          <VinylArtwork accent={accent} artworkUrl={vinylArtworkUrl} />
        </div>
        <div className="ascii-art-face ascii-art-side ascii-art-right" aria-hidden="true" />
        <div className="ascii-art-face ascii-art-side ascii-art-left" aria-hidden="true" />
        <div className="ascii-art-face ascii-art-side ascii-art-top" aria-hidden="true" />
        <div className="ascii-art-face ascii-art-side ascii-art-bottom" aria-hidden="true" />
      </div>
    </div>
  );
});
