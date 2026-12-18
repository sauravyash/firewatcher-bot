import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { admDropped, diffHoldings, fmtEve, parseWhen, pingDue } from '../src/sov.js';

const NOW = Date.UTC(2026, 11, 8, 12, 0) / 1000; // 2026-12-08 12:00 EVE

test('parseWhen reads time left', () => {
  assert.equal(parseWhen('1d 4h 30m', NOW), NOW + 86400 + 4 * 3600 + 1800);
  assert.equal(parseWhen('in 45m', NOW), NOW + 2700);
  assert.equal(parseWhen('2h15m', NOW), NOW + 8100);
  assert.equal(parseWhen('0m', NOW), null);
  assert.equal(parseWhen('soon', NOW), null);
  assert.equal(parseWhen('4h banana', NOW), null);
});

test('parseWhen reads EVE time', () => {
  assert.equal(parseWhen('18:30', NOW), Date.UTC(2026, 11, 8, 18, 30) / 1000);
  // Earlier in the day than now: tomorrow.
  assert.equal(parseWhen('11:00', NOW), Date.UTC(2026, 11, 9, 11, 0) / 1000);
  assert.equal(parseWhen('2026-12-10 18:30', NOW), Date.UTC(2026, 11, 10, 18, 30) / 1000);
  assert.equal(parseWhen('2026.12.10 18:30 EVE', NOW), Date.UTC(2026, 11, 10, 18, 30) / 1000);
  assert.equal(parseWhen('2026-02-30 10:00', NOW), null);
  assert.equal(parseWhen('25:00', NOW), null);
});

test('pingDue pings at T-60, T-15 and T-0, once each', () => {
  const timer = { ends_at: NOW + 7200, pinged: 0 };
  assert.equal(pingDue(timer, NOW), null);
  assert.deepEqual(pingDue(timer, NOW + 3600), { pinged: 1, send: true });
  assert.equal(pingDue({ ...timer, pinged: 1 }, NOW + 3700), null);
  assert.deepEqual(pingDue({ ...timer, pinged: 1 }, NOW + 7200 - 900), { pinged: 2, send: true });
  assert.deepEqual(pingDue({ ...timer, pinged: 2 }, NOW + 7200), { pinged: 3, send: true });
  assert.equal(pingDue({ ...timer, pinged: 3 }, NOW + 9000), null);
});

test('pingDue sends one catch-up ping, and none once the timer is long over', () => {
  // Added with 10 minutes left: one ping now, then T-0.
  assert.deepEqual(pingDue({ ends_at: NOW + 600, pinged: 0 }, NOW), { pinged: 2, send: true });
  // The bot was down through the whole timer.
  assert.deepEqual(pingDue({ ends_at: NOW - 3600, pinged: 0 }, NOW), { pinged: 3, send: false });
});

test('diffHoldings reports gains, losses and kept structures', () => {
  const row = (id, alliance, adm = 3) => ({ structure_id: id, alliance_id: alliance, system_id: id * 10, type_id: 1, adm });
  const before = [row(1, 100), row(2, 100), row(3, 200)];
  const after = [row(1, 100, 1.5), row(4, 100), row(5, 300)];
  const diff = diffHoldings(before, after, { watchedBefore: new Set([100, 200]), watchedNow: new Set([100, 300]) });
  assert.deepEqual(diff.gained.map((r) => r.structure_id), [4]); // 5 belongs to a newly watched alliance
  assert.deepEqual(diff.lost.map((r) => r.structure_id), [2]); // 3's alliance is no longer watched
  assert.deepEqual(diff.kept.map((k) => [k.before.adm, k.after.adm]), [[3, 1.5]]);
});

test('admDropped fires once when ADM crosses below the threshold', () => {
  assert.equal(admDropped({ adm: 2.5 }, { adm: 1.9 }, 2), true);
  assert.equal(admDropped({ adm: 1.9 }, { adm: 1.5 }, 2), false);
  assert.equal(admDropped({ adm: 2.5 }, { adm: 1.9 }, 0), false);
  assert.equal(admDropped({ adm: 2.5 }, { adm: null }, 2), false);
});

test('fmtEve shows EVE time', () => {
  assert.equal(fmtEve(Date.UTC(2026, 11, 10, 8, 5) / 1000), 'Dec 10 08:05 EVE');
});

test('timers dedupe bot-made timers by source key', () => {
  const store = new Store(':memory:');
  const base = { systemName: 'X-7OMU', structure: 'Sov Hub', endsAt: NOW + 600, createdBy: 'bot' };
  const first = store.addTimer('g1', { ...base, sourceKey: 'campaign:1' });
  assert.ok(first);
  assert.equal(store.addTimer('g1', { ...base, sourceKey: 'campaign:1' }), null);
  assert.ok(store.addTimer('g2', { ...base, sourceKey: 'campaign:1' })); // other server
  assert.ok(store.addTimer('g1', base)); // manual timers never clash
  assert.ok(store.addTimer('g1', base));
  assert.equal(store.timersSince('g1', NOW).length, 3);

  store.setTimerPinged(first.id, 2);
  store.setTimerEnd('g1', first.id, NOW + 1200);
  assert.deepEqual([store.timer('g1', first.id).ends_at, store.timer('g1', first.id).pinged], [NOW + 1200, 0]);
  assert.equal(store.removeTimer('g2', first.id), false);
  assert.equal(store.removeTimer('g1', first.id), true);
});

test('sov holdings snapshot round-trips', () => {
  const store = new Store(':memory:');
  const rows = [{ structure_id: 1, alliance_id: 2, system_id: 3, type_id: 4, adm: 1.5, vuln_start: 'a', vuln_end: 'b' }];
  store.replaceSovHoldings(rows);
  assert.deepEqual(store.sovHoldings().map((r) => ({ ...r })), rows);
  store.replaceSovHoldings([]);
  assert.equal(store.sovHoldings().length, 0);
});

test('guilds.json sov block is validated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fw-'));
  const file = join(dir, 'guilds.json');
  Object.assign(process.env, {
    DISCORD_TOKEN: 'x', EVE_CLIENT_ID: 'x', EVE_CLIENT_SECRET: 'x', CONTACT_EMAIL: 'x',
    EVE_CALLBACK_URL: 'http://localhost:8080/callback', GUILDS_FILE: file, MANAGER_GUILD_ID: '',
  });
  const write = (sov) => writeFileSync(file, JSON.stringify({ guilds: { '111111111111111111': { name: 'Test', sov } } }));
  write({ allianceIds: [99014522], alertChannelId: '222222222222222222', opsRoleIds: ['333333333333333333'] });
  const { loadGuilds } = await import('../src/config.js');

  const sov = loadGuilds().get('111111111111111111').sov;
  assert.deepEqual([...sov.allianceIds], [99014522]);
  assert.equal(sov.timerChannelId, '222222222222222222'); // defaults to the alert channel
  assert.equal(sov.admWarnBelow, 2);
  assert.equal(sov.pingRoleId, null);

  write({ allianceIds: [], alertChannelId: 222222222222222222, admWarnBelow: 9, typo: 1 });
  assert.throws(() => loadGuilds(), (err) =>
    ['unknown field "typo"', 'at least one alliance', 'must be in quotes', 'admWarnBelow'].every((s) => err.message.includes(s)));
});
