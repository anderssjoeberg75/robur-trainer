export function shouldUseCustomElectronBleModal(desktopBridge) {
  return desktopBridge?.usesNativeBlePicker !== true;
}

export function createPwaInstallController({
  win = globalThis.window,
  nav = globalThis.navigator,
  onStateChange = () => {},
} = {}) {
  let deferredPrompt = null;
  const isElectron = Boolean(
    win?.roburDesktop && win.roburDesktop.isWebPwa !== true
  );
  let isStandalone = Boolean(
    win?.matchMedia?.('(display-mode: standalone)')?.matches ||
      nav?.standalone === true
  );

  const getState = () => ({
    isElectron,
    isStandalone,
    canPromptInstall: Boolean(deferredPrompt),
    shouldShowInstallButton: !isElectron && !isStandalone,
  });

  const emit = () => {
    onStateChange(getState());
  };

  if (!isElectron && win?.addEventListener) {
    win.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      emit();
    });

    win.addEventListener('appinstalled', () => {
      deferredPrompt = null;
      isStandalone = true;
      emit();
    });
  }

  return {
    getState,

    async registerServiceWorker() {
      if (isElectron) return null;
      const proto = win?.location?.protocol || '';
      const host = win?.location?.hostname || '';
      const canRegister =
        proto === 'https:' ||
        (proto === 'http:' && (host === 'localhost' || host === '127.0.0.1'));
      if (!canRegister || !nav?.serviceWorker?.register) return null;
      try {
        return await nav.serviceWorker.register('./sw.js');
      } catch {
        return null;
      }
    },

    async promptInstall() {
      if (!deferredPrompt) {
        return { outcome: 'manual_instructions' };
      }
      const promptEvent = deferredPrompt;
      deferredPrompt = null;
      try {
        await promptEvent.prompt();
        const choice = await promptEvent.userChoice;
        if (choice?.outcome === 'accepted') {
          isStandalone = true;
        }
        emit();
        return { outcome: choice?.outcome || 'dismissed' };
      } catch {
        emit();
        return { outcome: 'dismissed' };
      }
    },
  };
}
