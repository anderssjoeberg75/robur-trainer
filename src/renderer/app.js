/** Start-up and event wiring. */
import { cleanIpcError, fmtDurationClock } from '../core/format.js';
import { WorkoutSessionEngine, classifyCockpitKeyAction } from '../core/session-engine.js';
import { buildCustomWorkout, parseZwoWorkout } from '../core/workout-parser.js';
import { createWebDesktopBridge } from './web-desktop-bridge.js';
import {
  createPwaInstallController,
  shouldUseCustomElectronBleModal,
} from './pwa-install.js';

if (!window.roburDesktop) {
  window.roburDesktop = createWebDesktopBridge();
}

import {
  clearRoburClientState,
  handleRoburLoginSubmit,
  onAthleteProfileUpdated,
  openRoburLoginModal,
  openSettingsModal,
  refreshAccountAndModeUi,
  sendLastRideAfterRoburLogin,
  setSimulatorEnabled,
  syncWithRoburForma,
  triggerDirectStravaLogin,
} from './account.js';
import { setupBluetoothManager } from './bluetooth.js';
import {
  applyTrainerSetpoint,
  loadWorkoutIntoCockpit,
  pauseCurrentSession,
  refreshCockpitUi,
  requestFinishRide,
  setResistanceFromSlider,
  skipBlock,
  startOrPauseSession,
  stopTickLoop,
  updateControlModeUi,
} from './cockpit.js';
import {
  countUnsentRides,
  exportRideAsTcx,
  finishAndAnalyzeSession,
  flushUploadQueue,
  renderHistoryList,
  runAutoDispatchForLastRide,
} from './history.js';
import {
  openWorkoutBuilderModal,
  renderBuilderSteps,
  renderLibraryViews,
  validateBuilderSteps,
} from './library.js';
import {
  $,
  hasActiveUnfinishedRide,
  safeCssColor,
  showToast,
  state,
  syncMainRideActiveFlag,
} from './state.js';
import {
  closeAllModals,
  closeRoburLoginModal,
  closeWorkoutDetailModal,
  hasAnyOpenModal,
  resetRoburLoginForm,
  switchView,
} from './views.js';
import { initWorld, isWorldOn, turnInWorld } from './world.js';

/* ---------- Crash-Recovery Checkpoint Banner (#12, #46) ---------- */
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
  const pwaCtrl = createPwaInstallController({
    onStateChange: (st) => {
      $('btn-install-pwa')?.classList.toggle('hidden', !st.shouldShowInstallButton);
    },
  });
  $('btn-install-pwa')?.classList.toggle(
    'hidden',
    !pwaCtrl.getState().shouldShowInstallButton
  );
  $('btn-install-pwa')?.addEventListener('click', async () => {
    const res = await pwaCtrl.promptInstall();
    if (res.outcome === 'accepted') {
      showToast('RoburIndoorCycling installerades som skrivbordsapp!');
    } else if (res.outcome === 'manual_instructions') {
      showToast(
        'Klicka på app-ikonen längst till höger i adressfältet i Edge eller Chrome ("Installera RoburIndoorCycling") för att lägga till på Skrivbordet & Start-menyn.'
      );
    }
  });
  void pwaCtrl.registerServiceWorker();

  setupBluetoothManager();

  window.roburDesktop.onRoburSessionExpired?.(() => {
    clearRoburClientState();
    showToast('Din session på RoburformaAI har gått ut — logga in på nytt för autosynk.', true);
  });

  wireEvents();
  await loadInitialData();
}

function guarded(fn, fallback) {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (err) {
      showToast(cleanIpcError(err, fallback), true);
    }
  };
}

function wireEvents() {
  $('btn-resume-checkpoint')?.addEventListener('click', () => {
    const cp = state.recoveredCheckpoint;
    if (!cp) return;
    if (
      hasActiveUnfinishedRide() &&
      !window.confirm('Ett pass pågår redan. Vill du avbryta det och återställa det sparade passet?')
    ) {
      return;
    }
    const prevRideId = hasActiveUnfinishedRide() ? state.engine?.rideId : null;
    stopTickLoop();
    void state.ble?.releaseLoad();
    if (prevRideId && prevRideId !== cp.rideId) {
      window.roburDesktop.clearRideCheckpoint(prevRideId).catch(() => {});
    }

    state.recoveredCheckpoint = null;
    $('recovery-banner')?.classList.add('hidden');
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

  $('btn-save-checkpoint-now')?.addEventListener('click', async () => {
    const cp = state.recoveredCheckpoint;
    if (!cp) return;
    if (
      hasActiveUnfinishedRide() &&
      !window.confirm('Ett pass pågår. Vill du avbryta det för att slutföra och spara det avbrutna passet?')
    ) {
      return;
    }
    stopTickLoop();
    state.recoveredCheckpoint = null;
    $('recovery-banner')?.classList.add('hidden');
    state.selectedWorkout = cp.workout;
    state.engine = WorkoutSessionEngine.restoreFromCheckpoint(cp);
    await finishAndAnalyzeSession();
  });

  $('btn-discard-checkpoint')?.addEventListener('click', () => {
    const cp = state.recoveredCheckpoint;
    state.recoveredCheckpoint = null;
    $('recovery-banner')?.classList.add('hidden');
    if (cp?.rideId) {
      // Only delete the recovered checkpoint, never an active new ride (#46)
      window.roburDesktop.clearRideCheckpoint(cp.rideId).catch(() => {});
    }
  });

  window.addEventListener('beforeunload', () => {
    void state.ble?.releaseLoad();
  });

  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('inp-search-workout').addEventListener('input', renderLibraryViews);
  $('sel-zone-filter').addEventListener('change', renderLibraryViews);

  // BLE Hardware (#45: warn & offer restart if connecting KICKR during a simulator ride!)
  $('btn-connect-trainer').addEventListener('click', async () => {
    state.bleCancelledByUser = false;
    if (shouldUseCustomElectronBleModal(window.roburDesktop)) {
      $('ble-picker-title').textContent = 'Välj din Wahoo KICKR';
      $('ble-device-list').innerHTML = `<div class="ble-scanning-placeholder">📡 Söker efter Wahoo KICKR...</div>`;
      $('modal-ble-picker').classList.remove('hidden');
    }
    try {
      const info = await state.ble.connectTrainer();
      $('modal-ble-picker').classList.add('hidden');
      setSimulatorEnabled(false);

      if (hasActiveUnfinishedRide() && state.engine.getState().rideSource === 'simulator') {
        pauseCurrentSession();
        const simRideId = state.engine.rideId;
        const restartWithKickr = window.confirm(
          'Du kör ett simulatorpass. Vill du börja om passet med din KICKR så att riktiga värden spelas in och synkas?'
        );
        if (restartWithKickr) {
          await window.roburDesktop.clearRideCheckpoint(simRideId).catch(() => {});
          loadWorkoutIntoCockpit(state.selectedWorkout, 'erg', { confirmIfActive: false });
          showToast(`Passet har nollställts för ${info?.name || 'Wahoo KICKR'} — tryck på Starta pass!`);
          return;
        }
      }

      if (info?.canControl === false) {
        showToast(
          `Ansluten till ${info.name} (endast effektmätning — denna sensor har inte aktiv motståndsstyrning).`
        );
      } else {
        showToast(`Ansluten till ${info?.name || 'Wahoo KICKR'}!`);
      }
    } catch (err) {
      $('modal-ble-picker').classList.add('hidden');
      const cancelled = /cancel/i.test(String(err?.message || ''));
      if (cancelled && !state.bleCancelledByUser) {
        showToast('Sökningen avbröts. Kontrollera att Bluetooth är påslaget i Windows.', true);
      } else if (!cancelled) {
        showToast(`Bluetooth-anslutning misslyckades: ${cleanIpcError(err)}`, true);
      }
    }
  });

  $('btn-connect-hr').addEventListener('click', async () => {
    state.bleCancelledByUser = false;
    if (shouldUseCustomElectronBleModal(window.roburDesktop)) {
      $('ble-picker-title').textContent = 'Välj din pulsmätare';
      $('ble-device-list').innerHTML = `<div class="ble-scanning-placeholder">📡 Söker efter pulsmätare...</div>`;
      $('modal-ble-picker').classList.remove('hidden');
    }
    try {
      const info = await state.ble.connectHeartRate();
      $('modal-ble-picker').classList.add('hidden');
      showToast(`Pulsmätare ansluten: ${info.name}!`);
    } catch (err) {
      $('modal-ble-picker').classList.add('hidden');
      const cancelled = /cancel/i.test(String(err?.message || ''));
      if (cancelled && !state.bleCancelledByUser) {
        showToast('Sökningen avbröts. Kontrollera att Bluetooth är påslaget i Windows.', true);
      } else if (!cancelled) {
        showToast(`Kunde inte ansluta pulsmätare: ${cleanIpcError(err)}`, true);
      }
    }
  });

  $('btn-cancel-ble').addEventListener('click', () => {
    state.bleCancelledByUser = true;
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

  // Simple RoburformaAI Login Modal (opened from Profil)
  $('btn-open-robur-from-profile').addEventListener('click', () => {
    $('modal-settings').classList.add('hidden');
    openRoburLoginModal();
  });
  $('btn-close-robur-login').addEventListener('click', closeRoburLoginModal);
  $('btn-restart-robur-login').addEventListener('click', () => resetRoburLoginForm());
  // New credentials need a new 2FA challenge (#74)
  for (const id of ['inp-robur-email', 'inp-robur-password']) {
    $(id).addEventListener('input', () => {
      if (state.pendingMfaChallengeId) resetRoburLoginForm({ keepPassword: true });
    });
  }
  $('chk-robur-autoupload').addEventListener('change', async (e) => {
    const wanted = e.target.checked;
    try {
      const status = await window.roburDesktop.setRoburAutoUpload(wanted);
      state.settings.autoUpload = status.autoUpload;
      refreshAccountAndModeUi();
    } catch (err) {
      e.target.checked = !wanted;
      showToast(cleanIpcError(err), true);
    }
  });
  $('btn-open-update').addEventListener('click', () => window.roburDesktop.openReleasesPage());
  $('btn-dismiss-update').addEventListener('click', () => $('update-banner').classList.add('hidden'));

  $('btn-backup-history').addEventListener('click', async () => {
    try {
      const res = await window.roburDesktop.backupHistory();
      if (res) showToast(`Säkerhetskopian sparades i ${res.folder}`);
    } catch (err) {
      showToast(cleanIpcError(err, 'Kunde inte säkerhetskopiera.'), true);
    }
  });
  $('btn-restore-history').addEventListener('click', async () => {
    try {
      const res = await window.roburDesktop.restoreHistory();
      if (!res) return;
      state.savedCustomWorkouts = await window.roburDesktop.listCustomWorkouts();
      renderLibraryViews();
      await renderHistoryList();
      showToast(`${res.restored} pass återställdes från säkerhetskopian.`);
    } catch (err) {
      showToast(cleanIpcError(err, 'Kunde inte återställa kopian.'), true);
    }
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
      closeRoburLoginModal();
      refreshAccountAndModeUi();
      showToast(`Inloggad på RoburformaAI som ${res.email}!`);
      await syncWithRoburForma();
      await sendLastRideAfterRoburLogin();
      await flushUploadQueue();
    } catch (err) {
      const msg = cleanIpcError(err);
      if (!msg.includes('stängdes')) showToast(msg, true);
    }
  });

  $('btn-sync-from-modal').addEventListener('click', async () => {
    closeRoburLoginModal();
    await syncWithRoburForma();
  });

  $('btn-robur-logout').addEventListener(
    'click',
    guarded(async () => {
      await window.roburDesktop.logoutRobur();
      clearRoburClientState();
      closeRoburLoginModal();
      showToast('Du har loggat ut från RoburformaAI och kör nu fristående.');
    }, 'Kunde inte logga ut.')
  );

  $('btn-sync-robur').addEventListener('click', () => syncWithRoburForma());

  // Profile & Accounts Modal
  $('btn-open-settings').addEventListener('click', openSettingsModal);
  $('btn-close-settings').addEventListener('click', () => {
    $('modal-settings').classList.add('hidden');
  });

  $('btn-save-profile-only').addEventListener(
    'click',
    guarded(async () => {
      const bad = ['set-ftp', 'set-weight', 'set-maxhr', 'set-resthr']
        .map($)
        .find((el) => el.value === '' || !el.checkValidity());
      if (bad) {
        bad.focus();
        bad.reportValidity();
        showToast('Ett värde saknas eller är utanför tillåtet intervall.', true);
        return;
      }

      const newMaxHr = Number($('set-maxhr').value);
      const newRestHr = Number($('set-resthr').value);
      if (newRestHr > newMaxHr - 15) {
        $('set-resthr').focus();
        showToast('Vilopulsen måste vara minst 15 slag lägre än maxpulsen.', true);
        return;
      }

      const hrChanged =
        newMaxHr !== state.settings.maxHr || newRestHr !== state.settings.restingHr;

      const partial = {
        ftpWatts: Number($('set-ftp').value),
        weightKg: Number($('set-weight').value),
        maxHr: newMaxHr,
        ...(newMaxHr !== state.settings.maxHr ? { maxHrSource: 'user' } : {}),
        restingHr: newRestHr,
        ...(hrChanged ? { customHrZones: null } : {}),
      };
      const updated = await window.roburDesktop.saveSettings(partial);
      state.settings = { ...state.settings, ...updated };
      onAthleteProfileUpdated(hrChanged ? null : undefined);
      $('modal-settings').classList.add('hidden');
      refreshAccountAndModeUi();
      renderLibraryViews();
      showToast('Profil & pulszoner sparade!');
    }, 'Kunde inte spara profilen.')
  );

  $('btn-connect-strava-oauth').addEventListener('click', triggerDirectStravaLogin);

  $('btn-disconnect-strava').addEventListener(
    'click',
    guarded(async () => {
      state.strava = await window.roburDesktop.disconnectStrava();
      refreshAccountAndModeUi();
      await openSettingsModal();
      await renderHistoryList().catch(() => {});
      showToast('Utloggad från Strava.');
    }, 'Kunde inte logga ut från Strava.')
  );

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
    if (!validateBuilderSteps()) return;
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
      showToast(cleanIpcError(err, 'Kunde inte spara passet.'), true);
    }
  });

  $('btn-delete-custom').addEventListener(
    'click',
    guarded(async () => {
      if (
        !state.previewWorkout ||
        (state.previewWorkout.source !== 'custom' && state.previewWorkout.source !== 'zwo')
      ) {
        return;
      }
      state.savedCustomWorkouts = await window.roburDesktop.deleteCustomWorkout(
        state.previewWorkout.id
      );
      closeWorkoutDetailModal();
      renderLibraryViews();
      showToast('Passet borttaget.');
    }, 'Kunde inte ta bort passet.')
  );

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
      showToast(cleanIpcError(err, 'Kunde inte läsa .ZWO-filen.'), true);
    }
  });

  // Preview Modal
  $('btn-close-detail').addEventListener('click', closeWorkoutDetailModal);
  $('btn-launch-erg').addEventListener('click', () => {
    if (state.previewWorkout) loadWorkoutIntoCockpit(state.previewWorkout, 'erg');
  });
  $('btn-launch-free').addEventListener('click', () => {
    if (state.previewWorkout) loadWorkoutIntoCockpit(state.previewWorkout, 'resistance');
  });

  // Cockpit controls
  $('btn-start-pause').addEventListener('click', startOrPauseSession);
  $('btn-skip-block').addEventListener('click', skipBlock);
  $('btn-finish-ride').addEventListener('click', requestFinishRide);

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

  $('inp-res-slider').addEventListener('input', (e) =>
    setResistanceFromSlider(Number(e.target.value))
  );

  // Post-workout retry & connect shortcuts
  $('btn-retry-robur').addEventListener('click', () =>
    runAutoDispatchForLastRide({ forceRoburOnly: true, manual: true })
  );
  $('btn-retry-strava').addEventListener('click', () =>
    runAutoDispatchForLastRide({ forceStravaOnly: true, manual: true })
  );
  $('btn-connect-robur-after').addEventListener('click', openRoburLoginModal);
  $('btn-connect-strava-after').addEventListener('click', triggerDirectStravaLogin);

  $('btn-export-tcx').addEventListener(
    'click',
    guarded(async () => {
      if (!state.lastCompleted) return;
      await exportRideAsTcx(state.lastCompleted);
    }, 'Kunde inte spara .TCX-filen.')
  );

  // Safe Cockpit Keyboard Shortcuts (#25, #53)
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
    if (action === 'swallow') {
      // #53: Prevent held Spacebar from activating focused cockpit buttons!
      e.preventDefault();
      return;
    }
    if (action === 'close_modals') {
      closeAllModals();
    } else if (action === 'toggle_pause') {
      e.preventDefault();
      startOrPauseSession();
    } else if (action === 'turn_left' || action === 'turn_right') {
      turnInWorld(action === 'turn_left' ? -1 : 1);
    } else if (
      (action === 'increase' || action === 'decrease') &&
      isWorldOn() &&
      state.engine?.getState().effectiveMode === 'resistance'
    ) {
      e.preventDefault(); // The road decides the load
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

  // Rides that could not be sent offline go out as soon as the network returns
  window.addEventListener('online', () => void flushUploadQueue());
}

async function loadInitialData() {
  // Every part is loaded on its own: one locked file must not stop the rest (#62)
  const failures = [];
  const load = async (label, promise) => {
    try {
      return await promise;
    } catch (err) {
      failures.push(`${label} (${cleanIpcError(err)})`);
      return null;
    }
  };
  const [savedSettings, stravaStatus, savedCustom] = await Promise.all([
    load('inställningar', window.roburDesktop.loadSettings()),
    load('Strava-status', window.roburDesktop.getStravaStatus()),
    load('egna pass', window.roburDesktop.listCustomWorkouts()),
  ]);

  state.settings = { ...state.settings, ...savedSettings };
  if (stravaStatus) state.strava = stravaStatus;
  state.savedCustomWorkouts = savedCustom || [];
  onAthleteProfileUpdated(savedSettings?.customHrZones);
  setSimulatorEnabled(state.settings.useSimulator, false);
  refreshAccountAndModeUi();
  renderLibraryViews();
  loadWorkoutIntoCockpit(state.selectedWorkout, 'erg', { confirmIfActive: false });
  switchView('library');
  initWorld({
    onModeChange: () => {
      updateControlModeUi();
      void applyTrainerSetpoint();
      refreshCockpitUi();
    },
  });

  await load('historik', renderHistoryList());
  await load('avbrutet pass', checkPendingRideCheckpoint());

  // Collected last, so warnings from history and checkpoints are included (#75)
  const notices = (await window.roburDesktop.consumeStorageWarnings().catch(() => [])) || [];
  if (savedSettings?.decryptionWarning) {
    notices.push(
      'Sparade inloggningsuppgifter kunde inte dekrypteras på denna Windows-profil — din atletprofil har behållits.'
    );
  }
  if (failures.length > 0) {
    notices.push(`Kunde inte läsa: ${failures.join(', ')}. Starta om appen för att försöka igen.`);
  }
  if (notices.length > 0) showToast(notices.join(' '), true);

  void showUpdateBannerIfNeeded();

  // Sync first: its message would otherwise replace the reminder below (#71)
  if (state.settings.loggedIn) await syncWithRoburForma({ isStartup: true });
  await flushUploadQueue();
  const history = (await window.roburDesktop.listHistory().catch(() => [])) || [];
  const unsentCount = countUnsentRides(history);
  if (unsentCount > 0) {
    showToast(
      `${unsentCount} tidigare pass har inte skickats ännu — öppna "Analys & Historik" och klicka på "🔄 Skicka".`
    );
  }
  // Important file warnings are shown again, since later messages replaced them
  if (notices.length > 0) showToast(notices.join(' '), true);
}

async function showUpdateBannerIfNeeded() {
  const update = await window.roburDesktop.checkForUpdate().catch(() => null);
  if (!update?.version) return;
  $('update-banner-text').textContent = `RoburIndoorCycling ${update.version} finns att hämta.`;
  $('update-banner').classList.remove('hidden');
}

void initApp();
