/** Workout cards, preview modal and custom workout builder. */
import { escHtml, fmtCardHours, fmtDurationClock } from '../core/format.js';
import { BUILT_IN_WORKOUTS } from '../core/workout-parser.js';
import { loadWorkoutIntoCockpit } from './cockpit.js';
import { $, safeCssColor, showToast, state } from './state.js';

/* ---------- Workout Cards (XSS-safe HTML escaping #1) ---------- */
export function buildWorkoutSvg(workout, height = 78, showFtpLine = false) {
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

export function renderWorkoutCard(workout) {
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
      <button class="card-title" type="button">${escHtml(workout.title)}</button>
      <div class="card-bottom-row">
        <span class="muted-xs">${escHtml(prefixTag)}~${escHtml(workout.estimatedTss)} TSS · IF ${escHtml(workout.estimatedIf)}</span>
        <button class="btn-quick-ride" type="button" title="Starta passet direkt i cockpit">▶ Kör direkt</button>
      </div>
    </div>
  `;

  const quickBtn = card.querySelector('.btn-quick-ride');
  quickBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const mode = workout.blocks.every((b) => b.freeRide) ? 'resistance' : 'erg';
    loadWorkoutIntoCockpit(workout, mode);
  });

  card.addEventListener('click', () => {
    state.lastDetailTriggerEl = card.querySelector('button.card-title');
    openWorkoutDetailModal(workout);
  });
  return card;
}

export function renderLibraryViews() {
  if (state.settings.loggedIn) {
    const planGrid = $('robur-plan-grid');
    planGrid.innerHTML = '';
    if (state.plannedWorkouts.length === 0) {
      planGrid.innerHTML = `<div class="empty-plan-box">
        Inga kommande cykelpass i din 14-dagarsplan just nu — klicka på <strong>"Hämta mina pass"</strong> eller välj ett pass nedan!
      </div>`;
    } else {
      state.plannedWorkouts.forEach((w) => {
        try {
          planGrid.appendChild(renderWorkoutCard(w));
        } catch {
          // skip malformed workout card (#96)
        }
      });
    }
  }

  const libGrid = $('library-grid');
  libGrid.innerHTML = '';
  const q = $('inp-search-workout').value.trim().toLowerCase();
  const zf = $('sel-zone-filter').value;
  const allLib = [...state.savedCustomWorkouts, ...BUILT_IN_WORKOUTS];

  allLib
    .filter((w) => {
      if (!w || typeof w !== 'object') return false;
      if (zf !== 'ALL' && w.primaryZoneId !== zf) return false;
      if (q && !`${w.title || ''} ${w.description || ''}`.toLowerCase().includes(q)) return false;
      return true;
    })
    .forEach((w) => {
      try {
        libGrid.appendChild(renderWorkoutCard(w));
      } catch {
        // skip malformed workout card (#96)
      }
    });
}


/* ---------- Workout Preview Modal & Custom Builder ---------- */
export function openWorkoutDetailModal(workout) {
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

  const warnEl = $('md-warnings');
  if (warnEl) {
    if (Array.isArray(workout.warnings) && workout.warnings.length > 0) {
      warnEl.textContent = `Obs: ${workout.warnings.join(' • ')}`;
      warnEl.classList.remove('hidden');
    } else {
      warnEl.classList.add('hidden');
    }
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
  $('btn-close-detail')?.focus();
}

export function openWorkoutBuilderModal() {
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

// An emptied field stays empty when the list is redrawn, so the check below catches it (#79)
function stepValue(value) {
  return value === '' || value == null || !Number.isFinite(Number(value)) ? '' : Number(value);
}

/** Points out the first empty or unreasonable field. Returns true when everything is fine. */
export function validateBuilderSteps() {
  if (state.builderDraftSteps.length === 0) {
    showToast('Lägg till minst ett block i passet.', true);
    return false;
  }
  const bad = [...$('bld-steps-list').querySelectorAll('input')].find((i) => !i.checkValidity());
  if (!bad) return true;
  bad.focus();
  bad.reportValidity();
  showToast('Ett värde saknas eller är utanför tillåtet intervall — rätta det markerade fältet.', true);
  return false;
}

export function renderBuilderSteps() {
  const wrap = $('bld-steps-list');
  wrap.innerHTML = '';
  state.builderDraftSteps.forEach((step, idx) => {
    const row = document.createElement('div');
    row.className = 'builder-step-row';

    if (step.kind === 'intervals') {
      row.innerHTML = `
        <strong>Intervaller</strong>
        <div class="builder-step-inputs">
          Antal <input type="number" required min="1" max="100" data-idx="${idx}" data-field="repeat" value="${stepValue(step.repeat)}" /> ×
          Arbete (min) <input type="number" required min="0.5" max="180" step="any" data-idx="${idx}" data-field="onDurationMin" value="${stepValue(step.onDurationMin)}" />
          @ %FTP <input type="number" required min="20" max="250" data-idx="${idx}" data-field="onPct" value="${stepValue(step.onPct)}" />
          | Vila (min) <input type="number" required min="0.5" max="60" step="any" data-idx="${idx}" data-field="offDurationMin" value="${stepValue(step.offDurationMin)}" />
          @ %FTP <input type="number" required min="20" max="120" data-idx="${idx}" data-field="offPct" value="${stepValue(step.offPct)}" />
        </div>
        <button class="btn btn-danger btn-sm" data-rm-step="${idx}" type="button">✕</button>
      `;
    } else if (step.kind === 'warmup' || step.kind === 'cooldown') {
      const lbl = step.kind === 'warmup' ? 'Uppvärmning' : 'Nedvarvning';
      row.innerHTML = `
        <strong>${lbl}</strong>
        <div class="builder-step-inputs">
          Tid (min) <input type="number" required min="1" max="120" step="any" data-idx="${idx}" data-field="durationMin" value="${stepValue(step.durationMin)}" />
          Start %FTP <input type="number" required min="20" max="150" data-idx="${idx}" data-field="startPct" value="${stepValue(step.startPct)}" />
          → Slut %FTP <input type="number" required min="20" max="150" data-idx="${idx}" data-field="endPct" value="${stepValue(step.endPct)}" />
        </div>
        <button class="btn btn-danger btn-sm" data-rm-step="${idx}" type="button">✕</button>
      `;
    } else {
      row.innerHTML = `
        <strong>Jämn effekt</strong>
        <div class="builder-step-inputs">
          Tid (min) <input type="number" required min="1" max="360" step="any" data-idx="${idx}" data-field="durationMin" value="${stepValue(step.durationMin)}" />
          @ %FTP <input type="number" required min="20" max="250" data-idx="${idx}" data-field="startPct" value="${stepValue(step.startPct)}" />
        </div>
        <button class="btn btn-danger btn-sm" data-rm-step="${idx}" type="button">✕</button>
      `;
    }
    wrap.appendChild(row);
  });

  wrap.querySelectorAll('input[data-idx]').forEach((inp) => {
    inp.addEventListener('input', () => {
      state.builderDraftSteps[Number(inp.dataset.idx)][inp.dataset.field] =
        inp.value === '' ? '' : Number(inp.value);
    });
  });

  wrap.querySelectorAll('[data-rm-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.builderDraftSteps.splice(Number(btn.dataset.rmStep), 1);
      renderBuilderSteps();
    });
  });
}
