import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { FleetCalendar, boardLine, fleetMessage, groupRsvps, mentionList, reminderDue } from '../src/fleets.js';

const NOW = Date.UTC(2026, 11, 20, 12, 0) / 1000; // 2026-12-20 12:00 EVE
const GUILD = '111111111111111111';
const CHANNEL = '222222222222222222';
const ROLE = '333333333333333333';

const newStore = () => new Store(join(mkdtempSync(join(tmpdir(), 'fw-')), 'test.db'));
const addFleet = (store, fields = {}) =>
  store.addFleet(GUILD, {
    name: 'Fortizar defense', type: 'strat', startsAt: NOW + 7200, doctrine: 'Muninns', formup: '1DQ1-A',
    comms: 'Mumble Fleet 1', notes: '', fcId: '444444444444444444', ping: true, createdBy: '444444444444444444', ...fields,
  });

test('reminderDue reminds at T-15 and at form-up, once each', () => {
  const fleet = { starts_at: NOW + 3600, reminded: 0 };
  assert.equal(reminderDue(fleet, NOW), null);
  assert.deepEqual(reminderDue(fleet, NOW + 2700), { reminded: 1, send: true, stage: 900 });
  assert.equal(reminderDue({ ...fleet, reminded: 1 }, NOW + 2800), null);
  assert.deepEqual(reminderDue({ ...fleet, reminded: 1 }, NOW + 3600), { reminded: 2, send: true, stage: 0 });
  assert.equal(reminderDue({ ...fleet, reminded: 2 }, NOW + 4000), null);
});

test('reminderDue skips reminders the bot missed by a long way', () => {
  const fleet = { starts_at: NOW, reminded: 0 };
  // Down over the whole form-up: both stages are counted at once, but nothing is posted.
  assert.deepEqual(reminderDue(fleet, NOW + 1800), { reminded: 2, send: false, stage: 0 });
  // Back just after form-up: one catch-up reminder.
  assert.deepEqual(reminderDue(fleet, NOW + 60), { reminded: 2, send: true, stage: 0 });
});

test('groupRsvps and mentionList', () => {
  const rows = [
    { discord_id: 'b', status: 'yes', updated_at: 2 },
    { discord_id: 'a', status: 'yes', updated_at: 1 },
    { discord_id: 'c', status: 'maybe', updated_at: 3 },
  ];
  assert.deepEqual(groupRsvps(rows), { yes: ['a', 'b'], maybe: ['c'], no: [] });
  assert.equal(mentionList([]), '—');
  assert.equal(mentionList(['1', '2']), '<@1> <@2>');
  const many = Array.from({ length: 100 }, (_, i) => String(100000000000000000n + BigInt(i)));
  const text = mentionList(many);
  assert.ok(text.length <= 1024);
  assert.match(text, /\+\d+ more$/);
});

test('fleetMessage shows details and closes RSVPs once the fleet is over or cancelled', () => {
  const fleet = { id: 7, name: 'Roam', type: 'roam', starts_at: NOW + 3600, doctrine: 'Kikis', formup: '', comms: '', notes: 'Bring a pod', fc_id: '9', status: 'scheduled', cancel_reason: '' };
  const rows = [{ discord_id: '5', status: 'yes', updated_at: 1 }];
  const open = fleetMessage(fleet, rows, NOW);
  const embed = open.embeds[0].toJSON();
  assert.equal(embed.title, '🏴‍☠️ Roam');
  assert.equal(embed.description, 'Bring a pod');
  assert.ok(embed.fields.some((f) => f.name === 'Doctrine' && f.value === 'Kikis'));
  assert.ok(embed.fields.some((f) => f.name === '✅ Going (1)' && f.value === '<@5>'));
  assert.equal(open.components[0].toJSON().components.length, 3);
  assert.equal(open.components[0].toJSON().components[0].custom_id, 'fleet:rsvp:7:yes');

  assert.deepEqual(fleetMessage(fleet, rows, NOW + 3600 + 2 * 3600).components, []);
  const cancelled = fleetMessage({ ...fleet, status: 'cancelled', cancel_reason: 'Hostiles docked up' }, rows, NOW);
  assert.deepEqual(cancelled.components, []);
  assert.match(cancelled.embeds[0].toJSON().title, /^Cancelled: /);
  assert.match(cancelled.embeds[0].toJSON().description, /Hostiles docked up/);
});

test('boardLine', () => {
  const line = boardLine({ id: 3, name: 'CTA', type: 'cta', starts_at: NOW, doctrine: 'Muninns' }, 12, 'https://discord.com/channels/1/2/3');
  assert.equal(line, `🚨 \`#3\` **[CTA](https://discord.com/channels/1/2/3)** · Dec 20 12:00 EVE (<t:${NOW}:R>) · Muninns · ✅ 12`);
});

test('store: fleets, edits, RSVPs and pruning', () => {
  const store = newStore();
  const fleet = addFleet(store);
  assert.equal(fleet.status, 'scheduled');
  assert.equal(fleet.ping, 1);
  assert.equal(store.fleet('999999999999999999', fleet.id), undefined); // other servers can't see it

  store.setFleetReminded(fleet.id, 1);
  let updated = store.updateFleet(GUILD, fleet.id, { doctrine: 'Eagles', guild_id: 'nope' });
  assert.equal(updated.doctrine, 'Eagles');
  assert.equal(updated.guild_id, GUILD); // only editable columns change
  assert.equal(updated.reminded, 1);
  updated = store.updateFleet(GUILD, fleet.id, { starts_at: NOW + 9000 });
  assert.equal(updated.reminded, 0); // a new time gets fresh reminders

  store.setRsvp(fleet.id, 'a', 'yes');
  store.setRsvp(fleet.id, 'b', 'maybe');
  store.setRsvp(fleet.id, 'b', 'yes');
  assert.equal(store.rsvpCount(fleet.id, 'yes'), 2);
  store.removeRsvp(fleet.id, 'a');
  assert.equal(store.rsvpCount(fleet.id, 'yes'), 1);

  const later = addFleet(store, { name: 'Later', startsAt: NOW + 20000 });
  store.cancelFleet(GUILD, later.id, 'nope');
  assert.deepEqual(store.upcomingFleets(GUILD, NOW).map((f) => f.id), [fleet.id]); // cancelled ones are left out

  store.pruneFleets(NOW + 10000);
  assert.equal(store.fleet(GUILD, fleet.id), undefined);
  assert.equal(store.rsvps(fleet.id).length, 0);
  assert.ok(store.fleet(GUILD, later.id));
});

/** A FleetCalendar on a fake Discord client that records what it posts. */
function calendar(store) {
  const sent = [];
  const channel = {
    send: async (m) => { sent.push(m); return { id: String(sent.length), channelId: CHANNEL, pin: async () => {} }; },
    messages: { fetch: async () => ({ edit: async () => {} }) },
  };
  const client = { channels: { fetch: async () => channel } };
  const g = { guildId: GUILD, name: 'Test', fleets: { channelId: CHANNEL, pingRoleId: ROLE, fcRoleIds: new Set() } };
  const verifier = { guilds: new Map([[GUILD, g]]) };
  return { cal: new FleetCalendar({ client, store, verifier }), sent, g };
}

test('RSVP buttons record answers, and a second click takes one back', async () => {
  const store = newStore();
  const fleet = addFleet(store, { startsAt: Math.floor(Date.now() / 1000) + 3600 });
  const { cal, g } = calendar(store);
  const updates = [];
  const click = (status) => cal.rsvp({
    customId: `fleet:rsvp:${fleet.id}:${status}`, guildId: GUILD, user: { id: 'u1' },
    update: async (m) => updates.push(m), reply: async () => assert.fail('no reply expected'),
  }, g);

  await click('yes');
  assert.equal(store.rsvp(fleet.id, 'u1').status, 'yes');
  await click('maybe');
  assert.equal(store.rsvp(fleet.id, 'u1').status, 'maybe');
  await click('maybe');
  assert.equal(store.rsvp(fleet.id, 'u1'), undefined);
  assert.equal(updates.length, 3);
  assert.ok(updates[0].embeds[0].toJSON().fields.some((f) => f.name === '✅ Going (1)'));
});

test('tick sends reminders that mention RSVPs, and pings the role at form-up', async () => {
  const store = newStore();
  const now = Math.floor(Date.now() / 1000);
  const soon = addFleet(store, { startsAt: now + 600 }); // inside the T-15 window
  store.setFleetMessage(soon.id, CHANNEL, '55');
  store.setRsvp(soon.id, 'u1', 'yes');
  store.setRsvp(soon.id, 'u2', 'no');
  const { cal, sent } = calendar(store);

  await cal.tick();
  const reminder = sent.find((m) => m.content?.startsWith('⏰'));
  assert.ok(reminder, 'T-15 reminder sent');
  assert.deepEqual(reminder.allowedMentions, { users: ['u1'], roles: [] }); // no role ping before form-up
  assert.ok(sent.some((m) => m.embeds?.[0]?.toJSON().title === 'Upcoming fleets'));

  const before = sent.length;
  await cal.tick();
  assert.equal(sent.filter((m) => m.content?.startsWith('⏰')).length, 1); // not sent twice
  assert.equal(sent.length, before); // unchanged board isn't touched

  store.updateFleet(GUILD, soon.id, { starts_at: now - 10 });
  store.setFleetReminded(soon.id, 1);
  await cal.tick();
  const forming = sent.find((m) => m.content?.startsWith('🚀'));
  assert.deepEqual(forming.allowedMentions, { users: ['u1'], roles: [ROLE] });
});

test('guilds.json fleets block is validated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fw-'));
  const file = join(dir, 'guilds.json');
  Object.assign(process.env, {
    DISCORD_TOKEN: 'x', EVE_CLIENT_ID: 'x', EVE_CLIENT_SECRET: 'x', CONTACT_EMAIL: 'x',
    EVE_CALLBACK_URL: 'http://localhost:8080/callback', GUILDS_FILE: file, MANAGER_GUILD_ID: '',
  });
  const write = (fleets) => writeFileSync(file, JSON.stringify({ guilds: { [GUILD]: { name: 'Test', fleets } } }));
  write({ channelId: CHANNEL, fcRoleIds: [ROLE] });
  const { loadGuilds } = await import('../src/config.js');

  const fleets = loadGuilds().get(GUILD).fleets;
  assert.equal(fleets.channelId, CHANNEL);
  assert.equal(fleets.pingRoleId, null);
  assert.deepEqual([...fleets.fcRoleIds], [ROLE]);

  write({ pingRoleId: ROLE, typo: 1 });
  assert.throws(() => loadGuilds(), (err) => ['unknown field "typo"', 'channelId'].every((s) => err.message.includes(s)));
});
