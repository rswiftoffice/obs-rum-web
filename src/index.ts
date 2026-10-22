/**
 * @rswiftoffice/rum-web: Grafana Faro with the RAiD observability platform's defaults.
 *
 *   const rum = initRum({ app: 'aegis-web', project: 'aegis', environment: 'dev', apiUrls: [API_URL] });
 *   rum.setUser(account.id);          // hashed in the browser before it is sent
 *   rum.setPage('/schedules/:id');    // on every route change (route PATTERN, not the raw URL)
 *   rum.track('request_submitted');   // business events (funnel steps)
 *   <button data-rum-action="submit-request">  // named clicks, no code
 *
 * `app` / `project` / `environment` must match the platform's tenant registry (frontends:), or the
 * collector drops the data.
 */
import { faro as faroGlobal, getWebInstrumentations, initializeFaro } from '@grafana/faro-web-sdk';
import type { Faro, TransportItem } from '@grafana/faro-web-sdk';
import { TracingInstrumentation } from '@grafana/faro-web-tracing';

export const DEFAULT_COLLECTOR_URL = 'https://ingest.grafana.swiftoffice.org/collect';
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
}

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
  if (problems.length) throw new Error(`@rswiftoffice/rum-web: ${problems.join('; ')}`);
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
  const noop: Rum = { setUser: async () => {}, clearUser() {}, setPage() {}, track() {}, error() {}, faro: undefined };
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
      faro.api.setUser({ id: await hashId(id), attributes });
    },
    clearUser() { faro.api.resetUser(); },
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
    track(name, attributes) { faro.api.pushEvent(name, attributes); },
    error(err, context) { faro.api.pushError(err, { context }); },
    get faro() { return faroGlobal; },
  };
  return instance;
}

/** Test helper: forget the singleton. */
export function _resetForTests(): void { instance = undefined; clickSink = undefined; }
