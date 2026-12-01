'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const pause = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const normEmail = e => String(e || '').trim().toLowerCase();
const normName = n => String(n || '').toLowerCase().replace(/&amp;/g, 'and').replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
const stripPrefix = v => { const s = String(v ?? ''); return s.startsWith("'") ? s.slice(1) : s; };

function atomicWrite(p, v) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, typeof v === 'string' ? v : JSON.stringify(v, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

function normalizeUkPhone(raw) {
  const s = stripPrefix(raw).trim();
  if (!s || /\d\.\d+e\+\d+/i.test(s)) return null;
  for (const part of s.split(/[;,/|]+/)) {
    let digits = part.replace(/\D/g, '');
    if (!digits) continue;
    if (digits.startsWith('0044')) digits = '0' + digits.slice(4);
    else if (digits.startsWith('44') && digits.length >= 11) digits = '0' + digits.slice(2);
    else if (!digits.startsWith('0') && /^[12378]\d{8,9}$/.test(digits)) digits = '0' + digits;
    if (/^0[12378]\d{8,9}$/.test(digits)) {
      return { ukLocal: digits, e164: '+44' + digits.slice(1), norm: digits.slice(1), isMob: digits.startsWith('07') };
    }
  }
  return null;
}

function isJunkEmail(email) {
  const e = normEmail(email);
  if (!/^[a-z0-9][a-z0-9._%+\-]*@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(e)) return true;
  return [
    'noreply', 'no-reply', 'donotreply', 'do-not-reply', 'example.com', 'example.org',
    'wixpress.com', 'sentry.io', 'sentry-next.wixpress.com', 'squarespace.com', 'godaddy.com',
    'cloudflare', 'u003e', 'u003c', 'test@', 'email@email', 'name@domain', 'info@domain',
    '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.css', '.js'
  ].some(b => e.includes(b));
}

function isGovOrPublicOrg(email, website, bName, category) {
  const e = normEmail(email);
  const w = String(website || '').toLowerCase();
  const n = String(bName || '').toLowerCase();
  const c = String(category || '').toLowerCase();
  const govDomainRe = /\.(gov|nhs|police|mod|parliament|mil)\.[a-z]{2,}(\.[a-z]{2,})?$|\.(gov|mil)(\/|$)/i;
  const emailDomain = e.split('@')[1] || '';
  if (govDomainRe.test(emailDomain) || govDomainRe.test(w)) return true;
  if (/(parish|town|city|county|district|borough)council/i.test(emailDomain + ' ' + w)) return true;
  if (/\b(city council|county council|district council|borough council|parish council|town council|local government|government office|constabulary|police station|magistrates|courthouse|hmrc|nhs trust|nhs foundation)\b/i.test(n + ' ' + c)) return true;
  if (/^clerk@.*council/i.test(e)) return true;
  return false;
}

function exclusionKeysForRaw(r, email = '') {
  const a = r.complete_address || {};
  let site = '';
  try {
    site = new URL(r.web_site || r.website || r.Website).hostname.toLowerCase().replace(/^www\./, '');
  } catch {}
  let phone = String(r.phone || r['Phone Number'] || '').replace(/\D/g, '').replace(/^0044/, '0').replace(/^44/, '0');
  const title = r.title || r.business_name || r['Business Name'];
  const postcode = a.postal_code || r.postcode || r.Postcode;
  return [
    r.place_id && 'place:' + r.place_id,
    r.cid && 'cid:' + r.cid,
    r.data_id && 'data:' + r.data_id,
    site && 'site:' + site,
    phone && 'phone:' + phone,
    title && postcode && 'name-postcode:' + norm(title) + ':' + norm(postcode),
    email && 'email:' + normEmail(email)
  ].filter(Boolean);
}

function ring(x, y, a) {
  let c = false;
  for (let i = 0, j = a.length - 1; i < a.length; j = i++) {
    const [xi, yi] = a[i], [xj, yj] = a[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}

function inArea(r, b) {
  const x = Number(r.longitude ?? r.longtitude);
  const y = Number(r.latitude);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !y) return false;
  if (!b?.features) return true;
  return b.features.some(f => (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates).some(p => ring(x, y, p[0]) && !p.slice(1).some(a => ring(x, y, a))));
}

function loadBoundary(repoRoot) {
  const p = path.join(repoRoot, 'config', 'boundary.geojson');
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
}

async function gitPushWithRetry(repoDir, pathsToAdd, message, maxAttempts = 8) {
  const pathArgs = pathsToAdd.map(p => `"${p}"`).join(' ');
  execSync('git config user.name "dragdigitalofficial"', { cwd: repoDir });
  execSync('git config user.email "dragdigitalofficial@gmail.com"', { cwd: repoDir });
  execSync(`git add -A ${pathArgs}`, { cwd: repoDir });
  const status = execSync('git status --porcelain', { cwd: repoDir, encoding: 'utf8' }).trim();
  if (!status) {
    console.log('Nothing changed in state repo; skipping push.');
    return false;
  }
  execSync(`git commit -m "${message.replace(/"/g, "'")}"`, { cwd: repoDir });
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      execSync('git push origin gh-state', { cwd: repoDir, stdio: 'pipe' });
      console.log(`Pushed state commit cleanly on attempt ${attempt}: ${message}`);
      return true;
    } catch (err) {
      if (attempt === maxAttempts) throw new Error(`git push failed after ${maxAttempts} attempts: ${err.message}`);
      console.warn(`Push collision (attempt ${attempt}/${maxAttempts}), rebasing & retrying...`);
      await pause(1500 + Math.floor(Math.random() * 2500));
      execSync('git pull --rebase origin gh-state', { cwd: repoDir, stdio: 'pipe' });
    }
  }
  return true;
}

module.exports = {
  pause, norm, normEmail, normName, stripPrefix, atomicWrite,
  normalizeUkPhone, isJunkEmail, isGovOrPublicOrg, exclusionKeysForRaw,
  inArea, loadBoundary, gitPushWithRetry
};
