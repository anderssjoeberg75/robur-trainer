/** RoburformaAI and Strava accounts, athlete profile and simulator setting. */
import { cleanIpcError } from '../core/format.js';
import { computeLocalHrZones, isValidHrZones } from '../core/workout-parser.js';
import { refreshCockpitUi } from './cockpit.js';
import {
  flushUploadQueue,
  mayAutoSendLastRide,
  renderHistoryList,
  runAutoDispatchForLastRide,
} from './history.js';
import { renderLibraryViews } from './library.js';
import { $, showToast, state } from './state.js';
import { closeRoburLoginModal, resetRoburLoginForm } from './views.js';

export function onAthleteProfileUpdated(remoteZones = undefined) {
  if (isValidHrZones(remoteZones)) {
    state.settings.customHrZones = remoteZones;
    state.hrZones = remoteZones;
  } else if (remoteZones === null) {
    state.settings.customHrZones = null;
    state.hrZones = computeLocalHrZones(state.settings.maxHr, state.settings.restingHr);
  } else {
    state.hrZones = isValidHrZones(state.settings.customHrZones)
      ? state.settings.customHrZones
      : computeLocalHrZones(state.settings.maxHr, state.settings.restingHr);
  }

  state.simulator.updateAthlete(state.settings);
  if (state.ble) state.ble.riderWeightKg = state.settings.weightKg;
  if (state.engine && state.engine.getState().status === 'idle') {
    state.engine.setFtp(state.settings.ftpWatts);
    refreshCockpitUi();
  }
}

export function clearRoburClientState() {
  state.settings.loggedIn = false;
  state.settings.email = '';
  state.settings.customHrZones = null;
  state.readiness = {};
  state.plannedWorkouts = [];
  onAthleteProfileUpdated(null);
  refreshAccountAndModeUi();
  renderLibraryViews();
}

/* ---------- Header & Banner Status ---------- */
export function refreshAccountAndModeUi() {
  const loggedIn = Boolean(state.settings.loggedIn);
  const hasStravaOAuth = Boolean(state.strava.connected);

  $('hdr-ftp-val').textContent = `${state.settings.ftpWatts} W`;

  $('btn-sync-robur').classList.toggle('hidden', !loggedIn);
  $('robur-plan-section').classList.toggle('hidden', !loggedIn);

  if ($('set-robur-status')) {
    $('set-robur-status').textContent = loggedIn
      ? `✓ Inloggad (${state.settings.email})`
      : 'Ej inloggad';
  }
  if ($('btn-open-robur-from-profile')) {
    $('btn-open-robur-from-profile').textContent = loggedIn
      ? '⚙️ Hantera RoburformaAI-konto'
      : '🔐 Logga in på RoburformaAI';
  }

  if (loggedIn) {
    $('mode-status-label').textContent = `Inloggad på RoburformaAI (${state.settings.email})${hasStravaOAuth ? `  •  Strava (${state.strava.athleteName})` : ''}`;
    $('banner-heading').textContent = 'Dina pass & din dagsform';
  } else {
    $('mode-status-label').textContent = `Fristående läge${hasStravaOAuth ? `  •  Strava (${state.strava.athleteName})` : ''}`;
    $('banner-heading').textContent = 'Välj ett pass och börja trampa';
    $('robur-readiness-line').textContent = `Aktiv profil: FTP ${state.settings.ftpWatts} W  •  Vikt ${state.settings.weightKg} kg  •  Maxpuls ${state.settings.maxHr} bpm (pulszoner Z1–Z5 klara)`;
  }

  $('an-robur-badge').textContent = loggedIn
    ? state.settings.autoUpload === false
      ? `Inloggad (${state.settings.email}) — skicka manuellt`
      : `✓ Autosynk aktiv (${state.settings.email})`
    : 'Ej inloggad';
  $('an-strava-badge').textContent = hasStravaOAuth
    ? `✓ Autosynk aktiv (${state.strava.athleteName})`
    : 'Ej kopplad';
}


/* ---------- Simple RoburformaAI Login Modal ---------- */
export function openRoburLoginModal() {
  const loggedIn = Boolean(state.settings.loggedIn);
  $('robur-logged-out-pane').classList.toggle('hidden', loggedIn);
  $('robur-logged-in-pane').classList.toggle('hidden', !loggedIn);
  $('robur-login-error').classList.add('hidden');

  if (loggedIn) {
    $('lbl-robur-account-email').textContent = state.settings.email;
    $('chk-robur-autoupload').checked = state.settings.autoUpload !== false;
  } else {
    resetRoburLoginForm();
    if (!$('inp-robur-email').value && state.settings.rememberedEmail) {
      $('inp-robur-email').value = state.settings.rememberedEmail;
    }
  }

  $('modal-robur-login').classList.remove('hidden');
}

export async function sendLastRideAfterRoburLogin() {
  if (!(await mayAutoSendLastRide('robur'))) return;
  await runAutoDispatchForLastRide({ forceRoburOnly: true });
}

export async function handleRoburLoginSubmit(e) {
  e.preventDefault();
  const errBox = $('robur-login-error');
  errBox.classList.add('hidden');
  const btn = $('btn-submit-robur-login');
  btn.disabled = true;

  try {
    const keepSignedIn = $('chk-robur-keep-signed-in')
      ? $('chk-robur-keep-signed-in').checked
      : true;
    let result;
    if (state.pendingMfaChallengeId) {
      btn.textContent = '⏳ Verifierar kod...';
      result = await window.roburDesktop.verifyRoburMfa({
        mfaChallengeId: state.pendingMfaChallengeId,
        code: $('inp-robur-mfa').value.trim(),
        keepSignedIn,
      });
    } else {
      btn.textContent = '⏳ Loggar in...';
      result = await window.roburDesktop.loginRobur({
        email: $('inp-robur-email').value.trim(),
        password: $('inp-robur-password').value,
        keepSignedIn,
      });
    }

    if (result.status === 'mfa_required') {
      state.pendingMfaChallengeId = result.mfaChallengeId;
      $('robur-mfa-step').classList.remove('hidden');
      $('inp-robur-mfa').focus();
      return;
    }

    state.settings = {
      ...state.settings,
      loggedIn: true,
      email: result.email,
      rememberedEmail: result.rememberedEmail || result.email,
      autoUpload: result.autoUpload !== false,
      ...(result.athlete || {}),
    };
    onAthleteProfileUpdated();

    closeRoburLoginModal();
    refreshAccountAndModeUi();
    showToast(`Välkommen! Inloggad på RoburformaAI som ${result.email}.`);
    await syncWithRoburForma();
    await sendLastRideAfterRoburLogin();
    await flushUploadQueue();
  } catch (err) {
    errBox.textContent = cleanIpcError(err, 'Inloggningen misslyckades.');
    errBox.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = state.pendingMfaChallengeId
      ? 'Bekräfta 2FA-kod & logga in'
      : 'Logga in';
  }
}

export async function syncWithRoburForma({ isStartup = false } = {}) {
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
    state.settings.maxHrSource = bundle.athlete.maxHrSource;
    state.settings.restingHr = bundle.athlete.restingHr;
    state.readiness = bundle.readiness;
    state.plannedWorkouts = bundle.plannedWorkouts;

    // Pass remote HR zones so custom lactate/RoburformaAI zones are NOT overwritten (#47)
    onAthleteProfileUpdated(bundle.hasRemoteHrZones ? bundle.hrZones : null);

    const rParts = [`FTP ${bundle.athlete.ftpWatts} W`, `Maxpuls ${bundle.athlete.maxHr} bpm`];
    if (bundle.readiness.hrv) rParts.push(`HRV ${bundle.readiness.hrv} ms`);
    if (bundle.readiness.bodyBattery) rParts.push(`Body Battery ${bundle.readiness.bodyBattery}`);
    if (bundle.readiness.sleepHours) rParts.push(`Sömn ${bundle.readiness.sleepHours} h`);
    $('robur-readiness-line').textContent = rParts.join('  •  ');

    refreshAccountAndModeUi();
    renderLibraryViews();

    const extraNotes = [];
    if (bundle.readinessWarning) {
      extraNotes.push('återhämtningsstatus kunde inte läsas just nu');
    }
    if (bundle.skippedWorkouts?.length > 0) {
      extraNotes.push(`${bundle.skippedWorkouts.length} pass kunde inte läsas`);
    }
    const suffix = extraNotes.length > 0 ? ` (${extraNotes.join(', ')})` : '';
    showToast(
      `Hämtade din profil och ${bundle.plannedWorkouts.length} planerade pass från RoburformaAI${suffix}!`
    );
  } catch (err) {
    const msg = cleanIpcError(err, 'Kunde inte hämta pass just nu.');
    // Starting without internet is normal; everything local still works (#81)
    if (isStartup && !navigator.onLine) showToast('Ej ansluten till internet – visar lokala pass.');
    else showToast(msg, true);
  } finally {
    btn.disabled = false;
    btn.textContent = '🔄 Hämta mina pass';
  }
}


export async function openSettingsModal() {
  try {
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

    const roburLoggedIn = Boolean(state.settings.loggedIn);
    if ($('set-robur-status')) {
      $('set-robur-status').textContent = roburLoggedIn
        ? `✓ Inloggad (${state.settings.email})`
        : 'Ej inloggad';
    }
    if ($('btn-open-robur-from-profile')) {
      $('btn-open-robur-from-profile').textContent = roburLoggedIn
        ? '⚙️ Hantera RoburformaAI-konto'
        : '🔐 Logga in på RoburformaAI';
    }

    $('set-strava-status').textContent = st.connected
      ? `✓ Inloggad (${st.athleteName})`
      : 'Ej inloggad';
    $('btn-connect-strava-oauth').classList.toggle('hidden', st.connected);
    $('btn-disconnect-strava').classList.toggle('hidden', !st.connected);

    $('modal-settings').classList.remove('hidden');
  } catch (err) {
    showToast(cleanIpcError(err, 'Kunde inte öppna profilen just nu.'), true);
  }
}

export async function triggerDirectStravaLogin() {
  try {
    const st = await window.roburDesktop.loginStrava();
    state.strava = st;
    refreshAccountAndModeUi();
    if (!$('modal-settings').classList.contains('hidden')) {
      await openSettingsModal();
    }
    showToast(`Inloggad på Strava (${st.athleteName})! Alla pass skickas nu automatiskt.`);
    if (await mayAutoSendLastRide('strava')) {
      await runAutoDispatchForLastRide({ forceStravaOnly: true });
    }
    await flushUploadQueue();
    await renderHistoryList().catch(() => {});
  } catch (err) {
    const msg = cleanIpcError(err, 'Strava-inloggningen avbröts.');
    if (!msg.includes('stängdes')) {
      showToast(msg, true);
    }
  }
}

export function setSimulatorEnabled(enabled, persist = true) {
  state.settings.useSimulator = Boolean(enabled);
  state.simulatorAutoEnabled = false;
  $('dot-sim').className = enabled ? 'status-dot sim' : 'status-dot offline';
  $('lbl-sim').textContent = enabled ? 'Simulator: PÅ' : 'Simulator: AV';
  if (persist) {
    window.roburDesktop
      .saveSettings({ useSimulator: state.settings.useSimulator })
      .catch((err) => showToast(cleanIpcError(err, 'Kunde inte spara simulatorläget.'), true));
  }
}
