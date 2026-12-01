'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const u = require('./process-results.cjs');
const lib = require('./email-library.cjs');
const bc = require('./battlecard.cjs');
const {
  pause, normEmail, normalizeUkPhone, isJunkEmail, isGovOrPublicOrg,
  exclusionKeysForRaw, inArea, loadBoundary, atomicWrite, gitPushWithRetry
} = require('./gh-common.cjs');

const ROOT = path.resolve(__dirname, '..');
const WORK_DIR = path.join(ROOT, '_work');
fs.mkdirSync(WORK_DIR, { recursive: true });

const STATE_DIR = path.resolve(process.env.STATE_REPO_DIR || '_state');
const SLOT = String(process.env.WORKER_SLOT || '1');
const RUN_ID = String(process.env.GITHUB_RUN_ID || Date.now());
const MAX_MINUTES = Number(process.env.MAX_RUNTIME_MINUTES || 100);
const deadline = Date.now() + MAX_MINUTES * 60 * 1000;

let child = null;

function stopChild() {
  if (!child?.pid) return;
  try {
    spawnSync('pkill', ['-9', '-P', String(child.pid)], { stdio: 'ignore' });
    process.kill(child.pid, 'SIGKILL');
  } catch {
    try { process.kill(child.pid, 'SIGTERM'); } catch {}
  }
}

function cleanupTemp() {
  try { spawnSync('sh', ['-c', 'rm -rf /tmp/playwright_chromiumdev_profile-* 2>/dev/null'], { stdio: 'ignore' }); } catch {}
  try { spawnSync('pkill', ['-9', '-f', '[c]hrome-headless-shell'], { stdio: 'ignore' }); } catch {}
}

function resolveScraperBinary() {
  if (process.env.SCRAPER_BINARY && fs.existsSync(process.env.SCRAPER_BINARY)) return process.env.SCRAPER_BINARY;
  for (const c of [path.join(ROOT, 'bin/google-maps-scraper'), '/usr/local/bin/google-maps-scraper']) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Could not find bin/google-maps-scraper');
}

function scrape(job, file, cfg) {
  return new Promise((resolve, reject) => {
    const query = String(job.query);
    if (query.length > 200 || !Number.isFinite(Number(job.lat)) || !Number.isFinite(Number(job.lon))) {
      return reject(new Error('Invalid job'));
    }
    const input = path.join(WORK_DIR, job.id + '.txt');
    fs.writeFileSync(input, query + '\n');

    const env = { ...process.env, DISABLE_TELEMETRY: '1' };
    delete env.PLAYWRIGHT_INSTALL_ONLY;

    const args = [
      '-c', String(cfg.scrapeConcurrency || process.env.SCRAPE_CONCURRENCY || 4),
      '-browser-pool-size', String(cfg.scrapeBrowserPool || process.env.SCRAPE_BROWSER_POOL || 2),
      '-pages-per-browser', String(cfg.scrapePagesPerBrowser || process.env.SCRAPE_PAGES_PER_BROWSER || 2),
      '-lang', 'en',
      '-json',
      '-resume',
      '-input', input,
      '-results', file,
      '-geo', job.lat + ',' + job.lon,
      '-zoom', '14',
      '-depth', String(cfg.scrapeDepth || process.env.SCRAPE_DEPTH || 3),
      '-exit-on-inactivity', '90s'
    ];

    let buffer = '', blocked = false, timedOut = false;
    const binPath = resolveScraperBinary();
    child = spawn(binPath, args, { cwd: ROOT, env });
    const timer = setTimeout(() => { timedOut = true; stopChild(); }, 6 * 60 * 1000);

    const consume = b => {
      buffer = (buffer + b.toString()).slice(-8000);
      if (/captcha|unusual traffic|too many requests|rate.?limit|status(?:code)?[ :=]+(?:403|429)\b/i.test(buffer)) {
        blocked = true;
        stopChild();
      }
    };
    child.stdout.on('data', consume);
    child.stderr.on('data', consume);
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(timer);
      child = null;
      resolve({ code, blocked, timedOut });
    });
  });
}

(async () => {
  const shardPath = path.join(STATE_DIR, 'active-shards', `shard-${SLOT}.json`);
  if (!fs.existsSync(shardPath)) {
    console.log(`No shard file for slot ${SLOT}; exiting.`);
    return;
  }
  const shardJobs = JSON.parse(fs.readFileSync(shardPath, 'utf8'));
  const cfg = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'state', 'config.json'), 'utf8'));
  const exclData = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'state', 'exclusions.json'), 'utf8'));
  const exclusions = new Set(exclData.keys || []);
  const boundary = loadBoundary(ROOT);

  console.log(`[Slot ${SLOT}] Starting ${shardJobs.length} jobs (Known exclusions: ${exclusions.size})`);

  const completedJobIds = [];
  const failedJobIds = [];
  const unfinishedJobs = [];
  const newExclusions = [];
  const newFullLeads = [];
  const mxCache = {};
  let rawCount = 0;
  let blocked = false;

  for (let i = 0; i < shardJobs.length; i++) {
    const job = shardJobs[i];
    if (blocked || Date.now() >= deadline) {
      unfinishedJobs.push(...shardJobs.slice(i));
      break;
    }

    console.log(`[Slot ${SLOT}] (${i + 1}/${shardJobs.length}) ${job.query} @ ${job.lat},${job.lon}`);
    const outFile = path.join(WORK_DIR, job.id + '.jsonl');
    let result;
    try {
      result = await scrape(job, outFile, cfg);
    } catch (e) {
      console.error(`[Slot ${SLOT}] Scrape error on ${job.id}: ${e.message}`);
      failedJobIds.push(job.id);
      continue;
    }

    if (result.blocked) {
      console.warn(`[Slot ${SLOT}] Access restriction detected! Stopping slot cleanly.`);
      blocked = true;
      unfinishedJobs.push(...shardJobs.slice(i));
      break;
    }

    const rawRows = [];
    if (fs.existsSync(outFile)) {
      for (const line of fs.readFileSync(outFile, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          if (r.title && !r._seed && inArea(r, boundary) && !/permanently.*closed|closed_permanently/i.test(r.status || '')) {
            const keys = exclusionKeysForRaw(r);
            if (!keys.some(k => exclusions.has(k))) {
              rawRows.push(r);
              for (const k of keys) {
                exclusions.add(k);
                newExclusions.push(k);
              }
            }
          }
        } catch {}
      }
      try { fs.unlinkSync(outFile); } catch {}
    }
    try { fs.unlinkSync(path.join(WORK_DIR, job.id + '.txt')); } catch {}
    cleanupTemp();

    rawCount += rawRows.length;

    // Parallel email enrichment (8x) for businesses with website + valid UK phone
    const enrichConcurrency = 8;
    for (let j = 0; j < rawRows.length; j += enrichConcurrency) {
      const chunk = rawRows.slice(j, j + enrichConcurrency);
      await Promise.all(chunk.map(async raw => {
        const normRec = u.normalise(raw, new Date().toISOString());
        const ph = normalizeUkPhone(normRec.phone);
        if (!ph || !normRec.website) return;

        let email = '', siteSignals = {};
        try {
          const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Enrich timeout (7s)')), 7000));
          const check = await Promise.race([lib.enrich(normRec, mxCache), timeoutPromise]);
          siteSignals = check.siteSignals || {};
          if (check.status === 'found') email = normEmail(check.email);
        } catch {}

        if (!email || isJunkEmail(email) || exclusions.has('email:' + email)) return;
        if (isGovOrPublicOrg(email, normRec.website, normRec.business_name, normRec.category)) return;

        exclusions.add('email:' + email);
        newExclusions.push('email:' + email);

        const card = bc.generateBattlecard(normRec, siteSignals);
        newFullLeads.push({
          businessName: normRec.business_name,
          category: normRec.category || card.serviceKeyword,
          email,
          phone: ph.ukLocal,
          phoneE164: ph.e164,
          isMobile: ph.isMob,
          website: normRec.website,
          cms: card.siteSignals.cms,
          mapsUrl: normRec.google_maps_url,
          address: normRec.address,
          town: card.town,
          postcode: normRec.postcode,
          rating: normRec.rating !== '' && normRec.rating !== null ? String(normRec.rating) : '0',
          reviewCount: normRec.review_count !== '' && normRec.review_count !== null ? String(normRec.review_count) : '0',
          placeId: normRec.place_id || '',
          collectedAt: new Date().toISOString()
        });
      }));
    }

    if (result.code === 0 || (result.timedOut && rawRows.length > 0)) {
      completedJobIds.push(job.id);
    } else {
      failedJobIds.push(job.id);
    }
    await pause(500);
  }

  const inboxFile = path.join('inbox', `run-${RUN_ID}-slot-${SLOT}.json`);
  atomicWrite(path.join(STATE_DIR, inboxFile), {
    slot: SLOT,
    runId: RUN_ID,
    at: new Date().toISOString(),
    blocked,
    rawCount,
    completedJobIds,
    failedJobIds,
    unfinishedJobIds: unfinishedJobs.map(j => j.id),
    newExclusions,
    newFullLeads
  });

  console.log(`[Slot ${SLOT}] Summary: completed=${completedJobIds.length}, failed=${failedJobIds.length}, unfinished=${unfinishedJobs.length}, rawNew=${rawCount}, newFullLeads=${newFullLeads.length}`);
  await gitPushWithRetry(STATE_DIR, [inboxFile], `Slot ${SLOT} run ${RUN_ID}: ${completedJobIds.length} jobs, ${newFullLeads.length} full leads`);
})();
