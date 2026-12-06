export interface DemoTrack {
  id: string;
  title: string;
  subtitle: string;
  durationMs: number;
  accent: string;
  notes: number[];
  roots: number[];
}

export const demoTracks: DemoTrack[] = [
  {
    id: "local:terminal-dawn",
    title: "Terminal Dawn",
    subtitle: "LOCAL SYNTH · 120 BPM · без сетевого источника",
    durationMs: 32000,
    accent: "#3cdc6e",
    notes: [69, 72, 76, -1, 79, 76, 72, -1, 69, 72, 76, 81, 79, 76, 72, -1],
    roots: [45, 41, 48, 43],
  },
  {
    id: "local:green-circuit",
    title: "Green Circuit",
    subtitle: "LOCAL SYNTH · 120 BPM · синтезированный тестовый трек",
    durationMs: 32000,
    accent: "#8bcf5b",
    notes: [72, 76, 79, 84, 79, 76, 74, -1, 72, 76, 81, 79, 76, 74, 72, -1],
    roots: [48, 43, 45, 40],
  },
  {
    id: "local:blue-hour",
    title: "Blue Hour",
    subtitle: "LOCAL SYNTH · 120 BPM · синтезированный тестовый трек",
    durationMs: 32000,
    accent: "#75b5ed",
    notes: [62, 65, 69, -1, 74, 69, 65, -1, 62, 65, 69, 72, 74, 69, 65, -1],
    roots: [38, 45, 41, 43],
  },
];

