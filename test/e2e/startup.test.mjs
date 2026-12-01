// #14: on the phone, the installed Jot's mic stayed dark and ignored taps, while Jot in a Chrome tab worked. Desktop
// Chromium doesn't reproduce that, so these are guards, not a reproduction.
// - The mic must not depend on sign-in. Jot used to wire it up only after supabase-js had loaded the session, which
//   can wait on supabase-js's cross-tab auth lock (stolen after 5 s) when another copy of Jot holds it.
// - A failure while starting must show on screen (boot.js), because a phone has no console.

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
