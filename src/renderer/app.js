import {
  BUILT_IN_WORKOUTS,
  parseZwoWorkout,
  classifyPowerZone,
  computeLocalHrZones,
  buildCustomWorkout,
} from '../core/workout-parser.js';
import {
  WorkoutSessionEngine,
  computeWallClockTicks,
  classifyCockpitKeyAction,
} from '../core/session-engine.js';
import {
  analyzeCompletedSession,
  classifyHrZoneIndex,
  exportSessionTcx,
} from '../core/workout-analytics.js';
import {
  escHtml,
  fmtCardHours,
  fmtDurationClock,
  localDateString,
} from '../core/format.js';
import { dispatchCompletedWorkout } from '../core/auto-dispatch.js';
import { generatePostWorkoutCoaching } from '../core/robur-api-client.js';
import { TrainerSimulator } from '../core/simulator.js';
import { BleHardwareManager } from './ble-hardware-manager.js';

const HR_ZONE_COLORS = ['#64748b', '#3b82f6', '#10b981', '#f59e0b', '#ef4444'];
const STALE_HARDWARE_MS = 5000;

function safeCssColor(color, fallback = '#3b82f6') {
  return /^#[0-9a-fA-F]{3,8}$/.test(String(color || '')) ? color : fallback;
}

const state = {
  settings: {
    ftpWatts: 200,
    weightKg: 78,
    maxHr: 186,
    restingHr: 55,
    loggedIn: false,
    email: '',
    autoUpload: true,
    useSimulator: false,
  },
  pendingMfaChallengeId: null,
  strava: {
    connected: false,
    clientId: '',
    hasClientSecret: false,
    athleteName: '',
  },
  hrZones: computeLocalHrZones(186, 55),
  readiness: {},
  plannedWorkouts: [],
  savedCustomWorkouts: [],
  selectedWorkout: BUILT_IN_WORKOUTS[4] || BUILT_IN_WORKOUTS[0],
  previewWorkout: null,
  builderDraftSteps: [],
  recoveredCheckpoint: null,

  engine: null,
  tickTimer: null,
  lastTickWallMs: 0,
  ticksSinceCheckpoint: 0,
  isFinishing: false,
  simulator: new TrainerSimulator({ ftpWatts: 200 }),
  ble: null,
  bleStatus: { trainerConnected: false, hrConnected: false, canControl: false },
  liveSensor: { powerWatts: 0, cadenceRpm: null, speedKmh: 0, heartRateBpm: null },
  recentWatts: [],
  maxSessionHr: 0,
  lastCompleted: null,
};

function $(id) {
  return document.getElementById(id);
}

function showToast(msg, isError = false) {
  const bar = $('toast-bar');
  if (!bar) return;
  bar.textContent = msg;
  bar.classList.toggle('error', isError);
  bar.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => bar.classList.add('hidden'), 5500);
}

function hasActiveUnfinishedRide() {
  if (!state.engine || state.engine.isFinalized()) return false;
  const st = state.engine.getState();
  return (
    st.status === 'running' ||
    (st.status === 'paused' && state.engine.getSamples().length > 0)
  );
}

function syncMainRideActiveFlag() {
  window.roburDesktop?.setRideActive?.(hasActiveUnfinishedRide()).catch?.(() => {});
}

function onAthleteProfileUpdated() {
  state.hrZones = computeLocalHrZones(state.settings.maxHr, state.settings.restingHr);
  state.simulator.updateAthlete(state.settings);
  if (state.engine && state.engine.getState().status === 'idle') {
    state.engine.setFtp(state.settings.ftpWatts);
    refreshCockpitUi();
  }
}

function switchView(viewName) {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view-pane').forEach((pane) => {
    pane.classList.toggle('active', pane.id === `view-${viewName}`);
  });
  if (viewName === 'cockpit') drawCockpitCanvas();
}

function hasAnyOpenModal() {
  return [
    'modal-robur-login',
    'modal-workout-detail',
    'modal-settings',
    'modal-builder',
    'modal-ble-picker',
  ].some((id) => {
    const el = $(id);
    return el && !el.classList.contains('hidden');
  });
}

function closeAllModals() {
  ['modal-robur-login', 'modal-workout-detail', 'modal-settings', 'modal-builder'].forEach(
    (id) => $(id)?.classList.add('hidden')
  );
  if (!$('modal-ble-picker')?.classList.contains('hidden')) {
    $('modal-ble-picker').classList.add('hidden');
    window.roburDesktop.cancelBleSelection();
  }
}

/* ---------- Header & Banner Status ---------- */
function refreshAccountAndModeUi() {
  const loggedIn = Boolean(state.settings.loggedIn);
  const hasStravaOAuth = Boolean(state.strava.connected);

  $('hdr-ftp-val').textContent = `${state.settings.ftpWatts} W`;

  $('dot-robur-hdr').className = loggedIn ? 'status-dot online' : 'status-dot offline';
  $('lbl-robur-hdr').textContent = loggedIn
    ? `${state.settings.email}`
    : 'Logga in på RoburformaAI';

  $('dot-strava-hdr').className = hasStravaOAuth ? 'status-dot online' : 'status-dot offline';
  $('lbl-strava-hdr').textContent = hasStravaOAuth
    ? `🧡 ${state.strava.athleteName || 'Strava'}`
    : '🧡 Logga in på Strava';

  $('btn-banner-login').classList.toggle('hidden', loggedIn);
  $('btn-sync-robur').classList.toggle('hidden', !loggedIn);
  $('robur-plan-section').classList.toggle('hidden', !loggedIn);

  if (loggedIn) {
    $('mode-status-label').textContent = `Inloggad på RoburformaAI (${state.settings.email})${hasStravaOAuth ? `  •  Strava (${state.strava.athleteName})` : ''}`;
    $('banner-heading').textContent = 'Dina pass & din dagsform';
  } else {
    $('mode-status-label').textContent = `Fristående läge${hasStravaOAuth ? `  •  Strava (${state.strava.athleteName})` : ''}`;
    $('banner-heading').textContent = 'Välj ett pass och börja trampa';
    $('robur-readiness-line').textContent = `Aktiv profil: FTP ${state.settings.ftpWatts} W  •  Vikt ${state.settings.weightKg} kg  •  Maxpuls ${state.settings.maxHr} bpm (pulszoner Z1–Z5 klara)`;
  }

  $('an-robur-badge').textContent = loggedIn
    ? `✓ Autosynk aktiv (${state.settings.email})`
    : 'Ej inloggad';
  $('an-strava-badge').textContent = hasStravaOAuth
    ? `✓ Autosynk aktiv (${state.strava.athleteName})`
    : 'Ej kopplad';
}

/* ---------- Workout Cards (XSS-safe HTML escaping #1) ---------- */
function buildWorkoutSvg(workout, height = 78, showFtpLine = false) {
  const total = Math.max(1, workout.totalDurationSec);
  const maxPct = 1.45;
  const w = 400;
  const shapes = [];

  for (const b of workout.blocks) {
    const x1 = (b.startSec / total) * w;
    const x2 = (b.endSec / total) * w;
    const bw = Math.max(1, x2 - x1 - 0.6);
    const p1 = b.freeRide ? 0.65 : b.powerStartPct;
    const p2 = b.freeRide ? 0.65 : b.powerEndPct;
    const y1 = height - Math.min(height - 4, (p1 / maxPct) * (height - 6));
    const y2 = height - Math.min(height - 4, (p2 / maxPct) * (height - 6));
    const fill = safeCssColor(b.zoneColor);

    if (b.isRamp) {
      shapes.push(
        `<polygon points="${x1.toFixed(1)},${height} ${x1.toFixed(1)},${y1.toFixed(1)} ${(x1 + bw).toFixed(1)},${y2.toFixed(1)} ${(x1 + bw).toFixed(1)},${height}" fill="${fill}" opacity="0.9" />`
      );
    } else {
      shapes.push(
        `<rect x="${x1.toFixed(1)}" y="${y1.toFixed(1)}" width="${bw.toFixed(1)}" height="${(height - y1).toFixed(1)}" rx="1.5" fill="${fill}" opacity="0.9" />`
      );
    }
  }

  if (showFtpLine) {
    const ftpY = (height - (1.0 / maxPct) * (height - 6)).toFixed(1);
    shapes.push(
      `<line x1="0" y1="${ftpY}" x2="${w}" y2="${ftpY}" stroke="#fbbf24" stroke-width="1.2" stroke-dasharray="4 3" />`,
      `<text x="${w - 6}" y="${ftpY - 4}" fill="#fbbf24" font-size="10" text-anchor="end">FTP ${escHtml(state.settings.ftpWatts)} W</text>`
    );
  }

  return `<svg class="card-mini-chart" viewBox="0 0 ${w} ${height}" preserveAspectRatio="none">${shapes.join('')}</svg>`;
}

function renderWorkoutCard(workout) {
  const card = document.createElement('article');
  card.className = 'workout-card';
  const zColor = safeCssColor(workout.primaryZoneColor);
  const glow = `${zColor}24`;
  const prefixTag =
    workout.source === 'custom'
      ? '★ Eget • '
      : workout.source === 'zwo'
        ? 'ZWO • '
        : workout.scheduledDate
          ? `📅 ${workout.scheduledDate} • `
          : '';

  card.innerHTML = `
    <div class="card-visual" style="background: linear-gradient(180deg, ${glow} 0%, transparent 90%);">
      <div class="card-meta-top">
        <span class="card-duration">⏱ ${escHtml(fmtCardHours(workout.totalDurationSec))}</span>
        <span class="zone-pill" style="border-color:${zColor}66; color:${zColor}">
          ● ${escHtml(workout.primaryZoneLabel)}
        </span>
      </div>
      ${buildWorkoutSvg(workout, 78, false)}
    </div>
    <div class="card-footer">
      <div class="card-title">${escHtml(workout.title)}</div>
      <div class="card-bottom-row">
        <span class="muted-xs">${escHtml(prefixTag)}~${escHtml(workout.estimatedTss)} TSS · IF ${escHtml(workout.estimatedIf)}</span>
        <button class="btn-quick-ride" type="button" title="Starta passet direkt i cockpit">▶ Kör direkt</button>
      </div>
    </div>
  `;

  const quickBtn = card.querySelector('.btn-quick-ride');
  quickBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const mode = workout.blocks[0]?.freeRide ? 'resistance' : 'erg';
    loadWorkoutIntoCockpit(workout, mode);
  });

  card.addEventListener('click', () => openWorkoutDetailModal(workout));
  return card;
}

function renderLibraryViews() {
  if (state.settings.loggedIn) {
    const planGrid = $('robur-plan-grid');
    planGrid.innerHTML = '';
    if (state.plannedWorkouts.length === 0) {
      planGrid.innerHTML = `<div class="empty-plan-box">
        Inga kommande cykelpass i din 14-dagarsplan just nu — klicka på <strong>"Hämta mina pass"</strong> eller välj ett pass nedan!
      </div>`;
    } else {
      state.plannedWorkouts.forEach((w) => planGrid.appendChild(renderWorkoutCard(w)));
    }
  }

  const libGrid = $('library-grid');
  libGrid.innerHTML = '';
  const q = $('inp-search-workout').value.trim().toLowerCase();
  const zf = $('sel-zone-filter').value;
  const allLib = [...state.savedCustomWorkouts, ...BUILT_IN_WORKOUTS];

  allLib
    .filter((w) => {
      if (zf !== 'ALL' && w.primaryZoneId !== zf) return false;
      if (q && !`${w.title} ${w.description}`.toLowerCase().includes(q)) return false;
      return true;
    })
    .forEach((w) => libGrid.appendChild(renderWorkoutCard(w)));
}

/* ---------- Simple RoburformaAI Login Modal ---------- */
function openRoburLoginModal() {
  const loggedIn = Boolean(state.settings.loggedIn);
  $('robur-logged-out-pane').classList.toggle('hidden', loggedIn);
  $('robur-logged-in-pane').classList.toggle('hidden', !loggedIn);
  $('robur-login-error').classList.add('hidden');

  if (loggedIn) {
    $('lbl-robur-account-email').textContent = state.settings.email;
  } else {
    state.pendingMfaChallengeId = null;
    $('robur-mfa-step').classList.add('hidden');
    $('inp-robur-mfa').value = '';
    $('btn-submit-robur-login').textContent = 'Logga in';
  }

  $('modal-robur-login').classList.remove('hidden');
}

async function handleRoburLoginSubmit(e) {
  e.preventDefault();
  const errBox = $('robur-login-error');
  errBox.classList.add('hidden');
  const btn = $('btn-submit-robur-login');
  btn.disabled = true;

  try {
    let result;
    if (state.pendingMfaChallengeId) {
      btn.textContent = '⏳ Verifierar kod...';
      result = await window.roburDesktop.verifyRoburMfa({
        mfaChallengeId: state.pendingMfaChallengeId,
        code: $('inp-robur-mfa').value.trim(),
      });
    } else {
      btn.textContent = '⏳ Loggar in...';
      result = await window.roburDesktop.loginRobur({
        email: $('inp-robur-email').value.trim(),
        password: $('inp-robur-password').value,
      });
    }

    if (result.status === 'mfa_required') {
      state.pendingMfaChallengeId = result.mfaChallengeId;
      $('robur-mfa-step').classList.remove('hidden');
      $('inp-robur-mfa').focus();
      btn.textContent = 'Bekräfta 2FA-kod & logga in';
      btn.disabled = false;
      return;
    }

    state.pendingMfaChallengeId = null;
    $('inp-robur-password').value = '';
    $('inp-robur-mfa').value = '';
    state.settings = {
      ...state.settings,
      loggedIn: true,
      email: result.email,
      autoUpload: result.autoUpload !== false,
      ...(result.athlete || {}),
    };
    onAthleteProfileUpdated();

    $('modal-robur-login').classList.add('hidden');
    refreshAccountAndModeUi();
    showToast(`Välkommen! Inloggad på RoburformaAI som ${result.email}.`);
    await syncWithRoburForma();
  } catch (err) {
    errBox.textContent = err.message || 'Inloggningen misslyckades.';
    errBox.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    if (!state.pendingMfaChallengeId) btn.textContent = 'Logga in';
  }
}

async function syncWithRoburForma() {
  if (!state.settings.loggedIn) {
    openRoburLoginModal();
    return;
  }

  const btn = $('btn-sync-robur');
  btn.disabled = true;
  btn.textContent = '⏳ Hämtar dina pass...';

  try {
    const bundle = await window.roburDesktop.syncRoburWorkouts({ days: 14 });
    state.settings.ftpWatts = bundle.athlete.ftpWatts;
    state.settings.weightKg = bundle.athlete.weightKg;
    state.settings.maxHr = bundle.athlete.maxHr;
    state.settings.restingHr = bundle.athlete.restingHr;
    state.hrZones = bundle.hrZones;
    state.readiness = bundle.readiness;
    state.plannedWorkouts = bundle.plannedWorkouts;

    onAthleteProfileUpdated();

    const rParts = [`FTP ${bundle.athlete.ftpWatts} W`, `Maxpuls ${bundle.athlete.maxHr} bpm`];
    if (bundle.readiness.hrv) rParts.push(`HRV ${bundle.readiness.hrv} ms`);
    if (bundle.readiness.bodyBattery) rParts.push(`Body Battery ${bundle.readiness.bodyBattery}`);
    if (bundle.readiness.sleepHours) rParts.push(`Sömn ${bundle.readiness.sleepHours} h`);
    $('robur-readiness-line').textContent = rParts.join('  •  ');

    refreshAccountAndModeUi();
    renderLibraryViews();
    const warnSuffix = bundle.readinessWarning
      ? ' (återhämtningsstatus kunde inte läsas just nu)'
      : '';
    showToast(
      `Hämtade din profil och ${bundle.plannedWorkouts.length} planerade pass från RoburformaAI${warnSuffix}!`
    );
  } catch (err) {
    showToast(err.message || 'Kunde inte hämta pass just nu.', true);
  } finally {
    btn.disabled = false;
    btn.textContent = '🔄 Hämta mina pass';
  }
}

/* ---------- Workout Preview Modal & Custom Builder ---------- */
function openWorkoutDetailModal(workout) {
  state.previewWorkout = workout;
  const ftp = state.settings.ftpWatts;
  $('md-duration-pill').textContent = fmtCardHours(workout.totalDurationSec);
  $('md-zone-pill').textContent = workout.primaryZoneLabel;
  $('md-zone-pill').style.color = safeCssColor(workout.primaryZoneColor);
  $('md-source-badge').textContent =
    workout.source === 'roburformaai'
      ? `Från RoburformaAI (${workout.scheduledDate || 'Planerad'})`
      : workout.source === 'custom'
        ? 'Eget pass'
        : workout.source === 'zwo'
          ? 'Importerad .ZWO'
          : 'Inbyggt bibliotek';

  const canDelete = workout.source === 'custom' || workout.source === 'zwo';
  $('btn-delete-custom').classList.toggle('hidden', !canDelete);
  $('md-title').textContent = workout.title;
  $('md-desc').textContent = workout.description || 'Strukturerat cykelpass.';

  if (workout.why) {
    $('md-why').textContent = `Varför detta pass: ${workout.why}`;
    $('md-why').classList.remove('hidden');
  } else {
    $('md-why').classList.add('hidden');
  }

  $('md-tss').textContent = workout.estimatedTss;
  $('md-if').textContent = workout.estimatedIf;
  $('md-ftp').textContent = `${ftp} W`;
  $('md-blocks-count').textContent = workout.blocks.length;
  $('md-svg-chart').innerHTML = buildWorkoutSvg(workout, 130, true);

  const listEl = $('md-block-list');
  listEl.innerHTML = '';
  workout.blocks.forEach((b) => {
    const row = document.createElement('div');
    row.className = 'block-bar-item';
    row.style.borderLeftColor = safeCssColor(b.zoneColor);
    const wText = b.freeRide
      ? 'Fri motståndsstyrning'
      : b.isRamp
        ? `${Math.round(b.powerStartPct * ftp)} → ${Math.round(b.powerEndPct * ftp)} W`
        : `${Math.round(b.powerStartPct * ftp)} W (${Math.round(b.powerStartPct * 100)}% FTP)`;
    row.innerHTML = `<span><strong>${escHtml(fmtDurationClock(b.durationSec))}</strong> · ${escHtml(b.label)}</span><span>${escHtml(wText)}</span>`;
    listEl.appendChild(row);
  });

  $('modal-workout-detail').classList.remove('hidden');
}

function openWorkoutBuilderModal() {
  state.builderDraftSteps = [
    { kind: 'warmup', durationMin: 10, startPct: 50, endPct: 75 },
    { kind: 'intervals', repeat: 4, onDurationMin: 5, onPct: 95, offDurationMin: 3, offPct: 55 },
    { kind: 'cooldown', durationMin: 8, startPct: 65, endPct: 45 },
  ];
  $('bld-title').value = 'Mitt Intervallpass';
  $('bld-desc').value = '';
  renderBuilderSteps();
  $('modal-builder').classList.remove('hidden');
}

function renderBuilderSteps() {
  const wrap = $('bld-steps-list');
  wrap.innerHTML = '';
  state.builderDraftSteps.forEach((step, idx) => {
    const row = document.createElement('div');
    row.className = 'builder-step-row';

    if (step.kind === 'intervals') {
      row.innerHTML = `
        <strong>Intervaller</strong>
        <div class="builder-step-inputs">
          Antal <input type="number" min="1" max="100" data-idx="${idx}" data-field="repeat" value="${Number(step.repeat) || 1}" /> ×
          Arbete (min) <input type="number" min="0.5" max="180" step="0.5" data-idx="${idx}" data-field="onDurationMin" value="${Number(step.onDurationMin) || 1}" />
          @ %FTP <input type="number" min="20" max="250" data-idx="${idx}" data-field="onPct" value="${Number(step.onPct) || 90}" />
          | Vila (min) <input type="number" min="0.5" max="60" step="0.5" data-idx="${idx}" data-field="offDurationMin" value="${Number(step.offDurationMin) || 1}" />
          @ %FTP <input type="number" min="20" max="120" data-idx="${idx}" data-field="offPct" value="${Number(step.offPct) || 55}" />
        </div>
        <button class="btn btn-danger btn-sm" data-rm-step="${idx}" type="button">✕</button>
      `;
    } else if (step.kind === 'warmup' || step.kind === 'cooldown') {
      const lbl = step.kind === 'warmup' ? 'Uppvärmning' : 'Nedvarvning';
      row.innerHTML = `
        <strong>${lbl}</strong>
        <div class="builder-step-inputs">
          Tid (min) <input type="number" min="1" max="120" data-idx="${idx}" data-field="durationMin" value="${Number(step.durationMin) || 10}" />
          Start %FTP <input type="number" min="20" max="150" data-idx="${idx}" data-field="startPct" value="${Number(step.startPct) || 50}" />
          → Slut %FTP <input type="number" min="20" max="150" data-idx="${idx}" data-field="endPct" value="${Number(step.endPct) || 70}" />
        </div>
        <button class="btn btn-danger btn-sm" data-rm-step="${idx}" type="button">✕</button>
      `;
    } else {
      row.innerHTML = `
        <strong>Jämn effekt</strong>
        <div class="builder-step-inputs">
          Tid (min) <input type="number" min="1" max="360" data-idx="${idx}" data-field="durationMin" value="${Number(step.durationMin) || 15}" />
          @ %FTP <input type="number" min="20" max="250" data-idx="${idx}" data-field="startPct" value="${Number(step.startPct) || 75}" />
        </div>
        <button class="btn btn-danger btn-sm" data-rm-step="${idx}" type="button">✕</button>
      `;
    }
    wrap.appendChild(row);
  });

  wrap.querySelectorAll('input[data-idx]').forEach((inp) => {
    inp.addEventListener('input', () => {
      state.builderDraftSteps[Number(inp.dataset.idx)][inp.dataset.field] = Number(inp.value);
    });
  });

  wrap.querySelectorAll('[data-rm-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.builderDraftSteps.splice(Number(btn.dataset.rmStep), 1);
      renderBuilderSteps();
    });
  });
}

/* ---------- Live Cockpit ---------- */
function loadWorkoutIntoCockpit(workout, initialMode = 'erg', { confirmIfActive = true } = {}) {
  if (confirmIfActive && hasActiveUnfinishedRide()) {
    const ok = window.confirm(
      'Du har ett pågående pass med inspelad data som inte är sparat ännu. Vill du avbryta det pågående passet och byta pass?'
    );
    if (!ok) return false;
    void state.ble?.releaseLoad();
    window.roburDesktop.clearRideCheckpoint().catch(() => {});
  }

  stopTickLoop();
  state.isFinishing = false;
  state.ticksSinceCheckpoint = 0;
  state.selectedWorkout = workout;
  state.engine = new WorkoutSessionEngine({
    workout,
    ftpWatts: state.settings.ftpWatts,
  });
  if (initialMode === 'resistance') {
    state.engine.setControlMode('resistance', 25);
  }
  state.recentWatts = [];
  state.maxSessionHr = 0;

  $('ck-workout-title').textContent = workout.title;
  $('ck-zone-badge').textContent = workout.primaryZoneLabel;
  $('ck-zone-badge').style.color = safeCssColor(workout.primaryZoneColor);
  $('btn-start-pause').textContent = '▶ Starta pass';

  syncMainRideActiveFlag();
  updateControlModeUi();
  refreshCockpitUi();
  $('modal-workout-detail').classList.add('hidden');
  switchView('cockpit');
  return true;
}

function updateControlModeUi() {
  if (!state.engine) return;
  const st = state.engine.getState();
  const isErg = st.effectiveMode === 'erg';
  const readOnlyPowerMeter =
    state.bleStatus.trainerConnected && state.bleStatus.canControl === false;

  $('btn-mode-erg').classList.toggle('active', isErg);
  $('btn-mode-res').classList.toggle('active', !isErg);
  $('btn-mode-erg').disabled = readOnlyPowerMeter || Boolean(st.currentBlock?.freeRide);
  $('btn-mode-res').disabled = readOnlyPowerMeter;

  $('erg-controls-group').classList.toggle('hidden', !isErg);
  $('res-controls-group').classList.toggle('hidden', isErg);
  $('ck-bias-readout').textContent = readOnlyPowerMeter
    ? 'Ej styrbar'
    : `${st.intensityBiasPct}%`;
  $('ck-res-readout').textContent = readOnlyPowerMeter
    ? 'Ej styrbar'
    : `${st.manualResistancePct}%`;
  $('inp-res-slider').value = String(st.manualResistancePct);
  $('inp-res-slider').disabled = readOnlyPowerMeter;
}

async function applyTrainerSetpoint() {
  if (!state.engine) return;
  const st = state.engine.getState();
  const useSim =
    st.rideSource === 'simulator' ||
    (state.settings.useSimulator && !state.bleStatus.trainerConnected);

  if (st.effectiveMode === 'erg' && st.targetErgWatts != null) {
    if (useSim) state.simulator.setErgWatts(st.targetErgWatts);
    if (state.bleStatus.trainerConnected && state.bleStatus.canControl) {
      await state.ble.setErgTargetWatts(st.targetErgWatts).catch(() => {});
    }
  } else {
    if (useSim) {
      state.simulator.setManualResistancePercent(st.manualResistancePct);
    }
    if (state.bleStatus.trainerConnected && state.bleStatus.canControl) {
      await state.ble.setManualResistancePercent(st.manualResistancePct).catch(() => {});
    }
  }
}

function pauseCurrentSession(toastMessage = '') {
  if (!state.engine || state.engine.getState().status !== 'running') return;
  state.engine.pause();
  $('btn-start-pause').textContent = '▶ Fortsätt (Space)';
  stopTickLoop();
  void state.ble?.releaseLoad();
  syncMainRideActiveFlag();
  window.roburDesktop.saveRideCheckpoint(state.engine.toCheckpoint()).catch(() => {});
  if (toastMessage) showToast(toastMessage, true);
}

function startOrPauseSession() {
  if (!state.engine) {
    loadWorkoutIntoCockpit(state.selectedWorkout || BUILT_IN_WORKOUTS[0], 'erg', {
      confirmIfActive: false,
    });
  }
  let st = state.engine.getState();

  // If previous session finished, reload fresh workout cleanly (#11)
  if (st.status === 'completed' || state.engine.isFinalized()) {
    loadWorkoutIntoCockpit(state.selectedWorkout || BUILT_IN_WORKOUTS[0], 'erg', {
      confirmIfActive: false,
    });
    st = state.engine.getState();
  }

  // Only auto-enable simulator on fresh idle start when no trainer is connected (#7)
  if (st.status === 'idle' && !state.bleStatus.trainerConnected && !state.settings.useSimulator) {
    setSimulatorEnabled(true);
    showToast(
      'Simulator aktiverades för provkörning (sparas endast lokalt). Anslut Wahoo KICKR för riktiga pass!'
    );
  }

  // Block resuming a hardware ride if trainer is currently disconnected (#7)
  if (
    st.status === 'paused' &&
    st.rideSource === 'hardware' &&
    !state.bleStatus.trainerConnected
  ) {
    showToast('Wahoo KICKR är frånkopplad — anslut trainern igen innan du återupptar passet.', true);
    return;
  }

  if (st.status === 'idle' || st.status === 'paused') {
    if (st.status === 'idle') {
      const rideSource = state.bleStatus.trainerConnected ? 'hardware' : 'simulator';
      state.engine.start({ rideSource });
    } else {
      state.engine.resume();
    }
    $('btn-start-pause').textContent = '⏸ Pausa (Space)';
    syncMainRideActiveFlag();
    startTickLoop();
  } else if (st.status === 'running') {
    pauseCurrentSession();
  }
}

function collectCurrentSample(rideSource) {
  if (rideSource === 'simulator') {
    const simOut = state.simulator.tick(1);
    return {
      powerWatts: simOut.powerWatts,
      cadenceRpm: simOut.cadenceRpm,
      speedKmh: simOut.speedKmh,
      heartRateBpm: state.bleStatus.hrConnected
        ? state.liveSensor.heartRateBpm
        : simOut.heartRateBpm,
    };
  }

  // Hardware ride: guard against stale/frozen watts if BLE notifications stall > 5s (#7)
  const lastTelemetryMs = state.ble?.lastTelemetryTimestampMs || 0;
  const isStale =
    !state.bleStatus.trainerConnected ||
    (lastTelemetryMs > 0 && Date.now() - lastTelemetryMs > STALE_HARDWARE_MS);

  if (isStale) {
    return {
      powerWatts: 0,
      cadenceRpm: 0,
      speedKmh: 0,
      heartRateBpm: state.bleStatus.hrConnected ? state.liveSensor.heartRateBpm : null,
    };
  }
  return { ...state.liveSensor };
}

function startTickLoop() {
  stopTickLoop();
  state.lastTickWallMs = performance.now();
  void applyTrainerSetpoint();

  state.tickTimer = setInterval(() => {
    if (!state.engine || state.engine.getState().status !== 'running') return;

    const { ticks, autoPause, advanceMs } = computeWallClockTicks(
      state.lastTickWallMs,
      performance.now(),
      5
    );
    if (autoPause) {
      pauseCurrentSession('Datorn vilade under passet — passet pausades automatiskt.');
      return;
    }
    if (ticks <= 0) return;
    state.lastTickWallMs += advanceMs;

    void applyTrainerSetpoint();

    let latestSample = state.liveSensor;
    let nextState = state.engine.getState();

    for (let i = 0; i < ticks; i++) {
      if (state.engine.getState().status !== 'running') break;
      latestSample = collectCurrentSample(nextState.rideSource || 'hardware');

      state.recentWatts.push(latestSample.powerWatts || 0);
      if (state.recentWatts.length > 3) state.recentWatts.shift();
      if (latestSample.heartRateBpm && latestSample.heartRateBpm > state.maxSessionHr) {
        state.maxSessionHr = latestSample.heartRateBpm;
      }

      nextState = state.engine.recordTick(latestSample);
      state.ticksSinceCheckpoint += 1;
    }

    updateControlModeUi();
    refreshCockpitUi(latestSample);

    if (state.ticksSinceCheckpoint >= 15 && nextState.status === 'running') {
      state.ticksSinceCheckpoint = 0;
      window.roburDesktop.saveRideCheckpoint(state.engine.toCheckpoint()).catch(() => {});
    }

    if (nextState.status === 'completed') {
      void finishAndAnalyzeSession();
    }
  }, 250);
}

function stopTickLoop() {
  if (state.tickTimer) {
    clearInterval(state.tickTimer);
    state.tickTimer = null;
  }
}

function refreshCockpitUi(latestSample = state.liveSensor) {
  if (!state.engine) return;
  const st = state.engine.getState();
  const ftp = state.engine.ftpWatts || state.settings.ftpWatts;
  const watts = latestSample.powerWatts ?? 0;
  const avg3s =
    state.recentWatts.length > 0
      ? Math.round(state.recentWatts.reduce((a, b) => a + b, 0) / state.recentWatts.length)
      : watts;

  $('ck-live-watts').textContent = String(watts);
  $('ck-3s-watts').textContent = `${avg3s} W`;
  $('ck-target-watts').textContent =
    st.targetErgWatts != null ? `${st.targetErgWatts} W` : `Motstånd ${st.manualResistancePct}%`;

  const pz = classifyPowerZone(watts / ftp);
  $('ck-power-zone-pill').textContent = pz.label;
  $('ck-power-zone-pill').style.color = safeCssColor(pz.color);

  const hr = latestSample.heartRateBpm;
  $('ck-live-hr').textContent = hr ? String(hr) : '--';
  $('ck-hr-pct').textContent =
    hr && state.settings.maxHr ? `${Math.round((hr / state.settings.maxHr) * 100)}%` : '--%';
  $('ck-hr-max').textContent = state.maxSessionHr > 0 ? `${state.maxSessionHr} bpm` : '-- bpm';

  const hzIdx = classifyHrZoneIndex(hr, state.hrZones);
  if (hzIdx != null) {
    const hz = state.hrZones[hzIdx];
    $('ck-hr-zone-pill').textContent = `Z${hzIdx + 1} (${hz.min_bpm}–${hz.max_bpm})`;
    $('ck-hr-zone-pill').style.color = HR_ZONE_COLORS[hzIdx];
  } else {
    $('ck-hr-zone-pill').textContent = 'Väntar puls';
    $('ck-hr-zone-pill').style.color = '#94a3b8';
  }

  $('ck-current-block-name').textContent = st.currentBlock?.label || 'Block';
  $('ck-block-counter').textContent = `${st.currentBlockIndex + 1} / ${state.selectedWorkout.blocks.length}`;
  $('ck-block-remaining').textContent = fmtDurationClock(st.blockRemainingSec);
  $('ck-block-progress-fill').style.width = `${Math.min(100, st.blockProgress * 100).toFixed(1)}%`;

  if (st.nextBlock) {
    const nw = st.nextBlock.freeRide
      ? 'Fri körning'
      : `${Math.round(st.nextBlock.powerStartPct * ftp * (st.intensityBiasPct / 100))} W`;
    $('ck-next-block-label').textContent = `Nästa: ${st.nextBlock.label} (${fmtDurationClock(st.nextBlock.durationSec)} @ ${nw})`;
  } else {
    $('ck-next-block-label').textContent = 'Sista blocket i passet!';
  }

  $('ck-live-cadence').textContent =
    latestSample.cadenceRpm != null ? String(latestSample.cadenceRpm) : '--';
  $('ck-live-speed').textContent = (latestSample.speedKmh || 0).toFixed(1);
  $('ck-elapsed-time').textContent = fmtDurationClock(st.elapsedSec);
  $('ck-total-remaining').textContent = `/ -${fmtDurationClock(st.remainingSec)}`;
  $('ck-distance-km').textContent = (st.distanceMeters / 1000).toFixed(2);

  const strip = $('ck-upcoming-strip');
  strip.innerHTML = '';
  state.selectedWorkout.blocks
    .slice(st.currentBlockIndex, st.currentBlockIndex + 4)
    .forEach((b, idx) => {
      const chip = document.createElement('div');
      chip.className = 'up-chip';
      chip.style.borderLeftColor = safeCssColor(b.zoneColor);
      const w = b.freeRide ? 'Fri' : `${Math.round(b.powerStartPct * ftp)}W`;
      chip.textContent = `${idx === 0 ? '▶ ' : ''}${b.label} · ${fmtDurationClock(b.durationSec)} (${w})`;
      strip.appendChild(chip);
    });

  drawCockpitCanvas();
}

function drawCockpitCanvas() {
  const canvas = $('cockpit-canvas');
  if (!canvas || !state.selectedWorkout) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  const workout = state.selectedWorkout;
  const ftp = state.engine ? state.engine.ftpWatts : state.settings.ftpWatts;
  const maxWattsScale = Math.max(ftp * 1.45, 260);
  const totalSec = Math.max(1, workout.totalDurationSec);
  const yForWatts = (watts) => H - 18 - Math.min(H - 26, (watts / maxWattsScale) * (H - 30));

  for (const b of workout.blocks) {
    const x1 = (b.startSec / totalSec) * W;
    const x2 = (b.endSec / totalSec) * W;
    const w1 = b.freeRide ? ftp * 0.65 : b.powerStartPct * ftp;
    const w2 = b.freeRide ? ftp * 0.65 : b.powerEndPct * ftp;
    const zc = safeCssColor(b.zoneColor);

    ctx.fillStyle = `${zc}55`;
    ctx.strokeStyle = zc;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x1, H - 18);
    ctx.lineTo(x1, yForWatts(w1));
    ctx.lineTo(x2, yForWatts(w2));
    ctx.lineTo(x2, H - 18);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  const ftpY = yForWatts(ftp);
  ctx.save();
  ctx.strokeStyle = '#fbbf24';
  ctx.setLineDash([6, 4]);
  ctx.lineWidth = 1.3;
  ctx.beginPath();
  ctx.moveTo(0, ftpY);
  ctx.lineTo(W, ftpY);
  ctx.stroke();
  ctx.fillStyle = '#fbbf24';
  ctx.font = 'bold 12px Segoe UI';
  ctx.fillText(`FTP ${ftp} W`, W - 82, ftpY - 6);
  ctx.restore();

  const samples = state.engine ? state.engine.getSamples() : [];
  if (samples.length > 1) {
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    samples.forEach((s, i) => {
      const x = (Math.min(totalSec, s.elapsedSec) / totalSec) * W;
      const y = yForWatts(s.powerWatts);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    const hrSamples = samples.filter((s) => s.heartRateBpm);
    if (hrSamples.length > 1) {
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 2;
      ctx.beginPath();
      hrSamples.forEach((s, i) => {
        const x = (Math.min(totalSec, s.elapsedSec) / totalSec) * W;
        const hrNorm = Math.max(0, Math.min(1, (s.heartRateBpm - 60) / 145));
        const y = H - 18 - hrNorm * (H - 34);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
  }

  if (state.engine) {
    const el = state.engine.getState().elapsedSec;
    const px = (Math.min(totalSec, el) / totalSec) * W;
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, H - 18);
    ctx.stroke();
  }
}

/* ---------- Post-Workout Analysis & Auto-Sync ---------- */
async function finishAndAnalyzeSession() {
  if (!state.engine || state.isFinishing || state.engine.isFinalized()) return;
  const samples = state.engine.getSamples();
  if (samples.length === 0) {
    showToast('Starta passet först så att mätdata spelas in!', true);
    return;
  }

  state.isFinishing = true;
  stopTickLoop();
  void state.ble?.releaseLoad();

  try {
    state.engine.stopEarly();
    state.engine.markFinalized();
    syncMainRideActiveFlag();
    await window.roburDesktop.clearRideCheckpoint().catch(() => {});
    $('btn-start-pause').textContent = '▶ Starta nytt pass';

    const sessionFtp = state.engine.ftpWatts || state.settings.ftpWatts;
    const rideSource = state.engine.rideSource || 'hardware';
    const startedAtIso = state.engine.startedAtIso || new Date().toISOString();
    const rideStartDate = new Date(startedAtIso);
    const localRideDate = localDateString(
      Number.isNaN(rideStartDate.getTime()) ? new Date() : rideStartDate
    );

    const summary = analyzeCompletedSession({
      samples,
      workout: state.selectedWorkout,
      ftpWatts: sessionFtp,
      hrZones: state.hrZones,
    });

    const coaching = generatePostWorkoutCoaching({
      summary,
      readiness: state.readiness,
    });

    const deterministicTs = Date.parse(startedAtIso) || Date.now();
    state.lastCompleted = {
      id: `ride-${deterministicTs}`,
      rideSource,
      workoutTitle: state.selectedWorkout.title,
      startedAtIso,
      summary,
      samples,
      coaching,
    };

    await window.roburDesktop.appendHistory({
      id: state.lastCompleted.id,
      rideSource,
      title: state.selectedWorkout.title,
      date: localRideDate,
      durationSec: summary.durationSec,
      avgPowerWatts: summary.avgPowerWatts,
      normalizedPowerWatts: summary.normalizedPowerWatts,
      tss: summary.tss,
      avgHrBpm: summary.avgHrBpm,
    });

    renderPostWorkoutAnalysis();
    await renderHistoryList();
    switchView('analysis');

    await runAutoDispatchForLastRide();
  } finally {
    state.isFinishing = false;
  }
}

function updateRoburSyncUi(st) {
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
  } else {
    $('an-robur-badge').textContent = 'Fristående';
    box.textContent = 'Ej inloggad på RoburformaAI — passet är sparat lokalt på datorn.';
    connectBtn.classList.remove('hidden');
  }
}

function updateStravaSyncUi(st) {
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
    connectBtn.classList.remove('hidden');
  } else {
    $('an-strava-badge').textContent = 'Ej inloggad';
    box.textContent = 'Logga in på Strava så skickas alla pass automatiskt direkt vid avslutat pass.';
    connectBtn.classList.remove('hidden');
  }
}

async function runAutoDispatchForLastRide({ forceRoburOnly = false, forceStravaOnly = false } = {}) {
  if (!state.lastCompleted) return;
  const doRobur = forceStravaOnly
    ? false
    : Boolean(state.settings.loggedIn && state.settings.autoUpload !== false);
  const doStrava = forceRoburOnly ? false : Boolean(state.strava.connected);

  const res = await dispatchCompletedWorkout({
    completedRide: state.lastCompleted,
    roburConnected: doRobur,
    stravaConnected: doStrava,
    uploadRoburFn: (payload) => window.roburDesktop.uploadCompletedWorkout(payload),
    uploadStravaFn: (payload) => window.roburDesktop.uploadStravaTcx(payload),
    onRoburState: (st) => {
      if (!forceStravaOnly) updateRoburSyncUi(st);
    },
    onStravaState: (st) => {
      if (!forceRoburOnly) updateStravaSyncUi(st);
    },
  });

  const sentTargets = [];
  if (res.robur.status === 'sent') sentTargets.push('RoburformaAI');
  if (res.strava.status === 'sent' || res.strava.status === 'pending') sentTargets.push('Strava');
  if (sentTargets.length > 0) {
    showToast(`Passet skickades automatiskt till ${sentTargets.join(' & ')}!`);
  }
}

function renderPostWorkoutAnalysis() {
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

async function renderHistoryList() {
  const list = await window.roburDesktop.listHistory();
  const wrap = $('history-list');
  wrap.innerHTML = '';
  if (!list || list.length === 0) {
    wrap.innerHTML = `<div class="empty-plan-box">Inga sparade pass på denna dator ännu.</div>`;
    return;
  }
  list.forEach((item) => {
    const div = document.createElement('div');
    div.className = 'history-item';
    const simTag = item.rideSource === 'simulator' ? ' · 🎮 Simulator' : '';
    div.innerHTML = `
      <div>
        <strong>${escHtml(item.title || 'Trainerpass')}</strong>
        <div class="muted-xs">${escHtml(item.date || '')} · Tid ${escHtml(fmtDurationClock(item.durationSec))}${simTag}</div>
      </div>
      <div class="muted-sm">
        NP <strong>${escHtml(item.normalizedPowerWatts || 0)} W</strong> · Snitt <strong>${escHtml(item.avgPowerWatts || 0)} W</strong> · Load <strong>${escHtml(item.tss || 0)} TSS</strong>${item.avgHrBpm ? ` · Puls <strong>${escHtml(item.avgHrBpm)} bpm</strong>` : ''}
      </div>
    `;
    wrap.appendChild(div);
  });
}

async function openSettingsModal() {
  const [s, st] = await Promise.all([
    window.roburDesktop.loadSettings(),
    window.roburDesktop.getStravaStatus(),
  ]);
  state.settings = { ...state.settings, ...s };
  state.strava = st;

  $('set-ftp').value = s.ftpWatts;
  $('set-weight').value = s.weightKg;
  $('set-maxhr').value = s.maxHr;
  $('set-resthr').value = s.restingHr;

  $('set-strava-status').textContent = st.connected
    ? `✓ Inloggad (${st.athleteName})`
    : 'Ej inloggad';
  $('btn-connect-strava-oauth').classList.toggle('hidden', st.connected);
  $('btn-disconnect-strava').classList.toggle('hidden', !st.connected);

  $('modal-settings').classList.remove('hidden');
}

async function triggerDirectStravaLogin() {
  try {
    const st = await window.roburDesktop.loginStrava();
    state.strava = st;
    refreshAccountAndModeUi();
    if (!$('modal-settings').classList.contains('hidden')) {
      await openSettingsModal();
    }
    showToast(`Inloggad på Strava (${st.athleteName})! Alla pass skickas nu automatiskt.`);
    if (state.lastCompleted && state.lastCompleted.rideSource !== 'simulator') {
      await runAutoDispatchForLastRide({ forceStravaOnly: true });
    }
  } catch (err) {
    if (!String(err.message).includes('stängdes')) {
      showToast(err.message || 'Strava-inloggningen avbröts.', true);
    }
  }
}

function setSimulatorEnabled(enabled, persist = true) {
  state.settings.useSimulator = Boolean(enabled);
  $('dot-sim').className = enabled ? 'status-dot sim' : 'status-dot offline';
  $('lbl-sim').textContent = enabled ? 'Simulator: PÅ' : 'Simulator: AV';
  if (persist) {
    window.roburDesktop.saveSettings({ useSimulator: state.settings.useSimulator });
  }
}

/* ---------- Bluetooth Hardware ---------- */
function setupBluetoothManager() {
  state.ble = new BleHardwareManager({
    autoReconnect: true,
    onControlWarning: (msg) => showToast(msg, true),
    onTrainerUnexpectedDisconnect: () => {
      if (
        state.engine &&
        state.engine.getState().status === 'running' &&
        state.engine.getState().rideSource === 'hardware'
      ) {
        pauseCurrentSession(
          'Wahoo KICKR tappade Bluetooth-anslutningen — passet pausades automatiskt och försöker återansluta...'
        );
      } else {
        showToast('Wahoo KICKR kopplades från Bluetooth.', true);
      }
    },
    onTelemetry: (t) => {
      state.liveSensor = { ...state.liveSensor, ...t };
      if (!state.engine || state.engine.getState().status !== 'running') {
        $('ck-live-watts').textContent = String(t.powerWatts ?? 0);
        $('ck-live-hr').textContent = t.heartRateBpm ? String(t.heartRateBpm) : '--';
        $('ck-live-cadence').textContent =
          t.cadenceRpm != null ? String(t.cadenceRpm) : '--';
      }
    },
    onStatusChange: (st) => {
      state.bleStatus = st;
      $('dot-trainer').className = st.trainerConnected ? 'status-dot online' : 'status-dot offline';
      $('lbl-trainer').textContent = st.trainerConnected
        ? `🚲 ${st.trainerName}${st.canControl === false ? ' (Mätare)' : ''}`
        : '🚲 Anslut KICKR';

      $('dot-hr').className = st.hrConnected ? 'status-dot online' : 'status-dot offline';
      $('lbl-hr').textContent = st.hrConnected ? `❤️ ${st.hrName}` : '❤️ Anslut Puls';

      updateControlModeUi();
    },
  });

  window.roburDesktop.onBleDevicesUpdated((devices) => {
    const listEl = $('ble-device-list');
    if (!devices || devices.length === 0) {
      listEl.innerHTML = `<div class="ble-scanning-placeholder">📡 Söker efter Bluetooth-enheter...</div>`;
      return;
    }
    listEl.innerHTML = '';
    devices.forEach((d) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ble-device-btn';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = d.deviceName || 'Okänd BLE-enhet';
      const actionSpan = document.createElement('span');
      actionSpan.className = 'muted-xs';
      actionSpan.textContent = 'Anslut →';
      btn.append(nameSpan, actionSpan);
      btn.addEventListener('click', () => {
        $('modal-ble-picker').classList.add('hidden');
        window.roburDesktop.selectBleDevice(d.deviceId);
      });
      listEl.appendChild(btn);
    });
  });
}

/* ---------- Crash-Recovery Checkpoint Banner (#12) ---------- */
async function checkPendingRideCheckpoint() {
  const cp = await window.roburDesktop.loadRideCheckpoint?.().catch?.(() => null);
  if (!cp || !cp.workout || !Array.isArray(cp.samples) || cp.samples.length === 0) return;

  state.recoveredCheckpoint = cp;
  const banner = $('recovery-banner');
  if (!banner) return;
  $('recovery-banner-text').textContent = `Avbrutet pass hittades: "${cp.workout.title || 'Pass'}" (${fmtDurationClock(cp.elapsedSec)} inspelat).`;
  banner.classList.remove('hidden');
}

/* ---------- Init & Event Wiring ---------- */
async function initApp() {
  setupBluetoothManager();

  const [savedSettings, stravaStatus, savedCustom] = await Promise.all([
    window.roburDesktop.loadSettings(),
    window.roburDesktop.getStravaStatus(),
    window.roburDesktop.listCustomWorkouts(),
  ]);

  state.settings = { ...state.settings, ...savedSettings };
  state.strava = stravaStatus;
  state.savedCustomWorkouts = savedCustom || [];
  state.hrZones = computeLocalHrZones(state.settings.maxHr, state.settings.restingHr);
  state.simulator.updateAthlete(state.settings);
  // Pass persist=false on startup so we don't perform unnecessary disk writes (#10)
  setSimulatorEnabled(state.settings.useSimulator, false);
  refreshAccountAndModeUi();

  if (savedSettings?.decryptionWarning) {
    showToast(
      'Sparade inloggningsuppgifter kunde inte dekrypteras på denna Windows-profil — din atletprofil har behållits. Logga in på nytt vid behov.',
      true
    );
  }

  $('btn-resume-checkpoint')?.addEventListener('click', () => {
    const cp = state.recoveredCheckpoint;
    $('recovery-banner')?.classList.add('hidden');
    if (!cp) return;
    state.selectedWorkout = cp.workout;
    state.engine = WorkoutSessionEngine.restoreFromCheckpoint(cp);
    state.recentWatts = [];
    state.maxSessionHr = cp.samples.reduce(
      (mx, s) => Math.max(mx, s.heartRateBpm || 0),
      0
    );
    $('ck-workout-title').textContent = cp.workout.title;
    $('ck-zone-badge').textContent = cp.workout.primaryZoneLabel;
    $('ck-zone-badge').style.color = safeCssColor(cp.workout.primaryZoneColor);
    $('btn-start-pause').textContent = '▶ Fortsätt (Space)';
    syncMainRideActiveFlag();
    updateControlModeUi();
    refreshCockpitUi();
    switchView('cockpit');
    showToast('Passet har återställts i pausat läge — tryck på Fortsätt eller Avsluta & Spara!');
  });

  $('btn-discard-checkpoint')?.addEventListener('click', () => {
    state.recoveredCheckpoint = null;
    $('recovery-banner')?.classList.add('hidden');
    window.roburDesktop.clearRideCheckpoint().catch(() => {});
  });

  window.addEventListener('beforeunload', () => {
    void state.ble?.releaseLoad();
  });

  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('inp-search-workout').addEventListener('input', renderLibraryViews);
  $('sel-zone-filter').addEventListener('change', renderLibraryViews);

  // BLE Hardware
  $('btn-connect-trainer').addEventListener('click', async () => {
    $('ble-picker-title').textContent = 'Välj din Wahoo KICKR';
    $('ble-device-list').innerHTML = `<div class="ble-scanning-placeholder">📡 Söker efter Wahoo KICKR...</div>`;
    $('modal-ble-picker').classList.remove('hidden');
    try {
      const info = await state.ble.connectTrainer();
      $('modal-ble-picker').classList.add('hidden');
      setSimulatorEnabled(false);
      if (info?.canControl === false) {
        showToast(
          `Ansluten till ${info.name} (endast effektmätning — denna sensor har inte FTMS/Wahoo-styrning).`
        );
      } else {
        showToast(`Ansluten till ${info?.name || 'Wahoo KICKR'}!`);
      }
    } catch (err) {
      $('modal-ble-picker').classList.add('hidden');
      if (!/cancel/i.test(String(err?.message || ''))) {
        showToast(`Bluetooth-anslutning misslyckades: ${err.message}`, true);
      }
    }
  });

  $('btn-connect-hr').addEventListener('click', async () => {
    $('ble-picker-title').textContent = 'Välj din pulsmätare';
    $('ble-device-list').innerHTML = `<div class="ble-scanning-placeholder">📡 Söker efter pulsmätare...</div>`;
    $('modal-ble-picker').classList.remove('hidden');
    try {
      const info = await state.ble.connectHeartRate();
      $('modal-ble-picker').classList.add('hidden');
      showToast(`Pulsmätare ansluten: ${info.name}!`);
    } catch (err) {
      $('modal-ble-picker').classList.add('hidden');
      if (!/cancel/i.test(String(err?.message || ''))) {
        showToast(`Kunde inte ansluta pulsmätare: ${err.message}`, true);
      }
    }
  });

  $('btn-cancel-ble').addEventListener('click', () => {
    $('modal-ble-picker').classList.add('hidden');
    window.roburDesktop.cancelBleSelection();
  });

  $('btn-toggle-sim').addEventListener('click', () => {
    if (hasActiveUnfinishedRide()) {
      showToast('Avsluta det pågående passet innan du växlar simulatorläge.', true);
      return;
    }
    setSimulatorEnabled(!state.settings.useSimulator);
  });

  // Simple RoburformaAI Login Modal
  $('btn-hdr-robur-login').addEventListener('click', openRoburLoginModal);
  $('btn-banner-login').addEventListener('click', openRoburLoginModal);
  $('btn-close-robur-login').addEventListener('click', () => {
    $('modal-robur-login').classList.add('hidden');
  });
  $('form-robur-login').addEventListener('submit', handleRoburLoginSubmit);

  $('btn-open-robur-popup').addEventListener('click', async () => {
    try {
      const res = await window.roburDesktop.openRoburWebLogin();
      state.settings = {
        ...state.settings,
        loggedIn: true,
        email: res.email,
        ...(res.athlete || {}),
      };
      onAthleteProfileUpdated();
      $('modal-robur-login').classList.add('hidden');
      refreshAccountAndModeUi();
      showToast(`Inloggad på RoburformaAI som ${res.email}!`);
      await syncWithRoburForma();
    } catch {
      // closed window
    }
  });

  $('btn-sync-from-modal').addEventListener('click', async () => {
    $('modal-robur-login').classList.add('hidden');
    await syncWithRoburForma();
  });

  $('btn-robur-logout').addEventListener('click', async () => {
    await window.roburDesktop.logoutRobur();
    state.settings.loggedIn = false;
    state.settings.email = '';
    state.plannedWorkouts = [];
    $('modal-robur-login').classList.add('hidden');
    refreshAccountAndModeUi();
    renderLibraryViews();
    showToast('Du har loggat ut från RoburformaAI och kör nu fristående.');
  });

  $('btn-sync-robur').addEventListener('click', syncWithRoburForma);

  // Profile & Strava Modal
  $('btn-open-settings').addEventListener('click', openSettingsModal);
  $('btn-hdr-strava-login').addEventListener('click', () => {
    if (state.strava.connected) openSettingsModal();
    else triggerDirectStravaLogin();
  });
  $('btn-close-settings').addEventListener('click', () => {
    $('modal-settings').classList.add('hidden');
  });

  $('btn-save-profile-only').addEventListener('click', async () => {
    const partial = {
      ftpWatts: Number($('set-ftp').value) || 200,
      weightKg: Number($('set-weight').value) || 78,
      maxHr: Number($('set-maxhr').value) || 186,
      restingHr: Number($('set-resthr').value) || 55,
    };
    const updated = await window.roburDesktop.saveSettings(partial);
    state.settings = { ...state.settings, ...updated };
    onAthleteProfileUpdated();
    $('modal-settings').classList.add('hidden');
    refreshAccountAndModeUi();
    renderLibraryViews();
    showToast('Profil & pulszoner sparade!');
  });

  $('btn-connect-strava-oauth').addEventListener('click', triggerDirectStravaLogin);

  $('btn-disconnect-strava').addEventListener('click', async () => {
    state.strava = await window.roburDesktop.disconnectStrava();
    refreshAccountAndModeUi();
    await openSettingsModal();
    showToast('Utloggad från Strava.');
  });

  // Custom Workout Builder & ZWO
  $('btn-open-builder').addEventListener('click', openWorkoutBuilderModal);
  $('btn-close-builder').addEventListener('click', () => {
    $('modal-builder').classList.add('hidden');
  });

  document.querySelectorAll('[data-add-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.addStep;
      if (kind === 'intervals') {
        state.builderDraftSteps.push({
          kind: 'intervals',
          repeat: 4,
          onDurationMin: 4,
          onPct: 105,
          offDurationMin: 2,
          offPct: 55,
        });
      } else if (kind === 'warmup') {
        state.builderDraftSteps.push({ kind: 'warmup', durationMin: 10, startPct: 50, endPct: 75 });
      } else if (kind === 'cooldown') {
        state.builderDraftSteps.push({ kind: 'cooldown', durationMin: 8, startPct: 65, endPct: 45 });
      } else {
        state.builderDraftSteps.push({ kind: 'steady', durationMin: 15, startPct: 80 });
      }
      renderBuilderSteps();
    });
  });

  $('btn-save-built-workout').addEventListener('click', async () => {
    try {
      const wo = buildCustomWorkout({
        title: $('bld-title').value.trim() || 'Eget pass',
        description: $('bld-desc').value.trim(),
        steps: state.builderDraftSteps,
      });
      state.savedCustomWorkouts = await window.roburDesktop.saveCustomWorkout(wo);
      $('modal-builder').classList.add('hidden');
      renderLibraryViews();
      showToast(`Sparade "${wo.title}"!`);
    } catch (err) {
      showToast(err.message || 'Kunde inte spara passet.', true);
    }
  });

  $('btn-delete-custom').addEventListener('click', async () => {
    if (
      !state.previewWorkout ||
      (state.previewWorkout.source !== 'custom' && state.previewWorkout.source !== 'zwo')
    ) {
      return;
    }
    state.savedCustomWorkouts = await window.roburDesktop.deleteCustomWorkout(
      state.previewWorkout.id
    );
    $('modal-workout-detail').classList.add('hidden');
    renderLibraryViews();
    showToast('Passet borttaget.');
  });

  $('btn-import-zwo').addEventListener('click', async () => {
    try {
      const file = await window.roburDesktop.importZwoFile();
      if (!file) return;
      const wo = parseZwoWorkout(file.content);
      state.savedCustomWorkouts = await window.roburDesktop.saveCustomWorkout(wo);
      renderLibraryViews();
      const loaded = loadWorkoutIntoCockpit(wo, 'erg');
      const warnSuffix =
        wo.warnings && wo.warnings.length > 0 ? ` (${wo.warnings[0]})` : '';
      if (loaded) {
        showToast(`Importerade och sparade "${wo.title}"${warnSuffix} — redo att köra!`);
      }
    } catch (err) {
      showToast(err.message || 'Kunde inte läsa .ZWO-filen.', true);
    }
  });

  // Preview Modal
  $('btn-close-detail').addEventListener('click', () => {
    $('modal-workout-detail').classList.add('hidden');
  });
  $('btn-launch-erg').addEventListener('click', () => {
    if (state.previewWorkout) loadWorkoutIntoCockpit(state.previewWorkout, 'erg');
  });
  $('btn-launch-free').addEventListener('click', () => {
    if (state.previewWorkout) loadWorkoutIntoCockpit(state.previewWorkout, 'resistance');
  });

  // Cockpit controls
  $('btn-start-pause').addEventListener('click', startOrPauseSession);
  $('btn-skip-block').addEventListener('click', () => {
    if (!state.engine) return;
    const afterSkip = state.engine.skipToNextBlock();
    if (afterSkip.status === 'completed') {
      void finishAndAnalyzeSession();
      return;
    }
    updateControlModeUi();
    void applyTrainerSetpoint();
    refreshCockpitUi();
  });
  $('btn-finish-ride').addEventListener('click', () => {
    void finishAndAnalyzeSession();
  });

  $('btn-mode-erg').addEventListener('click', () => {
    if (!state.engine) return;
    state.engine.setControlMode('erg');
    updateControlModeUi();
    void applyTrainerSetpoint();
    refreshCockpitUi();
  });
  $('btn-mode-res').addEventListener('click', () => {
    if (!state.engine) return;
    state.engine.setControlMode('resistance');
    updateControlModeUi();
    void applyTrainerSetpoint();
    refreshCockpitUi();
  });

  document.querySelectorAll('[data-bias]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.engine) return;
      state.engine.adjustIntensityBias(Number(btn.dataset.bias));
      updateControlModeUi();
      void applyTrainerSetpoint();
      refreshCockpitUi();
    });
  });

  document.querySelectorAll('[data-res]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.engine) return;
      state.engine.adjustManualResistance(Number(btn.dataset.res));
      updateControlModeUi();
      void applyTrainerSetpoint();
      refreshCockpitUi();
    });
  });

  $('inp-res-slider').addEventListener('input', (e) => {
    if (!state.engine) return;
    state.engine.setControlMode('resistance', Number(e.target.value));
    updateControlModeUi();
    void applyTrainerSetpoint();
    refreshCockpitUi();
  });

  // Post-workout retry & connect shortcuts
  $('btn-retry-robur').addEventListener('click', () =>
    runAutoDispatchForLastRide({ forceRoburOnly: true })
  );
  $('btn-retry-strava').addEventListener('click', () =>
    runAutoDispatchForLastRide({ forceStravaOnly: true })
  );
  $('btn-connect-robur-after').addEventListener('click', openRoburLoginModal);
  $('btn-connect-strava-after').addEventListener('click', triggerDirectStravaLogin);

  $('btn-export-tcx').addEventListener('click', async () => {
    if (!state.lastCompleted) return;
    const tcxXml = exportSessionTcx(state.lastCompleted);
    const slug = state.lastCompleted.workoutTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const rideDate = localDateString(
      state.lastCompleted.startedAtIso ? new Date(state.lastCompleted.startedAtIso) : new Date()
    );
    const res = await window.roburDesktop.saveTcxFile({
      defaultFileName: `${rideDate}-${slug || 'kickr-pass'}.tcx`,
      tcxXml,
    });
    if (res?.saved) showToast(`Sparade .TCX-fil: ${res.filePath}`);
  });

  // Safe Cockpit Keyboard Shortcuts (#25)
  window.addEventListener('keydown', (e) => {
    const activeEl = e.target || document.activeElement;
    if (activeEl?.isContentEditable && e.key !== 'Escape') return;

    const action = classifyCockpitKeyAction({
      key: e.key,
      code: e.code,
      repeat: Boolean(e.repeat),
      activeTag: activeEl?.tagName || '',
      activeInputType: activeEl?.type || '',
      hasOpenModal: hasAnyOpenModal(),
      isCockpitActive: $('view-cockpit').classList.contains('active'),
    });

    if (!action) return;
    if (action === 'close_modals') {
      closeAllModals();
    } else if (action === 'toggle_pause') {
      e.preventDefault();
      startOrPauseSession();
    } else if (action === 'increase' && state.engine) {
      e.preventDefault();
      if (state.engine.getState().effectiveMode === 'erg') state.engine.adjustIntensityBias(1);
      else state.engine.adjustManualResistance(2);
      updateControlModeUi();
      void applyTrainerSetpoint();
      refreshCockpitUi();
    } else if (action === 'decrease' && state.engine) {
      e.preventDefault();
      if (state.engine.getState().effectiveMode === 'erg') state.engine.adjustIntensityBias(-1);
      else state.engine.adjustManualResistance(-2);
      updateControlModeUi();
      void applyTrainerSetpoint();
      refreshCockpitUi();
    }
  });

  renderLibraryViews();
  loadWorkoutIntoCockpit(state.selectedWorkout, 'erg', { confirmIfActive: false });
  switchView('library');
  await renderHistoryList();
  await checkPendingRideCheckpoint();

  if (state.settings.loggedIn) {
    syncWithRoburForma();
  }
}

initApp();
