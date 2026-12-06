/** Общие настройки «ярких красок» для ASCII-обложки и акцентного цвета интерфейса. */
export const ART_BRIGHTNESS = 1.45; // множитель яркости k (≥ 1.35)
export const ART_SATURATION = 1.65; // буст насыщенности относительно яркости пикселя
const MIN_PEAK = 110; // самый яркий канал не темнее этого значения (кроме почти чёрных пикселей)
const NEAR_BLACK_PEAK = 14;
const MAX_LIFT = 4;

export type Rgb = [number, number, number];

const clamp255 = (value: number): number => Math.max(0, Math.min(255, value));

/** Реальный цвет пикселя → ярче и насыщеннее; тёмные обложки не превращаются в серую кашу. */
export function boostColor(red: number, green: number, blue: number): Rgb {
  const luma = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  let r = Math.max(0, luma + (red - luma) * ART_SATURATION) * ART_BRIGHTNESS;
  let g = Math.max(0, luma + (green - luma) * ART_SATURATION) * ART_BRIGHTNESS;
  let b = Math.max(0, luma + (blue - luma) * ART_SATURATION) * ART_BRIGHTNESS;
  const peak = Math.max(r, g, b);
  if (peak > NEAR_BLACK_PEAK && peak < MIN_PEAK) {
    const lift = Math.min(MAX_LIFT, MIN_PEAK / peak);
    r *= lift;
    g *= lift;
    b *= lift;
  }
  return [Math.round(clamp255(r)), Math.round(clamp255(g)), Math.round(clamp255(b))];
}

/**
 * Автоуровни для тёмных обложек: если 97-й перцентиль яркости низкий, поднимаем всё изображение,
 * чтобы ASCII-символы получились плотными, а не едва заметными точками.
 */
export function levelGain(luminances: ArrayLike<number>): number {
  const histogram = new Uint32Array(256);
  for (let index = 0; index < luminances.length; index += 1) {
    histogram[Math.max(0, Math.min(255, Math.round(luminances[index])))] += 1;
  }
  const target = luminances.length * 0.97;
  let seen = 0;
  let level = 255;
  for (let value = 0; value < 256; value += 1) {
    seen += histogram[value];
    if (seen >= target) {
      level = value;
      break;
    }
  }
  return level >= 170 ? 1 : Math.min(2.4, 190 / Math.max(level, 40));
}

/** Средний цвет обложки с упором на насыщенные пиксели → --accent / --accent-dim. */
export function accentFromPixels(pixels: Uint8ClampedArray): { accent: string; dim: string; rgb: Rgb } {
  let r = 0;
  let g = 0;
  let b = 0;
  let weightSum = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    const pr = pixels[index];
    const pg = pixels[index + 1];
    const pb = pixels[index + 2];
    const max = Math.max(pr, pg, pb);
    const min = Math.min(pr, pg, pb);
    const saturation = max === 0 ? 0 : (max - min) / max;
    const weight = 0.12 + saturation * saturation * 1.6 + (max / 255) * 0.25;
    r += pr * weight;
    g += pg * weight;
    b += pb * weight;
    weightSum += weight;
  }
  if (weightSum === 0) return { accent: "rgb(60,220,110)", dim: "rgba(60,220,110,.30)", rgb: [60, 220, 110] };
  r /= weightSum;
  g /= weightSum;
  b /= weightSum;

  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  r = Math.max(0, luma + (r - luma) * 1.4);
  g = Math.max(0, luma + (g - luma) * 1.4);
  b = Math.max(0, luma + (b - luma) * 1.4);
  const peak = Math.max(r, g, b) || 1;
  const scale = Math.min(3, 215 / peak);
  const rgb: Rgb = [
    Math.round(clamp255(r * scale)),
    Math.round(clamp255(g * scale)),
    Math.round(clamp255(b * scale)),
  ];
  return { accent: `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`, dim: `rgba(${rgb[0]},${rgb[1]},${rgb[2]},.30)`, rgb };
}
