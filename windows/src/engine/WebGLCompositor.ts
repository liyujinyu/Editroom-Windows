import { Clip, ColorGrade, MediaAsset, Project, clipFadeGain, dbToLinear } from '../shared/types';
import { CubeLUT, GRADE_CUBE_DIMENSION, bakeGradeCube, parseCubeLUT } from '../shared/colorMath';
import { clipSourceTime } from '../shared/speedRamp';

const VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPos;
layout(location = 1) in vec2 aUv;
uniform vec2 uScale;
uniform vec2 uOffset;
out vec2 vUv;
void main() {
  vec2 p = aPos * uScale + vec2(uOffset.x * 2.0, -uOffset.y * 2.0);
  gl_Position = vec4(p, 0.0, 1.0);
  vUv = aUv;
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 vUv;
uniform sampler2D uTex;
uniform sampler3D uLut;
uniform int uUseLut;
uniform float uAlpha;
uniform float uDipBlack;
uniform float uWipeX;
uniform vec4 uSolidColor;
uniform int uIsSolid;
out vec4 fragColor;
void main() {
  if (vUv.x < uWipeX) discard;
  vec4 col = uIsSolid == 1 ? uSolidColor : texture(uTex, vUv);
  if (uUseLut == 1) {
    vec3 graded = texture(uLut, clamp(col.rgb, 0.0, 1.0)).rgb;
    col.rgb = graded;
  }
  col.rgb *= (1.0 - uDipBlack);
  fragColor = vec4(col.rgb, col.a * uAlpha);
}
`;

export function mediaUrlForAsset(asset: MediaAsset): string {
  const filePath = asset.playablePath ?? asset.path;
  return `editroom-media://local/?path=${encodeURIComponent(filePath)}`;
}

interface MediaSlot {
  assetId: string;
  kind: 'video' | 'audio' | 'image';
  el: HTMLVideoElement | HTMLAudioElement | HTMLImageElement;
  ready: boolean;
  tex: WebGLTexture | null;
}

export class WebGLCompositor {
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private lutTex: WebGLTexture | null = null;
  private identityLut: WebGLTexture | null = null;
  private slots = new Map<string, MediaSlot>();
  private lutCache = new Map<string, Uint8Array>();
  private customLutCache = new Map<string, CubeLUT>();

  private audioCtx: AudioContext | null = null;
  private analyserL: AnalyserNode | null = null;
  private analyserR: AnalyserNode | null = null;
  private audioSources = new Map<string, { source: MediaElementAudioSourceNode; gain: GainNode }>();
  private meterBufL = new Float32Array(256);
  private meterBufR = new Float32Array(256);
  private snapshotting = false;
  private hasRenderedFrame = false;
  private holdStartMs: number | null = null;

  isSnapshotting(): boolean {
    return this.snapshotting;
  }

  setSnapshotting(active: boolean): void {
    this.snapshotting = active;
  }

  init(canvas: HTMLCanvasElement): void {
    const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true, premultipliedAlpha: false });
    if (!gl) return;
    this.gl = gl;

    const vs = this.compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = this.compile(gl.FRAGMENT_SHADER, FRAG_SRC);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    this.program = prog;

    const quad = new Float32Array([
      -1, -1, 0, 1,
       1, -1, 1, 1,
      -1,  1, 0, 0,
       1,  1, 1, 0,
    ]);
    const vao = gl.createVertexArray()!;
    const vbo = gl.createBuffer()!;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.bindVertexArray(null);
    this.vao = vao;

    this.lutTex = gl.createTexture();
    this.identityLut = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, this.identityLut);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 2, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([
      0, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 255, 255, 255, 0, 255,
      0, 0, 255, 255, 255, 0, 255, 255, 0, 255, 255, 255, 255, 255, 255, 255,
    ]));

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  private compile(type: number, src: string): WebGLShader {
    const gl = this.gl!;
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    return s;
  }

  private ensureAudioGraph(): void {
    if (this.audioCtx) return;
    try {
      const ctx = new AudioContext();
      const splitter = ctx.createChannelSplitter(2);
      const aL = ctx.createAnalyser();
      const aR = ctx.createAnalyser();
      aL.fftSize = 256;
      aR.fftSize = 256;
      splitter.connect(aL, 0);
      splitter.connect(aR, 1);
      splitter.connect(ctx.destination);
      this.audioCtx = ctx;
      this.analyserL = aL;
      this.analyserR = aR;
    } catch {
      // ignore if audio unavailable
    }
  }

  sampleMeters(): { left: number; right: number } {
    if (!this.analyserL || !this.analyserR) return { left: 0, right: 0 };
    this.analyserL.getFloatTimeDomainData(this.meterBufL);
    this.analyserR.getFloatTimeDomainData(this.meterBufR);
    let pkL = 0;
    let pkR = 0;
    for (let i = 0; i < this.meterBufL.length; i++) {
      pkL = Math.max(pkL, Math.abs(this.meterBufL[i]));
      pkR = Math.max(pkR, Math.abs(this.meterBufR[i]));
    }
    return { left: Math.min(1, pkL * 1.4), right: Math.min(1, pkR * 1.4) };
  }

  syncMediaAssets(assets: MediaAsset[]): void {
    const validIds = new Set(assets.map((a) => a.id));
    for (const [id, slot] of this.slots.entries()) {
      if (!validIds.has(id)) {
        if (slot.el instanceof HTMLMediaElement) {
          slot.el.pause();
          slot.el.src = '';
        }
        if (slot.tex && this.gl) this.gl.deleteTexture(slot.tex);
        this.slots.delete(id);
      }
    }

    for (const a of assets) {
      if (this.slots.has(a.id)) continue;
      const url = mediaUrlForAsset(a);
      if (a.kind === 'image') {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        const slot: MediaSlot = { assetId: a.id, kind: 'image', el: img, ready: false, tex: null };
        img.onload = () => {
          slot.ready = true;
        };
        img.onerror = () => {
          console.error('[Editroom] image load error:', url);
        };
        img.src = url;
        this.slots.set(a.id, slot);
      } else {
        const el = document.createElement(a.kind === 'audio' ? 'audio' : 'video') as HTMLVideoElement | HTMLAudioElement;
        el.preload = 'auto';
        el.crossOrigin = 'anonymous';
        if (el instanceof HTMLVideoElement) {
          el.muted = true; // Unmuted automatically when linked audio clip plays
          el.playsInline = true;
        }
        const slot: MediaSlot = { assetId: a.id, kind: a.kind, el, ready: false, tex: null };
        const markReady = () => {
          slot.ready = true;
        };
        el.addEventListener('loadeddata', markReady);
        el.addEventListener('canplay', markReady);
        el.addEventListener('error', () => {
          console.error('[Editroom] media load error:', url, el.error?.message || el.error?.code);
        });
        el.src = url;
        this.slots.set(a.id, slot);
      }
    }
  }

  async prepareFrameForSnapshot(project: Project, playhead: number, timeoutMs = 5000): Promise<void> {
    this.syncMediaAssets(project.assets);
    const waits: Promise<void>[] = [];

    for (const track of project.videoTracks) {
      if (track.hidden) continue;
      const clip = project.clips.find(
        (c) => c.trackID === track.id && c.kind !== 'text' && c.kind !== 'audio' && playhead >= c.start && playhead < c.start + c.duration
      );
      if (!clip || clip.kind === 'solid' || !clip.assetID) continue;
      const slot = this.slots.get(clip.assetID);
      if (!slot) continue;

      if (slot.el instanceof HTMLImageElement) {
        if (!slot.ready && !slot.el.complete) {
          waits.push(
            new Promise((resolve) => {
              const img = slot.el as HTMLImageElement;
              const timer = window.setTimeout(done, timeoutMs);
              function done() {
                window.clearTimeout(timer);
                img.removeEventListener('load', done);
                img.removeEventListener('error', done);
                resolve();
              }
              img.addEventListener('load', done);
              img.addEventListener('error', done);
            })
          );
        }
        continue;
      }

      if (slot.el instanceof HTMLVideoElement) {
        const video = slot.el;
        if (!video.paused) video.pause();
        const targetSrcTime = clipSourceTime(clip, playhead);
        waits.push(
          new Promise((resolve) => {
            const timer = window.setTimeout(finish, timeoutMs);
            function finish() {
              window.clearTimeout(timer);
              video.removeEventListener('loadedmetadata', onMeta);
              video.removeEventListener('loadeddata', onMeta);
              video.removeEventListener('canplay', onMeta);
              video.removeEventListener('loadeddata', onFrameReady);
              video.removeEventListener('canplay', onFrameReady);
              video.removeEventListener('seeked', onSeeked);
              video.removeEventListener('error', finish);
              resolve();
            }
            function onFrameReady() {
              if (video.readyState >= 2 && video.videoWidth > 0) {
                finish();
              }
            }
            function onSeeked() {
              if (video.readyState >= 2 && video.videoWidth > 0) {
                finish();
              } else {
                video.addEventListener('loadeddata', onFrameReady);
                video.addEventListener('canplay', onFrameReady);
              }
            }
            function seekToTarget() {
              if (Math.abs(video.currentTime - targetSrcTime) <= 0.035 && !video.seeking) {
                onSeeked();
                return;
              }
              video.addEventListener('seeked', onSeeked);
              video.currentTime = targetSrcTime;
            }
            function onMeta() {
              if (video.readyState >= 1) {
                video.removeEventListener('loadedmetadata', onMeta);
                video.removeEventListener('loadeddata', onMeta);
                video.removeEventListener('canplay', onMeta);
                seekToTarget();
              }
            }

            video.addEventListener('error', finish);
            if (video.readyState >= 1) {
              seekToTarget();
            } else {
              video.addEventListener('loadedmetadata', onMeta);
              video.addEventListener('loadeddata', onMeta);
              video.addEventListener('canplay', onMeta);
            }
          })
        );
      }
    }

    if (waits.length > 0) {
      await Promise.all(waits);
    }
  }

  private async ensureCustomCube(lookPath: string): Promise<CubeLUT | null> {
    if (this.customLutCache.has(lookPath)) return this.customLutCache.get(lookPath)!;
    if (!lookPath.toLowerCase().endsWith('.cube') || !window.editroom) return null;
    try {
      const txt = await window.editroom.readTextFile(lookPath);
      const parsed = parseCubeLUT(txt);
      if (parsed) this.customLutCache.set(lookPath, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  private getBakedCube(grade: ColorGrade): Uint8Array | null {
    const key = JSON.stringify(grade);
    if (this.lutCache.has(key)) return this.lutCache.get(key)!;
    let custom: CubeLUT | null = null;
    if (grade.look && grade.look.toLowerCase().endsWith('.cube')) {
      custom = this.customLutCache.get(grade.look) ?? null;
      if (!custom) void this.ensureCustomCube(grade.look);
    }
    const baked = bakeGradeCube(grade, custom);
    if (baked) {
      if (this.lutCache.size > 120) this.lutCache.clear();
      this.lutCache.set(key, baked);
    }
    return baked;
  }

  renderFrame(
    project: Project,
    playhead: number,
    playing: boolean,
    playbackRate: number,
    overlayCanvas: HTMLCanvasElement | null
  ): void {
    const gl = this.gl;
    if (!gl || !this.program || !this.vao) return;

    this.syncMediaAssets(project.assets);

    const activeClips: Clip[] = [];
    const activeVideoClipAssets = new Set<string>();
    const activeAudioClipAssets = new Set<string>();
    let hasUnreadyActiveVideo = false;

    // Collect & sync active video clips bottom-to-top before clearing the backbuffer
    for (const track of project.videoTracks) {
      if (track.hidden) continue;
      const clip = project.clips.find(
        (c) => c.trackID === track.id && c.kind !== 'text' && c.kind !== 'audio' && playhead >= c.start && playhead < c.start + c.duration
      );
      if (!clip) continue;
      activeClips.push(clip);

      if (clip.kind !== 'solid' && clip.assetID) {
        const slot = this.slots.get(clip.assetID);
        if (!this.snapshotting) {
          activeVideoClipAssets.add(clip.assetID);
          if (slot && slot.el instanceof HTMLVideoElement) {
            const targetSrcTime = clipSourceTime(clip, playhead);
            if (playing && !clip.freeze && !clip.reversed) {
              const rate = Math.max(0.1, Math.min(8, clip.speed * Math.abs(playbackRate)));
              if (Math.abs(slot.el.playbackRate - rate) > 0.05) slot.el.playbackRate = rate;
              if (Math.abs(slot.el.currentTime - targetSrcTime) > 0.25) slot.el.currentTime = targetSrcTime;
              if (slot.el.paused) void slot.el.play().catch(() => undefined);
            } else {
              if (!slot.el.paused) slot.el.pause();
              if (Math.abs(slot.el.currentTime - targetSrcTime) > 0.035) slot.el.currentTime = targetSrcTime;
            }
          }
        }
        if (slot && slot.el instanceof HTMLVideoElement && slot.el.readyState < 2 && !slot.el.error) {
          hasUnreadyActiveVideo = true;
        }
      }
    }

    const nowMs = performance.now();
    let shouldHoldLastFrame = false;
    if (playing && !this.snapshotting && this.hasRenderedFrame && hasUnreadyActiveVideo) {
      if (this.holdStartMs === null) this.holdStartMs = nowMs;
      if (nowMs - this.holdStartMs < 250) {
        shouldHoldLastFrame = true;
      } else {
        this.holdStartMs = null;
      }
    } else {
      this.holdStartMs = null;
    }

    if (!shouldHoldLastFrame) {
      gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.program);
      gl.bindVertexArray(this.vao);

      for (const clip of activeClips) {
        this.drawVisualClip(gl, project, clip, playhead);
      }
      this.hasRenderedFrame = true;
    }

    if (!this.snapshotting) {
      // Pause inactive videos
      for (const slot of this.slots.values()) {
        if (slot.kind === 'video' && slot.el instanceof HTMLVideoElement && !activeVideoClipAssets.has(slot.assetId)) {
          if (!slot.el.paused) slot.el.pause();
        }
      }

      // Audio playback sync
      const anySolo = project.audioTracks.some((t) => t.solo);
      const trackMap = new Map(project.audioTracks.map((t) => [t.id, t]));
      for (const clip of project.clips) {
        if (clip.kind !== 'audio' || !clip.assetID) continue;
        const tr = trackMap.get(clip.trackID);
        if (!tr || tr.muted || (anySolo && !tr.solo)) continue;
        if (playhead >= clip.start && playhead < clip.start + clip.duration) {
          activeAudioClipAssets.add(clip.assetID);
          const slot = this.slots.get(clip.assetID);
          if (slot && slot.el instanceof HTMLMediaElement) {
            const targetSrc = clipSourceTime(clip, playhead);
            const linearGain = Math.min(1.5, dbToLinear(clip.gainDB + tr.gainDB) * clipFadeGain(clip, playhead));
            slot.el.volume = Math.min(1, Math.max(0, linearGain));
            if (playing && !clip.reversed) {
              this.ensureAudioGraph();
              if (this.audioCtx?.state === 'suspended') void this.audioCtx.resume();
              if (this.audioCtx && !this.audioSources.has(clip.assetID)) {
                try {
                  const srcNode = this.audioCtx.createMediaElementSource(slot.el);
                  const gainNode = this.audioCtx.createGain();
                  srcNode.connect(gainNode);
                  gainNode.connect(this.audioCtx.destination);
                  if (this.analyserL && this.analyserR) {
                    const sp = this.audioCtx.createChannelSplitter(2);
                    gainNode.connect(sp);
                    sp.connect(this.analyserL, 0);
                    sp.connect(this.analyserR, 1);
                  }
                  this.audioSources.set(clip.assetID, { source: srcNode, gain: gainNode });
                } catch {
                  // ignore if already connected
                }
              }
              const rate = Math.max(0.25, Math.min(4, clip.speed * Math.abs(playbackRate)));
              slot.el.muted = false;
              if (Math.abs(slot.el.playbackRate - rate) > 0.05) slot.el.playbackRate = rate;
              if (Math.abs(slot.el.currentTime - targetSrc) > 0.25) slot.el.currentTime = targetSrc;
              if (slot.el.paused) void slot.el.play().catch(() => undefined);
            } else {
              if (slot.el instanceof HTMLVideoElement) slot.el.muted = true;
              if (!slot.el.paused) slot.el.pause();
            }
          }
        }
      }

      for (const slot of this.slots.values()) {
        if (slot.el instanceof HTMLMediaElement && !activeAudioClipAssets.has(slot.assetId)) {
          if (slot.el instanceof HTMLVideoElement) slot.el.muted = true;
          if (slot.kind === 'audio' && !slot.el.paused) slot.el.pause();
        }
      }

      // Pre-seek upcoming video clips during continuous playback so cuts switch without black flashes
      if (playing) {
        const preSeeked = new Set<string>();
        const hiddenTracks = new Set(project.videoTracks.filter((t) => t.hidden).map((t) => t.id));
        const upcoming = project.clips
          .filter(
            (c) =>
              c.kind === 'video' &&
              !!c.assetID &&
              !hiddenTracks.has(c.trackID) &&
              c.start > playhead &&
              c.start <= playhead + 1.2
          )
          .sort((a, b) => a.start - b.start);
        for (const clip of upcoming) {
          const assetId = clip.assetID!;
          if (preSeeked.has(assetId) || activeVideoClipAssets.has(assetId) || activeAudioClipAssets.has(assetId)) {
            continue;
          }
          preSeeked.add(assetId);
          const slot = this.slots.get(assetId);
          if (slot && slot.el instanceof HTMLVideoElement && slot.el.readyState >= 1 && !slot.el.seeking) {
            if (!slot.el.paused) slot.el.pause();
            const preSeekTime = clipSourceTime(clip, clip.start);
            if (Math.abs(slot.el.currentTime - preSeekTime) > 0.05) {
              slot.el.currentTime = preSeekTime;
            }
          }
        }
      }
    }

    // 2D Overlay for Titles & Captions
    if (overlayCanvas) {
      this.drawOverlay2D(project, playhead, overlayCanvas);
    }
  }

  private drawVisualClip(gl: WebGL2RenderingContext, project: Project, clip: Clip, playhead: number): void {
    const prog = this.program!;
    const uScale = gl.getUniformLocation(prog, 'uScale');
    const uOffset = gl.getUniformLocation(prog, 'uOffset');
    const uTex = gl.getUniformLocation(prog, 'uTex');
    const uLut = gl.getUniformLocation(prog, 'uLut');
    const uUseLut = gl.getUniformLocation(prog, 'uUseLut');
    const uAlpha = gl.getUniformLocation(prog, 'uAlpha');
    const uDipBlack = gl.getUniformLocation(prog, 'uDipBlack');
    const uWipeX = gl.getUniformLocation(prog, 'uWipeX');
    const uSolidColor = gl.getUniformLocation(prog, 'uSolidColor');
    const uIsSolid = gl.getUniformLocation(prog, 'uIsSolid');

    const scale = clip.transform?.scale ?? 1;
    let aspectScaleX = scale;
    let aspectScaleY = scale;

    if (clip.kind === 'solid') {
      gl.uniform1i(uIsSolid, 1);
      gl.uniform4f(uSolidColor, clip.color.r, clip.color.g, clip.color.b, clip.color.a);
    } else {
      const slot = clip.assetID ? this.slots.get(clip.assetID) : undefined;
      if (!slot) return;
      if (slot.el instanceof HTMLVideoElement) {
        if (slot.el.readyState < 2) return;
      } else if (!slot.ready) {
        return;
      }
      let mediaW = project.width;
      let mediaH = project.height;
      if (slot.el instanceof HTMLVideoElement) {
        mediaW = slot.el.videoWidth || project.width;
        mediaH = slot.el.videoHeight || project.height;
      } else if (slot.el instanceof HTMLImageElement) {
        mediaW = slot.el.naturalWidth || project.width;
        mediaH = slot.el.naturalHeight || project.height;
      }

      const seqAspect = project.width / Math.max(1, project.height);
      const medAspect = mediaW / Math.max(1, mediaH);
      if (medAspect > seqAspect) {
        aspectScaleY = scale * (seqAspect / medAspect);
      } else {
        aspectScaleX = scale * (medAspect / seqAspect);
      }

      if (!slot.tex) {
        slot.tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, slot.tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      } else {
        gl.bindTexture(gl.TEXTURE_2D, slot.tex);
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, slot.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, slot.el as any);
      gl.uniform1i(uTex, 0);
      gl.uniform1i(uIsSolid, 0);
    }

    gl.uniform2f(uScale, aspectScaleX, aspectScaleY);
    gl.uniform2f(uOffset, clip.transform?.x ?? 0, clip.transform?.y ?? 0);

    // Baked 32^3 LUT
    const baked = clip.grade && !clip.grade.off ? this.getBakedCube(clip.grade) : null;
    gl.activeTexture(gl.TEXTURE1);
    if (baked && this.lutTex) {
      gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
      gl.texImage3D(
        gl.TEXTURE_3D,
        0,
        gl.RGBA8,
        GRADE_CUBE_DIMENSION,
        GRADE_CUBE_DIMENSION,
        GRADE_CUBE_DIMENSION,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        baked
      );
      gl.uniform1i(uUseLut, 1);
    } else {
      gl.bindTexture(gl.TEXTURE_3D, this.identityLut);
      gl.uniform1i(uUseLut, 0);
    }
    gl.uniform1i(uLut, 1);

    // Alpha fades & transitions
    let alpha = clipFadeGain(clip, playhead);
    let dipBlack = 0;
    let wipeX = 0;
    if (clip.transitionIn && clip.transitionIn.duration > 0.01) {
      const p = Math.min(1, Math.max(0, (playhead - clip.start) / clip.transitionIn.duration));
      if (p < 1) {
        if (clip.transitionIn.kind === 'dissolve') alpha *= p;
        else if (clip.transitionIn.kind === 'dipToBlack') dipBlack = 1 - p;
        else if (clip.transitionIn.kind === 'wipe') wipeX = 1 - p;
      }
    }
    gl.uniform1f(uAlpha, alpha);
    gl.uniform1f(uDipBlack, dipBlack);
    gl.uniform1f(uWipeX, wipeX);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private drawOverlay2D(project: Project, playhead: number, canvas: HTMLCanvasElement): void {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    const scale = h / 1080;

    for (const track of project.videoTracks) {
      if (track.hidden) continue;
      for (const clip of project.clips) {
        if (clip.trackID !== track.id || clip.kind !== 'text') continue;
        if (playhead < clip.start || playhead >= clip.start + clip.duration) continue;

        const alpha = clipFadeGain(clip, playhead);
        ctx.save();
        ctx.globalAlpha = alpha;
        const ts = clip.text;
        const pxSize = Math.max(10, ts.size * scale);
        ctx.font = `${ts.bold ? '700' : '400'} ${pxSize}px "${ts.fontName || 'Segoe UI'}", sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        if (ts.shadow?.on) {
          ctx.shadowColor = `rgba(${Math.round(ts.shadow.color.r * 255)},${Math.round(ts.shadow.color.g * 255)},${Math.round(ts.shadow.color.b * 255)},${ts.shadow.opacity})`;
          ctx.shadowBlur = ts.shadow.blur * scale;
          ctx.shadowOffsetY = ts.shadow.distance * scale;
        }

        const lines = (ts.string || '').split('\n');
        const lineHeight = pxSize * 1.22;
        const baseY = ts.y * h - ((lines.length - 1) * lineHeight) / 2;
        const cx = ts.x * w;

        lines.forEach((line, idx) => {
          const ly = baseY + idx * lineHeight;
          if (ts.outline?.on && ts.outline.width > 0) {
            ctx.lineWidth = ts.outline.width * scale;
            ctx.strokeStyle = `rgba(${Math.round(ts.outline.color.r * 255)},${Math.round(ts.outline.color.g * 255)},${Math.round(ts.outline.color.b * 255)},${ts.outline.color.a})`;
            ctx.strokeText(line, cx, ly);
          }
          ctx.fillStyle = `rgba(${Math.round(ts.color.r * 255)},${Math.round(ts.color.g * 255)},${Math.round(ts.color.b * 255)},${ts.color.a})`;
          ctx.fillText(line, cx, ly);
        });
        ctx.restore();
      }
    }

    // Captions Track
    if (project.captionStyle.enabled && !project.captionStyle.hidden) {
      const cue = project.captions.find((c) => playhead >= c.start && playhead <= c.end);
      if (cue) {
        ctx.save();
        const pxSize = Math.max(14, project.captionStyle.size * scale);
        ctx.font = `700 ${pxSize}px "Segoe UI", sans-serif`;
        ctx.textBaseline = 'middle';
        const cy = project.captionStyle.position * h;
        const words = cue.words && cue.words.length > 0
          ? cue.words
          : [{ word: cue.text, start: cue.start, end: cue.end }];

        const gap = pxSize * 0.28;
        const widths = words.map((wd) => ctx.measureText(wd.word).width);
        const totalW = widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, words.length - 1);

        // Subtle pill background
        ctx.fillStyle = 'rgba(0, 0, 0, 0.58)';
        const padX = pxSize * 0.45;
        const padY = pxSize * 0.25;
        ctx.beginPath();
        ctx.roundRect(w / 2 - totalW / 2 - padX, cy - pxSize / 2 - padY, totalW + padX * 2, pxSize + padY * 2, 8 * scale);
        ctx.fill();

        let cursorX = w / 2 - totalW / 2;
        ctx.textAlign = 'left';
        words.forEach((wd, i) => {
          const isActive = project.captionStyle.highlight && playhead >= wd.start && playhead <= wd.end;
          ctx.fillStyle = isActive ? '#FF4A1C' : '#F2F2F0';
          ctx.fillText(wd.word, cursorX, cy);
          cursorX += widths[i] + gap;
        });
        ctx.restore();
      }
    }
  }
}
