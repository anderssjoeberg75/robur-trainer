export const WINDOWS_APP_ID = 'app.roburformaai.roburindoorcycling';

/**
 * Configures native Windows 10/11 taskbar AppUserModelId and enforces a single
 * running desktop app instance (focusing existing window if launched again).
 */
export function configureWindowsDesktopIdentity(
  electronApp,
  getMainWindow,
  platform = process.platform,
  openMainWindow = null
) {
  if (platform === 'win32' && typeof electronApp.setAppUserModelId === 'function') {
    electronApp.setAppUserModelId(WINDOWS_APP_ID);
  }

  const gotLock = electronApp.requestSingleInstanceLock();
  if (!gotLock) {
    electronApp.quit();
    return false;
  }

  electronApp.on('second-instance', () => {
    const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
    const alive = Boolean(
      win && (typeof win.isDestroyed !== 'function' || !win.isDestroyed())
    );
    if (alive) {
      if (win.isMinimized()) win.restore();
      win.focus();
    } else if (typeof openMainWindow === 'function') {
      openMainWindow();
    }
  });

  return true;
}
