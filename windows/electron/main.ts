import { app, BrowserWindow, dialog, ipcMain, protocol, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { AppSettings, ExportOptions, MediaAsset, Project } from '../src/shared/types';
import { analyzeFileBeats } from './audioAnalysis';
import {
  detectHardwareEncoder,
  ensurePlayableProxy,
  extractContactSheetBase64,
  extractThumbnailDataUrl,
  extractWaveformPeaks,
  probeMedia,
  resolveFFmpeg,
  RunningExport,
  startExportProject,
} from './ffmpeg';
import { runMcpStdioBridge } from './mcpBridge';
import { DEFAULT_MCP_PORT, EditroomMCPServer, MCPContentBlock } from './mcpServer';
import { checkWhisperAvailability, parseSrtOrVtt, transcribeMediaFile } from './transcribe';

// Check --mcp CLI stdio bridge mode before Electron GUI initialization
if (process.argv.includes('--mcp')) {
  runMcpStdioBridge(DEFAULT_MCP_PORT);
} else {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'editroom-media',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        bypassCSP: true,
      },
    },
  ]);

  let mainWindow: BrowserWindow | null = null;
  let activeExport: RunningExport | null = null;
  let mcpServer: EditroomMCPServer | null = null;
  const pendingMcpReplies = new Map<string, (res: { ok: boolean; data?: any; error?: string }) => void>();

  const defaultSettings: AppSettings = {
    uiLanguage: 'zh-CN',
    theme: 'dark',
    timeStyle: 'timecode',
    ffmpegPath: '',
    ffprobePath: '',
    mcpEnabled: true,
    mcpPort: DEFAULT_MCP_PORT,
    whisperPath: '',
    whisperModel: 'base',
    whisperLanguage: 'auto',
    shortcuts: {},
  };

  function getSettingsPath(): string {
    return path.join(app.getPath('userData'), 'settings.json');
  }

  function loadSettings(): AppSettings {
    try {
      const raw = fs.readFileSync(getSettingsPath(), 'utf8');
      return { ...defaultSettings, ...JSON.parse(raw) };
    } catch {
      return { ...defaultSettings };
    }
  }

  function saveSettings(next: AppSettings): AppSettings {
    const dir = path.dirname(getSettingsPath());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(getSettingsPath(), JSON.stringify(next, null, 2), 'utf8');
    return next;
  }

  function getMimeType(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    const map: Record<string, string> = {
      '.mp4': 'video/mp4',
      '.m4v': 'video/mp4',
      '.mov': 'video/quicktime',
      '.webm': 'video/webm',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.m4a': 'audio/mp4',
      '.aac': 'audio/aac',
      '.ogg': 'audio/ogg',
      '.flac': 'audio/flac',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.bmp': 'image/bmp',
    };
    return map[ext] || 'application/octet-stream';
  }

  function createFileWebStream(filePath: string, start: number, end: number): ReadableStream<Uint8Array> {
    const CHUNK_SIZE = 256 * 1024;
    let handle: fs.promises.FileHandle | null = null;
    let pos = start;
    let closed = false;

    const closeHandle = async () => {
      if (closed) return;
      closed = true;
      const h = handle;
      handle = null;
      if (h) {
        try { await h.close(); } catch { /* ignore */ }
      }
    };

    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (closed) return;
        try {
          if (!handle) {
            handle = await fs.promises.open(filePath, 'r');
          }
          const remaining = end - pos + 1;
          if (remaining <= 0) {
            await closeHandle();
            try { controller.close(); } catch { /* ignore */ }
            return;
          }
          const toRead = Math.min(CHUNK_SIZE, remaining);
          const buf = Buffer.allocUnsafe(toRead);
          const { bytesRead } = await handle.read(buf, 0, toRead, pos);
          if (closed) return;
          if (bytesRead <= 0) {
            await closeHandle();
            try { controller.close(); } catch { /* ignore */ }
            return;
          }
          pos += bytesRead;
          controller.enqueue(buf.subarray(0, bytesRead));
          if (pos > end) {
            await closeHandle();
            try { controller.close(); } catch { /* ignore */ }
          }
        } catch (err) {
          await closeHandle();
          try { controller.error(err); } catch { /* ignore */ }
        }
      },
      async cancel() {
        await closeHandle();
      },
    });
  }

  function registerMediaProtocol(): void {
    const corsHeaders: Record<string, string> = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range, Content-Type',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    };

    protocol.handle('editroom-media', async (request) => {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
      }
      try {
        const u = new URL(request.url);
        let targetPath = u.searchParams.get('path') || '';
        if (targetPath && !fs.existsSync(targetPath)) {
          try {
            const decoded = decodeURIComponent(targetPath);
            if (fs.existsSync(decoded)) targetPath = decoded;
          } catch {
            // Keep original targetPath
          }
        }
        if (!targetPath || !fs.existsSync(targetPath)) {
          return new Response('Not found', { status: 404, headers: corsHeaders });
        }
        const stat = fs.statSync(targetPath);
        const total = stat.size;
        const mime = getMimeType(targetPath);
        const rangeHeader = request.headers.get('range');
        const isHead = request.method === 'HEAD';

        if (rangeHeader) {
          const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
          let start = 0;
          let end = total - 1;
          if (match) {
            if (!match[1] && match[2]) {
              const suffix = parseInt(match[2], 10);
              start = Math.max(0, total - suffix);
              end = total - 1;
            } else {
              start = match[1] ? parseInt(match[1], 10) : 0;
              end = match[2] ? Math.min(total - 1, parseInt(match[2], 10)) : total - 1;
            }
          }
          if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= total || start > end) {
            return new Response(null, { status: 416, headers: { ...corsHeaders, 'Content-Range': `bytes */${total}` } });
          }
          const chunkSize = end - start + 1;
          const headers = {
            ...corsHeaders,
            'Content-Type': mime,
            'Content-Length': String(chunkSize),
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Accept-Ranges': 'bytes',
          };
          if (isHead) {
            return new Response(null, { status: 206, headers });
          }
          return new Response(createFileWebStream(targetPath, start, end), { status: 206, headers });
        }

        const headers = {
          ...corsHeaders,
          'Content-Type': mime,
          'Content-Length': String(total),
          'Accept-Ranges': 'bytes',
        };
        if (isHead) {
          return new Response(null, { status: 200, headers });
        }
        return new Response(createFileWebStream(targetPath, 0, Math.max(0, total - 1)), { status: 200, headers });
      } catch (err: any) {
        return new Response(err?.message || 'Error', { status: 500, headers: corsHeaders });
      }
    });
  }

  const SUPPORTED_EXTS = new Set([
    '.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi', '.mxf', '.flv', '.ts',
    '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma',
    '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff',
  ]);

  function expandInputPaths(paths: string[]): string[] {
    const out: string[] = [];
    const walk = (p: string) => {
      if (!fs.existsSync(p)) return;
      const st = fs.statSync(p);
      if (st.isDirectory()) {
        for (const entry of fs.readdirSync(p)) {
          walk(path.join(p, entry));
        }
      } else if (SUPPORTED_EXTS.has(path.extname(p).toLowerCase())) {
        out.push(p);
      }
    };
    for (const p of paths) walk(p);
    return out;
  }

  async function importMediaPaths(rawPaths: string[]): Promise<MediaAsset[]> {
    const settings = loadSettings();
    const ff = resolveFFmpeg(settings.ffmpegPath, settings.ffprobePath);
    const cacheDir = path.join(app.getPath('userData'), 'media-cache');
    const files = expandInputPaths(rawPaths);
    const imported: MediaAsset[] = [];

    for (const f of files) {
      try {
        const asset = await probeMedia(f, ff);
        asset.playablePath = await ensurePlayableProxy(asset, cacheDir, ff);
        asset.thumbnailDataUrl = await extractThumbnailDataUrl(asset, Math.min(0.5, asset.duration * 0.2), ff);
        if (asset.hasAudio || asset.kind === 'audio') {
          asset.waveform = await extractWaveformPeaks(asset.playablePath ?? asset.path, 40, ff);
        }
        imported.push(asset);
      } catch (err) {
        console.error('Failed to import', f, err);
      }
    }
    return imported;
  }

  function invokeRendererMcp(tool: string, args: Record<string, any>, client: string): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        reject(new Error('Editroom window is not open'));
        return;
      }
      const reqId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const timer = setTimeout(() => {
        pendingMcpReplies.delete(reqId);
        reject(new Error(`Timed out waiting for editor on tool ${tool}`));
      }, 60000);

      pendingMcpReplies.set(reqId, (res) => {
        clearTimeout(timer);
        if (res.ok) resolve(res.data);
        else reject(new Error(res.error || 'Tool error'));
      });
      mainWindow.webContents.send('mcp:command', { reqId, tool, args, client });
    });
  }

  async function executeMcpTool(tool: string, args: Record<string, any>, client: string): Promise<MCPContentBlock[]> {
    mainWindow?.webContents.send('mcp:activity', { tool, client, active: true });
    try {
      const settings = loadSettings();
      const ff = resolveFFmpeg(settings.ffmpegPath, settings.ffprobePath);
      const cacheDir = path.join(app.getPath('userData'), 'analysis');

      if (tool === 'import_media') {
        const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
        const assets = await importMediaPaths(paths);
        if (assets.length === 0) throw new Error('No supported media files imported.');
        const res = await invokeRendererMcp('__register_assets', { assets }, client);
        return [{ type: 'text', text: JSON.stringify({ imported: assets.map((a) => ({ id: a.id, name: a.name, kind: a.kind, duration: a.duration })), total: res?.total ?? assets.length }, null, 2) }];
      }

      if (tool === 'look_at_media') {
        const asset: MediaAsset = await invokeRendererMcp('__get_asset', { asset_id: args.asset_id }, client);
        if (asset.kind === 'audio') throw new Error(`${asset.name} is audio only; use analyze_media for beats.`);
        const sheet = await extractContactSheetBase64(asset, args.frames ?? 6, args.times, ff);
        return [
          { type: 'image', data: sheet.base64, mimeType: sheet.mimeType },
          { type: 'text', text: `${asset.name} (${asset.duration.toFixed(2)}s). Frames at: ${sheet.times.map((t) => `${t.toFixed(1)}s`).join(', ')}` },
        ];
      }

      if (tool === 'analyze_media') {
        const asset: MediaAsset = await invokeRendererMcp('__get_asset', { asset_id: args.asset_id }, client);
        const beats = await analyzeFileBeats(asset.path, cacheDir, ff);
        if (!beats) throw new Error(`Could not detect beats in ${asset.name}.`);
        await invokeRendererMcp('__attach_beats', { asset_id: asset.id, beats }, client);
        const bars = beats.beats.filter((_, idx) => (idx - beats.barPhase) % 4 === 0);
        return [{ type: 'text', text: JSON.stringify({ bpm: beats.bpm, beat_count: beats.beats.length, beats: beats.beats.slice(0, 80), bar_starts: bars.slice(0, 40) }, null, 2) }];
      }

      if (tool === 'get_transcript') {
        const asset: MediaAsset = await invokeRendererMcp('__get_asset', { asset_id: args.asset_id }, client);
        if (asset.transcript) {
          return [{ type: 'text', text: JSON.stringify(asset.transcript, null, 2) }];
        }
        const transcript = await transcribeMediaFile(asset.path, {
          whisperPath: settings.whisperPath,
          model: settings.whisperModel,
          language: settings.whisperLanguage,
          ffmpegPath: settings.ffmpegPath,
          cacheDir,
        });
        await invokeRendererMcp('__attach_transcript', { asset_id: asset.id, transcript }, client);
        return [{ type: 'text', text: JSON.stringify(transcript, null, 2) }];
      }

      if (tool === 'save_project') {
        const saved = await invokeRendererMcp('__get_project_raw', {}, client);
        if (!saved.filePath) throw new Error('Project has not been saved to a file yet. Please save from File/Titlebar first.');
        fs.writeFileSync(saved.filePath, JSON.stringify(saved.project, null, 2), 'utf8');
        return [{ type: 'text', text: `Saved to ${saved.filePath}` }];
      }

      if (tool === 'export') {
        const raw = await invokeRendererMcp('__get_project_raw', {}, client);
        const proj: Project = raw.project;
        const outPath = String(args.output_path || '');
        if (!outPath) throw new Error('output_path is required.');
        const runner = startExportProject(
          proj,
          {
            outputPath: outPath,
            width: args.width || proj.width,
            height: args.height || proj.height,
            fps: proj.fps,
            useInOut: Boolean(args.use_in_out),
            quality: 'high',
            encoder: 'auto',
            loudnessTarget: typeof args.loudness_target === 'number' ? args.loudness_target : null,
          },
          (percent, stage) => {
            mainWindow?.webContents.send('export:progress', { percent, stage });
          },
          ff
        );
        const res = await runner.promise;
        return [{ type: 'text', text: JSON.stringify(res, null, 2) }];
      }

      if (tool === 'get_frame') {
        const frameData = await invokeRendererMcp(tool, args, client);
        if (frameData?.dataUrl) {
          const base64 = String(frameData.dataUrl).split(',')[1] || '';
          return [
            { type: 'image', data: base64, mimeType: 'image/png' },
            { type: 'text', text: `Frame at ${Number(frameData.time ?? 0).toFixed(2)}s` },
          ];
        }
      }

      const result = await invokeRendererMcp(tool, args, client);
      return [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }];
    } finally {
      mainWindow?.webContents.send('mcp:activity', { tool, client, active: false });
    }
  }

  function createWindow(): void {
    mainWindow = new BrowserWindow({
      width: 1480,
      height: 900,
      minWidth: 1080,
      minHeight: 660,
      frame: false,
      backgroundColor: '#0A0A0A',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    const indexHtml = path.join(__dirname, '..', '..', 'dist-renderer', 'index.html');
    if (process.env.VITE_DEV_SERVER_URL || process.argv.includes('--dev')) {
      const devUrl = process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173';
      mainWindow.loadURL(devUrl).catch(() => {
        mainWindow?.loadFile(indexHtml);
      });
    } else {
      mainWindow.loadFile(indexHtml);
    }
  }

  app.whenReady().then(async () => {
    registerMediaProtocol();
    const settings = loadSettings();

    mcpServer = new EditroomMCPServer(executeMcpTool, (status) => {
      mainWindow?.webContents.send('mcp:status', status);
    });
    if (settings.mcpEnabled) {
      await mcpServer.start(settings.mcpPort || DEFAULT_MCP_PORT).catch((e) => console.error('MCP start error', e));
    }

    ipcMain.handle('app:info', () => ({
      version: app.getVersion(),
      platform: process.platform,
      userData: app.getPath('userData'),
      execPath: process.execPath,
      mcpBridgePath: app.isPackaged
        ? path.join(process.resourcesPath, 'app.asar', 'dist-electron', 'electron', 'mcpBridge.js')
        : path.join(__dirname, 'mcpBridge.js'),
    }));
    ipcMain.handle('settings:get', () => loadSettings());
    ipcMain.handle('settings:save', async (_, next: AppSettings) => {
      const saved = saveSettings(next);
      if (mcpServer) {
        if (saved.mcpEnabled && !mcpServer.running) {
          await mcpServer.start(saved.mcpPort || DEFAULT_MCP_PORT).catch(() => undefined);
        } else if (!saved.mcpEnabled && mcpServer.running) {
          await mcpServer.stop();
        }
      }
      return saved;
    });
    ipcMain.handle('mcp:status', () => ({
      running: mcpServer?.running ?? false,
      port: mcpServer?.port ?? null,
      clients: mcpServer?.getConnectedClients() ?? [],
    }));
    ipcMain.on('mcp:reply', (_, { reqId, result }) => {
      const cb = pendingMcpReplies.get(reqId);
      if (cb) {
        pendingMcpReplies.delete(reqId);
        cb(result);
      }
    });

    ipcMain.handle('window:control', (_, action: 'minimize' | 'maximize' | 'close') => {
      if (!mainWindow) return;
      if (action === 'minimize') mainWindow.minimize();
      else if (action === 'maximize') mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
      else if (action === 'close') mainWindow.close();
    });

    ipcMain.handle('dialog:openMedia', async () => {
      const res = await dialog.showOpenDialog(mainWindow!, {
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: 'Media Files', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'mxf', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'png', 'jpg', 'jpeg', 'webp'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });
      return res.canceled ? [] : res.filePaths;
    });
    ipcMain.handle('dialog:openFolder', async () => {
      const res = await dialog.showOpenDialog(mainWindow!, { properties: ['openDirectory'] });
      return res.canceled ? [] : res.filePaths;
    });
    ipcMain.handle('dialog:openLut', async () => {
      const res = await dialog.showOpenDialog(mainWindow!, {
        properties: ['openFile'],
        filters: [{ name: '3D LUT (.cube)', extensions: ['cube'] }],
      });
      return res.canceled ? null : res.filePaths[0] ?? null;
    });
    ipcMain.handle('dialog:openSubtitle', async () => {
      const res = await dialog.showOpenDialog(mainWindow!, {
        properties: ['openFile'],
        filters: [{ name: 'Subtitles (.srt, .vtt)', extensions: ['srt', 'vtt'] }],
      });
      if (res.canceled || !res.filePaths[0]) return null;
      return { path: res.filePaths[0], content: fs.readFileSync(res.filePaths[0], 'utf8') };
    });
    ipcMain.handle('project:open', async () => {
      const res = await dialog.showOpenDialog(mainWindow!, {
        properties: ['openFile'],
        filters: [{ name: 'Editroom Project', extensions: ['json', 'editroom'] }],
      });
      if (res.canceled || !res.filePaths[0]) return null;
      const filePath = res.filePaths[0];
      const project = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return { filePath, project };
    });
    ipcMain.handle('project:save', async (_, { project, currentPath }: { project: Project; currentPath?: string | null }) => {
      let target = currentPath;
      if (!target) {
        const res = await dialog.showSaveDialog(mainWindow!, {
          defaultPath: `${project.name || 'Untitled'}.editroom.json`,
          filters: [{ name: 'Editroom Project', extensions: ['json'] }],
        });
        if (res.canceled || !res.filePath) return null;
        target = res.filePath;
      }
      fs.writeFileSync(target, JSON.stringify(project, null, 2), 'utf8');
      return target;
    });
    ipcMain.handle('dialog:chooseExport', async (_, defaultName: string) => {
      const res = await dialog.showSaveDialog(mainWindow!, {
        defaultPath: `${defaultName || 'Export'}.mp4`,
        filters: [{ name: 'MP4 Video', extensions: ['mp4'] }],
      });
      return res.canceled ? null : res.filePath ?? null;
    });
    ipcMain.handle('shell:reveal', (_, filePath: string) => {
      shell.showItemInFolder(filePath);
    });
    ipcMain.handle('fs:readText', (_, filePath: string) => fs.readFileSync(filePath, 'utf8'));

    ipcMain.handle('media:import', (_, paths: string[]) => importMediaPaths(paths));
    ipcMain.handle('media:analyzeBeats', (_, filePath: string) => {
      const s = loadSettings();
      return analyzeFileBeats(filePath, path.join(app.getPath('userData'), 'analysis'), resolveFFmpeg(s.ffmpegPath, s.ffprobePath));
    });
    ipcMain.handle('whisper:check', () => checkWhisperAvailability(loadSettings().whisperPath));
    ipcMain.handle('whisper:transcribe', (_, filePath: string) => {
      const s = loadSettings();
      return transcribeMediaFile(filePath, {
        whisperPath: s.whisperPath,
        model: s.whisperModel,
        language: s.whisperLanguage,
        ffmpegPath: s.ffmpegPath,
        cacheDir: path.join(app.getPath('userData'), 'analysis'),
      });
    });
    ipcMain.handle('whisper:parseSubtitles', (_, content: string) => parseSrtOrVtt(content));

    ipcMain.handle('export:detectEncoder', () => {
      const s = loadSettings();
      return detectHardwareEncoder(resolveFFmpeg(s.ffmpegPath, s.ffprobePath));
    });
    ipcMain.handle('export:start', async (_, { project, options }: { project: Project; options: ExportOptions }) => {
      const s = loadSettings();
      activeExport = startExportProject(
        project,
        options,
        (percent, stage) => {
          mainWindow?.webContents.send('export:progress', { percent, stage });
        },
        resolveFFmpeg(s.ffmpegPath, s.ffprobePath)
      );
      try {
        return await activeExport.promise;
      } finally {
        activeExport = null;
      }
    });
    ipcMain.handle('export:cancel', () => {
      activeExport?.cancel();
    });

    createWindow();
  });

  app.on('window-all-closed', async () => {
    await mcpServer?.stop();
    if (process.platform !== 'darwin') app.quit();
  });
}
