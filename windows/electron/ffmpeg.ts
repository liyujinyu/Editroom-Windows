import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  Clip,
  ColorGrade,
  ExportOptions,
  MediaAsset,
  MediaKind,
  Project,
  RGBA,
  uid,
} from '../src/shared/types';
import { parseCubeLUT, serializeCubeLUT } from '../src/shared/colorMath';
import { clipSourceLength, clipSourceTime } from '../src/shared/speedRamp';
import { dbToLinear } from '../src/shared/types';
import { projectDuration } from '../src/shared/timelineOps';

const execFileAsync = promisify(execFile);

export interface FFmpegPaths {
  ffmpeg: string;
  ffprobe: string;
}

export function resolveFFmpeg(customFfmpeg?: string, customFfprobe?: string): FFmpegPaths {
  const ffmpeg = customFfmpeg && fs.existsSync(customFfmpeg) ? customFfmpeg : 'ffmpeg';
  let ffprobe = customFfprobe && fs.existsSync(customFfprobe) ? customFfprobe : 'ffprobe';
  if (ffmpeg !== 'ffmpeg' && ffprobe === 'ffprobe') {
    const sibling = path.join(path.dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    if (fs.existsSync(sibling)) ffprobe = sibling;
  }
  return { ffmpeg, ffprobe };
}

export function escapeFFmpegFilterPath(filePath: string): string {
  // Windows FFmpeg filter_complex requires forward slashes and escaped drive colons (C\:/path/to/file)
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff', '.heic']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma', '.aiff']);
const OPEN_VIDEO_CODECS = new Set(['vp8', 'vp9']);
const OPEN_AUDIO_CODECS = new Set(['opus', 'vorbis', 'mp3', 'flac']);
const OPEN_AUDIO_EXTS = new Set(['.wav', '.ogg', '.opus', '.mp3', '.flac']);

export async function probeMedia(filePath: string, paths = resolveFFmpeg()): Promise<MediaAsset> {
  const ext = path.extname(filePath).toLowerCase();
  const name = path.basename(filePath);

  if (IMAGE_EXTS.has(ext)) {
    const { stdout } = await execFileAsync(paths.ffprobe, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-of', 'json',
      filePath,
    ]);
    const data = JSON.parse(stdout || '{}');
    const st = data.streams?.[0] ?? {};
    return {
      id: uid(),
      path: filePath,
      name,
      kind: 'image',
      duration: 5,
      width: st.width || 1920,
      height: st.height || 1080,
      fps: 30,
      hasAudio: false,
    };
  }

  const { stdout } = await execFileAsync(paths.ffprobe, [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=index,codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate',
    '-of', 'json',
    filePath,
  ]);
  const info = JSON.parse(stdout || '{}');
  const streams: Array<Record<string, any>> = info.streams ?? [];
  const vStream = streams.find((s) => s.codec_type === 'video');
  const aStream = streams.find((s) => s.codec_type === 'audio');
  const duration = Math.max(0.1, parseFloat(info.format?.duration ?? '0') || 5);

  const kind: MediaKind = vStream && !AUDIO_EXTS.has(ext) ? 'video' : 'audio';

  let fps = 30;
  const rateStr = vStream?.avg_frame_rate || vStream?.r_frame_rate;
  if (typeof rateStr === 'string' && rateStr.includes('/')) {
    const [n, d] = rateStr.split('/').map(Number);
    if (d > 0 && n > 0) fps = Math.round((n / d) * 1000) / 1000;
  }

  return {
    id: uid(),
    path: filePath,
    name,
    kind,
    duration,
    width: vStream?.width || 1920,
    height: vStream?.height || 1080,
    fps,
    hasAudio: Boolean(aStream),
    codec: vStream?.codec_name ?? aStream?.codec_name,
    audioCodec: aStream?.codec_name,
  };
}

function proxyHashForAsset(asset: MediaAsset): string {
  try {
    const st = fs.statSync(asset.path);
    return crypto
      .createHash('sha1')
      .update(`${asset.path}|${st.size}|${Math.floor(st.mtimeMs)}|v5`)
      .digest('hex')
      .slice(0, 16);
  } catch {
    return asset.id;
  }
}

export async function ensurePlayableProxy(
  asset: MediaAsset,
  cacheDir: string,
  paths = resolveFFmpeg()
): Promise<string | undefined> {
  if (asset.kind === 'image') return undefined;
  const ext = path.extname(asset.path).toLowerCase();
  const vCodec = (asset.codec ?? '').toLowerCase();
  const aCodec = (asset.audioCodec ?? asset.codec ?? '').toLowerCase();
  const audioOpen = !asset.hasAudio || OPEN_AUDIO_CODECS.has(aCodec) || aCodec.startsWith('pcm_');

  // Stock Windows Electron builds omit proprietary H.264/HEVC/AAC decoders,
  // so only WebM (VP8/VP9 + Opus/Vorbis) and open audio containers decode natively.
  if (asset.kind === 'video') {
    if (ext === '.webm' && OPEN_VIDEO_CODECS.has(vCodec) && ( !asset.hasAudio || aCodec === 'opus' || aCodec === 'vorbis' )) {
      return undefined;
    }
    fs.mkdirSync(cacheDir, { recursive: true });
    const hash = proxyHashForAsset(asset);
    const outPath = path.join(cacheDir, `${hash}.webm`);
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return outPath;

    const tmpPath = path.join(cacheDir, `${hash}.tmp.webm`);
    const audioArgs = asset.hasAudio ? ['-map', '0:a:0?', '-c:a', 'libopus', '-b:a', '128k'] : ['-an'];
    const targetFps = Math.min(60, Math.max(24, Math.round(asset.fps || 30)));
    const gop = String(targetFps);
    const scaleFilter =
      "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos";
    const videoEncoders: string[][] = [
      ['-vf', `${scaleFilter},format=yuv420p`, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-tile-columns', '2', '-threads', '0', '-crf', '30', '-b:v', '14M', '-g:v', gop],
      // Use VBR for vp9_qsv because ICQ mode suffers severe bitrate collapse on oneVPL/Arc
      ['-vf', `${scaleFilter},format=nv12`, '-c:v', 'vp9_qsv', '-preset', '4', '-b:v', '12M', '-maxrate:v', '18M', '-g:v', gop],
      ['-vf', `${scaleFilter},format=yuv420p`, '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-threads', '0', '-crf', '18', '-b:v', '10M', '-g:v', gop],
    ];

    let lastErr: unknown;
    let encoded = false;
    for (const encArgs of videoEncoders) {
      const ffArgs = [
        '-v', 'error', '-y', '-i', asset.path,
        '-map', '0:v:0',
        '-r', String(targetFps),
        ...encArgs,
        ...audioArgs,
        '-cues_to_front', '1', '-reserve_index_space', '200000',
        '-f', 'webm', tmpPath,
      ];
      try {
        await execFileAsync(paths.ffmpeg, ffArgs, { maxBuffer: 1024 * 1024 * 16 });
        encoded = true;
        break;
      } catch (err) {
        lastErr = err;
        try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      }
    }
    if (!encoded) {
      throw lastErr instanceof Error ? lastErr : new Error('Failed to encode WebM preview proxy');
    }
    fs.renameSync(tmpPath, outPath);
    return outPath;
  }

  if (OPEN_AUDIO_EXTS.has(ext) && audioOpen) {
    return undefined;
  }
  fs.mkdirSync(cacheDir, { recursive: true });
  const hash = proxyHashForAsset(asset);
  const outPath = path.join(cacheDir, `${hash}.ogg`);
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return outPath;

  const tmpPath = path.join(cacheDir, `${hash}.tmp.ogg`);
  try {
    await execFileAsync(
      paths.ffmpeg,
      ['-v', 'error', '-y', '-i', asset.path, '-vn', '-c:a', 'libopus', '-b:a', '160k', '-f', 'ogg', tmpPath],
      { maxBuffer: 1024 * 1024 * 16 }
    );
    fs.renameSync(tmpPath, outPath);
    return outPath;
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export async function extractThumbnailDataUrl(
  asset: MediaAsset,
  timeSec = 0.5,
  paths = resolveFFmpeg()
): Promise<string | undefined> {
  if (asset.kind === 'audio') return undefined;
  const args =
    asset.kind === 'image'
      ? ['-y', '-i', asset.path, '-vf', 'scale=320:-2', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1']
      : ['-y', '-ss', String(Math.min(timeSec, Math.max(0, asset.duration - 0.1))), '-i', asset.path, '-vf', 'scale=320:-2', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'];
  try {
    const { stdout } = await execFileAsync(paths.ffmpeg, args, { encoding: 'buffer', maxBuffer: 1024 * 1024 * 8 });
    if (!stdout || stdout.length === 0) return undefined;
    return `data:image/jpeg;base64,${stdout.toString('base64')}`;
  } catch {
    return undefined;
  }
}

export async function extractContactSheetBase64(
  asset: MediaAsset,
  frames = 6,
  times?: number[],
  paths = resolveFFmpeg()
): Promise<{ base64: string; mimeType: string; times: number[] }> {
  const count = Math.min(12, Math.max(1, times?.length ?? frames));
  const usedTimes: number[] =
    times && times.length > 0
      ? times.slice(0, 12).map((t) => Math.max(0, Math.min(asset.duration - 0.05, t)))
      : Array.from({ length: count }, (_, i) => ((i + 0.5) / count) * Math.max(0.2, asset.duration));

  if (asset.kind === 'image') {
    const { stdout } = await execFileAsync(
      paths.ffmpeg,
      ['-y', '-i', asset.path, '-vf', 'scale=640:-2', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 1024 * 1024 * 8 }
    );
    return { base64: stdout.toString('base64'), mimeType: 'image/jpeg', times: [0] };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'er-sheet-'));
  try {
    const inputs: string[] = [];
    const labels: string[] = [];
    for (let i = 0; i < usedTimes.length; i++) {
      const fPath = path.join(tmpDir, `f${i}.jpg`);
      await execFileAsync(paths.ffmpeg, [
        '-y',
        '-ss', usedTimes[i].toFixed(3),
        '-i', asset.path,
        '-vf', 'scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2:black',
        '-frames:v', '1',
        fPath,
      ]);
      inputs.push('-i', fPath);
      labels.push(`[${i}:v]`);
    }

    if (usedTimes.length === 1) {
      const buf = fs.readFileSync(path.join(tmpDir, 'f0.jpg'));
      return { base64: buf.toString('base64'), mimeType: 'image/jpeg', times: usedTimes };
    }

    const cols = count <= 2 ? count : count <= 6 ? 3 : 4;
    const rows = Math.ceil(usedTimes.length / cols);
    const outPath = path.join(tmpDir, 'sheet.jpg');
    await execFileAsync(paths.ffmpeg, [
      '-y',
      ...inputs,
      '-filter_complex',
      `${labels.join('')}xstack=inputs=${usedTimes.length}:layout=${Array.from({ length: usedTimes.length }, (_, i) => `${(i % cols) * 320}_${Math.floor(i / cols) * 180}`).join('|')}:fill=black`,
      '-frames:v', '1',
      outPath,
    ]);
    const buf = fs.readFileSync(outPath);
    void rows;
    return { base64: buf.toString('base64'), mimeType: 'image/jpeg', times: usedTimes };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function extractWaveformPeaks(
  filePath: string,
  peaksPerSec = 40,
  paths = resolveFFmpeg()
): Promise<number[]> {
  const sampleRate = 8000;
  const samplesPerPeak = Math.max(1, Math.floor(sampleRate / peaksPerSec));
  return new Promise((resolve) => {
    const proc = spawn(paths.ffmpeg, [
      '-v', 'error',
      '-i', filePath,
      '-vn',
      '-ac', '1',
      '-ar', String(sampleRate),
      '-f', 's16le',
      'pipe:1',
    ]);
    const chunks: Buffer[] = [];
    proc.stdout.on('data', (c: Buffer) => chunks.push(c));
    proc.on('close', () => {
      const buf = Buffer.concat(chunks);
      const totalSamples = Math.floor(buf.length / 2);
      if (totalSamples === 0) {
        resolve([]);
        return;
      }
      const peaks: number[] = [];
      for (let i = 0; i < totalSamples; i += samplesPerPeak) {
        const end = Math.min(totalSamples, i + samplesPerPeak);
        let peak = 0;
        for (let j = i; j < end; j++) {
          const val = Math.abs(buf.readInt16LE(j * 2)) / 32768;
          if (val > peak) peak = val;
        }
        peaks.push(Math.round(peak * 1000) / 1000);
      }
      resolve(peaks);
    });
    proc.on('error', () => resolve([]));
  });
}

export async function detectHardwareEncoder(
  paths = resolveFFmpeg()
): Promise<'h264_nvenc' | 'h264_amf' | 'h264_qsv' | 'libx264'> {
  const candidates: Array<'h264_nvenc' | 'h264_amf' | 'h264_qsv'> = ['h264_nvenc', 'h264_amf', 'h264_qsv'];
  for (const enc of candidates) {
    try {
      await execFileAsync(paths.ffmpeg, [
        '-v', 'error',
        '-f', 'lavfi',
        '-i', 'color=c=black:s=256x256:d=0.1',
        '-c:v', enc,
        '-f', 'null',
        '-',
      ]);
      return enc;
    } catch {
      // Not available on this GPU/driver
    }
  }
  return 'libx264';
}

function rgbaToAssColor(c: RGBA, alphaOverride?: number): string {
  // ASS color format: &HAABBGGRR (AA is transparency 00=opaque, FF=transparent)
  const a = alphaOverride !== undefined ? alphaOverride : c.a;
  const aa = Math.round((1 - Math.min(1, Math.max(0, a))) * 255).toString(16).padStart(2, '0').toUpperCase();
  const bb = Math.round(Math.min(1, Math.max(0, c.b)) * 255).toString(16).padStart(2, '0').toUpperCase();
  const gg = Math.round(Math.min(1, Math.max(0, c.g)) * 255).toString(16).padStart(2, '0').toUpperCase();
  const rr = Math.round(Math.min(1, Math.max(0, c.r)) * 255).toString(16).padStart(2, '0').toUpperCase();
  return `&H${aa}${bb}${gg}${rr}`;
}

function formatAssTime(sec: number): string {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = Math.floor(s % 60);
  const cs = Math.floor((s - Math.floor(s)) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function generateAssSubtitles(
  project: Project,
  rangeStart: number,
  rangeEnd: number,
  outW: number,
  outH: number
): string | null {
  const hiddenVideoTracks = new Set(project.videoTracks.filter((t) => t.hidden).map((t) => t.id));
  const titleClips = project.clips.filter(
    (c) => c.kind === 'text' && !hiddenVideoTracks.has(c.trackID) && c.start + c.duration > rangeStart && c.start < rangeEnd
  );
  const activeCaptions =
    project.captionStyle.enabled && !project.captionStyle.hidden
      ? project.captions.filter((c) => c.end > rangeStart && c.start < rangeEnd)
      : [];

  if (titleClips.length === 0 && activeCaptions.length === 0) return null;

  const lines: string[] = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${outW}`,
    `PlayResY: ${outH}`,
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  ];

  const events: string[] = ['[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'];

  titleClips.forEach((c, idx) => {
    const styleName = `Title_${idx}`;
    const scale = outH / 1080;
    const fontSize = Math.max(12, Math.round(c.text.size * scale));
    const primary = rgbaToAssColor(c.text.color);
    const outlineCol = c.text.outline?.on ? rgbaToAssColor(c.text.outline.color) : '&HFF000000';
    const outlineW = c.text.outline?.on ? (c.text.outline.width * scale).toFixed(1) : '0';
    const shadowCol = c.text.shadow?.on ? rgbaToAssColor(c.text.shadow.color, c.text.shadow.opacity) : '&HFF000000';
    const shadowD = c.text.shadow?.on ? (c.text.shadow.distance * scale).toFixed(1) : '0';
    const boldFlag = c.text.bold ? -1 : 0;

    lines.push(
      `Style: ${styleName},${c.text.fontName || 'Segoe UI'},${fontSize},${primary},&H000000FF,${outlineCol},${shadowCol},${boldFlag},0,0,0,100,100,0,0,1,${outlineW},${shadowD},5,10,10,10,1`
    );

    const s = Math.max(0, c.start - rangeStart);
    const e = Math.max(s + 0.04, Math.min(rangeEnd - rangeStart, c.start + c.duration - rangeStart));
    const posX = Math.round(c.text.x * outW);
    const posY = Math.round(c.text.y * outH);
    const escapedText = c.text.string.replace(/\r?\n/g, '\\N');
    events.push(`Dialogue: 2,${formatAssTime(s)},${formatAssTime(e)},${styleName},,0,0,0,,{\\pos(${posX},${posY})}${escapedText}`);
  });

  if (activeCaptions.length > 0) {
    const scale = outH / 1080;
    const fontSize = Math.max(18, Math.round(project.captionStyle.size * scale));
    lines.push(
      `Style: Captions,Segoe UI,${fontSize},&H00FFFFFF,&H001C4AFF,&H00000000,&H99000000,-1,0,0,0,100,100,0,0,1,${(4 * scale).toFixed(1)},${(3 * scale).toFixed(1)},5,20,20,20,1`
    );
    const posX = Math.round(outW / 2);
    const posY = Math.round(project.captionStyle.position * outH);
    for (const cue of activeCaptions) {
      const s = Math.max(0, cue.start - rangeStart);
      const e = Math.max(s + 0.04, Math.min(rangeEnd - rangeStart, cue.end - rangeStart));
      let body = cue.text;
      if (project.captionStyle.highlight && cue.words && cue.words.length > 0) {
        body = cue.words
          .map((w) => {
            const cs = Math.max(1, Math.round((w.end - w.start) * 100));
            return `{\\k${cs}}${w.word}`;
          })
          .join(' ');
      }
      events.push(`Dialogue: 3,${formatAssTime(s)},${formatAssTime(e)},Captions,,0,0,0,,{\\pos(${posX},${posY})}${body}`);
    }
  }

  return [...lines, '', ...events, ''].join('\n');
}

function resolveGradeCubeText(grade: ColorGrade): string | null {
  let customLut = null;
  if (grade.look && fs.existsSync(grade.look)) {
    try {
      customLut = parseCubeLUT(fs.readFileSync(grade.look, 'utf8'));
    } catch {
      customLut = null;
    }
  }
  return serializeCubeLUT(grade, customLut);
}

export interface ExportResult {
  outputPath: string;
  duration: number;
  loudness?: { lufs: number; truePeak: number };
}

export interface RunningExport {
  cancel: () => void;
  promise: Promise<ExportResult>;
}

export function startExportProject(
  project: Project,
  options: ExportOptions,
  onProgress: (percent: number, stage: string) => void,
  paths = resolveFFmpeg()
): RunningExport {
  let cancelled = false;
  let activeProc: ReturnType<typeof spawn> | null = null;

  const promise = (async (): Promise<ExportResult> => {
    const totalProjDur = projectDuration(project);
    const rangeStart = options.useInOut && project.inPoint !== null ? project.inPoint : 0;
    const rangeEnd =
      options.useInOut && project.outPoint !== null
        ? Math.min(totalProjDur || project.outPoint, project.outPoint)
        : Math.max(0.1, totalProjDur);
    const exportDur = Math.max(0.1, rangeEnd - rangeStart);
    const outW = options.width || project.width;
    const outH = options.height || project.height;
    const outFps = options.fps || project.fps || 30;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'er-export-'));
    try {
      onProgress(2, 'Preparing filtergraph...');

      const inputs: string[] = [];
      const filterParts: string[] = [];
      let inputIdx = 0;

      const totalFrames = Math.max(1, Math.round(exportDur * outFps));
      // Base black canvas input (index 0)
      inputs.push('-f', 'lavfi', '-i', `color=c=black:s=${outW}x${outH}:r=${outFps}:d=${((totalFrames + 1) / outFps).toFixed(4)}`);
      const baseIdx = inputIdx++;
      let currentVideoLabel = `[${baseIdx}:v]`;

      const assetMap = new Map(project.assets.map((a) => [a.id, a]));
      const hiddenTracks = new Set(project.videoTracks.filter((t) => t.hidden).map((t) => t.id));

      // Composite video tracks bottom-to-top (V1 -> Vn)
      for (let ti = 0; ti < project.videoTracks.length; ti++) {
        const track = project.videoTracks[ti];
        if (hiddenTracks.has(track.id)) continue;

        const clips = project.clips
          .filter(
            (c) =>
              c.trackID === track.id &&
              c.kind !== 'text' &&
              c.kind !== 'audio' &&
              c.start + c.duration > rangeStart + 1e-4 &&
              c.start < rangeEnd - 1e-4
          )
          .sort((a, b) => a.start - b.start);

        for (let ci = 0; ci < clips.length; ci++) {
          const clip = clips[ci];
          const visStart = Math.max(rangeStart, clip.start);
          const visEnd = Math.min(rangeEnd, clip.start + clip.duration);
          const visDur = Math.max(0.03, visEnd - visStart);
          const offsetOnOut = Math.max(0, visStart - rangeStart);
          const startFrame = Math.round(offsetOnOut * outFps);
          const endFrame = Math.max(startFrame + 1, Math.round((visEnd - rangeStart) * outFps));
          const frameCount = endFrame - startFrame;
          const paddedDur = (frameCount + 2) / outFps;

          let srcInputIdx: number;
          const chain: string[] = [];

          if (clip.kind === 'solid') {
            const hex =
              Math.round(clip.color.r * 255).toString(16).padStart(2, '0') +
              Math.round(clip.color.g * 255).toString(16).padStart(2, '0') +
              Math.round(clip.color.b * 255).toString(16).padStart(2, '0');
            inputs.push('-f', 'lavfi', '-i', `color=c=0x${hex}:s=${outW}x${outH}:r=${outFps}:d=${paddedDur.toFixed(4)}`);
            srcInputIdx = inputIdx++;
            chain.push(`trim=start_frame=0:end_frame=${frameCount}`, 'setpts=PTS-STARTPTS', 'format=rgba');
          } else {
            const asset = clip.assetID ? assetMap.get(clip.assetID) : undefined;
            if (!asset || !fs.existsSync(asset.path)) continue;
            if (clip.kind === 'image') {
              inputs.push('-loop', '1', '-t', paddedDur.toFixed(4), '-i', asset.path);
              srcInputIdx = inputIdx++;
              chain.push(`fps=${outFps}`, `trim=start_frame=0:end_frame=${frameCount}`, 'setpts=PTS-STARTPTS', 'format=rgba');
            } else {
              const s0 = Math.max(0, clipSourceTime(clip, visStart));
              const s1 = Math.max(s0 + 0.03, clipSourceTime(clip, visEnd));
              if (clip.freeze) {
                inputs.push('-ss', s0.toFixed(4), '-i', asset.path);
                srcInputIdx = inputIdx++;
                chain.push(
                  'setpts=PTS-STARTPTS',
                  'trim=start_frame=0:end_frame=1',
                  'setpts=PTS-STARTPTS',
                  `fps=${outFps}`,
                  `tpad=stop_mode=clone:stop_duration=${paddedDur.toFixed(4)}`,
                  `trim=start_frame=0:end_frame=${frameCount}`,
                  'setpts=PTS-STARTPTS',
                  'format=rgba'
                );
              } else {
                const srcDur = Math.max(0.03, s1 - s0);
                inputs.push('-ss', s0.toFixed(4), '-t', (srcDur + 0.35).toFixed(4), '-i', asset.path);
                srcInputIdx = inputIdx++;
                const avgSpeed = Math.max(0.05, srcDur / visDur);
                chain.push('setpts=PTS-STARTPTS');
                if (clip.reversed) {
                  chain.push(`trim=0:${srcDur.toFixed(4)}`, 'setpts=PTS-STARTPTS', 'reverse', 'setpts=PTS-STARTPTS');
                } else {
                  chain.push(`trim=0:${(srcDur + 0.08).toFixed(4)}`, 'setpts=PTS-STARTPTS');
                }
                if (Math.abs(avgSpeed - 1) > 1e-3) chain.push(`setpts=${(1 / avgSpeed).toFixed(6)}*PTS`);
                chain.push(
                  `fps=${outFps}`,
                  'tpad=stop_mode=clone:stop_duration=0.25',
                  `trim=start_frame=0:end_frame=${frameCount}`,
                  'setpts=PTS-STARTPTS',
                  'format=rgba'
                );
              }
            }
          }

          // Scale to fit output frame + optional transform
          const scaleFactor = clip.transform?.scale ?? 1;
          const scaledW = Math.max(2, Math.round(outW * scaleFactor) & ~1);
          const scaledH = Math.max(2, Math.round(outH * scaleFactor) & ~1);
          chain.push(
            `scale=${scaledW}:${scaledH}:force_original_aspect_ratio=decrease`,
            `pad=${scaledW}:${scaledH}:(ow-iw)/2:(oh-ih)/2:color=black@0`
          );

          // Color grade via baked 32^3 .cube LUT
          if (clip.grade && !clip.grade.off) {
            const cubeText = resolveGradeCubeText(clip.grade);
            if (cubeText) {
              const cubePath = path.join(tmpDir, `grade_${ti}_${ci}.cube`);
              fs.writeFileSync(cubePath, cubeText, 'utf8');
              chain.push(`lut3d=file='${escapeFFmpegFilterPath(cubePath)}'`);
            }
          }

          // Fades on clip
          const fadeInDur = clip.fadeIn ?? 0;
          const fadeOutDur = clip.fadeOut ?? 0;
          const clipOutDur = frameCount / outFps;
          if (fadeInDur > 0.01) {
            chain.push(`fade=t=in:st=0:d=${fadeInDur.toFixed(3)}:alpha=1`);
          }
          if (fadeOutDur > 0.01) {
            const fadeOutSt = Math.max(0, clipOutDur - fadeOutDur);
            chain.push(`fade=t=out:st=${fadeOutSt.toFixed(3)}:d=${fadeOutDur.toFixed(3)}:alpha=1`);
          }

          // Transition In approximation on overlay alpha / dip to black
          if (clip.transitionIn && clip.transitionIn.duration > 0.02) {
            const td = Math.min(clipOutDur, clip.transitionIn.duration);
            if (clip.transitionIn.kind === 'dissolve' || clip.transitionIn.kind === 'wipe') {
              chain.push(`fade=t=in:st=0:d=${td.toFixed(3)}:alpha=1`);
            } else if (clip.transitionIn.kind === 'dipToBlack') {
              chain.push(`fade=t=in:st=0:d=${td.toFixed(3)}:alpha=0`);
            }
          }

          // Shift PTS to exact frame timeline position
          chain.push(`setpts=PTS+${startFrame}`);

          const clipLabel = `[vc_${ti}_${ci}]`;
          filterParts.push(`[${srcInputIdx}:v]${chain.join(',')}${clipLabel}`);

          const ox = Math.round((outW - scaledW) / 2 + (clip.transform?.x ?? 0) * outW);
          const oy = Math.round((outH - scaledH) / 2 + (clip.transform?.y ?? 0) * outH);
          const nextOutLabel = `[v_comp_${ti}_${ci}]`;
          filterParts.push(
            `${currentVideoLabel}${clipLabel}overlay=x=${ox}:y=${oy}:enable='between(n,${startFrame},${endFrame - 1})':eof_action=repeat${nextOutLabel}`
          );
          currentVideoLabel = nextOutLabel;
        }
      }

      // ASS subtitles for Titles & Captions
      const assText = generateAssSubtitles(project, rangeStart, rangeEnd, outW, outH);
      if (assText) {
        const assPath = path.join(tmpDir, 'overlays.ass');
        fs.writeFileSync(assPath, assText, 'utf8');
        const subOut = '[v_sub]';
        filterParts.push(`${currentVideoLabel}ass='${escapeFFmpegFilterPath(assPath)}'${subOut}`);
        currentVideoLabel = subOut;
      }

      // Finalize video format for H.264
      filterParts.push(`${currentVideoLabel}trim=start_frame=0:end_frame=${totalFrames},setpts=PTS-STARTPTS,format=yuv420p[vout]`);

      // Audio track mixing
      const anySolo = project.audioTracks.some((t) => t.solo);
      const audioTrackMap = new Map(project.audioTracks.map((t) => [t.id, t]));
      const audioLabels: string[] = [];

      const audioClips = project.clips.filter(
        (c) =>
          c.kind === 'audio' &&
          c.start + c.duration > rangeStart + 1e-4 &&
          c.start < rangeEnd - 1e-4
      );

      for (let ai = 0; ai < audioClips.length; ai++) {
        const clip = audioClips[ai];
        const track = audioTrackMap.get(clip.trackID);
        if (!track || track.muted || (anySolo && !track.solo)) continue;
        const asset = clip.assetID ? assetMap.get(clip.assetID) : undefined;
        if (!asset || !asset.hasAudio || !fs.existsSync(asset.path)) continue;

        const visStart = Math.max(rangeStart, clip.start);
        const visEnd = Math.min(rangeEnd, clip.start + clip.duration);
        const visDur = Math.max(0.03, visEnd - visStart);
        const s0 = Math.max(0, clipSourceTime(clip, visStart));
        const s1 = Math.max(s0 + 0.03, clipSourceTime(clip, visEnd));
        const delayMs = Math.round(Math.max(0, visStart - rangeStart) * 1000);

        inputs.push('-ss', s0.toFixed(4), '-t', ((s1 - s0) + 0.25).toFixed(4), '-i', asset.path);
        const aIdx = inputIdx++;
        const aChain: string[] = ['asetpts=PTS-STARTPTS', `atrim=0:${(s1 - s0).toFixed(4)}`, 'asetpts=PTS-STARTPTS'];

        if (clip.reversed) aChain.push('areverse', 'asetpts=PTS-STARTPTS');

        const avgSpeed = Math.max(0.05, (s1 - s0) / visDur);
        if (Math.abs(avgSpeed - 1) > 1e-3) {
          // Chain atempo filters to support arbitrary speeds (0.5..2.0 per stage)
          let spd = avgSpeed;
          while (spd > 2.0) {
            aChain.push('atempo=2.0');
            spd /= 2.0;
          }
          while (spd < 0.5) {
            aChain.push('atempo=0.5');
            spd /= 0.5;
          }
          aChain.push(`atempo=${spd.toFixed(4)}`);
        }

        const totalGainLinear = dbToLinear((clip.gainDB ?? 0) + (track.gainDB ?? 0));
        aChain.push(`volume=${totalGainLinear.toFixed(4)}`);

        const fadeInDur = clip.fadeIn ?? 0;
        const fadeOutDur = clip.fadeOut ?? 0;
        if (fadeInDur > 0.01) aChain.push(`afade=t=in:st=0:d=${fadeInDur.toFixed(3)}`);
        if (fadeOutDur > 0.01) {
          const fst = Math.max(0, visDur - fadeOutDur);
          aChain.push(`afade=t=out:st=${fst.toFixed(3)}:d=${fadeOutDur.toFixed(3)}`);
        }

        aChain.push(`adelay=${delayMs}|${delayMs}`, `apad=whole_dur=${exportDur.toFixed(4)}`);
        const label = `[ac_${ai}]`;
        filterParts.push(`[${aIdx}:a]${aChain.join(',')}${label}`);
        audioLabels.push(label);
      }

      if (audioLabels.length === 0) {
        inputs.push('-f', 'lavfi', '-i', `anullsrc=channel_layout=stereo:sample_rate=48000:d=${exportDur.toFixed(4)}`);
        const silentIdx = inputIdx++;
        filterParts.push(`[${silentIdx}:a]anull[a_mixed]`);
      } else if (audioLabels.length === 1) {
        filterParts.push(`${audioLabels[0]}aformat=sample_rates=48000:channel_layouts=stereo[a_mixed]`);
      } else {
        filterParts.push(`${audioLabels.join('')}amix=inputs=${audioLabels.length}:normalize=0:duration=first,aformat=sample_rates=48000:channel_layouts=stereo[a_mixed]`);
      }

      if (options.loudnessTarget !== null && audioLabels.length > 0) {
        filterParts.push(`[a_mixed]loudnorm=I=${options.loudnessTarget}:TP=-1.5:LRA=11,aresample=48000[aout]`);
      } else {
        filterParts.push(`[a_mixed]anull[aout]`);
      }

      const encoder = options.encoder === 'auto' ? await detectHardwareEncoder(paths) : options.encoder;
      const crf = options.quality === 'high' ? '16' : options.quality === 'medium' ? '21' : '27';

      const encArgs =
        encoder === 'libx264'
          ? ['-c:v', 'libx264', '-preset', options.quality === 'draft' ? 'veryfast' : 'medium', '-crf', crf]
          : ['-c:v', encoder, '-b:v', options.quality === 'high' ? '20M' : options.quality === 'medium' ? '12M' : '6M'];

      const filterScriptPath = path.join(tmpDir, 'filtergraph.txt');
      fs.writeFileSync(filterScriptPath, filterParts.join(';\n'), 'utf8');

      // FFmpeg 8/9 removed -filter_complex_script in favor of -/filter_complex
      let filterFlag = '-filter_complex_script';
      try {
        const { stdout: verOut } = await execFileAsync(paths.ffmpeg, ['-version'], { timeout: 3000 });
        const m = /ffmpeg version (?:n)?(\d+)/i.exec(verOut || '');
        if (!m || parseInt(m[1], 10) >= 7) filterFlag = '-/filter_complex';
      } catch {
        filterFlag = '-/filter_complex';
      }

      const ffArgs = [
        '-y',
        ...inputs,
        filterFlag, filterScriptPath,
        '-map', '[vout]',
        '-map', '[aout]',
        ...encArgs,
        '-c:a', 'aac',
        '-b:a', '192k',
        '-t', exportDur.toFixed(4),
        '-movflags', '+faststart',
        '-progress', 'pipe:1',
        options.outputPath,
      ];

      fs.mkdirSync(path.dirname(options.outputPath), { recursive: true });
      onProgress(5, `Encoding with ${encoder}...`);

      await new Promise<void>((resolve, reject) => {
        if (cancelled) {
          reject(new Error('Export cancelled'));
          return;
        }
        const proc = spawn(paths.ffmpeg, ffArgs);
        activeProc = proc;
        let stderr = '';
        proc.stderr.on('data', (d: Buffer) => {
          stderr += d.toString();
        });
        proc.stdout.on('data', (d: Buffer) => {
          const text = d.toString();
          const m = /out_time_us=(\d+)/.exec(text);
          if (m) {
            const sec = parseInt(m[1], 10) / 1_000_000;
            const pct = Math.min(98, Math.max(5, Math.round((sec / exportDur) * 95 + 4)));
            onProgress(pct, `Encoding (${Math.min(exportDur, sec).toFixed(1)}s / ${exportDur.toFixed(1)}s)`);
          }
        });
        proc.on('close', (code) => {
          activeProc = null;
          if (cancelled) reject(new Error('Export cancelled'));
          else if (code === 0) resolve();
          else reject(new Error(`FFmpeg exited with code ${code}: ${stderr.slice(-800)}`));
        });
        proc.on('error', (err) => reject(err));
      });

      onProgress(100, 'Done');
      return { outputPath: options.outputPath, duration: exportDur };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  })();

  return {
    cancel: () => {
      cancelled = true;
      if (activeProc) activeProc.kill('SIGTERM');
    },
    promise,
  };
}
