import { create } from 'zustand';
import {
  AppSettings,
  BeatAnalysis,
  CaptionStyle,
  Clip,
  ClipTransform,
  ColorGrade,
  ExportOptions,
  FadeCurve,
  MarkerTint,
  MediaAsset,
  Project,
  RGBA,
  TextStyle,
  ThemeName,
  TimeStyle,
  TrackKind,
  Transcript,
  Transition,
  createDefaultProject,
  uid,
} from '../shared/types';
import { applyThemeToDocument } from '../shared/themes';
import { BUILT_IN_LOOKS } from '../shared/colorMath';
import * as ops from '../shared/timelineOps';

export interface WorkspaceTab {
  id: string;
  filePath: string | null;
  dirty: boolean;
  project: Project;
  past: Project[];
  future: Project[];
}

export type ActiveTool = 'select' | 'blade';

export interface EditorState {
  tabs: WorkspaceTab[];
  activeTabId: string;
  selectedClipIds: string[];
  playhead: number;
  playing: boolean;
  playbackRate: number;
  loop: boolean;
  activeTool: ActiveTool;
  snapping: boolean;
  beatSnap: boolean;
  pxPerSec: number;
  copiedGrade: ColorGrade | null;
  theme: ThemeName;
  timeStyle: TimeStyle;
  settings: AppSettings;
  showExport: boolean;
  showSettings: boolean;
  settingsTab: 'general' | 'shortcuts' | 'mcp' | 'captions';
  mcpStatus: { running: boolean; port: number | null; clients: Array<{ id: string; name: string; lastSeen: number }> };
  agentActivity: { tool: string; client: string; active: boolean } | null;
  exportProgress: { active: boolean; percent: number; stage: string; error?: string; outputPath?: string };
  meters: { left: number; right: number };

  activeTab: () => WorkspaceTab;
  activeProject: () => Project;

  // Workspace tabs
  newTab: () => void;
  closeTab: (tabId: string) => void;
  switchTab: (tabId: string) => void;
  loadProjectInTab: (project: Project, filePath: string | null) => void;
  markSaved: (filePath: string) => void;

  // Core mutation helper (records undo history)
  commit: (mutator: (p: Project) => Project) => void;
  undo: () => void;
  redo: () => void;

  // Playback & UI
  setPlayhead: (t: number) => void;
  setPlaying: (playing: boolean) => void;
  setPlaybackRate: (rate: number) => void;
  toggleLoop: () => void;
  setActiveTool: (tool: ActiveTool) => void;
  toggleSnapping: () => void;
  toggleBeatSnap: () => void;
  setPxPerSec: (px: number) => void;
  setSelectedClipIds: (ids: string[]) => void;
  setMeters: (left: number, right: number) => void;

  // Modals & settings
  setShowExport: (v: boolean) => void;
  openSettings: (tab?: 'general' | 'shortcuts' | 'mcp' | 'captions') => void;
  closeSettings: () => void;
  applySettings: (s: AppSettings) => void;
  setMcpStatus: (s: EditorState['mcpStatus']) => void;
  setAgentActivity: (a: EditorState['agentActivity']) => void;
  setExportProgress: (p: Partial<EditorState['exportProgress']>) => void;

  // Assets & Editing actions
  registerAssets: (assets: MediaAsset[]) => void;
  attachBeats: (assetID: string, beats: BeatAnalysis) => void;
  attachTranscript: (assetID: string, transcript: Transcript) => void;
  setAssetNotes: (assetID: string, notes: string) => void;
  removeAsset: (assetID: string) => void;

  addClip: (assetID: string, opts?: { start?: number; trackID?: string; sourceStart?: number; duration?: number }) => Clip[];
  addTitle: (text?: string, opts?: { start?: number; duration?: number; trackID?: string }) => Clip;
  addSolid: (color?: RGBA, opts?: { start?: number; duration?: number; trackID?: string }) => Clip;
  moveClips: (ids: string[], deltaStart: number, trackOverrides?: Record<string, string>) => void;
  trimHead: (clipID: string, newStart: number) => void;
  trimTail: (clipID: string, newEnd: number) => void;
  splitAt: (clipID: string, atTime: number) => string[];
  splitAtPlayhead: () => void;
  deleteSelected: (ripple?: boolean) => void;
  closeGaps: (trackID: string) => void;
  detachAudio: (clipID: string) => void;
  duplicateSelected: () => void;
  toggleFreeze: (clipID: string) => void;
  toggleReverse: (clipID: string) => void;
  setSpeed: (clipID: string, speed: number) => void;
  setSpeedRamp: (clipID: string, opts: { speed?: number; around?: number; from?: number; to?: number; ease?: number; remove?: boolean }) => void;
  setGrade: (clipIDs: string[], grade: ColorGrade | undefined) => void;
  copyGrade: () => void;
  pasteGrade: () => void;
  setTransform: (clipID: string, transform: ClipTransform | undefined) => void;
  setAudio: (clipID: string, patch: { gainDB?: number; fadeIn?: number; fadeOut?: number; fadeInCurve?: FadeCurve; fadeOutCurve?: FadeCurve }) => void;
  setTransition: (clipID: string, transition: Transition | undefined) => void;
  setTitleStyle: (clipID: string, patch: Partial<TextStyle>) => void;
  setSolidColor: (clipID: string, color: RGBA) => void;
  addTrack: (kind: TrackKind) => void;
  updateTrack: (trackID: string, patch: Partial<{ hidden: boolean; muted: boolean; solo: boolean; locked: boolean; gainDB: number }>) => void;
  setSequence: (patch: Partial<Pick<Project, 'width' | 'height' | 'fps' | 'name'>>) => void;
  addMarkerAtPlayhead: (name?: string, tint?: MarkerTint) => void;
  deleteMarker: (id: string) => void;
  setInOut: (inPoint: number | null, outPoint: number | null) => void;
  generateCaptions: (clipIDs?: string[]) => void;
  updateCaptionStyle: (patch: Partial<CaptionStyle>) => void;
  clearCaptions: () => void;
  importTranscriptCues: (transcript: Transcript) => void;
}

const initialTab: WorkspaceTab = {
  id: uid(),
  filePath: null,
  dirty: false,
  project: createDefaultProject('Untitled'),
  past: [],
  future: [],
};

const defaultSettings: AppSettings = {
  uiLanguage: 'zh-CN',
  theme: 'dark',
  timeStyle: 'timecode',
  ffmpegPath: '',
  ffprobePath: '',
  mcpEnabled: true,
  mcpPort: 47920,
  whisperPath: '',
  whisperModel: 'base',
  whisperLanguage: 'auto',
  shortcuts: {},
};

export const useEditorStore = create<EditorState>((set, get) => ({
  tabs: [initialTab],
  activeTabId: initialTab.id,
  selectedClipIds: [],
  playhead: 0,
  playing: false,
  playbackRate: 1,
  loop: false,
  activeTool: 'select',
  snapping: true,
  beatSnap: true,
  pxPerSec: 64,
  copiedGrade: null,
  theme: 'dark',
  timeStyle: 'timecode',
  settings: defaultSettings,
  showExport: false,
  showSettings: false,
  settingsTab: 'general',
  mcpStatus: { running: false, port: null, clients: [] },
  agentActivity: null,
  exportProgress: { active: false, percent: 0, stage: '' },
  meters: { left: 0, right: 0 },

  activeTab: () => {
    const s = get();
    return s.tabs.find((t) => t.id === s.activeTabId) ?? s.tabs[0];
  },
  activeProject: () => get().activeTab().project,

  newTab: () => {
    const lang = get().settings.uiLanguage;
    const baseName = lang === 'en' ? 'Untitled' : '未命名';
    const tab: WorkspaceTab = {
      id: uid(),
      filePath: null,
      dirty: false,
      project: createDefaultProject(`${baseName} ${get().tabs.length + 1}`),
      past: [],
      future: [],
    };
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tab.id,
      selectedClipIds: [],
      playhead: 0,
      playing: false,
    }));
  },

  closeTab: (tabId) => {
    set((s) => {
      if (s.tabs.length <= 1) return s;
      const idx = s.tabs.findIndex((t) => t.id === tabId);
      const nextTabs = s.tabs.filter((t) => t.id !== tabId);
      const nextActive =
        s.activeTabId === tabId ? nextTabs[Math.max(0, idx - 1)].id : s.activeTabId;
      return { tabs: nextTabs, activeTabId: nextActive, selectedClipIds: [], playing: false };
    });
  },

  switchTab: (tabId) => set({ activeTabId: tabId, selectedClipIds: [], playing: false, playhead: 0 }),

  loadProjectInTab: (project, filePath) => {
    const name = filePath ? filePath.split(/[\\/]/).pop()?.replace(/\.editroom\.json$|\.json$/i, '') || project.name : project.name;
    const tab: WorkspaceTab = {
      id: uid(),
      filePath,
      dirty: false,
      project: { ...project, name },
      past: [],
      future: [],
    };
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tab.id,
      selectedClipIds: [],
      playhead: 0,
      playing: false,
    }));
  },

  markSaved: (filePath) => {
    const name = filePath.split(/[\\/]/).pop()?.replace(/\.editroom\.json$|\.json$/i, '');
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === s.activeTabId
          ? { ...t, filePath, dirty: false, project: name ? { ...t.project, name } : t.project }
          : t
      ),
    }));
  },

  commit: (mutator) => {
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== s.activeTabId) return t;
        const nextProject = mutator(t.project);
        if (nextProject === t.project) return t;
        return {
          ...t,
          dirty: true,
          past: [...t.past.slice(-79), t.project],
          future: [],
          project: nextProject,
        };
      }),
    }));
  },

  undo: () => {
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== s.activeTabId || t.past.length === 0) return t;
        const prev = t.past[t.past.length - 1];
        return {
          ...t,
          dirty: true,
          past: t.past.slice(0, -1),
          future: [t.project, ...t.future],
          project: prev,
        };
      }),
    }));
  },

  redo: () => {
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== s.activeTabId || t.future.length === 0) return t;
        const next = t.future[0];
        return {
          ...t,
          dirty: true,
          past: [...t.past, t.project],
          future: t.future.slice(1),
          project: next,
        };
      }),
    }));
  },

  setPlayhead: (t) => set({ playhead: Math.max(0, t) }),
  setPlaying: (playing) => set({ playing, playbackRate: playing ? get().playbackRate || 1 : 1 }),
  setPlaybackRate: (rate) => set({ playbackRate: rate }),
  toggleLoop: () => set((s) => ({ loop: !s.loop })),
  setActiveTool: (activeTool) => set({ activeTool }),
  toggleSnapping: () => set((s) => ({ snapping: !s.snapping })),
  toggleBeatSnap: () => set((s) => ({ beatSnap: !s.beatSnap })),
  setPxPerSec: (px) => set({ pxPerSec: Math.min(400, Math.max(8, px)) }),
  setSelectedClipIds: (selectedClipIds) => set({ selectedClipIds }),
  setMeters: (left, right) => set({ meters: { left, right } }),

  setShowExport: (showExport) => set({ showExport }),
  openSettings: (tab = 'general') => set({ showSettings: true, settingsTab: tab }),
  closeSettings: () => set({ showSettings: false }),
  applySettings: (settings) => {
    applyThemeToDocument(settings.theme);
    if (typeof document !== 'undefined') {
      document.documentElement.lang = settings.uiLanguage || 'zh-CN';
    }
    set({ settings, theme: settings.theme, timeStyle: settings.timeStyle });
  },
  setMcpStatus: (mcpStatus) => set({ mcpStatus }),
  setAgentActivity: (agentActivity) => set({ agentActivity }),
  setExportProgress: (p) => set((s) => ({ exportProgress: { ...s.exportProgress, ...p } })),

  registerAssets: (assets) => {
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== s.activeTabId) return t;
        const existingPaths = new Set(t.project.assets.map((a) => a.path));
        const fresh = assets.filter((a) => !existingPaths.has(a.path));
        return { ...t, project: { ...t.project, assets: [...t.project.assets, ...fresh] } };
      }),
    }));
  },

  attachBeats: (assetID, beats) => {
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id !== s.activeTabId
          ? t
          : {
              ...t,
              project: {
                ...t.project,
                assets: t.project.assets.map((a) => (a.id === assetID ? { ...a, beats } : a)),
              },
            }
      ),
    }));
  },

  attachTranscript: (assetID, transcript) => {
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id !== s.activeTabId
          ? t
          : {
              ...t,
              project: {
                ...t.project,
                assets: t.project.assets.map((a) => (a.id === assetID ? { ...a, transcript } : a)),
              },
            }
      ),
    }));
  },

  setAssetNotes: (assetID, notes) => {
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id !== s.activeTabId
          ? t
          : {
              ...t,
              project: {
                ...t.project,
                assets: t.project.assets.map((a) => (a.id === assetID ? { ...a, notes } : a)),
              },
            }
      ),
    }));
  },

  removeAsset: (assetID) => {
    get().commit((p) => ({
      ...p,
      assets: p.assets.filter((a) => a.id !== assetID),
      clips: p.clips.filter((c) => c.assetID !== assetID),
    }));
  },

  addClip: (assetID, opts) => {
    let addedClips: Clip[] = [];
    get().commit((p) => {
      const asset = p.assets.find((a) => a.id === assetID);
      if (!asset) return p;
      const res = ops.addClipFromAsset(p, asset, opts);
      addedClips = res.added;
      return res.project;
    });
    if (addedClips[0]) set({ selectedClipIds: [addedClips[0].id] });
    return addedClips;
  },

  addTitle: (text = 'Title', opts) => {
    let created!: Clip;
    get().commit((p) => {
      const res = ops.addTitleClip(p, text, { start: opts?.start ?? get().playhead, ...opts });
      created = res.clip;
      return res.project;
    });
    if (created) set({ selectedClipIds: [created.id] });
    return created;
  },

  addSolid: (color = { r: 0, g: 0, b: 0, a: 1 }, opts) => {
    let created!: Clip;
    get().commit((p) => {
      const res = ops.addSolidClip(p, color, { start: opts?.start ?? get().playhead, ...opts });
      created = res.clip;
      return res.project;
    });
    if (created) set({ selectedClipIds: [created.id] });
    return created;
  },

  moveClips: (ids, deltaStart, trackOverrides) =>
    get().commit((p) => ops.moveClips(p, ids, deltaStart, trackOverrides)),

  trimHead: (clipID, newStart) => get().commit((p) => ops.trimClipHead(p, clipID, newStart)),
  trimTail: (clipID, newEnd) => get().commit((p) => ops.trimClipTail(p, clipID, newEnd)),

  splitAt: (clipID, atTime) => {
    let rightIds: string[] = [];
    get().commit((p) => {
      const res = ops.splitClip(p, clipID, atTime);
      rightIds = res.rightIds;
      return res.project;
    });
    return rightIds;
  },

  splitAtPlayhead: () => {
    const t = get().playhead;
    const p = get().activeProject();
    const sel = new Set(get().selectedClipIds);
    const targets = p.clips.filter(
      (c) => t > c.start + 0.02 && t < c.start + c.duration - 0.02 && (sel.size === 0 || sel.has(c.id))
    );
    if (targets.length === 0) return;
    get().commit((proj) => {
      let cur = proj;
      for (const c of targets) {
        cur = ops.splitClip(cur, c.id, t).project;
      }
      return cur;
    });
  },

  deleteSelected: (ripple = false) => {
    const sel = get().selectedClipIds;
    if (sel.length === 0) return;
    get().commit((p) => ops.deleteClips(p, sel, ripple));
    set({ selectedClipIds: [] });
  },

  closeGaps: (trackID) => get().commit((p) => ops.closeGapsOnTrack(p, trackID)),
  detachAudio: (clipID) => get().commit((p) => ops.detachAudio(p, clipID)),

  duplicateSelected: () => {
    const id = get().selectedClipIds[0];
    if (!id) return;
    let copies: Clip[] = [];
    get().commit((p) => {
      const res = ops.duplicateClip(p, id);
      copies = res.copies;
      return res.project;
    });
    if (copies[0]) set({ selectedClipIds: [copies[0].id] });
  },

  toggleFreeze: (clipID) => get().commit((p) => ops.toggleFreezeFrame(p, clipID)),
  toggleReverse: (clipID) => get().commit((p) => ops.toggleReverseClip(p, clipID)),
  setSpeed: (clipID, speed) => get().commit((p) => ops.setClipSpeed(p, clipID, speed)),
  setSpeedRamp: (clipID, opts) => get().commit((p) => ops.setClipSpeedRamp(p, clipID, opts)),
  setGrade: (clipIDs, grade) => get().commit((p) => ops.setClipsGrade(p, clipIDs, grade)),

  copyGrade: () => {
    const p = get().activeProject();
    const id = get().selectedClipIds[0];
    const clip = p.clips.find((c) => c.id === id);
    if (clip?.grade) set({ copiedGrade: JSON.parse(JSON.stringify(clip.grade)) });
  },

  pasteGrade: () => {
    const g = get().copiedGrade;
    const ids = get().selectedClipIds;
    if (!g || ids.length === 0) return;
    get().commit((p) => ops.setClipsGrade(p, ids, JSON.parse(JSON.stringify(g))));
  },

  setTransform: (clipID, transform) => get().commit((p) => ops.setClipTransform(p, clipID, transform)),
  setAudio: (clipID, patch) => get().commit((p) => ops.setClipAudio(p, clipID, patch)),
  setTransition: (clipID, transition) => get().commit((p) => ops.setClipTransition(p, clipID, transition)),
  setTitleStyle: (clipID, patch) => get().commit((p) => ops.setClipTitleStyle(p, clipID, patch)),
  setSolidColor: (clipID, color) => get().commit((p) => ops.setClipSolidColor(p, clipID, color)),
  addTrack: (kind) => get().commit((p) => ops.addTrack(p, kind).project),
  updateTrack: (trackID, patch) => get().commit((p) => ops.updateTrack(p, trackID, patch)),
  setSequence: (patch) => get().commit((p) => ({ ...p, ...patch })),

  addMarkerAtPlayhead: (name, tint = 'yellow') => {
    const t = get().playhead;
    get().commit((p) => ops.upsertMarker(p, { time: t, name, tint }).project);
  },
  deleteMarker: (id) => get().commit((p) => ops.deleteMarkers(p, [id])),
  setInOut: (inPoint, outPoint) => get().commit((p) => ops.setInOutPoints(p, inPoint, outPoint)),

  generateCaptions: (clipIDs) => get().commit((p) => ops.generateCaptionsFromClips(p, clipIDs)),
  updateCaptionStyle: (patch) => get().commit((p) => ops.updateCaptionStyle(p, patch)),
  clearCaptions: () =>
    get().commit((p) => ({
      ...p,
      captions: [],
      captionStyle: { ...p.captionStyle, enabled: false },
    })),

  importTranscriptCues: (transcript) => {
    get().commit((p) => ({
      ...p,
      captions: transcript.segments.map((seg) => ({
        id: uid(),
        start: seg.start,
        end: seg.end,
        text: seg.text,
        words: seg.words,
      })),
      captionStyle: { ...p.captionStyle, enabled: true, hidden: false },
    }));
  },
}));

/**
 * Handles live MCP tool commands dispatched from Electron main process against the active editor store.
 */
export async function handleMcpCommandFromMain(
  tool: string,
  args: Record<string, any>,
  renderSnapshotFn: (time?: number) => Promise<string | null>
): Promise<any> {
  const store = useEditorStore.getState();
  const project = store.activeProject();

  switch (tool) {
    case '__register_assets': {
      store.registerAssets(args.assets || []);
      return { total: useEditorStore.getState().activeProject().assets.length };
    }
    case '__get_asset': {
      const asset = project.assets.find((a) => a.id === args.asset_id);
      if (!asset) throw new Error(`Asset ${args.asset_id} not found.`);
      return asset;
    }
    case '__attach_beats': {
      store.attachBeats(args.asset_id, args.beats);
      return { ok: true };
    }
    case '__attach_transcript': {
      store.attachTranscript(args.asset_id, args.transcript);
      return { ok: true };
    }
    case '__get_project_raw': {
      const tab = store.activeTab();
      return { project: tab.project, filePath: tab.filePath };
    }
    case 'get_project': {
      return {
        name: project.name,
        width: project.width,
        height: project.height,
        fps: project.fps,
        duration: ops.projectDuration(project),
        playhead: store.playhead,
        in_point: project.inPoint,
        out_point: project.outPoint,
        video_tracks: project.videoTracks.map((t, i) => ({ name: `V${i + 1}`, id: t.id, hidden: t.hidden, locked: t.locked })),
        audio_tracks: project.audioTracks.map((t, i) => ({ name: `A${i + 1}`, id: t.id, muted: t.muted, solo: t.solo, locked: t.locked, gain_db: t.gainDB })),
        clips: project.clips.map((c) => ({
          id: c.id,
          name: ops.getClipName(project, c),
          kind: c.kind,
          track: ops.getTrackLabel(project, c.trackID),
          asset_id: c.assetID,
          link_id: c.linkID,
          start: Number(c.start.toFixed(3)),
          end: Number((c.start + c.duration).toFixed(3)),
          duration: Number(c.duration.toFixed(3)),
          source_start: Number(c.sourceStart.toFixed(3)),
          speed: c.speed,
          grade: c.grade,
          gain_db: c.gainDB,
          transition_in: c.transitionIn,
        })),
        markers: project.markers,
        captions_count: project.captions.length,
      };
    }
    case 'list_media': {
      return project.assets.map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind,
        duration: Number(a.duration.toFixed(3)),
        width: a.width,
        height: a.height,
        fps: a.fps,
        has_audio: a.hasAudio,
        bpm: a.beats?.bpm ?? null,
        has_transcript: Boolean(a.transcript),
        notes: a.notes ?? null,
      }));
    }
    case 'list_looks':
      return BUILT_IN_LOOKS.map((l) => l.name);
    case 'note_media': {
      const asset = project.assets.find((a) => a.id === args.asset_id);
      if (!asset) throw new Error('Asset not found.');
      store.setAssetNotes(asset.id, String(args.notes || '').trim());
      return `Saved notes on ${asset.name}.`;
    }
    case 'search_media': {
      const shows = String(args.shows || '').toLowerCase().trim();
      const said = String(args.said || '').toLowerCase().trim();
      const found: any[] = [];
      for (const a of project.assets) {
        const hit: any = { id: a.id, name: a.name, kind: a.kind };
        let matched = !shows && !said;
        if (shows) {
          const hay = `${a.name} ${a.notes || ''}`.toLowerCase();
          if (hay.includes(shows)) {
            matched = true;
            hit.notes = a.notes;
          }
        }
        if (said && a.transcript) {
          const segs = a.transcript.segments.filter((s) => s.text.toLowerCase().includes(said));
          if (segs.length > 0) {
            matched = true;
            hit.said = segs.slice(0, 10).map((s) => ({ start: s.start, end: s.end, text: s.text }));
          }
        }
        if (matched) found.push(hit);
      }
      return { found };
    }
    case 'get_frame': {
      const t = typeof args.time === 'number' ? args.time : store.playhead;
      const dataUrl = await renderSnapshotFn(t);
      return { time: t, dataUrl };
    }
    case 'add_clip': {
      const asset = project.assets.find((a) => a.id === args.asset_id);
      if (!asset) throw new Error(`Asset ${args.asset_id} not found.`);
      const track = args.track ? ops.getTrackByName(project, String(args.track)) : undefined;
      const added = store.addClip(asset.id, {
        start: typeof args.start === 'number' ? args.start : undefined,
        trackID: track?.id,
        sourceStart: typeof args.source_start === 'number' ? args.source_start : undefined,
        duration: typeof args.duration === 'number' ? args.duration : undefined,
      });
      return { added: added.map((c) => ({ id: c.id, track: ops.getTrackLabel(useEditorStore.getState().activeProject(), c.trackID), start: c.start, end: c.start + c.duration })) };
    }
    case 'add_title': {
      const track = args.track ? ops.getTrackByName(project, String(args.track)) : undefined;
      const clip = store.addTitle(String(args.text || 'Title'), {
        start: typeof args.start === 'number' ? args.start : 0,
        duration: typeof args.duration === 'number' ? args.duration : 3,
        trackID: track?.id,
      });
      return { added: { id: clip.id, start: clip.start, end: clip.start + clip.duration } };
    }
    case 'add_solid': {
      const hex = String(args.color || '#000000').replace('#', '');
      const r = parseInt(hex.slice(0, 2) || '00', 16) / 255;
      const g = parseInt(hex.slice(2, 4) || '00', 16) / 255;
      const b = parseInt(hex.slice(4, 6) || '00', 16) / 255;
      const track = args.track ? ops.getTrackByName(project, String(args.track)) : undefined;
      const clip = store.addSolid({ r, g, b, a: 1 }, {
        start: typeof args.start === 'number' ? args.start : 0,
        duration: typeof args.duration === 'number' ? args.duration : 3,
        trackID: track?.id,
      });
      return { added: { id: clip.id, start: clip.start, end: clip.start + clip.duration } };
    }
    case 'move_clip': {
      const clip = project.clips.find((c) => c.id === args.clip_id);
      if (!clip) throw new Error('Clip not found.');
      const track = args.track ? ops.getTrackByName(project, String(args.track)) : undefined;
      store.moveClips([clip.id], Number(args.start) - clip.start, track ? { [clip.id]: track.id } : undefined);
      return { ok: true };
    }
    case 'trim_clip': {
      if (typeof args.start === 'number') store.trimHead(args.clip_id, args.start);
      if (typeof args.end === 'number') store.trimTail(args.clip_id, args.end);
      return { ok: true };
    }
    case 'split_clip': {
      const rightIds = store.splitAt(args.clip_id, Number(args.at));
      return { right_ids: rightIds };
    }
    case 'delete_clips': {
      store.setSelectedClipIds(Array.isArray(args.clip_ids) ? args.clip_ids : []);
      store.deleteSelected(Boolean(args.ripple));
      return { ok: true };
    }
    case 'duplicate_clip': {
      store.setSelectedClipIds([args.clip_id]);
      store.duplicateSelected();
      return { ok: true };
    }
    case 'detach_audio': {
      store.detachAudio(args.clip_id);
      return { ok: true };
    }
    case 'freeze_frame': {
      store.toggleFreeze(args.clip_id);
      return { ok: true };
    }
    case 'reverse_clip': {
      store.toggleReverse(args.clip_id);
      return { ok: true };
    }
    case 'set_speed': {
      store.setSpeed(args.clip_id, Number(args.speed));
      return { ok: true };
    }
    case 'set_speed_ramp': {
      store.setSpeedRamp(args.clip_id, args);
      return { ok: true };
    }
    case 'set_grade': {
      const ids: string[] = Array.isArray(args.clip_ids) ? args.clip_ids : [];
      for (const id of ids) {
        const clip = useEditorStore.getState().activeProject().clips.find((c) => c.id === id);
        if (!clip) continue;
        const g: ColorGrade = {
          look: clip.grade?.look ?? null,
          lookIntensity: clip.grade?.lookIntensity ?? 1,
          exposure: clip.grade?.exposure ?? 0,
          contrast: clip.grade?.contrast ?? 0,
          saturation: clip.grade?.saturation ?? 0,
          temperature: clip.grade?.temperature ?? 0,
          tint: clip.grade?.tint ?? 0,
          shadows: clip.grade?.shadows ?? { x: 0, y: 0 },
          midtones: clip.grade?.midtones ?? { x: 0, y: 0 },
          highlights: clip.grade?.highlights ?? { x: 0, y: 0 },
          shadowsLevel: clip.grade?.shadowsLevel ?? 0,
          midtonesLevel: clip.grade?.midtonesLevel ?? 0,
          highlightsLevel: clip.grade?.highlightsLevel ?? 0,
          off: clip.grade?.off ?? false,
        };
        if (args.look !== undefined) g.look = args.look === 'none' ? null : String(args.look);
        if (typeof args.look_intensity === 'number') g.lookIntensity = args.look_intensity;
        if (typeof args.exposure === 'number') g.exposure = args.exposure;
        if (typeof args.contrast === 'number') g.contrast = args.contrast;
        if (typeof args.saturation === 'number') g.saturation = args.saturation;
        if (typeof args.temperature === 'number') g.temperature = args.temperature;
        if (typeof args.tint === 'number') g.tint = args.tint;
        if (typeof args.shadows_level === 'number') g.shadowsLevel = args.shadows_level;
        if (typeof args.midtones_level === 'number') g.midtonesLevel = args.midtones_level;
        if (typeof args.highlights_level === 'number') g.highlightsLevel = args.highlights_level;
        if (typeof args.enabled === 'boolean') g.off = !args.enabled;
        store.setGrade([id], g);
      }
      return { ok: true };
    }
    case 'set_audio': {
      const audioPatch: { gainDB?: number; fadeIn?: number; fadeOut?: number } = {};
      if (typeof args.gain_db === 'number') audioPatch.gainDB = args.gain_db;
      if (typeof args.fade_in === 'number') audioPatch.fadeIn = args.fade_in;
      if (typeof args.fade_out === 'number') audioPatch.fadeOut = args.fade_out;
      store.setAudio(args.clip_id, audioPatch);
      return { ok: true };
    }
    case 'set_transition': {
      if (args.kind === 'none') store.setTransition(args.clip_id, undefined);
      else store.setTransition(args.clip_id, { kind: args.kind, duration: Number(args.duration ?? 0.5) });
      return { ok: true };
    }
    case 'set_transform': {
      if (args.reset) {
        store.setTransform(args.clip_id, undefined);
      } else {
        const cur = project.clips.find((c) => c.id === args.clip_id)?.transform ?? { scale: 1, x: 0, y: 0 };
        store.setTransform(args.clip_id, {
          scale: typeof args.scale === 'number' ? args.scale : cur.scale,
          x: typeof args.x === 'number' ? args.x : cur.x,
          y: typeof args.y === 'number' ? args.y : cur.y,
        });
      }
      return { ok: true };
    }
    case 'set_title_style': {
      const patch: Partial<TextStyle> = {};
      if (typeof args.text === 'string') patch.string = args.text;
      if (typeof args.size === 'number') patch.size = args.size;
      if (typeof args.x === 'number') patch.x = args.x;
      if (typeof args.y === 'number') patch.y = args.y;
      if (typeof args.bold === 'boolean') patch.bold = args.bold;
      if (typeof args.color === 'string') {
        const hex = args.color.replace('#', '');
        patch.color = {
          r: parseInt(hex.slice(0, 2) || 'ff', 16) / 255,
          g: parseInt(hex.slice(2, 4) || 'ff', 16) / 255,
          b: parseInt(hex.slice(4, 6) || 'ff', 16) / 255,
          a: 1,
        };
      }
      store.setTitleStyle(args.clip_id, patch);
      return { ok: true };
    }
    case 'set_solid_color': {
      const hex = String(args.color || '#000000').replace('#', '');
      store.setSolidColor(args.clip_id, {
        r: parseInt(hex.slice(0, 2) || '00', 16) / 255,
        g: parseInt(hex.slice(2, 4) || '00', 16) / 255,
        b: parseInt(hex.slice(4, 6) || '00', 16) / 255,
        a: 1,
      });
      return { ok: true };
    }
    case 'set_captions': {
      if (args.remove) {
        store.clearCaptions();
      } else {
        if (project.captions.length === 0 || args.clip_ids) {
          store.generateCaptions(Array.isArray(args.clip_ids) ? args.clip_ids : undefined);
        }
        store.updateCaptionStyle({
          ...(typeof args.size === 'number' ? { size: args.size } : {}),
          ...(typeof args.position === 'number' ? { position: args.position } : {}),
          ...(typeof args.highlight === 'boolean' ? { highlight: args.highlight } : {}),
          ...(typeof args.hidden === 'boolean' ? { hidden: args.hidden } : {}),
        });
      }
      return { captions: useEditorStore.getState().activeProject().captions };
    }
    case 'add_track': {
      store.addTrack(args.kind === 'audio' ? 'audio' : 'video');
      return { ok: true };
    }
    case 'set_track': {
      const t = ops.getTrackByName(project, String(args.track));
      if (!t) throw new Error(`Track ${args.track} not found.`);
      store.updateTrack(t.id, {
        ...(typeof args.hidden === 'boolean' ? { hidden: args.hidden } : {}),
        ...(typeof args.muted === 'boolean' ? { muted: args.muted } : {}),
        ...(typeof args.solo === 'boolean' ? { solo: args.solo } : {}),
        ...(typeof args.locked === 'boolean' ? { locked: args.locked } : {}),
        ...(typeof args.gain_db === 'number' ? { gainDB: args.gain_db } : {}),
      });
      return { ok: true };
    }
    case 'set_sequence': {
      store.setSequence({
        ...(typeof args.width === 'number' ? { width: args.width } : {}),
        ...(typeof args.height === 'number' ? { height: args.height } : {}),
        ...(typeof args.fps === 'number' ? { fps: args.fps } : {}),
      });
      return { ok: true };
    }
    case 'set_marker': {
      store.commit((p) =>
        ops.upsertMarker(p, {
          id: args.marker_id,
          time: typeof args.time === 'number' ? args.time : store.playhead,
          name: args.name,
          tint: args.color,
        }).project
      );
      return { ok: true };
    }
    case 'delete_markers': {
      store.commit((p) => ops.deleteMarkers(p, args.marker_ids, Boolean(args.all)));
      return { ok: true };
    }
    case 'set_in_out': {
      if (args.clear) store.setInOut(null, null);
      else store.setInOut(typeof args.in === 'number' ? args.in : project.inPoint, typeof args.out === 'number' ? args.out : project.outPoint);
      return { ok: true };
    }
    case 'playback': {
      if (args.action === 'play') store.setPlaying(true);
      else if (args.action === 'pause') store.setPlaying(false);
      else if (args.action === 'seek') {
        store.setPlaying(false);
        store.setPlayhead(Number(args.time ?? 0));
      }
      return { playhead: useEditorStore.getState().playhead, playing: useEditorStore.getState().playing };
    }
    case 'history': {
      if (args.action === 'undo') store.undo();
      else if (args.action === 'redo') store.redo();
      return { ok: true };
    }
    default:
      throw new Error(`Unknown MCP tool: ${tool}`);
  }
}
