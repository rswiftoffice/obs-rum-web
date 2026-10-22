// The real IIFE bundle (Faro included) in a simulated browser, sending to a local stand-in collector.
// Run `npm run build` first. Proves what leaves the browser, not just what we call.
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BUNDLE = new URL('../dist/rum-web.iife.js', import.meta.url);
const got: any[] = [];
let port = 0;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => { if (req.method === 'POST') got.push(JSON.parse(body)); res.writeHead(202, { 'Access-Control-Allow-Origin': '*' }); res.end(); });
});
beforeAll(() => new Promise<void>((r) => server.listen(0, '127.0.0.1', () => { port = (server.address() as any).port; r(); })));
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe.skipIf(!existsSync(BUNDLE))('IIFE bundle end to end', () => {
  it('sends tenant labels, hashed user, named clicks, route changes, scrubbed URLs', async () => {
    const dom = new JSDOM('<button data-rum-action="submit-request">Submit</button>', {
      url: 'https://web.example.org/schedules?code=secret123&week=2', runScripts: 'dangerously', pretendToBeVisual: true,
    });
    const w = dom.window as any;
    Object.assign(w, { fetch, Request, Response, Headers, AbortController, AbortSignal }); // node's fetch stack as the browser's
    if (!w.crypto?.subtle) Object.defineProperty(w, 'crypto', { value: globalThis.crypto, configurable: true });
    w.TextEncoder = TextEncoder;
    // jsdom has no Performance Timeline: stub it (real browsers have it; Web Vitals are not under test here)
    w.performance.getEntriesByType ??= () => [];
    w.performance.getEntriesByName ??= () => [];
    w.PerformanceObserver ??= class { observe() {} disconnect() {} takeRecords() { return []; } static supportedEntryTypes = []; };
    const tag = w.document.createElement('script'); // a real <script>, as a page would load it
    tag.textContent = readFileSync(BUNDLE, 'utf8');
    w.document.head.appendChild(tag);
    const rum = w.ObsRum.initRum({ app: 'obs-prod-test-web', project: 'obs-prod-test', environment: 'dev', version: '0.1.0',
      collectorUrl: `http://127.0.0.1:${port}/collect` });
    await rum.setUser('tester1', { role: 'member' });
    rum.setPage('/schedules');
    w.document.querySelector('button').click();
    rum.track('request_submitted', { request_type: 'swap' });
    rum.error(new w.Error('boom'));
    await new Promise((r) => setTimeout(r, 1500)); // Faro batches (~250 ms) + route-change paint

    const items = got.flatMap((b) => [...(b.events ?? []).map((e: any) => ({ k: 'event', ...e, meta: b.meta })),
      ...(b.exceptions ?? []).map((e: any) => ({ k: 'exception', ...e, meta: b.meta })),
      ...(b.measurements ?? []).map((e: any) => ({ k: 'measurement', ...e, meta: b.meta }))]);
    const meta = got.at(-1).meta;
    expect(meta.app).toMatchObject({ name: 'obs-prod-test-web', namespace: 'obs-prod-test', environment: 'dev', version: '0.1.0' });
    expect(meta.user).toEqual({ id: '7abcddbb2c74e4c0', attributes: { role: 'member' } });
    expect(meta.page.url).toBe('https://web.example.org/schedules?code=REDACTED&week=2');
    expect(meta.view).toEqual({ name: '/schedules' });
    const names = items.filter((i) => i.k === 'event').map((i) => i.name);
    expect(names).toEqual(expect.arrayContaining(['click', 'request_submitted', 'route_change']));
    expect(items.find((i) => i.name === 'click').attributes).toEqual({ action: 'submit-request', page: '/schedules' });
    expect(items.some((i) => i.k === 'measurement' && i.type === 'route-change')).toBe(true);
    expect(items.some((i) => i.k === 'exception' && i.value === 'boom')).toBe(true);
    expect(JSON.stringify(got)).not.toContain('secret123');
    expect(JSON.stringify(got)).not.toContain('tester1');
  });
});
