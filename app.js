/* 日序 · Rixu 手机版 —— 纯前端、离线优先的手机短片工作室 */
import {
  THEMES, LAYOUT_NAMES, ProjectRenderer, buildSequence, totalDuration, durOf, idsOf,
  dateInfo, fmtTime, pageName, pad2, parseISODate, FPS,
} from './renderer.js';
import { MusicEngine } from './music.js';
import {
  pickRecorderMime, formatInfo, qualitySize, recorderSupported, warmUpVideo, releaseExportCache, recordVideo,
} from './exporter.js';
import {
  openDB, dbListProjects, dbGetProject, dbPutProject, dbGetPhotos, dbPutPhoto, dbPutPhotos,
  dbDeleteProject, requestPersistentStorage, storageEstimate,
} from './db.js';

const $ = id => document.getElementById(id);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const BACKUP_FORMAT = 'rixu-mobile-backup';
const APP_VERSION = '1.1.0';
const MAX_PHOTO_EDGE = 2560;
const THUMB_EDGE = 520;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
/*
 * 旧版 Android System WebView（Chromium 113 等）在部分手机上不会自动把新的
 * 2D Canvas 内容提交到屏幕（画布数据正确，但预览看起来是黑的）。
 * 对这类 WebView，预览改用同一张画布的 JPEG 快照 <img> 显示；现代浏览器仍直接显示 Canvas。
 */
const USE_IMAGE_PREVIEW = (() => {
  const ua = navigator.userAgent || '';
  const m = /Chrome\/(\d+)/.exec(ua);
  return /; wv\)/.test(ua) && (!m || +m[1] < 126);
})();
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function uid(prefix = 'id') {
  try { if (crypto?.randomUUID) return `${prefix}_${crypto.randomUUID()}`; } catch (_) { /* fall through */ }
  const rand = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-6);
  return `${prefix}_${rand}`;
}

let toastTimer = 0;
function toast(message, ms = 2800) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

function report(error) {
  console.error(error);
  const text = error?.message || String(error);
  toast(text.length > 120 ? text.slice(0, 116) + '…' : text, 3800);
}

function friendlyError(error, fallback = '操作没有完成，请再试一次') {
  if (!error) return fallback;
  if (error.name === 'QuotaExceededError') return '手机可用存储空间不足。请先备份作品，再删除一些旧作品或释放手机空间后重试。';
  if (error.name === 'NotAllowedError') return '没有取得所需权限。请检查浏览器或手机设置后重试。';
  return error.message || fallback;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

/* ------------------------------------------------------------------ */
/* 状态                                                                */
/* ------------------------------------------------------------------ */
const state = {
  project: null,
  projects: [],
  photos: new Map(),
  thumbs: new Map(),
  renderer: null,
  mode: 'grid',
  sel: [],
  focusIndex: 0,
  cue: 0,
  playing: false,
  playToken: 0,
  playRaf: 0,
  previewTimer: 0,
  previewToken: 0,
  dirty: false,
  saving: null,
  saveTimer: 0,
  library: { mode: 'add', filter: 'all', selected: new Set(), visible: [] },
  zoom: { id: null, url: '' },
  export: {
    phase: 'idle', controller: null, warmController: null, warmPromise: null, warmKey: '', warmPercent: 0,
    resultUrl: '', resultBlob: null, resultInfo: null, shareFile: null, wakeLock: null, fileName: '',
  },
  musicCatalog: [],
  credits: '',
  rhythm: [],
  music: null,
  installPrompt: null,
  importCancelled: false,
  busyActive: false,
  booted: false,
};

/* ------------------------------------------------------------------ */
/* 外观：跟随系统 / 白天 / 黑夜                                        */
/* ------------------------------------------------------------------ */
const APPEARANCE_MODES = ['system', 'light', 'dark'];
let appearanceMode = 'system';

function resolvedAppearance(mode = appearanceMode) {
  if (mode === 'system') return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  return mode === 'light' ? 'light' : 'dark';
}

function applyAppearance(mode = appearanceMode, { persist = false } = {}) {
  appearanceMode = APPEARANCE_MODES.includes(mode) ? mode : 'system';
  const resolved = resolvedAppearance(appearanceMode);
  const root = document.documentElement;
  root.dataset.appearance = appearanceMode;
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) themeMeta.content = resolved === 'light' ? '#f5efe3' : '#111214';
  for (const btn of $$('[data-appearance-choice]')) {
    const on = btn.dataset.appearanceChoice === appearanceMode;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
  }
  const note = $('appearanceNote');
  if (note) {
    note.textContent = appearanceMode === 'system'
      ? `跟随系统 · 当前${resolved === 'light' ? '白天' : '黑夜'}`
      : (resolved === 'light' ? '白天模式' : '黑夜模式');
  }
  if (persist) {
    try { localStorage.setItem('rixu:appearance', appearanceMode); } catch (_) { /* ignore */ }
  }
}

function setupAppearance() {
  let saved = 'system';
  try { saved = localStorage.getItem('rixu:appearance') || 'system'; } catch (_) { /* ignore */ }
  applyAppearance(APPEARANCE_MODES.includes(saved) ? saved : 'system');
  const lightQuery = window.matchMedia?.('(prefers-color-scheme: light)');
  if (lightQuery) {
    const onChange = () => { if (appearanceMode === 'system') applyAppearance('system'); };
    if (lightQuery.addEventListener) lightQuery.addEventListener('change', onChange);
    else if (lightQuery.addListener) lightQuery.addListener(onChange);
  }
  for (const btn of $$('[data-appearance-choice]')) {
    btn.addEventListener('click', () => applyAppearance(btn.dataset.appearanceChoice, { persist: true }));
  }
}

const viewer = {
  immersive: false,
  zoom: 1, panX: 0, panY: 0, dragX: 0,
  pointers: new Map(), gesture: null, snapTimer: 0, lastTap: 0,
  photoZoom: 1, photoX: 0, photoY: 0, photoDragX: 0,
  photoPointers: new Map(), photoGesture: null, photoSnapTimer: 0, photoLastTap: 0,
};

function defaultSettings() {
  return {
    theme: 'journal', showCover: true, showEnd: false, coverTitle: '', subtitle: '', ending: '',
    start: '', end: '', autoStart: true, autoEnd: true, coverSeconds: 4.6, transition: 0.6,
    showDates: false, coverId: null, musicKey: '',
  };
}

function blankProject(title = '我的日序') {
  const now = Date.now();
  return { id: uid('p'), title: title || '我的日序', createdAt: now, updatedAt: now, settings: defaultSettings(), shots: [] };
}

function normalizeProject(p) {
  if (!p) return null;
  p.settings = { ...defaultSettings(), ...(p.settings || {}) };
  p.shots = Array.isArray(p.shots) ? p.shots.filter(s => s && (s.t === 's' || s.t === 'g') && s.n).map(s => {
    if (!s.id) s.id = uid('s');
    s.d = clamp(Number.isFinite(+s.d) ? +s.d : 2.6, 0.8, 9);
    if (typeof s.c !== 'string') s.c = '';
    if (s.t === 'g' && !Array.isArray(s.n)) s.n = [];
    return s;
  }) : [];
  if (!p.title) p.title = '未命名作品';
  if (!p.createdAt) p.createdAt = p.updatedAt || Date.now();
  if (!p.updatedAt) p.updatedAt = p.createdAt;
  return p;
}

function getTrack(key = state.project?.settings?.musicKey) {
  if (!key) return null;
  return state.musicCatalog.find(t => t.key === key) || null;
}

function sortProjects() {
  state.projects.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function syncProjectInList() {
  if (!state.project) return;
  const i = state.projects.findIndex(p => p.id === state.project.id);
  if (i >= 0) state.projects[i] = state.project; else state.projects.push(state.project);
  sortProjects();
}

/* ------------------------------------------------------------------ */
/* 保存                                                                */
/* ------------------------------------------------------------------ */
function setSaveState(kind) {
  const el = $('saveState');
  el.className = `save-state ${kind}`;
  el.querySelector('span').textContent = kind === 'saved' ? '已保存' : kind === 'saving' ? '保存中…' : '保存失败';
  el.title = kind === 'saved' ? '修改已保存到这台设备' : kind === 'saving' ? '正在写入本机存储' : '保存失败，请检查手机存储空间';
}

function markDirty() {
  if (!state.project) return;
  state.dirty = true;
  state.project.updatedAt = Date.now();
  setSaveState('saving');
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => {
    state.saveTimer = 0;
    saveNow().catch(report);
  }, 420);
}

async function saveNow() {
  clearTimeout(state.saveTimer);
  state.saveTimer = 0;
  if (!state.project) return;
  if (state.saving) {
    try { await state.saving; } catch (_) { /* 下面会再次尝试写入 */ }
  }
  if (!state.dirty || !state.project) return;
  const run = (async () => {
    while (state.dirty && state.project) {
      state.dirty = false;
      try {
        await dbPutProject(state.project);
        syncProjectInList();
      } catch (e) {
        state.dirty = true;
        setSaveState('error');
        throw e;
      }
    }
  })();
  state.saving = run;
  try {
    await run;
    if (!state.dirty) setSaveState('saved');
  } catch (e) {
    setSaveState('error');
    throw e;
  } finally {
    if (state.saving === run) state.saving = null;
  }
}

/* ------------------------------------------------------------------ */
/* 弹窗、提示与忙碌遮罩                                                */
/* ------------------------------------------------------------------ */
function openDialog(id) {
  const d = $(id);
  if (!d.open) d.showModal();
}

function closeDialog(id) {
  const d = $(id);
  if (d?.open) d.close();
}

function closeAllSheets(except = '') {
  for (const d of $$('dialog.sheet[open], dialog.photo-dialog[open]')) {
    if (d.id !== except && d.id !== 'exportDialog') d.close();
  }
}

let promptResolve = null;
function finishPrompt(value) {
  const resolve = promptResolve;
  promptResolve = null;
  if ($('promptDialog').open) $('promptDialog').close();
  if (resolve) resolve(value);
}

/**
 * askDialog({title,message,input,value,okText,danger,hideCancel,maxLength})
 * 确认框返回 true / null；输入框返回去掉首尾空格的字符串 / null。
 */
function askDialog({ title, message = '', input = false, value = '', okText = '确定', danger = false, hideCancel = false, maxLength = 50 } = {}) {
  if (promptResolve) finishPrompt(null);
  return new Promise(resolve => {
    promptResolve = resolve;
    $('promptTitle').textContent = title || '';
    $('promptMessage').textContent = message;
    $('promptMessage').hidden = !message;
    const inp = $('promptInput');
    inp.hidden = !input;
    inp.value = value;
    inp.maxLength = maxLength;
    inp.placeholder = title || '';
    const ok = $('promptOkBtn');
    ok.textContent = okText;
    ok.className = 'btn ' + (danger ? 'btn-danger-solid' : 'btn-gold');
    ok.dataset.mode = input ? 'input' : 'confirm';
    $('promptCancelBtn').hidden = hideCancel;
    const d = $('promptDialog');
    if (d.open) d.close();
    d.showModal();
    if (input) setTimeout(() => { inp.focus(); inp.select(); }, 30);
    else ok.focus();
  });
}

const showMessage = (title, message) => askDialog({ title, message, okText: '知道了', hideCancel: true }).then(() => true);
const confirmDialog = (title, message, okText = '确定', danger = false) => askDialog({ title, message, okText, danger });

function showBusy({ title, status = '', max = 0, value = 0, cancelText = '' }) {
  state.busyActive = true;
  $('busyTitle').textContent = title;
  $('busyStatus').textContent = status;
  const bar = $('busyBar');
  bar.hidden = !max;
  bar.max = max || 1;
  bar.value = value;
  $('busyCancelBtn').hidden = !cancelText;
  $('busyCancelBtn').textContent = cancelText || '取消';
  $('busyCancelBtn').disabled = false;
  if (!$('busyDialog').open) $('busyDialog').showModal();
}

function updateBusy(value, max, status) {
  const bar = $('busyBar');
  if (max) { bar.hidden = false; bar.max = max; bar.value = value; }
  if (status !== undefined) $('busyStatus').textContent = status;
}

function hideBusy() {
  state.busyActive = false;
  if ($('busyDialog').open) $('busyDialog').close();
}

/* ------------------------------------------------------------------ */
/* 作品加载                                                            */
/* ------------------------------------------------------------------ */
function revokeThumbs() {
  for (const url of state.thumbs.values()) {
    try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ }
  }
  state.thumbs.clear();
}

async function loadProject(id, { skipFlush = false, initial = false } = {}) {
  if (!skipFlush && state.project) {
    try { await saveNow(); } catch (e) { if (!initial) toast('上一部作品尚未保存成功：' + e.message, 3600); }
  }
  pausePlayback();
  state.music?.stopPreview();
  const oldRenderer = state.renderer;
  const stored = await dbGetProject(id);
  const all = await dbListProjects();
  state.projects = all;
  const chosen = stored || state.projects.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  if (!chosen) throw new Error('找不到这部作品');
  const project = normalizeProject(chosen);
  const photos = await dbGetPhotos(project.id);
  oldRenderer?.close();
  revokeThumbs();
  state.project = project;
  state.photos = new Map(photos.map(p => [p.id, p]));
  for (const photo of photos) {
    if (photo.thumbBlob) {
      try { state.thumbs.set(photo.id, URL.createObjectURL(photo.thumbBlob)); } catch (_) { /* ignore */ }
    }
  }
  state.renderer = new ProjectRenderer(project, state.photos);
  state.sel = [];
  state.mode = 'grid';
  state.focusIndex = project.shots.length ? (project.settings.showCover ? 0 : 1) : 0;
  state.cue = 0;
  state.dirty = false;
  clearTimeout(state.saveTimer); state.saveTimer = 0;
  try { history.replaceState(null, '', '?id=' + encodeURIComponent(project.id)); } catch (_) { /* ignore */ }
  try { localStorage.setItem('rixu:lastProject', project.id); } catch (_) { /* ignore */ }
  document.title = `${project.title} · 日序`;
  setSaveState('saved');
  syncProjectInList();
  renderAllViews();
  await refreshPreviewNow({ invalidate: false });
  if (!initial) toast(`已打开《${project.title}》`);
}

/* ------------------------------------------------------------------ */
/* 预览、播放                                                          */
/* ------------------------------------------------------------------ */
function pausePlayback() {
  const wasPlaying = state.playing;
  state.playing = false;
  state.playToken++;
  if (state.playRaf) cancelAnimationFrame(state.playRaf);
  state.playRaf = 0;
  if (wasPlaying) {
    try { state.music?.stopTimeline(); } catch (_) { /* ignore */ }
  }
  updatePlayIcon();
}

function updatePlayIcon() {
  const btn = $('playBtn');
  btn.classList.toggle('playing', state.playing);
  btn.setAttribute('aria-label', state.playing ? '暂停预览' : '播放预览');
  btn.title = state.playing ? '暂停' : '播放';
}

function syncMetaTexts(total = totalDuration(state.project)) {
  if (!state.project) return;
  const st = state.project.settings;
  const track = getTrack();
  $('projectTitle').textContent = state.project.title || '未命名作品';
  $('shotCount').textContent = state.project.shots.length;
  $('filmMeta').textContent = `${fmtTime(total)} · ${track ? track.title : '静音'}`;
  $('settingsSummary').textContent = `${THEMES[st.theme] || '手写日记'} · ${track ? track.title + ' 配乐' : '静音'}`;
  document.title = `${state.project.title || '未命名作品'} · 日序`;
}

function updateTransport(row, t, total) {
  const seq = buildSequence(state.project);
  const has = seq.length > 0;
  if (!has && viewer.immersive) setImmersive(false);
  $('stageEmpty').hidden = has;
  $('stageCanvas').hidden = !has || USE_IMAGE_PREVIEW;
  $('stagePreviewImage').hidden = !has || !USE_IMAGE_PREVIEW;
  $('stageBadge').hidden = !has;
  $('fullscreenBtn').hidden = !has || viewer.immersive;
  $('immersiveExitBtn').hidden = !viewer.immersive;
  $('exportBtn').disabled = !has;
  $('playBtn').disabled = !has;
  $('seekRange').disabled = !has;
  $('prevBtn').disabled = !has || row?.i === seq[0].i;
  $('nextBtn').disabled = !has || row?.i === seq[seq.length - 1].i;
  $('pageLabel').textContent = has && row ? pageName(row.i, state.project.shots.length) : '还没有照片';
  $('timeLabel').textContent = `${fmtTime(t)} / ${fmtTime(total)}`;
  $('seekRange').max = String(Math.max(.001, total));
  $('seekRange').value = String(Math.min(Math.max(0, t), Math.max(.001, total)));
  syncMetaTexts(total);
  updatePlayIcon();
}

function validFocusIndex() {
  const seq = buildSequence(state.project);
  if (!seq.length) return 0;
  const current = seq.find(r => r.i === state.focusIndex);
  if (current) return current.i;
  const next = seq.find(r => r.i >= state.focusIndex) || seq[seq.length - 1];
  return next.i;
}

async function drawCurrentPreview(token, explicitCue = null) {
  if (!state.project || !state.renderer) return;
  const seq = buildSequence(state.project);
  if (!seq.length) {
    if (token === state.previewToken) updateTransport(null, 0, 0);
    return;
  }
  state.focusIndex = validFocusIndex();
  const row = seq.find(r => r.i === state.focusIndex) || seq[0];
  const t = explicitCue !== null ? clamp(explicitCue, 0, seq[seq.length - 1].end)
    : Math.min(row.end - .001, row.start + row.enter + .001);
  if (explicitCue === null) state.cue = t;
  const canvas = $('stageCanvas');
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  try {
    const used = await state.renderer.drawAtTime(ctx, t, 1280);
    if (token !== state.previewToken) return;
    if (USE_IMAGE_PREVIEW) presentStageSnapshot();
    updateTransport(used || row, t, seq[seq.length - 1].end);
  } catch (e) {
    if (token === state.previewToken) {
      $('stageEmpty').hidden = false;
      $('stageCanvas').hidden = true;
      $('stagePreviewImage').hidden = true;
      $('stageBadge').hidden = true;
    }
    console.error(e);
  }
}

/** 兼容旧版 WebView：把刚画好的预览画布转换成图片，让合成器一定会重绘。 */
function presentStageSnapshot() {
  if (!USE_IMAGE_PREVIEW) return;
  try {
    $('stagePreviewImage').src = $('stageCanvas').toDataURL('image/jpeg', .88);
  } catch (error) {
    console.warn('preview snapshot failed', error);
  }
}

/** 立即（或稍后）按当前焦点页重画静帧；修改作品内容后必须调用。 */
async function refreshPreviewNow({ invalidate = true } = {}) {
  if (!state.project || !state.renderer) return;
  pausePlayback();
  if (invalidate) state.renderer.invalidate();
  clearTimeout(state.previewTimer);
  state.previewTimer = 0;
  state.focusIndex = validFocusIndex();
  const token = ++state.previewToken;
  await drawCurrentPreview(token);
}

function queuePreview(delay = 140, { invalidate = true } = {}) {
  if (!state.project || !state.renderer) return;
  if (state.playing) pausePlayback();
  if (invalidate) state.renderer.invalidate();
  clearTimeout(state.previewTimer);
  state.focusIndex = validFocusIndex();
  const token = ++state.previewToken;
  state.previewTimer = setTimeout(() => {
    state.previewTimer = 0;
    const nextToken = ++state.previewToken;
    drawCurrentPreview(nextToken).catch(console.error);
  }, delay);
}

async function togglePlayback() {
  if (!state.project?.shots.length) return;
  if (state.playing) {
    pausePlayback();
    const seq = buildSequence(state.project);
    if (seq.length) {
      let row = seq[0];
      for (const r of seq) if (r.start <= state.cue) row = r;
      updateTransport(row, state.cue, seq[seq.length - 1].end);
    }
    return;
  }
  clearTimeout(state.previewTimer); state.previewTimer = 0;
  pausePlayback();
  state.music.stopPreview();
  const seq = buildSequence(state.project);
  const total = seq[seq.length - 1].end;
  let cue = clamp(state.cue, 0, total);
  if (cue >= total - .05) cue = 0;
  const track = getTrack();
  state.playing = true;
  updatePlayIcon();
  const token = ++state.playToken;
  const rowAt = c => { let row = seq[0]; for (const r of seq) if (r.start <= c) row = r; return row; };
  updateTransport(rowAt(cue), cue, total);
  const canvas = $('stageCanvas');
  const ctx = canvas.getContext('2d', { alpha: false });
  let lastSnapshot = 0;
  try {
    if (track) await state.music.startTimeline(track, cue, total);
    if (token !== state.playToken) return;
    const startedAt = performance.now() - cue * 1000;
    const step = async () => {
      if (token !== state.playToken || !state.playing) return;
      const t = Math.min((performance.now() - startedAt) / 1000, total);
      state.cue = t;
      try {
        const row = await state.renderer.drawAtTime(ctx, t, 1280);
        if (token !== state.playToken || !state.playing) return;
        if (USE_IMAGE_PREVIEW && performance.now() - lastSnapshot > 110) {
          presentStageSnapshot();
          lastSnapshot = performance.now();
        }
        if (row) updateTransport(row, t, total);
        state.focusIndex = rowAt(t).i;
        if (track) state.music.tickTimeline(t, total);
      } catch (e) {
        pausePlayback(); report(e); return;
      }
      if (t >= total - .0001) {
        state.cue = total;
        state.playing = false;
        state.playToken++;
        state.music.stopTimeline();
        updatePlayIcon();
        updateTransport(seq[seq.length - 1], total, total);
        return;
      }
      state.playRaf = requestAnimationFrame(() => { step().catch(e => { pausePlayback(); report(e); }); });
    };
    await step();
  } catch (e) {
    if (token === state.playToken) { pausePlayback(); report(e); }
  }
}

async function focusPreview(index, { invalidate = false } = {}) {
  if (!state.project?.shots.length) return;
  state.focusIndex = index;
  await refreshPreviewNow({ invalidate });
}

function stepPage(delta) {
  const seq = buildSequence(state.project);
  if (!seq.length) return;
  pausePlayback();
  let pos = seq.findIndex(r => r.i === state.focusIndex);
  if (pos < 0) pos = 0;
  pos = clamp(pos + delta, 0, seq.length - 1);
  state.focusIndex = seq[pos].i;
  state.cue = seq[pos].start;
  const token = ++state.previewToken;
  clearTimeout(state.previewTimer); state.previewTimer = 0;
  drawCurrentPreview(token).catch(console.error);
}

function onSeekInput() {
  if (!state.project?.shots.length) return;
  pausePlayback();
  const seq = buildSequence(state.project);
  const total = seq[seq.length - 1].end;
  const cue = clamp(+$('seekRange').value, 0, total);
  state.cue = cue;
  let row = seq[0];
  for (const r of seq) if (r.start <= cue) row = r;
  state.focusIndex = row.i;
  clearTimeout(state.previewTimer); state.previewTimer = 0;
  const token = ++state.previewToken;
  updateTransport(row, cue, total);
  drawCurrentPreview(token, cue).catch(console.error);
}

/* ------------------------------------------------------------------ */
/* 手机预览手势：滑动换页、全屏、捏合 / 双击放大                        */
/* ------------------------------------------------------------------ */
function previewHasPhotos() {
  return !!(state.project && buildSequence(state.project).length);
}

function clearStageSnapTimer() {
  clearTimeout(viewer.snapTimer);
  viewer.snapTimer = 0;
  $('stageViewport')?.classList.remove('is-snapping');
}

function applyStageTransform(snap = false) {
  const vp = $('stageViewport');
  if (!vp) return;
  if (snap) {
    vp.classList.add('is-snapping');
    clearTimeout(viewer.snapTimer);
    viewer.snapTimer = setTimeout(() => vp.classList.remove('is-snapping'), 260);
  } else {
    clearStageSnapTimer();
  }
  vp.style.transform = `translate3d(${viewer.panX + viewer.dragX}px, ${viewer.panY}px, 0) scale(${viewer.zoom})`;
}

function clampStagePan() {
  const vp = $('stageViewport');
  if (!viewer.immersive || !vp) { viewer.panX = 0; viewer.panY = 0; return; }
  const maxX = Math.max(0, (viewer.zoom - 1) * vp.offsetWidth / 2);
  const maxY = Math.max(0, (viewer.zoom - 1) * vp.offsetHeight / 2);
  viewer.panX = clamp(viewer.panX, -maxX, maxX);
  viewer.panY = clamp(viewer.panY, -maxY, maxY);
}

function resetStageZoom(snap = false) {
  viewer.zoom = 1;
  viewer.panX = 0;
  viewer.panY = 0;
  viewer.dragX = 0;
  applyStageTransform(snap);
}

function setImmersive(on, { hint = true } = {}) {
  on = !!on;
  if (on && !previewHasPhotos()) return;
  if (viewer.immersive === on) return;
  viewer.immersive = on;
  viewer.pointers.clear();
  viewer.gesture = null;
  viewer.dragX = 0;
  viewer.lastTap = 0;
  document.body.classList.toggle('is-immersive', on);
  $('immersiveExitBtn').hidden = !on;
  $('fullscreenBtn').hidden = on || !previewHasPhotos();
  resetStageZoom(false);
  if (on && hint) toast('已全屏 · 左右滑动换页，捏合或双击放大，左上角退出', 3400);
}

function handleStageTap() {
  const now = performance.now();
  if (now - viewer.lastTap < 340) {
    viewer.lastTap = 0;
    if (viewer.zoom > 1.02) resetStageZoom(true);
    else {
      viewer.zoom = 2;
      viewer.panX = 0;
      viewer.panY = 0;
      applyStageTransform(true);
    }
  } else viewer.lastTap = now;
}

function onStagePointerDown(event) {
  if (!previewHasPhotos() || (event.pointerType === 'mouse' && event.button !== 0)) return;
  const vp = $('stageViewport');
  try { vp.setPointerCapture(event.pointerId); } catch (_) { /* ignore */ }
  clearStageSnapTimer();
  viewer.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (viewer.pointers.size === 1) {
    viewer.gesture = {
      mode: viewer.immersive && viewer.zoom > 1.01 ? 'pan' : 'pending',
      startX: event.clientX, startY: event.clientY,
      startPanX: viewer.panX, startPanY: viewer.panY,
      startTime: performance.now(), moved: false,
    };
    if (!viewer.immersive) { viewer.zoom = 1; viewer.panX = 0; viewer.panY = 0; }
    viewer.dragX = 0;
    applyStageTransform(false);
  } else if (viewer.pointers.size === 2 && viewer.immersive) {
    const [a, b] = [...viewer.pointers.values()];
    viewer.dragX = 0;
    viewer.gesture = {
      mode: 'pinch',
      startDist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      startZoom: viewer.zoom, startPanX: viewer.panX, startPanY: viewer.panY,
      startMidX: (a.x + b.x) / 2, startMidY: (a.y + b.y) / 2,
      startTime: performance.now(), moved: true,
    };
    applyStageTransform(false);
  } else if (viewer.pointers.size === 2) {
    viewer.gesture = null;
    viewer.dragX = 0;
    applyStageTransform(false);
  }
}

function onStagePointerMove(event) {
  const p = viewer.pointers.get(event.pointerId);
  if (!p) return;
  p.x = event.clientX;
  p.y = event.clientY;
  const g = viewer.gesture;
  if (!g) return;
  if (g.mode === 'pinch' && viewer.pointers.size >= 2) {
    const [a, b] = [...viewer.pointers.values()];
    const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
    const nextZoom = clamp(g.startZoom * dist / g.startDist, 1, 4);
    viewer.zoom = nextZoom < 1.02 ? 1 : nextZoom;
    if (viewer.zoom === 1) { viewer.panX = 0; viewer.panY = 0; }
    else {
      viewer.panX = g.startPanX + ((a.x + b.x) / 2 - g.startMidX);
      viewer.panY = g.startPanY + ((a.y + b.y) / 2 - g.startMidY);
      clampStagePan();
    }
    applyStageTransform(false);
    if (event.cancelable) event.preventDefault();
    return;
  }
  if (g.mode === 'pinch' || viewer.pointers.size !== 1) return;
  const dx = event.clientX - g.startX;
  const dy = event.clientY - g.startY;
  if (g.mode === 'pending') {
    if (Math.max(Math.abs(dx), Math.abs(dy)) > 8) {
      g.moved = true;
      g.mode = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'swipe' : 'ignore';
    }
  }
  if (g.mode === 'swipe') {
    g.moved = true;
    viewer.dragX = clamp(dx * .55, -120, 120);
    applyStageTransform(false);
    if (event.cancelable) event.preventDefault();
  } else if (g.mode === 'pan') {
    g.moved = true;
    viewer.panX = g.startPanX + dx;
    viewer.panY = g.startPanY + dy;
    clampStagePan();
    applyStageTransform(false);
    if (event.cancelable) event.preventDefault();
  }
}

function onStagePointerEnd(event) {
  const p = viewer.pointers.get(event.pointerId);
  if (!p) return;
  const g = viewer.gesture;
  viewer.pointers.delete(event.pointerId);
  if (!g) { viewer.dragX = 0; applyStageTransform(false); return; }
  if (g.mode === 'pinch') {
    if (viewer.pointers.size < 2) {
      viewer.gesture = null;
      viewer.dragX = 0;
      applyStageTransform(false);
    }
    return;
  }
  if (viewer.pointers.size > 0) return;
  viewer.gesture = null;
  const cancelled = event.type === 'pointercancel';
  const dx = (cancelled ? p.x : event.clientX) - g.startX;
  const dy = (cancelled ? p.y : event.clientY) - g.startY;
  const elapsed = performance.now() - g.startTime;
  viewer.dragX = 0;
  if (cancelled) { applyStageTransform(true); return; }
  if (g.mode === 'pending' && !g.moved && elapsed < 500) {
    if (viewer.immersive) handleStageTap();
    else { setImmersive(true); viewer.lastTap = performance.now(); }
  } else if (g.mode === 'swipe') {
    viewer.lastTap = 0;
    if (Math.abs(dx) >= 44 && Math.abs(dx) > Math.abs(dy) * 1.2 && elapsed < 1200) {
      applyStageTransform(true);
      stepPage(dx < 0 ? 1 : -1);
    } else applyStageTransform(true);
  } else {
    applyStageTransform(false);
  }
}

function onStageWheel(event) {
  if (!viewer.immersive) return;
  event.preventDefault();
  const next = clamp(viewer.zoom * (event.deltaY < 0 ? 1.13 : .88), 1, 4);
  viewer.zoom = next < 1.03 ? 1 : next;
  if (viewer.zoom === 1) { viewer.panX = 0; viewer.panY = 0; }
  clampStagePan();
  applyStageTransform(true);
}

function applyPhotoTransform(snap = false) {
  const img = $('photoLarge');
  if (!img) return;
  if (snap) {
    img.classList.add('is-snapping');
    clearTimeout(viewer.photoSnapTimer);
    viewer.photoSnapTimer = setTimeout(() => img.classList.remove('is-snapping'), 240);
  } else {
    clearTimeout(viewer.photoSnapTimer);
    viewer.photoSnapTimer = 0;
    img.classList.remove('is-snapping');
  }
  img.style.transform = `translate3d(${viewer.photoX + viewer.photoDragX}px, ${viewer.photoY}px, 0) scale(${viewer.photoZoom})`;
}

function resetPhotoView(snap = false) {
  viewer.photoZoom = 1;
  viewer.photoX = 0;
  viewer.photoY = 0;
  viewer.photoDragX = 0;
  applyPhotoTransform(snap);
}

function clampPhotoPan() {
  const img = $('photoLarge');
  if (!img) return;
  const maxX = Math.max(0, (viewer.photoZoom - 1) * img.offsetWidth / 2);
  const maxY = Math.max(0, (viewer.photoZoom - 1) * img.offsetHeight / 2);
  viewer.photoX = clamp(viewer.photoX, -maxX, maxX);
  viewer.photoY = clamp(viewer.photoY, -maxY, maxY);
}

function stepPhotoZoom(delta) {
  const list = state.library.visible.filter(id => state.photos.get(id)?.blob);
  if (list.length < 2 || !$('photoDialog').open) return;
  let idx = list.indexOf(state.zoom.id);
  if (idx < 0) idx = 0;
  const next = list[(idx + delta + list.length) % list.length];
  viewer.photoPointers.clear();
  viewer.photoGesture = null;
  viewer.photoLastTap = 0;
  resetPhotoView(false);
  openPhotoZoom(next);
}

function handlePhotoTap() {
  const now = performance.now();
  if (now - viewer.photoLastTap < 340) {
    viewer.photoLastTap = 0;
    if (viewer.photoZoom > 1.02) resetPhotoView(true);
    else {
      viewer.photoZoom = 2;
      viewer.photoX = 0;
      viewer.photoY = 0;
      applyPhotoTransform(true);
    }
  } else viewer.photoLastTap = now;
}

function onPhotoPointerDown(event) {
  if (!state.zoom.id || (event.pointerType === 'mouse' && event.button !== 0)) return;
  const wrap = $('photoCanvasWrap');
  try { wrap.setPointerCapture(event.pointerId); } catch (_) { /* ignore */ }
  clearTimeout(viewer.photoSnapTimer);
  $('photoLarge').classList.remove('is-snapping');
  viewer.photoPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (viewer.photoPointers.size === 1) {
    viewer.photoGesture = {
      mode: viewer.photoZoom > 1.01 ? 'pan' : 'pending',
      startX: event.clientX, startY: event.clientY,
      startPanX: viewer.photoX, startPanY: viewer.photoY,
      startTime: performance.now(), moved: false,
    };
    viewer.photoDragX = 0;
    applyPhotoTransform(false);
  } else if (viewer.photoPointers.size === 2) {
    const [a, b] = [...viewer.photoPointers.values()];
    viewer.photoDragX = 0;
    viewer.photoGesture = {
      mode: 'pinch',
      startDist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      startZoom: viewer.photoZoom, startPanX: viewer.photoX, startPanY: viewer.photoY,
      startMidX: (a.x + b.x) / 2, startMidY: (a.y + b.y) / 2,
      startTime: performance.now(), moved: true,
    };
    applyPhotoTransform(false);
  }
}

function onPhotoPointerMove(event) {
  const p = viewer.photoPointers.get(event.pointerId);
  if (!p) return;
  p.x = event.clientX;
  p.y = event.clientY;
  const g = viewer.photoGesture;
  if (!g) return;
  if (g.mode === 'pinch' && viewer.photoPointers.size >= 2) {
    const [a, b] = [...viewer.photoPointers.values()];
    const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
    const nextZoom = clamp(g.startZoom * dist / g.startDist, 1, 4);
    viewer.photoZoom = nextZoom < 1.02 ? 1 : nextZoom;
    if (viewer.photoZoom === 1) { viewer.photoX = 0; viewer.photoY = 0; }
    else {
      viewer.photoX = g.startPanX + ((a.x + b.x) / 2 - g.startMidX);
      viewer.photoY = g.startPanY + ((a.y + b.y) / 2 - g.startMidY);
      clampPhotoPan();
    }
    applyPhotoTransform(false);
    if (event.cancelable) event.preventDefault();
    return;
  }
  if (g.mode === 'pinch' || viewer.photoPointers.size !== 1) return;
  const dx = event.clientX - g.startX;
  const dy = event.clientY - g.startY;
  if (g.mode === 'pending') {
    if (Math.max(Math.abs(dx), Math.abs(dy)) > 8) {
      g.moved = true;
      g.mode = Math.abs(dx) > Math.abs(dy) * 1.15 ? 'swipe' : 'ignore';
    }
  }
  if (g.mode === 'swipe') {
    g.moved = true;
    viewer.photoDragX = clamp(dx * .58, -150, 150);
    applyPhotoTransform(false);
    if (event.cancelable) event.preventDefault();
  } else if (g.mode === 'pan') {
    g.moved = true;
    viewer.photoX = g.startPanX + dx;
    viewer.photoY = g.startPanY + dy;
    clampPhotoPan();
    applyPhotoTransform(false);
    if (event.cancelable) event.preventDefault();
  }
}

function onPhotoPointerEnd(event) {
  const p = viewer.photoPointers.get(event.pointerId);
  if (!p) return;
  const g = viewer.photoGesture;
  viewer.photoPointers.delete(event.pointerId);
  if (!g) { viewer.photoDragX = 0; applyPhotoTransform(false); return; }
  if (g.mode === 'pinch') {
    if (viewer.photoPointers.size < 2) {
      viewer.photoGesture = null;
      viewer.photoDragX = 0;
      applyPhotoTransform(false);
    }
    return;
  }
  if (viewer.photoPointers.size > 0) return;
  viewer.photoGesture = null;
  const cancelled = event.type === 'pointercancel';
  const dx = (cancelled ? p.x : event.clientX) - g.startX;
  const dy = (cancelled ? p.y : event.clientY) - g.startY;
  const elapsed = performance.now() - g.startTime;
  viewer.photoDragX = 0;
  if (cancelled) { applyPhotoTransform(true); viewer.photoLastTap = 0; return; }
  if (g.mode === 'pending' && !g.moved && elapsed < 500) {
    handlePhotoTap();
  } else if (g.mode === 'swipe') {
    viewer.photoLastTap = 0;
    if (Math.abs(dx) >= 44 && Math.abs(dx) > Math.abs(dy) * 1.15 && elapsed < 1200) {
      stepPhotoZoom(dx < 0 ? 1 : -1);
    } else applyPhotoTransform(true);
  } else {
    applyPhotoTransform(false);
  }
}

function onPhotoWheel(event) {
  if (!$('photoDialog').open) return;
  event.preventDefault();
  const next = clamp(viewer.photoZoom * (event.deltaY < 0 ? 1.13 : .88), 1, 4);
  viewer.photoZoom = next < 1.03 ? 1 : next;
  if (viewer.photoZoom === 1) { viewer.photoX = 0; viewer.photoY = 0; }
  clampPhotoPan();
  applyPhotoTransform(true);
}

/* ------------------------------------------------------------------ */
/* 编辑器渲染                                                          */
/* ------------------------------------------------------------------ */
const ICON_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
const ICON_EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.6"/></svg>';
const ICON_ZOOM = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4.5 4.5M10.5 8v5m-2.5-2.5h5"/></svg>';

function renderModeTabs() {
  for (const btn of $$('.mode-tabs [data-mode]')) {
    const on = btn.dataset.mode === state.mode;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-selected', String(on));
  }
  $('gridView').hidden = state.mode !== 'grid';
  $('writeView').hidden = state.mode !== 'write';
  $('durView').hidden = state.mode !== 'dur';
}

function renderActiveView() {
  if (!state.project) return;
  if (state.mode === 'grid') renderStoryboard();
  else if (state.mode === 'write') renderWriter();
  else renderDur();
}

function renderAllViews() {
  if (!state.project) return;
  syncMetaTexts();
  updateThemeButtons();
  renderModeTabs();
  renderActiveView();
  renderSelectionBar();
  if ($('settingsDialog').open) syncSettingsFields();
  if ($('projectDialog').open) renderProjectList();
}

function setMode(mode) {
  if (!['grid', 'write', 'dur'].includes(mode) || !state.project) return;
  if (state.mode === mode) return;
  pausePlayback();
  state.mode = mode;
  state.sel = [];
  renderModeTabs();
  renderActiveView();
  renderSelectionBar();
}

/* ----------------------------- 分镜 ------------------------------- */
function thumbHTML(ids, alt = '') {
  return ids.map(id => {
    const src = state.thumbs.get(id) || '';
    return `<img draggable="false" loading="lazy" decoding="async" src="${esc(src)}" alt="${esc(alt)}">`;
  }).join('');
}

function comboHTML(shot) {
  const lay = ['row', 'col', 'hero', 'grid'].includes(shot.lay) ? shot.lay : 'row';
  return `<div class="combo lay-${lay}" style="--n:${shot.n.length}">${thumbHTML(shot.n)}</div>`;
}

function shotMetaLine(shot) {
  const di = dateInfo(state.project, shot, state.photos);
  const dateText = di.known ? di.txt.slice(5) + (di.day > 0 ? ` · 第 ${di.day} 天` : '') : '日期待补';
  return dateText;
}

function storyboardCardHTML(shot, i) {
  const selected = state.sel.includes(i);
  const isGroup = shot.t === 'g';
  const badge = isGroup ? `<span class="shot-badge">拼图 · ${esc(LAYOUT_NAMES[shot.lay] || '拼图')}</span>` : '';
  const caption = (shot.c || '').trim();
  const captionText = caption ? esc(caption) : '＋ 写一句话';
  return `<article class="shot-card${selected ? ' is-selected' : ''}" data-card="${i}">
    <div class="shot-media${isGroup ? ' merged' : ''}">
      ${isGroup ? comboHTML(shot) : thumbHTML([shot.n])}
      <span class="shot-index">${pad2(i + 1)}</span>
      <button type="button" class="shot-check" data-action="toggle" data-i="${i}" aria-label="${selected ? '取消选择' : '选择'}第 ${i + 1} 页" aria-pressed="${selected}"><span class="check-ring">${ICON_CHECK}</span></button>
      ${badge}
      <button type="button" class="shot-preview-btn" data-action="preview" data-i="${i}" aria-label="全屏预览第 ${i + 1} 页">${ICON_EYE}<span>全屏</span></button>
    </div>
    <div class="shot-body">
      <div class="shot-meta"><span>${esc(shotMetaLine(shot))}</span><span class="shot-duration">${durOf(shot).toFixed(1)}s</span></div>
      <button type="button" class="shot-caption${caption ? '' : ' is-empty'}" data-action="write" data-i="${i}">${captionText}</button>
    </div>
  </article>`;
}

function emptyBoardHTML() {
  return `<div class="empty-board">
    <p class="eyebrow">从这里开始</p>
    <h2>把散落的照片，<br>排成有节奏的日子。</h2>
    <p>选几张照片，写一句当时的心情，再挑一种纸页、胶片或杂志的讲法。</p>
    <button type="button" class="btn btn-gold" data-action="add">＋ 从手机相册添加照片</button>
    <ol class="empty-steps">
      <li><b>01</b><span><strong>添加照片</strong><small>按拍摄日期自动排好</small></span></li>
      <li><b>02</b><span><strong>写字 · 调节奏</strong><small>每页一句话、停留几秒都由你定</small></span></li>
      <li><b>03</b><span><strong>本机导出视频</strong><small>720p / 1080p，可搭配内置配乐</small></span></li>
    </ol>
  </div>`;
}

function renderStoryboard() {
  const g = $('storyboard');
  const shots = state.project.shots;
  if (!shots.length) {
    g.innerHTML = emptyBoardHTML();
    return;
  }
  g.innerHTML = shots.map(storyboardCardHTML).join('') +
    `<button type="button" class="tail-card" data-action="add" aria-label="继续添加照片"><span class="tail-plus">＋</span><b>添加照片</b><small>从相册或照片库</small></button>`;
}

function toggleSelection(i) {
  const shots = state.project?.shots || [];
  if (!shots[i]) return;
  const p = state.sel.indexOf(i);
  if (p >= 0) state.sel.splice(p, 1); else state.sel.push(i);
  state.sel.sort((a, b) => a - b);
  state.focusIndex = i + 1;
  renderStoryboard();
  renderSelectionBar();
  refreshPreviewNow({ invalidate: false }).catch(console.error);
}

function clearSelection() {
  if (!state.sel.length) return;
  state.sel = [];
  renderStoryboard();
  renderSelectionBar();
}

function selectionPartsCount() {
  const shots = state.project?.shots || [];
  let total = 0;
  for (const i of state.sel) {
    const s = shots[i];
    if (!s) continue;
    total += s.t === 'g' ? (s.parts?.length || s.n.length) : 1;
  }
  return total;
}

function renderSelectionBar() {
  const show = state.mode === 'grid' && state.sel.length > 0 && !!state.project?.shots.length;
  const bar = $('selectionBar');
  bar.hidden = !show;
  document.body.classList.toggle('has-selection', show);
  if (!show) return;
  const shots = state.project.shots;
  state.sel = state.sel.filter(i => shots[i]);
  if (!state.sel.length) { bar.hidden = true; document.body.classList.remove('has-selection'); return; }
  const sorted = state.sel.slice().sort((a, b) => a - b);
  const shown = sorted.slice(0, 6).map(i => i + 1).join('、') + (sorted.length > 6 ? '…' : '');
  $('selectionInfo').textContent = `已选 ${sorted.length} 页 · 第 ${shown} 页`;
  $('selLeftBtn').disabled = sorted[0] === 0;
  $('selRightBtn').disabled = sorted[sorted.length - 1] === shots.length - 1;
  const parts = selectionPartsCount();
  $('selMergeBtn').disabled = !(sorted.length >= 2 && parts >= 2 && parts <= 4);
  $('selSplitBtn').disabled = !(sorted.length === 1 && shots[sorted[0]]?.t === 'g');
}

/* ----------------------------- 写字 ------------------------------- */
function renderWriter() {
  const host = $('writerList');
  const shots = state.project.shots;
  if (!shots.length) {
    host.innerHTML = `<div class="view-empty"><h3>先添加几张照片</h3><p>照片会按顺序出现在这里，每一页都可以写一句话。</p><button type="button" class="btn btn-gold" data-action="add">＋ 添加照片</button></div>`;
    return;
  }
  const isJournal = state.project.settings.theme === 'journal';
  host.innerHTML = shots.map((s, i) => {
    const meta = `${shotMetaLine(s)} · ${durOf(s).toFixed(1)} 秒${s.t === 'g' ? ` · ${s.n.length} 张拼图` : ''}`;
    const style = s.style === 'full' ? 'full' : 'auto';
    const icon = s.icon && s.icon !== 'auto' ? s.icon : 'auto';
    const iconChoices = [['auto', '自动图标'], ['none', '无图标'], ['stars', '星星'], ['plane', '纸飞机'], ['heart', '爱心'], ['flag', '小旗'], ['leaf', '叶子'], ['sun', '暖阳'], ['snow', '雪花'], ['ball', '足球']];
    return `<article class="write-card" data-write="${i}">
      <div class="write-head">
        <button type="button" class="write-thumb" data-write-preview="${i}" aria-label="预览第 ${i + 1} 页"><img src="${esc(state.thumbs.get(idsOf(s)[0]) || '')}" alt="" draggable="false"><span class="write-thumb-num">${pad2(i + 1)}</span></button>
        <div class="write-info"><b>第 ${i + 1} 页${s.t === 'g' ? ' · 拼图' : ''}</b><small>${esc(meta)}</small></div>
      </div>
      <div class="write-options">
        ${s.t === 's' ? `<label class="mini-field"><span>版式</span><select class="mini-select" data-style="${i}"><option value="auto"${style === 'auto' ? ' selected' : ''}>自动排版</option><option value="full"${style === 'full' ? ' selected' : ''}>铺满画面</option></select></label>` : ''}
        ${isJournal ? `<label class="mini-field"><span>小涂鸦</span><select class="mini-select" data-icon="${i}">${iconChoices.map(([v, t]) => `<option value="${v}"${icon === v ? ' selected' : ''}>${t}</option>`).join('')}</select></label>` : ''}
        <label class="mini-field focus-control"${style === 'full' && s.t === 's' ? '' : ' hidden'}><span>上下取景</span><input type="range" min="0" max="1" step="0.01" value="${Number.isFinite(+s.focus) ? +s.focus : 0.46}" data-focus="${i}" aria-label="上下取景"><span class="focus-readout">${Math.round((Number.isFinite(+s.focus) ? +s.focus : 0.46) * 100)}%</span></label>
      </div>
      <textarea data-cap="${i}" rows="2" maxlength="240" placeholder="这一页想写点什么…" aria-label="第 ${i + 1} 页批注">${esc(s.c || '')}</textarea>
      <div class="write-foot"><span class="muted">自动保存 · 支持换行</span><span class="char-count">${(s.c || '').length}/240</span></div>
    </article>`;
  }).join('');
  for (const ta of $$('textarea[data-cap]', host)) autoGrow(ta);
}

function autoGrow(ta) {
  ta.style.height = 'auto';
  ta.style.height = Math.max(96, ta.scrollHeight) + 'px';
}

function openWriterAt(i) {
  pausePlayback();
  state.mode = 'write';
  state.sel = [];
  renderModeTabs();
  renderWriter();
  renderSelectionBar();
  requestAnimationFrame(() => {
    const card = document.querySelector(`#writerList .write-card[data-write="${i}"]`);
    card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const ta = card?.querySelector('textarea');
    try { ta?.focus({ preventScroll: true }); } catch (_) { ta?.focus(); }
  });
}

/* ----------------------------- 节奏 ------------------------------- */
function renderDur() {
  const shots = state.project.shots;
  const summary = $('durSummary');
  const host = $('durList');
  if (!shots.length) {
    summary.innerHTML = '';
    host.innerHTML = `<div class="view-empty"><h3>还没有可调节的镜头</h3><p>添加照片后，可以在这里改写每页日期、停留时间和转场。</p><button type="button" class="btn btn-gold" data-action="add">＋ 添加照片</button></div>`;
    return;
  }
  const total = totalDuration(state.project);
  summary.innerHTML = `<div class="dur-summary-top"><div><small>全片总时长</small><strong id="durTotal">${fmtTime(total)}</strong></div><span class="dur-note">${shots.length} 个镜头 · 时间线 30 帧/秒<br>时长已包含转场重叠</span></div>
    <div class="dur-quick"><span>全部设为</span><div class="chips">${[1.5, 2.0, 2.6, 3.2, 4.0].map(v => `<button type="button" class="chip" data-all-dur="${v.toFixed(1)}">${v.toFixed(1)} 秒</button>`).join('')}</div></div>
    <div class="dur-quick"><button type="button" class="btn-mini" data-apply-rhythm>套用手账节奏</button><span class="muted small">按桌面版节奏循环每页时长和转场</span></div>`;
  host.innerHTML = shots.map((s, i) => {
    const di = dateInfo(state.project, s, state.photos);
    const meta = `${shotMetaLine(s)}${s.t === 'g' ? ` · ${s.n.length} 张拼图` : ''}${s.d2 ? ' · 日期已改' : ''}`;
    const value = durOf(s).toFixed(1);
    return `<article class="dur-card" data-dur="${i}">
      <div class="dur-top">
        <button type="button" class="dur-thumb" data-write-preview="${i}" aria-label="预览第 ${i + 1} 页"><img src="${esc(state.thumbs.get(idsOf(s)[0]) || '')}" alt="" draggable="false"><span>${pad2(i + 1)}</span></button>
        <div class="dur-info"><b>第 ${i + 1} 页</b><small>${esc(meta)}</small></div>
      </div>
      <div class="dur-controls">
        <label class="dur-date-field"><span>日期</span><input type="date" data-dur-date="${i}" value="${esc(di.iso)}" aria-label="第 ${i + 1} 页日期"></label>
        ${s.d2 ? `<button type="button" class="text-btn dur-reset" data-dur-reset="${i}">恢复原日期</button>` : ''}
        <div class="dur-stepper" aria-label="第 ${i + 1} 页停留时间">
          <button type="button" data-dur-minus="${i}" aria-label="缩短第 ${i + 1} 页">−</button>
          <input type="number" inputmode="decimal" min="0.8" max="9" step="0.1" value="${value}" data-dur-num="${i}" aria-label="第 ${i + 1} 页秒数">
          <span>秒</span>
          <button type="button" data-dur-plus="${i}" aria-label="延长第 ${i + 1} 页">＋</button>
        </div>
      </div>
      <input class="dur-range" type="range" min="0.8" max="9" step="0.1" value="${value}" data-dur-range="${i}" aria-label="拖动调整第 ${i + 1} 页停留时间">
    </article>`;
  }).join('');
}

function updateDurAggregates() {
  const t = totalDuration(state.project);
  if ($('durTotal')) $('durTotal').textContent = fmtTime(t);
  syncMetaTexts(t);
}

function setShotDuration(i, value, { preview = true, save = true } = {}) {
  const s = state.project?.shots[i];
  if (!s) return;
  const v = clamp(Math.round((Number.isFinite(+value) ? +value : durOf(s)) * 10) / 10, .8, 9);
  if (s.d === v && preview) return;
  s.d = v;
  const card = document.querySelector(`#durList .dur-card[data-dur="${i}"]`);
  if (card) {
    const num = card.querySelector('[data-dur-num]');
    const range = card.querySelector('[data-dur-range]');
    if (num) num.value = v.toFixed(1);
    if (range) range.value = String(v);
  }
  updateDurAggregates();
  if (preview) queuePreview(150);
  if (save) markDirty();
}

function adjustAutoDates() {
  if (!state.project) return;
  const st = state.project.settings;
  if (!st.autoStart && !st.autoEnd) return;
  const dates = state.project.shots.map(s => dateInfo(state.project, s, state.photos)).filter(d => d.known).map(d => d.iso).sort();
  if (st.autoStart) st.start = dates[0] || '';
  if (st.autoEnd) st.end = dates[dates.length - 1] || '';
  if (st.start && st.end && st.start > st.end) {
    if (st.autoEnd) st.end = st.start; else st.start = st.end;
  }
}

function sortShotsByDate(shots) {
  const info = s => dateInfo(state.project, s, state.photos);
  return shots.slice().sort((a, b) => {
    const da = info(a), db = info(b);
    const ka = (da.known ? da.iso : '9999-12-31'), kb = (db.known ? db.iso : '9999-12-31');
    return ka.localeCompare(kb) || String(a.id).localeCompare(String(b.id));
  });
}

/* ------------------------------------------------------------------ */
/* 结构性修改                                                          */
/* ------------------------------------------------------------------ */
async function persistAndRender({ invalidate = true, refresh = true } = {}) {
  if (!state.project) return;
  if (invalidate && state.renderer) state.renderer.invalidate();
  markDirty();
  renderAllViews();
  try { await saveNow(); } catch (e) { report(e); }
  if (refresh) await refreshPreviewNow({ invalidate: false });
}

function moveSelectionBlock(delta, absolute = null) {
  const shots = state.project.shots;
  const sorted = state.sel.filter(i => shots[i]).sort((a, b) => a - b);
  if (!sorted.length) return false;
  const set = new Set(sorted);
  const block = sorted.map(i => shots[i]);
  const rest = shots.filter((_, i) => !set.has(i));
  let start = 0;
  for (let k = 0; k < sorted[0]; k++) if (!set.has(k)) start++;
  let ns;
  if (absolute === 'start') ns = 0;
  else if (absolute === 'end') ns = rest.length;
  else ns = clamp(start + delta, 0, rest.length);
  if (ns === start) return false;
  rest.splice(ns, 0, ...block);
  state.project.shots = rest;
  state.sel = block.map((_, k) => ns + k).sort((a, b) => a - b);
  return true;
}

async function moveSelection(delta, absolute = null) {
  if (!moveSelectionBlock(delta, absolute)) return;
  await persistAndRender();
}

function toParts(s) {
  if (s.t === 's') return [structuredClone(s)];
  const parts = structuredClone(s.parts || s.n.map(n => ({ id: uid('s'), t: 's', n, d: 2.6 })));
  for (const p of parts) { if (!p.id) p.id = uid('s'); p.t = 's'; if (!p.c) p.c = ''; }
  if (s.c && (!s.parts || s.c !== s.parts.map(p => p.c).filter(Boolean).join('\n').slice(0, 240))) parts[0].c = s.c;
  if (s.d2) parts[0].d2 = s.d2;
  return parts;
}

function openMergeDialog() {
  const sorted = state.sel.slice().sort((a, b) => a - b);
  const shots = state.project.shots;
  if (sorted.length < 2) { toast('先选择两张或更多照片，再来拼成一页'); return; }
  const partsCount = selectionPartsCount();
  $('mergeHint').textContent = `已选 ${sorted.length} 页，共 ${partsCount} 张照片。拼好后合成一页，之后随时可以拆开。`;
  const rules = { row: [2, 3, 4], col: [2, 3], hero: [3], grid: [4] };
  for (const btn of $$('#mergeOptions .merge-option')) {
    const ok = (rules[btn.dataset.layout] || []).includes(partsCount);
    btn.disabled = !ok;
    btn.setAttribute('aria-disabled', String(!ok));
  }
  openDialog('mergeDialog');
}

async function mergeSelected(lay) {
  const sorted = state.sel.filter(i => state.project.shots[i]).sort((a, b) => a - b);
  const rules = { row: [2, 3, 4], col: [2, 3], hero: [3], grid: [4] };
  if (sorted.length < 2) { toast('至少选择两页'); return; }
  const group = sorted.map(i => state.project.shots[i]);
  const parts = group.flatMap(toParts);
  if (!(rules[lay] || []).includes(parts.length)) {
    toast(`所选的 ${parts.length} 张照片不适合「${LAYOUT_NAMES[lay] || '这个版式'}」`); return;
  }
  const merged = {
    id: uid('s'), t: 'g', lay, n: parts.map(p => p.n), parts,
    d: clamp(Math.round(group.reduce((a, s) => a + durOf(s), 0) * .62 * 10) / 10, 2.6, 9),
    c: parts.map(s => s.c).filter(Boolean).join('\n').slice(0, 240),
  };
  if (parts[0].d2) merged.d2 = parts[0].d2;
  state.project.shots = state.project.shots.filter((_, i) => !sorted.includes(i));
  state.project.shots.splice(sorted[0], 0, merged);
  state.sel = [sorted[0]];
  closeDialog('mergeDialog');
  await persistAndRender();
  toast(`已拼成「${LAYOUT_NAMES[lay]}」，点「拆开」可还原`);
}

async function splitSelected() {
  if (state.sel.length !== 1) return;
  const i = state.sel[0];
  const s = state.project.shots[i];
  if (!s || s.t !== 'g') return;
  const parts = toParts(s);
  state.project.shots.splice(i, 1, ...parts);
  state.sel = parts.map((_, k) => i + k).sort((a, b) => a - b);
  await persistAndRender();
  toast(`已拆回 ${parts.length} 页`);
}

async function deleteSelected() {
  if (!state.sel.length) return;
  const set = new Set(state.sel);
  state.project.shots = state.project.shots.filter((_, i) => !set.has(i));
  state.sel = [];
  adjustAutoDates();
  await persistAndRender();
  toast('已移出分镜，照片仍保留在照片库');
}

async function setSelectionCover() {
  if (state.sel.length !== 1) { toast('请只选择一页作为封面'); return; }
  const shot = state.project.shots[state.sel[0]];
  if (!shot) return;
  state.project.settings.coverId = idsOf(shot)[0];
  state.project.settings.showCover = true;
  state.focusIndex = 0;
  state.sel = [];
  if ($('settingsDialog').open) syncSettingsFields();
  await persistAndRender();
  toast('已设为封面');
}

async function nudgeSelectedDuration(delta) {
  if (!state.sel.length) return;
  for (const i of state.sel) {
    const s = state.project.shots[i];
    if (s) s.d = clamp(Math.round((durOf(s) + delta) * 10) / 10, .8, 9);
  }
  await persistAndRender();
}

/* ------------------------------------------------------------------ */
/* 从手机导入照片                                                      */
/* ------------------------------------------------------------------ */
function isImageFile(file) {
  return /\.(jpe?g|png|webp|bmp|gif|avif|heic|heif|tiff?)$/i.test(file.name || '')
    || ((file.type || '').startsWith('image/') && !(file.type || '').includes('svg'));
}

async function bufferHash(buffer) {
  if (globalThis.crypto?.subtle?.digest) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', buffer);
      return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    } catch (_) { /* 非安全上下文等情况下用轻量哈希 */ }
  }
  const bytes = new Uint8Array(buffer);
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < bytes.length; i++) {
    h1 = Math.imul(h1 ^ bytes[i], 2654435761);
    h2 = Math.imul(h2 ^ bytes[i], 1597334677);
  }
  return 'local_' + bytes.length.toString(16) + '_' + (h1 >>> 0).toString(16) + (h2 >>> 0).toString(16);
}

function formatDateLocal(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function dateFromFilename(name) {
  const m = /(?:^|[^0-9])((?:19|20)\d{2})[-_.]?(\d{2})[-_.]?(\d{2})(?:[^0-9]|$)/.exec(String(name || ''));
  if (!m) return '';
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return '';
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return '';
  return `${m[1]}-${m[2]}-${m[3]}`;
}

async function readPhotoDate(file) {
  let iso = '', source = '';
  try {
    if (window.exifr?.parse) {
      const ex = await exifr.parse(file, { pick: ['DateTimeOriginal', 'CreateDate', 'DateTimeDigitized', 'ModifyDate'], gps: false });
      const raw = ex?.DateTimeOriginal || ex?.CreateDate || ex?.DateTimeDigitized || ex?.ModifyDate;
      const d = raw instanceof Date ? raw : (raw ? new Date(raw) : null);
      if (d && !Number.isNaN(d.getTime()) && d.getFullYear() >= 1990 && d.getFullYear() <= new Date().getFullYear() + 1) {
        iso = formatDateLocal(d); source = 'exif';
      }
    }
  } catch (_) { /* 没有 EXIF 或格式不支持时继续用文件名 / 修改时间 */ }
  if (!iso) {
    iso = dateFromFilename(file.name);
    if (iso) source = 'filename';
  }
  if (!iso) {
    const t = Number(file.lastModified) > 946684800000 ? new Date(file.lastModified) : new Date();
    iso = formatDateLocal(t); source = 'modified';
  }
  return { date: iso, dateKnown: source === 'exif' || source === 'filename', dateSource: source };
}

async function decodePhoto(file) {
  let lastError = null;
  if (typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (e) { lastError = e; }
    try { return await createImageBitmap(file); } catch (e) { lastError = e; }
  }
  try {
    return await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { img._temporaryUrl = url; resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片解码失败')); };
      img.src = url;
    });
  } catch (e) {
    lastError = e;
    throw lastError || new Error('图片解码失败');
  }
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('图片压缩失败，请重试')), type, quality);
  });
}

async function makePhotoFiles(file) {
  const bitmap = await decodePhoto(file);
  const iw = bitmap.naturalWidth || bitmap.width;
  const ih = bitmap.naturalHeight || bitmap.height;
  if (!iw || !ih) throw new Error('图片尺寸无法读取');
  try {
    const scale = Math.min(1, MAX_PHOTO_EDGE / Math.max(iw, ih));
    const cw = Math.max(1, Math.round(iw * scale)), ch = Math.max(1, Math.round(ih * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw; canvas.height = ch;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#101113'; ctx.fillRect(0, 0, cw, ch);
    ctx.drawImage(bitmap, 0, 0, cw, ch);
    const blob = await canvasToBlob(canvas, 'image/jpeg', .9);

    const tScale = Math.min(1, THUMB_EDGE / Math.max(iw, ih));
    const tw = Math.max(1, Math.round(iw * tScale)), th = Math.max(1, Math.round(ih * tScale));
    const tc = document.createElement('canvas');
    tc.width = tw; tc.height = th;
    const tctx = tc.getContext('2d');
    tctx.imageSmoothingEnabled = true; tctx.imageSmoothingQuality = 'high';
    tctx.fillStyle = '#101113'; tctx.fillRect(0, 0, tw, th);
    tctx.drawImage(bitmap, 0, 0, tw, th);
    const thumbBlob = await canvasToBlob(tc, 'image/jpeg', .78);
    canvas.width = canvas.height = tc.width = tc.height = 0;
    return { blob, thumbBlob, width: cw, height: ch, originalWidth: iw, originalHeight: ih };
  } finally {
    try { bitmap.close?.(); } catch (_) { /* ignore */ }
    if (bitmap._temporaryUrl) { try { URL.revokeObjectURL(bitmap._temporaryUrl); } catch (_) { /* ignore */ } }
  }
}

function importErrorText(error, file) {
  if (error?.name === 'QuotaExceededError') return '手机存储空间不足，未能保存';
  const ext = (file.name.split('.').pop() || '').toUpperCase();
  if (/decode|解码|source|image/i.test(error?.message || '') || ['HEIC', 'HEIF', 'AVIF', 'TIFF', 'TIF'].includes(ext)) {
    return `当前浏览器无法解码这张 ${ext || '图片'}，请转换为 JPG 或 PNG 后再试`;
  }
  return error?.message || '读取失败';
}

async function handleImportFiles(fileList) {
  if (state.busyActive || !state.project) return;
  const files = [...fileList].filter(isImageFile);
  if (!files.length) { toast('没有找到可用的照片，请选择 JPG、PNG、HEIC 等图片'); return; }
  pausePlayback();
  state.music.stopPreview();
  state.importCancelled = false;
  showBusy({ title: '正在导入照片', status: `0 / ${files.length}`, max: files.length, value: 0, cancelText: '停止导入' });
  const hashes = new Set([...state.photos.values()].map(p => p.hash));
  const added = [], failures = [];
  let duplicates = 0;
  try {
    for (let k = 0; k < files.length; k++) {
      if (state.importCancelled) break;
      const file = files[k];
      updateBusy(k, files.length, `${k + 1} / ${files.length} · ${file.name}`);
      await tick();
      try {
        const buffer = await file.arrayBuffer();
        const hash = await bufferHash(buffer);
        if (hashes.has(hash)) { duplicates++; continue; }
        hashes.add(hash);
        const fileDate = await readPhotoDate(file);
        const made = await makePhotoFiles(file);
        const id = uid('ph');
        const photo = {
          id, projectId: state.project.id, name: file.name || '照片', type: 'image/jpeg', size: made.blob.size,
          addedAt: Date.now(), lastModified: Number(file.lastModified) || Date.now(), width: made.width, height: made.height,
          originalWidth: made.originalWidth, originalHeight: made.originalHeight, hash,
          date: fileDate.date, dateKnown: fileDate.dateKnown, dateSource: fileDate.dateSource,
          blob: made.blob, thumbBlob: made.thumbBlob, version: 1,
        };
        await dbPutPhoto(photo);
        state.photos.set(id, photo);
        state.thumbs.set(id, URL.createObjectURL(made.thumbBlob));
        added.push({ id: uid('s'), t: 's', n: id, d: 2.6 });
      } catch (error) {
        console.error('import photo failed', file.name, error);
        failures.push(`${file.name}：${importErrorText(error, file)}`);
      } finally {
        updateBusy(k + 1, files.length, `${Math.min(k + 1, files.length)} / ${files.length}`);
        await tick();
      }
    }
    if (added.length) {
      const wasEmpty = state.project.shots.length === 0;
      state.project.shots.push(...sortShotsByDate(added));
      if (!state.project.settings.coverId) state.project.settings.coverId = idsOf(state.project.shots[0])[0];
      adjustAutoDates();
      if (wasEmpty) state.focusIndex = state.project.settings.showCover ? 0 : 1;
      state.mode = 'grid';
      state.sel = [];
      state.renderer.invalidate();
      markDirty();
      renderAllViews();
      try { await saveNow(); } catch (e) { report(e); }
      await refreshPreviewNow({ invalidate: false });
    }
  } finally {
    hideBusy();
    state.importCancelled = false;
    $('busyCancelBtn').textContent = '停止导入';
  }
  const missingDates = added.filter(s => state.photos.get(s.n) && !state.photos.get(s.n).dateKnown).length;
  let summary = added.length ? `已添加 ${added.length} 张` : (duplicates ? '这些照片已经导入过了' : '没有添加新照片');
  if (duplicates) summary += `，跳过 ${duplicates} 张重复照片`;
  if (missingDates && added.length) summary += `。${missingDates} 张未读到拍摄时间，可在「节奏」里补日期`;
  if (failures.length) {
    await showMessage('部分照片没有添加成功', `${summary}\n\n${failures.slice(0, 12).join('\n')}${failures.length > 12 ? `\n…另有 ${failures.length - 12} 张` : ''}`);
  } else if (added.length) toast(summary, 4200);
  else if (duplicates) toast(summary, 3200);
}

function pickFromPhone(kind = 'photos') {
  closeDialog('libraryDialog');
  const input = kind === 'camera' ? $('cameraInput') : $('photoInput');
  input.value = '';
  input.click();
}

/* ------------------------------------------------------------------ */
/* 照片库（当前作品的本地照片）                                        */
/* ------------------------------------------------------------------ */
function coverPhotoId() {
  const st = state.project?.settings;
  const shots = state.project?.shots || [];
  if (!shots.length) return null;
  if (st?.coverId && state.photos.has(st.coverId)) return st.coverId;
  return idsOf(shots[0])[0];
}

function renderLibrary() {
  const lib = state.library;
  const photos = [...state.photos.values()].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  const used = new Set();
  for (const s of state.project.shots) for (const id of idsOf(s)) used.add(id);
  const coverId = state.project.settings.showCover ? coverPhotoId() : null;
  if (coverId) used.add(coverId);
  const visible = lib.filter === 'unused' ? photos.filter(p => !used.has(p.id)) : photos;
  lib.visible = visible.map(p => p.id);
  $('libraryTitle').textContent = lib.mode === 'cover' ? '选择封面' : '添加照片';
  $('libraryUseBtn').textContent = lib.mode === 'cover' ? '设为封面' : '添加到分镜';
  $('libraryCount').textContent = `${visible.length} 张`;
  for (const btn of $$('#libraryFilters [data-filter]')) {
    const on = btn.dataset.filter === lib.filter;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
  }
  $('libraryEmpty').hidden = visible.length > 0;
  $('libraryGrid').hidden = visible.length === 0;
  if (!visible.length) {
    $('libraryEmptyText').textContent = !photos.length
      ? '照片库还是空的。从手机相册选几张照片开始吧。'
      : (lib.filter === 'unused' ? '所有照片都已经在分镜或封面里用上了。' : '这里暂时没有照片。');
    $('libraryEmptyAdd').hidden = lib.filter !== 'all' || photos.length > 0;
  }
  $('libraryGrid').innerHTML = visible.map(p => {
    const ord = [...lib.selected].indexOf(p.id) + 1;
    const on = ord > 0;
    const dateText = p.dateKnown ? p.date.slice(5).replace('-', '.') : '日期待补';
    const isCover = lib.mode === 'cover' ? on : (state.project.settings.showCover && p.id === coverId);
    const tag = lib.mode === 'cover' ? (isCover ? '封面' : '') : (isCover ? '封面' : (used.has(p.id) ? '已用' : ''));
    return `<div class="asset-card">
      <button type="button" class="asset-main${on ? ' is-selected' : ''}" data-asset="${esc(p.id)}" aria-pressed="${on}" aria-label="${esc(p.name)}，${dateText}${on ? (lib.mode === 'cover' ? '，已选择' : '，已选第 ' + ord + ' 张') : ''}">
        <img src="${esc(state.thumbs.get(p.id) || '')}" alt="" loading="lazy" decoding="async" draggable="false">
        <span class="asset-order">${on ? (lib.mode === 'cover' ? '✓' : ord) : ''}</span>
        ${tag ? `<span class="asset-tag">${tag}</span>` : ''}
        <span class="asset-meta">${esc(dateText)}</span>
      </button>
      <button type="button" class="asset-zoom" data-zoom="${esc(p.id)}" aria-label="查看大图">${ICON_ZOOM}</button>
    </div>`;
  }).join('');
  syncLibraryFooter();
}

function syncLibraryFooter() {
  const lib = state.library;
  const count = lib.selected.size;
  $('libraryUseBtn').disabled = count === 0;
  $('libraryClearBtn').hidden = count === 0;
  if (lib.mode === 'cover') {
    $('libraryHint').textContent = count ? '已选 1 张 · 只更换封面，不改变分镜顺序' : '点一张照片作为封面';
  } else {
    $('libraryHint').textContent = count ? `已按顺序选中 ${count} 张` : '点照片可以多选，按选择顺序加入分镜';
  }
  $('libraryClearBtn').textContent = lib.mode === 'cover' ? '取消选择' : '清空选择';
}

function openLibrary(mode = 'add') {
  if (!state.project) return;
  pausePlayback();
  state.music.stopPreview();
  state.library = { mode, filter: 'all', selected: new Set(), visible: [] };
  renderLibrary();
  openDialog('libraryDialog');
  requestAnimationFrame(() => { $('libraryDialog').querySelector('.sheet-body').scrollTop = 0; });
}

function toggleLibrarySelection(id, { render = true } = {}) {
  const lib = state.library;
  if (!state.photos.has(id)) return;
  if (lib.mode === 'cover') {
    lib.selected.clear();
    lib.selected.add(id);
  } else if (lib.selected.has(id)) lib.selected.delete(id);
  else lib.selected.add(id);
  if (render) renderLibrary();
  if ($('photoDialog').open) syncPhotoDialogButton();
}

async function applyLibrarySelection() {
  const lib = state.library;
  const ids = [...lib.selected].filter(id => state.photos.has(id));
  if (!ids.length) return;
  const mode = lib.mode;
  closeDialog('libraryDialog');
  pausePlayback();
  if (mode === 'cover') {
    state.project.settings.coverId = ids[0];
    state.project.settings.showCover = true;
    state.focusIndex = 0;
    state.sel = [];
    if ($('settingsDialog').open) syncSettingsFields();
    await persistAndRender();
    toast('已更新封面');
    return;
  }
  const wasEmpty = state.project.shots.length === 0;
  const newShots = ids.map(id => ({ id: uid('s'), t: 's', n: id, d: 2.6 }));
  state.project.shots.push(...newShots);
  if (!state.project.settings.coverId) state.project.settings.coverId = ids[0];
  if (wasEmpty) state.focusIndex = state.project.settings.showCover ? 0 : 1;
  state.mode = 'grid';
  state.sel = [];
  adjustAutoDates();
  await persistAndRender();
  toast(`已添加 ${newShots.length} 张照片`);
}

function syncPhotoDialogButton() {
  const id = state.zoom.id;
  if (!id) return;
  const sel = state.library.selected.has(id);
  $('photoUseBtn').textContent = state.library.mode === 'cover'
    ? (sel ? '已选为封面 · 点此取消' : '用这张作封面')
    : (sel ? '取消选择这张' : '选择这张');
}

function openPhotoZoom(id) {
  const p = state.photos.get(id);
  if (!p?.blob) return;
  if (state.zoom.url) { try { URL.revokeObjectURL(state.zoom.url); } catch (_) { /* ignore */ } }
  viewer.photoPointers.clear();
  viewer.photoGesture = null;
  viewer.photoLastTap = 0;
  resetPhotoView(false);
  state.zoom.id = id;
  state.zoom.url = URL.createObjectURL(p.blob);
  $('photoLarge').src = state.zoom.url;
  $('photoLarge').alt = p.name || '照片大图';
  $('photoInfo').textContent = `${p.name || '照片'} · ${p.dateKnown ? p.date : '日期待补'} · ${formatBytes(p.size)}`;
  const idx = state.library.visible.indexOf(id);
  const total = state.library.visible.length;
  $('photoIndex').textContent = idx >= 0 ? `第 ${idx + 1} / ${total} 张` : '';
  $('photoPrevBtn').disabled = total < 2;
  $('photoNextBtn').disabled = total < 2;
  syncPhotoDialogButton();
  openDialog('photoDialog');
}

function closePhotoZoom() {
  closeDialog('photoDialog');
}

/* ------------------------------------------------------------------ */
/* 影片设置                                                            */
/* ------------------------------------------------------------------ */
function updateThemeButtons() {
  const theme = state.project?.settings?.theme || 'journal';
  for (const btn of $$('#themeSeg [data-theme]')) {
    const on = btn.dataset.theme === theme;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
  }
}

function syncSettingsFields() {
  if (!state.project) return;
  const st = state.project.settings;
  const setValue = (id, value) => { const el = $(id); if (el && el.value !== value) el.value = value; };
  setValue('coverTitleInput', st.coverTitle || '');
  setValue('subtitleInput', st.subtitle || '');
  setValue('endingInput', st.ending || '');
  setValue('startInput', st.start || '');
  setValue('endInput', st.end || '');
  setValue('coverSecondsInput', String(st.coverSeconds ?? 4.6));
  $('showCoverInput').checked = !!st.showCover;
  $('showEndInput').checked = !!st.showEnd;
  $('showDatesInput').checked = !!st.showDates;
  $('endingField').hidden = !st.showEnd;
  $('coverSecondsInput').disabled = !st.showCover;
  const mixed = state.project.shots.some(s => Object.prototype.hasOwnProperty.call(s, 'tr') && s.tr !== undefined);
  $('mixedOption').hidden = !mixed;
  const val = mixed ? 'mixed' : String(st.transition ?? 0.6);
  if ($('transitionInput').value !== val) $('transitionInput').value = val;
  updateThemeButtons();
}

function musicRowsHTML() {
  const selected = state.project?.settings?.musicKey || '';
  const rows = [{ key: '', title: '静音', sub: '不添加配乐，直接导出画面' }, ...state.musicCatalog.map(t => ({ key: t.key, title: t.title, sub: `${t.artist} · ${fmtTime(t.length)}` }))];
  return rows.map(row => {
    const on = selected === row.key;
    return `<div class="music-option${on ? ' selected' : ''}" data-music-row="${esc(row.key)}">
      <label class="music-choice">
        <input type="radio" name="musicChoice" value="${esc(row.key)}"${on ? ' checked' : ''}>
        <span class="music-radio-dot" aria-hidden="true"></span>
        <span class="music-copy"><b>${esc(row.title)}</b><small>${esc(row.sub)}</small></span>
      </label>
      ${row.key ? `<button type="button" class="music-play" data-music-play="${esc(row.key)}" aria-label="试听 ${esc(row.title)}" title="试听 9 秒">▶</button>` : '<span class="music-play-placeholder" aria-hidden="true"></span>'}
    </div>`;
  }).join('');
}

function renderMusicList() {
  $('musicList').innerHTML = musicRowsHTML();
  updateMusicIndicators();
}

function updateMusicIndicators() {
  for (const btn of $$('#musicList [data-music-play]')) {
    const key = btn.dataset.musicPlay;
    const on = !!state.music?.isPreviewing(key);
    btn.classList.toggle('playing', on);
    btn.textContent = on ? '■' : '▶';
    btn.setAttribute('aria-label', `${on ? '停止试听' : '试听'} ${getTrack(key)?.title || ''}`);
    btn.title = on ? '停止试听' : '试听 9 秒';
  }
}

async function selectMusic(key) {
  key = key && state.musicCatalog.some(t => t.key === key) ? key : '';
  if (state.project.settings.musicKey === key) return;
  if (state.playing) pausePlayback();
  state.music.stopPreview();
  state.music.stopTimeline();
  state.project.settings.musicKey = key;
  markDirty();
  renderMusicList();
  syncMetaTexts();
  if ($('exportDialog').open) updateExportDialogTexts();
  try { await saveNow(); } catch (e) { report(e); }
}

async function previewMusic(key) {
  const track = getTrack(key);
  if (!track) return;
  if (state.playing) pausePlayback();
  try {
    const started = await state.music.previewTrack(track);
    updateMusicIndicators();
    clearTimeout(state.musicUiTimer);
    if (started) state.musicUiTimer = setTimeout(updateMusicIndicators, 9300);
  } catch (e) {
    updateMusicIndicators();
    report(e);
  }
}

function openSettings() {
  if (!state.project) return;
  pausePlayback();
  state.music.stopPreview();
  syncSettingsFields();
  renderMusicList();
  openDialog('settingsDialog');
  requestAnimationFrame(() => { const body = $('settingsDialog').querySelector('.sheet-body'); if (body) body.scrollTop = 0; });
}

async function selectTheme(theme) {
  if (!THEMES[theme] || state.project.settings.theme === theme) return;
  pausePlayback();
  state.project.settings.theme = theme;
  state.renderer.invalidate();
  markDirty();
  updateThemeButtons();
  syncMetaTexts();
  if (state.mode === 'write') renderWriter();
  if ($('settingsDialog').open) syncSettingsFields();
  try { await saveNow(); } catch (e) { report(e); }
  await refreshPreviewNow({ invalidate: false });
}

async function onCoverTextChange(setting, value) {
  state.project.settings[setting] = value;
  if (state.project.shots.length && state.project.settings.showCover) state.focusIndex = 0;
  markDirty();
  queuePreview(180);
  syncMetaTexts();
}

async function onEndingTextChange(value) {
  state.project.settings.ending = value;
  if (state.project.shots.length && state.project.settings.showEnd) state.focusIndex = state.project.shots.length + 1;
  markDirty();
  queuePreview(180);
  syncMetaTexts();
}

async function onShowCoverChange(checked) {
  pausePlayback();
  state.project.settings.showCover = checked;
  if (state.project.shots.length) state.focusIndex = checked ? 0 : 1;
  state.sel = [];
  state.renderer.invalidate();
  markDirty();
  renderAllViews();
  try { await saveNow(); } catch (e) { report(e); }
  await refreshPreviewNow({ invalidate: false });
}

async function onShowEndChange(checked) {
  pausePlayback();
  state.project.settings.showEnd = checked;
  if (state.project.shots.length) state.focusIndex = checked ? state.project.shots.length + 1 : Math.min(state.project.shots.length, Math.max(1, state.focusIndex));
  state.sel = [];
  state.renderer.invalidate();
  markDirty();
  renderAllViews();
  try { await saveNow(); } catch (e) { report(e); }
  await refreshPreviewNow({ invalidate: false });
}

async function onShowDatesChange(checked) {
  pausePlayback();
  state.project.settings.showDates = checked;
  if (state.project.shots.length && state.project.settings.showCover) state.focusIndex = 0;
  state.sel = [];
  state.renderer.invalidate();
  markDirty();
  renderAllViews();
  try { await saveNow(); } catch (e) { report(e); }
  await refreshPreviewNow({ invalidate: false });
}

async function onCoverSecondsChange(raw) {
  const v = clamp(Math.round((Number(raw) || 4.6) * 10) / 10, .8, 12);
  state.project.settings.coverSeconds = v;
  $('coverSecondsInput').value = String(v);
  if (state.project.shots.length && state.project.settings.showCover) state.focusIndex = 0;
  state.renderer.invalidate();
  markDirty();
  try { await saveNow(); } catch (e) { report(e); }
  await refreshPreviewNow({ invalidate: false });
}

async function onTransitionChange(raw) {
  if (raw === 'mixed') return;
  const v = Number(raw);
  if (!Number.isFinite(v)) return;
  pausePlayback();
  state.project.settings.transition = v;
  for (const shot of state.project.shots) delete shot.tr;
  state.renderer.invalidate();
  markDirty();
  syncSettingsFields();
  try { await saveNow(); } catch (e) { report(e); }
  await refreshPreviewNow({ invalidate: false });
}

async function onDateSettingChange(which, value) {
  pausePlayback();
  const st = state.project.settings;
  const previous = st[which];
  if (which === 'start') {
    if (value && st.end && value > st.end && !st.autoEnd) {
      $('startInput').value = previous; toast('开始日期不能晚于结束日期'); return;
    }
    st.start = value;
    st.autoStart = !value;
  } else {
    if (value && st.start && value < st.start && !st.autoStart) {
      $('endInput').value = previous; toast('结束日期不能早于开始日期'); return;
    }
    st.end = value;
    st.autoEnd = !value;
  }
  adjustAutoDates();
  if (st.start && st.end && st.start > st.end) {
    if (st.autoEnd) st.end = st.start; else st.start = st.end;
  }
  state.renderer.invalidate();
  markDirty();
  renderAllViews();
  syncSettingsFields();
  try { await saveNow(); } catch (e) { report(e); }
  await refreshPreviewNow({ invalidate: false });
}

async function onShotDateChange(i, value) {
  const shot = state.project?.shots[i];
  if (!shot) return;
  const di = dateInfo(state.project, shot, state.photos);
  const original = dateInfo(state.project, { ...shot, d2: undefined }, state.photos).iso;
  if (!value || value === original) delete shot.d2; else shot.d2 = value;
  adjustAutoDates();
  state.renderer.invalidate();
  markDirty();
  renderAllViews();
  if ($('settingsDialog').open) syncSettingsFields();
  try { await saveNow(); } catch (e) { report(e); }
  await refreshPreviewNow({ invalidate: false });
}

/* ------------------------------------------------------------------ */
/* 作品管理                                                            */
/* ------------------------------------------------------------------ */
function renderProjectList() {
  const cur = state.project?.id;
  const rows = state.projects.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map(p => {
    const active = p.id === cur;
    let when = '';
    try { when = new Date(p.updatedAt || p.createdAt || Date.now()).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }); } catch (_) { /* ignore */ }
    return `<button type="button" class="project-row${active ? ' current' : ''}" data-project="${esc(p.id)}">
      <span class="project-row-copy"><b>${esc(p.title || '未命名作品')}</b><small>${(p.shots || []).length} 个镜头${when ? ' · ' + when + ' 更新' : ''}</small></span>
      ${active ? '<span class="project-current">当前</span>' : '<span class="project-enter">打开 ›</span>'}
    </button>`;
  }).join('');
  $('projectList').innerHTML = rows || '<p class="muted">还没有作品</p>';
}

async function openProjectManager() {
  pausePlayback();
  state.music.stopPreview();
  try {
    state.projects = await dbListProjects();
    sortProjects();
    renderProjectList();
  } catch (e) { report(e); return; }
  openDialog('projectDialog');
  requestAnimationFrame(() => { const body = $('projectDialog').querySelector('.sheet-body'); if (body) body.scrollTop = 0; });
}

async function switchProject(id) {
  if (!id || id === state.project?.id) { closeDialog('projectDialog'); return; }
  closeDialog('projectDialog');
  try { await loadProject(id); } catch (e) { report(e); }
}

async function createNewProjectFlow() {
  const name = await askDialog({ title: '新建作品', message: '给这部新作品起个名字，之后可以随时重命名。', input: true, value: '我的日序', okText: '创建作品' });
  if (!name) return;
  const title = name.trim().slice(0, 50);
  if (!title) { toast('作品名不能为空'); return; }
  try {
    const p = blankProject(title);
    await dbPutProject(p);
    closeDialog('projectDialog');
    await loadProject(p.id);
    toast('新作品已创建，开始添加照片吧');
  } catch (e) { report(e); }
}

async function renameProjectFlow() {
  const current = state.project.title;
  const name = await askDialog({ title: '重命名作品', message: '作品名只用于管理作品和命名成片，不会印在封面或片尾上。', input: true, value: current, okText: '保存名称', maxLength: 50 });
  if (!name) return;
  const title = name.trim().slice(0, 50);
  if (!title || title === current) return;
  state.project.title = title;
  markDirty();
  syncMetaTexts();
  if ($('projectDialog').open) renderProjectList();
  try { await saveNow(); } catch (e) { report(e); }
  toast('作品已重命名');
}

async function deleteProjectFlow() {
  const p = state.project;
  if (!p) return;
  const ok = await confirmDialog('删除这部作品？', `「${p.title}」里的照片、批注、配乐选择和编辑记录会一起从本机删除，无法撤销。已经下载的成片和备份文件不受影响。`, '删除作品', true);
  if (!ok) return;
  closeDialog('projectDialog');
  pausePlayback();
  state.music.stopPreview();
  clearTimeout(state.saveTimer); state.saveTimer = 0;
  if (state.saving) { try { await state.saving; } catch (_) { /* ignore */ } }
  state.dirty = false;
  const id = p.id;
  try {
    state.renderer?.close();
    revokeThumbs();
    state.renderer = null;
    state.project = null;
    state.photos = new Map();
    await dbDeleteProject(id);
    let remaining = await dbListProjects();
    if (!remaining.length) {
      const fresh = blankProject('我的日序');
      await dbPutProject(fresh);
      remaining = [fresh];
    }
    remaining.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    state.projects = remaining;
    await loadProject(remaining[0].id, { skipFlush: true });
    toast('作品已删除');
  } catch (e) {
    report(e);
    if (!state.project) { try { await loadProject((await dbListProjects())[0].id, { skipFlush: true }); } catch (_) { /* ignore */ } }
  }
}

/* ------------------------------------------------------------------ */
/* 备份与恢复                                                          */
/* ------------------------------------------------------------------ */
function safeFilename(name) {
  return String(name || '作品').replace(/[\\/:*?"<>|\r\n]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 36) || '作品';
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ } }, 60000);
}

/**
 * 日序安卓离线安装包内置的原生桥：
 * WebView 不能直接下载页面生成的 Blob，所以把文件按 256KB 一块交给原生层，
 * 由原生层写入手机的「下载/日序」文件夹（系统相册/文件管理器可见），需要时再调起系统分享。
 */
async function nativeSaveBlob(blob, filename, { share = false } = {}) {
  const bridge = window.RixuAndroid;
  const id = bridge.beginSave(filename, blob.type || 'application/octet-stream');
  if (!id) throw new Error('无法在手机「下载」文件夹创建文件，请检查可用空间');
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const chunk = 256 * 1024;
    for (let offset = 0; offset < bytes.length; offset += chunk) {
      const part = bytes.subarray(offset, Math.min(bytes.length, offset + chunk));
      let binary = '';
      for (let i = 0; i < part.length; i += 0x8000) {
        binary += String.fromCharCode.apply(null, part.subarray(i, Math.min(part.length, i + 0x8000)));
      }
      if (!bridge.writeChunk(id, btoa(binary))) throw new Error('保存文件时写入失败，请检查手机可用空间');
      await tick();
    }
    const result = bridge.finishSave(id, !!share);
    if (!result) throw new Error('保存文件失败，请检查手机可用空间');
    return 'native';
  } catch (error) {
    try { bridge.cancelSave(id); } catch (_) { /* ignore */ }
    throw error;
  }
}

async function saveBlobSmart(blob, filename, { share = false } = {}) {
  if (window.RixuAndroid?.beginSave) return await nativeSaveBlob(blob, filename, { share });
  downloadBlob(blob, filename);
  return 'download';
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => {
      const s = String(fr.result || '');
      resolve(s.slice(s.indexOf(',') + 1));
    };
    fr.onerror = () => reject(fr.error || new Error('读取照片备份数据失败'));
    fr.readAsDataURL(blob);
  });
}

function base64ToBlob(base64, type) {
  const binary = atob(String(base64 || '').replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: type || 'application/octet-stream' });
}

async function backupCurrentProject() {
  closeDialog('menuDialog');
  if (!state.project) return;
  pausePlayback();
  try { await saveNow(); } catch (_) { /* 备份仍可继续，用当前内存里的状态 */ }
  showBusy({ title: '正在整理备份', status: '正在把照片和分镜打包，请稍候…' });
  try {
    await tick();
    const photos = [];
    let n = 0;
    for (const photo of state.photos.values()) {
      n++;
      updateBusy(0, 0, `正在打包照片 ${n} / ${state.photos.size}`);
      const { blob, thumbBlob, ...meta } = photo;
      photos.push({ ...meta, blobBase64: await blobToBase64(blob), thumbBase64: thumbBlob ? await blobToBase64(thumbBlob) : '' });
      await tick();
    }
    const payload = {
      format: BACKUP_FORMAT, version: 1, appVersion: APP_VERSION, exportedAt: new Date().toISOString(),
      project: JSON.parse(JSON.stringify(state.project)), photos,
    };
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const date = new Date();
    const stamp = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}_${pad2(date.getHours())}${pad2(date.getMinutes())}`;
    const name = `日序备份_${safeFilename(state.project.title)}_${stamp}.json`;
    const mode = await saveBlobSmart(blob, name, { share: false });
    hideBusy();
    toast(mode === 'native'
      ? `备份已保存到手机「下载/日序」（${formatBytes(blob.size)}）`
      : `备份已生成（${formatBytes(blob.size)}），请在「下载」中查看`, 4000);
  } catch (e) {
    hideBusy();
    await showMessage('备份没有完成', friendlyError(e, '生成备份失败，请确认手机还有足够的可用空间后再试。'));
  }
}

function remapShotIds(shot, remap) {
  const mapId = v => remap.get(v) || v;
  const copy = { ...shot };
  copy.n = Array.isArray(shot.n) ? shot.n.map(mapId) : mapId(shot.n);
  if (Array.isArray(shot.parts)) copy.parts = shot.parts.map(p => ({ ...p, n: mapId(p.n) }));
  if (!copy.id) copy.id = uid('s');
  return copy;
}

async function restoreBackupFile(file) {
  if (!file) return;
  closeDialog('menuDialog');
  let data;
  try {
    data = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
  } catch (_) {
    await showMessage('这个文件打不开', '它不是有效的 JSON 备份文件。请选择由日序手机版「备份当前作品」生成的 .json 文件。');
    return;
  }
  if (!data || data.format !== BACKUP_FORMAT || !data.project || !Array.isArray(data.photos) || !Array.isArray(data.project.shots)) {
    await showMessage('无法识别这份备份', '请选择由「日序 · 手机版」的「备份当前作品」生成的备份文件。桌面版的旧分镜 JSON 不包含照片，手机版暂不能直接用它恢复。');
    return;
  }
  const title = String(data.project.title || '恢复的作品');
  const ok = await confirmDialog('恢复成一部新作品？', `备份包含 ${data.photos.length} 张照片和 ${data.project.shots.length} 个镜头，标题为「${title}」。恢复会新建作品「${title}（恢复）」，不会覆盖现在的作品。`, '开始恢复');
  if (!ok) return;
  pausePlayback();
  closeDialog('projectDialog');
  try { await saveNow(); } catch (_) { /* ignore */ }
  showBusy({ title: '正在恢复备份', status: '正在写回照片和编辑内容…', max: Math.max(1, data.photos.length), value: 0 });
  try {
    const newPid = uid('p');
    const remap = new Map();
    const newPhotos = [];
    for (let k = 0; k < data.photos.length; k++) {
      const src = data.photos[k];
      if (!src || typeof src.id !== 'string' || typeof src.blobBase64 !== 'string') throw new Error('备份里的照片数据不完整');
      if (remap.has(src.id)) throw new Error('备份里的照片编号有重复');
      const newId = uid('ph');
      remap.set(src.id, newId);
      const blob = base64ToBlob(src.blobBase64, src.type || 'image/jpeg');
      const thumbBlob = src.thumbBase64 ? base64ToBlob(src.thumbBase64, src.type || 'image/jpeg') : blob;
      newPhotos.push({
        id: newId, projectId: newPid, name: String(src.name || '照片'), type: 'image/jpeg', size: blob.size,
        addedAt: Number(src.addedAt) || Date.now(), lastModified: Number(src.lastModified) || Date.now(),
        width: Number(src.width) || 0, height: Number(src.height) || 0, hash: String(src.hash || newId),
        date: String(src.date || ''), dateKnown: !!src.dateKnown, dateSource: String(src.dateSource || 'modified'),
        blob, thumbBlob, version: 1,
      });
      updateBusy(k + 1, data.photos.length, `正在恢复照片 ${k + 1} / ${data.photos.length}`);
      if (k % 4 === 0) await tick();
    }
    await dbPutPhotos(newPhotos);
    const p = structuredClone(data.project);
    p.id = newPid;
    p.title = `${title}（恢复）`.slice(0, 60);
    p.createdAt = Date.now(); p.updatedAt = Date.now();
    p.settings = { ...defaultSettings(), ...(p.settings || {}) };
    if (p.settings.coverId) p.settings.coverId = remap.get(p.settings.coverId) || p.settings.coverId;
    p.shots = data.project.shots.map(s => remapShotIds(s, remap));
    delete p.revision;
    await dbPutProject(p);
    hideBusy();
    await loadProject(newPid, { skipFlush: true });
    toast(`已恢复「${p.title}」`, 3600);
  } catch (e) {
    hideBusy();
    console.error(e);
    await showMessage('恢复没有完成', friendlyError(e, '备份文件可能有缺损，或手机可用空间不足。'));
  }
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch (_) { /* fallback */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); return ok;
  } catch (_) { return false; }
}

/* ------------------------------------------------------------------ */
/* 导出视频                                                            */
/* ------------------------------------------------------------------ */
function getExportQuality() {
  return document.querySelector('input[name="exportQuality"]:checked')?.value === '1080p' ? '1080p' : '720p';
}

function isExportBusy() {
  return state.export.phase === 'preparing' || state.export.phase === 'recording';
}

function setExportPhase(phase) {
  state.export.phase = phase;
  $('exportSetup').hidden = phase !== 'idle';
  $('exportProgress').hidden = !(phase === 'preparing' || phase === 'recording');
  $('exportResult').hidden = phase !== 'done';
  $('exportError').hidden = phase !== 'error';
  if (phase === 'preparing') {
    $('exportProgressTitle').textContent = '正在准备画面…';
    $('exportProgressBar').value = 0;
    $('exportProgressText').textContent = '正在排好每一页，请保持页面在前台';
    $('cancelExportBtn').disabled = false;
    $('cancelExportBtn').textContent = '取消导出';
  } else if (phase === 'recording') {
    $('exportProgressTitle').textContent = '正在合成视频…';
    $('exportProgressText').textContent = '马上开始实时合成，请保持屏幕亮着';
    $('cancelExportBtn').disabled = false;
    $('cancelExportBtn').textContent = '取消导出';
  }
}

function setExportProgress(fraction, text, title = '') {
  const pct = Math.round(clamp(fraction, 0, 1) * 100);
  $('exportProgressBar').value = pct;
  if (text !== undefined) $('exportProgressText').textContent = text;
  if (title) $('exportProgressTitle').textContent = title;
}

function updateStartExportButtonLabel() {
  const btn = $('startExportBtn');
  if (!btn) return;
  const q = getExportQuality();
  if (state.export.warmKey === q) btn.textContent = '开始导出';
  else if (state.export.warmPromise) btn.textContent = `正在准备画面 ${Math.max(0, Math.round(state.export.warmPercent * 100))}%…`;
  else btn.textContent = '开始导出';
}

function updateExportDialogTexts() {
  if (!state.project) return;
  const st = state.project.settings;
  const track = getTrack();
  const q = getExportQuality();
  const size = qualitySize(q);
  const total = totalDuration(state.project);
  $('exportSummaryTitle').textContent = state.project.title || '未命名作品';
  $('exportSummaryMeta').textContent = `${THEMES[st.theme] || '手写日记'} · ${fmtTime(total)} · 16∶9 横屏 · 目标 30 帧/秒`;
  $('exportMusicNote').innerHTML = track
    ? `<b>配乐 · ${esc(track.title)}</b><span>${esc(track.artist)} · CC BY 4.0。导出会随片长循环并在首尾淡入淡出。</span>`
    : '<b>本次为静音视频</b><span>想加音乐，可到「影片设置 → 配乐」选择内置曲目。</span>';
  $('exportMusicNote').classList.toggle('has-music', !!track);
  const mime = pickRecorderMime(!!track);
  if (!recorderSupported()) {
    $('exportFormatNote').textContent = '这个浏览器不能在本机录制视频。请更新浏览器，或换用较新的 Chrome、Edge、Safari 再试。';
  } else if (!mime) {
    $('exportFormatNote').textContent = track
      ? '这个浏览器不支持带配乐的录制。请先在「影片设置 → 配乐」里选择「静音」，再回来导出。'
      : '这个浏览器没有可用的录像格式。请换用较新的 Chrome、Edge 或 Safari 再试。';
  } else {
    $('exportFormatNote').textContent = `本机将导出 ${formatInfo(mime).label} 视频（${size.width} × ${size.height}）。实际格式由浏览器决定，较新的浏览器会优先使用 MP4。`;
  }
  $('startExportBtn').disabled = !mime;
  $('exportSummaryMeta').title = `成片时长 ${fmtTime(total)}`;
  updateStartExportButtonLabel();
}

function cleanupExportResult() {
  const ex = state.export;
  const video = $('exportVideo');
  try { video.pause(); } catch (_) { /* ignore */ }
  video.removeAttribute('src');
  try { video.load(); } catch (_) { /* ignore */ }
  if (ex.resultUrl) { try { URL.revokeObjectURL(ex.resultUrl); } catch (_) { /* ignore */ } }
  ex.resultUrl = '';
  ex.resultBlob = null;
  ex.shareFile = null;
  ex.resultInfo = null;
  ex.fileName = '';
  $('exportResultMeta').textContent = '';
  $('exportCredit').hidden = true;
  $('exportCredit').textContent = '';
  $('downloadVideoBtn').removeAttribute('href');
}

/**
 * 提前把当前画质下的每一页静帧排好版并缓存。
 * 打开导出窗口时调用一次，等用户点「开始导出」通常就已经准备好了。
 */
function startWarmupForSelection() {
  if (!state.project || !state.renderer) return;
  const quality = getExportQuality();
  if (state.export.warmKey === quality && !state.export.warmPromise) { updateStartExportButtonLabel(); return; }
  state.export.warmController?.abort();
  state.renderer.setCacheLimit(6);
  state.renderer.invalidate();
  state.export.warmKey = '';
  state.export.warmPercent = 0;
  const controller = new AbortController();
  state.export.warmController = controller;
  const width = qualitySize(quality).width;
  const promise = warmUpVideo(state.renderer, width, {
    signal: controller.signal,
    onProgress: p => {
      if (state.export.warmController === controller) { state.export.warmPercent = p; updateStartExportButtonLabel(); }
    },
  }).then(() => {
    if (state.export.warmController === controller) {
      state.export.warmKey = quality;
      state.export.warmPromise = null;
      state.export.warmController = null;
    }
  }).catch(error => {
    if (state.export.warmController === controller) {
      state.export.warmPromise = null;
      state.export.warmController = null;
      state.export.warmKey = '';
      if (error?.name !== 'AbortError') console.warn('预热导出画面失败，点开始导出时会重试', error);
    }
  }).finally(() => {
    updateStartExportButtonLabel();
  });
  state.export.warmPromise = promise;
  updateStartExportButtonLabel();
}

function makeVideoFilename(title, quality, extension) {
  return `日序_${safeFilename(title || '未命名')}_${quality}.${extension}`;
}

function exportErrorText(error) {
  if (!error) return '未知错误，请重试。';
  if (error.name === 'QuotaExceededError') return '手机存储空间不足，视频没能保存。请先释放一些空间，或选择「便携 720p」再试。';
  if (error.name === 'NotSupportedError') return '这个浏览器不支持当前选择的视频录制格式。请选择「静音」再试，或换用较新的 Chrome / Edge / Safari。';
  if (/后台/.test(error.message || '')) return '导出时页面切到了其他应用，录制已停止。请回到日序，重新点「开始导出」，并在录制完成前不要锁屏或切换应用。';
  if (/配乐|音轨|AudioContext/i.test(error.message || '')) return `${error.message}。也可以到「影片设置 → 配乐」选「静音」后再导出。`;
  return error.message || '导出失败，请重试。';
}

async function openExportDialog() {
  if (!state.project?.shots.length) { toast('请先添加照片，再来导出'); return; }
  pausePlayback();
  state.music.stopPreview();
  try { await saveNow(); } catch (_) { /* 导出仍使用当前内存里的内容 */ }
  cleanupExportResult();
  state.export.phase = 'idle';
  state.export.warmKey = ''; state.export.warmPromise = null; state.export.warmPercent = 0;
  state.export.warmController?.abort(); state.export.warmController = null;
  setExportPhase('idle');
  updateExportDialogTexts();
  openDialog('exportDialog');
  const body = $('exportDialog').querySelector('.sheet-body'); if (body) body.scrollTop = 0;
  startWarmupForSelection();
}

async function startExportFlow() {
  if (!state.project || isExportBusy()) return;
  const quality = getExportQuality();
  const size = qualitySize(quality);
  const track = getTrack();
  const includeAudio = !!track;
  if (!recorderSupported()) { showExportError(new Error('这个浏览器不能在本机合成视频。请更新 Chrome、Edge 或 Safari，或换一部较新的手机再试。')); return; }
  if (!pickRecorderMime(includeAudio)) {
    showExportError(new Error(includeAudio ? '当前浏览器不支持把配乐写入视频。请在设置里选择「静音」后再导出。' : '当前浏览器没有可用的视频录制格式，请更新浏览器后重试。'));
    return;
  }
  const controller = new AbortController();
  state.export.controller = controller;
  setExportPhase('preparing');
  let wakeLock = null;
  const total = totalDuration(state.project);
  try {
    if (navigator.wakeLock?.request) {
      try { wakeLock = await navigator.wakeLock.request('screen'); state.export.wakeLock = wakeLock; } catch (_) { wakeLock = null; }
    }
    // 配乐的 AudioContext 要在这次点击的调用链里恢复，之后的系统分享/合成才不会被自动播放策略拦截。
    if (includeAudio) await state.music.ensureGraph();
    if (controller.signal.aborted) throw Object.assign(new Error('已取消导出'), { name: 'AbortError' });

    if (state.export.warmKey !== quality) {
      if (!state.export.warmPromise) startWarmupForSelection();
      if (state.export.warmPromise) await state.export.warmPromise;
    }
    if (controller.signal.aborted) throw Object.assign(new Error('已取消导出'), { name: 'AbortError' });
    if (state.export.warmKey !== quality) {
      await warmUpVideo(state.renderer, size.width, {
        signal: controller.signal,
        onProgress: p => setExportProgress(p * .8, `正在排版画面 ${Math.round(p * 100)}%`),
      });
      state.export.warmKey = quality;
    }
    if (controller.signal.aborted) throw Object.assign(new Error('已取消导出'), { name: 'AbortError' });
    setExportPhase('recording');
    setExportProgress(.02, '正在启动录像…', '正在合成视频…');
    const result = await recordVideo({
      renderer: state.renderer, width: size.width, height: size.height, includeAudio,
      startAudio: async () => includeAudio ? await state.music.startExport(track, total) : null,
      onTick: (t, d) => { if (includeAudio) state.music.tickExport(t, d); },
      stopAudio: () => { if (includeAudio) state.music.stopExport(); },
      onProgress: (frac, elapsed) => {
        const remaining = Math.max(0, total - elapsed);
        setExportProgress(frac, `已合成 ${Math.min(99, Math.round(frac * 100))}% · 约剩 ${fmtTime(remaining)}`, '正在合成视频…');
      },
      signal: controller.signal,
    });
    if (controller.signal.aborted) throw Object.assign(new Error('已取消导出'), { name: 'AbortError' });
    state.export.resultBlob = result.blob;
    state.export.resultInfo = result;
    state.export.resultUrl = URL.createObjectURL(result.blob);
    state.export.fileName = makeVideoFilename(state.project.title, quality, result.extension);
    state.export.shareFile = new File([result.blob], state.export.fileName, { type: result.mime });
    const video = $('exportVideo');
    video.src = state.export.resultUrl;
    video.load();
    $('downloadVideoBtn').href = state.export.resultUrl;
    $('downloadVideoBtn').download = state.export.fileName;
    $('exportResultMeta').textContent = `${result.label} · ${result.width} × ${result.height} · ${fmtTime(result.duration)} · ${formatBytes(result.blob.size)}`;
    $('exportCredit').hidden = !includeAudio;
    $('exportCredit').textContent = includeAudio
      ? `配乐：${track.title} — ${track.artist}（CC BY 4.0）。公开发布成片时请保留署名：${track.title} — ${track.artist} · ${track.source} · ${track.licenseURL}`
      : '';
    setExportPhase('done');
    toast('成片已生成，可预览或存储到手机', 3600);
  } catch (error) {
    try { state.music.stopExport(); } catch (_) { /* ignore */ }
    if (error?.name === 'AbortError' || controller.signal.aborted) {
      state.export.phase = 'idle';
      setExportPhase('idle');
      updateExportDialogTexts();
      toast('已取消导出');
    } else {
      console.error('export failed', error);
      showExportError(error);
    }
  } finally {
    if (state.export.controller === controller) state.export.controller = null;
    if (wakeLock) { try { await wakeLock.release(); } catch (_) { /* ignore */ } }
    state.export.wakeLock = null;
  }
}

function showExportError(error) {
  cleanupExportResult();
  $('exportErrorText').textContent = exportErrorText(error);
  state.export.phase = 'error';
  setExportPhase('error');
}

function resetExportToIdle() {
  cleanupExportResult();
  setExportPhase('idle');
  updateExportDialogTexts();
  if (state.export.warmKey !== getExportQuality()) startWarmupForSelection();
}

function onExportDialogClosed() {
  if (isExportBusy()) state.export.controller?.abort();
  state.export.warmController?.abort();
  state.export.warmController = null;
  state.export.warmPromise = null;
  state.export.warmKey = '';
  cleanupExportResult();
  state.export.phase = 'idle';
  setExportPhase('idle');
  if (state.renderer) {
    state.renderer.setCacheLimit(6);
    state.renderer.invalidate();
  }
  if (state.project) refreshPreviewNow({ invalidate: false }).catch(console.error);
}

function abortExport() {
  if (!isExportBusy()) return;
  state.export.controller?.abort();
  try { state.music.stopExport(); } catch (_) { /* ignore */ }
  $('cancelExportBtn').disabled = true;
  $('cancelExportBtn').textContent = '正在取消…';
}

async function shareExportedVideo() {
  const file = state.export.shareFile;
  if (!file) return;
  if (window.RixuAndroid?.beginSave && state.export.resultBlob) {
    try {
      await saveBlobSmart(state.export.resultBlob, state.export.fileName, { share: true });
      toast('成片已保存到「下载/日序」，并已打开分享菜单', 3600);
    } catch (error) { report(error); }
    return;
  }
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] }) && navigator.share) {
      await navigator.share({ files: [file], title: state.project.title, text: `${state.project.title} · 日序短片` });
      toast('已打开系统分享菜单');
      return;
    }
  } catch (error) {
    if (error?.name === 'AbortError') return;
    console.warn('share failed, fallback to download', error);
  }
  $('downloadVideoBtn').click();
  toast('这个浏览器不支持直接分享文件，已开始下载成片', 3600);
}

/* ------------------------------------------------------------------ */
/* 更多、安装与关于                                                    */
/* ------------------------------------------------------------------ */
function isStandaloneMode() {
  return !!navigator.standalone || /RixuAndroid\//.test(navigator.userAgent) || window.matchMedia?.('(display-mode: standalone)').matches;
}

function updateInstallEntry() {
  if (isStandaloneMode()) {
    $('installBtnTitle').textContent = '已作为手机应用运行';
    $('installBtnNote').textContent = '可离线打开，无需再次安装';
  } else if (state.installPrompt) {
    $('installBtnTitle').textContent = '安装到手机桌面';
    $('installBtnNote').textContent = '点一下并按提示确认，以后可以全屏离线打开';
  } else if (/iPhone|iPad|iPod/i.test(navigator.userAgent)) {
    $('installBtnTitle').textContent = '添加到手机主屏幕';
    $('installBtnNote').textContent = 'Safari：点底部「分享」→「添加到主屏幕」';
  } else {
    $('installBtnTitle').textContent = '添加到手机主屏幕';
    $('installBtnNote').textContent = '浏览器菜单 →「安装应用」或「添加到主屏幕」';
  }
}

function setupInstallPrompt() {
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    state.installPrompt = event;
    updateInstallEntry();
  });
  window.addEventListener('appinstalled', () => {
    state.installPrompt = null;
    updateInstallEntry();
    toast('已安装到手机桌面');
  });
  try { window.matchMedia?.('(display-mode: standalone)').addEventListener?.('change', updateInstallEntry); } catch (_) { /* ignore */ }
  updateInstallEntry();
}

async function handleInstallClick() {
  if (state.installPrompt) {
    const prompt = state.installPrompt;
    state.installPrompt = null;
    closeDialog('menuDialog');
    try {
      await prompt.prompt();
      const choice = await prompt.userChoice;
      if (choice?.outcome === 'accepted') toast('已添加到手机桌面');
      else updateInstallEntry();
    } catch (e) { report(e); updateInstallEntry(); }
    return;
  }
  closeDialog('menuDialog');
  if (isStandaloneMode()) {
    await showMessage('已经像应用一样运行', /RixuAndroid\//.test(navigator.userAgent)
      ? '你正在使用日序的安卓离线安装包。照片与作品保存在本机，不需要联网。换手机或清除应用数据前，请在「更多 → 备份当前作品」保存备份。'
      : '日序已经安装到桌面，可以像普通应用一样全屏打开。断网后也能继续编辑和导出；照片只保存在这台设备上。');
    return;
  }
  const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const message = isIOS
    ? '在 Safari 中打开本页，点底部的「分享」按钮，再选「添加到主屏幕」。\n\n添加后，从桌面上的日序图标打开，就能像普通应用一样全屏使用。通过 HTTPS 地址打开一次后，还可以离线使用。\n\n提示：安卓手机可以直接安装随附的日序离线安装包，不必经过这一步。'
    : '在 Chrome 或 Edge 中打开本页，点右上角菜单，选择「安装应用」或「添加到主屏幕」。\n\n添加后可以像普通应用一样从桌面打开，并离线使用。\n\n提示：如果只是通过电脑的局域网地址访问，手机可能无法启用离线缓存；正式使用请部署到 HTTPS 网址，或安装随附的安卓离线安装包。';
  await showMessage('把日序放到手机桌面', message);
}

async function showAbout() {
  closeDialog('menuDialog');
  let usageLine = '';
  try {
    const est = await storageEstimate();
    if (est?.usage) usageLine = `\n本应用当前约占用 ${formatBytes(est.usage)}${est.quota ? ' / 可用 ' + formatBytes(est.quota) : ''}。`;
  } catch (_) { /* ignore */ }
  const message = [
    `日序 · Rixu 手机版 ${APP_VERSION}（桌面版 1.2.3 的手机离线改版）`,
    '照片、批注和作品只保存在这台设备的浏览器存储里，不会上传到云端，也不需要登录。',
    usageLine,
    '编辑与预览可完全离线。视频在本机实时合成：较新的浏览器会导出 MP4，其他浏览器会导出 WebM（同样是 16∶9 横屏，按 30 帧/秒的节奏合成，实际帧率随设备性能浮动，支持 720p 或 1080p）。',
    '全屏预览：点预览区右上角的放大按钮，或分镜卡片上的「全屏」。左右滑动换页；双指或双击放大，拖动画布查看细节；点左上角退出。照片大图里同样可以左右滑动、双指或双击放大。',
    '外观：在「更多 → 外观」里选择「跟随系统 / 白天 / 黑夜」，默认跟随系统。外观只改变界面配色，不影响视频模板和导出。',
    '支持 JPG、PNG、WebP、GIF、AVIF 和浏览器可解码的 HEIC/HEIF；浏览器无法解码的 HEIC 请先转为 JPG。',
    '小提示：清除浏览器网站数据、卸载浏览器或更换手机前，请先在「更多 → 备份当前作品」保存备份。',
    '内置配乐来自 Josh Woodward（joshwoodward.com），按 CC BY 4.0（creativecommons.org/licenses/by/4.0/）使用；详见设置里的配乐署名。',
  ].filter(Boolean).join('\n\n');
  await showMessage('关于日序 · 手机版', message);
}

/* ------------------------------------------------------------------ */
/* 事件绑定                                                            */
/* ------------------------------------------------------------------ */
async function handleDurClick(event) {
  const target = event.target.closest('button');
  if (!target) return;
  if (target.matches('[data-write-preview]')) {
    await previewFromControl(+target.dataset.writePreview);
    return;
  }
  if (target.matches('[data-action="add"]')) { openLibrary('add'); return; }
  if (target.dataset.allDur !== undefined) {
    const v = parseFloat(target.dataset.allDur);
    const ok = await confirmDialog('统一全部停留时间', `把全部 ${state.project.shots.length} 个镜头的停留时间都设为 ${v.toFixed(1)} 秒吗？已拼图的页面也使用这个时长。`, '统一设置');
    if (!ok) return;
    for (const s of state.project.shots) s.d = v;
    await persistAndRender();
    toast(`全部镜头已设为 ${v.toFixed(1)} 秒`);
    return;
  }
  if (target.hasAttribute('data-apply-rhythm')) {
    if (!state.rhythm?.length) { toast('没有找到手账节奏数据'); return; }
    const ok = await confirmDialog('套用「手账节奏」？', '会按桌面版的节奏循环覆盖封面停留、各页时长和转场。照片、批注和配乐保持不变。', '套用节奏');
    if (!ok) return;
    const r = state.rhythm;
    state.project.settings.coverSeconds = Math.round((r[0][0] / FPS) * 10) / 10;
    state.project.shots.forEach((s, i) => {
      const row = r[1 + (i % (r.length - 1))];
      s.d = row[0] / FPS;
      s.tr = row[1] / FPS;
    });
    await persistAndRender();
    toast('已套用手账节奏');
    return;
  }
  if (target.dataset.durPlus !== undefined) {
    const i = +target.dataset.durPlus;
    setShotDuration(i, durOf(state.project.shots[i]) + .2);
    return;
  }
  if (target.dataset.durMinus !== undefined) {
    const i = +target.dataset.durMinus;
    setShotDuration(i, durOf(state.project.shots[i]) - .2);
    return;
  }
  if (target.dataset.durReset !== undefined) {
    const i = +target.dataset.durReset;
    await onShotDateChange(i, '');
    return;
  }
}

function handleDurInput(event) {
  const t = event.target;
  if (t.matches('input[data-dur-range]')) {
    setShotDuration(+t.dataset.durRange, +t.value);
  } else if (t.matches('input[data-dur-num]')) {
    setShotDuration(+t.dataset.durNum, +t.value);
  }
}

function handleDurChange(event) {
  const t = event.target;
  if (t.matches('input[data-dur-num]')) {
    setShotDuration(+t.dataset.durNum, +t.value, { preview: true, save: true });
  } else if (t.matches('input[data-dur-date]')) {
    onShotDateChange(+t.dataset.durDate, t.value).catch(report);
  }
}

async function previewFromControl(index) {
  pausePlayback();
  state.focusIndex = index + 1;
  await refreshPreviewNow({ invalidate: false });
  setImmersive(true);
}

function toggleFullscreen() {
  setImmersive(!viewer.immersive);
}

function bindEvents() {
  $('projectBtn').addEventListener('click', () => { openProjectManager().catch(report); });
  $('menuBtn').addEventListener('click', () => { updateInstallEntry(); openDialog('menuDialog'); });
  $('exportBtn').addEventListener('click', () => { openExportDialog().catch(report); });
  $('emptyAddBtn').addEventListener('click', () => openLibrary('add'));
  $('settingsBtn').addEventListener('click', openSettings);
  $('fullscreenBtn').addEventListener('click', toggleFullscreen);
  $('immersiveExitBtn').addEventListener('click', () => setImmersive(false));
  const stageVp = $('stageViewport');
  stageVp.addEventListener('pointerdown', onStagePointerDown);
  stageVp.addEventListener('pointermove', onStagePointerMove);
  stageVp.addEventListener('pointerup', onStagePointerEnd);
  stageVp.addEventListener('pointercancel', onStagePointerEnd);
  stageVp.addEventListener('wheel', onStageWheel, { passive: false });
  const photoWrap = $('photoCanvasWrap');
  photoWrap.addEventListener('pointerdown', onPhotoPointerDown);
  photoWrap.addEventListener('pointermove', onPhotoPointerMove);
  photoWrap.addEventListener('pointerup', onPhotoPointerEnd);
  photoWrap.addEventListener('pointercancel', onPhotoPointerEnd);
  photoWrap.addEventListener('wheel', onPhotoWheel, { passive: false });
  window.addEventListener('pointerup', event => { onStagePointerEnd(event); onPhotoPointerEnd(event); });
  window.addEventListener('pointercancel', event => { onStagePointerEnd(event); onPhotoPointerEnd(event); });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && viewer.immersive) {
      event.preventDefault();
      setImmersive(false);
      return;
    }
    if (!viewer.immersive || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowLeft') { event.preventDefault(); stepPage(-1); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); stepPage(1); }
  });
  window.addEventListener('resize', () => {
    if (!viewer.immersive) return;
    clampStagePan();
    applyStageTransform(false);
  });
  $('prevBtn').addEventListener('click', () => stepPage(-1));
  $('nextBtn').addEventListener('click', () => stepPage(1));
  $('playBtn').addEventListener('click', () => { togglePlayback().catch(report); });
  $('seekRange').addEventListener('input', onSeekInput);
  $('themeSeg').addEventListener('click', event => {
    const btn = event.target.closest('[data-theme]');
    if (btn) selectTheme(btn.dataset.theme).catch(report);
  });
  $$('.mode-tabs [data-mode]').forEach(btn => btn.addEventListener('click', () => setMode(btn.dataset.mode)));

  // 分镜点击：整张卡片可选，右下角看排版，底部批注进入写字。
  $('storyboard').addEventListener('click', event => {
    const action = event.target.closest('[data-action]');
    if (action) {
      const type = action.dataset.action;
      if (type === 'add') { openLibrary('add'); return; }
      const i = +action.dataset.i;
      if (!Number.isInteger(i)) return;
      if (type === 'toggle') toggleSelection(i);
      else if (type === 'preview') previewFromControl(i).catch(report);
      else if (type === 'write') openWriterAt(i);
      return;
    }
    const card = event.target.closest('.shot-card');
    if (card) toggleSelection(+card.dataset.card);
  });

  // 写字板
  $('writerList').addEventListener('click', event => {
    const target = event.target.closest('[data-write-preview]');
    if (target) previewFromControl(+target.dataset.writePreview).catch(report);
    else if (event.target.closest('[data-action="add"]')) openLibrary('add');
  });
  $('writerList').addEventListener('input', event => {
    const t = event.target;
    if (t.matches('textarea[data-cap]')) {
      const i = +t.dataset.cap;
      const s = state.project?.shots[i];
      if (!s) return;
      s.c = t.value;
      autoGrow(t);
      const count = t.closest('.write-card')?.querySelector('.char-count');
      if (count) count.textContent = `${t.value.length}/240`;
      state.focusIndex = i + 1;
      markDirty();
      queuePreview(180);
    } else if (t.matches('input[data-focus]')) {
      const i = +t.dataset.focus;
      const s = state.project?.shots[i];
      if (!s) return;
      s.focus = +t.value;
      const readout = t.closest('.focus-control')?.querySelector('.focus-readout');
      if (readout) readout.textContent = `${Math.round((+t.value) * 100)}%`;
      state.focusIndex = i + 1;
      markDirty();
      queuePreview(120);
    }
  });
  $('writerList').addEventListener('change', event => {
    const t = event.target;
    if (t.matches('select[data-style]')) {
      const i = +t.dataset.style;
      const s = state.project?.shots[i];
      if (!s) return;
      s.style = t.value === 'full' ? 'full' : 'auto';
      if (s.style === 'full' && !Number.isFinite(+s.focus)) s.focus = .46;
      const fc = t.closest('.write-card')?.querySelector('.focus-control');
      if (fc) fc.hidden = !(s.style === 'full' && s.t === 's');
      state.focusIndex = i + 1;
      markDirty(); queuePreview(0); saveNow().catch(report);
    } else if (t.matches('select[data-icon]')) {
      const i = +t.dataset.icon;
      const s = state.project?.shots[i];
      if (!s) return;
      s.icon = t.value;
      state.focusIndex = i + 1;
      markDirty(); queuePreview(0); saveNow().catch(report);
    }
  });

  // 节奏
  $('durView').addEventListener('click', event => { handleDurClick(event).catch(report); });
  $('durView').addEventListener('input', handleDurInput);
  $('durView').addEventListener('change', handleDurChange);

  // 底部选择栏
  $('clearSelectionBtn').addEventListener('click', clearSelection);
  $('selLeftBtn').addEventListener('click', () => { moveSelection(-1).catch(report); });
  $('selRightBtn').addEventListener('click', () => { moveSelection(1).catch(report); });
  $('selMergeBtn').addEventListener('click', openMergeDialog);
  $('selSplitBtn').addEventListener('click', () => { splitSelected().catch(report); });
  $('selMoreBtn').addEventListener('click', () => openDialog('moreDialog'));
  $('mergeOptions').addEventListener('click', event => {
    const btn = event.target.closest('.merge-option');
    if (btn && !btn.disabled) mergeSelected(btn.dataset.layout).catch(report);
  });
  $('moreDialog').addEventListener('click', event => {
    const btn = event.target.closest('[data-more]');
    if (!btn) return;
    const type = btn.dataset.more;
    closeDialog('moreDialog');
    if (type === 'first') moveSelection(0, 'start').catch(report);
    else if (type === 'last') moveSelection(0, 'end').catch(report);
    else if (type === 'cover') setSelectionCover().catch(report);
    else if (type === 'durDown') nudgeSelectedDuration(-.2).catch(report);
    else if (type === 'durUp') nudgeSelectedDuration(.2).catch(report);
    else if (type === 'delete') deleteSelected().catch(report);
  });

  // 影片设置
  $('coverTitleInput').addEventListener('input', e => { onCoverTextChange('coverTitle', e.target.value).catch(report); });
  $('subtitleInput').addEventListener('input', e => { onCoverTextChange('subtitle', e.target.value).catch(report); });
  $('endingInput').addEventListener('input', e => { onEndingTextChange(e.target.value).catch(report); });
  $('showCoverInput').addEventListener('change', e => { onShowCoverChange(e.target.checked).catch(e => { report(e); syncSettingsFields(); }); });
  $('showEndInput').addEventListener('change', e => { onShowEndChange(e.target.checked).catch(e => { report(e); syncSettingsFields(); }); });
  $('showDatesInput').addEventListener('change', e => { onShowDatesChange(e.target.checked).catch(e => { report(e); syncSettingsFields(); }); });
  $('coverSecondsInput').addEventListener('change', e => { onCoverSecondsChange(e.target.value).catch(report); });
  $('transitionInput').addEventListener('change', e => { onTransitionChange(e.target.value).catch(report); });
  $('startInput').addEventListener('change', e => { onDateSettingChange('start', e.target.value).catch(report); });
  $('endInput').addEventListener('change', e => { onDateSettingChange('end', e.target.value).catch(report); });
  $('musicList').addEventListener('change', event => {
    const radio = event.target.closest('input[name="musicChoice"]');
    if (radio) selectMusic(radio.value).catch(report);
  });
  $('musicList').addEventListener('click', event => {
    const play = event.target.closest('[data-music-play]');
    if (play) previewMusic(play.dataset.musicPlay).catch(report);
  });
  $('copyCreditsBtn').addEventListener('click', async () => {
    const ok = await copyText(state.credits);
    toast(ok ? '配乐署名已复制' : '复制失败，请长按上方文字手动复制');
  });

  // 作品管理
  $('projectList').addEventListener('click', event => {
    const row = event.target.closest('[data-project]');
    if (row) switchProject(row.dataset.project).catch(report);
  });
  $('newProjectBtn').addEventListener('click', () => { createNewProjectFlow().catch(report); });
  $('renameProjectBtn').addEventListener('click', () => { renameProjectFlow().catch(report); });
  $('deleteProjectBtn').addEventListener('click', () => { deleteProjectFlow().catch(report); });

  // 照片库与大图
  $('pickPhotosBtn').addEventListener('click', () => pickFromPhone('photos'));
  $('captureBtn').addEventListener('click', () => pickFromPhone('camera'));
  $('libraryEmptyAdd').addEventListener('click', () => pickFromPhone('photos'));
  $('libraryFilters').addEventListener('click', event => {
    const btn = event.target.closest('[data-filter]');
    if (!btn) return;
    state.library.filter = btn.dataset.filter;
    state.library.selected.clear();
    renderLibrary();
  });
  $('libraryGrid').addEventListener('click', event => {
    const zoom = event.target.closest('[data-zoom]');
    if (zoom) { openPhotoZoom(zoom.dataset.zoom); return; }
    const asset = event.target.closest('[data-asset]');
    if (asset) toggleLibrarySelection(asset.dataset.asset);
  });
  $('libraryClearBtn').addEventListener('click', () => {
    state.library.selected.clear();
    renderLibrary();
  });
  $('libraryUseBtn').addEventListener('click', () => { applyLibrarySelection().catch(report); });
  $('photoCloseBtn').addEventListener('click', closePhotoZoom);
  $('photoUseBtn').addEventListener('click', () => {
    if (state.zoom.id) toggleLibrarySelection(state.zoom.id);
  });
  $('photoPrevBtn').addEventListener('click', () => stepPhotoZoom(-1));
  $('photoNextBtn').addEventListener('click', () => stepPhotoZoom(1));
  $('photoDialog').addEventListener('close', () => {
    viewer.photoPointers.clear();
    viewer.photoGesture = null;
    viewer.photoLastTap = 0;
    viewer.photoDragX = 0;
    clearTimeout(viewer.photoSnapTimer);
    resetPhotoView(false);
    $('photoLarge').removeAttribute('src');
    if (state.zoom.url) { try { URL.revokeObjectURL(state.zoom.url); } catch (_) { /* ignore */ } }
    state.zoom.url = ''; state.zoom.id = null;
  });
  $('libraryDialog').addEventListener('close', () => {
    state.library.selected.clear();
    state.library.visible = [];
  });
  $('settingsDialog').addEventListener('close', () => {
    clearTimeout(state.musicUiTimer);
    state.music?.stopPreview();
    updateMusicIndicators();
  });
  for (const key of ['photoInput', 'cameraInput']) {
    $(key).addEventListener('change', event => {
      const files = [...event.target.files];
      event.target.value = '';
      if (files.length) handleImportFiles(files).catch(report);
    });
  }

  // 更多 / 备份 / 安装 / 关于
  $('backupBtn').addEventListener('click', () => { backupCurrentProject().catch(report); });
  $('restoreBtn').addEventListener('click', () => {
    closeDialog('menuDialog');
    $('backupInput').value = '';
    $('backupInput').click();
  });
  $('backupInput').addEventListener('change', event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (file) restoreBackupFile(file).catch(report);
  });
  $('installBtn').addEventListener('click', () => { handleInstallClick().catch(report); });
  $('aboutBtn').addEventListener('click', () => { showAbout().catch(report); });

  // 导出
  $$('input[name="exportQuality"]').forEach(r => r.addEventListener('change', () => {
    if (isExportBusy()) return;
    updateExportDialogTexts();
    startWarmupForSelection();
  }));
  $('startExportBtn').addEventListener('click', () => { startExportFlow().catch(error => { console.error(error); report(error); }); });
  $('cancelExportBtn').addEventListener('click', abortExport);
  $('exportAgainBtn').addEventListener('click', resetExportToIdle);
  $('exportRetryBtn').addEventListener('click', resetExportToIdle);
  $('shareVideoBtn').addEventListener('click', () => { shareExportedVideo().catch(report); });
  $('downloadVideoBtn').addEventListener('click', async event => {
    if (!window.RixuAndroid?.beginSave || !state.export.resultBlob) return;
    event.preventDefault();
    try {
      await saveBlobSmart(state.export.resultBlob, state.export.fileName, { share: false });
      toast('视频已保存到手机「下载/日序」文件夹', 3600);
    } catch (error) { report(error); }
  });
  $('exportCloseBtn').addEventListener('click', () => {
    if (isExportBusy()) { toast('视频正在合成中，请先点「取消导出」再关闭'); return; }
    closeDialog('exportDialog');
  });
  $('exportDialog').addEventListener('cancel', event => {
    if (isExportBusy()) { event.preventDefault(); toast('视频正在合成中，请先点「取消导出」'); }
  });
  $('exportDialog').addEventListener('close', () => { onExportDialogClosed(); });

  // 通用弹窗
  for (const btn of $$('[data-close]')) btn.addEventListener('click', () => closeDialog(btn.dataset.close));
  for (const d of $$('dialog.sheet, dialog.photo-dialog')) {
    d.addEventListener('click', event => {
      if (event.target !== d) return;
      if (d.id === 'exportDialog' && isExportBusy()) return;
      d.close();
    });
  }
  $('promptForm').addEventListener('submit', event => {
    event.preventDefault();
    const ok = $('promptOkBtn');
    if (ok.dataset.mode === 'input') {
      const inp = $('promptInput');
      const value = inp.value.trim();
      if (!value) { inp.focus(); return; }
      finishPrompt(value.slice(0, inp.maxLength || 50));
    } else finishPrompt(true);
  });
  $('promptCancelBtn').addEventListener('click', () => finishPrompt(null));
  $('promptDialog').addEventListener('cancel', event => { event.preventDefault(); finishPrompt(null); });
  $('promptDialog').addEventListener('close', () => { if (promptResolve) finishPrompt(null); });
  $('busyDialog').addEventListener('cancel', event => event.preventDefault());
  $('busyCancelBtn').addEventListener('click', () => {
    if (state.busyActive) {
      state.importCancelled = true;
      $('busyCancelBtn').disabled = true;
      $('busyCancelBtn').textContent = '正在停止…';
    }
  });

  // 离开或切到后台时尽量把修改落盘
  window.addEventListener('beforeunload', event => {
    if (state.dirty || state.saving || isExportBusy()) { event.preventDefault(); event.returnValue = ''; }
  });
  window.addEventListener('pagehide', () => { if (state.dirty) saveNow().catch(() => {}); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (state.playing) pausePlayback();
      if (state.dirty) saveNow().catch(report);
    }
  });
  window.addEventListener('unhandledrejection', event => { report(event.reason); });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (/RixuAndroid\//.test(navigator.userAgent)) return; // 安卓安装包内的资源本身就在 APK 里，无需也不应再注册 SW
  if (!/^https?:$/.test(location.protocol)) return;
  navigator.serviceWorker.register('sw.js', { scope: './' }).catch(error => {
    console.warn('离线缓存未启用（不影响编辑，HTTPS 或本机地址下可用）', error);
  });
}

/* 供安卓安装包的原生「返回」键调用：先关弹窗 / 回到分镜 / 回到顶部，都没有时才退出应用。 */
window.__rixuBack = () => {
  if (viewer.immersive) { setImmersive(false); return true; }
  const open = [...document.querySelectorAll('dialog[open]')].reverse();
  if (open.length) {
    const dlg = open[0];
    if (dlg.id === 'exportDialog') {
      if (isExportBusy()) { toast('视频正在合成中，请先点「取消导出」'); return true; }
      closeDialog('exportDialog');
      return true;
    }
    if (dlg.id === 'busyDialog') {
      if (state.importCancelled === false) {
        state.importCancelled = true;
        $('busyCancelBtn').disabled = true;
        $('busyCancelBtn').textContent = '正在停止…';
      }
      return true;
    }
    if (dlg.id === 'promptDialog') { finishPrompt(null); return true; }
    dlg.close();
    return true;
  }
  if (state.mode !== 'grid') { setMode('grid'); return true; }
  if (window.scrollY > 20) { window.scrollTo({ top: 0, behavior: 'smooth' }); return true; }
  return false;
};
window.__rixuFlush = () => state.dirty ? saveNow().catch(() => {}) : Promise.resolve();

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */
async function init() {
  setupAppearance();
  state.music = new MusicEngine($('audioEngine'));
  bindEvents();
  try {
    const getText = async path => {
      const res = await fetch(new URL(path, document.baseURI));
      if (!res.ok) throw new Error(`资源读取失败：${path}（${res.status}）`);
      return res;
    };
    const [catalogRes, rhythmRes, creditsRes] = await Promise.all([
      getText('catalog.json'), getText('rhythm.json'), getText('CREDITS.txt'),
    ]);
    state.musicCatalog = await catalogRes.json();
    state.rhythm = await rhythmRes.json();
    state.credits = await creditsRes.text();
    $('creditsText').textContent = state.credits;
    await openDB();
    let projects = await dbListProjects();
    if (!projects.length) {
      const first = blankProject('我的日序');
      await dbPutProject(first);
      projects = [first];
    }
    state.projects = projects;
    sortProjects();
    const wanted = new URLSearchParams(location.search).get('id') || (() => { try { return localStorage.getItem('rixu:lastProject') || ''; } catch (_) { return ''; } })();
    const chosen = state.projects.find(p => p.id === wanted) || state.projects[0];
    await loadProject(chosen.id, { initial: true, skipFlush: true });
    state.booted = true;
    $('bootScreen').classList.add('hide');
    setTimeout(() => { $('bootScreen')?.remove(); }, 500);
    requestPersistentStorage().catch(() => {});
    registerServiceWorker();
    setupInstallPrompt();
  } catch (error) {
    console.error('Rixu mobile boot failed', error);
    $('bootText').textContent = '打开失败：' + friendlyError(error, '无法启动日序，请刷新页面后重试');
    $('bootScreen').classList.add('error');
  }
}

init().catch(error => {
  console.error(error);
  const boot = $('bootScreen');
  if (boot) { $('bootText').textContent = '打开失败：' + friendlyError(error); boot.classList.add('error'); }
});
