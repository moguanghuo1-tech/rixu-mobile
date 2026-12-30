/*
 * 日序手机版 · 画面渲染器
 * 三套模板（手写日记 / 胶片光阴 / 独立杂志）全部用 Canvas 2D 在手机本地绘制，
 * 同一份代码同时负责实时预览和 MP4 / WebM 合成，不依赖电脑、字体文件或网络。
 */

export const THEMES = { journal: '手写日记', film: '胶片光阴', editorial: '独立杂志' };
export const LAYOUT_NAMES = { row: '并排', col: '上下', hero: '一大两小', grid: '四宫格' };
export const W = 1280;
export const H = 720;
export const FPS = 30;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const durOf = s => (Number.isFinite(+s?.d) ? +s.d : 2.6);
export const idsOf = s => (s?.t === 'g' ? (s.n || []) : [s?.n]);

const FONT = {
  ui: '"Noto Sans SC","PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif',
  serif: '"Noto Serif SC","Songti SC","STSong","SimSun","Times New Roman",serif',
  hand: '"LXGW WenKai","Kaiti SC","STKaiti","KaiTi","FangSong","Songti SC",serif',
  display: 'Georgia,"Times New Roman","Noto Serif SC","Songti SC",serif',
  mono: 'Consolas,"Courier New","Roboto Mono",monospace',
};

export const pad2 = n => String(n).padStart(2, '0');
export const pad3 = n => String(n).padStart(3, '0');

export function fmtTime(seconds) {
  const n = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}

export function pageName(index, shotCount) {
  if (index === 0) return '封面';
  if (index > shotCount) return '片尾';
  return `第 ${index} 页`;
}

export function parseISODate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return Number.isFinite(t) ? t : null;
}

/** 某一镜头实际采用的拍摄日期和「第几天」。单页改过的日期优先。 */
export function dateInfo(project, shot, photos) {
  let iso = '';
  if (shot?.d2) iso = shot.d2;
  else {
    const photo = photos?.get ? photos.get(idsOf(shot)[0]) : photos?.[idsOf(shot)[0]];
    if (photo?.dateKnown) iso = photo.date;
  }
  const start = project?.settings?.start || '';
  const day = iso && start && parseISODate(iso) !== null && parseISODate(start) !== null
    ? Math.round((parseISODate(iso) - parseISODate(start)) / 86400000) + 1
    : 0;
  return { known: !!iso, iso, txt: iso ? iso.replaceAll('-', '.') : '日期待补', day };
}

/**
 * 与桌面版相同的时间线算法：时长以 30 帧为单位，转场重叠上一页的尾部。
 * s.tr 以秒保存；没有 s.tr 时使用影片统一的 transition。
 */
export function buildSequence(project) {
  const s = project.settings || {};
  const shots = project.shots || [];
  const rows = [];
  if (shots.length && s.showCover) rows.push({ i: 0, d: clamp(+s.coverSeconds || 4.6, 0.8, 12) });
  shots.forEach((shot, k) => rows.push({ i: k + 1, d: clamp(durOf(shot), 0.8, 9), tr: shot.tr }));
  if (shots.length && s.showEnd) rows.push({ i: shots.length + 1, d: 3 });
  let previousFrames = 0;
  let endFrames = 0;
  const transition = Number.isFinite(+s.transition) ? +s.transition : 0.6;
  for (const row of rows) {
    const span = Math.max(1, Math.round(row.d * FPS));
    const wanted = row.i === 0 || row.i > shots.length ? 0 : (row.tr ?? transition);
    const enterFrames = Math.max(0, Math.min(Math.round((+wanted || 0) * FPS), Math.floor(previousFrames / 2), Math.floor(span / 2)));
    row.start = (endFrames - enterFrames) / FPS;
    row.enter = enterFrames / FPS;
    endFrames += span - enterFrames;
    row.end = endFrames / FPS;
    previousFrames = span;
  }
  return rows;
}

export function totalDuration(project) {
  const seq = buildSequence(project);
  return seq.length ? seq[seq.length - 1].end : 0;
}

/* ------------------------------------------------------------------ */
/* Canvas helpers                                                      */
/* ------------------------------------------------------------------ */

function rrPath(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.arcTo(x + w, y, x + w, y + radius, radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.arcTo(x + w, y + h, x + w - radius, y + h, radius);
  ctx.lineTo(x + radius, y + h);
  ctx.arcTo(x, y + h, x, y + h - radius, radius);
  ctx.lineTo(x, y + radius);
  ctx.arcTo(x, y, x + radius, y, radius);
  ctx.closePath();
}

function fillRR(ctx, x, y, w, h, r, color) {
  ctx.save();
  ctx.fillStyle = color;
  rrPath(ctx, x, y, w, h, r);
  ctx.fill();
  ctx.restore();
}

function clipRR(ctx, x, y, w, h, r, fn) {
  ctx.save();
  rrPath(ctx, x, y, w, h, r);
  ctx.clip();
  fn();
  ctx.restore();
}

function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function imageAspect(img) {
  const w = img?.naturalWidth || img?.width || 4;
  const h = img?.naturalHeight || img?.height || 3;
  return h > 0 ? w / h : 4 / 3;
}

function drawImageCover(ctx, img, x, y, w, h, focus = 0.5) {
  if (!img || w <= 0 || h <= 0) return;
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  if (!iw || !ih) return;
  let sx = 0, sy = 0, sw = iw, sh = ih;
  if (iw / ih > w / h) {
    sw = ih * w / h;
    sx = (iw - sw) / 2;
  } else if (iw / ih < w / h) {
    sh = iw * h / w;
    sy = (ih - sh) * clamp(Number.isFinite(+focus) ? +focus : 0.5, 0, 1);
  }
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}

function drawCoverClipped(ctx, img, x, y, w, h, { focus = 0.5, radius = 0 } = {}) {
  clipRR(ctx, x, y, w, h, radius, () => {
    ctx.fillStyle = '#0a0b0c';
    ctx.fillRect(x, y, w, h);
    drawImageCover(ctx, img, x, y, w, h, focus);
  });
}

function drawTracked(ctx, text, x, y, spacing = 0, align = 'left') {
  const chars = [...String(text ?? '')];
  if (!spacing) {
    ctx.textAlign = align;
    ctx.fillText(text, x, y);
    ctx.textAlign = 'left';
    return;
  }
  let total = -spacing;
  for (const ch of chars) total += ctx.measureText(ch).width + spacing;
  let cur = align === 'center' ? x - total / 2 : align === 'right' ? x - total : x;
  const oldAlign = ctx.textAlign;
  ctx.textAlign = 'left';
  for (const ch of chars) {
    ctx.fillText(ch, cur, y);
    cur += ctx.measureText(ch).width + spacing;
  }
  ctx.textAlign = oldAlign;
}

function wrapText(ctx, text, maxWidth, maxLines = Infinity) {
  const paragraphs = String(text ?? '').replace(/\r/g, '').split('\n');
  let lines = [];
  for (const para of paragraphs) {
    if (para === '') { lines.push(''); continue; }
    let line = '';
    for (const ch of para) {
      const test = line + ch;
      if (line && ctx.measureText(test).width > maxWidth) {
        lines.push(line.replace(/\s+$/, ''));
        line = ch === ' ' ? '' : ch;
      } else {
        line = test;
      }
    }
    if (line || !para) lines.push(line);
  }
  if (Number.isFinite(maxLines) && lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    let last = lines[maxLines - 1];
    while (last && ctx.measureText(last + '…').width > maxWidth) last = last.slice(0, -1);
    lines[maxLines - 1] = last.replace(/[，。,.!?！？\s]+$/u, '') + '…';
  }
  return lines;
}

function fitFontSize(ctx, text, maxWidth, { size = 72, min = 36, weight = 600, family = FONT.hand } = {}) {
  let s = size;
  while (s > min) {
    ctx.font = `${weight} ${s}px ${family}`;
    if (ctx.measureText(text).width <= maxWidth) break;
    s -= 2;
  }
  ctx.font = `${weight} ${s}px ${family}`;
  return s;
}

function drawCenteredLine(ctx, text, cx, baseline, { maxWidth = 1120, size = 72, min = 36, weight = 600, family = FONT.hand, color = '#4d3122' } = {}) {
  fitFontSize(ctx, text, maxWidth, { size, min, weight, family });
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(text, cx, baseline);
  ctx.textAlign = 'left';
}

function drawDoodle(ctx, icon, x, y, size, color, alpha = 1, rotation = 0) {
  if (!icon || icon === 'none') return;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rotation);
  ctx.globalAlpha *= alpha;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = Math.max(2.5, size * 0.055);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const s = size;
  const sparkle = (cx, cy, r) => {
    ctx.beginPath();
    ctx.moveTo(cx, cy - r);
    ctx.quadraticCurveTo(cx + r * .16, cy - r * .16, cx + r, cy);
    ctx.quadraticCurveTo(cx + r * .16, cy + r * .16, cx, cy + r);
    ctx.quadraticCurveTo(cx - r * .16, cy + r * .16, cx - r, cy);
    ctx.quadraticCurveTo(cx - r * .16, cy - r * .16, cx, cy - r);
    ctx.closePath();
    ctx.fill();
  };
  switch (icon) {
    case 'stars':
      sparkle(-s * .16, 0, s * .34);
      sparkle(s * .28, -s * .24, s * .15);
      sparkle(s * .24, s * .28, s * .1);
      break;
    case 'heart':
      ctx.beginPath();
      ctx.moveTo(0, s * .34);
      ctx.bezierCurveTo(-s * .62, -s * .04, -s * .35, -s * .48, 0, -s * .18);
      ctx.bezierCurveTo(s * .35, -s * .48, s * .62, -s * .04, 0, s * .34);
      ctx.stroke();
      break;
    case 'leaf':
      ctx.beginPath();
      ctx.moveTo(-s * .34, s * .3);
      ctx.bezierCurveTo(-s * .46, -s * .25, -s * .02, -s * .42, s * .38, -s * .34);
      ctx.bezierCurveTo(s * .44, s * .08, s * .12, s * .4, -s * .34, s * .3);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-s * .38, s * .35);
      ctx.quadraticCurveTo(-s * .05, s * .02, s * .25, -s * .22);
      ctx.moveTo(-s * .12, s * .1);
      ctx.lineTo(s * .04, s * .03);
      ctx.moveTo(s * .08, -s * .05);
      ctx.lineTo(s * .2, -s * .15);
      ctx.stroke();
      break;
    case 'plane':
      ctx.beginPath();
      ctx.moveTo(-s * .42, s * .04);
      ctx.lineTo(s * .42, -s * .3);
      ctx.lineTo(s * .18, s * .36);
      ctx.lineTo(s * .02, s * .1);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-s * .42, s * .04);
      ctx.lineTo(s * .02, s * .1);
      ctx.lineTo(s * .42, -s * .3);
      ctx.moveTo(s * .02, s * .1);
      ctx.lineTo(s * .08, s * .28);
      ctx.stroke();
      break;
    case 'sun':
      ctx.beginPath();
      ctx.arc(0, 0, s * .18, 0, Math.PI * 2);
      ctx.stroke();
      for (let k = 0; k < 8; k++) {
        const a = k * Math.PI / 4;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * s * .28, Math.sin(a) * s * .28);
        ctx.lineTo(Math.cos(a) * s * .4, Math.sin(a) * s * .4);
        ctx.stroke();
      }
      break;
    case 'flag':
      ctx.beginPath();
      ctx.moveTo(-s * .2, -s * .38);
      ctx.lineTo(-s * .2, s * .38);
      ctx.moveTo(-s * .2, -s * .36);
      ctx.bezierCurveTo(s * .05, -s * .48, s * .12, -s * .15, s * .38, -s * .25);
      ctx.lineTo(s * .38, s * .06);
      ctx.bezierCurveTo(s * .15, s * .15, s * .05, -s * .16, -s * .2, -s * .06);
      ctx.stroke();
      break;
    case 'snow':
      for (let k = 0; k < 6; k++) {
        const a = k * Math.PI / 3;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(Math.cos(a) * s * .38, Math.sin(a) * s * .38);
        for (const d of [-1, 1]) {
          const bx = Math.cos(a) * s * .24, by = Math.sin(a) * s * .24;
          ctx.moveTo(bx, by);
          ctx.lineTo(bx + Math.cos(a + d * Math.PI / 3) * s * .12, by + Math.sin(a + d * Math.PI / 3) * s * .12);
        }
        ctx.stroke();
      }
      break;
    case 'ball':
      ctx.beginPath();
      ctx.arc(0, 0, s * .34, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-s * .34, 0);
      ctx.quadraticCurveTo(0, s * .22, s * .34, 0);
      ctx.moveTo(0, -s * .34);
      ctx.quadraticCurveTo(s * .12, 0, 0, s * .34);
      ctx.stroke();
      break;
    default:
      sparkle(0, 0, s * .28);
  }
  ctx.restore();
}

const AUTO_ICONS = ['stars', 'plane', 'leaf', 'heart', 'sun', 'plane', 'stars', 'leaf'];
function journalIcon(shot, index) {
  if (shot?.icon && shot.icon !== 'auto') return shot.icon;
  return AUTO_ICONS[(Math.max(1, index) - 1) % AUTO_ICONS.length];
}

function drawTape(ctx, x, y, w, h, color, rotation = 0, alpha = 0.76) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rotation);
  ctx.globalAlpha *= alpha;
  ctx.fillStyle = color;
  const z = 4;
  ctx.beginPath();
  ctx.moveTo(-w / 2 + z, -h / 2);
  ctx.lineTo(w / 2 - z, -h / 2);
  for (let k = 0; k <= 4; k++) ctx.lineTo(w / 2 - (k % 2 ? z : 0), -h / 2 + (h * k / 4));
  ctx.lineTo(-w / 2 + z, h / 2);
  for (let k = 4; k >= 0; k--) ctx.lineTo(-w / 2 + (k % 2 ? z : 0), -h / 2 + (h * k / 4));
  ctx.closePath();
  ctx.fill();
  ctx.globalAlpha *= .28;
  ctx.strokeStyle = '#fffaf0';
  ctx.lineWidth = 1.4;
  for (let k = -w / 2 + 10; k < w / 2 - 4; k += 13) {
    ctx.beginPath();
    ctx.moveTo(k, -h / 2 + 2);
    ctx.lineTo(k + 4, h / 2 - 2);
    ctx.stroke();
  }
  ctx.restore();
}

/* ------------------------------------------------------------------ */
/* Theme backgrounds                                                   */
/* ------------------------------------------------------------------ */

function makeJournalBackground() {
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, '#f8f0df');
  g.addColorStop(.52, '#f1e6cf');
  g.addColorStop(1, '#e6d4b5');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  const rnd = seeded(20260904);
  // 纸张的柔和云纹
  for (let k = 0; k < 12; k++) {
    const x = rnd() * W, y = rnd() * H, r = 170 + rnd() * 280;
    const cloud = ctx.createRadialGradient(x, y, 0, x, y, r);
    cloud.addColorStop(0, rnd() > .5 ? 'rgba(255,250,236,.22)' : 'rgba(168,127,75,.055)');
    cloud.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = cloud;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }
  // 纸纤维与细颗粒
  for (let k = 0; k < 1100; k++) {
    const x = rnd() * W, y = rnd() * H, a = .025 + rnd() * .05;
    ctx.fillStyle = `rgba(98,66,32,${a})`;
    ctx.fillRect(x, y, 1 + rnd() * 2.3, 1 + rnd() * 1.2);
  }
  for (let k = 0; k < 70; k++) {
    const x = rnd() * W, y = rnd() * H, len = 14 + rnd() * 44, a = rnd() * .04;
    ctx.strokeStyle = `rgba(108,76,40,${a})`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + len, y + (rnd() - .5) * 8);
    ctx.stroke();
  }
  // 四周压暗，像一页用旧了的纸
  const v = ctx.createRadialGradient(W * .48, H * .45, H * .32, W * .5, H * .5, W * .68);
  v.addColorStop(0, 'rgba(84,52,20,0)');
  v.addColorStop(1, 'rgba(84,52,20,.2)');
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, W, H);
  return c;
}

function filmHoles(ctx) {
  ctx.save();
  for (let x = 10; x < W - 20; x += 48) {
    fillRR(ctx, x, 18, 30, 18, 5, '#2a2118');
    ctx.strokeStyle = 'rgba(255,205,142,.09)';
    ctx.lineWidth = 1;
    rrPath(ctx, x + .5, 18.5, 29, 17, 5);
    ctx.stroke();
    fillRR(ctx, x, H - 36, 30, 18, 5, '#2a2118');
    rrPath(ctx, x + .5, H - 35.5, 29, 17, 5);
    ctx.stroke();
  }
  ctx.restore();
}

function makeFilmBackground() {
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#110d09';
  ctx.fillRect(0, 0, W, H);
  let g = ctx.createRadialGradient(W * .78, H * .22, 10, W * .78, H * .22, 630);
  g.addColorStop(0, 'rgba(241,123,60,.34)');
  g.addColorStop(.32, 'rgba(188,86,38,.18)');
  g.addColorStop(.72, 'rgba(98,45,23,.07)');
  g.addColorStop(1, 'rgba(8,6,5,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  g = ctx.createRadialGradient(120, H * .84, 10, 120, H * .84, 500);
  g.addColorStop(0, 'rgba(76,105,114,.15)');
  g.addColorStop(1, 'rgba(8,6,5,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  // 柔和的斜向漏光
  ctx.save();
  ctx.globalCompositeOperation = 'screen';
  ctx.translate(W * .9, H * .15);
  ctx.rotate(-.5);
  const leak = ctx.createLinearGradient(-280, 0, 280, 0);
  leak.addColorStop(0, 'rgba(255,132,56,0)');
  leak.addColorStop(.5, 'rgba(255,155,88,.075)');
  leak.addColorStop(1, 'rgba(255,132,56,0)');
  ctx.fillStyle = leak;
  ctx.fillRect(-280, -620, 560, 1240);
  ctx.restore();
  const rnd = seeded(77031);
  for (let k = 0; k < 1300; k++) {
    ctx.fillStyle = `rgba(255,222,184,${.012 + rnd() * .04})`;
    ctx.fillRect(rnd() * W, rnd() * H, 1 + rnd() * 1.5, 1 + rnd() * 1.1);
  }
  // 顶部 / 底部胶片边线
  ctx.strokeStyle = 'rgba(235,185,126,.10)';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, 46); ctx.lineTo(W, 46); ctx.moveTo(0, H - 46); ctx.lineTo(W, H - 46); ctx.stroke();
  filmHoles(ctx);
  const v = ctx.createRadialGradient(W / 2, H / 2, H * .3, W / 2, H / 2, W * .67);
  v.addColorStop(0, 'rgba(0,0,0,0)');
  v.addColorStop(1, 'rgba(0,0,0,.46)');
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, W, H);
  return c;
}

function makeEditorialBackground() {
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#f3f1e9';
  ctx.fillRect(0, 0, W, H);
  let g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, 'rgba(255,255,251,.4)');
  g.addColorStop(.55, 'rgba(243,241,233,0)');
  g.addColorStop(1, 'rgba(206,198,180,.22)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  const rnd = seeded(117100);
  for (let k = 0; k < 900; k++) {
    ctx.fillStyle = `rgba(35,39,36,${.012 + rnd() * .028})`;
    ctx.fillRect(rnd() * W, rnd() * H, 1 + rnd(), 1 + rnd());
  }
  return c;
}

/* ------------------------------------------------------------------ */
/* Shared photo / composition helpers                                  */
/* ------------------------------------------------------------------ */

function compositionCells(lay, n, x, y, w, h, gap) {
  const cells = [];
  if (lay === 'row' && n >= 2) {
    const cw = (w - gap * (n - 1)) / n;
    for (let k = 0; k < n; k++) cells.push({ x: x + k * (cw + gap), y, w: cw, h });
  } else if (lay === 'col' && n >= 2) {
    const ch = (h - gap * (n - 1)) / n;
    for (let k = 0; k < n; k++) cells.push({ x, y: y + k * (ch + gap), w, h: ch });
  } else if (lay === 'grid' && n === 4) {
    const cw = (w - gap) / 2, ch = (h - gap) / 2;
    for (let k = 0; k < 4; k++) cells.push({ x: x + (k % 2) * (cw + gap), y: y + Math.floor(k / 2) * (ch + gap), w: cw, h: ch });
  } else if (lay === 'hero' && n === 3) {
    const bw = (w - gap) * 1.6 / 2.6;
    const rw = w - bw - gap, ch = (h - gap) / 2;
    cells.push({ x, y, w: bw, h });
    cells.push({ x: x + bw + gap, y, w: rw, h: ch });
    cells.push({ x: x + bw + gap, y: y + ch + gap, w: rw, h: ch });
  } else {
    const cw = (w - gap * Math.max(0, n - 1)) / Math.max(1, n);
    for (let k = 0; k < n; k++) cells.push({ x: x + k * (cw + gap), y, w: cw, h });
  }
  return cells;
}

function drawShotPhotos(ctx, imgs, shot, rect, { gap = 4, gapColor = '#0d0e10', radius = 0, focus = 0.5 } = {}) {
  const { x, y, w, h } = rect;
  if (!shot || shot.t !== 'g') {
    drawCoverClipped(ctx, imgs[0], x, y, w, h, { radius, focus });
    return;
  }
  const n = shot.n.length;
  ctx.save();
  rrPath(ctx, x, y, w, h, radius);
  ctx.clip();
  ctx.fillStyle = gapColor;
  ctx.fillRect(x, y, w, h);
  const cells = compositionCells(shot.lay, n, x, y, w, h, gap);
  cells.forEach((cell, k) => {
    if (imgs[k]) drawImageCover(ctx, imgs[k], cell.x, cell.y, cell.w, cell.h, .5);
  });
  ctx.restore();
}

/* ------------------------------------------------------------------ */
/* 手写日记                                                            */
/* ------------------------------------------------------------------ */

function drawJournalCard(ctx, img, { cx, cy, rot = 0, maxW = 590, maxH = 430, pad = 18, bottom = 44, tapes = true, shadow = true } = {}) {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  const scale = Math.min(maxW / iw, maxH / ih);
  const dw = iw * scale, dh = ih * scale;
  const fw = dw + pad * 2, fh = dh + pad + bottom;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(rot);
  if (shadow) {
    ctx.shadowColor = 'rgba(70,42,16,.36)';
    ctx.shadowBlur = 34;
    ctx.shadowOffsetY = 18;
  }
  ctx.fillStyle = '#fffdf8';
  rrPath(ctx, -fw / 2, -fh / 2, fw, fh, 4);
  ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.drawImage(img, -dw / 2, -fh / 2 + pad, dw, dh);
  ctx.strokeStyle = 'rgba(87,59,31,.10)';
  ctx.lineWidth = 1;
  ctx.strokeRect(-dw / 2 + .5, -fh / 2 + pad + .5, dw - 1, dh - 1);
  if (tapes) {
    drawTape(ctx, -fw * .29, -fh / 2 + 4, Math.min(112, fw * .24), 28, '#d5ad66', -.22, .79);
    drawTape(ctx, fw * .3, -fh / 2 + 5, Math.min(90, fw * .2), 26, '#8eafb1', .19, .7);
  }
  ctx.restore();
  return { fw, fh };
}

function drawJournalMergedCard(ctx, imgs, shot, { cx, cy, rot = -.045, w = 604, h = 488 } = {}) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(rot);
  ctx.shadowColor = 'rgba(70,42,16,.36)';
  ctx.shadowBlur = 34;
  ctx.shadowOffsetY = 18;
  ctx.fillStyle = '#fffdf8';
  rrPath(ctx, -w / 2, -h / 2, w, h, 4);
  ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  const inner = { x: -w / 2 + 22, y: -h / 2 + 20, w: w - 44, h: h - 68 };
  drawShotPhotos(ctx, imgs, shot, inner, { gap: 5, gapColor: '#fffdf8', radius: 2 });
  drawTape(ctx, -w * .29, -h / 2 + 4, 112, 28, '#d5ad66', -.22, .79);
  drawTape(ctx, w * .3, -h / 2 + 5, 90, 26, '#8eafb1', .19, .7);
  ctx.restore();
}

function journalDateLine(env, shot) {
  const d = dateInfo(env.project, shot, env.photos);
  if (!d.known) return '';
  return d.day > 0 ? `${d.txt.slice(5)}  ·  第 ${d.day} 天` : d.txt.slice(5);
}

function drawJournalCaptionColumn(ctx, env, page) {
  const s = page.shot;
  const caption = (s.c || '').trim();
  const rx = 780, rw = 426;
  const di = dateInfo(env.project, s, env.photos);
  ctx.save();
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#765438';
  ctx.font = `600 21px ${FONT.ui}`;
  drawTracked(ctx, journalDateLine(env, s) || '日 期 待 补', rx, 168, 1.3);
  ctx.strokeStyle = 'rgba(112,70,44,.38)';
  ctx.lineWidth = 1.3;
  ctx.beginPath(); ctx.moveTo(rx, 188); ctx.lineTo(rx + 68, 188); ctx.stroke();
  if (caption) {
    ctx.font = `500 44px ${FONT.hand}`;
    ctx.fillStyle = '#7c3428';
    const lines = wrapText(ctx, caption, rw, 5);
    const lh = 63;
    lines.forEach((line, k) => ctx.fillText(line, rx, 256 + k * lh));
  } else {
    ctx.fillStyle = 'rgba(124,52,40,.2)';
    ctx.font = `500 90px ${FONT.display}`;
    ctx.fillText('“', rx - 8, 322);
    ctx.strokeStyle = 'rgba(112,70,44,.14)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(rx + 10, 304); ctx.lineTo(rx + rw - 60, 304);
    ctx.moveTo(rx + 10, 324); ctx.lineTo(rx + rw - 160, 324);
    ctx.stroke();
  }
  const icon = journalIcon(s, page.i);
  drawDoodle(ctx, icon, 1118, 578, 86, '#9d4936', .78, -.12);
  ctx.fillStyle = 'rgba(92,64,40,.72)';
  ctx.font = `500 18px ${FONT.ui}`;
  drawTracked(ctx, `${pad2(page.i)}  /  ${pad2(env.project.shots.length)}`, rx, 658, 2);
  ctx.restore();
}

function drawJournalFull(ctx, env, page, img) {
  const s = page.shot;
  const caption = (s.c || '').trim();
  drawImageCover(ctx, img, 0, 0, W, H, s.focus ?? .5);
  let g = ctx.createLinearGradient(0, H * .36, 0, H);
  g.addColorStop(0, 'rgba(17,11,7,0)');
  g.addColorStop(.6, 'rgba(17,11,7,.48)');
  g.addColorStop(1, 'rgba(12,8,5,.86)');
  ctx.fillStyle = g;
  ctx.fillRect(0, H * .36, W, H * .64);
  g = ctx.createLinearGradient(0, 0, W * .55, 0);
  g.addColorStop(0, 'rgba(12,9,6,.36)');
  g.addColorStop(1, 'rgba(12,9,6,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W * .55, H);
  // 一条半透明纸胶带做手账记认
  drawTape(ctx, W - 104, 68, 130, 30, '#efcf92', .33, .72);
  // 日期便签
  ctx.save();
  ctx.translate(70, 64);
  ctx.rotate(-.025);
  ctx.fillStyle = 'rgba(255,251,238,.92)';
  ctx.shadowColor = 'rgba(0,0,0,.25)'; ctx.shadowBlur = 16; ctx.shadowOffsetY = 7;
  rrPath(ctx, 0, 0, 276, 50, 3); ctx.fill();
  ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
  ctx.fillStyle = '#6e4b30';
  ctx.font = `600 21px ${FONT.ui}`;
  drawTracked(ctx, journalDateLine(env, s) || '日 期 待 补', 22, 32, 1.2);
  ctx.restore();
  if (caption) {
    ctx.save();
    ctx.font = `500 43px ${FONT.hand}`;
    ctx.fillStyle = '#fff7e5';
    ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowBlur = 16; ctx.shadowOffsetY = 3;
    const lines = wrapText(ctx, caption, 860, 3);
    const lh = 61;
    const startY = H - 72 - (lines.length - 1) * lh;
    lines.forEach((line, k) => ctx.fillText(line, 76, startY + k * lh));
    ctx.restore();
  }
  drawDoodle(ctx, journalIcon(s, page.i), 1168, 562, 82, '#ffe8c5', .82, -.12);
  ctx.fillStyle = 'rgba(255,244,222,.75)';
  ctx.font = `500 20px ${FONT.ui}`;
  drawTracked(ctx, `${pad2(page.i)} / ${pad2(env.project.shots.length)}`, 76, 676, 2.2);
}

function drawJournalPage(env, page, imgs) {
  const { ctx, project } = env;
  const s = page.shot;
  if (s.t === 's' && s.style === 'full' && imgs[0]) {
    drawJournalFull(ctx, env, page, imgs[0]);
    return;
  }
  if (s.t === 's' && imgs[0]) {
    const a = imageAspect(imgs[0]);
    const portrait = a < .88;
    drawJournalCard(ctx, imgs[0], {
      cx: portrait ? 342 : 390,
      cy: 356,
      rot: -.055 + (page.i % 3 - 1) * .014,
      maxW: portrait ? 350 : 590,
      maxH: portrait ? 470 : 433,
      pad: 18, bottom: 42, tapes: true,
    });
    // 相纸旁的一颗小星
    drawDoodle(ctx, 'stars', portrait ? 570 : 706, 628, 52, '#b78a52', .68, .1);
  } else {
    drawJournalMergedCard(ctx, imgs, s, { cx: 388, cy: 356, rot: -.042 });
  }
  drawJournalCaptionColumn(ctx, env, page);
}

function drawJournalCover(env, img) {
  const { ctx, project } = env;
  const st = project.settings;
  const title = (st.coverTitle || '').trim();
  const sub = (st.subtitle || '').trim();
  let footerY = 690;
  if (title) {
    drawCenteredLine(ctx, title, 640, 101, { maxWidth: 1130, size: 74, min: 42, weight: 600, family: FONT.hand, color: '#4a2e1e' });
    if (sub) drawCenteredLine(ctx, sub, 640, 143, { maxWidth: 1040, size: 27, min: 20, weight: 500, family: FONT.ui, color: '#7b5e44' });
  }
  let cy, maxH, maxW;
  if (title) { cy = 383; maxH = sub ? 352 : 365; maxW = 610; }
  else { cy = 339; maxH = 430; maxW = 745; }
  if (!title && !sub) cy = 350;
  drawJournalCard(ctx, img, { cx: 640, cy, rot: .022, maxW, maxH, pad: 21, bottom: 52, tapes: true });
  if (!title && sub) drawCenteredLine(ctx, sub, 640, 646, { maxWidth: 1000, size: 28, min: 19, weight: 500, family: FONT.ui, color: '#76563c' });
  if (!title) {
    drawDoodle(ctx, 'stars', 148, 152, 74, '#b38650', .6, -.1);
    drawDoodle(ctx, 'heart', 1130, 192, 54, '#a4513d', .45, .16);
  } else {
    drawDoodle(ctx, 'stars', 148, 193, 60, '#b38650', .6, -.1);
    drawDoodle(ctx, 'leaf', 1142, 582, 58, '#8e6a42', .5, .22);
  }
  if (st.showDates && st.start) {
    const range = st.end && st.end !== st.start ? `${st.start.replaceAll('-', '.')}  —  ${st.end.replaceAll('-', '.')}` : st.start.replaceAll('-', '.');
    ctx.fillStyle = '#7a5b40';
    ctx.font = `500 20px ${FONT.ui}`;
    drawTracked(ctx, range, 640, footerY, 2.4, 'center');
  }
}

function drawJournalEnding(env, img) {
  const { ctx, project } = env;
  const text = (project.settings.ending || '').trim();
  const di = project.settings;
  drawJournalCard(ctx, img, { cx: 388, cy: 350, rot: .042, maxW: 505, maxH: 426, pad: 19, bottom: 46, tapes: true });
  const rx = 756, rw = 438;
  ctx.save();
  ctx.fillStyle = '#806145';
  ctx.font = `600 20px ${FONT.ui}`;
  drawTracked(ctx, '尾 声', rx, 188, 3);
  ctx.strokeStyle = 'rgba(112,70,44,.38)'; ctx.lineWidth = 1.3;
  ctx.beginPath(); ctx.moveTo(rx, 207); ctx.lineTo(rx + 56, 207); ctx.stroke();
  if (text) {
    ctx.font = `500 49px ${FONT.hand}`;
    ctx.fillStyle = '#7c3428';
    const lines = wrapText(ctx, text, rw, 5);
    const lh = 76;
    lines.forEach((line, k) => ctx.fillText(line, rx, 300 + k * lh));
  } else {
    drawDoodle(ctx, 'heart', 898, 338, 108, '#a4513d', .72, .06);
    ctx.strokeStyle = 'rgba(112,70,44,.2)'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(816, 442); ctx.lineTo(980, 442); ctx.stroke();
  }
  if (di.showDates && di.start) {
    const range = di.end && di.end !== di.start ? `${di.start.replaceAll('-', '.')}  —  ${di.end.replaceAll('-', '.')}` : di.start.replaceAll('-', '.');
    ctx.fillStyle = '#806145'; ctx.font = `500 20px ${FONT.ui}`;
    drawTracked(ctx, range, rx, 635, 1.7);
  }
  ctx.restore();
}

/* ------------------------------------------------------------------ */
/* 胶片光阴                                                            */
/* ------------------------------------------------------------------ */

function drawFilmPhoto(ctx, img, x, y, w, h, { radius = 12, focus = 0.5, glow = true } = {}) {
  if (!img) return;
  if (glow) {
    ctx.save();
    ctx.shadowColor = 'rgba(236,130,62,.25)';
    ctx.shadowBlur = 52;
    ctx.shadowOffsetY = 16;
    ctx.fillStyle = '#140d08';
    rrPath(ctx, x, y, w, h, radius);
    ctx.fill();
    ctx.restore();
  }
  clipRR(ctx, x, y, w, h, radius, () => {
    ctx.fillStyle = '#0b0806';
    ctx.fillRect(x, y, w, h);
    drawImageCover(ctx, img, x, y, w, h, focus);
    if (!glow) return;
    ctx.save();
    ctx.globalCompositeOperation = 'soft-light';
    const warm = ctx.createLinearGradient(x, y, x + w, y + h);
    warm.addColorStop(0, 'rgba(255,173,98,.26)');
    warm.addColorStop(.5, 'rgba(255,148,76,.13)');
    warm.addColorStop(1, 'rgba(59,30,15,.26)');
    ctx.fillStyle = warm;
    ctx.fillRect(x, y, w, h);
    ctx.restore();
    const v = ctx.createRadialGradient(x + w / 2, y + h / 2, Math.min(w, h) * .26, x + w / 2, y + h / 2, Math.max(w, h) * .72);
    v.addColorStop(0, 'rgba(20,10,4,0)');
    v.addColorStop(1, 'rgba(10,5,2,.46)');
    ctx.fillStyle = v;
    ctx.fillRect(x, y, w, h);
  });
  ctx.save();
  rrPath(ctx, x + .5, y + .5, w - 1, h - 1, radius);
  ctx.strokeStyle = 'rgba(255,197,126,.22)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.restore();
}

function drawFilmStamp(ctx, text, x, y, align = 'right', alpha = 1) {
  if (!text) return;
  ctx.save();
  ctx.globalAlpha *= alpha;
  ctx.shadowColor = 'rgba(0,0,0,.8)';
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 2;
  ctx.fillStyle = '#ffb064';
  ctx.font = `600 23px ${FONT.mono}`;
  drawTracked(ctx, text, x, y, 2.7, align);
  ctx.restore();
}

function drawFilmIndex(ctx, page, light = false) {
  ctx.save();
  ctx.globalAlpha *= light ? .86 : .72;
  ctx.fillStyle = light ? '#ffe7c0' : '#f2b47a';
  ctx.font = `600 17px ${FONT.ui}`;
  drawTracked(ctx, `RIXU  /  ${pad2(page.i)}`, 64, 76, 2.2);
  ctx.restore();
}

function drawFilmFrameOverlay(ctx) {
  filmHoles(ctx);
  const g = ctx.createLinearGradient(0, 0, 0, 70);
  g.addColorStop(0, 'rgba(8,6,4,.88)');
  g.addColorStop(1, 'rgba(8,6,4,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, 70);
  const b = ctx.createLinearGradient(0, H - 72, 0, H);
  b.addColorStop(0, 'rgba(8,6,4,0)');
  b.addColorStop(1, 'rgba(8,6,4,.9)');
  ctx.fillStyle = b;
  ctx.fillRect(0, H - 72, W, 72);
}

function drawFilmFull(ctx, env, page, img) {
  const s = page.shot;
  const caption = (s.c || '').trim();
  drawImageCover(ctx, img, 0, 0, W, H, s.focus ?? .5);
  ctx.save();
  ctx.globalCompositeOperation = 'soft-light';
  let g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, 'rgba(255,170,92,.28)');
  g.addColorStop(.55, 'rgba(240,135,68,.11)');
  g.addColorStop(1, 'rgba(46,24,12,.28)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
  g = ctx.createLinearGradient(0, H * .48, 0, H);
  g.addColorStop(0, 'rgba(8,5,3,0)');
  g.addColorStop(1, 'rgba(8,5,3,.86)');
  ctx.fillStyle = g;
  ctx.fillRect(0, H * .48, W, H * .52);
  drawFilmFrameOverlay(ctx);
  const di = dateInfo(env.project, s, env.photos);
  if (caption) {
    ctx.save();
    ctx.font = `500 39px ${FONT.serif}`;
    ctx.fillStyle = '#ffe9c9';
    ctx.shadowColor = 'rgba(0,0,0,.65)'; ctx.shadowBlur = 14; ctx.shadowOffsetY = 3;
    const maxW = di.known ? W - 80 - 250 : W - 160;
    const lines = wrapText(ctx, caption, maxW, 3);
    const lh = 55;
    lines.forEach((line, k) => ctx.fillText(line, 76, H - 93 - (lines.length - 1 - k) * lh));
    ctx.restore();
  }
  drawFilmStamp(ctx, di.known ? di.txt : '', W - 76, H - 88, 'right');
  ctx.save();
  ctx.fillStyle = 'rgba(255,224,183,.68)';
  ctx.font = `600 18px ${FONT.ui}`;
  drawTracked(ctx, `胶片光阴  ·  ${pad2(page.i)} / ${pad2(env.project.shots.length)}`, 76, 659, 2);
  ctx.restore();
}

function drawFilmEnding(env, img) {
  const { ctx, project } = env;
  const st = project.settings;
  const text = (st.ending || '').trim();
  drawImageCover(ctx, img, 0, 0, W, H, .5);
  ctx.save();
  ctx.globalCompositeOperation = 'soft-light';
  let g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, 'rgba(255,155,88,.28)');
  g.addColorStop(1, 'rgba(52,25,11,.34)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
  g = ctx.createRadialGradient(W / 2, H / 2, 120, W / 2, H / 2, 730);
  g.addColorStop(0, 'rgba(13,8,4,.46)');
  g.addColorStop(.7, 'rgba(10,6,3,.67)');
  g.addColorStop(1, 'rgba(6,4,2,.88)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  drawFilmFrameOverlay(ctx);
  drawFilmIndex(ctx, { i: env.project.shots.length + 1 }, true);
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (text) {
    ctx.font = `500 43px ${FONT.serif}`;
    ctx.fillStyle = '#ffe9c5';
    ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 20; ctx.shadowOffsetY = 4;
    const lines = wrapText(ctx, text, 980, 5);
    const lh = 72;
    const start = H / 2 - (lines.length - 1) * lh / 2 - 6;
    lines.forEach((line, k) => ctx.fillText(line, W / 2, start + k * lh));
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = 'rgba(255,196,128,.58)'; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(W / 2 - 36, start - 80); ctx.lineTo(W / 2 + 36, start - 80); ctx.stroke();
  } else {
    ctx.font = `italic 500 112px ${FONT.display}`;
    ctx.fillStyle = '#ffd59d';
    ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 24; ctx.shadowOffsetY = 4;
    ctx.fillText('Fin.', W / 2, H / 2 - 10);
    ctx.shadowColor = 'transparent';
    drawDoodle(ctx, 'stars', W / 2 + 150, H / 2 - 82, 56, '#ffc786', .82, .1);
    ctx.strokeStyle = 'rgba(255,196,128,.58)'; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(W / 2 - 48, H / 2 + 72); ctx.lineTo(W / 2 + 48, H / 2 + 72); ctx.stroke();
  }
  ctx.restore();
  if (st.showDates && st.start) {
    const range = st.end && st.end !== st.start ? `${st.start.replaceAll('-', '.')}  —  ${st.end.replaceAll('-', '.')}` : st.start.replaceAll('-', '.');
    ctx.save();
    ctx.fillStyle = '#ffd59d'; ctx.font = `500 20px ${FONT.ui}`;
    drawTracked(ctx, range, W / 2, 653, 2.3, 'center');
    ctx.restore();
  }
}

function drawFilmPage(env, page, imgs) {
  const { ctx, project } = env;
  const s = page.shot;
  const caption = (s.c || '').trim();
  const single = s.t === 's' && imgs[0];
  const di = dateInfo(project, s, env.photos);
  if (single && s.style === 'full') {
    drawFilmFull(ctx, env, page, imgs[0]);
    return;
  }
  drawFilmIndex(ctx, page);
  if (single && imageAspect(imgs[0]) < .94) {
    const img = imgs[0];
    const portrait = true;
    const hasCaption = !!caption;
    const maxW = hasCaption ? 524 : 660, maxH = 535;
    const sc = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight);
    const dw = img.naturalWidth * sc, dh = img.naturalHeight * sc;
    const cx = hasCaption ? 404 : 640, cy = 345;
    drawFilmPhoto(ctx, img, cx - dw / 2, cy - dh / 2, dw, dh, { radius: 12 });
    if (hasCaption) {
      const rx = 704, rw = 490;
      ctx.save();
      ctx.fillStyle = '#ffb064'; ctx.font = `600 21px ${FONT.ui}`;
      drawTracked(ctx, di.known ? di.txt : '日序 · 胶片', rx, 206, 1.9);
      ctx.strokeStyle = 'rgba(255,181,110,.42)'; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(rx, 224); ctx.lineTo(rx + 62, 224); ctx.stroke();
      ctx.fillStyle = 'rgba(255,184,115,.46)';
      ctx.font = `500 86px ${FONT.display}`;
      ctx.fillText('“', rx - 8, 302);
      ctx.font = `500 39px ${FONT.serif}`;
      ctx.fillStyle = '#ffe6c3';
      ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = 12; ctx.shadowOffsetY = 2;
      const lines = wrapText(ctx, caption, rw - 8, 5);
      lines.forEach((line, k) => ctx.fillText(line, rx, 296 + k * 61));
      ctx.restore();
      drawDoodle(ctx, journalIcon(s, page.i), 1114, 592, 74, '#f6ad6c', .55, -.08);
      ctx.save();
      ctx.fillStyle = 'rgba(255,203,148,.55)'; ctx.font = `500 18px ${FONT.ui}`;
      drawTracked(ctx, di.day > 0 ? `第 ${di.day} 天  ·  ${pad2(page.i)} / ${pad2(project.shots.length)}` : `${pad2(page.i)} / ${pad2(project.shots.length)}`, rx, 637, 1.6);
      ctx.restore();
    } else {
      drawFilmStamp(ctx, di.known ? di.txt : '', cx + dw / 2 - 24, cy + dh / 2 - 24, 'right', .95);
    }
    return;
  }
  // 横图与拼图：放在发光相框中；横图可叠加底部批注
  let x, y, w, h;
  if (single) {
    const img = imgs[0];
    const sc = Math.min(1040 / img.naturalWidth, 516 / img.naturalHeight);
    w = img.naturalWidth * sc; h = img.naturalHeight * sc;
    x = (W - w) / 2; y = 343 - h / 2;
  } else {
    w = 900; h = 468; x = (W - w) / 2; y = 342 - h / 2;
  }
  if (single) drawFilmPhoto(ctx, imgs[0], x, y, w, h, { radius: 12, focus: s.focus ?? .5 });
  else {
    // 拼图：在同样的暖色暗房中拼合
    ctx.save();
    ctx.shadowColor = 'rgba(236,130,62,.25)'; ctx.shadowBlur = 52; ctx.shadowOffsetY = 16;
    ctx.fillStyle = '#110b07'; rrPath(ctx, x, y, w, h, 12); ctx.fill();
    ctx.restore();
    drawShotPhotos(ctx, imgs, s, { x, y, w, h }, { gap: 4, gapColor: '#140d08', radius: 12, focus: .5 });
    ctx.save();
    ctx.globalCompositeOperation = 'soft-light';
    const warm = ctx.createLinearGradient(x, y, x + w, y + h);
    warm.addColorStop(0, 'rgba(255,173,98,.24)'); warm.addColorStop(1, 'rgba(59,30,15,.25)');
    ctx.fillStyle = warm;
    rrPath(ctx, x, y, w, h, 12); ctx.fill();
    ctx.restore();
    ctx.save();
    rrPath(ctx, x + .5, y + .5, w - 1, h - 1, 12); ctx.strokeStyle = 'rgba(255,197,126,.22)'; ctx.lineWidth = 1.2; ctx.stroke();
    ctx.restore();
  }
  if (caption) {
    clipRR(ctx, x, y, w, h, 12, () => {
      const g = ctx.createLinearGradient(0, y + h - 210, 0, y + h);
      g.addColorStop(0, 'rgba(8,5,3,0)');
      g.addColorStop(.45, 'rgba(8,5,3,.63)');
      g.addColorStop(1, 'rgba(8,5,3,.93)');
      ctx.fillStyle = g;
      ctx.fillRect(x, y + h - 210, w, 210);
      ctx.font = `500 37px ${FONT.serif}`;
      ctx.fillStyle = '#ffe9c9';
      ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 12; ctx.shadowOffsetY = 2;
      const maxW = w - 76 - 230;
      const lines = wrapText(ctx, caption, maxW, 3);
      const lh = 53;
      lines.forEach((line, k) => ctx.fillText(line, x + 42, y + h - 39 - (lines.length - 1 - k) * lh));
    });
    drawFilmStamp(ctx, di.known ? di.txt : '', x + w - 38, y + h - 36, 'right');
  } else {
    drawFilmStamp(ctx, di.known ? di.txt : '', x + w - 34, y + h - 30, 'right');
  }
}

function drawFilmCover(env, img) {
  const { ctx, project } = env;
  const st = project.settings;
  const title = (st.coverTitle || '').trim();
  const sub = (st.subtitle || '').trim();
  let top = 62;
  if (title) {
    fitFontSize(ctx, title, 1120, { size: 76, min: 40, weight: 700, family: FONT.serif });
    const grad = ctx.createLinearGradient(0, 28, 0, 112);
    grad.addColorStop(0, '#ffe9ba');
    grad.addColorStop(.6, '#f8c483');
    grad.addColorStop(1, '#e69a59');
    ctx.fillStyle = grad;
    ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 18; ctx.shadowOffsetY = 4;
    ctx.textAlign = 'center';
    ctx.fillText(title, W / 2, 108);
    ctx.shadowColor = 'transparent'; ctx.textAlign = 'left';
    top = sub ? 170 : 134;
    if (sub) drawCenteredLine(ctx, sub, W / 2, 153, { maxWidth: 1050, size: 27, min: 19, weight: 500, family: FONT.ui, color: '#f4b984' });
  }
  const maxH = Math.min(535, 625 - top), maxW = title ? 980 : 1040;
  const sc = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight);
  const w = img.naturalWidth * sc, h = img.naturalHeight * sc;
  const cy = (top + 636) / 2;
  drawFilmPhoto(ctx, img, (W - w) / 2, cy - h / 2, w, h, { radius: 12 });
  drawFilmIndex(ctx, { i: 0 });
  if (st.showDates && st.start) {
    const range = st.end && st.end !== st.start ? `${st.start.replaceAll('-', '.')}  —  ${st.end.replaceAll('-', '.')}` : st.start.replaceAll('-', '.');
    ctx.save();
    ctx.fillStyle = '#ffcf97'; ctx.font = `500 20px ${FONT.ui}`;
    drawTracked(ctx, range, 65, 660, 2.1);
    ctx.fillStyle = 'rgba(255,207,151,.62)';
    drawTracked(ctx, 'RIXU  ·  胶片光阴', W - 65, 660, 2, 'right');
    ctx.restore();
  }
}

/* ------------------------------------------------------------------ */
/* 独立杂志                                                            */
/* ------------------------------------------------------------------ */

const INK = '#172021';
const PAPER = '#f3f1e9';
const RED = '#df4932';
const TEAL = '#96adb1';

function drawEditorialAccents(ctx, x, y, w, h) {
  ctx.save();
  ctx.fillStyle = TEAL;
  ctx.fillRect(x + 22, y + 22, w, h);
  ctx.fillStyle = RED;
  ctx.beginPath();
  ctx.arc(x - 4, y + h - 44, 48, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawEditorialPhoto(ctx, img, x, y, w, h, focus = .5) {
  drawCoverClipped(ctx, img, x, y, w, h, { focus, radius: 0 });
  ctx.save();
  ctx.strokeStyle = 'rgba(18,24,22,.22)';
  ctx.lineWidth = 1;
  ctx.strokeRect(x + .5, y + .5, w - 1, h - 1);
  ctx.restore();
}

function drawEditorialPage(env, page, imgs) {
  const { ctx, project } = env;
  const s = page.shot;
  const caption = (s.c || '').trim();
  const single = s.t === 's' && imgs[0];
  const di = dateInfo(project, s, env.photos);
  if (single && s.style === 'full') {
    drawEditorialFull(ctx, env, page, imgs[0]);
    return;
  }
  const portrait = single && imageAspect(imgs[0]) < .9;
  let x = 482, y = 70, w = 704, h = 562;
  if (portrait) { x = 720; y = 60; w = 490; h = 598; }
  drawEditorialAccents(ctx, x, y, w, h);
  if (single) drawEditorialPhoto(ctx, imgs[0], x, y, w, h, s.focus ?? .5);
  else {
    drawShotPhotos(ctx, imgs, s, { x, y, w, h }, { gap: 6, gapColor: PAPER, radius: 0 });
    ctx.save(); ctx.strokeStyle = 'rgba(18,24,22,.22)'; ctx.lineWidth = 1; ctx.strokeRect(x + .5, y + .5, w - 1, h - 1); ctx.restore();
  }
  const colX = 68;
  const colW = portrait ? 520 : (x - colX - 52);
  ctx.save();
  // 顶部小刊头
  ctx.fillStyle = RED;
  ctx.fillRect(colX, 94, 12, 12);
  ctx.fillStyle = '#5e6763';
  ctx.font = `600 17px ${FONT.ui}`;
  drawTracked(ctx, '日序  /  独立杂志', colX + 25, 105, 2.2);
  // 大页码
  ctx.fillStyle = INK;
  ctx.font = `italic 400 142px ${FONT.display}`;
  ctx.fillText(pad2(page.i), colX - 8, 252);
  ctx.fillStyle = RED;
  ctx.fillRect(colX, 280, 60, 4);
  const capStart = 321;
  const dateY = 610;
  let capFont = 33;
  let capLH = 51;
  let capLines = [];
  if (caption) {
    const maxHeight = dateY - 52 - capStart;
    for (let size = 33; size >= 20; size -= 1) {
      const lh = Math.round(size * 1.56);
      ctx.font = `500 ${size}px ${FONT.serif}`;
      const wanted = wrapText(ctx, caption, colW, Infinity);
      if (wanted.length * lh <= maxHeight) { capFont = size; capLH = lh; capLines = wanted; break; }
      if (size === 20) {
        capFont = 20; capLH = lh;
        capLines = wrapText(ctx, caption, colW, Math.max(1, Math.floor(maxHeight / lh)));
      }
    }
    ctx.font = `500 ${capFont}px ${FONT.serif}`;
    ctx.fillStyle = INK;
    capLines.forEach((line, k) => ctx.fillText(line, colX, capStart + k * capLH));
  } else {
    ctx.fillStyle = 'rgba(23,32,33,.075)';
    ctx.font = `500 176px ${FONT.display}`;
    ctx.fillText('“', colX - 8, capStart + 142);
  }
  // 日期与天数
  ctx.fillStyle = '#293331';
  ctx.font = `600 19px ${FONT.ui}`;
  const dateText = di.known ? di.txt : '日期待补';
  drawTracked(ctx, dateText, colX, dateY, 1.9);
  if (di.day > 0) {
    ctx.fillStyle = RED;
    drawTracked(ctx, `第 ${pad2(di.day)} 天`, colX, dateY + 31, 1.8);
  }
  ctx.fillStyle = '#727975';
  ctx.font = `500 17px ${FONT.ui}`;
  drawTracked(ctx, `${pad2(page.i)} — ${pad2(project.shots.length)}`, colX, 676, 2);
  ctx.restore();
  if (journalIcon(s, page.i) && s.icon && s.icon !== 'auto' && s.icon !== 'none') {
    drawDoodle(ctx, s.icon, 1128, 598, 60, RED, .9, -.08);
  }
}

function drawEditorialFull(ctx, env, page, img) {
  const s = page.shot;
  const caption = (s.c || '').trim();
  drawImageCover(ctx, img, 0, 0, W, H, s.focus ?? .5);
  let g = ctx.createLinearGradient(0, 0, W * .72, 0);
  g.addColorStop(0, 'rgba(11,15,15,.88)');
  g.addColorStop(.58, 'rgba(11,15,15,.46)');
  g.addColorStop(1, 'rgba(11,15,15,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  g = ctx.createLinearGradient(0, H * .48, 0, H);
  g.addColorStop(0, 'rgba(10,13,13,0)');
  g.addColorStop(1, 'rgba(10,13,13,.84)');
  ctx.fillStyle = g;
  ctx.fillRect(0, H * .48, W, H * .52);
  ctx.save();
  ctx.fillStyle = RED;
  ctx.fillRect(72, 74, 10, 102);
  ctx.fillStyle = 'rgba(255,255,255,.9)';
  ctx.font = `italic 400 118px ${FONT.display}`;
  ctx.fillText(pad2(page.i), 105, 163);
  ctx.fillStyle = 'rgba(255,242,226,.66)';
  ctx.font = `600 18px ${FONT.ui}`;
  drawTracked(ctx, '日序  /  独立杂志', 78, 77, 2.2);
  const di = dateInfo(env.project, s, env.photos);
  ctx.restore();
  if (caption) {
    ctx.save();
    ctx.font = `500 39px ${FONT.serif}`;
    ctx.fillStyle = '#fff8ec';
    ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowBlur = 16; ctx.shadowOffsetY = 2;
    const lines = wrapText(ctx, caption, 820, 3);
    const lh = 57;
    lines.forEach((line, k) => ctx.fillText(line, 76, H - 92 - (lines.length - 1 - k) * lh));
    ctx.restore();
  }
  ctx.save();
  ctx.fillStyle = '#ffd0a4';
  ctx.font = `600 20px ${FONT.ui}`;
  drawTracked(ctx, di.known ? `${di.txt}${di.day > 0 ? '  ·  第 ' + di.day + ' 天' : ''}` : '日 序', W - 76, H - 76, 1.8, 'right');
  ctx.restore();
}

function drawEditorialCover(env, img) {
  const { ctx, project } = env;
  const st = project.settings;
  const title = (st.coverTitle || '').trim();
  const sub = (st.subtitle || '').trim();
  const drawMasthead = x => {
    ctx.save();
    ctx.fillStyle = RED; ctx.fillRect(x, 81, 11, 11);
    ctx.fillStyle = '#49534f'; ctx.font = `600 17px ${FONT.ui}`;
    drawTracked(ctx, 'RIXU  /  PHOTO JOURNAL', x + 24, 92, 2.15);
    ctx.restore();
  };
  if (title) {
    drawMasthead(68);
    const x = 68, colW = 520;
    let size = 79;
    let lines;
    for (; size >= 48; size -= 2) {
      ctx.font = `600 ${size}px ${FONT.serif}`;
      lines = wrapText(ctx, title, colW, Infinity);
      if (lines.length <= 3) break;
    }
    ctx.font = `600 ${size}px ${FONT.serif}`;
    lines = wrapText(ctx, title, colW, 3);
    ctx.fillStyle = INK;
    const lh = Math.round(size * 1.22);
    lines.forEach((line, k) => ctx.fillText(line, x - 2, 150 + size * .84 + k * lh));
    let nextY = 150 + lines.length * lh + 24;
    if (sub) {
      ctx.font = `500 29px ${FONT.ui}`;
      ctx.fillStyle = '#57635f';
      const slines = wrapText(ctx, sub, colW - 20, 2);
      slines.forEach((line, k) => ctx.fillText(line, x, nextY + 28 + k * 42));
    }
    const xp = 642, yp = 64, wp = 572, hp = 592;
    drawEditorialAccents(ctx, xp, yp, wp, hp);
    drawEditorialPhoto(ctx, img, xp, yp, wp, hp, .5);
    if (st.showDates && st.start) {
      ctx.save();
      ctx.fillStyle = '#35403d'; ctx.font = `600 19px ${FONT.ui}`;
      drawTracked(ctx, st.end && st.end !== st.start ? `${st.start.replaceAll('-', '.')}  —  ${st.end.replaceAll('-', '.')}` : st.start.replaceAll('-', '.'), 68, 676, 1.8);
      ctx.restore();
    }
  } else {
    const x = 72, y = 54, w = 770, h = 610;
    drawEditorialAccents(ctx, x, y, w, h);
    drawEditorialPhoto(ctx, img, x, y, w, h, .5);
    ctx.save();
    // 右侧的抽象编辑图形
    ctx.fillStyle = RED;
    ctx.beginPath();
    ctx.arc(1048, 290, 96, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(23,32,33,.23)';
    ctx.lineWidth = 1.4;
    for (let k = 0; k < 3; k++) { ctx.beginPath(); ctx.moveTo(1000, 456 + k * 13); ctx.lineTo(k === 1 ? 1150 : 1190, 456 + k * 13); ctx.stroke(); }
    let yText = 520;
    if (sub) {
      ctx.fillStyle = INK;
      ctx.font = `500 28px ${FONT.serif}`;
      const lines = wrapText(ctx, sub, 205, 4);
      lines.forEach((line, k) => ctx.fillText(line, 1004, yText + k * 39));
      yText += Math.max(0, lines.length - 1) * 39 + 48;
    }
    if (st.showDates && st.start) {
      ctx.fillStyle = '#626b67';
      ctx.font = `600 17px ${FONT.ui}`;
      const range = st.end && st.end !== st.start ? `${st.start.replaceAll('-', '.')}  —  ${st.end.replaceAll('-', '.')}` : st.start.replaceAll('-', '.');
      const lines = wrapText(ctx, range, 200, 2);
      lines.forEach((line, k) => drawTracked(ctx, line, 1004, yText + 14 + k * 24, 1.3));
    }
    drawMasthead(72);
    ctx.restore();
  }
}

function drawEditorialEnding(env, img) {
  const { ctx, project } = env;
  const st = project.settings;
  const text = (st.ending || '').trim();
  const xp = 760, yp = 76, wp = 450, hp = 560;
  drawEditorialAccents(ctx, xp, yp, wp, hp);
  drawEditorialPhoto(ctx, img, xp, yp, wp, hp, .5);
  const x = 68, colW = 610;
  ctx.save();
  ctx.fillStyle = RED; ctx.fillRect(x, 84, 60, 4);
  ctx.fillStyle = '#555f5b'; ctx.font = `600 18px ${FONT.ui}`;
  drawTracked(ctx, '尾声  /  THE LAST PAGE', x, 130, 2.2);
  let y = 222;
  if (text) {
    ctx.fillStyle = RED; ctx.font = `500 105px ${FONT.display}`;
    ctx.fillText('“', x - 5, 278);
    let size = 51;
    let lines;
    const maxH = 366;
    for (; size >= 28; size -= 1) {
      ctx.font = `600 ${size}px ${FONT.serif}`;
      lines = wrapText(ctx, text, colW, Infinity);
      if (lines.length * Math.round(size * 1.55) <= maxH) break;
      if (size === 28) {
        ctx.font = `600 ${size}px ${FONT.serif}`;
        lines = wrapText(ctx, text, colW, Math.max(1, Math.floor(maxH / Math.round(size * 1.55))));
      }
    }
    ctx.font = `600 ${size}px ${FONT.serif}`;
    ctx.fillStyle = INK;
    const lh = Math.round(size * 1.55);
    const startY = 340;
    lines.forEach((line, k) => ctx.fillText(line, x, startY + k * lh));
  } else {
    ctx.fillStyle = INK;
    ctx.font = `italic 500 142px ${FONT.display}`;
    ctx.fillText('Fin.', x - 6, 380);
    ctx.fillStyle = RED;
    ctx.beginPath(); ctx.arc(x + 360, 328, 23, 0, Math.PI * 2); ctx.fill();
  }
  if (st.showDates && st.start) {
    ctx.fillStyle = '#38433f'; ctx.font = `600 19px ${FONT.ui}`;
    drawTracked(ctx, st.end && st.end !== st.start ? `${st.start.replaceAll('-', '.')}  —  ${st.end.replaceAll('-', '.')}` : st.start.replaceAll('-', '.'), x, 635, 1.9);
  }
  ctx.fillStyle = '#6d7671'; ctx.font = `500 17px ${FONT.ui}`;
  drawTracked(ctx, `尾声  ·  ${pad2(project.shots.length)} 页`, x, 676, 1.8);
  ctx.restore();
}

/* ------------------------------------------------------------------ */
/* Renderer                                                             */
/* ------------------------------------------------------------------ */

export class ProjectRenderer {
  constructor(project, photos) {
    this.project = project;
    this.photos = photos;
    this.images = new Map();
    this.imagePromises = new Map();
    this.imageUrls = [];
    this.backgrounds = new Map();
    this.stills = new Map();
    this.pending = new Map();
    this.epoch = 0;
    this.cacheLimit = 6;
  }

  invalidate() {
    this.epoch++;
    this.stills.clear();
    this.pending.clear();
  }

  close() {
    for (const u of this.imageUrls) {
      try { URL.revokeObjectURL(u); } catch (_) { /* ignore */ }
    }
    this.imageUrls = [];
    this.images.clear();
    this.imagePromises.clear();
    this.stills.clear();
    this.pending.clear();
  }

  setCacheLimit(limit) { this.cacheLimit = limit; }

  loadImage(id) {
    if (this.imagePromises.has(id)) return this.imagePromises.get(id);
    const photo = this.photos.get(id);
    if (!photo?.blob) return Promise.resolve(null);
    const promise = new Promise(resolve => {
      const u = URL.createObjectURL(photo.blob);
      this.imageUrls.push(u);
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => { this.images.set(id, img); resolve(img); };
      img.onerror = () => { this.imagePromises.delete(id); resolve(null); };
      img.src = u;
    });
    this.imagePromises.set(id, promise);
    return promise;
  }

  pageInfo(i) {
    const s = this.project.settings || {};
    const shots = this.project.shots || [];
    if (!shots.length) return null;
    if (i === 0) {
      if (!s.showCover) return null;
      let coverId = s.coverId || idsOf(shots[0])[0];
      if (!this.photos.has(coverId)) coverId = idsOf(shots[0])[0];
      return { kind: 'cover', i: 0, ids: [coverId] };
    }
    if (i >= 1 && i <= shots.length) return { kind: 'page', i, shot: shots[i - 1], ids: idsOf(shots[i - 1]) };
    if (i === shots.length + 1 && s.showEnd) return { kind: 'end', i, shot: shots[shots.length - 1], ids: [idsOf(shots[shots.length - 1])[0]] };
    return null;
  }

  background(theme) {
    if (!this.backgrounds.has(theme)) {
      const c = theme === 'film' ? makeFilmBackground() : theme === 'editorial' ? makeEditorialBackground() : makeJournalBackground();
      this.backgrounds.set(theme, c);
    }
    return this.backgrounds.get(theme);
  }

  async getStill(pageIndex, width = W) {
    const theme = this.project.settings?.theme || 'journal';
    if (!THEMES[theme]) return null;
    const key = `${this.epoch}|${theme}|${pageIndex}|${width}`;
    if (this.stills.has(key)) return this.stills.get(key);
    if (this.pending.has(key)) return this.pending.get(key);
    const epoch = this.epoch;
    const info = this.pageInfo(pageIndex);
    if (!info) return null;
    const task = (async () => {
      const imgs = [];
      for (const id of info.ids) imgs.push(await this.loadImage(id));
      if (epoch !== this.epoch) return null;
      const height = Math.round(width * H / W);
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.scale(width / W, width / W);
      ctx.drawImage(this.background(theme), 0, 0, W, H);
      const env = { ctx, images: this.images, project: this.project, photos: this.photos, theme };
      ctx.save();
      if (info.kind === 'cover') (theme === 'film' ? drawFilmCover : theme === 'editorial' ? drawEditorialCover : drawJournalCover)(env, imgs[0]);
      else if (info.kind === 'end') (theme === 'film' ? drawFilmEnding : theme === 'editorial' ? drawEditorialEnding : drawJournalEnding)(env, imgs[0]);
      else (theme === 'film' ? drawFilmPage : theme === 'editorial' ? drawEditorialPage : drawJournalPage)(env, info, imgs);
      ctx.restore();
      return canvas;
    })();
    this.pending.set(key, task);
    try {
      const canvas = await task;
      this.pending.delete(key);
      if (!canvas) return null;
      if (epoch === this.epoch) {
        this.stills.set(key, canvas);
        while (this.stills.size > this.cacheLimit) {
          const first = this.stills.keys().next().value;
          this.stills.delete(first);
        }
      }
      return canvas;
    } catch (e) {
      this.pending.delete(key);
      throw e;
    }
  }

  /**
   * 把时间线上的某一时刻画到目标画布。prev / current 在转场期间按主题混合：
   * 手写日记 = 轻推近淡入，胶片光阴 = 叠化，独立杂志 = 从左向右擦除。
   */
  async drawAtTime(ctx, time, width = W) {
    const seq = buildSequence(this.project);
    if (!seq.length) return null;
    const total = seq[seq.length - 1].end;
    const t = clamp(Number(time) || 0, 0, total);
    let idx = 0;
    for (let k = 0; k < seq.length; k++) if (seq[k].start <= t) idx = k;
    const row = seq[idx];
    const prev = idx > 0 ? seq[idx - 1] : null;
    const current = await this.getStill(row.i, width);
    if (!current) return null;
    const w = width, h = width * H / W;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const during = t - row.start;
    if (!prev || !row.enter || during >= row.enter) {
      ctx.drawImage(current, 0, 0, w, h);
    } else {
      const before = await this.getStill(prev.i, width);
      const blend = clamp(during / row.enter, 0, 1);
      const eased = blend * blend * (3 - 2 * blend);
      const theme = this.project.settings.theme;
      if (!before) ctx.drawImage(current, 0, 0, w, h);
      else if (theme === 'editorial') {
        ctx.drawImage(before, 0, 0, w, h);
        ctx.save();
        ctx.beginPath(); ctx.rect(0, 0, w * eased, h); ctx.clip();
        ctx.drawImage(current, 0, 0, w, h);
        ctx.restore();
      } else if (theme === 'film') {
        ctx.drawImage(before, 0, 0, w, h);
        ctx.globalAlpha = eased;
        ctx.drawImage(current, 0, 0, w, h);
        ctx.globalAlpha = 1;
      } else {
        ctx.drawImage(before, 0, 0, w, h);
        ctx.globalAlpha = eased;
        const s = 1 + .022 * (1 - eased);
        ctx.translate(w / 2, h / 2);
        ctx.scale(s, s);
        ctx.drawImage(current, -w / 2, -h / 2, w, h);
      }
    }
    ctx.restore();
    return row;
  }
}
