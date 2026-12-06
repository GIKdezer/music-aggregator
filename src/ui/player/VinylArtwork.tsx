import { useEffect, useRef } from "react";

const RAMP = " .:-=+*#%@";

export function VinylArtwork({ accent, artworkUrl }: { accent: string; artworkUrl?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const grid = 101;
    const cell = 7;
    const size = grid * cell;
    canvas.width = canvas.height = size;
    ctx.fillStyle = "#0e1116";
    ctx.fillRect(0, 0, size, size);
    ctx.font = "8px monospace";
    ctx.textBaseline = "top";
    for (let y = 0; y < grid; y++) {
      for (let x = 0; x < grid; x++) {
        const dx = (x - grid / 2) / (grid / 2);
        const dy = (y - grid / 2) / (grid / 2);
        const radius = Math.hypot(dx, dy);
        if (radius > 1 || radius < 0.045) continue;
        const groove = (1 + Math.cos(radius * 154)) / 2;
        const highlight = Math.pow(Math.abs(Math.cos(Math.atan2(dy, dx) - 0.8)), 12);
        const intensity = Math.min(1, 0.12 + groove * 0.34 + highlight * 0.48);
        ctx.fillStyle = radius < 0.31 ? accent : `rgba(205, 217, 232, ${intensity})`;
        const symbol = radius < 0.31 ? (groove > 0.62 ? "#" : "+") : RAMP[Math.floor(intensity * (RAMP.length - 1))];
        ctx.fillText(symbol, x * cell, y * cell);
      }
    }
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size * 0.157, 0, 2 * Math.PI);
    ctx.stroke();
  }, [accent]);

  return (
    <div className="ascii-vinyl" aria-hidden="true">
      <canvas ref={ref} />
      {artworkUrl && <img className="ascii-vinyl-label" src={artworkUrl} alt="" referrerPolicy="no-referrer" />}
      <span className="ascii-vinyl-hole" />
    </div>
  );
}
