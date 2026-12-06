'use strict';
const fs = require('fs');
const path = require('path');
const { atomicWrite, gitPushWithRetry } = require('./gh-common.cjs');

(async () => {
  const stateDir = path.resolve(process.env.STATE_REPO_DIR || '_state');
  const configPath = path.join(stateDir, 'state', 'config.json');
  const queuePath = path.join(stateDir, 'state', 'jobs-queue.json');
  const weeklyPath = path.join(stateDir, 'state', 'weekly-report-state.json');
  const shardsDir = path.join(stateDir, 'active-shards');

  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const queue = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
  const weekly = fs.existsSync(weeklyPath) ? JSON.parse(fs.readFileSync(weeklyPath, 'utf8')) : {};

  // Check if weekly report is due (Monday >= 04:00 UTC and >= 5.5 days elapsed, >= 7 days elapsed, or forced)
  const now = new Date();
  const lastSent = Number(weekly.lastSentAt || 0);
  const daysSince = (Date.now() - lastSent) / 86400000;
  const isMondayDue = now.getUTCDay() === 1 && now.getUTCHours() >= 4 && daysSince >= 5.5;
  const forceWeekly = process.env.FORCE_WEEKLY_REPORT === 'true';
  const sendWeekly = forceWeekly || !lastSent || daysSince >= 7 || isMondayDue;

  const setOut = (k, v) => {
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
    console.log(`OUTPUT ${k}=${v}`);
  };

  setOut('send_weekly', sendWeekly ? 'true' : 'false');

  if (config.paused) {
    console.log(`Collection is paused (${config.pausedReason || 'manual pause'}). Skipping scrape.`);
    setOut('should_run', 'false');
    return;
  }

  if (!Array.isArray(queue) || queue.length === 0) {
    console.log('Cambridgeshire queue is empty (0 remaining jobs). Auto-pausing for further instructions.');
    config.paused = true;
    config.pausedReason = 'Cambridgeshire completed — paused for further instructions';
    atomicWrite(configPath, config);
    await gitPushWithRetry(stateDir, ['state/config.json'], 'Auto-pause: Cambridgeshire queue empty');
    setOut('should_run', 'false');
    return;
  }

  const slots = Number(process.env.WORKER_SLOTS || 4);
  const maxPerSlot = Number(process.env.MAX_JOBS_PER_SLOT || config.maxJobsPerSlot || 30);
  const batch = queue.slice(0, slots * maxPerSlot);

  fs.rmSync(shardsDir, { recursive: true, force: true });
  fs.mkdirSync(shardsDir, { recursive: true });

  const shards = Array.from({ length: slots }, () => []);
  batch.forEach((job, idx) => shards[idx % slots].push(job));

  for (let i = 0; i < slots; i++) {
    atomicWrite(path.join(shardsDir, `shard-${i + 1}.json`), shards[i]);
  }

  console.log(`Prepared ${batch.length} jobs across ${slots} shards (Total queued in state: ${queue.length}).`);
  await gitPushWithRetry(stateDir, ['active-shards'], `Prepare shards (${batch.length} jobs)`);
  setOut('should_run', 'true');
})();
