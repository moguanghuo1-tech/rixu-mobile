/*
 * 内置配乐引擎。
 * - 预览：HTMLAudioElement 的声音经 Web Audio 增益节点淡入淡出。
 * - 导出：同一个增益节点同时接到 MediaStreamDestination，把声音实时写入录像。
 * 配乐来自程序原本携带的 CC BY 4.0 曲库（Josh Woodward），文件完全离线。
 */
const MUSIC_BASE = '';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export function musicLevel(t, total) {
  if (!total || t < 0) return 0;
  const fadeIn = Math.min(.4, total / 5);
  const fadeOut = Math.min(2, total / 3);
  const a = clamp(t / fadeIn, 0, 1);
  const b = clamp((total - t) / fadeOut, 0, 1);
  return Math.pow(10, -1.6 / 20) * Math.min(a, b);
}

export class MusicEngine {
  constructor(audio) {
    this.audio = audio;
    this.ctx = null;
    this.source = null;
    this.gain = null;
    this.captureDest = null;
    this.currentKey = '';
    this.previewing = null;
    this.previewTimer = 0;
    this.previewFadeTimer = 0;
    this.timelineActive = false;
    this._loading = null;
    this._loadingKey = '';
    this._loadingPromise = null;
  }

  async ensureGraph() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('这个浏览器不支持将配乐写入视频，请关闭配乐后再导出');
      this.ctx = new AC();
      this.source = this.ctx.createMediaElementSource(this.audio);
      this.gain = this.ctx.createGain();
      this.gain.gain.value = 0;
      this.source.connect(this.gain);
      this.gain.connect(this.ctx.destination);
      try {
        this.captureDest = this.ctx.createMediaStreamDestination();
        this.gain.connect(this.captureDest);
      } catch (_) {
        this.captureDest = null;
      }
    }
    if (this.ctx.state !== 'running') {
      try { await this.ctx.resume(); } catch (_) { /* 由后续 play 的报错来提示 */ }
    }
    return true;
  }

  async loadTrack(track) {
    if (!track?.key) return;
    if (this._loadingPromise && this._loadingKey === track.key) return this._loadingPromise;
    if (this.currentKey === track.key && this.audio.readyState >= 1) return;
    this._loadingKey = track.key;
    this._loadingPromise = new Promise((resolve, reject) => {
      const audio = this.audio;
      audio.pause();
      audio.loop = true;
      const url = new URL(MUSIC_BASE + track.key, document.baseURI).href;
      let settled = false;
      const done = ok => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        audio.removeEventListener('loadedmetadata', onLoaded);
        audio.removeEventListener('error', onError);
        if (ok) { this.currentKey = track.key; resolve(); }
        else reject(new Error('这段配乐没有加载成功，请检查网络后重试，或先关闭配乐'));
      };
      const onLoaded = () => done(true);
      const onError = () => done(false);
      const timer = setTimeout(() => done(false), 15000);
      audio.addEventListener('loadedmetadata', onLoaded);
      audio.addEventListener('error', onError);
      this.currentKey = '';
      audio.src = url;
      audio.load();
      if (audio.readyState >= 1) done(true);
    }).finally(() => {
      if (this._loadingKey === track.key) { this._loadingPromise = null; this._loadingKey = ''; }
    });
    return this._loadingPromise;
  }

  trackLength(track) {
    const d = this.audio.duration;
    return Number.isFinite(d) && d > 1 ? d : (Number(track?.length) || 120);
  }

  songPosition(track, seconds) {
    const len = this.trackLength(track);
    const start = clamp(Number(track?.cue) || 0, 0, Math.max(0, len - .1));
    return (start + Math.max(0, seconds)) % len;
  }

  clearPreviewTimers() {
    clearTimeout(this.previewTimer);
    clearInterval(this.previewFadeTimer);
    this.previewTimer = 0;
    this.previewFadeTimer = 0;
  }

  stopPreview() {
    if (this.previewing) {
      this.clearPreviewTimers();
      this.audio.pause();
      this.previewing = null;
    }
  }

  isPreviewing(key) { return this.previewing === key; }

  /** 设置列表里试听 9 秒；再次点同一首就停。 */
  async previewTrack(track) {
    if (this.previewing === track.key) {
      this.stopPreview();
      return false;
    }
    if (this.timelineActive) throw new Error('时间线正在播放，不能同时试听另一首');
    this.stopPreview();
    await this.ensureGraph();
    await this.loadTrack(track);
    if (this.timelineActive) return false;
    this.audio.loop = false;
    this.audio.currentTime = clamp(Number(track.cue) || 0, 0, Math.max(0, this.trackLength(track) - .1));
    this.gain.gain.cancelScheduledValues(0);
    this.gain.gain.value = 0;
    await this.audio.play();
    this.previewing = track.key;
    this.gain.gain.setValueAtTime(0, this.ctx.currentTime);
    this.gain.gain.linearRampToValueAtTime(.84, this.ctx.currentTime + .18);
    this.previewFadeTimer = setInterval(() => {
      if (this.previewing !== track.key || !this.ctx) return;
      const remain = 9 - (this.audio.currentTime - (Number(track.cue) || 0));
      if (remain < .45) this.gain.gain.value = .84 * clamp(remain / .45, 0, 1);
    }, 80);
    this.previewTimer = setTimeout(() => {
      if (this.previewing === track.key) this.stopPreview();
    }, 9200);
    return true;
  }

  /** 开始时间线预览配乐，timelineTime 是片内时间（秒）。 */
  async startTimeline(track, timelineTime, total) {
    this.stopPreview();
    await this.ensureGraph();
    await this.loadTrack(track);
    this.audio.loop = true;
    this.audio.currentTime = this.songPosition(track, timelineTime);
    this.gain.gain.cancelScheduledValues(0);
    this.gain.gain.value = musicLevel(timelineTime, total);
    await this.audio.play();
    this.timelineActive = true;
  }

  tickTimeline(t, total) {
    if (!this.timelineActive || !this.gain || !this.ctx) return;
    const level = musicLevel(t, total);
    this.gain.gain.setTargetAtTime(level, this.ctx.currentTime, .025);
  }

  stopTimeline() {
    if (!this.timelineActive) return;
    this.audio.pause();
    this.timelineActive = false;
    if (this.gain) this.gain.gain.value = 0;
  }

  /**
   * 导出专用：从曲目推荐起点开始循环播放，返回可加入录像流的音轨。
   * 必须在用户点击的调用链里先调用 ensureGraph()/resume()。
   */
  async startExport(track, total) {
    this.stopPreview();
    this.stopTimeline();
    await this.ensureGraph();
    await this.loadTrack(track);
    if (!this.captureDest) throw new Error('这个浏览器不能把配乐写入视频，请先在设置里选「静音」再导出');
    this.audio.loop = true;
    this.audio.currentTime = clamp(Number(track.cue) || 0, 0, Math.max(0, this.trackLength(track) - .1));
    this.gain.gain.cancelScheduledValues(this.ctx.currentTime);
    this.gain.gain.setValueAtTime(0, this.ctx.currentTime);
    await this.audio.play();
    this.timelineActive = true;
    return this.captureDest.stream.getAudioTracks()[0];
  }

  tickExport(t, total) {
    if (!this.gain || !this.ctx) return;
    this.gain.gain.setTargetAtTime(musicLevel(t, total), this.ctx.currentTime, .02);
  }

  stopExport() {
    this.audio.pause();
    this.timelineActive = false;
    if (this.gain) this.gain.gain.value = 0;
  }

  stopAll() {
    this.stopPreview();
    this.stopTimeline();
    this.audio.pause();
  }
}
