import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// vault.js imports the verifier, which loads config.js, which reads .env settings at import time.
const dir = mkdtempSync(join(tmpdir(), 'fw-mining-'));
const guildsFile = join(dir, 'guilds.json');
const writeGuilds = (mining) => writeFileSync(guildsFile, JSON.stringify({ guilds: { '111111111111111111': { name: 'T', mining } } }));
writeGuilds({ corporationIds: [98817602], channelId: '444444444444444444' });
Object.assign(process.env, {
  DISCORD_TOKEN: 'x', EVE_CLIENT_ID: 'x', EVE_CLIENT_SECRET: 'x', CONTACT_EMAIL: 'x',
  EVE_CALLBACK_URL: 'http://localhost:8080/callback', GUILDS_FILE: guildsFile, MANAGER_GUILD_ID: '',
});
const { Store } = await import('../src/db.js');
const { loadGuilds } = await import('../src/config.js');
const { DIRECTOR_SCOPES } = await import('../src/vault.js');
const {
  CHUNK_WARN_S, MINING_SCOPE, MiningWatcher, chunkDue, extractionRows, fmtIsk, ledgerRows, monthStartUnix, periodRange, pickPrice,
} = await import('../src/mining.js');

const CORP = 98817602;
const OTHER_CORP = 98000001;
const OBSERVER = 1035000000001;
const REFINERY = 1035000000002;
const MOON = 40300001;
const SCORDITE = 1228;
const BITUMENS = 45492;
const unix = (iso) => Date.parse(iso) / 1000;
const now = () => Math.floor(Date.now() / 1000);

test('periodRange covers whole EVE months, across the new year', () => {
  const t = unix('2027-01-15T10:00:00Z');
  assert.deepEqual(periodRange('month', t), { key: '2027-01', from: '2027-01-01', to: '2027-02-01', label: 'January 2027' });
  assert.deepEqual(periodRange('last', t), { key: '2026-12', from: '2026-12-01', to: '2027-01-01', label: 'December 2026' });
  assert.deepEqual(periodRange('all', t), { key: 'all', from: null, to: null, label: 'All time' });
  assert.equal(monthStartUnix(t), unix('2027-01-01T00:00:00Z'));
});

test('pickPrice prefers the adjusted price', () => {
  assert.equal(pickPrice({ type_id: 1, adjusted_price: 12.5, average_price: 99 }), 12.5);
  assert.equal(pickPrice({ type_id: 1, average_price: 40 }), 40);
  assert.equal(pickPrice({ type_id: 1, adjusted_price: 0, average_price: 40 }), 40);
  assert.equal(pickPrice({ type_id: 1 }), null);
});

test('fmtIsk', () => {
  assert.equal(fmtIsk(1_234_567_890), '1.23B');
  assert.equal(fmtIsk(456_700_000), '457M');
  assert.equal(fmtIsk(12_340_000), '12.3M');
  assert.equal(fmtIsk(12_345), '12.3k');
  assert.equal(fmtIsk(999), '999');
});

test('ESI rows are normalized', () => {
  assert.deepEqual(ledgerRows([{ character_id: 5, type_id: SCORDITE, last_updated: '2026-12-03', quantity: 100, recorded_corporation_id: CORP }]),
    [{ character_id: 5, type_id: SCORDITE, day: '2026-12-03', quantity: 100, recorded_corporation_id: CORP }]);
  const [e] = extractionRows([{
    structure_id: REFINERY, moon_id: MOON, extraction_start_time: '2026-12-01T00:00:00Z',
    chunk_arrival_time: '2026-12-08T00:00:00Z', natural_decay_time: '2026-12-08T03:00:00Z',
  }]);
  assert.deepEqual(e, { structure_id: REFINERY, moon_id: MOON, started_at: unix('2026-12-01T00:00:00Z'),
    chunk_arrival: unix('2026-12-08T00:00:00Z'), natural_decay: unix('2026-12-08T03:00:00Z') });
});

test('chunkDue warns once before arrival, then once on arrival', () => {
  const e = { chunk_arrival: 10_000, natural_decay: 10_000 + 3 * 3600, notified: 0 };
  assert.equal(chunkDue(e, 10_000 - CHUNK_WARN_S - 1), null);
  assert.deepEqual(chunkDue(e, 10_000 - 60), { notified: 1, send: true });
  assert.equal(chunkDue({ ...e, notified: 1 }, 10_000 - 30), null);
  assert.deepEqual(chunkDue({ ...e, notified: 1 }, 10_000), { notified: 2, send: true });
  // The bot was down through the warning: only the arrival is sent.
  assert.deepEqual(chunkDue(e, 10_100), { notified: 2, send: true });
  // ...and through the whole chunk: nothing worth sending.
  assert.deepEqual(chunkDue(e, 10_000 + 4 * 3600), { notified: 2, send: false });
  assert.equal(chunkDue({ ...e, notified: 2 }, 20_000), null);
});

test('ledger rows are deduped on observer, character, type and day', () => {
  const store = new Store(':memory:');
  store.replacePrices([{ type_id: SCORDITE, price: 10 }]);
  const row = { character_id: 1, type_id: SCORDITE, day: '2026-12-03', quantity: 100, recorded_corporation_id: CORP };
  assert.equal(store.saveMiningRows(OBSERVER, CORP, [row]), 1);
  assert.equal(store.saveMiningRows(OBSERVER, CORP, [row]), 0); // same total again: nothing to do
  // The day's running total grew.
  assert.equal(store.saveMiningRows(OBSERVER, CORP, [{ ...row, quantity: 250 }]), 1);
  const [total] = store.miningTotals(new Set([CORP]), null, null);
  assert.equal(total.quantity, 250);
  assert.equal(total.isk, 2500);
  // A finished day keeps its value when the price moves.
  store.replacePrices([{ type_id: SCORDITE, price: 20 }]);
  store.saveMiningRows(OBSERVER, CORP, [{ ...row, quantity: 250 }]);
  assert.equal(store.miningTotals(new Set([CORP]), null, null)[0].isk, 2500);
});

test('rows without a price are valued once one is known', () => {
  const store = new Store(':memory:');
  store.saveMiningRows(OBSERVER, CORP, [{ character_id: 1, type_id: BITUMENS, day: '2026-12-03', quantity: 10 }]);
  assert.equal(store.miningTotals(new Set([CORP]), null, null)[0].isk, 0);
  store.replacePrices([{ type_id: BITUMENS, price: 1000 }]);
  store.priceUnvaluedMining();
  assert.equal(store.miningTotals(new Set([CORP]), null, null)[0].isk, 10_000);
});

test('totals group linked characters by Discord member and filter by corp and period', () => {
  const store = new Store(':memory:');
  const link = (characterId, discordId, name) => store.upsertCharacter({
    discordId, characterId, name, ownerHash: `h${characterId}`, corporationId: CORP, allianceId: null,
  });
  link(1, '111111111111111111', 'Main');
  link(2, '111111111111111111', 'Alt');
  store.replacePrices([{ type_id: SCORDITE, price: 10 }, { type_id: BITUMENS, price: 1000 }]);
  const r = (character_id, type_id, day, quantity) => ({ character_id, type_id, day, quantity });
  store.saveMiningRows(OBSERVER, CORP, [
    r(1, SCORDITE, '2026-12-01', 1000), // 10k
    r(2, BITUMENS, '2026-12-02', 100), // 100k
    r(3, SCORDITE, '2026-12-02', 5000), // 50k, not linked
    r(3, SCORDITE, '2026-11-30', 99_999), // last month
  ]);
  store.saveMiningRows(OBSERVER + 1, OTHER_CORP, [r(4, BITUMENS, '2026-12-02', 1_000_000)]); // another corp's refinery

  const rows = store.miningTotals(new Set([CORP]), '2026-12-01', '2027-01-01');
  assert.deepEqual(rows.map((x) => [x.discord_id, x.character_id, x.isk, x.characters]), [
    ['111111111111111111', null, 110_000, 2],
    [null, 3, 50_000, 1],
  ]);
  assert.equal(store.miningTotals(new Set([CORP]), null, null).length, 2);
  assert.equal(store.miningTotals(new Set(), null, null).length, 0);
});

test('moon extractions keep their alert state; cancelled ones go, arrived ones stay', () => {
  const store = new Store(':memory:');
  const t = 1_000_000;
  const e = { structure_id: REFINERY, moon_id: MOON, started_at: t - 86400, chunk_arrival: t + 3600, natural_decay: t + 3 * 3600 + 3600 };
  store.saveMoonExtractions(CORP, [e], t);
  store.setMoonNotified(REFINERY, e.chunk_arrival, 1);
  store.saveMoonExtractions(CORP, [e], t);
  assert.equal(store.moonExtractions([CORP])[0].notified, 1);
  store.saveMoonExtractions(CORP, [], t); // cancelled before arrival
  assert.equal(store.moonExtractions([CORP]).length, 0);
  store.saveMoonExtractions(CORP, [e], t);
  store.saveMoonExtractions(CORP, [], t + 7200); // ESI drops it once the chunk is in
  assert.equal(store.moonExtractions([CORP]).length, 1);
});

function setup({ logins, observers = [], ledger = [], extractions = [], tokens } = {}) {
  const store = new Store(':memory:');
  const g = {
    guildId: 'g1', name: 'Test',
    mining: { corporationIds: new Set([CORP]), channelId: 'c1', moonChannelId: 'c2', pingRoleId: '333333333333333333', monthlyResults: true, top: 10 },
  };
  const sent = [];
  const client = { channels: { fetch: async (id) => ({ send: async (m) => sent.push({ channel: id, ...m }) }) } };
  const calls = [];
  const eve = {
    esi: async (path) => {
      calls.push(path);
      if (path === '/markets/prices/') return [{ type_id: SCORDITE, adjusted_price: 10, average_price: 12 }];
      if (path.startsWith('/universe/moons/')) return { name: 'X-7OMU I - Moon 1' };
      throw new Error(`unexpected ${path}`);
    },
    esiPaged: async (path) => {
      calls.push(path);
      if (path.endsWith('/mining/observers/')) return observers;
      if (path.includes('/mining/observers/')) return ledger;
      if (path.endsWith('/mining/extractions/')) return extractions;
      throw new Error(`unexpected ${path}`);
    },
    names: async (ids) => new Map(ids.map((id) => [id, `Pilot ${id}`])),
  };
  const vault = {
    enabled: true,
    logins: (scope) => (scope === MINING_SCOPE ? logins ?? [{ character_id: 1, name: 'Dir One', corporation_id: CORP }] : []),
    accessToken: async () => 'token',
  };
  if (tokens) store.tokens = () => tokens;
  const verifier = { guilds: new Map([['g1', g]]) };
  return { store, g, sent, calls, watcher: new MiningWatcher({ client, store, eve, vault, verifier }) };
}

const iso = (t) => new Date(t * 1000).toISOString();

test('the ledger poll saves valued rows and skips observers with nothing new', async () => {
  const today = iso(now()).slice(0, 10);
  const { store, calls, watcher } = setup({
    observers: [{ observer_id: OBSERVER, observer_type: 'structure', last_updated: today }],
    ledger: [{ character_id: 7, type_id: SCORDITE, last_updated: today, quantity: 300, recorded_corporation_id: CORP }],
  });
  await watcher.pollLedger();
  const [row] = store.miningTotals(new Set([CORP]), null, null);
  assert.equal(row.isk, 3000);
  assert.ok(calls.includes(`/corporation/${CORP}/mining/observers/${OBSERVER}/`));

  // An observer last updated before our last read is skipped.
  store.setState(`mining_observer:${OBSERVER}`, '2999-01-01');
  calls.length = 0;
  await watcher.pollLedger();
  assert.ok(!calls.includes(`/corporation/${CORP}/mining/observers/${OBSERVER}/`));
});

test('a login without Accountant is reported and the next one is tried', async () => {
  const logins = [1, 2].map((id) => ({ character_id: id, name: `Dir ${id}`, corporation_id: CORP }));
  const tokens = logins.map((l) => ({ ...l, status: 'ok', scopes: DIRECTOR_SCOPES.join(' ') }));
  const { store, watcher, g } = setup({
    logins, tokens,
    observers: [{ observer_id: OBSERVER, observer_type: 'structure', last_updated: '2026-12-03' }],
    ledger: [{ character_id: 7, type_id: SCORDITE, last_updated: '2026-12-03', quantity: 300, recorded_corporation_id: CORP }],
  });
  let n = 0;
  const paged = watcher.eve.esiPaged;
  watcher.eve.esiPaged = async (path, opts) => {
    if (++n === 1) throw Object.assign(new Error('ESI failed: 403'), { status: 403 });
    return paged(path, opts);
  };
  await watcher.pollLedger();
  assert.equal(store.miningTotals(new Set([CORP]), null, null).length, 1);
  const lines = await watcher.moonLines(g, now());
  assert.ok(lines.some((l) => /mining ledger with Dir 1's login: needs the Accountant role/.test(l)));
});

test('logins saved before mining was added are skipped and flagged', async () => {
  const oldScopes = DIRECTOR_SCOPES.filter((s) => s !== MINING_SCOPE).join(' ');
  const { watcher, g, calls } = setup({
    logins: [], tokens: [{ character_id: 1, name: 'Old Dir', corporation_id: CORP, status: 'ok', scopes: oldScopes }],
  });
  await watcher.pollLedger();
  assert.equal(calls.length, 0);
  const lines = await watcher.moonLines(g, now());
  assert.match(lines[0], /Old Dir's director login was saved before mining was added/);
  assert.match(lines.at(-1), /No director login can read mining yet/);
});

test('moon chunks get a heads-up ping and an arrival ping', async () => {
  const t = now();
  const extraction = (arrival) => ({
    structure_id: REFINERY, moon_id: MOON, extraction_start_time: iso(t - 6 * 86400),
    chunk_arrival_time: iso(arrival), natural_decay_time: iso(arrival + 3 * 3600),
  });
  const { store, sent, watcher } = setup({ extractions: [extraction(t + 1800)] });
  store.replaceCorpStructures(CORP, [{ structure_id: REFINERY, name: 'X-7 - Moon Ore', system_id: 30004759, type_id: 35835 }]);
  await watcher.pollExtractions();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, 'c2');
  assert.match(sent[0].content, /^<@&333333333333333333> 🌘 Moon chunk at \*\*X-7 - Moon Ore\*\* · \*\*X-7OMU I - Moon 1\*\* arrives <t:\d+:R>/);
  assert.deepEqual(sent[0].allowedMentions, { roles: ['333333333333333333'] });
  await watcher.tick(); // nothing new
  assert.equal(sent.length, 1);

  // The chunk is in (ESI has dropped the extraction by now).
  const [row] = store.moonExtractions([CORP]);
  store.db.prepare('UPDATE moon_extractions SET chunk_arrival = ?, natural_decay = ?').run(t - 10, t + 3 * 3600);
  assert.equal(row.notified, 1);
  watcher.eve.esiPaged = async () => [];
  await watcher.pollExtractions();
  assert.equal(sent.length, 2);
  assert.match(sent[1].content, /🌕 Moon chunk .* is in\. Fracture it now/);
});

test('monthly results post once, not on the first run, and only after a fresh ledger read', async () => {
  const { store, sent, watcher, g } = setup();
  store.replacePrices([{ type_id: SCORDITE, price: 10 }]);
  store.upsertCharacter({ discordId: '111111111111111111', characterId: 1, name: 'Main', ownerHash: 'h', corporationId: CORP, allianceId: null });
  store.saveMiningRows(OBSERVER, CORP, [
    { character_id: 1, type_id: SCORDITE, day: '2026-12-10', quantity: 1000 },
    { character_id: 9, type_id: SCORDITE, day: '2026-12-11', quantity: 500 },
  ]);
  const jan1 = unix('2027-01-01T00:00:00Z');

  await watcher.postMonthly(jan1 + 13 * 3600); // first run ever: just remember where we are
  assert.equal(sent.length, 0);
  store.setState('mining_monthly:g1', '2026-11');

  watcher.ledgerReadAt = jan1 + 3600; // read too soon after the month ended
  await watcher.postMonthly(jan1 + 13 * 3600);
  assert.equal(sent.length, 0);

  watcher.ledgerReadAt = jan1 + 13 * 3600;
  await watcher.postMonthly(jan1 + 13 * 3600);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, 'c1');
  const embed = sent[0].embeds[0].toJSON();
  assert.equal(embed.title, 'Mining leaderboard · December 2026');
  assert.match(embed.description, /🥇 <@111111111111111111> · \*\*10.0k ISK\*\*\n🥈 \*\*Pilot 9\*\* · \*\*5.00k ISK\*\*/);

  await watcher.postMonthly(jan1 + 14 * 3600);
  assert.equal(sent.length, 1);
  assert.equal(g.mining.monthlyResults, true);
});

test('the leaderboard shows the viewer their rank when outside the top', async () => {
  const { store, watcher, g } = setup();
  g.mining.top = 3;
  store.replacePrices([{ type_id: SCORDITE, price: 1 }]);
  store.upsertCharacter({ discordId: '222222222222222222', characterId: 50, name: 'Me', ownerHash: 'h', corporationId: CORP, allianceId: null });
  const t = unix('2026-12-20T00:00:00Z');
  store.saveMiningRows(OBSERVER, CORP, [10, 11, 12, 13].map((c, i) => ({ character_id: c, type_id: SCORDITE, day: '2026-12-05', quantity: 1000 * (i + 2) })));
  store.saveMiningRows(OBSERVER, CORP, [{ character_id: 50, type_id: SCORDITE, day: '2026-12-05', quantity: 10 }]);
  const embed = (await watcher.leaderboard(g, 'month', t, '222222222222222222')).toJSON();
  assert.equal(embed.description.split('\n').filter((l) => /ISK\*\*$/.test(l)).length, 3);
  assert.match(embed.description, /You: \*\*#5\*\* · 10 ISK$/);
});

test('the mining block in guilds.json is validated', () => {
  writeGuilds({ corporationIds: [CORP], channelId: '444444444444444444' });
  const m = loadGuilds().get('111111111111111111').mining;
  assert.deepEqual([...m.corporationIds], [CORP]);
  assert.equal(m.moonChannelId, '444444444444444444');
  assert.equal(m.monthlyResults, true);
  assert.equal(m.top, 10);

  writeGuilds({ corporationIds: [], channelId: 444444444444444444, top: 50, pings: true });
  assert.throws(() => loadGuilds(), (err) =>
    /unknown field "pings"/.test(err.message) && /at least one corporation/.test(err.message)
      && /channelId must be in quotes/.test(err.message) && /top must be/.test(err.message));
});
