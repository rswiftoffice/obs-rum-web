// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = {
  setUser: vi.fn(), resetUser: vi.fn(), setView: vi.fn(), pushEvent: vi.fn(),
  pushMeasurement: vi.fn(), pushError: vi.fn(), getSession: vi.fn(() => ({ id: 'faro-sess-1' })),
};
const trackers: any[] = [];
vi.mock('@openreplay/tracker', () => ({
  default: class {
    opts: any; setUserID = vi.fn(); event = vi.fn(); handleError = vi.fn(); setMetadata = vi.fn();
    getSessionID = vi.fn(() => '42'); getSessionURL = vi.fn(() => 'https://replay.example/1/session/42');
    start = vi.fn((_opts?: unknown) => Promise.resolve({ success: true })); stop = vi.fn();
    startCallbacks: Array<() => void> = [];
    use = vi.fn((fn: (app: unknown) => unknown) => fn({ attachStartCallback: (cb: () => void) => this.startCallbacks.push(cb) }));
    restart(id: string) { this.getSessionID.mockReturnValue(id); this.startCallbacks.forEach((cb) => cb()); } // tracker's own restart
    constructor(opts: any) { this.opts = opts; trackers.push(this); }
  },
}));
const metaListeners: Array<() => void> = [];
const initializeFaro = vi.fn(() => ({ api, metas: { addListener: (l: () => void) => metaListeners.push(l) } }));
vi.mock('@grafana/faro-web-sdk', () => ({ initializeFaro, getWebInstrumentations: () => [], faro: { api } }));
vi.mock('@grafana/faro-web-tracing', () => ({
  TracingInstrumentation: class { constructor(public opts: unknown) {} },
}));

const mod = await import('../src/index');
const { initRum, validateConfig, hashId, redactUrl, scrub, _resetForTests, DEFAULT_COLLECTOR_URL } = mod;
const ok = { app: 'my-app-web', project: 'my-app', environment: 'dev' as const };

beforeEach(() => {
  _resetForTests(); vi.clearAllMocks(); trackers.length = 0; metaListeners.length = 0;
  api.getSession.mockReturnValue({ id: 'faro-sess-1' });
});
const replayEvents = () => api.pushEvent.mock.calls.filter((c) => c[0] === 'replay_session');
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('validateConfig', () => {
  it('accepts registry-shaped names', () => expect(() => validateConfig(ok)).not.toThrow());
  it.each([
    [{ ...ok, app: 'Aegis Web' }, /app "Aegis Web"/],
    [{ ...ok, project: '' }, /project ""/],
    [{ ...ok, environment: 'production' as never }, /environment "production"/],
    [{ ...ok, collectorUrl: 'http://x' }, /https/],
  ])('rejects %o', (c, msg) => expect(() => validateConfig(c)).toThrow(msg));
});

describe('hashId', () => {
  it('is stable, 16 hex chars, not the id', async () => {
    const h = await hashId('tester1');
    expect(h).toMatch(/^[0-9a-f]{16}$/);
    expect(h).toBe(await hashId('tester1'));
    expect(h).not.toContain('tester1');
    expect(h).toBe('7abcddbb2c74e4c0'); // same value the harness sent (sha256("tester1")[:16])
  });
});

describe('redactUrl / scrub', () => {
  it('redacts credential-like query values only', () => {
    expect(redactUrl('https://a.example/cb?code=abc&state=xyz&page=2')).toBe('https://a.example/cb?code=REDACTED&state=REDACTED&page=2');
    expect(redactUrl('https://a.example/x?access_token=t&apiKey=k')).toBe('https://a.example/x?access_token=REDACTED&apiKey=REDACTED');
    expect(redactUrl('https://a.example/schedules?week=3')).toBe('https://a.example/schedules?week=3');
    expect(redactUrl('not a url')).toBe('not a url');
  });
  it('drops raw email/username and redacts page + payload URLs', () => {
    const item = {
      type: 'event', payload: { attributes: { name: 'https://a.example/?token=t', other: 'x' } },
      meta: { user: { id: 'h', email: 'a@b.c', username: 'alice' }, page: { url: 'https://a.example/?session_id=s' } },
    } as never;
    const out = scrub(item) as any;
    expect(out.meta.user).toEqual({ id: 'h' });
    expect(out.meta.page.url).toBe('https://a.example/?session_id=REDACTED');
    expect(out.payload.attributes.name).toBe('https://a.example/?token=REDACTED');
    expect(out.payload.attributes.other).toBe('x');
  });
});

describe('initRum', () => {
  it('initialises Faro once with tenant labels, defaults and trace propagation', () => {
    const a = initRum({ ...ok, version: '1.2.3', apiUrls: ['https://dev.api-my-app.example.org'] });
    const b = initRum({ ...ok });
    expect(a).toBe(b);
    expect(initializeFaro).toHaveBeenCalledTimes(1);
    const cfg = (initializeFaro.mock.calls as unknown as any[][])[0][0];
    expect(cfg.url).toBe(DEFAULT_COLLECTOR_URL);
    expect(cfg.app).toEqual({ name: 'my-app-web', namespace: 'my-app', environment: 'dev', version: '1.2.3' });
    const urls = cfg.instrumentations[0].opts.instrumentationOptions.propagateTraceHeaderCorsUrls as RegExp[];
    expect(urls[0].test('https://dev.api-my-app.example.org/api/x')).toBe(true);
    expect(urls[0].test('https://dev-api-my-app.example.org/api/x')).toBe(false); // dots are literal
    expect(cfg.beforeSend).toBe(scrub);
    expect(cfg.ignoreErrors.some((r: RegExp) => r.test('ResizeObserver loop limit exceeded'))).toBe(true);
  });

  it('throws on a name the registry would drop', () => {
    expect(() => initRum({ ...ok, app: 'AegisWeb' })).toThrow(/registry frontend name/);
  });

  it('is a no-op when disabled', () => {
    const r = initRum({ ...ok, enabled: false });
    r.track('x');
    expect(initializeFaro).not.toHaveBeenCalled();
    expect(r.faro).toBeUndefined();
  });

  it('hashes the user id', async () => {
    const r = initRum(ok);
    await r.setUser('tester1', { role: 'member' });
    expect(api.setUser).toHaveBeenCalledWith({ id: '7abcddbb2c74e4c0', attributes: { role: 'member' } });
  });

  it('names clicks from data-rum-action only', () => {
    initRum(ok);
    document.body.innerHTML = '<button data-rum-action="submit-request"><span id="in">Submit John\'s request</span></button><button id="plain">Plain</button>';
    document.getElementById('in')!.click();
    document.getElementById('plain')!.click();
    expect(api.pushEvent).toHaveBeenCalledTimes(1);
    expect(api.pushEvent).toHaveBeenCalledWith('click', { action: 'submit-request', page: '/' });
  });

  it('records page views and route-change time', async () => {
    const r = initRum(ok);
    r.setPage('/schedules');
    r.setPage('/schedules'); // same page: ignored
    expect(api.setView).toHaveBeenCalledTimes(1);
    expect(api.setView).toHaveBeenCalledWith({ name: '/schedules' });
    await new Promise((res) => setTimeout(res, 60));
    expect(api.pushMeasurement).toHaveBeenCalledWith(
      { type: 'route-change', values: { duration: expect.any(Number) } }, { context: { from: 'none', to: '/schedules' } });
    expect(api.pushEvent).toHaveBeenCalledWith('route_change', expect.objectContaining({ from: 'none', to: '/schedules' }));
  });
});

describe('replay (OpenReplay)', () => {
  const key = 'LXLEfONC7FZ6DCUiGDSg';

  it('is off unless configured', () => {
    initRum(ok);
    expect(trackers).toHaveLength(0);
  });

  it('rejects a malformed project key or non-https ingest', () => {
    expect(() => validateConfig({ ...ok, replay: { projectKey: 'nope' } })).toThrow(/projectKey/);
    expect(() => validateConfig({ ...ok, replay: { projectKey: key, ingestPoint: 'http://x' } })).toThrow(/ingestPoint/);
  });

  it('starts masked by default, on the platform ingest', () => {
    initRum({ ...ok, replay: { projectKey: key } });
    const o = trackers[0].opts;
    expect(o).toMatchObject({ projectKey: key, ingestPoint: mod.DEFAULT_REPLAY_INGEST, defaultInputMode: 1, obscureInputEmails: true, obscureTextEmails: true });
    expect(trackers[0].start).toHaveBeenCalledOnce();
    const el = document.createElement('div');
    expect(o.domSanitizer(el)).toBe(0);
    el.setAttribute('data-rum-mask', ''); expect(o.domSanitizer(el)).toBe(1);
    el.setAttribute('data-rum-hide', ''); expect(o.domSanitizer(el)).toBe(2);
  });

  it('links the replay and the Faro session both ways', async () => {
    initRum({ ...ok, replay: { projectKey: key } });
    await new Promise((r) => setTimeout(r, 0));
    expect(trackers[0].setMetadata).toHaveBeenCalledWith('faro_session', 'faro-sess-1');
    expect(api.pushEvent).toHaveBeenCalledWith('replay_session', { replay_session_id: '42', replay_url: 'https://replay.example/1/session/42' });
  });

  it('forwards the hashed user, events and errors', async () => {
    const rum = initRum({ ...ok, replay: { projectKey: key } });
    await rum.setUser('user-1');
    expect(trackers[0].setUserID).toHaveBeenCalledWith(await hashId('user-1'));
    rum.track('request_submitted', { type: 'swap' });
    expect(trackers[0].event).toHaveBeenCalledWith('request_submitted', { type: 'swap' });
    const e = new Error('x'); rum.error(e, { where: 'a' });
    expect(trackers[0].handleError).toHaveBeenCalledWith(e, { where: 'a' });
  });

  it('keeps recording across sign-out by default', () => {
    const rum = initRum({ ...ok, replay: { projectKey: key } });
    rum.clearUser();
    expect(trackers[0].stop).not.toHaveBeenCalled();
    expect(trackers[0].setUserID).toHaveBeenCalledWith('');
  });

  it('links again when the tracker restarts itself with a new replay', async () => {
    initRum({ ...ok, replay: { projectKey: key } });
    await tick();
    trackers[0].restart('43');
    trackers[0].restart('43');
    expect(replayEvents().map((c) => c[1].replay_session_id)).toEqual(['42', '43']);
  });

  it('links again when Faro starts a new session in the same tab', async () => {
    initRum({ ...ok, replay: { projectKey: key } });
    await tick();
    api.getSession.mockReturnValue({ id: 'faro-sess-2' });
    metaListeners.forEach((l) => l());
    metaListeners.forEach((l) => l());
    expect(replayEvents()).toHaveLength(2);
    expect(trackers[0].setMetadata).toHaveBeenLastCalledWith('faro_session', 'faro-sess-2');
  });

  it('rejects an unknown startOn', () => {
    expect(() => validateConfig({ ...ok, replay: { projectKey: key, startOn: 'never' as never } })).toThrow(/startOn/);
  });

  describe("startOn: 'sign-in'", () => {
    beforeEach(() => sessionStorage.clear());
    const cfg = { ...ok, replay: { projectKey: key, startOn: 'sign-in' as const } };

    it('does not record before sign-in', () => {
      initRum(cfg);
      expect(trackers[0].start).not.toHaveBeenCalled();
      expect(api.pushEvent).not.toHaveBeenCalledWith('replay_session', expect.anything());
    });

    it('stops a tracker that restarts itself while signed out', async () => {
      const rum = initRum(cfg);
      await rum.setUser('user-1');
      rum.clearUser();
      trackers[0].stop.mockClear(); api.pushEvent.mockClear();
      trackers[0].restart('44');
      metaListeners.forEach((l) => l());
      expect(trackers[0].stop).toHaveBeenCalledOnce();
      expect(replayEvents()).toHaveLength(0);
    });

    it('starts once on sign-in, then sets the user and links Faro', async () => {
      const rum = initRum(cfg);
      await rum.setUser('user-1');
      const t = trackers[0];
      expect(t.start).toHaveBeenCalledOnce();
      expect(t.start.mock.invocationCallOrder[0]).toBeLessThan(t.setUserID.mock.invocationCallOrder[0]);
      expect(t.setUserID).toHaveBeenCalledWith(await hashId('user-1'));
      expect(api.pushEvent).toHaveBeenCalledWith('replay_session', expect.objectContaining({ replay_session_id: '42' }));
      await rum.setUser('user-1');
      expect(t.start).toHaveBeenCalledOnce();
    });

    it('stops on sign-out and starts a new replay on the next sign-in, even after a reload', async () => {
      let rum = initRum(cfg);
      await rum.setUser('user-1');
      rum.clearUser();
      expect(trackers[0].stop).toHaveBeenCalledOnce();

      _resetForTests(); trackers.length = 0; // page reload after sign-out
      rum = initRum(cfg);
      expect(trackers[0].start).not.toHaveBeenCalled();
      await rum.setUser('user-2');
      expect(trackers[0].start).toHaveBeenCalledWith({ forceNew: true });
      rum.clearUser(); await rum.setUser('user-3');
      expect(trackers[0].start).toHaveBeenLastCalledWith({ forceNew: true });
    });

    it('resumes the same replay on a reload while signed in', async () => {
      const rum = initRum(cfg);
      await rum.setUser('user-1');
      expect(trackers[0].start).toHaveBeenCalledWith();
    });
  });
});
