// Put this file in your bot's src/ folder (next to server.js).  Install once:  npm i @napi-rs/canvas
const path = require('node:path');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { AttachmentBuilder } = require('discord.js');

const DEFAULT_AVATAR = 'https://cdn.discordapp.com/embed/avatars/0.png';

// Same defaults/limits as the dashboard's Banner Editor (sizes are on a 1000px-wide canvas).
const LAYOUT_DEFAULTS = {
  avatar: { x: 50, y: 30, size: 140 },
  title:  { x: 50, y: 58, size: 56, color: '#ffffff' },
  name:   { x: 50, y: 72, size: 40, color: '' },
  sub:    { x: 50, y: 85, size: 26, color: '#e3e5e8' }
};

const num = (v, def, min, max) => {
  const n = Number(v);
  return v !== '' && v !== null && v !== undefined && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

function getLayout(item, key) {
  const d = LAYOUT_DEFAULTS[key];
  const l = (item.bannerLayout && item.bannerLayout[key]) || {};
  return {
    x: num(l.x, d.x, 0, 100),
    y: num(l.y, d.y, 0, 100),
    size: num(l.size, d.size, 8, 450),
    color: /^#[0-9a-fA-F]{6}$/.test(l.color || '') ? l.color : (d.color || '')
  };
}

const fillText = (t, v) => String(t || '')
  .replace(/\{server\}/gi, v.server)
  .replace(/\{username\}/gi, v.user)
  .replace(/\{user\}/gi, v.user)
  .replace(/\{count\}/gi, v.count)
  .replace(/\{mention\}/gi, '@' + v.user);

// Draw centred text at (x, y). Shrinks only if it would not fit inside the banner.
function drawText(ctx, text, { x, y, size, weight, color, spacing }, maxWidth) {
  let s = size;
  const set = () => {
    ctx.font = `${weight ? weight + ' ' : ''}${s}px sans-serif`;
    try { ctx.letterSpacing = spacing ? `${(s * spacing).toFixed(2)}px` : '0px'; } catch { /* older canvas */ }
  };
  set();
  while (ctx.measureText(text).width > maxWidth && s > 12) { s -= 2; set(); }
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y);
  try { ctx.letterSpacing = '0px'; } catch { /* ignore */ }
}

function resolveImageSource(raw, uploadsDir, resolveLocal) {
  const val = String(raw || '').trim();
  if (!val) return null;
  // Our own dashboard uploads are read straight from disk (no HTTP round trip)
  if (typeof resolveLocal === 'function') {
    try { const local = resolveLocal(val); if (local) return local; } catch { /* fall through */ }
  }
  if (/^https?:\/\//i.test(val)) return val;
  if (val.startsWith('/uploads/') && uploadsDir) return path.join(uploadsDir, path.basename(val));
  return null;
}

// Cover-fit with CSS-like background-position (px/py in %), then zoom around that same point.
function drawBackground(ctx, img, W, H, zoom, px, py) {
  const scale = Math.max(W / img.width, H / img.height);
  const w = img.width * scale, h = img.height * scale;
  const dx = (W - w) * (px / 100), dy = (H - h) * (py / 100);
  const ox = W * (px / 100), oy = H * (py / 100);
  ctx.save();
  ctx.translate(ox, oy); ctx.scale(zoom, zoom); ctx.translate(-ox, -oy);
  ctx.drawImage(img, dx, dy, w, h);
  ctx.restore();
}

function getAvatarUrl(member) {
  try {
    if (typeof member?.displayAvatarURL === 'function') {
      return member.displayAvatarURL({ extension: 'png', size: 256, forceStatic: true });
    }
    if (typeof member?.user?.displayAvatarURL === 'function') {
      return member.user.displayAvatarURL({ extension: 'png', size: 256, forceStatic: true });
    }
  } catch { /* fall through */ }
  return DEFAULT_AVATAR;
}

async function buildWelcomeBanner({ member, guild, item, uploadsDir, resolveLocal }) {
  const g = guild || member?.guild || {};
  const W = 1000;
  const H = Math.round(num(item.bannerHeight, 420, 200, 700));
  const canvas = createCanvas(W, H), ctx = canvas.getContext('2d');
  const color = /^#[0-9a-fA-F]{6}$/.test(item.color || '') ? item.color : '#00e5ff';
  const bgColor = /^#[0-9a-fA-F]{6}$/.test(item.bannerBgColor || '') ? item.bannerBgColor : '#111216';
  ctx.fillStyle = bgColor; ctx.fillRect(0, 0, W, H);

  // Background image: the dashboard's "Banner Background Image URL" (falls back to the old media URL)
  const bgSrc = resolveImageSource(item.bannerBgUrl, uploadsDir, resolveLocal) || resolveImageSource(item.mediaUrl, uploadsDir, resolveLocal);
  if (bgSrc) {
    try {
      const img = await loadImage(bgSrc);
      drawBackground(
        ctx, img, W, H,
        num(item.bgZoom, 100, 100, 300) / 100,
        num(item.bgPosX, 50, 0, 100),
        num(item.bgPosY, 50, 0, 100)
      );
      const dim = num(item.bgDim, 25, 0, 80) / 100;
      if (dim > 0) { ctx.fillStyle = `rgba(0,0,0,${dim})`; ctx.fillRect(0, 0, W, H); }
    } catch (e) { console.error('[WelcomeBanner] background failed:', e.message); }
  }

  const v = {
    server: g.name || 'Server',
    user: member?.displayName || member?.user?.globalName || member?.user?.username || member?.username || 'Member',
    count: String(g.memberCount ?? 1)
  };

  // Avatar
  if (item.showAvatar !== false) {
    const L = getLayout(item, 'avatar');
    const cx = W * L.x / 100, cy = H * L.y / 100, r = L.size / 2;
    let av = null;
    try { av = await loadImage(getAvatarUrl(member)); }
    catch (e) {
      console.error('[WelcomeBanner] avatar failed, using default:', e.message);
      try { av = await loadImage(DEFAULT_AVATAR); } catch { av = null; }
    }
    if (av) {
      ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.clip();
      ctx.drawImage(av, cx - r, cy - r, L.size, L.size); ctx.restore();
    }
    if (item.showRing !== false) {
      const bw = Math.max(4, L.size * 0.05);
      ctx.lineWidth = bw; ctx.strokeStyle = color;
      ctx.beginPath(); ctx.arc(cx, cy, r - bw / 2, 0, Math.PI * 2); ctx.stroke();
    }
  }

  // Text items
  const maxW = W - 40;
  const t = getLayout(item, 'title');
  drawText(ctx, fillText(item.bannerTitle || 'WELCOME', v),
    { x: W * t.x / 100, y: H * t.y / 100, size: t.size, weight: 'bold', color: t.color || '#ffffff', spacing: 0.08 }, maxW);
  const n = getLayout(item, 'name');
  drawText(ctx, fillText(item.bannerName || '{user}', v),
    { x: W * n.x / 100, y: H * n.y / 100, size: n.size, weight: 'bold', color: n.color || color }, maxW);
  const s = getLayout(item, 'sub');
  drawText(ctx, fillText(item.bannerText || 'TO OUR {server}', v),
    { x: W * s.x / 100, y: H * s.y / 100, size: s.size, weight: '', color: s.color || '#e3e5e8' }, maxW);

  return new AttachmentBuilder(canvas.toBuffer('image/png'), { name: 'welcome-banner.png' });
}
module.exports = { buildWelcomeBanner };