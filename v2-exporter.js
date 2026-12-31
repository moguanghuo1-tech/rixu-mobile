/*
 * 在本机按分镜时间逐帧合成 AVC / AAC；没有对应硬件或 WebCodecs 时使用原生录制。
 * 不读取用户本机路径，不需要远程转码服务。
 */
import { buildSequence, FPS } from './v2-renderer.js';
import { musicLevel } from './v2-music.js';

const AAC = { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000, aac: { format: 'aac' } };

function codecAPI(audio) {
  return typeof VideoEncoder === 'function' && typeof VideoFrame === 'function'
    && (!audio || (typeof AudioEncoder === 'function' && typeof AudioData === 'function'
      && typeof OfflineAudioContext === 'function'));
}

function streamAPI() {
  return typeof MediaRecorder === 'function' && typeof HTMLCanvasElement !== 'undefined'
    && typeof HTMLCanvasElement.prototype.captureStream === 'function';
}

export function recorderSupported() { return codecAPI(false) || streamAPI(); }

function streamFormats(audio) {
  if (!streamAPI()) return [];
  const mp4 = audio ? ',mp4a.40.2' : '';
  const webm = audio ? ',opus' : '';
  return [
    ...['avc1.42E028', 'avc1.4d4028', 'avc1'].map(c => 'video/mp4;codecs=' + c + mp4),
    'video/mp4', 'video/webm;codecs=vp9' + webm, 'video/webm;codecs=vp8' + webm, 'video/webm',
  ].filter(mime => {
    try { return MediaRecorder.isTypeSupported(mime); } catch { return false; }
  });
}

/** 同步界面提示。具体编码能力要等到选定分辨率、开始导出时再检测。 */
export function pickRecorderMime(includeAudio = false) {
  return codecAPI(includeAudio) ? 'video/mp4' : streamFormats(includeAudio)[0] || '';
}

export function formatInfo(mime) {
  return String(mime || '').toLowerCase().includes('mp4')
    ? { extension: 'mp4', label: 'MP4', mime }
    : { extension: 'webm', label: 'WebM', mime };
}

export function qualitySize(quality) {
  return quality === '1080p' ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
}

function cancelled() {
  const err = new Error('已取消导出');
  err.name = 'AbortError';
  return err;
}

function check(signal) {
  if (signal?.aborted) throw cancelled();
  if (document.hidden) throw new Error('导出时页面切到了后台。请保持页面在前台后再重新导出。');
}

function bounded(task, signal, timeout = 15000, message = '合成超时，请重试或改用 720p') {
  return new Promise((resolve, reject) => {
    const abort = () => done(reject, cancelled());
    const timer = setTimeout(() => done(reject, new Error(message)), timeout);
    function done(fn, value) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      fn(value);
    }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    Promise.resolve(task).then(v => done(resolve, v), e => done(reject, e));
  });
}

/** 只提前准备前几张。100 张 1080p 画布若全部常驻会占用约 800 MB。 */
export async function warmUpVideo(renderer, width, { onProgress, signal } = {}) {
  const seq = buildSequence(renderer.project);
  if (!seq.length) throw new Error('还没有可导出的画面，请先添加照片');
  const previousLimit = renderer.cacheLimit;
  const count = Math.min(seq.length, width >= 1920 ? 3 : 5);
  renderer.setCacheLimit(Math.max(3, count));
  try {
    for (let k = 0; k < count; k++) {
      check(signal);
      await bounded(renderer.getStill(seq[k].i, width), signal);
      check(signal);
      onProgress?.((k + 1) / count);
    }
  } catch (e) {
    if (!signal?.aborted) renderer.setCacheLimit(previousLimit);
    throw e;
  }
  return { previousLimit, pageCount: seq.length };
}

export function releaseExportCache(renderer) {
  renderer.setCacheLimit(6);
  renderer.invalidate();
}

// MP4 写入器只接受固定帧率、按显示顺序编码的 AVC，以及可选的 AAC-LC 双声道。
// 每条轨道的媒体数据连续排放，索引置于文件前部。超过 32 位偏移的文件不在支持范围内。
const zeros = n => new Uint8Array(n);
const u16 = n => Uint8Array.of(n >>> 8, n);
const u32 = n => Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n);
const ascii = s => Uint8Array.from(s, c => c.charCodeAt(0));
function join(...parts) {
  const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let p = 0;
  for (const part of parts) { bytes.set(part, p); p += part.length; }
  return bytes;
}
function table(values) {
  const buf = zeros(values.length * 4);
  const view = new DataView(buf.buffer);
  values.forEach((n, i) => view.setUint32(i * 4, n));
  return buf;
}
function box(name, ...parts) {
  const body = join(...parts);
  return join(u32(8 + body.length), ascii(name), body);
}
const full = (name, flags, ...parts) => box(name, u32(flags), ...parts);
const matrix = table([65536, 0, 0, 0, 65536, 0, 0, 0, 0x40000000]);
const movieRate = 90000;

function videoEntry(track) {
  return box('avc1', zeros(6), u16(1), zeros(16), u16(track.width), u16(track.height),
    u32(72 << 16), u32(72 << 16), zeros(4), u16(1), zeros(32), u16(24), u16(65535),
    box('avcC', track.config));
}

function audioEntry(track) {
  const desc = (type, ...parts) => {
    const bytes = join(...parts);
    if (bytes.length > 127) throw new Error('AAC 配置超出支持范围');
    return join(Uint8Array.of(type, bytes.length), bytes);
  };
  const decoder = desc(4, Uint8Array.of(0x40, 0x15, 0, 0, 0),
    u32(AAC.bitrate), u32(AAC.bitrate), desc(5, track.config));
  const es = desc(3, u16(2), zeros(1), decoder, desc(6, Uint8Array.of(2)));
  return box('mp4a', zeros(6), u16(1), zeros(8), u16(2), u16(16),
    zeros(4), u32(AAC.sampleRate * 65536), full('esds', 0, es));
}

function makeTrack(track, offset, movieDuration) {
  const video = !!track.width;
  const list = track.sizes;
  const duration = video ? movieDuration : list.length * 1024;
  const tkhd = full('tkhd', 7, zeros(8), u32(video ? 1 : 2), zeros(4), u32(movieDuration),
    zeros(12), u16(video ? 0 : 256), zeros(2), matrix, u32((track.width || 0) << 16), u32((track.height || 0) << 16));
  const mdhd = full('mdhd', 0, zeros(8), u32(video ? movieRate : AAC.sampleRate), u32(duration), u16(0x55c4), zeros(2));
  const hdlr = full('hdlr', 0, zeros(4), ascii(video ? 'vide' : 'soun'), zeros(12), ascii(video ? 'Video\0' : 'Sound\0'));
  const header = video ? full('vmhd', 1, zeros(8)) : full('smhd', 0, zeros(4));
  const dinf = box('dinf', full('dref', 0, u32(1), full('url ', 1)));
  const stbl = box('stbl',
    full('stsd', 0, u32(1), video ? videoEntry(track) : audioEntry(track)),
    full('stts', 0, u32(1), u32(list.length), u32(video ? movieRate / FPS : 1024)),
    video ? full('stss', 0, u32(track.keys.length), table(track.keys)) : zeros(0),
    full('stsc', 0, u32(1), u32(1), u32(list.length), u32(1)),
    full('stsz', 0, u32(0), u32(list.length), table(list)),
    full('stco', 0, u32(1), u32(offset)));
  const trim = video ? zeros(0) : box('edts', full('elst', 0,
    u32(1), u32(movieDuration), u32(track.priming), u32(65536)));
  return box('trak', tkhd, trim, box('mdia', mdhd, hdlr, box('minf', header, dinf, stbl)));
}

function makeMp4(video, audio) {
  const duration = Math.round(video.sizes.length * movieRate / FPS);
  const ftyp = box('ftyp', ascii('isom'), u32(512), ascii('isomiso2avc1mp41'));
  const mvhd = full('mvhd', 0, zeros(8), u32(movieRate), u32(duration), u32(65536), u16(256),
    zeros(10), matrix, zeros(24), u32(audio ? 3 : 2));
  const moov = off => box('moov', mvhd, makeTrack(video, off, duration),
    audio ? makeTrack(audio, off + video.data.size, duration) : zeros(0));
  const offset = ftyp.length + moov(0).length + 8;
  const bytes = video.data.size + (audio?.data.size || 0);
  if (offset + bytes >= 2 ** 32 || duration >= 2 ** 32) throw new Error('片长超出本机导出上限，请分段制作');
  return new Blob([ftyp, moov(offset), u32(bytes + 8), ascii('mdat'), video.data, audio?.data || zeros(0)],
    { type: 'video/mp4' });
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const micros = (n, rate = FPS) => Math.round(n * 1000000 / rate);

// 及时关闭原始帧，限制编码队列长度。按小块转为 Blob，避免把所有编码数据再复制一遍。
async function encode(Encoder, config, count, makeFrame, signal, progress) {
  const video = !!config.width;
  const track = { width: config.width, height: config.height, keys: [], sizes: [], config: null, priming: 0 };
  const parts = [];
  const pending = [];
  let error;
  const encoder = new Encoder({
    error(e) { error = e; },
    output(chunk, meta) {
      if (error) return;
      try {
        const desc = meta?.decoderConfig?.description;
        if (desc) {
          const bytes = new Uint8Array(desc);
          if (track.config && (track.config.length !== bytes.length || track.config.some((v,i) => v !== bytes[i]))) {
            throw new Error('编码参数在合成期间发生变化');
          }
          track.config = bytes.slice();
        }
        const n = track.sizes.length;
        if (video) {
          if (Math.abs(chunk.timestamp - micros(n)) > 1000) throw new Error('设备没有按顺序输出视频帧');
          if (chunk.type === 'key') track.keys.push(n + 1);
        } else if (!n) {
          track.priming = Math.max(0, Math.round(-chunk.timestamp * config.sampleRate / 1e6));
        }
        const bytes = zeros(chunk.byteLength);
        chunk.copyTo(bytes);
        track.sizes.push(bytes.length);
        pending.push(bytes);
        if (pending.length >= 90) { parts.push(new Blob(pending)); pending.length = 0; }
      } catch (e) { error = e; }
    },
  });
  try {
    encoder.configure(config);
    for (let i = 0; i < count; i++) {
      check(signal);
      const queuedAt = performance.now();
      while (!error && encoder.encodeQueueSize >= (video ? 4 : 24)) {
        check(signal);
        if (performance.now() - queuedAt > 8000) throw new Error('编码器响应超时');
        await tick();
      }
      if (error) throw error;
      const frame = await makeFrame(i);
      try {
        check(signal);
        if (video) encoder.encode(frame, { keyFrame: i % (2 * FPS) === 0 });
        else encoder.encode(frame);
      } finally { frame.close(); }
      if (i % (video ? 4 : 40) === 0) {
        progress((i + 1) / count);
        await tick();
      }
    }
    await bounded(encoder.flush(), signal);
    check(signal);
    if (error) throw error;
    if (!track.config?.length || (video && (track.config[0] !== 1 || track.keys[0] !== 1 || track.sizes.length !== count))
        || (!video && track.sizes.length < count)) throw new Error('编码数据不完整');
    track.data = new Blob([...parts, ...pending]);
    return track;
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
}

async function encodeMusic(opts, duration) {
  const { signal } = opts;
  const key = opts.renderer.project.settings?.musicKey;
  if (!/^[a-f0-9]{32}\.mp3$/.test(key || '')) throw new Error('未选定内置歌曲');
  let track = opts.track;
  if (track?.key !== key) {
    const tracks = await bounded(fetch('./catalog.json', { signal }).then(r => r.json()), signal);
    track = tracks.find(t => t.key === key);
  }
  if (!track) throw new Error('没有找到所选配乐');
  const bytes = await bounded(fetch('./' + key, { signal }).then(r => r.arrayBuffer()), signal);
  check(signal);
  const rate = AAC.sampleRate;
  const ctx = new OfflineAudioContext(2, 1, rate);
  const song = await bounded(ctx.decodeAudioData(bytes), signal, 25000);
  if (song.sampleRate !== rate || !song.length) throw new Error('配乐无法解码');
  const left = song.getChannelData(0);
  const right = song.numberOfChannels > 1 ? song.getChannelData(1) : left;
  const start = Math.round(Math.min(Math.max(0, Number(track.cue) || 0), Math.max(0, song.duration - .1)) * rate);
  const samples = Math.round(duration * rate);
  const block = 1024;
  return encode(AudioEncoder, AAC, Math.ceil(samples / block), i => {
    const pcm = new Float32Array(block * 2);
    const at = i * block;
    for (let j = 0; j < block && at + j < samples; j++) {
      const sample = (at + j + start) % song.length;
      const gain = musicLevel((at + j) / rate, duration);
      pcm[j] = left[sample] * gain;
      pcm[j + block] = right[sample] * gain;
    }
    return new AudioData({ format: 'f32-planar', sampleRate: rate, numberOfChannels: 2, numberOfFrames: block,
      timestamp: micros(at, rate), data: pcm });
  }, signal, p => opts.onProgress?.(.08 * p, 0));
}

async function drawFrame(opts, ctx, time) {
  const row = await bounded(opts.renderer.drawAtTime(ctx, time, opts.width), opts.signal, 20000, '照片处理超时，请检查素材或改用 720p');
  if (row === null) throw new Error('画面发生变化，请重新导出');
}

async function encodeMp4(opts, ctx, duration) {
  const { width, height, signal, includeAudio } = opts;
  const config = {
    codec: width >= 1920 ? 'avc1.42E028' : 'avc1.42E01F',
    width, height, bitrate: width >= 1920 ? 9000000 : 5000000, framerate: FPS,
    avc: { format: 'avc' }, latencyMode: 'quality',
  };
  if (!(await bounded(VideoEncoder.isConfigSupported(config), signal, 3000)).supported) return null;
  if (includeAudio && !(await bounded(AudioEncoder.isConfigSupported(AAC), signal, 3000)).supported) return null;
  const audio = includeAudio ? await encodeMusic(opts, duration) : null;
  const offset = includeAudio ? .08 : 0;
  const count = Math.round(duration * FPS);
  const video = await encode(VideoEncoder, config, count, async i => {
    await drawFrame(opts, ctx, i / FPS);
    return new VideoFrame(ctx.canvas, { timestamp: micros(i), duration: micros(i + 1) - micros(i) });
  }, signal, p => opts.onProgress?.(offset + (.98 - offset) * p, p * duration));
  return makeMp4(video, audio);
}

function nextTick() {
  return new Promise(resolve => {
    let raf, timer;
    const done = () => { clearTimeout(timer); cancelAnimationFrame(raf); resolve(); };
    raf = requestAnimationFrame(done);
    timer = setTimeout(done, 50);
  });
}

// 兼容路径。先确认录像器能启动，途中错误、后台切换或取消都不能返回残缺的视频。
async function recordStream(opts, ctx, duration) {
  const { includeAudio, width, signal, startAudio, stopAudio } = opts;
  const formats = streamFormats(includeAudio);
  if (!formats.length) throw new Error(includeAudio
    ? '设备不支持带配乐的导出，请先选择静音再试'
    : '设备不支持视频导出，请更新浏览器或更换设备');
  await drawFrame(opts, ctx, 0);
  check(signal);
  const stream = ctx.canvas.captureStream(FPS);
  const chunks = [];
  let recorder, error, stopped, finish;
  const end = new Promise(resolve => { finish = resolve; });
  try {
    if (includeAudio) {
      const audio = await bounded(startAudio?.(duration), signal, 18000, '配乐加载超时，请重试');
      if (!audio || audio.readyState === 'ended') throw new Error('无法写入配乐，请先选择静音再试');
      stream.addTrack(audio);
    }
    check(signal);
    for (const mimeType of formats) {
      try {
        const params = { mimeType, videoBitsPerSecond: width >= 1920 ? 9000000 : 5000000 };
        if (includeAudio) params.audioBitsPerSecond = 128000;
        const candidate = new MediaRecorder(stream, params);
        candidate.ondataavailable = e => { if (e.data?.size) chunks.push(e.data); };
        candidate.onerror = e => { error = e.error || new Error('录制时出错，请重试'); };
        candidate.onstop = () => { stopped = true; finish(); };
        candidate.start(400);
        recorder = candidate;
        break;
      } catch (e) {
        if (mimeType === formats[formats.length - 1]) throw e;
      }
    }
    const startedAt = performance.now();
    let last = -1;
    for (;;) {
      check(signal);
      if (error) throw error;
      if (stopped || recorder.state === 'inactive') throw new Error('录制提前结束，请改用 720p 重试');
      const elapsed = (performance.now() - startedAt) / 1000;
      const frame = Math.floor(elapsed * FPS);
      if (frame !== last) {
        last = frame;
        const t = Math.min(elapsed, duration);
        await drawFrame(opts, ctx, t);
        opts.onTick?.(t, duration);
        opts.onProgress?.(Math.min(.99, t / duration), t);
      }
      if (elapsed >= duration) break;
      await nextTick();
    }
    recorder.stop();
    await bounded(end, signal, 8000, '视频收尾超时，请改用 720p 重试');
    check(signal);
    if (error) throw error;
    if (!chunks.length) throw new Error('没有录到视频，请重新导出');
    const mime = formatInfo(chunks[0].type || recorder.mimeType || formats[0]).extension;
    return new Blob(chunks, { type: 'video/' + mime });
  } finally {
    if (recorder) {
      recorder.onstop = recorder.onerror = recorder.ondataavailable = null;
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* already stopped */ }
    }
    // 音频轨道由 MusicEngine 持有，后续导出仍要复用，不能在这里停止它。
    try { if (includeAudio) stopAudio?.(); } catch { /* best effort */ }
    for (const track of stream.getVideoTracks()) track.stop();
  }
}

export async function recordVideo(opts) {
  const { width, height = Math.round(width * 9 / 16), includeAudio = false, signal, renderer } = opts;
  check(signal);
  const seq = buildSequence(renderer.project);
  if (!seq.length) throw new Error('还没有可导出的画面，请先添加照片');
  const duration = seq[seq.length - 1].end;
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('无法创建视频画布，请释放内存后重试');
  let blob;
  try {
    if (codecAPI(includeAudio)) {
      try {
        blob = await encodeMp4({ ...opts, height }, ctx, duration);
      } catch (e) {
        check(signal);
        if (!streamFormats(includeAudio).length) throw e;
        console.warn('当前设备不能逐帧编码此视频，切换为实时录制', e?.name);
      }
    }
    check(signal);
    const method = blob ? 'webcodecs' : 'mediarecorder';
    if (!blob) blob = await recordStream(opts, ctx, duration);
    check(signal);
    if (!blob.size) throw new Error('视频为空，请重试');
    opts.onProgress?.(1, duration);
    return { blob, ...formatInfo(blob.type), width, height, duration, hasAudio: includeAudio, method };
  } finally {
    canvas.width = canvas.height = 0;
  }
}
