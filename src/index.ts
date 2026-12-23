/**
 * @swiftoffice/rum-web: Grafana Faro (and optionally the OpenReplay tracker) with privacy-safe defaults.
 *
 *   const rum = initRum({ app: 'my-app-web', project: 'my-app', environment: 'dev', apiUrls: [API_URL] });
 *   rum.setUser(account.id);          // hashed in the browser before it is sent
 *   rum.setPage('/schedules/:id');    // on every route change (route PATTERN, not the raw URL)
 *   rum.track('request_submitted');   // business events (funnel steps)
 *   <button data-rum-action="submit-request">  // named clicks, no code
 *
 * `app` / `project` / `environment` must match the platform's tenant registry (frontends:), or the
 * collector drops the data.
 *
 * Session replay (OpenReplay, opt-in): pass `replay: { projectKey }` (add `startOn: 'sign-in'` to record
 * only signed-in use). Inputs are masked by default,
 * passwords are never recorded, and every Faro session gets a `replay_session` event with the
 * replay link (and the replay gets the Faro session id), so Grafana and OpenReplay link both ways.
 */
import { faro as faroGlobal, getWebInstrumentations, initializeFaro } from '@grafana/faro-web-sdk';
import type { Faro, TransportItem } from '@grafana/faro-web-sdk';
import { TracingInstrumentation } from '@grafana/faro-web-tracing';
import Tracker from '@openreplay/tracker';

export const DEFAULT_COLLECTOR_URL = 'https://ingest.grafana.swiftoffice.org/collect';
export const DEFAULT_REPLAY_INGEST = 'https://replay.grafana.swiftoffice.org/ingest';
const PROJECT_KEY = /^[A-Za-z0-9]{20}$/; // OpenReplay project key shape
const SLUG = /^[a-z0-9][a-z0-9-]{0,50}[a-z0-9]$/; // same rule as the registry (generate.py)
const ENVS = ['dev', 'stag', 'prod'] as const;
export type Environment = (typeof ENVS)[number];

export interface RumConfig {
  /** Registry `frontends[].name`; becomes service_name. */
  app: string;
  /** Registry project; becomes service_namespace. */
  project: string;
  environment: Environment;
  /** Release / build id; powers "Errors by version". */
  version?: string;
  /** Cross-origin API base URLs: Faro adds `traceparent` to calls to these, so browser and backend share one trace. */
  apiUrls?: Array<string | RegExp>;
  collectorUrl?: string;
  /** Name clicks from `data-rum-action` attributes (default true). Button text is never used (it can hold personal data). */
  namedClicks?: boolean;
  /** Extra error messages to drop (on top of the browser-extension / ResizeObserver noise dropped by default). */
  ignoreErrors?: Array<string | RegExp>;
  /** false = do nothing (e.g. local dev, tests). Default true. */
  enabled?: boolean;
  /** Session replay (OpenReplay). Off unless given. */
  replay?: ReplayConfig;
}

export interface ReplayConfig {
  /** OpenReplay project key (Preferences > Projects). Public by design, like the Faro payload labels. */
  projectKey: string;
  ingestPoint?: string;
  /** Record what users type, still hiding emails/numbers/dates. Default false: every input is masked (***). */
  plainInputs?: boolean;
  /** When recording starts. 'load' (default): on page load. 'sign-in': on setUser, stopped by clearUser,
   * so visitors who never sign in are not recorded. */
  startOn?: ReplayStart;
}

export type ReplayStart = 'load' | 'sign-in';
const REPLAY_STARTS: ReplayStart[] = ['load', 'sign-in'];

export interface Rum {
  /** Identify the signed-in user. The id is SHA-256 hashed (16 hex chars) before it leaves the browser. */
  setUser(id: string, attributes?: Record<string, string>): Promise<void>;
  clearUser(): void;
  /** Call on every route change with the route pattern. Records a page view and the route-change render time. */
  setPage(name: string): void;
  /** Business event, e.g. 'request_submitted'. Values must be strings. */
  track(name: string, attributes?: Record<string, string>): void;
  /** Report a caught error. */
  error(err: Error, context?: Record<string, string>): void;
  /** The underlying Faro instance, for anything not covered here. */
  readonly faro: Faro | undefined;
  /** The OpenReplay tracker when replay is on. */
  readonly replay: Tracker | undefined;
}

const DEFAULT_IGNORE: Array<string | RegExp> = [
  /ResizeObserver loop/,
  /^Script error\.?$/, // cross-origin script with no details: nothing to act on
  /chrome-extension:\/\//,
  /moz-extension:\/\//,
  /safari-(web-)?extension:\/\//,
];

// Query-string values that are credentials or personal data: redacted from every URL the SDK sends.
const SENSITIVE_PARAM = /^(.*token.*|code|state|password|passwd|secret|.*key|session.*|auth.*|email|nric)$/i;

export function validateConfig(c: RumConfig): void {
  const problems: string[] = [];
  if (!SLUG.test(c.app ?? '')) problems.push(`app "${c.app}" must be the registry frontend name (lowercase slug)`);
  if (!SLUG.test(c.project ?? '')) problems.push(`project "${c.project}" must be the registry project (lowercase slug)`);
  if (!ENVS.includes(c.environment)) problems.push(`environment "${c.environment}" must be one of ${ENVS.join(', ')}`);
  if (c.collectorUrl && !/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)[:/])/.test(c.collectorUrl)) problems.push('collectorUrl must be https (http only for localhost)');
  if (c.replay && !PROJECT_KEY.test(c.replay.projectKey ?? '')) problems.push('replay.projectKey must be the 20-character OpenReplay project key');
  if (c.replay?.ingestPoint && !/^https:\/\//.test(c.replay.ingestPoint)) problems.push('replay.ingestPoint must be https');
  if (c.replay?.startOn && !REPLAY_STARTS.includes(c.replay.startOn)) problems.push(`replay.startOn must be one of ${REPLAY_STARTS.join(', ')}`);
  if (problems.length) throw new Error(`@swiftoffice/rum-web: ${problems.join('; ')}`);
}

/** SHA-256, first 16 hex chars: stable per user, not reversible to the id. */
export async function hashId(id: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    let changed = false;
    u.searchParams.forEach((_, k) => {
      if (SENSITIVE_PARAM.test(k)) { u.searchParams.set(k, 'REDACTED'); changed = true; }
    });
    return changed ? u.toString() : url;
  } catch {
    return url;
  }
}

/** Defence in depth on every item: no raw email/username, no secrets in URLs. */
export function scrub(item: TransportItem): TransportItem {
  const meta = item.meta as { user?: Record<string, unknown>; page?: { url?: string } } | undefined;
  if (meta?.user) { delete meta.user.email; delete meta.user.username; }
  if (meta?.page?.url) meta.page.url = redactUrl(meta.page.url);
  const p = item.payload as { url?: string; attributes?: Record<string, string> } | undefined;
  if (p?.attributes) {
    for (const k of Object.keys(p.attributes)) {
      if (/url|name/i.test(k) && typeof p.attributes[k] === 'string') p.attributes[k] = redactUrl(p.attributes[k]);
    }
  }
  return item;
}

const toRegExp = (u: string | RegExp) => (typeof u === 'string' ? new RegExp('^' + u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : u);
const nextPaint = (fn: () => void) =>
  typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => requestAnimationFrame(fn)) : setTimeout(fn, 0);

let instance: Rum | undefined;
let clickSink: ((action: string) => void) | undefined;
let clickListener: ((e: Event) => void) | undefined;

export function initRum(config: RumConfig): Rum {
  if (instance) return instance; // one init per page, safe under React StrictMode / HMR
  const noop: Rum = { setUser: async () => {}, clearUser() {}, setPage() {}, track() {}, error() {}, faro: undefined, replay: undefined };
  if (config.enabled === false || typeof window === 'undefined') return (instance = noop); // disabled / SSR
  validateConfig(config);

  const faro = initializeFaro({
    url: config.collectorUrl ?? DEFAULT_COLLECTOR_URL,
    app: { name: config.app, namespace: config.project, environment: config.environment, version: config.version },
    instrumentations: [
      ...getWebInstrumentations(),
      new TracingInstrumentation({
        instrumentationOptions: { propagateTraceHeaderCorsUrls: (config.apiUrls ?? []).map(toRegExp) },
      }),
    ],
    ignoreErrors: [...DEFAULT_IGNORE, ...(config.ignoreErrors ?? [])],
    beforeSend: scrub,
  });

  const recorder = config.replay ? createReplay(config.replay, faro) : undefined;
  const replay = recorder?.tracker;

  let currentPage: string | undefined;
  clickSink = config.namedClicks === false ? undefined
    : (action) => faro.api.pushEvent('click', { action, page: currentPage ?? location.pathname });
  if (!clickListener) {
    // one document listener per page, whatever happens to the instance (HMR, tests)
    clickListener = (e: Event) => {
      const action = (e.target as Element | null)?.closest?.('[data-rum-action]')?.getAttribute('data-rum-action');
      if (action) clickSink?.(action);
    };
    document.addEventListener('click', clickListener, { capture: true, passive: true });
  }

  instance = {
    async setUser(id, attributes) {
      const hashed = await hashId(id);
      faro.api.setUser({ id: hashed, attributes });
      if (recorder?.onSignIn) await recorder.start();
      replay?.setUserID(hashed);
    },
    clearUser() {
      faro.api.resetUser();
      if (recorder?.onSignIn) recorder.stop();
      else replay?.setUserID('');
    },
    setPage(name) {
      if (name === currentPage) return;
      const from = currentPage ?? 'none';
      currentPage = name;
      faro.api.setView({ name });
      const t0 = performance.now();
      // Route-change render time: until the browser has painted the new route (Datadog "Loading Time" for SPAs)
      nextPaint(() => {
        const ms = Math.round(performance.now() - t0);
        faro.api.pushMeasurement({ type: 'route-change', values: { duration: ms } }, { context: { from, to: name } });
        faro.api.pushEvent('route_change', { from, to: name, duration_ms: String(ms) });
      });
    },
    track(name, attributes) { faro.api.pushEvent(name, attributes); replay?.event(name, attributes); },
    error(err, context) { faro.api.pushError(err, { context }); replay?.handleError(err, context); },
    get faro() { return faroGlobal; },
    get replay() { return replay; },
  };
  return instance;
}

/** Masking: Obscured (***) for every input unless plainInputs; passwords are always hidden by the
 * tracker. `data-rum-mask` obscures any element's text, `data-rum-hide` drops it from the replay. */
export function replayOptions(r: ReplayConfig, host = typeof location === 'undefined' ? '' : location.hostname) {
  return {
    projectKey: r.projectKey,
    ingestPoint: r.ingestPoint ?? DEFAULT_REPLAY_INGEST,
    defaultInputMode: (r.plainInputs ? 0 : 1) as 0 | 1,
    obscureInputEmails: true,
    obscureInputNumbers: true,
    obscureInputDates: true,
    obscureTextEmails: true,
    domSanitizer: (node: Element) => (node.hasAttribute('data-rum-hide') ? 2 : node.hasAttribute('data-rum-mask') ? 1 : 0),
    __DISABLE_SECURE_MODE: host === 'localhost' || host === '127.0.0.1',
  };
}

// Set on sign-out (survives the reload most apps do), so the next sign-in in this tab gets a new replay
// instead of resuming the previous user's.
const NEW_REPLAY_KEY = 'rum-web:replay-new';

interface Replay {
  tracker: Tracker;
  onSignIn: boolean;
  start(): Promise<void>;
  stop(): void;
}

function createReplay(r: ReplayConfig, faro: Faro): Replay | undefined {
  let tracker: Tracker;
  try {
    tracker = new Tracker(replayOptions(r) as ConstructorParameters<typeof Tracker>[0]);
  } catch {
    return undefined;
  }
  let starting: Promise<void> | undefined;
  let recording = false;
  let linked = '';
  // One replay_session event per (replay, Faro session) pair. Runs after our start, after the tracker restarts
  // itself (replay expired server-side, back/forward cache, another tab) and when Faro rotates its session id.
  const link = () => {
    if (!recording) return;
    const id = tracker.getSessionID();
    if (!id) return;
    const faroSession = faro.api.getSession?.()?.id ?? '';
    if (`${id}|${faroSession}` === linked) return;
    linked = `${id}|${faroSession}`;
    if (faroSession) tracker.setMetadata('faro_session', faroSession);
    faro.api.pushEvent('replay_session', { replay_session_id: String(id), replay_url: tracker.getSessionURL() ?? '' });
  };
  try {
    tracker.use((app) => app?.attachStartCallback(() => {
      if (!starting) { try { tracker.stop(); } catch { /* best-effort */ } return; } // restarted while signed out
      recording = true;
      link();
    }, true));
    faro.metas?.addListener(() => link());
  } catch { /* older tracker or Faro: our own start still links */ }
  const start = () => {
    if (starting) return starting;
    let forceNew = false;
    try { forceNew = sessionStorage.getItem(NEW_REPLAY_KEY) === '1'; sessionStorage.removeItem(NEW_REPLAY_KEY); } catch { /* storage blocked */ }
    starting = (forceNew ? tracker.start({ forceNew: true }) : tracker.start()).then(() => {
      recording = true;
      link();
    }).catch(() => { /* replay is best-effort: never break the app or Faro */ });
    return starting;
  };
  const stop = () => {
    starting = undefined;
    recording = false;
    linked = '';
    try { tracker.stop(); } catch { /* best-effort */ }
    try { sessionStorage.setItem(NEW_REPLAY_KEY, '1'); } catch { /* storage blocked */ }
  };
  const onSignIn = r.startOn === 'sign-in';
  if (!onSignIn) void start();
  return { tracker, onSignIn, start, stop };
}

/** Test helper: forget the singleton. */
export function _resetForTests(): void { instance = undefined; clickSink = undefined; }
