import assert from 'node:assert/strict';
import { isNewerReleaseVersion } from './update-version.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { constrainCompactBounds } from './window-geometry.mjs';
import { HardwareDisplayController, encodeHardwareUsage, focusEventFromMessage, parseHardwareMessage, usageContentKey } from './hardware-display.mjs';

assert.equal(isNewerReleaseVersion('1.1.9', '1.1.8'), true);
assert.equal(isNewerReleaseVersion('1.1.8', '1.1.8'), false);
assert.equal(isNewerReleaseVersion('1.1.6', '1.1.8'), false,
  'an older public release must never be offered as an update');
assert.throws(() => isNewerReleaseVersion('', '1.1.8'), /invalid version/);
console.log('update version ordering: PASS');

const workArea = { x: 100, y: 40, width: 1920, height: 1040 };
assert.deepEqual(
  constrainCompactBounds({ x: -600, y: 300, width: 1100, height: 29 }, workArea),
  { x: 100, y: 40, width: 1100, height: 29 },
);
assert.deepEqual(
  constrainCompactBounds({ x: 1800, y: -100, width: 1100, height: 29 }, workArea),
  { x: 920, y: 40, width: 1100, height: 29 },
);
assert.deepEqual(
  constrainCompactBounds({ x: 400, y: 80, width: 2000, height: 29 }, workArea),
  { x: 120, y: 40, width: 1900, height: 29 },
);
console.log('compact geometry: PASS');

assert.deepEqual(parseHardwareMessage('{"type":"ack"}'), { type: 'ack' });
assert.equal(parseHardwareMessage('not json'), null);
assert.equal(encodeHardwareUsage({ schema: 1 }), '{"type":"usage","data":{"schema":1}}');
{
  let releaseFirst;
  const firstBlocked = new Promise((resolve) => { releaseFirst = resolve; });
  const calls = [];
  const writes = [];
  const controller = new HardwareDisplayController({
    bridgePath: 'unused-in-unit-test',
    loadUsage: async (manual) => {
      calls.push(manual);
      if (calls.length === 1) await firstBlocked;
      return { schema: 1, manual };
    },
  });
  controller.child = { stdin: { writable: true, write: (line) => writes.push(line) } };
  const periodic = controller.sendUsage(false);
  await Promise.resolve();
  await controller.sendUsage(true);
  releaseFirst();
  await periodic;
  assert.deepEqual(calls, [false, true], 'a tap during a periodic send must be replayed as manual');
  assert.equal(writes.length, 2, 'both the periodic payload and queued manual payload must reach USB');
}
const NEWLINE = String.fromCharCode(10);
{
  // The board answers an unparseable payload with {"type":"error"}. That reply
  // used to be parsed and then dropped, so a corrupted transfer was
  // indistinguishable from an unplugged cable: the panel stayed blank and the
  // app reported nothing at all. The reply proves the device is talking.
  const writes = [];
  const states = [];
  const controller = new HardwareDisplayController({
    bridgePath: 'unused-in-unit-test',
    loadUsage: async () => ({ schema: 1 }),
    onChange: (state) => states.push(state),
  });
  controller.child = { stdin: { writable: true, write: (line) => writes.push(line) } };

  controller.consumeStdout('{"type":"error","error":"invalid_usage"}' + NEWLINE);
  const afterReject = states.at(-1);
  assert.equal(afterReject.deviceSeen, true, 'an error reply proves the display is present');
  assert.match(afterReject.error, /rejected/i, 'a rejected update must be surfaced, not swallowed');

  // It must resend rather than leave the panel blank until the next poll.
  await new Promise((resolve) => setTimeout(resolve, 2400));
  assert.equal(writes.length, 1, 'a rejected update must be resent');

  // A later ack clears the error and restores the retry budget.
  controller.consumeStdout('{"type":"ack"}' + NEWLINE);
  assert.equal(controller.rejectRetries, 0, 'an ack must reset the retry budget');
  assert.equal(states.at(-1).error, null, 'an ack must clear the rejection notice');
  controller.stop();
}
{
  // The panel used to be written every 30 seconds regardless of whether anything
  // had changed, which left it up to half a minute behind the widget. It now
  // checks at the widget's cadence and writes only when the panel would actually
  // draw something different. Timestamps and the cache age must not count as a
  // change, or every check would write and nothing would be saved.
  const writes = [];
  let current = { server_time_ms: 1, generated_at: 'a', sections: [
    { id: 'claude', name: 'Claude Code', stale_ms: 10, limits: [{ label: 'Weekly, all models', percent: 91, reset_label: 'in 2h' }] },
  ] };
  const controller = new HardwareDisplayController({
    bridgePath: 'unused-in-unit-test',
    loadUsage: async () => current,
  });
  controller.child = { stdin: { writable: true, write: (line) => writes.push(line) } };

  await controller.sendUsage(false);
  assert.equal(writes.length, 1, 'the first payload must always be written');

  await controller.sendUsage(false);
  assert.equal(writes.length, 1, 'an unchanged payload must not be written again');

  current = { ...current, server_time_ms: 2, generated_at: 'b',
    sections: [{ ...current.sections[0], stale_ms: 999,
      limits: [{ ...current.sections[0].limits[0], reset_label: 'in 1h' }] }] };
  await controller.sendUsage(false);
  assert.equal(writes.length, 1, 'clock stamps, cache age and the reset label must not count as a change');

  current = { ...current, sections: [{ ...current.sections[0],
    limits: [{ ...current.sections[0].limits[0], percent: 92 }] }] };
  await controller.sendUsage(false);
  assert.equal(writes.length, 2, 'a changed percentage must reach the panel');

  await controller.sendUsage(true);
  assert.equal(writes.length, 3, 'a refresh tap must always be answered, even with unchanged data');

  // A rejected payload never arrived, so it must not be suppressed as a duplicate.
  controller.retryAfterReject();
  assert.equal(controller.lastKey, null, 'a rejection must clear the delivered-content marker');
  controller.stop();
}
assert.equal(
  usageContentKey({ server_time_ms: 1, x: 5 }),
  usageContentKey({ server_time_ms: 2, x: 5 }),
  'the content key must ignore volatile fields',
);
{
  // End to end: a token past its expiry stamp must be renewed with the refresh
  // token and the fresh access token used immediately, with the rotated
  // refresh token persisted. This is what ends the every-morning "login
  // expired" ritual: the CLI only renews when a session runs, so overnight the
  // meter must do it itself.
  const os2 = await import('node:os');
  const pathm = await import('node:path');
  const fss = await import('node:fs');
  const root = fss.mkdtempSync(pathm.join(os2.tmpdir(), 'ccm-renew-'));
  fss.mkdirSync(pathm.join(root, '.claude'), { recursive: true });
  fss.writeFileSync(pathm.join(root, '.claude', '.credentials.json'), JSON.stringify({
    keepMe: 'unrelated top-level field',
    claudeAiOauth: { accessToken: 'stale-token', refreshToken: 'refresh-1', expiresAt: Date.now() - 1000 },
  }));

  let oauthCalls = 0;
  const oauthMock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      oauthCalls++;
      const body = JSON.parse(raw);
      assert.equal(body.grant_type, 'refresh_token');
      assert.equal(body.refresh_token, 'refresh-1');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ access_token: 'fresh-token', refresh_token: 'refresh-2', expires_in: 28800 }));
    });
  });
  await new Promise((r) => oauthMock.listen(0, '127.0.0.1', r));

  const renewPort = await new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const assigned = probe.address().port;
      probe.close(() => resolve(assigned));
    });
  });

  let usageAuth = null;
  const usageMock = http.createServer((req, res) => {
    usageAuth = req.headers.authorization;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ limits: [{ kind: 'session', percent: 7, resets_at: new Date(Date.now() + 3600000).toISOString() }] }));
  });
  await new Promise((r) => usageMock.listen(0, '127.0.0.1', r));

  const child2 = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('.', import.meta.url),
    env: {
      ...process.env,
      CCMETER_HOME: root,
      CCMETER_USAGE_API: `http://127.0.0.1:${usageMock.address().port}/usage`,
      CCMETER_OAUTH_TOKEN_URL: `http://127.0.0.1:${oauthMock.address().port}/token`,
      CCMETER_CODEX_LIVE: '0',
      CCMETER_GEMINI_LIVE: '0',
      PORT: String(renewPort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out2 = '';
  child2.stdout.on('data', (c) => { out2 += c; });
  child2.stderr.on('data', (c) => { out2 += c; });
  try {
    const deadline = Date.now() + 8000;
    let renewed = false;
    while (!renewed && Date.now() < deadline) {
      // The server renews lazily, on a usage request, the way the widget polls.
      try { await fetch(`http://127.0.0.1:${renewPort}/usage.json`); } catch { /* booting */ }
      await new Promise((r) => setTimeout(r, 150));
      try {
        const saved = JSON.parse(fss.readFileSync(pathm.join(root, '.claude', '.credentials.json'), 'utf8'));
        renewed = saved.claudeAiOauth.accessToken === 'fresh-token';
      } catch { /* mid-rename */ }
    }
    assert(renewed, 'renewal never rewrote credentials: ' + out2.slice(-400));
    const saved = JSON.parse(fss.readFileSync(pathm.join(root, '.claude', '.credentials.json'), 'utf8'));
    assert.equal(saved.claudeAiOauth.refreshToken, 'refresh-2', 'a rotated refresh token must be persisted');
    assert.equal(saved.keepMe, 'unrelated top-level field', 'unrelated credential fields must survive the rewrite');
    assert(saved.claudeAiOauth.expiresAt > Date.now() + 6 * 3600000, 'the new expiry stamp must be recorded');
    const cacheDeadline = Date.now() + 8000;
    let cached = false;
    while (!cached && Date.now() < cacheDeadline) {
      // Keep polling, the way the widget does. A single request is not enough:
      // the startup renewal may still be in flight when it lands, and that
      // request correctly reports "offline" rather than sending a dead token.
      try { await fetch(`http://127.0.0.1:${renewPort}/usage.json`); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 150));
      cached = fss.existsSync(pathm.join(root, '.claude', 'usage-cache.json'));
    }
    assert(cached, 'the renewed token was never used to fetch usage: ' + out2.slice(-400));
    assert.equal(usageAuth, 'Bearer fresh-token', 'the usage call must carry the renewed token, not the stale one');
    assert.equal(oauthCalls, 1, 'renewal must happen exactly once, not per poll');
  } finally {
    child2.kill();
    oauthMock.close();
    usageMock.close();
  }
  console.log('token renewal: PASS');
}
{
  // The token endpoint rate-limits too, and answers 429 with no Retry-After
  // (verified against the live endpoint 2026-09-11, while a token 17h dead
  // could not be renewed and the widget showed 17h-old numbers with no error).
  // Treating that 429 as a 5-minute transient re-poked a live window twelve
  // times an hour and kept it alive, and nothing persisted the lockout, so
  // every restart poked it again immediately. A 429 must buy a long, saved,
  // VISIBLE pause.
  const os3 = await import('node:os');
  const pathm3 = await import('node:path');
  const fss3 = await import('node:fs');
  const root = fss3.mkdtempSync(pathm3.join(os3.tmpdir(), 'ccm-429-'));
  fss3.mkdirSync(pathm3.join(root, '.claude'), { recursive: true });
  fss3.writeFileSync(pathm3.join(root, '.claude', '.credentials.json'), JSON.stringify({
    claudeAiOauth: { accessToken: 'dead-token', refreshToken: 'refresh-1', expiresAt: Date.now() - 17 * 3600_000 },
  }));

  let oauthCalls = 0;
  const oauthMock = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      oauthCalls++;
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'rate_limit_error' } }));
    });
  });
  await new Promise((r) => oauthMock.listen(0, '127.0.0.1', r));

  let usageCalls = 0;
  const usageMock = http.createServer((req, res) => {
    usageCalls++;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ limits: [] }));
  });
  await new Promise((r) => usageMock.listen(0, '127.0.0.1', r));

  const env = {
    ...process.env,
    CCMETER_HOME: root,
    CCMETER_USAGE_API: `http://127.0.0.1:${usageMock.address().port}/usage`,
    CCMETER_OAUTH_TOKEN_URL: `http://127.0.0.1:${oauthMock.address().port}/token`,
    CCMETER_CODEX_LIVE: '0',
    CCMETER_GEMINI_LIVE: '0',
  };
  const boot = async (port) => {
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: new URL('.', import.meta.url),
      env: { ...env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.on('data', (c) => { log += c; });
    child.stderr.on('data', (c) => { log += c; });
    const deadline = Date.now() + 8000;
    let body = null;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      try { body = await (await fetch(`http://127.0.0.1:${port}/usage.json`)).json(); break; } catch { /* booting */ }
    }
    return { child, body, log: () => log };
  };

  const portA = await freePort();
  const first = await boot(portA);
  try {
    // Give the renewal ticker room to retry if it is going to.
    await new Promise((r) => setTimeout(r, 4000));
    await fetch(`http://127.0.0.1:${portA}/usage.json`).catch(() => {});
    assert.equal(oauthCalls, 1,
      `a 429 must buy a long pause, not a retry loop; the token endpoint saw ${oauthCalls} calls`);
    assert.equal(usageCalls, 0, 'a token known to be dead must never be sent to the usage endpoint');

    const saved = JSON.parse(fss3.readFileSync(pathm3.join(root, '.claude', '.usage-api-backoff.json'), 'utf8'));
    const waitMin = (Number(saved.renewNextAttemptAt) - Date.now()) / 60_000;
    assert(waitMin > 45 && waitMin <= 61,
      `the renewal lockout must be saved and about an hour long, got ${waitMin.toFixed(1)} min`);

    const body = await (await fetch(`http://127.0.0.1:${portA}/usage.json`)).json();
    const claude = body.sections.find((x) => x.id === 'claude');
    assert.match(String(claude.refresh_error), /rate limited/,
      'the stall must be named, not left as hours-old numbers with no error');
    assert(Number(claude.refresh_blocked_until) > Date.now(),
      'the UI needs the retry time, or the refresh button reads as broken');
  } finally { first.child.kill(); }

  // A restart must inherit the lockout instead of poking the live window again.
  const portB = await freePort();
  const second = await boot(portB);
  try {
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(oauthCalls, 1, 'a restart must inherit the saved renewal lockout, not retry immediately');
  } finally {
    second.child.kill();
    oauthMock.close();
    usageMock.close();
  }
  console.log('token endpoint rate limit: PASS');
}
{
  // The token endpoint masks every failure as 429, including for a refresh
  // token that is provably nonsense, so no status code can tell a throttle
  // from a dead credential. On a machine where Claude Code runs inside the
  // desktop app, ~/.claude/.credentials.json is not maintained by anything,
  // and CC Meter would retry an unrotatable token forever while the strip
  // said "rate-limited, retry HH:MM" and hid the one fix that works.
  // After RENEW_GIVE_UP_MS of failing to renew a spent token, say reconnect.
  const os4 = await import('node:os');
  const pathm4 = await import('node:path');
  const fss4 = await import('node:fs');
  const root = fss4.mkdtempSync(pathm4.join(os4.tmpdir(), 'ccm-giveup-'));
  fss4.mkdirSync(pathm4.join(root, '.claude'), { recursive: true });
  fss4.writeFileSync(pathm4.join(root, '.claude', '.credentials.json'), JSON.stringify({
    claudeAiOauth: { accessToken: 'dead', refreshToken: 'orphaned', expiresAt: Date.now() - 20 * 3600_000 },
  }));
  // Three hours of failed renewals already behind us, and saved, the way a
  // restart would inherit it.
  fss4.writeFileSync(pathm4.join(root, '.claude', '.usage-api-backoff.json'), JSON.stringify({
    renewFailingSince: Date.now() - 3 * 3600_000, renewNextAttemptAt: 0,
  }));

  const oauthMock = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'rate_limit_error' } }));
    });
  });
  await new Promise((r) => oauthMock.listen(0, '127.0.0.1', r));
  const usageMock = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ limits: [] }));
  });
  await new Promise((r) => usageMock.listen(0, '127.0.0.1', r));

  const port = await freePort();
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('.', import.meta.url),
    env: {
      ...process.env,
      CCMETER_HOME: root,
      CCMETER_USAGE_API: `http://127.0.0.1:${usageMock.address().port}/usage`,
      CCMETER_OAUTH_TOKEN_URL: `http://127.0.0.1:${oauthMock.address().port}/token`,
      CCMETER_CODEX_LIVE: '0',
      CCMETER_GEMINI_LIVE: '0',
      PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (c) => { log += c; });
  child.stderr.on('data', (c) => { log += c; });
  try {
    let claude = null;
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const body = await (await fetch(`http://127.0.0.1:${port}/usage.json`)).json();
        claude = body.sections.find((x) => x.id === 'claude');
        if (claude?.auth_required) break;
      } catch { /* booting */ }
    }
    assert(claude?.auth_required === true,
      'after hours of unrenewable failures on a spent token the widget must say reconnect, '
      + 'not hide behind a retry time: ' + JSON.stringify(claude) + log.slice(-300));
    assert.equal(claude.refresh_error, 'auth_required',
      'the reported reason must be the login, not the rate limit');

    // It must still be self-healing: the hourly retry keeps running, so a
    // throttle that does lift recovers without the user doing anything.
    const saved = JSON.parse(fss4.readFileSync(pathm4.join(root, '.claude', '.usage-api-backoff.json'), 'utf8'));
    assert(Number(saved.renewFailingSince) > 0,
      'the give-up clock must stay saved so a restart does not start it over');
  } finally {
    child.kill();
    oauthMock.close();
    usageMock.close();
  }
  console.log('orphaned credentials give-up: PASS');
}
{
  // The refresh host must be derived from ANTHROPIC_BASE_URL, the way the CLI
  // does (`baseURL + "/v1/oauth/token"`), NOT hardcoded. It was hardcoded to
  // platform.claude.com, which answers every refresh with 429 without looking
  // at the credential, so no token this program ever held could be renewed and
  // the login died every night. Verified 2026-09-11: identical request,
  // platform.claude.com -> 429, api.anthropic.com -> 200.
  const os5 = await import('node:os');
  const pathm5 = await import('node:path');
  const fss5 = await import('node:fs');
  const root = fss5.mkdtempSync(pathm5.join(os5.tmpdir(), 'ccm-host-'));
  fss5.mkdirSync(pathm5.join(root, '.claude'), { recursive: true });
  fss5.writeFileSync(pathm5.join(root, '.claude', '.credentials.json'), JSON.stringify({
    claudeAiOauth: { accessToken: 'stale', refreshToken: 'refresh-1', expiresAt: Date.now() - 1000 },
  }));

  let seenPath = null;
  let seenBeta = null;
  const apiMock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url.includes('oauth')) {
        seenPath = req.url;
        seenBeta = req.headers['anthropic-beta'];
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ access_token: 'fresh', refresh_token: 'refresh-2', expires_in: 28800 }));
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ limits: [] }));
    });
  });
  await new Promise((r) => apiMock.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${apiMock.address().port}`;

  const port = await freePort();
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('.', import.meta.url),
    env: {
      ...process.env,
      CCMETER_HOME: root,
      // Deliberately NOT setting CCMETER_OAUTH_TOKEN_URL: that override would
      // hide the very bug this test exists to catch.
      CCMETER_OAUTH_TOKEN_URL: '',
      ANTHROPIC_BASE_URL: base,
      CCMETER_USAGE_API: `${base}/usage`,
      CCMETER_CODEX_LIVE: '0',
      CCMETER_GEMINI_LIVE: '0',
      PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const deadline = Date.now() + 10000;
    while (!seenPath && Date.now() < deadline) {
      try { await fetch(`http://127.0.0.1:${port}/usage.json`); } catch { /* booting */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(seenPath, '/v1/oauth/token',
      'the refresh must go to ANTHROPIC_BASE_URL + /v1/oauth/token, not a hardcoded host');
    assert.equal(seenBeta, 'oauth-2025-04-20',
      'the refresh must carry the anthropic-beta header the CLI sends');
    const saved = JSON.parse(fss5.readFileSync(pathm5.join(root, '.claude', '.credentials.json'), 'utf8'));
    assert.equal(saved.claudeAiOauth.refreshToken, 'refresh-2',
      'the rotated refresh token must be persisted, or the next renewal uses a spent one');
  } finally {
    child.kill();
    apiMock.close();
  }
  console.log('refresh host derivation: PASS');
}
{
  // A board reboot wipes its snapshot, and with no Wi-Fi configured it then
  // shows the setup screen. Its hello is the only announcement of that, and the
  // payload content has not changed, so change detection would suppress the
  // resend until the heartbeat. The panel must be refilled on hello.
  const writes = [];
  const controller = new HardwareDisplayController({
    bridgePath: 'unused-in-unit-test',
    loadUsage: async () => ({ sections: [{ id: 'claude', limits: [{ label: 'Weekly', percent: 5 }] }] }),
  });
  controller.child = { stdin: { writable: true, write: (line) => writes.push(line) } };

  await controller.sendUsage(false);
  assert.equal(writes.length, 1, 'first payload written');
  await controller.sendUsage(false);
  assert.equal(writes.length, 1, 'unchanged content is not rewritten');

  controller.consumeStdout('{"type":"hello","firmware":"1.1.0"}' + NEWLINE);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(writes.length, 2, 'a hello must refill the panel even though the content is unchanged');
  controller.stop();
}
{
  // The panel focus timer has no speaker: its serial events must reach the
  // host sound player, and nothing else from that line may get through.
  assert.deepEqual(focusEventFromMessage({ type: 'focus', event: 'start', phase: 'focus', remaining_s: 1500 }),
    { event: 'start', phase: 'focus', second: null });
  assert.deepEqual(focusEventFromMessage({ type: 'focus', event: 'tick', phase: 'short', second: 3 }),
    { event: 'tick', phase: 'short', second: 3 });
  assert.equal(focusEventFromMessage({ type: 'focus', event: 'tick', second: 11 }), null, 'countdown is 10..1 only');
  assert.equal(focusEventFromMessage({ type: 'focus', event: 'alert(1)' }), null, 'unknown events are dropped');
  assert.equal(focusEventFromMessage({ type: 'focus', event: 'done', phase: '<x>' }).phase, 'focus');

  const heard = [];
  const writes = [];
  const controller = new HardwareDisplayController({
    bridgePath: 'unused-in-unit-test',
    loadUsage: async () => ({ sections: [] }),
    onFocusEvent: (event) => heard.push(event),
  });
  controller.child = { stdin: { writable: true, write: (line) => writes.push(line) } };
  controller.consumeStdout('{"type":"focus","event":"done","phase":"focus","remaining_s":0}' + NEWLINE +
    '{"type":"focus","event":"bogus"}' + NEWLINE);
  assert.deepEqual(heard, [{ event: 'done', phase: 'focus', second: null }]);
  assert.equal(writes.length, 0, 'a focus event is not a refresh request');
  controller.stop();
}
{
  // Writes that are never answered mean the link is deaf: unplugged,
  // re-enumerated, or a bridge holding a port that no longer reaches the board.
  // Writing into the void forever leaves the panel frozen, so rebuild the link.
  const controller = new HardwareDisplayController({
    bridgePath: 'unused-in-unit-test',
    loadUsage: async () => ({ n: Math.random() }),
  });
  let killed = false;
  controller.child = { stdin: { writable: true, write: () => {} }, kill: () => { killed = true; } };
  await controller.sendUsage(false);
  assert.equal(killed, false, 'a healthy link must not be torn down');
  controller.lastAckAt = Date.now() - 200_000; // no answer for over two minutes
  await controller.sendUsage(false);
  assert.equal(killed, true, 'an unanswered link must be rebuilt');
  controller.stop();
}
const mainSource = await fs.readFile(new URL('./main.mjs', import.meta.url), 'utf8');
// Autostart must never register from a dev run. An unpackaged execPath is
// electron.exe, so dropping this guard would add a Run entry that launches bare
// Electron at every login, with no tray icon left to untick it from.
assert.match(mainSource, /function startsWithWindows\(\)\s*\{\s*\n\s*if \(!app\.isPackaged\) return false;/,
  'startsWithWindows must refuse to report autostart for an unpackaged run');
assert.match(mainSource, /label: 'Start with Windows'[\s\S]{0,120}enabled: app\.isPackaged/,
  'the Start with Windows item must be disabled in a dev run');
// The checkbox reads the OS, never a persisted copy: the user can also remove
// the entry from Task Manager, and a cached "on" would then be a lie.
assert.match(mainSource, /checked: startsWithWindows\(\)/,
  'the autostart checkbox must read its state from the OS');
assert.doesNotMatch(mainSource, /persist\(\{[^}]*openAtLogin/,
  'autostart state must not be mirrored into the persisted settings file');
// The state is read from the registry, NOT from app.getLoginItemSettings():
// that API compares the stored command against its own process.execPath and
// ignores the path option on read, so it reports false for an entry it wrote
// itself (measured 2026-11-02). Writing through the API is still correct.
assert.match(mainSource, /function startsWithWindows\(\)[\s\S]{0,400}execFileSync\('reg'/,
  'autostart state must be read from the registry, not getLoginItemSettings');
assert.doesNotMatch(mainSource, /startsWithWindows\(\)\s*\{[\s\S]{0,300}getLoginItemSettings/,
  'getLoginItemSettings must not be used to READ autostart state');
// The registry value name and build.productName must agree, or autostart works
// while the checkbox shows unticked and Task Manager lists a different app.
{
  const pkg = JSON.parse(await fs.readFile(new URL('./package.json', import.meta.url), 'utf8'));
  const declared = mainSource.match(/const AUTOSTART_NAME = '([^']+)'/)?.[1];
  assert.equal(declared, pkg.build.productName,
    'AUTOSTART_NAME must equal build.productName');
}
// A stale entry pointing at an old install path is not this build starting up.
assert.match(mainSource, /includes\(process\.execPath\.toLowerCase\(\)\)/,
  'the registry value must be matched against the running executable path');
console.log('autostart guards: PASS');

const serverSource = await fs.readFile(new URL('./server.mjs', import.meta.url), 'utf8');
// A window whose reset time has passed is dropped rather than shown with the
// previous window's percentage. It must not trigger the former two-minute
// retry loop while waiting for Anthropic to publish the replacement window.
assert.match(serverSource, /cacheHasExpiredWindow\(\) \? EXPIRED_WINDOW_REFRESH_MS : REFRESH_TTL_MS/,
  'an expired window must still pass through the provider cadence gate');
assert.match(serverSource, /EXPIRED_WINDOW_REFRESH_MS = REFRESH_TTL_MS/,
  'an expired window must not shorten the 15-minute provider cadence');
assert.match(serverSource, /REFRESH_TTL_MS = 900_000/,
  'automatic Claude usage requests must be limited to one every 15 minutes');
assert.match(serverSource, /MANUAL_REFRESH_COOLDOWN_MS = 300_000/,
  'repeated manual refresh taps must keep a five-minute safety cooldown');
assert.match(serverSource, /BACKOFF_FILE = path\.join\(HOME, '\.claude', '\.usage-api-backoff\.json'\)/,
  'CC Meter must use the shared Claude usage provider backoff');
assert.match(serverSource, /LEGACY_BACKOFF_FILE = path\.join\(HOME, '\.claude', '\.ccmeter-refresh\.json'\)/,
  'existing CC Meter lockouts must be migrated during the host update');
assert.match(serverSource, /lastAttemptAt: lastRefreshAttemptAt/,
  'the manual cooldown must survive an app restart');
// The session-log fallback is derived from older Codex formats and can describe
// windows the current plan no longer has: a Pro account reports a single weekly
// window, while old logs still carry a 5-hour one. The widget re-polls every ten
// seconds and corrects itself, but the panel is fed once on connect and then
// every thirty seconds, so a wrong row sticks on the glass. It must wait for live data.
assert.match(serverSource, /source: 'pending'/,
  'a cold Codex cache must report no windows rather than log-derived ones the plan may not have');
assert.doesNotMatch(serverSource, /payload\(manual, true\)/,
  'the panel must not block on a cold Codex query: it delayed the first panel update by 23 seconds');
assert.match(serverSource, /Promise\.all\(\[\s*refreshClaudeUsage\(true\),\s*codexSection\(true\),/,
  'a manual refresh must update Claude and Codex in parallel so the LCD does not time out');
assert.match(serverSource, /manual_refresh: manualRefresh/,
  'a manual refresh response must explain whether it updated or was safely refused');
// An access token past its own expiry stamp cannot succeed, yet the endpoint
// answers it 429 (the edge rate-limiter speaks before auth does). Sending it
// spent a rate-limited call and told the user "rate-limited, retry HH:MM" for
// 14 hours when the truth was "login expired". The expiry check must run
// BEFORE any network call, and the strip must name the auth state first.
assert.match(serverSource, /tokenExpiresAt && tokenExpiresAt <= Date\.now\(\) \+ RENEW_MARGIN_MS/,
  'a token near expiry must be renewed before any usage call is attempted');
assert.match(serverSource, /renewal\.state === 'renewed'/,
  'a successful renewal must be used immediately instead of reporting login expired');
assert.match(serverSource, /renewal\.state === 'invalid'[\s\S]{0,220}markAuthRequired\(\);/,
  'only a rejected refresh token may report an expired login');
assert.match(serverSource, /return 'offline';/,
  'an unreachable token endpoint must report offline, never an expired login');
assert.match(serverSource, /setInterval\(\(\) => \{ maybeRenewToken\(\)[\s\S]{0,20}\}, RENEW_MIN_INTERVAL_MS\)/,
  'renewal must run on its own ticker, not behind the usage refresh gates');
assert.doesNotMatch(serverSource, /RENEW_RETRY_MS/,
  'the flat 20-minute retry must be gone: it kept a resumed laptop offline for 20 minutes');
const widgetSource = await fs.readFile(new URL('./public/index.html', import.meta.url), 'utf8');
assert.match(widgetSource, /claudeAuthRequired\(\)[\s\S]{0,200}login expired[\s\S]{0,400}else if \(blocked\)/,
  'the strip must name an expired login, and prefer it over the rate-limit notice');
const bridgeSource = await fs.readFile(new URL('./scripts/hardware-display-bridge.ps1', import.meta.url), 'utf8');
assert.match(bridgeSource, /WriteChunkSize = 16/, 'USB bridge must pace serial writes in small chunks');
assert.match(bridgeSource, /Thread\.Sleep\(WritePauseMs\)/, 'USB bridge must pause between serial chunks');
const firmwareMainSource = await fs.readFile(new URL('./firmware/esp32-4848s040/src/main.cpp', import.meta.url), 'utf8');
assert.match(firmwareMainSource, /Serial\.setRxBufferSize\(kSerialRxBufferBytes\)/,
  'firmware must enlarge its UART receive buffer before starting serial');
assert.match(firmwareMainSource, /x >= kUiRefreshTouchLeft && x < kUiRefreshTouchRight/,
  'refresh touch handling must use the same shared geometry as the drawn icon');
assert.match(firmwareMainSource, /x >= kUiSettingsTouchLeft && x <= kUiSettingsTouchRight[\s\S]*configPortal\.begin/,
  'the top-right settings target must open the optional Wi-Fi setup portal');
assert.match(firmwareMainSource, /if \(configPortal\.active\(\)\) \{\s*configPortal\.stop\(\);\s*if \(deviceConfig\.configured\(\)\) beginWifi\(\);/,
  'a second settings tap must close setup even when optional Wi-Fi was never configured');
assert.doesNotMatch(firmwareMainSource, /if \(configPortal\.active\(\)\) configPortal\.stop\(\);\s*applyUsageSnapshot\(nextSnapshot, true\);/,
  'routine USB payloads must not close setup and partially paint meter rows over it');
assert.match(firmwareMainSource, /serialRefreshPending = true;[\s\S]*refreshDynamicNow\(\)/,
  'a serial refresh tap must display immediate feedback while waiting for the host');
assert.match(firmwareMainSource, /else if \(completedSerialRefresh \|\| refreshOutcomeChanged\) requestDynamicRender\(\);/,
  'refresh feedback must clear even when the returned percentages are unchanged');
assert.match(firmwareMainSource, /serviceSerialRefreshTimeout\(\);/,
  'refresh feedback must clear if the host never answers');
assert.match(firmwareMainSource, /if \(due\(nextRenderAt, millis\(\)\)\) refreshDynamicNow\(\);/,
  'the one-minute timer must use the partial dynamic repaint path');
assert.match(firmwareMainSource, /if \(fullRenderPending\) \{\s*drawNow\(\);/,
  'structural changes must still request a complete render');
assert.match(firmwareMainSource, /if \(layoutChanged \|\| currentUiState\(\) != previousUiState\) requestFullRender\(\);\s*else if \(visibleDataChanged\) requestSnapshotRender\(\);/,
  'ordinary usage changes must use partial rendering when the card layout is unchanged');
const firmwareUiSource = await fs.readFile(new URL('./firmware/esp32-4848s040/src/ui.cpp', import.meta.url), 'utf8');
const firmwareUiHeaderSource = await fs.readFile(new URL('./firmware/esp32-4848s040/src/ui.h', import.meta.url), 'utf8');
const touchBottom = Number(/kUiHeaderTouchBottom = (\d+)/.exec(firmwareUiHeaderSource)?.[1]);
const touchLeft = Number(/kUiRefreshTouchLeft = (\d+)/.exec(firmwareUiHeaderSource)?.[1]);
assert.ok(touchBottom >= 60 && touchLeft <= 370,
  'the physical refresh target must be substantially larger than its visible glyph');
assert.match(firmwareUiSource, /drawRefreshIcon\(kUiRefreshIconCenterX/,
  'refresh rendering must use the shared touch-aligned icon position');
assert.match(firmwareUiSource, /drawAppLogo\(17, 15\);[\s\S]*drawFontText\(49, 16, "CC Meter"/,
  'the LCD header must show the app logo before the padded CC Meter title');
assert.match(firmwareUiSource, /millis\(\) \/ kUiRefreshAnimationFrameMs[\s\S]*phaseDegrees[\s\S]*fillArc\([^;]+phaseDegrees[\s\S]*fillRotatedTriangle/,
  'the active LCD refresh arrows must rotate as one glyph');
assert.doesNotMatch(firmwareUiSource, /kOrbit[XY]|fillCircle\(centerX \+ kOrbit/,
  'the active LCD refresh icon must not use a separate orbiting dot');
assert.match(firmwareUiSource, /void drawSettingsIcon[\s\S]*fillCircle\(centerX, centerY, 3, kBackground\);/,
  'the settings control must use a hollow-centred cog rather than a sun-like dot');
assert.match(firmwareUiSource, /case RefreshOutcome::Updated: return "OK";[\s\S]*case RefreshOutcome::Cooldown: return "WAIT";[\s\S]*case RefreshOutcome::Blocked: return "RATE";/,
  'the LCD must show a compact truthful result after every refresh tap');
assert.match(firmwareUiHeaderSource, /kUiRefreshAnimationFrameMs = 100;/,
  'the LCD refresh animation must use the preview-matched frame interval');
assert.match(firmwareMainSource, /nextRefreshAnimationAt = millis\(\) \+ kUiRefreshAnimationFrameMs;[\s\S]*serviceRefreshAnimation\(\);/,
  'refresh animation frames must be scheduled while the host request is pending');
assert.match(firmwareMainSource, /void serviceRefreshAnimation\(\)[\s\S]*uiRefreshHeader/,
  'refresh animation must publish only the LCD header region');
const headerLabelBlock = /const char\* headerStateLabel\(UiState state\) \{([\s\S]*?)\n\}/.exec(firmwareUiSource)?.[1];
assert.ok(headerLabelBlock, 'firmware must define compact labels specifically for the LCD header');
const headerLabels = [...headerLabelBlock.matchAll(/return "([A-Z.]*)";/g)].map((match) => match[1]);
assert.ok(headerLabels.length >= 9 && headerLabels.every((label) => label.length <= 4),
  'every LCD header status must fit within the four-character status slot');
assert.match(firmwareUiSource, /kHeaderStatusMaxWidth = 24;/,
  'firmware must enforce the fixed-width LCD header status slot');
assert.match(firmwareUiSource, /smoothTextWidth\(kSmoothFont11, rawStatus\) <= kHeaderStatusMaxWidth[\s\S]*\? rawStatus[\s\S]*: "ERR";/,
  'an oversized future LCD header label must fall back before it can overlap freshness');
assert.match(await fs.readFile(new URL('./firmware/esp32-4848s040/src/display.cpp', import.meta.url), 'utf8'), /gfx->flush\(\);/,
  'firmware must publish the LCD framebuffer only after composing a complete frame');
assert.match(firmwareUiSource, /void refreshLimitTime[\s\S]*displayFlushRect\(/,
  'minute-driven LCD changes must flush only the small regions that changed');
assert.match(firmwareUiSource, /void refreshLimitRow[\s\S]*drawLimitBar[\s\S]*displayFlushRect\(/,
  'partial snapshot updates must redraw usage bars without publishing the full screen');
assert.match(firmwareUiSource, /void uiRefreshSnapshot[\s\S]*refreshUiRegions\([^;]+true\);/,
  'new usage values must use the row-level snapshot repaint path');
const firmwareDisplaySource = await fs.readFile(new URL('./firmware/esp32-4848s040/src/display.cpp', import.meta.url), 'utf8');
assert.match(firmwareDisplaySource, /false \/\* auto_flush \*\//,
  'firmware RGB drawing must be batched to prevent periodic full-screen flashes');
assert.match(firmwareDisplaySource, /void displayFlushRect[\s\S]*Cache_WriteBack_Addr/,
  'partial LCD updates must write back only cache-aligned changed rows');
assert.match(firmwareDisplaySource,
  /x = static_cast<int16_t>\(map\(touch\.points\[0\]\.x, 480, 0, 0, gfx->width\(\) - 1\)\);/,
  'physical LCD left and right must map to visual left and right');
assert.match(firmwareDisplaySource,
  /y = static_cast<int16_t>\(map\(touch\.points\[0\]\.y, 480, 0, 0, gfx->height\(\) - 1\)\);/,
  'physical LCD top and bottom must map to visual top and bottom');
const firmwareModelHeaderSource = await fs.readFile(new URL('./firmware/esp32-4848s040/src/usage_model_core.h', import.meta.url), 'utf8');
assert.match(firmwareModelHeaderSource, /kMaxSections = 3;/,
  'firmware usage model must accept three provider sections (Claude, Codex, Gemini)');
assert.match(firmwareUiSource, /strcmp\(section\.id, "gemini"\) == 0\) return "GEMINI";/,
  'firmware must render the Gemini card title as GEMINI');
assert.match(firmwareUiSource, /MeterLayout compactThreeCardLayout/,
  'firmware must provide a three-card layout tier when Gemini data is active');
console.log('hardware display protocol: PASS');

// v1.0.6 shipped a package whose asar was missing updater.mjs, because
// build.files is a whitelist and the new module was never added to it. The app
// crashed on launch with ERR_MODULE_NOT_FOUND, and only in the packaged build,
// so every dev run looked fine. Walk main.mjs's local imports and assert each
// one would actually be packaged.
{
  const pkg = JSON.parse(await fs.readFile(new URL('./package.json', import.meta.url), 'utf8'));
  const patterns = pkg.build.files.filter((p) => !p.startsWith('!'));
  const packaged = (file) => patterns.some((p) => {
    if (p === file) return true;
    const m = /^\*(\.[a-z]+)$/.exec(p); // "*.mjs" style top-level glob
    return Boolean(m) && file.endsWith(m[1]) && !file.includes('/');
  });

  const seen = new Set();
  const queue = ['main.mjs'];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const src = await fs.readFile(new URL('./' + file, import.meta.url), 'utf8');
    for (const m of src.matchAll(/^import[^'"]*['"](\.[^'"]+)['"]/gm)) {
      const dep = m[1].replace(/^\.\//, '');
      assert.ok(packaged(dep), `${dep} is imported by ${file} but build.files would not package it`);
      queue.push(dep);
    }
  }
  assert.ok(seen.has('updater.mjs'), 'expected updater.mjs in the import graph');
  const bridge = pkg.build.extraResources?.find((item) => item.to === 'hardware-display-bridge.ps1');
  assert.equal(bridge?.from, 'scripts/hardware-display-bridge.ps1', 'USB bridge must be copied outside app.asar');
  console.log(`packaged imports (${seen.size} modules): PASS`);
}

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccmeter-clean-install-'));
const claude = path.join(root, '.claude');
const codex = path.join(root, '.codex', 'sessions', 'fixture');
await fs.mkdir(codex, { recursive: true });
await fs.mkdir(claude, { recursive: true });
const now = Date.now();
const credentials = path.join(claude, '.credentials.json');
await fs.writeFile(credentials, JSON.stringify({
  claudeAiOauth: { accessToken: 'expired-test-token' },
}));
await fs.writeFile(path.join(claude, 'usage-cache.json'), JSON.stringify({
  limits: [
    { kind: 'session', percent: 12, resets_at: new Date(now + 3600000).toISOString(), severity: 'normal', is_active: true },
    // Already reset. Its percent belongs to the previous window and pace would
    // divide by a negative remaining time, so it must never reach the UI.
    { kind: 'weekly_all', percent: 91, resets_at: new Date(now - 3600000).toISOString(), severity: 'normal', is_active: false },
  ],
}));
const staleAt = now - 98 * 3600000;
await fs.writeFile(path.join(codex, 'session.jsonl'), JSON.stringify({
  timestamp: new Date(staleAt).toISOString(),
  payload: { rate_limits: {
    primary: { used_percent: 35, window_minutes: 300, resets_at: Math.floor((staleAt + 5 * 3600000) / 1000) },
    secondary: { used_percent: 97, window_minutes: 10080, resets_at: Math.floor((now - 24 * 3600000) / 1000) },
  } },
}) + '\n');
const liveCodexReset = Math.floor((now + 7 * 86400000) / 1000);
const fakeCodex = path.join(root, 'fake-codex.mjs');
await fs.writeFile(fakeCodex, `
import readline from 'node:readline';
const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id === 1) {
    console.log(JSON.stringify({ id: 1, result: {} }));
  } else if (message.id === 2 && message.method === 'account/rateLimits/read') {
    console.log(JSON.stringify({ id: 2, result: {
      rateLimits: {
        limitId: 'codex', limitName: null, planType: 'pro',
        primary: { usedPercent: 6, windowDurationMins: 10080, resetsAt: ${liveCodexReset} },
        secondary: null,
      },
      rateLimitsByLimitId: {},
    } }));
  }
});
`);
// Ports come from the OS, not from Math.random over a fixed range: a random
// pick landed on a port something else was already listening on and failed the
// whole suite with EADDRINUSE. Binding to port 0 asks the kernel for a port
// that is actually free right now.
async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const assigned = probe.address().port;
      probe.close(() => resolve(assigned));
    });
  });
}
const port = await freePort();
const mockPort = await freePort();
const panelPort = await freePort();
const panelToken = 'test-panel-token-0123456789';
let mockAuthorized = false;
let mockRequests = 0;
const mockUsageApi = http.createServer((_req, res) => {
  mockRequests++;
  if (!mockAuthorized) {
    res.setHeader('Content-Type', 'text/plain');
    res.writeHead(401);
    res.end('unauthorized');
    return;
  }
  res.setHeader('Content-Type', 'application/json');
  res.writeHead(200);
  res.end(JSON.stringify({
    limits: [{
      kind: 'session', percent: 34,
      resets_at: new Date(now + 3600000).toISOString(),
      severity: 'normal', is_active: true,
    }],
  }));
});
await new Promise((resolve) => mockUsageApi.listen(mockPort, '127.0.0.1', resolve));

// An update from host 1.1.7 must not forget a provider lockout that is still
// stored under the old CC Meter-only filename. Import it into the shared state
// before any request can reach Anthropic.
{
  const migrationRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ccmeter-backoff-migration-'));
  const migrationClaude = path.join(migrationRoot, '.claude');
  await fs.mkdir(migrationClaude, { recursive: true });
  await fs.writeFile(path.join(migrationClaude, '.credentials.json'), JSON.stringify({
    claudeAiOauth: { accessToken: 'migration-test-token' },
  }));
  await fs.writeFile(path.join(migrationClaude, 'usage-cache.json'), JSON.stringify({ limits: [] }));
  const legacyRetryAt = Date.now() + 60_000;
  await fs.writeFile(path.join(migrationClaude, '.ccmeter-refresh.json'), JSON.stringify({
    nextAllowedAt: legacyRetryAt,
    failures: 1,
    error: 'api 429 (retrying in 1m)',
  }));
  const migrationPort = await freePort();
  const migrationChild = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('.', import.meta.url),
    env: {
      ...process.env,
      CCMETER_HOME: migrationRoot,
      CCMETER_USAGE_API: `http://127.0.0.1:${mockPort}/usage`,
      CCMETER_CODEX_LIVE: '0',
      CCMETER_GEMINI_LIVE: '0',
      PORT: String(migrationPort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let migrationOutput = '';
  migrationChild.stdout.on('data', (chunk) => { migrationOutput += chunk; });
  migrationChild.stderr.on('data', (chunk) => { migrationOutput += chunk; });
  try {
    let migrationResponse;
    const migrationDeadline = Date.now() + 5000;
    while (!migrationResponse && Date.now() < migrationDeadline) {
      try {
        migrationResponse = await fetch(`http://127.0.0.1:${migrationPort}/usage.json?refresh=1`);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert(migrationResponse, `migration server did not start: ${migrationOutput}`);
    const migrationPayload = await migrationResponse.json();
    assert.equal(migrationPayload.manual_refresh.status, 'blocked');
    assert.equal(migrationPayload.manual_refresh.retry_at, legacyRetryAt);
    assert.equal(mockRequests, 0, 'a migrated provider lockout must prevent an external request');
    const sharedState = JSON.parse(await fs.readFile(
      path.join(migrationClaude, '.usage-api-backoff.json'), 'utf8'));
    assert.equal(sharedState.nextAllowedAt, legacyRetryAt,
      'the legacy release time must be copied to the shared backoff file');
  } finally {
    if (migrationChild.exitCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        migrationChild.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        migrationChild.kill();
      });
    }
    await fs.rm(migrationRoot, { recursive: true, force: true });
  }
}

const child = spawn(process.execPath, ['server.mjs'], {
  cwd: new URL('.', import.meta.url),
  env: {
    ...process.env,
    CCMETER_HOME: root,
    CCMETER_USAGE_API: `http://127.0.0.1:${mockPort}/usage`,
    CCMETER_CODEX_COMMAND: process.execPath,
    CCMETER_CODEX_COMMAND_ARGS: JSON.stringify([fakeCodex]),
    CCMETER_GEMINI_LIVE: '0',
    CCMETER_PANEL_PORT: String(panelPort),
    CCMETER_PANEL_TOKEN: panelToken,
    PORT: String(port),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let fallbackChild = null;
let output = '';
child.stdout.on('data', (chunk) => { output += chunk; });
child.stderr.on('data', (chunk) => { output += chunk; });
try {
  const deadline = Date.now() + 5000;
  let response;
  while (!response && Date.now() < deadline) {
    try { response = await fetch(`http://127.0.0.1:${port}/usage.json`); }
    catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
  assert(response, `server did not start: ${output}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  const body = await response.json();
  const claudeSection = body.sections.find((section) => section.id === 'claude');
  const codexSection = body.sections.find((section) => section.id === 'codex');
  assert.equal(claudeSection.installed, true);
  assert.equal(claudeSection.limits[0].percent, 12);
  assert.equal(claudeSection.limits.length, 1, 'an already-reset Claude window must be dropped, not shown with stale numbers');
  assert.equal(codexSection.installed, true);

  let panelUnauthorized;
  const panelDeadline = Date.now() + 5000;
  while (!panelUnauthorized && Date.now() < panelDeadline) {
    try { panelUnauthorized = await fetch(`http://127.0.0.1:${panelPort}/panel/v1/usage`); }
    catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
  assert(panelUnauthorized, 'hardware display endpoint did not start');
  assert.equal(panelUnauthorized.status, 401);
  const wrongPanelKey = await fetch(`http://127.0.0.1:${panelPort}/panel/v1/usage`, {
    headers: { Authorization: 'Bearer definitely-the-wrong-key' },
  });
  assert.equal(wrongPanelKey.status, 401);
  const unicodePanelKey = await fetch(`http://127.0.0.1:${panelPort}/panel/v1/usage`, {
    headers: { Authorization: `Bearer ${'é'.repeat(panelToken.length)}` },
  });
  assert.equal(unicodePanelKey.status, 401, 'equal character counts with different byte lengths must not throw');
  const panelResponse = await fetch(`http://127.0.0.1:${panelPort}/panel/v1/usage`, {
    headers: { Authorization: `Bearer ${panelToken}` },
  });
  assert.equal(panelResponse.status, 200);
  assert.equal(panelResponse.headers.get('access-control-allow-origin'), null);
  const panelBody = await panelResponse.json();
  assert.equal(panelBody.schema, 1);
  assert.equal(typeof panelBody.server_time_ms, 'number');
  assert.equal(typeof panelBody.sections[0].limits[0].resets_at_ms, 'number');
  assert.equal(typeof panelBody.sections[0].limits[0].reset_label, 'string');
  assert.match(panelBody.sections[0].limits[0].reset_label,
    /^(?:TODAY|SUN|MON|TUE|WED|THU|FRI|SAT) \d{2}:\d{2}$/,
    'LCD reset target must use the approved compact day and time format');
  const panelRoot = await fetch(`http://127.0.0.1:${panelPort}/`, {
    headers: { Authorization: `Bearer ${panelToken}` },
  });
  assert.equal(panelRoot.status, 404, 'the LAN listener must expose only the hardware usage endpoint');
  // The first poll must NOT wait for the live Codex query: a cold app-server
  // spawn took long enough that the whole widget, Claude included, sat blank
  // until it answered. So the opening response may legitimately come from the
  // session logs. The live numbers must then arrive on a following poll.
  let liveCodex = codexSection.source === 'live' ? codexSection : null;
  const liveDeadline = Date.now() + 5000;
  while (!liveCodex && Date.now() < liveDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const next = await (await fetch(`http://127.0.0.1:${port}/usage.json`)).json();
    const section = next.sections.find((s) => s.id === 'codex');
    if (section.source === 'live') liveCodex = section;
  }
  assert(liveCodex, 'live Codex snapshot never replaced the session-log fallback');
  assert.deepEqual(liveCodex.limits.map((limit) => limit.percent), [6]);
  assert.deepEqual(liveCodex.limits.map((limit) => limit.window_hours), [168]);
  assert.equal(liveCodex.limits[0].resets_at, new Date(liveCodexReset * 1000).toISOString());
  const manual = await fetch(`http://127.0.0.1:${port}/usage.json?refresh=1`);
  assert.equal(manual.status, 200);
  const manualPayload = await manual.json();
  const expired = manualPayload.sections.find((section) => section.id === 'claude');
  assert.equal(manualPayload.manual_refresh.status, 'auth');
  assert.equal(expired.limits[0].percent, 12);
  assert.equal(expired.auth_required, true);
  assert.equal(mockRequests, 1);

  await fetch(`http://127.0.0.1:${port}/usage.json?refresh=1`);
  assert.equal(mockRequests, 1, 'auth state must not retry an unchanged expired token');

  await fs.writeFile(path.join(claude, 'usage-cache.json'), '{broken');
  const brokenCacheChangedAt = new Date(Date.now() + 1000);
  await fs.utimes(path.join(claude, 'usage-cache.json'), brokenCacheChangedAt, brokenCacheChangedAt);
  const brokenCacheResponse = await fetch(`http://127.0.0.1:${port}/usage.json`);
  const brokenCache = (await brokenCacheResponse.json()).sections
    .find((section) => section.id === 'claude');
  assert.equal(brokenCache.auth_required, true);
  assert.equal(mockRequests, 1, 'a corrupt cache must not clear auth state');

  await fs.writeFile(path.join(claude, 'usage-cache.json'), JSON.stringify({
    limits: [{
      kind: 'session', percent: 18,
      resets_at: new Date(now + 3600000).toISOString(),
      severity: 'normal', is_active: true,
    }],
  }));
  const cacheChangedAt = new Date(Date.now() + 2000);
  await fs.utimes(path.join(claude, 'usage-cache.json'), cacheChangedAt, cacheChangedAt);
  const externalRecoveryResponse = await fetch(`http://127.0.0.1:${port}/usage.json`);
  const externalRecovery = (await externalRecoveryResponse.json()).sections
    .find((section) => section.id === 'claude');
  assert.equal(externalRecovery.auth_required, false);
  assert.equal(externalRecovery.limits[0].percent, 18);
  assert.equal(mockRequests, 1, 'a fresh external cache must clear auth without another API call');

  const secondFailureResponse = await fetch(`http://127.0.0.1:${port}/usage.json?refresh=1`);
  const secondFailure = (await secondFailureResponse.json()).sections
    .find((section) => section.id === 'claude');
  assert.equal(secondFailure.auth_required, true);
  assert.equal(mockRequests, 2);

  mockAuthorized = true;
  await fs.writeFile(credentials, JSON.stringify({
    claudeAiOauth: { accessToken: 'renewed-test-token' },
  }));
  const changedAt = new Date(Date.now() + 3000);
  await fs.utimes(credentials, changedAt, changedAt);
  const recoveredResponse = await fetch(`http://127.0.0.1:${port}/usage.json?refresh=1`);
  const recoveredPayload = await recoveredResponse.json();
  const recovered = recoveredPayload.sections.find((section) => section.id === 'claude');
  assert.equal(recovered.auth_required, false);
  assert.equal(recovered.limits[0].percent, 34);
  assert.equal(recoveredPayload.manual_refresh.status, 'updated');
  assert.equal(mockRequests, 3);
  const cooldownResponse = await fetch(`http://127.0.0.1:${port}/usage.json?refresh=1`);
  const cooldownPayload = await cooldownResponse.json();
  assert.equal(cooldownPayload.manual_refresh.status, 'cooldown');
  assert.ok(cooldownPayload.manual_refresh.retry_at > Date.now());
  assert.equal(mockRequests, 3, 'successful manual refreshes must keep the click cooldown');

  // Asking the OS, like the other three ports: the old port + 2000 guess
  // landed on busy ports and failed the suite with a server that never bound.
  const fallbackPort = await freePort();
  fallbackChild = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('.', import.meta.url),
    env: {
      ...process.env,
      CCMETER_HOME: root,
      CCMETER_USAGE_API: `http://127.0.0.1:${mockPort}/usage`,
      CCMETER_CODEX_LIVE: '0',
      CCMETER_GEMINI_LIVE: '0',
      PORT: String(fallbackPort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let fallbackResponse;
  const fallbackDeadline = Date.now() + 5000;
  while (!fallbackResponse && Date.now() < fallbackDeadline) {
    try { fallbackResponse = await fetch(`http://127.0.0.1:${fallbackPort}/usage.json`); }
    catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
  assert(fallbackResponse, 'fallback server did not start');
  const fallbackCodex = (await fallbackResponse.json()).sections
    .find((section) => section.id === 'codex');
  assert.equal(fallbackCodex.source, 'session-log');
  assert.deepEqual(fallbackCodex.limits, []);
  assert.equal(fallbackCodex.error, 'no current rate_limits in recent sessions');
  console.log('clean-install fixture: PASS');
} finally {
  child.kill();
  fallbackChild?.kill();
  await new Promise((resolve) => mockUsageApi.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
}

{
  const { FocusLog, isFinishedFocusBlock, addBlock } = await import('./focus-log.mjs');
  assert.equal(isFinishedFocusBlock({ event: 'done', phase: 'short' }), true, 'a finished block reports the break phase');
  assert.equal(isFinishedFocusBlock({ event: 'done', phase: 'long' }), true);
  assert.equal(isFinishedFocusBlock({ event: 'done', phase: 'focus' }), false, 'a finished break is not a block');
  assert.equal(isFinishedFocusBlock({ event: 'skip', phase: 'short' }), false, 'a skipped block earns nothing');
  const first = addBlock([], Date.parse('2026-11-11T10:25:00Z'), 'a');
  assert.equal(first.added.startedAt, '2026-11-11T10:00:00.000Z');
  assert.equal(addBlock(first.blocks, Date.parse('2026-11-11T10:25:30Z'), 'b').added, null, 'a repeated done is one block');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccmeter-focus-'));
  try {
    const calls = [];
    let up = false;
    const log = new FocusLog({ dir, now: () => Date.parse('2026-11-11T10:25:00Z'),
      fetchImpl: async (url, init) => { calls.push({ url, init }); return { ok: up }; } });
    assert.equal(log.record({ event: 'done', phase: 'short' }).seconds, 1500);
    await log.flush();
    assert.equal(calls.length, 0, 'nothing is sent without a webhook');
    await fs.writeFile(path.join(dir, 'focus-webhook.json'), JSON.stringify({ url: 'https://hook.example/x', headers: { 'X-API-Key': 'k', 'bad key': 'v' } }));
    await log.flush();
    assert.equal(calls.length, 1);
    assert.equal(log.read()[0].sent, false, 'a failed send stays queued');
    up = true;
    await log.flush();
    assert.equal(log.read()[0].sent, true);
    const sentBody = JSON.parse(calls[1].init.body);
    assert.equal(sentBody.type, 'focus-block');
    assert.equal(calls[1].init.headers['X-API-Key'], 'k');
    assert.equal(calls[1].init.headers['bad key'], undefined);
    await log.flush();
    assert.equal(calls.length, 2, 'a sent block is never sent again');
    console.log('focus block log: PASS');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

{
  const { parseGeminiQuotaPayload } = await import('./gemini-usage.mjs');
  const nowMs = Date.parse('2026-11-20T12:00:00Z');
  const agyResponse = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.935665,
                reset_time: '2026-11-26T17:48:19Z',
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 0.764113,
                reset_time: '2026-11-20T14:44:13Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              {
                id: '3p-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 0.05,
                reset_time: '2026-11-20T15:00:00Z',
              },
            ],
          },
        ],
      },
    },
  };
  const parsed = parseGeminiQuotaPayload(agyResponse, nowMs);
  assert.deepEqual(
    parsed.limits.map((l) => ({ label: l.label, percent: l.percent, window_hours: l.window_hours })),
    [
      { label: '5-hour', percent: 24, window_hours: 5 },
      { label: 'Weekly', percent: 6, window_hours: 168 },
    ],
    'Gemini parser must extract Gemini Models only, convert remaining_fraction to % used, and order 5-hour before Weekly',
  );
  const expiredOnly = parseGeminiQuotaPayload({
    command: {
      data: {
        groups: [{
          name: 'Gemini Models',
          buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.2, reset_time: '2026-11-20T11:00:00Z' }],
        }],
      },
    },
  }, nowMs);
  assert.deepEqual(expiredOnly.limits, [], 'expired Gemini windows must be dropped');

  const geminiRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ccmeter-gemini-'));
  const fakeAgy = path.join(geminiRoot, 'fake-agy.mjs');
  const fiveHourReset = new Date(Date.now() + 2 * 3600_000).toISOString();
  const weeklyReset = new Date(Date.now() + 6 * 86400_000).toISOString();
  await fs.writeFile(fakeAgy, `console.log(JSON.stringify(${JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [{
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.94, reset_time: weeklyReset },
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.76, reset_time: fiveHourReset },
          ],
        }],
      },
    },
  })}));\n`);

  const livePort = await freePort();
  const liveChild = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('.', import.meta.url),
    env: {
      ...process.env,
      CCMETER_HOME: geminiRoot,
      CCMETER_CODEX_LIVE: '0',
      CCMETER_GEMINI_COMMAND: process.execPath,
      CCMETER_GEMINI_COMMAND_ARGS: JSON.stringify([fakeAgy]),
      PORT: String(livePort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let cacheChild = null;
  try {
    let liveGemini = null;
    const deadline = Date.now() + 8000;
    while (!liveGemini && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      try {
        const res = await fetch(`http://127.0.0.1:${livePort}/usage.json`);
        const body = await res.json();
        const section = body.sections.find((s) => s.id === 'gemini');
        if (section?.source === 'live' && section.limits.length === 2) liveGemini = section;
      } catch { /* booting */ }
    }
    assert(liveGemini, 'live Gemini section never arrived from agy command');
    assert.equal(liveGemini.name, 'Gemini');
    assert.equal(liveGemini.installed, true);
    assert.deepEqual(liveGemini.limits.map((l) => [l.label, l.percent, l.window_hours]), [
      ['5-hour', 24, 5],
      ['Weekly', 6, 168],
    ]);

    await fs.mkdir(path.join(geminiRoot, '.gemini'), { recursive: true });
    await fs.writeFile(path.join(geminiRoot, '.gemini', 'usage-cache.json'), JSON.stringify({
      plan: 'AI Ultra',
      limits: [
        { label: '5-hour', percent: 41, resets_at: fiveHourReset, window_hours: 5 },
      ],
    }));
    const cachePort = await freePort();
    cacheChild = spawn(process.execPath, ['server.mjs'], {
      cwd: new URL('.', import.meta.url),
      env: {
        ...process.env,
        CCMETER_HOME: geminiRoot,
        CCMETER_CODEX_LIVE: '0',
        CCMETER_GEMINI_LIVE: '0',
        PORT: String(cachePort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let cacheBody = null;
    const cacheDeadline = Date.now() + 5000;
    while (!cacheBody && Date.now() < cacheDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      try { cacheBody = await (await fetch(`http://127.0.0.1:${cachePort}/usage.json`)).json(); } catch { /* booting */ }
    }
    assert(cacheBody, 'cache fallback server did not start');
    const cachedGemini = cacheBody.sections.find((s) => s.id === 'gemini');
    assert.equal(cachedGemini.source, 'cache');
    assert.equal(cachedGemini.plan, 'Ultra');
    assert.deepEqual(cachedGemini.limits.map((l) => [l.label, l.percent]), [['5-hour', 41]]);

    // Regression: agy.exe can take >20s under load. Timeout must be >=30s and
    // routine /usage.json polls must never block waiting for a background refresh.
    const geminiTimeoutMatch = /GEMINI_LIVE_TIMEOUT_MS\s*=\s*([0-9_]+)/.exec(serverSource);
    assert(geminiTimeoutMatch, 'GEMINI_LIVE_TIMEOUT_MS must be defined');
    assert(Number(geminiTimeoutMatch[1].replace(/_/g, '')) >= 30_000,
      `GEMINI_LIVE_TIMEOUT_MS must be >= 30000ms for slow agy.exe runs, got ${geminiTimeoutMatch[1]}`);

    const counterFile = path.join(geminiRoot, 'slow-agy-count.txt');
    const fakeSlowAgy = path.join(geminiRoot, 'fake-slow-agy.mjs');
    await fs.writeFile(fakeSlowAgy, `
import fs from 'node:fs';
const countFile = ${JSON.stringify(counterFile)};
const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) + 1 : 1;
fs.writeFileSync(countFile, String(n));
const rem = n === 1 ? 0.76 : 0.63;
const emit = () => console.log(JSON.stringify({
  status: 'SUCCESS',
  command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [
    { id: 'gemini-5h', window: '5h', remaining_fraction: rem, reset_time: ${JSON.stringify(fiveHourReset)} },
  ] }] } },
}));
if (n === 1) emit();
else setTimeout(emit, 1200);
`);
    const slowPort = await freePort();
    const slowChild = spawn(process.execPath, ['server.mjs'], {
      cwd: new URL('.', import.meta.url),
      env: {
        ...process.env,
        CCMETER_HOME: geminiRoot,
        CCMETER_CODEX_LIVE: '0',
        CCMETER_GEMINI_TTL_MS: '250',
        CCMETER_GEMINI_COMMAND: process.execPath,
        CCMETER_GEMINI_COMMAND_ARGS: JSON.stringify([fakeSlowAgy]),
        PORT: String(slowPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      let initial = null;
      const d1 = Date.now() + 6000;
      while (!initial && Date.now() < d1) {
        await new Promise((r) => setTimeout(r, 100));
        try {
          const j = await (await fetch(`http://127.0.0.1:${slowPort}/usage.json`)).json();
          const g = j.sections.find((s) => s.id === 'gemini');
          if (g?.source === 'live' && g.limits[0]?.percent === 24) initial = g;
        } catch { /* booting */ }
      }
      assert(initial, 'slow-refresh fixture never loaded initial live snapshot');

      // Wait past the 250ms TTL so the next poll triggers a slow (1200ms) refresh.
      await new Promise((r) => setTimeout(r, 350));
      const t0 = Date.now();
      const nonBlockingRes = await fetch(`http://127.0.0.1:${slowPort}/usage.json`);
      const nonBlockingBody = await nonBlockingRes.json();
      const elapsedMs = Date.now() - t0;
      const duringRefresh = nonBlockingBody.sections.find((s) => s.id === 'gemini');
      assert.equal(duringRefresh.limits[0]?.percent, 24, 'stale-while-revalidate must keep serving the cached snapshot');
      assert(elapsedMs < 450,
        `routine /usage.json poll blocked ${elapsedMs}ms waiting on slow agy.exe refresh`);

      let refreshed = null;
      const d2 = Date.now() + 5000;
      while (!refreshed && Date.now() < d2) {
        await new Promise((r) => setTimeout(r, 150));
        const j = await (await fetch(`http://127.0.0.1:${slowPort}/usage.json`)).json();
        const g = j.sections.find((s) => s.id === 'gemini');
        if (g?.limits[0]?.percent === 37) refreshed = g;
      }
      assert(refreshed, 'background agy.exe refresh never updated the cached Gemini snapshot');
    } finally {
      slowChild.kill();
    }
    console.log('gemini usage section: PASS');
  } finally {
    liveChild.kill();
    cacheChild?.kill();
    await fs.rm(geminiRoot, { recursive: true, force: true });
  }
}
