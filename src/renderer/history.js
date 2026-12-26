/** Post-workout analysis, uploads and ride history. */
import { dispatchCompletedWorkout } from '../core/auto-dispatch.js';
import { cleanIpcError, escHtml, fmtDurationClock, localDateString } from '../core/format.js';
import { generatePostWorkoutCoaching } from '../core/robur-api-client.js';
import { analyzeCompletedSession, exportSessionTcx } from '../core/workout-analytics.js';
import { refreshAccountAndModeUi } from './account.js';
import { stopTickLoop } from './cockpit.js';
import {
  $,
  HR_ZONE_COLORS,
  hasActiveUnfinishedRide,
  showToast,
  state,
  syncMainRideActiveFlag,
} from './state.js';
import { switchView } from './views.js';

/* ---------- Post-Workout Analysis, Safe Persistence & Auto-Sync (#40, #41) ---------- */
export async function finishAndAnalyzeSession() {
  if (!state.engine || state.isFinishing || state.engine.isFinalized()) return;
  const engine = state.engine;
  const workout = state.selectedWorkout;
  const samples = engine.getSamples();
  if (samples.length === 0) {
    showToast('Starta passet först så att mätdata spelas in!', true);
    return;
  }

  state.isFinishing = true;
  stopTickLoop();
  void state.ble?.releaseLoad();

  let shouldDispatch = false;
  try {
    // 1. Write a final crash checkpoint BEFORE marking finalized or attempting history write (#40, #106)
    const finalCheckpoint = engine.toCheckpoint();
    await window.roburDesktop.saveRideCheckpoint(finalCheckpoint).catch(() => {});

    engine.stopEarly();
    engine.markFinalized();
    syncMainRideActiveFlag();
    $('btn-start-pause').textContent = '▶ Starta nytt pass';

    const sessionFtp = engine.ftpWatts || state.settings.ftpWatts;
    const rideSource = engine.rideSource || 'hardware';
    const startedAtIso = engine.startedAtIso || new Date().toISOString();
    const rideStartDate = new Date(startedAtIso);
    const localRideDate = localDateString(
      Number.isNaN(rideStartDate.getTime()) ? new Date() : rideStartDate
    );

    const summary = analyzeCompletedSession({
      samples,
      workout,
      ftpWatts: sessionFtp,
      hrZones: state.hrZones,
    });

    const coaching = generatePostWorkoutCoaching({
      summary,
      readiness: state.readiness,
    });

    const rideId = /^ride-\d+$/.test(engine.rideId)
      ? engine.rideId
      : `ride-${Date.parse(startedAtIso) || Date.now()}`;

    state.lastCompleted = {
      id: rideId,
      rideSource,
      workoutTitle: workout.title,
      startedAtIso,
      summary,
      samples,
      coaching,
      roburSent: false,
      stravaSent: false,
    };

    const initialUploads =
      rideSource === 'simulator'
        ? { robur: 'skipped_simulator', strava: 'skipped_simulator' }
        : {
            // 'queued' = not sent yet; survives closing the app (#71)
            robur:
              state.settings.loggedIn && state.settings.autoUpload !== false ? 'queued' : 'skipped',
            strava: state.strava.connected ? 'queued' : 'skipped',
            roburAccount: state.settings.loggedIn ? state.settings.email : '',
            stravaAccount: state.strava.connected ? state.strava.athleteName : '',
          };

    // 2. Persist full ride payload + history summary; ONLY delete checkpoint if local save succeeds (#40, #41)
    let savedLocally = false;
    try {
      await window.roburDesktop.saveCompletedRide(state.lastCompleted);
      await window.roburDesktop.appendHistory({
        id: rideId,
        rideSource,
        title: workout.title,
        date: localRideDate,
        durationSec: summary.durationSec,
        avgPowerWatts: summary.avgPowerWatts,
        normalizedPowerWatts: summary.normalizedPowerWatts,
        tss: summary.tss,
        avgHrBpm: summary.avgHrBpm,
        uploads: initialUploads,
      });
      savedLocally = true;
    } catch (saveErr) {
      showToast(
        `Passet kunde inte sparas lokalt: ${cleanIpcError(saveErr)}. Exportera det som .TCX nu!`,
        true
      );
    }

    if (savedLocally) {
      await window.roburDesktop.clearRideCheckpoint(finalCheckpoint.rideId).catch(() => {});
    }

    // 3. Always open analysis view and run cloud dispatch even if local disk write failed (#40)
    renderPostWorkoutAnalysis();
    $('an-saved-badge').textContent = savedLocally
      ? 'PASS KLART • SPARAT PÅ DATORN'
      : 'PASS KLART • KUNDE INTE SPARAS';
    await renderHistoryList().catch(() => {});
    switchView('analysis');
    shouldDispatch = true;
  } finally {
    // Allow starting a new ride while uploads run in the background (#106)
    state.isFinishing = false;
  }

  if (shouldDispatch) {
    await runAutoDispatchForLastRide();
  }
}

export function updateRoburSyncUi(st) {
  const box = $('upload-result-box');
  const retryBtn = $('btn-retry-robur');
  const connectBtn = $('btn-connect-robur-after');
  retryBtn.classList.add('hidden');
  connectBtn.classList.add('hidden');

  if (st.status === 'skipped_simulator') {
    $('an-robur-badge').textContent = '🎮 Simulatorpass';
    box.textContent = 'Simulatorpass sparas endast lokalt så att din träningsstatistik hålls ren.';
  } else if (st.status === 'sending') {
    $('an-robur-badge').textContent = '⏳ Skickar...';
    box.innerHTML = '⏳ Skickar passet automatiskt till <strong>app.roburformaai.app</strong>...';
  } else if (st.status === 'sent') {
    $('an-robur-badge').textContent = '✓ Skickat automatiskt';
    const actIdHtml = st.data?.activity_id
      ? ` (ID: <code>${escHtml(st.data.activity_id)}</code>)`
      : '';
    box.innerHTML = `
      <strong>✓ Passet är automatiskt skickat till RoburformaAI!</strong>${actIdHtml}<br/>
      <a href="#" id="lnk-open-robur-after">Öppna AI-analysen på app.roburformaai.app ↗</a>
    `;
    box.querySelector('#lnk-open-robur-after')?.addEventListener('click', (e) => {
      e.preventDefault();
      window.roburDesktop.openExternal('https://app.roburformaai.app');
    });
  } else if (st.status === 'error') {
    $('an-robur-badge').textContent = '⚠ Fel vid sändning';
    box.textContent = `Kunde inte skicka automatiskt: ${st.error}`;
    retryBtn.classList.remove('hidden');
  } else if (state.settings.loggedIn) {
    $('an-robur-badge').textContent = 'Redo att skicka';
    box.textContent = 'Inloggad — klicka nedan för att skicka passet till RoburformaAI.';
    retryBtn.classList.remove('hidden');
  } else {
    $('an-robur-badge').textContent = 'Fristående';
    box.textContent = 'Ej inloggad på RoburformaAI — passet är sparat lokalt på datorn.';
    connectBtn.classList.remove('hidden');
  }
}

export function updateStravaSyncUi(st) {
  const box = $('strava-result-box');
  const retryBtn = $('btn-retry-strava');
  const connectBtn = $('btn-connect-strava-after');
  retryBtn.classList.add('hidden');
  connectBtn.classList.add('hidden');

  if (st.status === 'skipped_simulator') {
    $('an-strava-badge').textContent = '🎮 Simulatorpass';
    box.textContent = 'Simulatorpass laddas inte upp automatiskt till Strava.';
  } else if (st.status === 'sending') {
    $('an-strava-badge').textContent = '⏳ Skickar...';
    box.innerHTML = '⏳ Laddar upp 1 Hz <code>.TCX</code> automatiskt till <strong>Strava</strong>...';
  } else if (st.status === 'pending') {
    $('an-strava-badge').textContent = '⏳ Bearbetas på Strava';
    box.innerHTML = `
      <strong>⏳ TCX-filen är skickad och bearbetas fortfarande av Strava.</strong><br/>
      <a href="#" id="lnk-open-strava-pending">Kontrollera träningsloggen på Strava ↗</a>
    `;
    box.querySelector('#lnk-open-strava-pending')?.addEventListener('click', (e) => {
      e.preventDefault();
      window.roburDesktop.openExternal(
        st.data?.activityUrl || 'https://www.strava.com/athlete/training'
      );
    });
    retryBtn.classList.remove('hidden');
  } else if (st.status === 'sent') {
    $('an-strava-badge').textContent = st.data?.duplicate
      ? '✓ Redan på Strava'
      : '✓ Skickat automatiskt';
    box.innerHTML = `
      <strong>✓ ${st.data?.duplicate ? 'Passet fanns redan på Strava!' : 'Passet är automatiskt uppladdat till Strava!'}</strong><br/>
      <a href="#" id="lnk-open-strava-activity">Öppna passet på Strava ↗</a>
    `;
    box.querySelector('#lnk-open-strava-activity')?.addEventListener('click', (e) => {
      e.preventDefault();
      window.roburDesktop.openExternal(st.data.activityUrl);
    });
  } else if (st.status === 'error') {
    $('an-strava-badge').textContent = '⚠ Fel vid sändning';
    box.textContent = `Kunde inte skicka till Strava: ${st.error}`;
    retryBtn.classList.remove('hidden');
    if (!state.strava.connected) connectBtn.classList.remove('hidden');
  } else {
    $('an-strava-badge').textContent = 'Ej inloggad';
    box.textContent = 'Logga in på Strava så skickas alla pass automatiskt direkt vid avslutat pass.';
    connectBtn.classList.remove('hidden');
  }
}

const uploadsInFlight = new Set(); // Ride IDs being sent right now (#71)

export async function dispatchRideRecord(
  rideRecord,
  {
    forceRoburOnly = false,
    forceStravaOnly = false,
    updateAnalysisPanel = false,
    manual = false,
  } = {}
) {
  if (!rideRecord) return null;
  if (uploadsInFlight.has(rideRecord.id)) {
    if (manual) showToast('Passet skickas redan.');
    return null;
  }
  uploadsInFlight.add(rideRecord.id);
  try {
    return await sendRide(rideRecord, {
      forceRoburOnly,
      forceStravaOnly,
      updateAnalysisPanel,
      manual,
    });
  } finally {
    uploadsInFlight.delete(rideRecord.id);
    await renderHistoryList().catch(() => {});
  }
}

async function sendRide(
  rideRecord,
  { forceRoburOnly, forceStravaOnly, updateAnalysisPanel, manual }
) {
  const doRobur = forceStravaOnly
    ? false
    : Boolean(state.settings.loggedIn && (manual || state.settings.autoUpload !== false)); // #78
  const doStrava = forceRoburOnly ? false : Boolean(state.strava.connected);

  const res = await dispatchCompletedWorkout({
    completedRide: rideRecord,
    roburConnected: doRobur,
    stravaConnected: doStrava,
    uploadRoburFn: (payload) => window.roburDesktop.uploadCompletedWorkout(payload),
    uploadStravaFn: async (payload) => {
      try {
        return await window.roburDesktop.uploadStravaTcx({
          ...payload,
          rideId: rideRecord.id,
        });
      } catch (err) {
        // The login may have expired: refresh before the panel decides which buttons to show (#72)
        const latest = await window.roburDesktop.getStravaStatus().catch(() => null);
        if (latest) {
          state.strava = latest;
          refreshAccountAndModeUi();
        }
        throw err;
      }
    },
    onRoburState: (st) => {
      if (updateAnalysisPanel && !forceStravaOnly) updateRoburSyncUi(st);
    },
    onStravaState: (st) => {
      if (updateAnalysisPanel && !forceRoburOnly) updateStravaSyncUi(st);
    },
  });

  if (res.robur.status === 'sent') {
    rideRecord.roburSent = true;
    if (state.lastCompleted?.id === rideRecord.id) state.lastCompleted.roburSent = true;
  }
  if (res.strava.status === 'sent') {
    rideRecord.stravaSent = true;
    if (state.lastCompleted?.id === rideRecord.id) state.lastCompleted.stravaSent = true;
  }

  if (/^ride-\d+$/.test(String(rideRecord.id || ''))) {
    const patch = {};
    // 'skipped' only means this attempt left the service out; keep the earlier status
    if (res.robur.status !== 'skipped') {
      patch.robur = res.robur.status;
      patch.roburAccount = state.settings.email;
    }
    if (res.strava.status !== 'skipped') {
      patch.strava = res.strava.status;
      if (state.strava.connected) patch.stravaAccount = state.strava.athleteName;
    }
    await window.roburDesktop.updateRideUploads(rideRecord.id, patch).catch(() => {});
  }

  const sentTargets = [];
  if (res.robur.status === 'sent') sentTargets.push('RoburformaAI');
  if (res.strava.status === 'sent') sentTargets.push('Strava');
  if (sentTargets.length > 0) {
    showToast(`Passet skickades automatiskt till ${sentTargets.join(' & ')}!`);
  } else if (res.strava.status === 'pending') {
    showToast('Passet har skickats till Strava och bearbetas i bakgrunden.');
  }
  return res;
}

/** True when the latest ride may be auto-sent to the currently logged-in account (#93). */
export async function mayAutoSendLastRide(service) {
  const ride = state.lastCompleted;
  if (!ride || ride.rideSource === 'simulator') return false;
  const list = (await window.roburDesktop.listHistory().catch(() => [])) || [];
  const up = list.find((x) => x.id === ride.id)?.uploads || {};
  const account = up[`${service}Account`];
  const current = service === 'robur' ? state.settings.email : state.strava.athleteName;
  if (['sent', 'pending'].includes(up[service])) return false;
  return !account || account === current;
}

export async function runAutoDispatchForLastRide({
  forceRoburOnly = false,
  forceStravaOnly = false,
  manual = false,
} = {}) {
  if (!state.lastCompleted) return;
  await dispatchRideRecord(state.lastCompleted, {
    forceRoburOnly,
    forceStravaOnly,
    updateAnalysisPanel: true,
    manual,
  });
}

/** Which services still wait for this ride. Rides of unknown status are never included. */
function unsentServices(item) {
  if (item.rideSource === 'simulator' || !/^ride-\d+$/.test(String(item.id || ''))) return {};
  const up = item.uploads || {};
  return {
    // 'pending' for RoburformaAI comes from older versions and means the send was interrupted
    robur: state.settings.loggedIn && ['queued', 'error', 'pending'].includes(up.robur),
    strava: state.strava.connected && ['queued', 'error'].includes(up.strava),
  };
}

export function countUnsentRides(list) {
  return list.filter((item) => {
    const u = unsentServices(item);
    return u.robur || u.strava;
  }).length;
}

let isFlushing = false;

/**
 * Sends rides that failed or were interrupted: at start-up, after login and when the network
 * returns. Only rides made with the account that is logged in now, and never during a ride.
 */
export async function flushUploadQueue() {
  if (isFlushing || !navigator.onLine) return;
  isFlushing = true;
  try {
    const list = (await window.roburDesktop.listHistory().catch(() => [])) || [];
    for (const item of list) {
      if (hasActiveUnfinishedRide()) return;
      const u = unsentServices(item);
      const robur =
        u.robur &&
        state.settings.autoUpload !== false &&
        item.uploads.roburAccount === state.settings.email;
      const strava = u.strava && item.uploads.stravaAccount === state.strava.athleteName;
      if (!robur && !strava) continue;
      const ride = await window.roburDesktop.getCompletedRide(item.id).catch(() => null);
      if (!ride) continue;
      await dispatchRideRecord(ride, {
        forceRoburOnly: !strava,
        forceStravaOnly: !robur,
        updateAnalysisPanel: state.lastCompleted?.id === item.id,
      });
    }
  } finally {
    isFlushing = false;
  }
}

export function renderPostWorkoutAnalysis() {
  const item = state.lastCompleted;
  if (!item) return;
  const { summary, coaching, workoutTitle, rideSource } = item;

  $('post-workout-container').classList.remove('hidden');
  $('an-title').textContent =
    rideSource === 'simulator' ? `${workoutTitle} (Simulator)` : workoutTitle;
  $('an-coaching-headline').textContent = coaching.headline;

  $('an-duration').textContent = fmtDurationClock(summary.durationSec);
  $('an-np').textContent = `${summary.normalizedPowerWatts} W`;
  $('an-avg-max-w').textContent = `${summary.avgPowerWatts} / ${summary.maxPowerWatts} W`;
  $('an-tss-if').textContent = `${summary.tss} / ${summary.intensityFactor}`;
  $('an-hr').textContent = summary.avgHrBpm
    ? `${summary.avgHrBpm} / ${summary.maxHrBpm} bpm`
    : 'Ej mätt';
  $('an-drift').textContent =
    summary.aerobicDecouplingPct != null ? `${summary.aerobicDecouplingPct}%` : '—';
  $('an-work').textContent = `${summary.workKj} kJ (${summary.caloriesKcal} kcal)`;
  $('an-cadence').textContent = summary.avgCadenceRpm ? `${summary.avgCadenceRpm} rpm` : '—';

  const ul = $('an-insights-list');
  ul.innerHTML = '';
  coaching.insights.forEach((line) => {
    const li = document.createElement('li');
    li.textContent = line;
    ul.appendChild(li);
  });

  const hzWrap = $('an-hr-zones-bars');
  hzWrap.innerHTML = '';
  const totalHrSec = Math.max(1, summary.hrZoneSeconds.reduce((a, b) => a + b, 0));
  state.hrZones.forEach((z, idx) => {
    const sec = summary.hrZoneSeconds[idx] || 0;
    const pct = Math.round((sec / totalHrSec) * 100);
    const row = document.createElement('div');
    row.className = 'z-bar-row';
    row.innerHTML = `
      <span><strong>Z${idx + 1}</strong> (${escHtml(z.min_bpm)}–${escHtml(z.max_bpm)})</span>
      <div class="z-bar-bg"><div class="z-bar-fill" style="width:${pct}%; background:${HR_ZONE_COLORS[idx]}"></div></div>
      <span>${escHtml(fmtDurationClock(sec))}</span>
    `;
    hzWrap.appendChild(row);
  });

  const tbody = $('an-splits-tbody');
  tbody.innerHTML = '';
  summary.blockSplits.forEach((b) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escHtml(b.label)}</td>
      <td>${escHtml(fmtDurationClock(b.durationSec))}</td>
      <td>${b.targetWatts ? `${escHtml(b.targetWatts)} W` : 'Fri'}</td>
      <td><strong>${escHtml(b.avgWatts)} W</strong></td>
      <td>${b.compliancePct != null ? `${escHtml(b.compliancePct)}%` : '—'}</td>
      <td>${b.avgHr ? `${escHtml(b.avgHr)} / ${escHtml(b.maxHr)} bpm` : '—'}</td>
    `;
    tbody.appendChild(tr);
  });

  refreshAccountAndModeUi();
}

export async function exportRideAsTcx(rideObj) {
  if (!rideObj) return;
  const tcxXml = exportSessionTcx(rideObj);
  const slug = String(rideObj.workoutTitle || 'kickr-pass')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const rideDate = localDateString(
    rideObj.startedAtIso ? new Date(rideObj.startedAtIso) : new Date()
  );
  const res = await window.roburDesktop.saveTcxFile({
    defaultFileName: `${rideDate}-${slug || 'kickr-pass'}.tcx`,
    tcxXml,
  });
  if (res?.saved) showToast(`Sparade .TCX-fil: ${res.filePath}`);
}

export async function renderHistoryList() {
  const list = await window.roburDesktop.listHistory();
  const wrap = $('history-list');
  wrap.innerHTML = '';
  if (!list || list.length === 0) {
    wrap.innerHTML = `<div class="empty-plan-box">Inga sparade pass på denna dator ännu.</div>`;
    return [];
  }

  list.forEach((item) => {
    const div = document.createElement('div');
    div.className = 'history-item';
    const isSim = item.rideSource === 'simulator';
    const simTag = isSim ? ' · 🎮 Simulator' : '';
    const hasRideFile = /^ride-\d+$/.test(String(item.id || ''));

    const up = item.uploads || {};
    const statusBadges = [];
    if (!isSim) {
      if (up.robur === 'sent') statusBadges.push('Robur ✓');
      else if (['queued', 'pending'].includes(up.robur)) statusBadges.push('Robur ⏳');
      else if (up.robur === 'error') statusBadges.push('Robur ⚠');
      if (up.strava === 'sent') statusBadges.push('Strava ✓');
      else if (['queued', 'pending'].includes(up.strava)) statusBadges.push('Strava ⏳');
      else if (up.strava === 'error') statusBadges.push('Strava ⚠');
    }
    const syncText = statusBadges.length > 0 ? ` · ${escHtml(statusBadges.join(' · '))}` : '';

    const canRetrySync =
      hasRideFile &&
      !isSim &&
      !uploadsInFlight.has(item.id) &&
      ((state.settings.loggedIn && up.robur !== 'sent') ||
        (state.strava.connected && up.strava !== 'sent'));

    div.innerHTML = `
      <div>
        <strong>${escHtml(item.title || 'Trainerpass')}</strong>
        <div class="muted-xs">${escHtml(item.date || '')} · Tid ${escHtml(fmtDurationClock(item.durationSec))}${simTag}${syncText}</div>
      </div>
      <div style="display:flex; align-items:center; gap:0.75rem; flex-wrap:wrap;">
        <div class="muted-sm">
          NP <strong>${escHtml(item.normalizedPowerWatts || 0)} W</strong> · Snitt <strong>${escHtml(item.avgPowerWatts || 0)} W</strong> · Load <strong>${escHtml(item.tss || 0)} TSS</strong>${item.avgHrBpm ? ` · Puls <strong>${escHtml(item.avgHrBpm)} bpm</strong>` : ''}
        </div>
        ${hasRideFile ? `<button class="btn btn-secondary btn-sm" data-hist-tcx="${escHtml(item.id)}" type="button">💾 .TCX</button>` : ''}
        ${canRetrySync ? `<button class="btn btn-primary btn-sm" data-hist-sync="${escHtml(item.id)}" type="button">🔄 Skicka</button>` : ''}
        ${hasRideFile ? `<button class="btn btn-danger btn-sm" data-hist-delete="${escHtml(item.id)}" type="button" title="Ta bort passet från datorn">🗑</button>` : ''}
      </div>
    `;
    wrap.appendChild(div);
  });

  wrap.querySelectorAll('[data-hist-tcx]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const fullRide = await window.roburDesktop.getCompletedRide(btn.dataset.histTcx);
        if (!fullRide) {
          showToast('Detta äldre pass saknar sparad 1 Hz-fil.', true);
          return;
        }
        await exportRideAsTcx(fullRide);
      } catch (err) {
        showToast(cleanIpcError(err), true);
      }
    });
  });

  wrap.querySelectorAll('[data-hist-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = list.find((x) => x.id === btn.dataset.histDelete);
      if (uploadsInFlight.has(item?.id)) {
        showToast('Passet skickas just nu — vänta tills det är klart.', true);
        return;
      }
      const ok = window.confirm(
        `Vill du ta bort "${item?.title || 'Trainerpass'}" (${item?.date || ''}) från datorn? Det går inte att ångra. Passet finns kvar på tjänster det redan har skickats till.`
      );
      if (!ok) return;
      try {
        await window.roburDesktop.deleteRide(btn.dataset.histDelete);
        showToast('Passet togs bort.');
      } catch (err) {
        showToast(cleanIpcError(err), true);
      }
      await renderHistoryList().catch(() => {});
    });
  });

  wrap.querySelectorAll('[data-hist-sync]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const fullRide = await window.roburDesktop.getCompletedRide(btn.dataset.histSync);
        if (!fullRide) {
          showToast('Kunde inte läsa passfilen för omsändning.', true);
          return;
        }
        const histEntry = list.find((x) => x.id === fullRide.id);
        await dispatchRideRecord(fullRide, {
          forceRoburOnly: histEntry?.uploads?.strava === 'sent',
          forceStravaOnly: histEntry?.uploads?.robur === 'sent',
          updateAnalysisPanel: state.lastCompleted?.id === fullRide.id,
          manual: true,
        });
      } catch (err) {
        showToast(cleanIpcError(err), true);
      } finally {
        btn.disabled = false;
      }
    });
  });

  return list;
}
