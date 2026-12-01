'use strict';
const fs = require('fs');
const path = require('path');
const bc = require('./battlecard.cjs');
const {
  pause, normEmail, normName, normalizeUkPhone, isJunkEmail, isGovOrPublicOrg,
  exclusionKeysForRaw, atomicWrite, gitPushWithRetry
} = require('./gh-common.cjs');

const STATE_DIR = path.resolve(process.env.STATE_REPO_DIR || '_state');
const RUN_ID = String(process.env.GITHUB_RUN_ID || '');
const SCRAPE_RAN = process.env.SCRAPE_RAN === 'true';
const SEND_WEEKLY = process.env.SEND_WEEKLY === 'true';

const GHL_TOKEN = process.env.GHL_TOKEN;
const GHL_LOC = process.env.GHL_LOC || '5GfNWkC8e9jx14UfhFJO';
const GHL_WORKFLOW_ID = process.env.GHL_WORKFLOW_ID || '8d9271bd-1ca0-4695-b181-846490450f23';
const REPORT_TO = process.env.REPORT_TO || 'admin@bamplify.io';
const REPORT_FROM = process.env.REPORT_FROM || 'sean@cambslist.uk';

const CUSTOM_FIELDS = {
  businessCategory: 'TJKW9v8xefKPFsfWClOI',
  callerPitchSummary: 'dI6mV46EIEwZVOVCNMYn',
  callerPainPoints: 'u465fYBEbO0SamJ6dH4Q',
  googleMapsUrl: 'nhYUeZWm4NzFHvXtqUm4',
  yourWebsite: '5KBIWs6SRw4FHjcFfk0l',
  cambslistUrl: 'RAKfMhOmaUrvyKjWPilQ'
};

async function ghlRequest(method, endpoint, body, retries = 4) {
  if (!GHL_TOKEN) throw new Error('Missing GHL_TOKEN secret');
  const url = endpoint.startsWith('http') ? endpoint : `https://services.leadconnectorhq.com${endpoint}`;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${GHL_TOKEN}`,
          Version: '2021-07-28',
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(25000)
      });
      if (res.status === 429 || res.status >= 500) {
        const txt = await res.text();
        if (attempt === retries - 1) throw new Error(`GHL ${res.status}: ${txt.slice(0, 300)}`);
        await pause(1500 * (attempt + 1));
        continue;
      }
      const txt = await res.text();
      if (!res.ok) throw new Error(`GHL ${res.status} (${method} ${endpoint}): ${txt.slice(0, 300)}`);
      return txt ? JSON.parse(txt) : {};
    } catch (err) {
      if (attempt === retries - 1) throw err;
      await pause(1200 * (attempt + 1));
    }
  }
}

async function fetchAllLiveGhlContacts() {
  const contacts = [];
  let url = `https://services.leadconnectorhq.com/contacts/?locationId=${GHL_LOC}&limit=100`;
  while (url) {
    const data = await ghlRequest('GET', url);
    if (Array.isArray(data.contacts) && data.contacts.length > 0) contacts.push(...data.contacts);
    else break;
    const nextUrl = data.meta?.nextPageUrl || null;
    if (!nextUrl || nextUrl === url) break;
    url = nextUrl.startsWith('http://') ? nextUrl.replace('http://', 'https://') : nextUrl;
  }
  return contacts;
}

function fmtNum(n) { return Number(n || 0).toLocaleString('en-US'); }
function deltaStr(curr, prev) {
  if (prev === undefined || prev === null) return '—';
  const d = Number(curr) - Number(prev);
  return (d >= 0 ? '+' : '') + fmtNum(d);
}

async function maybeSendWeeklyReport({ stats, queueLen, exclLen, pendingLen, config, pushedState, weeklyState, ghlTotalLive }) {
  if (!SEND_WEEKLY) return;
  const now = Date.now();
  const cutoff = weeklyState?.lastSentAt ? Number(weeklyState.lastSentAt) : (now - 7 * 86400000);
  const recentBatches = (pushedState.history || []).filter(h => new Date(h.at).getTime() > cutoff);
  const leadsAddedPeriod = recentBatches.reduce((sum, h) => sum + Number(h.pushedCount || 0), 0);
  const allAutoLeads = (pushedState.history || []).reduce((sum, h) => sum + Number(h.pushedCount || 0), 0);

  const jobsDone = Number(stats.jobsDone || 0);
  const jobsTotal = jobsDone + queueLen;
  const pctDone = jobsTotal > 0 ? ((jobsDone / jobsTotal) * 100).toFixed(1) : '100.0';
  const dateLabel = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  const windowLabel = weeklyState?.lastSentAt
    ? `Since ${new Date(weeklyState.lastSentAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}`
    : 'Last 7 Days';

  const batchRowsHtml = recentBatches.length > 0
    ? recentBatches.map(h => {
        const dt = new Date(h.at).toLocaleString('en-GB', { timeZone: 'Asia/Karachi', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
        const label = h.batchNum ? `Batch #${h.batchNum}` : 'Batches #4–6';
        return `<tr>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${label}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${dt} PKT</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;font-weight:600;color:#059669;">+${fmtNum(h.pushedCount)}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${fmtNum(h.failCount || 0)}</td>
        </tr>`;
      }).join('')
    : `<tr><td colspan="4" style="padding:10px 12px;color:#6b7280;">No new 100-lead batches crossed threshold during this window.</td></tr>`;

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;color:#111827;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;">
    <div style="background:#0f172a;color:#ffffff;padding:20px 24px;">
      <div style="font-size:12px;text-transform:uppercase;letter-spacing:1px;color:#38bdf8;">Cambslist × Bamplify Automation (GitHub Cloud)</div>
      <h2 style="margin:6px 0 0;font-size:20px;">Weekly Scraper &amp; GoHighLevel Report (${dateLabel})</h2>
    </div>
    <div style="padding:20px 24px;">
      <p style="margin-top:0;color:#374151;font-size:14px;">Automated weekly status summary (${windowLabel}):</p>
      <table style="width:100%;border-collapse:collapse;margin-bottom:20px;">
        <tr>
          <td style="width:50%;padding:12px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:8px;">
            <div style="font-size:12px;color:#065f46;">Added to GHL (${windowLabel})</div>
            <div style="font-size:24px;font-weight:700;color:#047857;margin-top:4px;">+${fmtNum(leadsAddedPeriod)}</div>
            <div style="font-size:12px;color:#065f46;margin-top:2px;">Total live in GHL: <strong>${fmtNum(ghlTotalLive)}</strong> (${weeklyState ? deltaStr(ghlTotalLive, weeklyState.lastTotalGhl) + ' net' : 'all-time'})</div>
          </td>
          <td style="width:8px;"></td>
          <td style="width:50%;padding:12px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;">
            <div style="font-size:12px;color:#1e40af;">Total Businesses Scraped</div>
            <div style="font-size:24px;font-weight:700;color:#1d4ed8;margin-top:4px;">${fmtNum(stats.totalScraped)}</div>
            <div style="font-size:12px;color:#1e40af;margin-top:2px;">${weeklyState ? deltaStr(stats.totalScraped, weeklyState.lastTotalScraped) + ' new this period' : 'Cambridgeshire &amp; Peterborough'}</div>
          </td>
        </tr>
      </table>
      <h3 style="font-size:15px;margin:0 0 10px;color:#111827;">Scraper &amp; Pipeline Health</h3>
      <table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:20px;">
        <tr style="background:#f9fafb;"><td style="padding:8px 12px;border:1px solid #e5e7eb;">Cambridgeshire Grid Progress</td><td style="padding:8px 12px;border:1px solid #e5e7eb;font-weight:600;">${fmtNum(jobsDone)} done / ${fmtNum(queueLen)} queued (${pctDone}% complete)</td></tr>
        <tr><td style="padding:8px 12px;border:1px solid #e5e7eb;">Jobs Done (${windowLabel})</td><td style="padding:8px 12px;border:1px solid #e5e7eb;font-weight:600;">${weeklyState ? deltaStr(jobsDone, weeklyState.lastJobsDone) : fmtNum(jobsDone)}</td></tr>
        <tr style="background:#f9fafb;"><td style="padding:8px 12px;border:1px solid #e5e7eb;">Unpushed Full Leads in Queue</td><td style="padding:8px 12px;border:1px solid #e5e7eb;font-weight:600;">${fmtNum(pendingLen)} (Next batch: #${pushedState.nextBatchNumber})</td></tr>
        <tr><td style="padding:8px 12px;border:1px solid #e5e7eb;">Unique Duplicate Exclusions</td><td style="padding:8px 12px;border:1px solid #e5e7eb;font-weight:600;">${fmtNum(exclLen)}</td></tr>
        <tr style="background:#f9fafb;"><td style="padding:8px 12px;border:1px solid #e5e7eb;">Pipeline Status</td><td style="padding:8px 12px;border:1px solid #e5e7eb;font-weight:600;">${config.paused ? `PAUSED (${config.pausedReason || 'Done'})` : 'ACTIVE (100% GitHub Actions)'}</td></tr>
      </table>
      <h3 style="font-size:15px;margin:0 0 10px;color:#111827;">Automated GHL Batches Pushed (${windowLabel})</h3>
      <table style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #e5e7eb;">
        <thead><tr style="background:#f3f4f6;text-align:left;"><th style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">Batch</th><th style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">Time</th><th style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">Enrolled</th><th style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">Errors</th></tr></thead>
        <tbody>${batchRowsHtml}</tbody>
      </table>
      <p style="font-size:12px;color:#6b7280;margin:18px 0 0;">Cumulative leads auto-enrolled since launch: <strong>${fmtNum(allAutoLeads)}</strong>.</p>
    </div>
  </div>`;

  const search = await ghlRequest('GET', `/contacts/?locationId=${GHL_LOC}&query=${encodeURIComponent(REPORT_TO)}`);
  let contactId = (search.contacts || []).find(c => String(c.email || '').toLowerCase() === REPORT_TO.toLowerCase())?.id;
  if (!contactId) {
    const up = await ghlRequest('POST', '/contacts/upsert', { locationId: GHL_LOC, name: 'Bamplify Admin', email: REPORT_TO });
    contactId = up.contact?.id;
  }
  const subject = `Weekly Cambslist Report (${dateLabel}): +${fmtNum(leadsAddedPeriod)} Added to GHL | ${fmtNum(ghlTotalLive)} Total`;
  const sendRes = await ghlRequest('POST', '/conversations/messages', {
    type: 'Email', contactId, emailFrom: REPORT_FROM, emailTo: REPORT_TO, subject, html
  });
  console.log('Weekly email sent to', REPORT_TO, sendRes.emailMessageId || sendRes.messageId);

  weeklyState.lastSentAt = now;
  weeklyState.lastTotalGhl = ghlTotalLive;
  weeklyState.lastTotalScraped = Number(stats.totalScraped || 0);
  weeklyState.lastJobsDone = jobsDone;
  weeklyState.lastExclusions = exclLen;
}

(async () => {
  const sDir = path.join(STATE_DIR, 'state');
  const configPath = path.join(sDir, 'config.json');
  const queuePath = path.join(sDir, 'jobs-queue.json');
  const exclPath = path.join(sDir, 'exclusions.json');
  const pendingPath = path.join(sDir, 'pending-full-leads.json');
  const pushedPath = path.join(sDir, 'ghl-pushed-state.json');
  const weeklyPath = path.join(sDir, 'weekly-report-state.json');
  const statsPath = path.join(sDir, 'stats.json');

  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  let queue = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
  const exclData = JSON.parse(fs.readFileSync(exclPath, 'utf8'));
  const exclSet = new Set(exclData.keys || []);
  let pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  const pushedState = JSON.parse(fs.readFileSync(pushedPath, 'utf8'));
  const weeklyState = fs.existsSync(weeklyPath) ? JSON.parse(fs.readFileSync(weeklyPath, 'utf8')) : {};
  const stats = JSON.parse(fs.readFileSync(statsPath, 'utf8'));

  // 1. Merge slot inbox files if scraping ran
  const inboxDir = path.join(STATE_DIR, 'inbox');
  const completedSet = new Set();
  const failedCounts = new Map();
  let blockedAny = false;
  let addedFullCount = 0;

  if (SCRAPE_RAN && fs.existsSync(inboxDir)) {
    const files = fs.readdirSync(inboxDir).filter(f => f.startsWith(`run-${RUN_ID}-`) && f.endsWith('.json'));
    for (const f of files) {
      const payload = JSON.parse(fs.readFileSync(path.join(inboxDir, f), 'utf8'));
      if (payload.blocked) blockedAny = true;
      stats.totalScraped = Number(stats.totalScraped || 0) + Number(payload.rawCount || 0);
      for (const id of (payload.completedJobIds || [])) completedSet.add(id);
      for (const id of (payload.failedJobIds || [])) failedCounts.set(id, (failedCounts.get(id) || 0) + 1);
      for (const k of (payload.newExclusions || [])) exclSet.add(k);
      for (const l of (payload.newFullLeads || [])) {
        pending.push(l);
        addedFullCount++;
      }
      fs.unlinkSync(path.join(inboxDir, f));
    }

    // Remove active-shards directory after merge
    fs.rmSync(path.join(STATE_DIR, 'active-shards'), { recursive: true, force: true });

    const nextQueue = [];
    for (const job of queue) {
      if (completedSet.has(job.id)) {
        stats.jobsDone = Number(stats.jobsDone || 0) + 1;
        continue;
      }
      if (failedCounts.has(job.id)) {
        const nextAtt = Number(job.attempts || 0) + 1;
        if (nextAtt >= 4) {
          stats.jobsFailed = Number(stats.jobsFailed || 0) + 1;
          continue;
        }
        nextQueue.push({ ...job, attempts: nextAtt });
        continue;
      }
      nextQueue.push(job);
    }
    queue = nextQueue;

    if (blockedAny) {
      config.paused = true;
      config.pausedReason = 'Access restriction detected by GitHub runner; paused safely';
    }
    console.log(`Merged inbox: completed=${completedSet.size}, newFullLeads=${addedFullCount}, remainingJobs=${queue.length}`);
  }

  // 2. Fetch live GHL contacts & deduplicate pending queue
  let ghlTotalLive = Number(stats.ghlTotalAdded || 0);
  if (GHL_TOKEN && (pending.length > 0 || SEND_WEEKLY)) {
    const liveGhl = await fetchAllLiveGhlContacts();
    ghlTotalLive = liveGhl.length;
    stats.ghlTotalAdded = ghlTotalLive;

    const exEmails = new Set((pushedState.pushedEmails || []).map(normEmail));
    const exPhones = new Set(pushedState.pushedPhones || []);
    const exNames = new Set(pushedState.pushedNames || []);

    for (const c of liveGhl) {
      if (c.email) exEmails.add(normEmail(c.email));
      const p = normalizeUkPhone(c.phone); if (p) exPhones.add(p.norm);
      if (c.companyName) exNames.add(normName(c.companyName));
      if (c.contactName) exNames.add(normName(c.contactName));
    }

    const cleanPending = [];
    const seenE = new Set(), seenP = new Set(), seenN = new Set();
    for (const l of pending) {
      const email = normEmail(l.email);
      const ph = normalizeUkPhone(l.phone || l.phoneE164);
      const bName = String(l.businessName || '').trim();
      const nName = normName(bName);
      if (!email || isJunkEmail(email) || !ph || !bName || !nName || isGovOrPublicOrg(email, l.website, bName, l.category)) continue;
      if (exEmails.has(email) || exPhones.has(ph.norm) || exNames.has(nName)) continue;
      if (seenE.has(email) || seenP.has(ph.norm) || seenN.has(nName)) continue;
      seenE.add(email); seenP.add(ph.norm); seenN.add(nName);
      cleanPending.push({ ...l, email, ph, nName });
    }

    const batchSize = Number(config.batchSize || 100);
    console.log(`Clean deduplicated full leads queued for GHL: ${cleanPending.length} (Threshold: ${batchSize})`);

    while (cleanPending.length >= batchSize) {
      const batchNum = Number(pushedState.nextBatchNumber || 19);
      const slice = cleanPending.splice(0, batchSize);
      let pushedCount = 0, existingCount = 0, failCount = 0;

      console.log(`Pushing Batch #${batchNum} (${slice.length} leads) to GHL...`);
      for (const lead of slice) {
        const ratingNum = Number(lead.rating || 0);
        const isUnder4 = !lead.rating || !Number.isFinite(ratingNum) || ratingNum <= 0 || ratingNum < 4.0;
        const tags = [
          `batch ${batchNum}`,
          isUnder4 ? 'less than 4' : '4+',
          'has-email',
          lead.ph.isMob ? 'mobile-mctb' : 'landline'
        ];
        const card = bc.generateBattlecard({
          business_name: lead.businessName,
          category: lead.category,
          phone: lead.ph.ukLocal,
          website: lead.website,
          address: lead.address,
          town: lead.town,
          postcode: lead.postcode,
          rating: lead.rating,
          review_count: lead.reviewCount
        }, { cms: lead.cms });

        const cambslistUrl = `https://cambslist.co.uk/business-listing/${bc.slugify(lead.businessName)}/`;
        const customFields = [
          { id: CUSTOM_FIELDS.businessCategory, fieldValue: lead.category || card.serviceKeyword },
          { id: CUSTOM_FIELDS.callerPitchSummary, fieldValue: card.callerPitchSummary },
          { id: CUSTOM_FIELDS.callerPainPoints, fieldValue: card.callerPainPoints },
          { id: CUSTOM_FIELDS.cambslistUrl, fieldValue: cambslistUrl }
        ];
        if (lead.mapsUrl) customFields.push({ id: CUSTOM_FIELDS.googleMapsUrl, fieldValue: lead.mapsUrl });
        if (lead.website) customFields.push({ id: CUSTOM_FIELDS.yourWebsite, fieldValue: lead.website });

        try {
          const upRes = await ghlRequest('POST', '/contacts/upsert', {
            locationId: GHL_LOC,
            name: lead.businessName,
            companyName: lead.businessName,
            email: lead.email,
            phone: lead.ph.e164,
            website: lead.website || undefined,
            address1: lead.address || undefined,
            city: lead.town || undefined,
            postalCode: lead.postcode || undefined,
            country: 'GB',
            source: 'Cambslist GitHub Auto-Batch',
            tags,
            customFields
          });
          const contactId = upRes?.contact?.id;
          const isNew = upRes?.new !== false;
          if (!contactId) throw new Error('No contact ID returned');

          pushedState.pushedEmails.push(lead.email);
          pushedState.pushedPhones.push(lead.ph.norm);
          pushedState.pushedNames.push(lead.nName);
          for (const k of exclusionKeysForRaw({
            title: lead.businessName,
            website: lead.website,
            phone: lead.ph.ukLocal,
            postcode: lead.postcode,
            place_id: lead.placeId
          }, lead.email)) {
            exclSet.add(k);
          }

          if (isNew) {
            await ghlRequest('POST', `/contacts/${contactId}/notes`, { body: card.ghlBattlecardNote });
            await ghlRequest('POST', `/contacts/${contactId}/workflow/${GHL_WORKFLOW_ID}`, {});
            pushedCount++;
            ghlTotalLive++;
          } else {
            existingCount++;
          }
          await pause(350);
        } catch (err) {
          failCount++;
          console.error(`[Batch #${batchNum} ERROR] ${lead.businessName}:`, err.message);
        }
      }

      pushedState.nextBatchNumber = batchNum + 1;
      pushedState.history.push({
        at: new Date().toISOString(),
        mode: 'github-auto-batch',
        batchNum,
        pushedCount,
        existingCount,
        failCount
      });
      console.log(`Completed Batch #${batchNum}:`, { pushedCount, existingCount, failCount });
    }

    pending = cleanPending.map(({ ph, nName, ...rest }) => rest);
    stats.ghlTotalAdded = ghlTotalLive;
  }

  // 3. Auto-pause if Cambridgeshire queue is now empty
  if (config.autoPauseOnFinish && queue.length === 0 && !config.paused) {
    config.paused = true;
    config.pausedReason = 'Cambridgeshire completed — paused for further instructions';
    console.log('Cambridgeshire queue is now 0! Automatically paused collection.');
  }

  // 4. Send weekly Monday report to admin@bamplify.io if due
  await maybeSendWeeklyReport({
    stats,
    queueLen: queue.length,
    exclLen: exclSet.size,
    pendingLen: pending.length,
    config,
    pushedState,
    weeklyState,
    ghlTotalLive
  });

  // 5. Persist all updated state files back to private gh-state branch
  atomicWrite(configPath, config);
  atomicWrite(queuePath, JSON.stringify(queue));
  atomicWrite(exclPath, JSON.stringify({ keys: Array.from(exclSet) }));
  atomicWrite(pendingPath, pending);
  atomicWrite(pushedPath, pushedState);
  atomicWrite(weeklyPath, weeklyState);
  atomicWrite(statsPath, { ...stats, updatedAt: new Date().toISOString() });

  await gitPushWithRetry(STATE_DIR, ['state', 'active-shards', 'inbox'], `Finalize run ${RUN_ID}: queue=${queue.length}, pending=${pending.length}, nextBatch=#${pushedState.nextBatchNumber}`);
})();
