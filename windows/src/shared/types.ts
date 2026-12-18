export interface RGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

export type TrackKind = 'video' | 'audio';

export interface Track {
  id: string;
  kind: TrackKind;
  hidden: boolean;
  muted: boolean;
  gainDB: number;
  solo: boolean;
  locked: boolean;
  duckUnder?: string;
  duckDB?: number;
}

export type ClipKind = 'video' | 'audio' | 'image' | 'solid' | 'text';

export interface TextOutline {
  on: boolean;
  color: RGBA;
  width: number;
}

export interface TextShadow {
  on: boolean;
  color: RGBA;
  opacity: number;
  blur: number;
  distance: number;
}

export interface TextStyle {
  string: string;
  fontName: string;
  bold: boolean;
  size: number; // relative to 1080px tall frame
  color: RGBA;
  x: number; // 0..1
  y: number; // 0..1
  outline?: TextOutline;
  shadow?: TextShadow;
}

export type FadeCurve = 'linear' | 'easeIn' | 'easeOut' | 'smooth';

export type TransitionKind = 'dissolve' | 'dipToBlack' | 'wipe';

export interface Transition {
  kind: TransitionKind;
  duration: number;
}

export interface WheelPoint {
  x: number;
  y: number;
}

export interface ColorGrade {
  look?: string | null;
  lookIntensity: number;
  exposure: number; // -2..2
  contrast: number; // -50..50
  saturation: number; // -100..100
  temperature: number; // -50..50
  tint: number; // -50..50
  shadows: WheelPoint;
  midtones: WheelPoint;
  highlights: WheelPoint;
  shadowsLevel: number; // -100..100
  midtonesLevel: number; // -100..100
  highlightsLevel: number; // -100..100
  off?: boolean;
}

export interface ClipTransform {
  scale: number;
  x: number; // fraction of frame width
  y: number; // fraction of frame height
}

export interface SpeedRamp {
  inFrom: number;
  inTo: number;
  outFrom: number;
  outTo: number;
  startSpeed: number;
  endSpeed: number;
}

export interface Clip {
  id: string;
  trackID: string;
  kind: ClipKind;
  assetID?: string;
  start: number;
  duration: number;
  sourceStart: number;
  speed: number;
  fadeIn: number;
  fadeOut: number;
  fadeInCurve?: FadeCurve;
  fadeOutCurve?: FadeCurve;
  gainDB: number;
  linkID?: string;
  color: RGBA;
  text: TextStyle;
  grade?: ColorGrade;
  transform?: ClipTransform;
  transitionIn?: Transition;
  freeze?: boolean;
  reversed?: boolean;
  ramp?: SpeedRamp;
  captioned?: boolean;
}

export type MediaKind = 'video' | 'audio' | 'image';

export interface BeatAnalysis {
  duration: number;
  bpm: number;
  beats: number[];
  barPhase: number;
  energy: number[];
}

export interface TranscriptWord {
  word: string;
  start: number;
  end: number;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
  words: TranscriptWord[];
}

export interface Transcript {
  language: string;
  segments: TranscriptSegment[];
}

export interface MediaAsset {
  id: string;
  path: string;
  playablePath?: string;
  name: string;
  kind: MediaKind;
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  codec?: string;
  audioCodec?: string;
  thumbnailDataUrl?: string;
  waveform?: number[];
  beats?: BeatAnalysis;
  transcript?: Transcript;
  notes?: string;
}

export type MarkerTint = 'yellow' | 'red' | 'blue' | 'green' | 'purple';

export interface Marker {
  id: string;
  time: number;
  name: string;
  tint: MarkerTint;
}

export interface CaptionWord {
  word: string;
  start: number; // timeline seconds
  end: number;
}

export interface CaptionCue {
  id: string;
  start: number; // timeline seconds
  end: number;
  text: string;
  words?: CaptionWord[];
}

export interface CaptionStyle {
  enabled: boolean;
  hidden: boolean;
  size: number; // 28..140 (relative to 1080p)
  position: number; // 0.1..0.95
  highlight: boolean;
}

export interface Project {
  version: number;
  name: string;
  width: number;
  height: number;
  fps: number;
  videoTracks: Track[];
  audioTracks: Track[];
  clips: Clip[];
  assets: MediaAsset[];
  markers: Marker[];
  inPoint: number | null;
  outPoint: number | null;
  captions: CaptionCue[];
  captionStyle: CaptionStyle;
}

export type ThemeName = 'dark' | 'grey' | 'amber' | 'light';
export type TimeStyle = 'timecode' | 'simple';
export type UILanguage = 'zh-CN' | 'en';

export interface ExportOptions {
  outputPath: string;
  width: number;
  height: number;
  fps: number;
  useInOut: boolean;
  quality: 'high' | 'medium' | 'draft';
  encoder: 'auto' | 'libx264' | 'h264_nvenc' | 'h264_amf' | 'h264_qsv';
  loudnessTarget: number | null; // e.g. -14, -16, -23 or null
}

export interface AppSettings {
  uiLanguage: UILanguage;
  theme: ThemeName;
  timeStyle: TimeStyle;
  ffmpegPath: string;
  ffprobePath: string;
  mcpEnabled: boolean;
  mcpPort: number;
  whisperPath: string;
  whisperModel: string;
  whisperLanguage: string;
  shortcuts: Record<string, string>;
}

export function uid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().toUpperCase();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16).toUpperCase();
  });
}

export function createDefaultTextStyle(str = 'Title'): TextStyle {
  return {
    string: str,
    fontName: 'Segoe UI',
    bold: true,
    size: 96,
    color: { r: 1, g: 1, b: 1, a: 1 },
    x: 0.5,
    y: 0.5,
    outline: { on: false, color: { r: 0, g: 0, b: 0, a: 1 }, width: 6 },
    shadow: { on: true, color: { r: 0, g: 0, b: 0, a: 1 }, opacity: 0.6, blur: 14, distance: 5 },
  };
}

export function createDefaultColorGrade(): ColorGrade {
  return {
    look: null,
    lookIntensity: 1,
    exposure: 0,
    contrast: 0,
    saturation: 0,
    temperature: 0,
    tint: 0,
    shadows: { x: 0, y: 0 },
    midtones: { x: 0, y: 0 },
    highlights: { x: 0, y: 0 },
    shadowsLevel: 0,
    midtonesLevel: 0,
    highlightsLevel: 0,
    off: false,
  };
}

export function createDefaultProject(name = 'Untitled'): Project {
  return {
    version: 1,
    name,
    width: 1920,
    height: 1080,
    fps: 30,
    videoTracks: [
      { id: uid(), kind: 'video', hidden: false, muted: false, gainDB: 0, solo: false, locked: false },
      { id: uid(), kind: 'video', hidden: false, muted: false, gainDB: 0, solo: false, locked: false },
    ],
    audioTracks: [
      { id: uid(), kind: 'audio', hidden: false, muted: false, gainDB: 0, solo: false, locked: false },
      { id: uid(), kind: 'audio', hidden: false, muted: false, gainDB: 0, solo: false, locked: false },
    ],
    clips: [],
    assets: [],
    markers: [],
    inPoint: null,
    outPoint: null,
    captions: [],
    captionStyle: {
      enabled: false,
      hidden: false,
      size: 64,
      position: 0.82,
      highlight: true,
    },
  };
}

export function dbToLinear(db: number): number {
  return db <= -59.5 ? 0 : Math.pow(10, db / 20);
}

export function formatDB(db: number): string {
  if (db <= -59.5) return '-∞ dB';
  const v = Math.round(db * 10) / 10;
  return `${v > 0 ? '+' : v < 0 ? '-' : ''}${Math.abs(v).toFixed(1)} dB`;
}

export function applyFadeCurve(curve: FadeCurve | undefined, x: number): number {
  const t = Math.min(1, Math.max(0, x));
  switch (curve ?? 'linear') {
    case 'easeIn':
      return t * t * t;
    case 'easeOut':
      return 1 - Math.pow(1 - t, 3);
    case 'smooth':
      return t * t * (3 - 2 * t);
    case 'linear':
    default:
      return t;
  }
}

export function clipFadeGain(clip: Clip, timelineTime: number): number {
  let g = 1;
  const end = clip.start + clip.duration;
  if (clip.fadeIn > 0) {
    g = Math.min(g, applyFadeCurve(clip.fadeInCurve, (timelineTime - clip.start) / clip.fadeIn));
  }
  if (clip.fadeOut > 0) {
    g = Math.min(g, applyFadeCurve(clip.fadeOutCurve, (end - timelineTime) / clip.fadeOut));
  }
  return Math.max(0, Math.min(1, g));
}
