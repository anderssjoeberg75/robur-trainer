/** View switching and modals. */
import { drawCockpitCanvas } from './cockpit.js';
import { $, state } from './state.js';
import { syncScene } from './world.js';

export function switchView(viewName) {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const isActive = btn.dataset.view === viewName;
    btn.classList.toggle('active', isActive);
    if (isActive) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  document.querySelectorAll('.view-pane').forEach((pane) => {
    pane.classList.toggle('active', pane.id === `view-${viewName}`);
  });
  if (viewName === 'cockpit') drawCockpitCanvas();
  syncScene();
}

export function hasAnyOpenModal() {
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

/** Clears the password and any pending 2FA step so nothing lingers in the hidden form (#74). */
export function resetRoburLoginForm({ keepPassword = false } = {}) {
  state.pendingMfaChallengeId = null;
  if (!keepPassword) $('inp-robur-password').value = '';
  $('inp-robur-mfa').value = '';
  $('robur-mfa-step').classList.add('hidden');
  $('btn-submit-robur-login').textContent = 'Logga in';
}

export function closeRoburLoginModal() {
  $('modal-robur-login').classList.add('hidden');
  resetRoburLoginForm();
}

export function closeWorkoutDetailModal() {
  const modal = $('modal-workout-detail');
  if (!modal || modal.classList.contains('hidden')) return;
  modal.classList.add('hidden');
  const trigger = state.lastDetailTriggerEl;
  state.lastDetailTriggerEl = null;
  if (trigger && typeof trigger.focus === 'function' && trigger.isConnected) {
    trigger.focus();
  }
}

export function closeAllModals() {
  closeRoburLoginModal();
  closeWorkoutDetailModal();
  ['modal-robur-login', 'modal-settings', 'modal-builder'].forEach(
    (id) => $(id)?.classList.add('hidden')
  );
  if (!$('modal-ble-picker')?.classList.contains('hidden')) {
    $('modal-ble-picker').classList.add('hidden');
    state.bleCancelledByUser = true;
    window.roburDesktop.cancelBleSelection();
  }
}
