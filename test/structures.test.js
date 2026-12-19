import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.js';
import {
  StructureWatcher,
  filetimeToUnix,
  fmtLeft,
  fuelStage,
  parseNotificationText,
  readNotification,
} from '../src/structures.js';

const now = () => Math.floor(Date.now() / 1000);
const iso = (unix) => new Date(unix * 1000).toISOString().replace('.000', '');
const ALLIANCE = 99014522;
const CORP = 98817602;
const FORT = 1035466617946;

const lostShieldsText = `solarsystemID: 30004759
structureID: &id001 ${FORT}
structureShowInfoData:
- showinfo
- 35833
- *id001
structureTypeID: 35833
timeLeft: 1728000000000
timestamp: 133790000000000000
vulnerableTime: 9000000000
`;
const underAttackText = `allianceID: 99000001
allianceName: Some Hostiles
armorPercentage: 100.0
charID: 2112000002
corpName: 'Hostile Corp'
hullPercentage: 100.0
shieldPercentage: 41.80000000000001
solarsystemID: 30004759
structureID: &id001 ${FORT}
structureShowInfoData:
- showinfo
- 35833
- *id001
structureTypeID: 35833
`;
const notification = (type, text, at, id = Math.floor(Math.random() * 1e9)) => ({
  notification_id: id, sender_id: 1000137, sender_type: 'corporation', text, timestamp: iso(at), type,
});

test('parseNotificationText reads top-level scalars', () => {
  const f = parseNotificationText(underAttackText);
  assert.equal(f.structureID, FORT); // anchor dropped
  assert.equal(f.corpName, 'Hostile Corp'); // quotes removed
  assert.equal(Math.round(f.shieldPercentage), 42);
  assert.equal(f.structureShowInfoData, undefined); // nested list skipped
  assert.deepEqual(parseNotificationText(null), {});
});

test('filetimeToUnix converts Windows file times', () => {
  assert.equal(filetimeToUnix(116444736000000000), 0);
  assert.equal(filetimeToUnix(116444736000000000 + 1e7 * 3600), 3600);
});

test('readNotification finds the structure, system and reinforcement end', () => {
  const at = now();
  const e = readNotification(notification('StructureLostShields', lostShieldsText, at));
  assert.deepEqual([e.structureId, e.systemId, e.typeId, e.timerEnd], [FORT, 30004759, 35833, at + 172800]);
  assert.equal(e.key, `StructureLostShields:${iso(at)}:${FORT}`);
  const orbital = readNotification(notification('OrbitalReinforced', 'solarSystemID: 30000142\nreinforceExitTime: 116444772000000000\n', at));
  assert.equal(orbital.timerEnd, 3600);
  assert.equal(readNotification(notification('CorpAllBillMsg', 'x: 1', at)), null);
});

test('fuelStage and fmtLeft', () => {
  const t = now();
  assert.equal(fuelStage(null, t), 0);
  assert.equal(fuelStage(t + 8 * 86400, t), 0);
  assert.equal(fuelStage(t + 7 * 86400, t), 1);
  assert.equal(fuelStage(t + 2 * 86400, t), 2);
  assert.equal(fuelStage(t + 3600, t), 3);
  assert.equal(fmtLeft(3 * 86400 + 4 * 3600 + 59), '3d 4h');
  assert.equal(fmtLeft(5 * 3600 + 20 * 60), '5h 20m');
  assert.equal(fmtLeft(-1), 'out');
});

function setup({ logins, notifications = [], structures = [] } = {}) {
  const store = new Store(':memory:');
  const g = { guildId: 'g1', name: 'Test', sov: { allianceIds: new Set([ALLIANCE]) } };
  const alerts = [];
  const sovWatcher = {
    sovGuilds: () => [g],
    nameOf: async (ids) => new Map(ids.map((id) => [id, { 30004759: 'X-7OMU', 35833: 'Fortizar' }[id] ?? `#${id}`])),
    postAlert: async (guild, title, lines, color, { ping = true } = {}) => alerts.push({ title, lines, ping }),
    updateBoard: async () => {},
  };
  const calls = [];
  const eve = {
    esi: async (path) => { calls.push(path); return notifications; },
    esiPaged: async (path) => { calls.push(path); return structures; },
  };
  const vault = {
    enabled: true,
    logins: () => logins ?? [{ character_id: 1, name: 'Dir One', corporation_id: CORP, alliance_id: ALLIANCE }],
    accessToken: async () => 'token',
  };
  return { store, g, alerts, calls, watcher: new StructureWatcher({ store, eve, vault, sovWatcher }) };
}

test('notifications become alerts and timers, once across directors', async () => {
  const t = now();
  const { store, alerts, watcher } = setup();
  const login = { character_id: 1, name: 'Dir One', corporation_id: CORP, alliance_id: ALLIANCE };
  const batch = [
    notification('StructureUnderAttack', underAttackText, t - 300),
    notification('StructureLostShields', lostShieldsText, t - 60),
    notification('CorpAllBillMsg', 'x: 1', t - 30), // not reported
  ];
  await watcher.handleNotifications(login, batch, t);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].ping, true);
  assert.match(alerts[0].lines[0], /Fortizar\*\* in \*\*X-7OMU\*\* is under attack.*S 42% · A 100% · H 100%/);
  assert.match(alerts[0].lines[1], /lost shields\. Armor timer <t:\d+:R>.*timer `#1`/);
  const timers = store.timersSince('g1', t);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ends_at, t - 60 + 172800);
  assert.equal(timers[0].structure, 'Fortizar (armor)');

  // A second director's copies of the same notifications (new ids, same content).
  await watcher.handleNotifications({ ...login, character_id: 2 }, batch.map((n) => ({ ...n, notification_id: n.notification_id + 1 })), t);
  assert.equal(alerts.length, 1);
  assert.equal(store.timersSince('g1', t).length, 1);
});

test('old notifications make timers quietly but no alerts', async () => {
  const t = now();
  const { store, alerts, watcher } = setup();
  const login = { character_id: 1, name: 'Dir One', corporation_id: CORP, alliance_id: ALLIANCE };
  await watcher.handleNotifications(login, [
    notification('StructureUnderAttack', underAttackText, t - 8 * 3600),
    notification('StructureLostShields', lostShieldsText, t - 8 * 3600), // timer still 40h out
  ], t);
  assert.equal(alerts.length, 0);
  assert.equal(store.timersSince('g1', t).length, 1);
});

const structure = (overrides = {}) => ({
  structure_id: FORT, corporation_id: CORP, name: 'X-7OMU - Home', system_id: 30004759, type_id: 35833,
  fuel_expires: iso(now() + 30 * 86400), state: 'shield_vulnerable', services: [], ...overrides,
});

test('fuel warnings come once per stage and again after a refuel', async () => {
  const { alerts, watcher } = setup();
  const run = (fuelDays) => watcher.handleStructures(CORP, ALLIANCE, [structure({ fuel_expires: iso(now() + fuelDays * 86400) })]);
  await run(30);
  assert.equal(alerts.length, 0);
  await run(6);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].ping, false);
  assert.match(alerts[0].lines[0], /Fortizar "X-7OMU - Home"\*\* in \*\*X-7OMU\*\* has \*\*(5d 23h|6d 0h)\*\* of fuel left/);
  await run(5.5); // same stage
  assert.equal(alerts.length, 1);
  await run(0.5); // straight to the last warning: pings
  assert.equal(alerts.length, 2);
  assert.equal(alerts[1].ping, true);
  await run(30); // refuelled
  await run(6.5);
  assert.equal(alerts.length, 3);
});

test('a reinforced structure gets one timer, shared with the notification', async () => {
  const t = now();
  const { store, alerts, watcher } = setup();
  const login = { character_id: 1, name: 'Dir One', corporation_id: CORP, alliance_id: ALLIANCE };
  await watcher.handleNotifications(login, [notification('StructureLostShields', lostShieldsText, t - 60)], t);
  const end = t - 60 + 172800;
  // The structure list reports the same timer a few seconds apart.
  await watcher.handleStructures(CORP, ALLIANCE, [structure({ state: 'armor_reinforce', state_timer_end: iso(end + 7) })]);
  assert.equal(store.timersSince('g1', t).length, 1);
  assert.equal(alerts.length, 1); // only the notification's alert

  // A hull timer the notifications missed.
  await watcher.handleStructures(CORP, ALLIANCE, [structure({ state: 'hull_reinforce', state_timer_end: iso(end + 86400) })]);
  assert.equal(store.timersSince('g1', t).length, 2);
  assert.equal(alerts.at(-1).title, 'Structures reinforced');
  assert.match((await watcher.statusLines({ sov: { allianceIds: new Set([ALLIANCE]) } }))[0], /X-7OMU\*\* · Fortizar "X-7OMU - Home" · ⛽ (29d 23h|30d 0h) · 🛡️ hull timer/);
});

test('logins in one corp are read in turn, not all at once', async () => {
  const logins = [1, 2].map((id) => ({ character_id: id, name: `Dir ${id}`, corporation_id: CORP, alliance_id: ALLIANCE }));
  const { calls, watcher } = setup({ logins });
  await watcher.pollNotifications();
  assert.deepEqual(calls, ['/characters/1/notifications/']);
  await watcher.pollNotifications(); // too soon for either
  assert.equal(calls.length, 1);
});

test('a login without Station Manager is reported, and the next one is tried', async () => {
  const logins = [1, 2].map((id) => ({ character_id: id, name: `Dir ${id}`, corporation_id: CORP, alliance_id: ALLIANCE }));
  const { store, watcher } = setup({ logins });
  let n = 0;
  watcher.eve.esiPaged = async () => {
    n += 1;
    if (n === 1) throw Object.assign(new Error('ESI failed: 403'), { status: 403 });
    return [structure()];
  };
  await watcher.pollStructures();
  assert.equal(store.corpStructures(CORP).length, 1);
  const lines = await watcher.statusLines({ sov: { allianceIds: new Set([ALLIANCE]) } });
  assert.match(lines.at(-1), /Dir 1's login: needs the Station Manager role/);
});
