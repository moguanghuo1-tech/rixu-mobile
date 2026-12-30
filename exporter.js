/*
 * 手机本地合成视频。
 * 原理：Canvas 实时绘制每一帧 + MediaRecorder 录制 Canvas 流（可选内置配乐的 Web Audio 音轨）。
 * 不依赖服务器、ffmpeg.wasm 或外部转码，所以完全离线，也不需要下载很大的 WASM 包。
 */
import { buildSequence, FPS } from './renderer.js';

const MP4_AUDIO = [
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4;codecs=avc1.4d401f,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4',
];
const MP4_VIDEO = [
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4;codecs=avc1.4d401f',
  'video/mp4;codecs=avc1',
  'video/mp4',
];
const WEBM_AUDIO = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
const WEBM_VIDEO = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];

export function recorderSupported() {
  return typeof MediaRecorder !== 'undefined' && typeof HTMLCanvasElement !== 'undefined'
    && typeof HTMLCanvasElement.prototype.captureStream === 'function';
}

/** 选一个本机浏览器真正支持的录制格式，优先 MP4，其次 WebM。 */
export function pickRecorderMime(includeAudio = false) {
  if (!recorderSupported()) return '';
  const list = includeAudio ? [...MP4_AUDIO, ...WEBM_AUDIO] : [...MP4_VIDEO, ...WEBM_VIDEO];
  for (const mime of list) {
    try { if (MediaRecorder.isTypeSupported(mime)) return mime; } catch (_) { /* ignore */ }
  }
  return '';
}

export function formatInfo(mime) {
  const lower = String(mime || '').toLowerCase();
  if (lower.includes('mp4')) return { extension: 'mp4', label: 'MP4', mime };
  return { extension: 'webm', label: 'WebM', mime };
}

export function qualitySize(quality) {
  return quality === '1080p' ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
}

function cancelled() {
  const err = new Error('已取消导出');
  err.name = 'AbortError';
  return err;
}

/**
 * 在真正开始录像之前，把每一页的静帧都排好版并放进缓存。
 * 这样录像时只需要按时间混合已有画面，不会在中间突然卡住去解码新照片。
 */
export async function warmUpVideo(renderer, width, { onProgress, signal } = {}) {
  const seq = buildSequence(renderer.project);
  if (!seq.length) throw new Error('还没有可导出的画面，请先添加照片');
  const previousLimit = renderer.cacheLimit;
  renderer.setCacheLimit(Math.max(12, seq.length + 2));
  try {
    for (let k = 0; k < seq.length; k++) {
      if (signal?.aborted) throw cancelled();
      await renderer.getStill(seq[k].i, width);
      if (signal?.aborted) throw cancelled();
      onProgress?.((k + 1) / seq.length);
    }
  } catch (e) {
    renderer.setCacheLimit(previousLimit);
    throw e;
  }
  return { previousLimit, pageCount: seq.length };
}

export function releaseExportCache(renderer) {
  renderer.setCacheLimit(6);
  renderer.invalidate();
}

function nextTick(fn) {
  return new Promise(resolve => {
    let done = false;
    const go = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(go) : 0;
    const timer = setTimeout(() => { if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf); go(); }, 45);
  });
}

/**
 * 开始录制。调用前应已用 warmUpVideo 预热同尺寸的静帧。
 * @param {object} opts.startAudio async () => MediaStreamTrack | null
 * @param {object} opts.onTick (timelineSeconds, totalDuration) => void
 * @param {object} opts.stopAudio () => void
 */
export async function recordVideo({
  renderer, width, height = Math.round(width * 9 / 16), includeAudio = false,
  startAudio, onTick, stopAudio, onProgress, signal,
}) {
  if (!recorderSupported()) {
    throw new Error('这个浏览器不能在本机合成视频。请更新 Chrome / Edge / Safari，或换一部较新的手机再试。');
  }
  const seq = buildSequence(renderer.project);
  if (!seq.length) throw new Error('还没有可导出的画面，请先添加照片');
  const duration = seq[seq.length - 1].end;
  const mime = pickRecorderMime(includeAudio);
  if (!mime) {
    throw new Error(includeAudio
      ? '这个浏览器不能录制带配乐的视频，请先在设置里选「静音」后再导出。'
      : '这个浏览器不支持可用的视频录制格式，请换用较新的 Chrome、Edge 或 Safari。');
  }

  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('无法创建视频画布，请关闭其他占用内存的页面后重试');
  ctx.fillStyle = '#0e0f11';
  ctx.fillRect(0, 0, width, height);
  await renderer.drawAtTime(ctx, 0, width);

  /** @type {MediaStream | null} */
  let stream = null;
  let audioTrack = null;
  let recorder = null;
  let startError = null;
  try {
    stream = canvas.captureStream(FPS);
    if (includeAudio) {
      if (!startAudio) throw new Error('没有可用的配乐引擎');
      audioTrack = await startAudio(duration);
      if (!audioTrack) throw new Error('这个浏览器不能把配乐写入视频，请先在设置里选「静音」再导出');
      stream.addTrack(audioTrack);
    }
  } catch (e) {
    startError = e;
  }
  if (startError) {
    try { if (stream) for (const tr of stream.getVideoTracks()) tr.stop(); } catch (_) { /* ignore */ }
    try { stopAudio?.(); } catch (_) { /* ignore */ }
    throw startError;
  }

  let stoppedResolve;
  const stoppedPromise = new Promise(resolve => { stoppedResolve = resolve; });
  let recorderError = null;
  const chunks = [];
  let failed = null;
  let aborted = false;
  let framesDrawn = 0;
  let loopStartedAt = 0;

  try {
    const options = { mimeType: mime, videoBitsPerSecond: width >= 1920 ? 9_000_000 : 5_000_000 };
    if (includeAudio) options.audioBitsPerSecond = 128_000;
    recorder = new MediaRecorder(stream, options);
    recorder.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
    recorder.onerror = e => { recorderError = e?.error || new Error('录制视频时出错，请重试'); };
    recorder.onstop = () => stoppedResolve();
    recorder.start(400);
    const startedAt = performance.now();
    loopStartedAt = startedAt;
    for (;;) {
      if (signal?.aborted) { aborted = true; break; }
      if (document.hidden) throw new Error('导出时页面切到了后台。请回到日序，保持页面在前台后再重新导出。');
      const elapsed = (performance.now() - startedAt) / 1000;
      const t = Math.min(elapsed, duration);
      await renderer.drawAtTime(ctx, t, width);
      framesDrawn++;
      onTick?.(t, duration);
      onProgress?.(Math.min(1, elapsed / duration), elapsed);
      if (elapsed >= duration + .16) break;
      await nextTick();
    }
  } catch (e) {
    failed = e;
  } finally {
    try {
      if (recorder && recorder.state !== 'inactive') recorder.stop();
    } catch (e) { if (!failed) failed = e; }
    if (recorder) {
      await Promise.race([stoppedPromise, new Promise(resolve => setTimeout(resolve, 6000))]);
    }
    try { stopAudio?.(); } catch (_) { /* ignore */ }
    try { for (const tr of stream.getVideoTracks()) tr.stop(); } catch (_) { /* ignore */ }
  }

  if (aborted) throw cancelled();
  if (failed) throw failed;
  if (recorderError) throw recorderError;
  if (!chunks.length) throw new Error('没有录到视频数据，请返回重试。请确认使用的是较新的 Chrome、Edge 或 Safari。');
  const blob = new Blob(chunks, { type: mime });
  if (!blob.size) throw new Error('录到的视频是空的，请返回重试');
  console.info(`[Rixu export] drawn=${framesDrawn} elapsed=${Math.round(performance.now() - loopStartedAt)}ms output=${width}x${height} ${formatInfo(mime).label}`);
  return { blob, mime, ...formatInfo(mime), width, height, duration, hasAudio: !!includeAudio };
}
