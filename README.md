# @swiftoffice/rum-web

<<<<<<< Updated upstream
Browser RUM and session replay in one `initRum()` call: Grafana Faro (errors, Web Vitals, page loads, API traces) and, optionally, the OpenReplay tracker, with privacy-safe defaults. The defaults send to the SwiftOffice observability platform; `collectorUrl` and `replay.ingestPoint` point it at any Faro collector and OpenReplay instance.
=======
Browser RUM for the RAiD observability stack. One `initRum()` call gives you Grafana Faro with the platform's defaults; the data shows up in the **App · Health / Feature / Errors / Sessions** dashboards.
>>>>>>> Stashed changes

## Before you start (once, platform side)
Your frontend must be registered with the platform (its tenant registry), or the collector drops its data:

```yaml
envs:
  dev:
    frontends:
      - { name: my-app-web, origins: [https://dev.my-app.example.org] }
```

## Install
Published on [npmjs](https://www.npmjs.com/package/@swiftoffice/rum-web) with provenance: no `.npmrc` or token needed.

```bash
npm install @swiftoffice/rum-web
npm audit signatures   # optional: checks the provenance attestation of installed packages
```

## Init
```ts
import { initRum } from '@swiftoffice/rum-web';

export const rum = initRum({
  app: 'my-app-web',                // registry frontends[].name
  project: 'my-app',                // registry project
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

Replay starts on page load by default. For a public site where only signed-in use matters, pass `replay: { projectKey, startOn: 'sign-in' }`: recording starts at `setUser`, stops at `clearUser`, and the next sign-in in that tab gets a new replay. Visitors who never sign in are not recorded; Faro still sees them.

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

## Release
Bump `version` in `package.json`, merge to `main`, then push a tag `vX.Y.Z` matching it. The `release` workflow runs the checks and publishes to npmjs through npm trusted publishing (no stored token), with a provenance attestation. Trusted publishing only works for a package that already exists, so the very first version was published once by hand (`npm publish --access public --provenance=false` with 2FA); every version after it comes from CI.
