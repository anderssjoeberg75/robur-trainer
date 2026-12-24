import { describe, it, expect, vi } from 'vitest';
import { StravaClient } from '../src/core/strava-client.js';

function jsonRes(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe('StravaClient (OAuth2 + 1 Hz TCX Activity Upload)', () => {
  it('builds a valid Strava OAuth2 authorization URL with activity:write scope', () => {
    const url = StravaClient.buildAuthorizeUrl({
      clientId: '12345',
      redirectUri: 'http://127.0.0.1:54321/strava/callback',
      state: 'csrf123',
    });
    expect(url).toContain('https://www.strava.com/oauth/authorize?');
    expect(url).toContain('client_id=12345');
    expect(url).toContain('scope=activity%3Awrite%2Cread');
    expect(url).toContain('state=csrf123');
  });

  it('exchanges OAuth authorization code for tokens and athlete metadata', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      jsonRes({
        access_token: 'st_acc_1',
        refresh_token: 'st_ref_1',
        expires_at: 1999999999,
        athlete: { id: 42, firstname: 'Anders', lastname: 'Sjöberg' },
      })
    );

    const tokens = await StravaClient.exchangeCode({
      clientId: '12345',
      clientSecret: 'sec_abc',
      code: 'auth_code_xyz',
      fetchFn: mockFetch,
    });

    expect(tokens.accessToken).toBe('st_acc_1');
    expect(tokens.refreshToken).toBe('st_ref_1');
    expect(tokens.athleteName).toBe('Anders Sjöberg');
  });

  it('automatically refreshes expired access token before uploading .tcx and polls until activity_id is ready', async () => {
    const persistedTokens = [];
    const mockFetch = vi
      .fn()
      // 1. Token refresh call
      .mockResolvedValueOnce(
        jsonRes({
          access_token: 'st_acc_fresh',
          refresh_token: 'st_ref_fresh',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        })
      )
      // 2. POST /api/v3/uploads
      .mockResolvedValueOnce(
        jsonRes({
          id: 987654,
          status: 'Your activity is still being processed.',
          activity_id: null,
          error: null,
        }, 201)
      )
      // 3. GET /api/v3/uploads/987654 (ready!)
      .mockResolvedValueOnce(
        jsonRes({
          id: 987654,
          status: 'Your activity is ready.',
          activity_id: 555111222,
          error: null,
        })
      );

    const client = new StravaClient({
      clientId: '12345',
      clientSecret: 'sec_abc',
      accessToken: 'st_acc_expired',
      refreshToken: 'st_ref_old',
      expiresAt: 1000, // expired
      fetchFn: mockFetch,
      pollIntervalMs: 10,
      onTokensRefreshed: (next) => persistedTokens.push(next),
    });

    const result = await client.uploadTcxActivity({
      tcxXml: '<?xml version="1.0"?><TrainingCenterDatabase></TrainingCenterDatabase>',
      name: 'Sweet Start 3x15',
      description: 'Kört på Wahoo KICKR i RoburTrainer',
      externalId: 'robur-ride-1.tcx',
    });

    expect(persistedTokens.length).toBe(1);
    expect(persistedTokens[0].accessToken).toBe('st_acc_fresh');
    expect(result.activityId).toBe(555111222);
    expect(result.activityUrl).toBe('https://www.strava.com/activities/555111222');

    // Verify upload request used fresh Bearer token and multipart FormData
    const [uploadUrl, uploadOpts] = mockFetch.mock.calls[1];
    expect(uploadUrl).toBe('https://www.strava.com/api/v3/uploads');
    expect(uploadOpts.headers.Authorization).toBe('Bearer st_acc_fresh');
    expect(uploadOpts.body.get('data_type')).toBe('tcx');
    expect(uploadOpts.body.get('trainer')).toBe('1');
    expect(uploadOpts.body.get('sport_type')).toBe('VirtualRide');
  });

  it('surfaces Strava processing errors cleanly during upload polling', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonRes({ id: 111, activity_id: null, error: null }, 201)
      )
      .mockResolvedValueOnce(
        jsonRes({ id: 111, activity_id: null, error: 'ger Empty file.' }, 200)
      );

    const client = new StravaClient({
      clientId: '1',
      clientSecret: 's',
      accessToken: 'valid_tok',
      refreshToken: 'ref',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      fetchFn: mockFetch,
      pollIntervalMs: 5,
    });

    await expect(
      client.uploadTcxActivity({ tcxXml: '<bad/>', name: 'Bad' })
    ).rejects.toThrow(/Empty file/);
  });
});
