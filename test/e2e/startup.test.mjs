// #14: on the phone, the installed Jot's mic stayed dark and ignored taps, while Jot in a Chrome tab worked. Desktop
// Chromium doesn't reproduce that, so these are guards, not a reproduction.
// - The mic must not depend on sign-in. Jot used to wire it up only after supabase-js had loaded the session, which
//   can wait on supabase-js's cross-tab auth lock (stolen after 5 s) when another copy of Jot holds it.
// - A failure while starting must show on screen (boot.js), because a phone has no console.
// - With a Chrome tab of Jot open as well, the installed Jot's mic didn't respond until the tab was closed. So Jot lets
//   the mic go the moment it's hidden, and a mic that won't open gives up with a message instead of ignoring taps.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { openJot, ownerSession, serveApp, SPEECH_WAV } from './harness.mjs';

let app;
let session;
before(async () => {
  app = await serveApp();
  session = await ownerSession(app.url);
});
after(async () => {
  await app?.close();
});

test('the mic works at once while the session waits on another copy of Jot', async () => {
  const jot = await openJot('about:blank', { audioFile: SPEECH_WAV, storageState: session });
  const { context, page } = jot;
  try {
    // Another tab of Jot holding supabase-js's auth lock and never letting go (a frozen background tab).
    const other = await context.newPage();
    await other.goto(app.url);
    await other.evaluate(() => {
      navigator.locks.request('lock:jot.auth.v2', () => new Promise(() => {}));
      // The access token has expired, so loading the session means refreshing it, under that lock.
      const stored = JSON.parse(localStorage.getItem('jot.auth.v2'));
      stored.expires_at = Math.floor(Date.now() / 1000) - 60;
      localStorage.setItem('jot.auth.v2', JSON.stringify(stored));
    });
    await page.goto(app.url);

    const t0 = Date.now();
    await page.click('#mic');
    await page.waitForSelector('#mic[aria-pressed="true"]', { timeout: 2000 });
    assert.ok(Date.now() - t0 < 2500, 'listening within moments, not after the lock times out');

    // Sign-in still sorts itself out once supabase-js recovers the lock.
    await page.waitForSelector('#account:not([hidden])', { timeout: 15_000 });
    await page.close();
    await other.close();
  } finally {
    await jot.browser.close();
  }
});

test('a failure while starting shows on screen instead of a dead mic', async () => {
  const jot = await openJot('about:blank');
  const { page, context } = jot;
  try {
    // Simulate a broken deploy: main.js can't load.
    await context.route('**/main.js', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: 'throw new Error("boom")' }));
    await page.goto(app.url);
    await page.waitForFunction(() => document.getElementById('status').textContent.includes('Jot hit a problem starting: '));
    assert.match(await page.textContent('#status'), /boom/);
  } finally {
    await jot.browser.close();
  }
});

test('a mic held elsewhere gives up with a message, and taps are never ignored', async () => {
  const jot = await openJot('about:blank', { audioFile: SPEECH_WAV });
  const { context, page } = jot;
  try {
    // Permission is granted, but the mic never opens: another copy of Jot is holding it.
    await context.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () => new Promise(() => {});
    });
    await page.goto(app.url);
    const status = () => page.textContent('#status');

    await page.click('#mic');
    await page.waitForSelector('#mic[aria-pressed="true"]');
    await page.click('#mic');
    assert.equal(await status(), 'Still opening the mic…', 'a second tap gets an answer');

    await page.waitForFunction(() => document.getElementById('status').textContent === 'The microphone is busy — tap to retry', null, {
      timeout: 10_000,
    });
    assert.equal(await page.getAttribute('#mic', 'aria-pressed'), 'false');

    await page.click('#mic');
    await page.waitForSelector('#mic[aria-pressed="true"]'); // and a tap tries again
    assert.deepEqual(jot.problems, []);
  } finally {
    await jot.browser.close();
  }
});

test('going to the background lets the mic go at once', async () => {
  const jot = await openJot('about:blank', { audioFile: SPEECH_WAV });
  const { context, page } = jot;
  try {
    await context.addInitScript(() => {
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      window.__streams = [];
      navigator.mediaDevices.getUserMedia = async (c) => {
        const s = await real(c);
        window.__streams.push(s);
        return s;
      };
    });
    await page.goto(app.url);
    await page.click('#mic');
    await page.waitForFunction(() => window.__streams.length === 1);
    await page.waitForFunction(() => document.getElementById('status').textContent.startsWith('Listening'));

    // Hide the page and look straight away, before any event could fire: the mic must already be released.
    const ended = await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      return window.__streams[0].getTracks().every((t) => t.readyState === 'ended');
    });
    assert.equal(ended, true);
  } finally {
    await jot.browser.close();
  }
});
