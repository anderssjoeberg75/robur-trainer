import { describe, it, expect, vi } from 'vitest';
import {
  isStravaAuthenticatedUrl,
  StravaWebSessionService,
} from '../src/main/strava-web-session.js';

describe('StravaWebSessionService (Direct Strava Login without Client ID / Secret)', () => {
  it('distinguishes Strava login/auth URLs from post-login authenticated URLs', () => {
    expect(isStravaAuthenticatedUrl('https://www.strava.com/login')).toBe(false);
    expect(isStravaAuthenticatedUrl('https://www.strava.com/session')).toBe(false);
    expect(isStravaAuthenticatedUrl('https://www.strava.com/register/free')).toBe(false);
    expect(isStravaAuthenticatedUrl('https://www.strava.com/dashboard')).toBe(true);
    expect(isStravaAuthenticatedUrl('https://www.strava.com/upload/select')).toBe(true);
    expect(isStravaAuthenticatedUrl('https://www.strava.com/athlete/training')).toBe(true);
  });

  it('completes interactive login when user signs into Strava and navigates to dashboard', async () => {
    const savedStates = [];
    let navListener = null;
    const closeFn = vi.fn();

    const mockWindowFactory = () => ({
      isDestroyed: () => false,
      close: closeFn,
      loadURL: vi.fn(async () => {
        // Simulate user logging in and landing on /dashboard
        setTimeout(() => {
          if (navListener) navListener({}, 'https://www.strava.com/dashboard');
        }, 15);
      }),
      on: vi.fn(),
      webContents: {
        getURL: () => 'https://www.strava.com/dashboard',
        on: vi.fn((evt, cb) => {
          if (evt === 'did-navigate') navListener = cb;
        }),
        executeJavaScript: vi.fn(async () => ({
          loggedIn: true,
          athleteName: 'Anders Sjöberg',
        })),
      },
    });

    const svc = new StravaWebSessionService({
      windowFactory: mockWindowFactory,
      onSaveState: (st) => savedStates.push(st),
      initialState: { connected: false, athleteName: '' },
    });

    const status = await svc.openInteractiveLogin();
    expect(status.connected).toBe(true);
    expect(status.athleteName).toBe('Anders Sjöberg');
    expect(closeFn).toHaveBeenCalledTimes(1);
    expect(savedStates.at(-1).connected).toBe(true);
  });

  it('uploads 1 Hz .TCX via authenticated Strava upload/select session using CDP file input', async () => {
    const cdpCommands = [];

    const mockUploadWin = {
      isDestroyed: () => false,
      destroy: vi.fn(),
      loadURL: vi.fn(async () => {}),
      webContents: {
        getURL: () => 'https://www.strava.com/upload/select',
        debugger: {
          attach: vi.fn(),
          detach: vi.fn(),
          sendCommand: vi.fn(async (method, params) => {
            cdpCommands.push({ method, params });
            if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
            if (method === 'DOM.querySelector') return { nodeId: 42 };
            return {};
          }),
        },
        executeJavaScript: vi
          .fn()
          // 1st call: verify file input exists & not redirected to login
          .mockResolvedValueOnce({ ready: true })
          // 2nd call: poll upload completion & click Save
          .mockResolvedValueOnce({
            done: true,
            activityUrl: 'https://www.strava.com/activities/123456789',
          }),
      },
    };

    const svc = new StravaWebSessionService({
      windowFactory: () => mockUploadWin,
      initialState: { connected: true, athleteName: 'Anders' },
      uploadPollMs: 10,
    });

    const res = await svc.uploadTcxActivity({
      tcxXml: '<?xml version="1.0"?><TrainingCenterDatabase></TrainingCenterDatabase>',
      name: 'Sweet Start 3x15',
      description: 'RoburTrainer pass',
    });

    expect(cdpCommands.some((c) => c.method === 'DOM.setFileInputFiles')).toBe(true);
    expect(res.activityUrl).toBe('https://www.strava.com/activities/123456789');
    expect(mockUploadWin.destroy).toHaveBeenCalledTimes(1);
  });

  it('marks session disconnected and throws clear Swedish message if Strava redirects to /login during upload', async () => {
    const savedStates = [];
    const mockExpiredWin = {
      isDestroyed: () => false,
      destroy: vi.fn(),
      loadURL: vi.fn(async () => {}),
      webContents: {
        getURL: () => 'https://www.strava.com/login',
        debugger: { attach: vi.fn(), detach: vi.fn(), sendCommand: vi.fn() },
        executeJavaScript: vi.fn(),
      },
    };

    const svc = new StravaWebSessionService({
      windowFactory: () => mockExpiredWin,
      initialState: { connected: true, athleteName: 'Anders' },
      onSaveState: (st) => savedStates.push(st),
    });

    await expect(
      svc.uploadTcxActivity({ tcxXml: '<TrainingCenterDatabase/>', name: 'Test' })
    ).rejects.toThrow(/Logga in på Strava/i);

    expect(savedStates.at(-1).connected).toBe(false);
  });
});
