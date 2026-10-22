# @rswiftoffice/rum-web

Browser RUM for the RAiD observability stack. One `initRum()` call gives you Grafana Faro with the platform's defaults; the data shows up in the **Frontend · Overview / Errors & Releases / Usage** dashboards.

## Before you start (once, platform side)
Your frontend must be in the tenant registry (`observability-iac/tenants/<project>.yaml`), or the collector drops its data:

```yaml
envs:
  dev:
    frontends:
      - { name: aegis-web, origins: [https://dev.aegis.swiftoffice.org] }
```

## Install
The package is published to **GitHub Packages** in the `rswiftoffice` org. Each app repo (on GitHub or GitLab) needs a one-time `.npmrc` so `@rswiftoffice` resolves there:

```ini
# .npmrc (commit this)
@rswiftoffice:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_TOKEN}
```
`GITHUB_PACKAGES_TOKEN` is a GitHub token with the `read:packages` scope, set as a CI variable (GitHub Actions: the built-in `GITHUB_TOKEN` already works for repos in the org; GitLab CI / other hosts: add a classic PAT with `read:packages` as a masked variable). Then:

```bash
npm install @rswiftoffice/rum-web
```

## Init
```ts
import { initRum } from '@rswiftoffice/rum-web';

export const rum = initRum({
  app: 'aegis-web',                 // registry frontends[].name
  project: 'aegis',                 // registry project
  environment: 'dev',               // dev | stag | prod
  version: process.env.NEXT_PUBLIC_APP_VERSION,   // powers "Errors by version"
  apiUrls: [process.env.NEXT_PUBLIC_BACKEND_URL!], // your API(s): browser and backend share one trace
  replay: { projectKey: process.env.NEXT_PUBLIC_REPLAY_KEY! }, // optional: session replay (OpenReplay)
});
```

| When | Call |
|---|---|
| User signs in | `rum.setUser(account.id, { role: 'member' })`. The id is SHA-256 hashed in the browser |
| User signs out | `rum.clearUser()` |
| Every route change | `rum.setPage('/schedules/:id')`. Use the route **pattern**, not the raw URL |
| A business step (funnels) | `rum.track('request_submitted', { request_type: 'swap' })` |
| A caught error worth seeing | `rum.error(err, { where: 'export' })` |
| Name a click | `<button data-rum-action="submit-request">`. No code needed |
| Mask / drop an element in replays | `data-rum-mask` (text shown as `***`) / `data-rum-hide` (not recorded at all) |

React Router:
```tsx
const location = useLocation();
const matches = useMatches();
useEffect(() => { rum.setPage(matches.at(-1)?.id ?? location.pathname); }, [location.pathname]);
```

## Also needed in your app
| Where | Change |
|---|---|
| CSP `connect-src` | add `https://ingest.grafana.swiftoffice.org` (+ `https://replay.grafana.swiftoffice.org` with replay) |
| CSP `worker-src` (replay only) | add `blob:`: the replay tracker compresses in a Web Worker built from a Blob |
| API CORS | allow request headers `traceparent, tracestate` (NestJS `enableCors()` without `allowedHeaders` already does) |

## What it does for you
| Default | Why |
|---|---|
| Errors, Web Vitals, page loads, fetch/XHR tracing | Faro web instrumentations |
| `traceparent` only to `apiUrls` | trace join without leaking headers to third parties |
| Hashed user id; `email` / `username` stripped from every item | no personal identifiers in telemetry |
| Credential-like query values (`code`, `state`, `*token*`, `*key`, `session*`, `email`, ...) → `REDACTED` | OAuth callbacks and magic links stay out of logs |
| Named clicks from `data-rum-action` only | button text can hold personal data |
| Route-change render time (`route-change` measurement) | the SPA "loading time" Datadog shows |
| Drops `ResizeObserver loop`, `Script error.`, browser-extension errors | noise nobody can fix |
| Wrong `app` / `project` / `environment` → throws at init | otherwise the collector silently drops everything |
| `enabled: false` | no-op for local dev and unit tests; SSR-safe |
| Replay (only with `replay`): every input masked (`***`), passwords never recorded, emails/numbers/dates in inputs and emails in text obscured | session replay without collecting what users type |
| Replay ↔ Faro link: `replay_session` event (with `replay_url`) on the Faro session, `faro_session` metadata on the replay | jump from a Grafana error to its replay and back |
| Replay never breaks the app: tracker errors are swallowed | best-effort, like Faro |

## Script tag (no bundler)
`dist/rum-web.iife.js` (Faro + OpenReplay tracker included, ~130 KB gzipped) exposes `window.ObsRum.initRum(...)`.

## Develop
```bash
npm install && npm run build && npm test && npm run typecheck
```
`test/bundle.integration.test.ts` loads the built bundle in a simulated browser against a local stand-in collector and checks what leaves the browser.
