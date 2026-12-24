import {
  BUILT_IN_WORKOUTS,
  parseZwoWorkout,
  classifyPowerZone,
  computeLocalHrZones,
  buildCustomWorkout,
} from '../core/workout-parser.js';
import { WorkoutSessionEngine } from '../core/session-engine.js';
import {
  analyzeCompletedSession,
  classifyHrZoneIndex,
  exportSessionTcx,
} from '../core/workout-analytics.js';
import { generatePostWorkoutCoaching } from '../core/robur-api-client.js';
import { TrainerSimulator } from '../core/simulator.js';
import { BleHardwareManager } from './ble-hardware-manager.js';

const RPE_LABELS = {
  1: '1 — Mycket lätt',
  2: '2 — Lätt',
  3: '3 — Måttlig',
  4: '4 — Ganska lätt',
  5: '5 — Medel',
  6: '6 — Något ansträngande',
  7: '7 — Ansträngande',
  8: '8 — Mycket ansträngande',
  9: '9 — Extremt ansträngande',
  10: '10 — Maximal utmattning',
};

const HR_ZONE_COLORS = ['#64748b', '#3b82f6', '#10b981', '#f59e0b', '#ef4444'];

const state = {
  settings: {
    ftpWatts: 200,
    weightKg: 78,
    maxHr: 186,
    restingHr: 55,
    hasApiKey: false,
    maskedApiKey: '',
    useSimulator: false,
  },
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
  importedZwoWorkouts: [],
  selectedWorkout: BUILT_IN_WORKOUTS[4] || BUILT_IN_WORKOUTS[0],
  previewWorkout: null,

  builderDraftSteps: [],

  // Active session & hardware
  engine: null,
  tickTimer: null,
  simulator: new TrainerSimulator({ ftpWatts: 200 }),
  ble: null,
  bleStatus: { trainerConnected: false, hrConnected: false },
  liveSensor: { powerWatts: 0, cadenceRpm: null, speedKmh: 0, heartRateBpm: null },
  recentWatts: [],
  maxSessionHr: 0,

  lastCompleted: null,
};

function $(id) {
  return document.getElementById(id);
}

function fmtDurationClock(totalSec) {
  const sec = Math.max(0, Math.round(totalSec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function fmtCardHours(totalSec) {
  const h = Math.floor(totalSec / 3600);
  const m = Math.round((totalSec % 3600) / 60);
  return `${h}h${String(m).padStart(2, '0')}`;
}

function showToast(msg, isError = false) {
  const bar = $('toast-bar');
  bar.textContent = msg;
  bar.classList.toggle('error', isError);
  bar.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => bar.classList.add('hidden'), 5500);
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

/* ---------- Integration & Standalone Banner Refresh ---------- */
function refreshIntegrationBadges() {
  const hasRobur = Boolean(state.settings.hasApiKey);
  const hasStrava = Boolean(state.strava.connected);

  $('hdr-ftp-val').textContent = `${state.settings.ftpWatts} W`;
  $('badge-strava-hdr').classList.toggle('hidden', !hasStrava);
  $('badge-strava-hdr').textContent = hasStrava
    ? `● Strava (${state.strava.athleteName || 'Kopplad'})`
    : '● Strava';
  $('badge-robur-hdr').classList.toggle('hidden', !hasRobur);

  $('btn-sync-robur').classList.toggle('hidden', !hasRobur);
  $('robur-plan-section').classList.toggle('hidden', !hasRobur);

  const activeModes = ['Fristående läge'];
  if (hasStrava) activeModes.push(`Strava (${state.strava.athleteName || 'Kopplad'})`);
  if (hasRobur) activeModes.push('RoburformaAI');
  $('mode-status-label').textContent = activeModes.join('  •  ');

  if (!hasRobur) {
    $('banner-heading').textContent = 'Fristående Träningsbibliotek & Passbyggare';
    $('robur-readiness-line').textContent = `Aktiv lokal profil: FTP ${state.settings.ftpWatts} W  •  Vikt ${state.settings.weightKg} kg  •  Maxpuls ${state.settings.maxHr} bpm (Z1–Z5 klara)${hasStrava ? '  •  Strava redo för uppladdning' : ''}`;
  }

  // Post-workout destination badges
  $('an-strava-badge').textContent = hasStrava
    ? `✓ Kopplad (${state.strava.athleteName || 'Strava'})`
    : 'Klicka på knappen för att koppla Strava';
  $('an-robur-badge').textContent = hasRobur
    ? '✓ API-nyckel aktiv'
    : 'Ej kopplad (valfritt)';
}

/* ---------- SVG Mini Chart ---------- */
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

    if (b.isRamp) {
      shapes.push(
        `<polygon points="${x1.toFixed(1)},${height} ${x1.toFixed(1)},${y1.toFixed(1)} ${(x1 + bw).toFixed(1)},${y2.toFixed(1)} ${(x1 + bw).toFixed(1)},${height}" fill="${b.zoneColor}" opacity="0.9" />`
      );
    } else {
      shapes.push(
        `<rect x="${x1.toFixed(1)}" y="${y1.toFixed(1)}" width="${bw.toFixed(1)}" height="${(height - y1).toFixed(1)}" rx="1.5" fill="${b.zoneColor}" opacity="0.9" />`
      );
    }
  }

  if (showFtpLine) {
    const ftpY = (height - (1.0 / maxPct) * (height - 6)).toFixed(1);
    shapes.push(
      `<line x1="0" y1="${ftpY}" x2="${w}" y2="${ftpY}" stroke="#fbbf24" stroke-width="1.2" stroke-dasharray="4 3" />`,
      `<text x="${w - 6}" y="${ftpY - 4}" fill="#fbbf24" font-size="10" text-anchor="end">FTP ${state.settings.ftpWatts} W</text>`
    );
  }

  return `<svg class="card-mini-chart" viewBox="0 0 ${w} ${height}" preserveAspectRatio="none">${shapes.join('')}</svg>`;
}

function renderWorkoutCard(workout) {
  const card = document.createElement('article');
  card.className = 'workout-card';
  const glow = `${workout.primaryZoneColor}24`;
  const prefixTag =
    workout.source === 'custom'
      ? '★ Eget pass • '
      : workout.source === 'zwo'
        ? 'ZWO • '
        : workout.scheduledDate
          ? `📅 ${workout.scheduledDate} • `
          : '';

  card.innerHTML = `
    <div class="card-visual" style="background: linear-gradient(180deg, ${glow} 0%, transparent 90%);">
      <div class="card-meta-top">
        <span class="card-duration">⏱ ${fmtCardHours(workout.totalDurationSec)}</span>
        <span class="zone-pill" style="border-color:${workout.primaryZoneColor}66; color:${workout.primaryZoneColor}">
          ● ${workout.primaryZoneLabel}
        </span>
      </div>
      ${buildWorkoutSvg(workout, 78, false)}
    </div>
    <div class="card-footer">
      <div class="card-title">${workout.title}</div>
      <div class="card-substats">
        <span>${prefixTag}Load ~${workout.estimatedTss} TSS</span>
        <span>IF ${workout.estimatedIf}</span>
      </div>
    </div>
  `;
  card.addEventListener('click', () => openWorkoutDetailModal(workout));
  return card;
}

function renderLibraryViews() {
  if (state.settings.hasApiKey) {
    const planGrid = $('robur-plan-grid');
    planGrid.innerHTML = '';
    if (state.plannedWorkouts.length === 0) {
      planGrid.innerHTML = `<div class="empty-plan-box">
        Inga kommande cykelpass hittades i 14-dagarsplanen just nu — klicka på <strong>"Synka RoburformaAI"</strong> eller välj ett pass ur biblioteket nedan.
      </div>`;
    } else {
      state.plannedWorkouts.forEach((w) => planGrid.appendChild(renderWorkoutCard(w)));
    }
  }

  const libGrid = $('library-grid');
  libGrid.innerHTML = '';
  const q = $('inp-search-workout').value.trim().toLowerCase();
  const zf = $('sel-zone-filter').value;
  const allLib = [
    ...state.savedCustomWorkouts,
    ...state.importedZwoWorkouts,
    ...BUILT_IN_WORKOUTS,
  ];

  allLib
    .filter((w) => {
      if (zf !== 'ALL' && w.primaryZoneId !== zf) return false;
      if (q && !`${w.title} ${w.description}`.toLowerCase().includes(q)) return false;
      return true;
    })
    .forEach((w) => libGrid.appendChild(renderWorkoutCard(w)));
}

/* ---------- Workout Detail Modal ---------- */
function openWorkoutDetailModal(workout) {
  state.previewWorkout = workout;
  const ftp = state.settings.ftpWatts;
  $('md-duration-pill').textContent = fmtCardHours(workout.totalDurationSec);
  $('md-zone-pill').textContent = workout.primaryZoneLabel;
  $('md-zone-pill').style.color = workout.primaryZoneColor;
  $('md-source-badge').textContent =
    workout.source === 'roburformaai'
      ? `Från RoburformaAI (${workout.scheduledDate || 'Planerad'})`
      : workout.source === 'custom'
        ? 'Eget lokalt pass'
        : workout.source === 'zwo'
          ? 'Importerad .ZWO'
          : 'Inbyggt passbibliotek';

  $('btn-delete-custom').classList.toggle('hidden', workout.source !== 'custom');

  $('md-title').textContent = workout.title;
  $('md-desc').textContent = workout.description || 'Strukturerat cykelpass för trainer.';

  if (workout.why) {
    $('md-why').textContent = `PT-motivering: ${workout.why}`;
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
    row.style.borderLeftColor = b.zoneColor;
    const wText = b.freeRide
      ? 'Fri motståndsstyrning'
      : b.isRamp
        ? `${Math.round(b.powerStartPct * ftp)} → ${Math.round(b.powerEndPct * ftp)} W (${Math.round(b.powerStartPct * 100)}–${Math.round(b.powerEndPct * 100)}% FTP)`
        : `${Math.round(b.powerStartPct * ftp)} W (${Math.round(b.powerStartPct * 100)}% FTP)`;
    row.innerHTML = `<span><strong>${fmtDurationClock(b.durationSec)}</strong> · ${b.label}</span><span>${wText}</span>`;
    listEl.appendChild(row);
  });

  $('modal-workout-detail').classList.remove('hidden');
}

/* ---------- Standalone Custom Workout Builder ---------- */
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
        <strong>Intervallset</strong>
        <div class="builder-step-inputs">
          Antal <input type="number" min="1" max="30" data-idx="${idx}" data-field="repeat" value="${step.repeat}" /> ×
          Arbete (min) <input type="number" min="0.5" step="0.5" data-idx="${idx}" data-field="onDurationMin" value="${step.onDurationMin}" />
          @ %FTP <input type="number" min="40" max="200" data-idx="${idx}" data-field="onPct" value="${step.onPct}" />
          | Vila (min) <input type="number" min="0.5" step="0.5" data-idx="${idx}" data-field="offDurationMin" value="${step.offDurationMin}" />
          @ %FTP <input type="number" min="35" max="100" data-idx="${idx}" data-field="offPct" value="${step.offPct}" />
        </div>
        <button class="btn btn-danger btn-sm" data-rm-step="${idx}" type="button">✕</button>
      `;
    } else if (step.kind === 'warmup' || step.kind === 'cooldown') {
      const lbl = step.kind === 'warmup' ? 'Uppvärmning' : 'Nedvarvning';
      row.innerHTML = `
        <strong>${lbl}</strong>
        <div class="builder-step-inputs">
          Tid (min) <input type="number" min="1" max="60" data-idx="${idx}" data-field="durationMin" value="${step.durationMin}" />
          Start %FTP <input type="number" min="35" max="120" data-idx="${idx}" data-field="startPct" value="${step.startPct}" />
          → Slut %FTP <input type="number" min="35" max="120" data-idx="${idx}" data-field="endPct" value="${step.endPct}" />
        </div>
        <button class="btn btn-danger btn-sm" data-rm-step="${idx}" type="button">✕</button>
      `;
    } else {
      row.innerHTML = `
        <strong>Jämn effekt</strong>
        <div class="builder-step-inputs">
          Tid (min) <input type="number" min="1" max="180" data-idx="${idx}" data-field="durationMin" value="${step.durationMin}" />
          @ %FTP <input type="number" min="40" max="160" data-idx="${idx}" data-field="startPct" value="${step.startPct}" />
        </div>
        <button class="btn btn-danger btn-sm" data-rm-step="${idx}" type="button">✕</button>
      `;
    }
    wrap.appendChild(row);
  });

  wrap.querySelectorAll('input[data-idx]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const i = Number(inp.dataset.idx);
      const f = inp.dataset.field;
      state.builderDraftSteps[i][f] = Number(inp.value);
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
function loadWorkoutIntoCockpit(workout, initialMode = 'erg') {
  stopTickLoop();
  state.selectedWorkout = workout;
  state.engine = new WorkoutSessionEngine({
    workout,
    ftpWatts: state.settings.ftpWatts,
  });
  if (initialMode === 'resistance' || workout.blocks[0]?.freeRide) {
    state.engine.setControlMode('resistance', 25);
  }
  state.recentWatts = [];
  state.maxSessionHr = 0;

  $('ck-workout-title').textContent = workout.title;
  $('ck-zone-badge').textContent = workout.primaryZoneLabel;
  $('ck-zone-badge').style.color = workout.primaryZoneColor;
  $('btn-start-pause').textContent = '▶ Starta pass';

  updateControlModeUi();
  refreshCockpitUi();
  $('modal-workout-detail').classList.add('hidden');
  switchView('cockpit');
}

function updateControlModeUi() {
  if (!state.engine) return;
  const st = state.engine.getState();
  const isErg = st.controlMode === 'erg';
  $('btn-mode-erg').classList.toggle('active', isErg);
  $('btn-mode-res').classList.toggle('active', !isErg);
  $('erg-controls-group').classList.toggle('hidden', !isErg);
  $('res-controls-group').classList.toggle('hidden', isErg);
  $('ck-bias-readout').textContent = `${st.intensityBiasPct}%`;
  $('ck-res-readout').textContent = `${st.manualResistancePct}%`;
  $('inp-res-slider').value = String(st.manualResistancePct);
}

async function applyTrainerSetpoint() {
  if (!state.engine) return;
  const st = state.engine.getState();
  if (st.controlMode === 'erg' && st.targetErgWatts != null) {
    if (state.settings.useSimulator) state.simulator.setErgWatts(st.targetErgWatts);
    if (state.bleStatus.trainerConnected) {
      await state.ble.setErgTargetWatts(st.targetErgWatts).catch(() => {});
    }
  } else {
    if (state.settings.useSimulator) {
      state.simulator.setManualResistancePercent(st.manualResistancePct);
    }
    if (state.bleStatus.trainerConnected) {
      await state.ble.setManualResistancePercent(st.manualResistancePct).catch(() => {});
    }
  }
}

function startOrPauseSession() {
  if (!state.engine) {
    loadWorkoutIntoCockpit(state.selectedWorkout || BUILT_IN_WORKOUTS[0]);
  }
  const st = state.engine.getState();

  if (!state.bleStatus.trainerConnected && !state.settings.useSimulator) {
    setSimulatorEnabled(true);
    showToast('Ingen Wahoo KICKR ansluten — Simulatorläge aktiverades automatiskt (anslut KICKR i toppen när du vill!).');
  }

  if (st.status === 'idle' || st.status === 'paused') {
    if (st.status === 'idle') state.engine.start();
    else state.engine.resume();
    $('btn-start-pause').textContent = '⏸ Pausa (Space)';
    startTickLoop();
  } else if (st.status === 'running') {
    state.engine.pause();
    $('btn-start-pause').textContent = '▶ Fortsätt (Space)';
    stopTickLoop();
  }
}

function startTickLoop() {
  stopTickLoop();
  applyTrainerSetpoint();
  state.tickTimer = setInterval(async () => {
    if (!state.engine || state.engine.getState().status !== 'running') return;
    await applyTrainerSetpoint();

    let sampleInput;
    if (state.settings.useSimulator && !state.bleStatus.trainerConnected) {
      const simOut = state.simulator.tick(1);
      sampleInput = {
        powerWatts: simOut.powerWatts,
        cadenceRpm: simOut.cadenceRpm,
        speedKmh: simOut.speedKmh,
        heartRateBpm: state.bleStatus.hrConnected
          ? state.liveSensor.heartRateBpm
          : simOut.heartRateBpm,
      };
    } else {
      sampleInput = { ...state.liveSensor };
    }

    state.recentWatts.push(sampleInput.powerWatts || 0);
    if (state.recentWatts.length > 3) state.recentWatts.shift();
    if (sampleInput.heartRateBpm && sampleInput.heartRateBpm > state.maxSessionHr) {
      state.maxSessionHr = sampleInput.heartRateBpm;
    }

    const nextState = state.engine.recordTick(sampleInput);
    refreshCockpitUi(sampleInput);

    if (nextState.status === 'completed') {
      finishAndAnalyzeSession();
    }
  }, 1000);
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
  const ftp = state.settings.ftpWatts;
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
  $('ck-power-zone-pill').style.color = pz.color;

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
      chip.style.borderLeftColor = b.zoneColor;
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
  const ftp = state.settings.ftpWatts;
  const maxWattsScale = Math.max(ftp * 1.45, 260);
  const totalSec = Math.max(1, workout.totalDurationSec);
  const yForWatts = (watts) => H - 18 - Math.min(H - 26, (watts / maxWattsScale) * (H - 30));

  for (const b of workout.blocks) {
    const x1 = (b.startSec / totalSec) * W;
    const x2 = (b.endSec / totalSec) * W;
    const w1 = b.freeRide ? ftp * 0.65 : b.powerStartPct * ftp;
    const w2 = b.freeRide ? ftp * 0.65 : b.powerEndPct * ftp;

    ctx.fillStyle = `${b.zoneColor}55`;
    ctx.strokeStyle = b.zoneColor;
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

/* ---------- Finish Ride, Standalone Analysis, Strava Upload & RoburformaAI Upload ---------- */
async function finishAndAnalyzeSession() {
  stopTickLoop();
  if (!state.engine) return;
  const samples = state.engine.getSamples();
  if (samples.length === 0) {
    showToast('Inga mätpunkter spelades in ännu — starta passet först!', true);
    return;
  }

  state.engine.stopEarly();
  $('btn-start-pause').textContent = '▶ Starta nytt pass';

  const summary = analyzeCompletedSession({
    samples,
    workout: state.selectedWorkout,
    ftpWatts: state.settings.ftpWatts,
    hrZones: state.hrZones,
  });

  const coaching = generatePostWorkoutCoaching({
    summary,
    readiness: state.readiness,
  });

  state.lastCompleted = {
    id: `ride-${Date.now()}`,
    workoutTitle: state.selectedWorkout.title,
    startedAtIso: state.engine.startedAtIso || new Date().toISOString(),
    summary,
    samples,
    coaching,
  };

  await window.roburDesktop.appendHistory({
    title: state.selectedWorkout.title,
    date: new Date().toISOString().slice(0, 10),
    durationSec: summary.durationSec,
    avgPowerWatts: summary.avgPowerWatts,
    normalizedPowerWatts: summary.normalizedPowerWatts,
    tss: summary.tss,
    avgHrBpm: summary.avgHrBpm,
  });

  renderPostWorkoutAnalysis();
  await renderHistoryList();
  switchView('analysis');
}

function renderPostWorkoutAnalysis() {
  const item = state.lastCompleted;
  if (!item) return;
  const { summary, coaching, workoutTitle } = item;

  $('post-workout-container').classList.remove('hidden');
  $('an-title').textContent = workoutTitle;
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
      <span><strong>Z${idx + 1}</strong> (${z.min_bpm}–${z.max_bpm})</span>
      <div class="z-bar-bg"><div class="z-bar-fill" style="width:${pct}%; background:${HR_ZONE_COLORS[idx]}"></div></div>
      <span>${fmtDurationClock(sec)}</span>
    `;
    hzWrap.appendChild(row);
  });

  const tbody = $('an-splits-tbody');
  tbody.innerHTML = '';
  summary.blockSplits.forEach((b) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${b.label}</td>
      <td>${fmtDurationClock(b.durationSec)}</td>
      <td>${b.targetWatts ? `${b.targetWatts} W` : 'Fri'}</td>
      <td><strong>${b.avgWatts} W</strong></td>
      <td>${b.compliancePct != null ? `${b.compliancePct}%` : '—'}</td>
      <td>${b.avgHr ? `${b.avgHr} / ${b.maxHr} bpm` : '—'}</td>
    `;
    tbody.appendChild(tr);
  });

  $('strava-result-box').classList.add('hidden');
  $('btn-upload-strava').disabled = false;
  $('btn-upload-strava').textContent = '🧡 Skicka pass till Strava';

  $('upload-result-box').classList.add('hidden');
  $('btn-upload-robur').disabled = false;
  $('btn-upload-robur').textContent = '🚀 Skicka till app.roburformaai.app';
  refreshIntegrationBadges();
}

async function uploadLastRideToStrava() {
  if (!state.lastCompleted) return;
  if (!state.strava.connected) {
    await openSettingsModal();
    showToast('Koppla ditt Strava-konto under "2. Strava-koppling" först.', true);
    return;
  }

  const btn = $('btn-upload-strava');
  btn.disabled = true;
  btn.textContent = '⏳ Laddar upp 1 Hz .TCX till Strava...';

  try {
    const tcxXml = exportSessionTcx(state.lastCompleted);
    const s = state.lastCompleted.summary;
    const userNote = $('inp-ride-notes').value.trim();
    const autoSummary = `Kört i RoburTrainer (Wahoo KICKR) • NP ${s.normalizedPowerWatts} W • Snitt ${s.avgPowerWatts} W • TSS ${s.tss}${s.avgHrBpm ? ` • Snittpuls ${s.avgHrBpm} bpm` : ''}`;
    const description = userNote ? `${userNote}\n\n${autoSummary}` : autoSummary;

    const result = await window.roburDesktop.uploadStravaTcx({
      tcxXml,
      name: state.lastCompleted.workoutTitle,
      description,
      externalId: `${state.lastCompleted.id}.tcx`,
    });

    const box = $('strava-result-box');
    box.classList.remove('hidden');
    box.innerHTML = `
      <strong>✓ Uppladdat till Strava!</strong><br/>
      Aktiviteten är publicerad med komplett effekt- och pulsgraf.
      <br/><a href="#" id="lnk-open-strava-activity">Öppna passet på Strava ↗</a>
    `;
    box.querySelector('#lnk-open-strava-activity')?.addEventListener('click', (e) => {
      e.preventDefault();
      window.roburDesktop.openExternal(result.activityUrl);
    });

    btn.textContent = '✓ Uppladdat till Strava';
    showToast('Passet är uppladdat till Strava!');
  } catch (err) {
    btn.disabled = false;
    btn.textContent = '🧡 Försök skicka till Strava igen';
    showToast(err.message || 'Strava-uppladdningen misslyckades.', true);
  }
}

async function uploadLastRideToRobur() {
  if (!state.lastCompleted) return;
  if (!state.settings.hasApiKey) {
    await openSettingsModal();
    showToast('Ange en RoburformaAI API-nyckel (hck_...) om du vill synka dit.', true);
    return;
  }

  const btn = $('btn-upload-robur');
  btn.disabled = true;
  btn.textContent = '⏳ Skickar till app.roburformaai.app...';

  try {
    const rpe = Number($('inp-rpe').value) || 7;
    const userComment = $('inp-ride-notes').value;
    const res = await window.roburDesktop.uploadCompletedWorkout({
      summary: state.lastCompleted.summary,
      workoutTitle: state.lastCompleted.workoutTitle,
      rpe,
      userComment,
      date: new Date().toISOString().slice(0, 10),
    });

    const box = $('upload-result-box');
    box.classList.remove('hidden');
    box.innerHTML = `
      <strong>✓ Synkat till RoburformaAI!</strong>${res?.activity_id ? ` (ID: <code>${res.activity_id}</code>)` : ''}<br/>
      <a href="#" id="lnk-open-robur-after" style="color:#6ee7b7;font-weight:700;">Öppna AI-analys i app.roburformaai.app ↗</a>
    `;
    box.querySelector('#lnk-open-robur-after')?.addEventListener('click', (e) => {
      e.preventDefault();
      window.roburDesktop.openExternal('https://app.roburformaai.app');
    });

    btn.textContent = '✓ Skickat till RoburformaAI';
    showToast('Passet har skickats till app.roburformaai.app!');
  } catch (err) {
    btn.disabled = false;
    btn.textContent = '🚀 Försök skicka igen';
    showToast(err.message || 'Uppladdning till RoburformaAI misslyckades.', true);
  }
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
    div.innerHTML = `
      <div>
        <strong>${item.title}</strong>
        <div class="muted-xs">${item.date || ''} · Tid ${fmtDurationClock(item.durationSec)}</div>
      </div>
      <div class="muted-sm">
        NP <strong>${item.normalizedPowerWatts || 0} W</strong> · Snitt <strong>${item.avgPowerWatts || 0} W</strong> · Load <strong>${item.tss || 0} TSS</strong>${item.avgHrBpm ? ` · Puls <strong>${item.avgHrBpm} bpm</strong>` : ''}
      </div>
    `;
    wrap.appendChild(div);
  });
}

/* ---------- Settings, Strava OAuth & Optional RoburformaAI Sync ---------- */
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

  $('set-strava-cid').value = st.clientId || '';
  $('set-strava-secret').value = '';
  $('set-strava-secret').placeholder = st.hasClientSecret
    ? '•••••••• (sparad krypterat — lämna tomt för att behålla)'
    : 'Klistra in Client Secret...';
  $('set-strava-status').textContent = st.connected
    ? `✓ Kopplad som ${st.athleteName || 'Strava-atlet'}`
    : 'Ej kopplad';
  $('btn-disconnect-strava').classList.toggle('hidden', !st.connected);

  $('set-api-key').value = '';
  $('set-key-hint').textContent = s.hasApiKey
    ? `Sparad krypterad nyckel: ${s.maskedApiKey}`
    : 'Ingen nyckel sparad — appen kör helt fristående.';
  $('set-robur-status').textContent = s.hasApiKey ? '✓ Kopplad' : 'Fristående';
  $('btn-disconnect-robur').classList.toggle('hidden', !s.hasApiKey);

  $('modal-settings').classList.remove('hidden');
}

async function syncWithRoburForma() {
  if (!state.settings.hasApiKey) {
    await openSettingsModal();
    return;
  }

  const btn = $('btn-sync-robur');
  btn.disabled = true;
  btn.textContent = '⏳ Synkar...';

  try {
    const status = await window.roburDesktop.checkRoburStatus();
    const bundle = await window.roburDesktop.syncRoburWorkouts({ days: 14 });

    state.settings.ftpWatts = bundle.athlete.ftpWatts;
    state.settings.weightKg = bundle.athlete.weightKg;
    state.settings.maxHr = bundle.athlete.maxHr;
    state.settings.restingHr = bundle.athlete.restingHr;
    state.hrZones = bundle.hrZones;
    state.readiness = bundle.readiness;
    state.plannedWorkouts = bundle.plannedWorkouts;

    state.simulator.updateAthlete(bundle.athlete);

    const scopeNote = status.hasWriteScope ? 'Läs + Skriv' : 'Endast läs';
    $('banner-heading').textContent = 'Din träningsplan & dagsform';
    const rParts = [
      `RoburformaAI (${scopeNote})`,
      `FTP ${bundle.athlete.ftpWatts} W`,
      `Maxpuls ${bundle.athlete.maxHr} bpm`,
    ];
    if (bundle.readiness.hrv) rParts.push(`HRV ${bundle.readiness.hrv} ms`);
    if (bundle.readiness.bodyBattery) rParts.push(`Body Battery ${bundle.readiness.bodyBattery}`);
    $('robur-readiness-line').textContent = rParts.join('  •  ');

    refreshIntegrationBadges();
    renderLibraryViews();
    showToast(`Synk klar! Hämtade ${bundle.plannedWorkouts.length} planerade pass från RoburformaAI.`);
  } catch (err) {
    showToast(err.message || 'Kunde inte synka med RoburformaAI.', true);
  } finally {
    btn.disabled = false;
    btn.textContent = '🔄 Synka RoburformaAI';
  }
}

function setSimulatorEnabled(enabled) {
  state.settings.useSimulator = Boolean(enabled);
  $('dot-sim').className = enabled ? 'status-dot sim' : 'status-dot offline';
  $('lbl-sim').textContent = enabled ? 'Simulator: PÅ' : 'Simulator: AV';
  window.roburDesktop.saveSettings({ useSimulator: state.settings.useSimulator });
}

/* ---------- Bluetooth Setup ---------- */
function setupBluetoothManager() {
  state.ble = new BleHardwareManager({
    onTelemetry: (t) => {
      state.liveSensor = { ...state.liveSensor, ...t };
      if (!state.engine || state.engine.getState().status !== 'running') {
        $('ck-live-watts').textContent = String(t.powerWatts ?? 0);
        if (t.heartRateBpm) $('ck-live-hr').textContent = String(t.heartRateBpm);
        if (t.cadenceRpm != null) $('ck-live-cadence').textContent = String(t.cadenceRpm);
      }
    },
    onStatusChange: (st) => {
      state.bleStatus = st;
      $('dot-trainer').className = st.trainerConnected ? 'status-dot online' : 'status-dot offline';
      $('lbl-trainer').textContent = st.trainerConnected ? `${st.trainerName}` : 'Anslut KICKR';

      $('dot-hr').className = st.hrConnected ? 'status-dot online' : 'status-dot offline';
      $('lbl-hr').textContent = st.hrConnected ? `${st.hrName}` : 'Anslut Puls';
    },
  });

  window.roburDesktop.onBleDevicesUpdated((devices) => {
    const listEl = $('ble-device-list');
    if (!devices || devices.length === 0) {
      listEl.innerHTML = `<div class="ble-scanning-placeholder">📡 Skannar efter Bluetooth Low Energy-enheter...</div>`;
      return;
    }
    listEl.innerHTML = '';
    devices.forEach((d) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ble-device-btn';
      btn.innerHTML = `<span>${d.deviceName}</span><span class="muted-xs">Anslut →</span>`;
      btn.addEventListener('click', () => {
        $('modal-ble-picker').classList.add('hidden');
        window.roburDesktop.selectBleDevice(d.deviceId);
      });
      listEl.appendChild(btn);
    });
  });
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
  setSimulatorEnabled(state.settings.useSimulator);
  refreshIntegrationBadges();

  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('inp-search-workout').addEventListener('input', renderLibraryViews);
  $('sel-zone-filter').addEventListener('change', renderLibraryViews);

  // BLE Hardware Buttons
  $('btn-connect-trainer').addEventListener('click', async () => {
    $('ble-picker-title').textContent = 'Välj din Wahoo KICKR';
    $('ble-device-list').innerHTML = `<div class="ble-scanning-placeholder">📡 Söker efter Wahoo KICKR (FTMS / Cycling Power)...</div>`;
    $('modal-ble-picker').classList.remove('hidden');
    try {
      const info = await state.ble.connectTrainer();
      $('modal-ble-picker').classList.add('hidden');
      setSimulatorEnabled(false);
      showToast(`Ansluten till ${info.name} (${info.protocol})!`);
    } catch (err) {
      $('modal-ble-picker').classList.add('hidden');
      if (!String(err.message).includes('cancelled')) {
        showToast(`Bluetooth-anslutning avbröts: ${err.message}`, true);
      }
    }
  });

  $('btn-connect-hr').addEventListener('click', async () => {
    $('ble-picker-title').textContent = 'Välj din pulsmätare';
    $('ble-device-list').innerHTML = `<div class="ble-scanning-placeholder">📡 Söker efter Bluetooth-pulsmätare (0x180D)...</div>`;
    $('modal-ble-picker').classList.remove('hidden');
    try {
      const info = await state.ble.connectHeartRate();
      $('modal-ble-picker').classList.add('hidden');
      showToast(`Pulsmätare ansluten: ${info.name}!`);
    } catch {
      $('modal-ble-picker').classList.add('hidden');
    }
  });

  $('btn-cancel-ble').addEventListener('click', () => {
    $('modal-ble-picker').classList.add('hidden');
    window.roburDesktop.cancelBleSelection();
  });

  $('btn-toggle-sim').addEventListener('click', () => {
    setSimulatorEnabled(!state.settings.useSimulator);
  });

  // Settings & Integrations
  $('btn-open-settings').addEventListener('click', openSettingsModal);
  $('btn-quick-integrations').addEventListener('click', openSettingsModal);
  $('btn-close-settings').addEventListener('click', () => {
    $('modal-settings').classList.add('hidden');
  });
  $('lnk-strava-api').addEventListener('click', (e) => {
    e.preventDefault();
    window.roburDesktop.openExternal('https://www.strava.com/settings/api');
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
    state.hrZones = computeLocalHrZones(state.settings.maxHr, state.settings.restingHr);
    state.simulator.updateAthlete(state.settings);
    refreshIntegrationBadges();
    renderLibraryViews();
    showToast('Fristående atletprofil & lokala pulszoner (Z1–Z5) sparade!');
  });

  $('btn-connect-strava-oauth').addEventListener('click', async () => {
    const btn = $('btn-connect-strava-oauth');
    btn.disabled = true;
    btn.textContent = '⏳ Väntar på godkännande i webbläsaren...';
    try {
      const st = await window.roburDesktop.connectStravaOAuth({
        clientId: $('set-strava-cid').value.trim(),
        clientSecret: $('set-strava-secret').value.trim(),
      });
      state.strava = st;
      refreshIntegrationBadges();
      await openSettingsModal();
      showToast(`Strava är nu kopplat (${st.athleteName})!`);
    } catch (err) {
      showToast(err.message || 'Strava-kopplingen misslyckades.', true);
    } finally {
      btn.disabled = false;
      btn.textContent = '🧡 Koppla med Strava i webbläsaren (OAuth2)';
    }
  });

  $('btn-disconnect-strava').addEventListener('click', async () => {
    state.strava = await window.roburDesktop.disconnectStrava();
    refreshIntegrationBadges();
    await openSettingsModal();
    showToast('Strava har kopplats från.');
  });

  $('btn-test-and-save-robur').addEventListener('click', async () => {
    const newKey = $('set-api-key').value.trim();
    if (!newKey && !state.settings.hasApiKey) {
      showToast('Klistra in en hck_...-nyckel först.', true);
      return;
    }
    if (newKey) {
      const updated = await window.roburDesktop.saveSettings({ apiKey: newKey });
      state.settings = { ...state.settings, ...updated };
    }
    $('modal-settings').classList.add('hidden');
    refreshIntegrationBadges();
    await syncWithRoburForma();
  });

  $('btn-disconnect-robur').addEventListener('click', async () => {
    const updated = await window.roburDesktop.saveSettings({ clearApiKey: true });
    state.settings = { ...state.settings, ...updated };
    state.plannedWorkouts = [];
    state.hrZones = computeLocalHrZones(state.settings.maxHr, state.settings.restingHr);
    refreshIntegrationBadges();
    renderLibraryViews();
    await openSettingsModal();
    showToast('RoburformaAI bortkopplat — appen kör nu helt fristående.');
  });

  // Standalone Workout Builder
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
    const wo = buildCustomWorkout({
      title: $('bld-title').value.trim() || 'Eget pass',
      description: $('bld-desc').value.trim(),
      steps: state.builderDraftSteps,
    });
    state.savedCustomWorkouts = await window.roburDesktop.saveCustomWorkout(wo);
    $('modal-builder').classList.add('hidden');
    renderLibraryViews();
    openWorkoutDetailModal(wo);
    showToast(`Sparade "${wo.title}" i ditt lokala bibliotek!`);
  });

  $('btn-delete-custom').addEventListener('click', async () => {
    if (!state.previewWorkout || state.previewWorkout.source !== 'custom') return;
    state.savedCustomWorkouts = await window.roburDesktop.deleteCustomWorkout(
      state.previewWorkout.id
    );
    $('modal-workout-detail').classList.add('hidden');
    renderLibraryViews();
    showToast('Tog bort det egna passet.');
  });

  // Sync & ZWO Import
  $('btn-sync-robur').addEventListener('click', syncWithRoburForma);

  $('btn-import-zwo').addEventListener('click', async () => {
    const file = await window.roburDesktop.importZwoFile();
    if (!file) return;
    const wo = parseZwoWorkout(file.content);
    state.importedZwoWorkouts.unshift(wo);
    renderLibraryViews();
    openWorkoutDetailModal(wo);
    showToast(`Importerade "${wo.title}" från ${file.fileName}`);
  });

  // Workout preview modal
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
    state.engine.skipToNextBlock();
    applyTrainerSetpoint();
    refreshCockpitUi();
  });
  $('btn-finish-ride').addEventListener('click', finishAndAnalyzeSession);

  $('btn-mode-erg').addEventListener('click', () => {
    if (!state.engine) return;
    state.engine.setControlMode('erg');
    updateControlModeUi();
    applyTrainerSetpoint();
    refreshCockpitUi();
  });
  $('btn-mode-res').addEventListener('click', () => {
    if (!state.engine) return;
    state.engine.setControlMode('resistance');
    updateControlModeUi();
    applyTrainerSetpoint();
    refreshCockpitUi();
  });

  document.querySelectorAll('[data-bias]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.engine) return;
      state.engine.adjustIntensityBias(Number(btn.dataset.bias));
      updateControlModeUi();
      applyTrainerSetpoint();
      refreshCockpitUi();
    });
  });

  document.querySelectorAll('[data-res]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.engine) return;
      state.engine.adjustManualResistance(Number(btn.dataset.res));
      updateControlModeUi();
      applyTrainerSetpoint();
      refreshCockpitUi();
    });
  });

  $('inp-res-slider').addEventListener('input', (e) => {
    if (!state.engine) return;
    state.engine.setControlMode('resistance', Number(e.target.value));
    updateControlModeUi();
    applyTrainerSetpoint();
    refreshCockpitUi();
  });

  // Analysis & Upload actions
  $('inp-rpe').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    $('lbl-rpe-val').textContent = RPE_LABELS[v] || String(v);
  });

  $('btn-upload-strava').addEventListener('click', uploadLastRideToStrava);
  $('btn-upload-robur').addEventListener('click', uploadLastRideToRobur);

  $('btn-export-tcx').addEventListener('click', async () => {
    if (!state.lastCompleted) return;
    const tcxXml = exportSessionTcx(state.lastCompleted);
    const slug = state.lastCompleted.workoutTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const res = await window.roburDesktop.saveTcxFile({
      defaultFileName: `${new Date().toISOString().slice(0, 10)}-${slug || 'kickr-pass'}.tcx`,
      tcxXml,
    });
    if (res?.saved) showToast(`Sparade .TCX-fil: ${res.filePath}`);
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (e.key === 'Escape') {
      $('modal-workout-detail').classList.add('hidden');
      $('modal-settings').classList.add('hidden');
      $('modal-builder').classList.add('hidden');
      $('modal-ble-picker').classList.add('hidden');
      window.roburDesktop.cancelBleSelection();
    } else if ($('view-cockpit').classList.contains('active')) {
      if (e.code === 'Space') {
        e.preventDefault();
        startOrPauseSession();
      } else if (e.key === 'ArrowUp' && state.engine) {
        e.preventDefault();
        if (state.engine.getState().controlMode === 'erg') state.engine.adjustIntensityBias(1);
        else state.engine.adjustManualResistance(2);
        updateControlModeUi();
        applyTrainerSetpoint();
        refreshCockpitUi();
      } else if (e.key === 'ArrowDown' && state.engine) {
        e.preventDefault();
        if (state.engine.getState().controlMode === 'erg') state.engine.adjustIntensityBias(-1);
        else state.engine.adjustManualResistance(-2);
        updateControlModeUi();
        applyTrainerSetpoint();
        refreshCockpitUi();
      }
    }
  });

  renderLibraryViews();
  loadWorkoutIntoCockpit(state.selectedWorkout, 'erg');
  switchView('library');
  await renderHistoryList();

  if (state.settings.hasApiKey) {
    syncWithRoburForma();
  }
}

initApp();
