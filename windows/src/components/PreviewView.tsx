import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Pause,
  Play,
  Repeat,
  SkipBack,
  SkipForward,
} from 'lucide-react';
import { WebGLCompositor } from '../engine/WebGLCompositor';
import { useEditorStore } from '../store/editorStore';
import { projectDuration } from '../shared/timelineOps';
import { formatTimecode, parseTimecode } from '../shared/shortcuts';
import { useI18n } from '../shared/i18n';

export const compositorSingleton = new WebGLCompositor();

export const PreviewView: React.FC = () => {
  const { t } = useI18n();
  const project = useEditorStore((s) => s.activeProject());
  const playhead = useEditorStore((s) => s.playhead);
  const playing = useEditorStore((s) => s.playing);
  const playbackRate = useEditorStore((s) => s.playbackRate);
  const loop = useEditorStore((s) => s.loop);
  const timeStyle = useEditorStore((s) => s.timeStyle);
  const meters = useEditorStore((s) => s.meters);

  const setPlayhead = useEditorStore((s) => s.setPlayhead);
  const setPlaying = useEditorStore((s) => s.setPlaying);
  const toggleLoop = useEditorStore((s) => s.toggleLoop);
  const setMeters = useEditorStore((s) => s.setMeters);

  const glCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const [editingTc, setEditingTc] = useState(false);
  const [tcDraft, setTcDraft] = useState('');

  useEffect(() => {
    if (glCanvasRef.current) {
      compositorSingleton.init(glCanvasRef.current);
    }
  }, []);

  useEffect(() => {
    let raf = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;

      const state = useEditorStore.getState();
      const proj = state.activeProject();
      const totalDur = Math.max(0.1, projectDuration(proj));
      const rangeStart = proj.inPoint ?? 0;
      const rangeEnd = proj.outPoint ?? totalDur;

      let nextT = state.playhead;
      if (state.playing) {
        nextT += dt * (state.playbackRate || 1);
        if (nextT >= rangeEnd) {
          if (state.loop) {
            nextT = rangeStart;
          } else {
            nextT = rangeEnd;
            state.setPlaying(false);
          }
        } else if (nextT < 0) {
          nextT = 0;
          state.setPlaying(false);
        }
        state.setPlayhead(nextT);
      }

      if (!compositorSingleton.isSnapshotting()) {
        compositorSingleton.renderFrame(
          proj,
          nextT,
          state.playing,
          state.playbackRate,
          overlayCanvasRef.current
        );
      }

      if (state.playing) {
        const m = compositorSingleton.sampleMeters();
        setMeters(m.left, m.right);
      } else if (state.meters.left > 0 || state.meters.right > 0) {
        setMeters(0, 0);
      }

      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [setMeters]);

  const totalDur = projectDuration(project);
  const frameStep = 1 / (project.fps || 30);
  const maxCanvasDim = 1920;
  const canvasScale = Math.min(1, maxCanvasDim / Math.max(1, project.width, project.height));
  const canvasW = Math.max(2, Math.round(project.width * canvasScale));
  const canvasH = Math.max(2, Math.round(project.height * canvasScale));

  const commitTimecode = () => {
    setEditingTc(false);
    const parsed = parseTimecode(tcDraft, project.fps);
    if (parsed !== null) setPlayhead(parsed);
  };

  return (
    <div
      style={{
        flex: 1,
        minWidth: 0,
        background: 'var(--er-bg)',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <div
        ref={stageRef}
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 16,
          background: '#050505',
          position: 'relative',
        }}
      >
        <div
          style={{
            position: 'relative',
            aspectRatio: `${project.width} / ${project.height}`,
            maxWidth: '100%',
            maxHeight: '100%',
            width: project.width >= project.height ? '100%' : 'auto',
            height: project.width >= project.height ? 'auto' : '100%',
            background: '#000',
            boxShadow: '0 8px 32px rgba(0,0,0,0.65)',
            border: '1px solid var(--er-stroke)',
          }}
        >
          <canvas
            ref={glCanvasRef}
            width={canvasW}
            height={canvasH}
            style={{ width: '100%', height: '100%', display: 'block' }}
          />
          <canvas
            ref={overlayCanvasRef}
            width={canvasW}
            height={canvasH}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}
          />
        </div>

        {/* Stereo VU Meter */}
        <div
          style={{
            position: 'absolute',
            right: 12,
            top: 16,
            bottom: 16,
            width: 12,
            display: 'flex',
            gap: 2,
          }}
          title={t('prev.vuTitle')}
        >
          {[meters.left, meters.right].map((lvl, idx) => (
            <div
              key={idx}
              style={{
                flex: 1,
                background: 'var(--er-well)',
                borderRadius: 2,
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'flex-end',
              }}
            >
              <div
                style={{
                  height: `${Math.min(100, Math.round(lvl * 100))}%`,
                  background: lvl > 0.85 ? 'var(--er-accent)' : 'var(--er-meter-low)',
                  transition: 'height 60ms linear',
                }}
              />
            </div>
          ))}
        </div>
      </div>

      {/* Transport Bar */}
      <div
        style={{
          height: 40,
          background: 'var(--er-transport)',
          borderTop: '1px solid var(--er-stroke)',
          borderBottom: '1px solid var(--er-stroke)',
          padding: '0 14px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 160 }}>
          {editingTc ? (
            <input
              autoFocus
              value={tcDraft}
              onChange={(e) => setTcDraft(e.target.value)}
              onBlur={commitTimecode}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitTimecode();
                if (e.key === 'Escape') setEditingTc(false);
              }}
              style={{
                width: 96,
                background: 'var(--er-field)',
                border: '1px solid var(--er-accent)',
                borderRadius: 4,
                padding: '2px 6px',
                fontFamily: 'Consolas, monospace',
                fontSize: 12,
              }}
            />
          ) : (
            <button
              onClick={() => {
                setTcDraft(formatTimecode(playhead, project.fps, timeStyle));
                setEditingTc(true);
              }}
              title={t('prev.tcTip')}
              style={{
                fontFamily: 'Consolas, monospace',
                fontSize: 12.5,
                fontWeight: 600,
                color: 'var(--er-text)',
              }}
            >
              {formatTimecode(playhead, project.fps, timeStyle)}
            </button>
          )}
          <span style={{ color: 'var(--er-text-faint)', fontFamily: 'Consolas, monospace', fontSize: 11.5 }}>
            / {formatTimecode(totalDur, project.fps, timeStyle)}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            onClick={() => setPlayhead(project.inPoint ?? 0)}
            title={t('prev.goStart')}
            style={{ padding: 5, color: 'var(--er-text-dim)' }}
          >
            <SkipBack size={14} />
          </button>
          <button
            onClick={() => {
              setPlaying(false);
              setPlayhead(Math.max(0, playhead - frameStep));
            }}
            title={t('prev.prevFrame')}
            style={{ padding: 5, color: 'var(--er-text-dim)' }}
          >
            <ChevronLeft size={15} />
          </button>
          <button
            onClick={() => setPlaying(!playing)}
            title={t('prev.playPause')}
            style={{
              width: 30,
              height: 30,
              borderRadius: '50%',
              background: 'var(--er-text)',
              color: 'var(--er-on-text)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {playing ? <Pause size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" style={{ marginLeft: 1 }} />}
          </button>
          <button
            onClick={() => {
              setPlaying(false);
              setPlayhead(playhead + frameStep);
            }}
            title={t('prev.nextFrame')}
            style={{ padding: 5, color: 'var(--er-text-dim)' }}
          >
            <ChevronRight size={15} />
          </button>
          <button
            onClick={() => setPlayhead(project.outPoint ?? totalDur)}
            title={t('prev.goEnd')}
            style={{ padding: 5, color: 'var(--er-text-dim)' }}
          >
            <SkipForward size={14} />
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 160, justifyContent: 'flex-end' }}>
          {playing && playbackRate !== 1 && (
            <span style={{ fontSize: 11, color: 'var(--er-accent)', fontWeight: 600 }}>{playbackRate}×</span>
          )}
          <span style={{ fontSize: 11, color: 'var(--er-text-faint)' }}>
            {project.width}×{project.height} · {project.fps}fps
          </span>
          <button
            onClick={toggleLoop}
            title={t('prev.loop')}
            style={{ padding: 4, color: loop ? 'var(--er-accent)' : 'var(--er-text-dim)' }}
          >
            <Repeat size={14} />
          </button>
          <button
            onClick={() => stageRef.current?.requestFullscreen?.()}
            title={t('prev.fullscreen')}
            style={{ padding: 4, color: 'var(--er-text-dim)' }}
          >
            <Maximize2 size={14} />
          </button>
        </div>
      </div>
    </div>
  );
};

export async function renderFrameSnapshotDataUrl(time?: number): Promise<string | null> {
  const state = useEditorStore.getState();
  const project = state.activeProject();
  const t = time ?? state.playhead;
  const maxSnap = 960;
  const snapScale = Math.min(1, maxSnap / Math.max(1, project.width, project.height));
  const w = Math.max(2, Math.round(project.width * snapScale));
  const h = Math.max(2, Math.round(project.height * snapScale));

  const domCanvases = document.querySelectorAll('canvas');
  const mainGl = domCanvases[0] as HTMLCanvasElement | undefined;
  const mainOv = domCanvases[1] as HTMLCanvasElement | undefined;
  if (mainGl) {
    compositorSingleton.setSnapshotting(true);
    try {
      await compositorSingleton.prepareFrameForSnapshot(project, t);
      compositorSingleton.renderFrame(project, t, false, 1, mainOv ?? null);
      const out = document.createElement('canvas');
      out.width = w;
      out.height = h;
      const ctx = out.getContext('2d')!;
      ctx.drawImage(mainGl, 0, 0, w, h);
      if (mainOv) ctx.drawImage(mainOv, 0, 0, w, h);
      return out.toDataURL('image/png');
    } finally {
      compositorSingleton.setSnapshotting(false);
    }
  }
  return null;
}
