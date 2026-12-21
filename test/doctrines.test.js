import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { DoctrineLibrary, FormError, fitTypeNames, parseEft, sortFits } from '../src/doctrines.js';

const FEROX = `[Ferox, Mainline Ferox]
Damage Control II
Magnetic Field Stabilizer II
[Empty Low slot]

Large Shield Extender II
Multispectrum Shield Hardener II /OFFLINE

425mm Railgun II, Caldari Navy Antimatter Charge L
425mm Railgun II, Caldari Navy Antimatter Charge L

Medium Core Defense Field Extender I
Medium Core Defense Field Extender I
Medium Core Defense Field Extender I


Hammerhead II x5

Caldari Navy Antimatter Charge L x2000
Nanite Repair Paste x50
`;

test('parseEft reads the header, slot groups, charges and stacks', () => {
  const fit = parseEft(FEROX);
  assert.equal(fit.ship, 'Ferox');
  assert.equal(fit.name, 'Mainline Ferox');
  assert.deepEqual(fit.sections.map((s) => s.label), ['Low slots', 'Mid slots', 'High slots', 'Rigs', 'Drones and cargo']);
  const [low, mid, high, , cargo] = fit.sections;
  assert.deepEqual(low.items[2], { empty: true });
  assert.equal(mid.items[1].offline, true);
  assert.equal(mid.items[1].name, 'Multispectrum Shield Hardener II');
  assert.deepEqual(high.items[0], { name: '425mm Railgun II', charge: 'Caldari Navy Antimatter Charge L', quantity: null, offline: false });
  assert.deepEqual(cargo.items.map((i) => [i.name, i.quantity]), [
    ['Hammerhead II', 5], ['Caldari Navy Antimatter Charge L', 2000], ['Nanite Repair Paste', 50],
  ]);
});

test('parseEft takes Windows line breaks, leading blank lines and a fit with no name', () => {
  const fit = parseEft('\r\n\r\n[Rifter, ]\r\n200mm AutoCannon II, EMP S\r\n');
  assert.equal(fit.ship, 'Rifter');
  assert.equal(fit.name, 'Rifter');
  assert.equal(fit.sections[0].items[0].charge, 'EMP S');
});

test('parseEft labels T3 subsystems', () => {
  const fit = parseEft('[Legion, Legion]\nA\n\nB\n\nC\n\nD\n\nLegion Core - Dissolution Sequencer\n');
  assert.equal(fit.sections[4].label, 'Subsystems');
});

test('parseEft refuses text that is not an EFT fit', () => {
  assert.throws(() => parseEft(''), FormError);
  assert.throws(() => parseEft('Damage Control II'), /first line must look like/);
  assert.throws(() => parseEft('[Ferox, Empty]\n[Empty Low slot]\n'), /no modules/);
  assert.throws(() => parseEft('[Ferox, X]\nEntropic Radiation Sink II [1]\n'), /Mutated/);
});

test('fitTypeNames lists the ship, modules and charges once each', () => {
  assert.deepEqual(fitTypeNames(parseEft(FEROX)), [
    'Ferox', 'Damage Control II', 'Magnetic Field Stabilizer II', 'Large Shield Extender II',
    'Multispectrum Shield Hardener II', '425mm Railgun II', 'Caldari Navy Antimatter Charge L',
    'Medium Core Defense Field Extender I', 'Hammerhead II', 'Nanite Repair Paste',
  ]);
});

test('sortFits puts DPS first, then logi and tackle, then other roles', () => {
  const fits = [
    { id: 1, role: 'Scout', ship_name: 'Buzzard' },
    { id: 2, role: 'Links', ship_name: 'Claymore' },
    { id: 3, role: 'logi', ship_name: 'Scimitar' },
    { id: 4, role: 'DPS', ship_name: 'Ferox' },
    { id: 5, role: 'DPS', ship_name: 'Drake' },
  ];
  assert.deepEqual(sortFits(fits).map((f) => f.id), [5, 4, 3, 1, 2]);
});

const ACTOR = { id: '400000000000000001', name: 'FC Bob' };
const fitRow = { name: 'F', shipTypeId: 37480, shipName: 'Ferox', role: 'DPS', eft: '[Ferox, F]\nX', typeIds: { ferox: 37480 } };

test('doctrines and their fits are stored per server and removed together', () => {
  const store = new Store(':memory:');
  const id = store.addDoctrine('1', { name: 'Ferox fleet', description: 'Rails', fleetRole: 'Mainline' }, ACTOR);
  store.addDoctrine('2', { name: 'Other server' }, ACTOR);
  const fitId = store.addDoctrineFit(id, fitRow, ACTOR);
  assert.deepEqual(store.doctrines('1').map((d) => d.name), ['Ferox fleet']);
  assert.equal(store.doctrine('2', id), undefined);
  assert.deepEqual(JSON.parse(store.doctrineFit(id, fitId).type_ids), { ferox: 37480 });
  assert.equal(store.doctrineFits({ guildId: '1' }).length, 1);
  assert.equal(store.updateDoctrineFit(id, fitId, { ...fitRow, role: 'Logi' }, ACTOR), true);
  assert.equal(store.doctrineFit(id, fitId).role, 'Logi');
  assert.equal(store.removeDoctrine('2', id), false);
  assert.equal(store.removeDoctrine('1', id), true);
  assert.equal(store.doctrineFits({ doctrineId: id }).length, 0);
});

test('sign-in links only work for the page they were made for', () => {
  const store = new Store(':memory:');
  store.addPanelLink('t1', '1', 'd1', 'doctrines');
  assert.equal(store.popPanelLink('t1'), null);
  assert.deepEqual(store.popPanelLink('t1', 'doctrines'), { guildId: '1', discordId: 'd1' });
  assert.equal(store.popPanelLink('t1', 'doctrines'), null);
  store.addPanelLink('t2', '1', 'd1');
  assert.deepEqual(store.popPanelLink('t2'), { guildId: '1', discordId: 'd1' });
});

test('an old database gains the sign-in link purpose column', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'fw-doctrines-')), 'old.db');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE panel_links (token TEXT PRIMARY KEY, guild_id TEXT NOT NULL, discord_id TEXT NOT NULL, created_at INTEGER NOT NULL)');
  old.prepare('INSERT INTO panel_links VALUES (?, ?, ?, ?)').run('old', '1', 'd1', Math.floor(Date.now() / 1000));
  old.close();
  const store = new Store(file);
  assert.deepEqual(store.popPanelLink('old'), { guildId: '1', discordId: 'd1' });
});

// --- The website, with a fake Discord client and ESI ---

const GUILD = '100000000000000001';
const MEMBER_ROLE = '200000000000000001';
const FC_ROLE = '200000000000000002';
const TYPE_IDS = {
  ferox: 37480, 'damage control ii': 2048, 'magnetic field stabilizer ii': 10190, 'large shield extender ii': 3841,
  'multispectrum shield hardener ii': 2281, '425mm railgun ii': 3090, 'caldari navy antimatter charge l': 23009,
  'medium core defense field extender i': 31788, 'hammerhead ii': 2185, 'nanite repair paste': 28668,
};

async function site() {
  const store = new Store(':memory:');
  const members = new Map([
    ['300000000000000001', { roles: [MEMBER_ROLE], name: 'Pilot' }],
    ['300000000000000002', { roles: [MEMBER_ROLE, FC_ROLE], name: 'FC' }],
    ['300000000000000003', { roles: [], name: 'Stranger' }],
  ]);
  const guild = {
    name: 'Fireball.',
    members: {
      async fetch({ user }) {
        const m = members.get(user);
        if (!m) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return { displayName: m.name, roles: { cache: new Map(m.roles.map((r) => [r, {}])) }, permissions: { has: () => false } };
      },
    },
  };
  const client = { guilds: { fetch: async () => guild, cache: new Map([[GUILD, guild]]) } };
  const verifier = {
    guilds: new Map([[GUILD, { doctrines: { viewerRoleIds: new Set([MEMBER_ROLE]), editorRoleIds: new Set([FC_ROLE]) } }]]),
  };
  const eve = {
    async typeIds(names) {
      return new Map(names.map((n) => n.toLowerCase()).filter((n) => TYPE_IDS[n]).map((n) => [n, TYPE_IDS[n]]));
    },
  };
  const library = new DoctrineLibrary({ client, store, eve, verifier, config: { publicUrl: 'http://localhost', discordToken: 'x' } });
  const server = http.createServer((req, res) => library.handle(req, res, new URL(req.url, 'http://localhost')));
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://localhost:${server.address().port}`;

  /** Signs a member in through a single-use link, as /doctrines would hand out. */
  const signIn = async (discordId) => {
    store.addPanelLink(`t-${discordId}`, GUILD, discordId, 'doctrines');
    const res = await fetch(`${base}/doctrines/login?t=t-${discordId}`, { redirect: 'manual' });
    const cookie = res.headers.get('set-cookie')?.split(';')[0];
    return { status: res.status, cookie };
  };
  const csrfOf = (page) => page.match(/name="_csrf" value="([^"]+)"/)?.[1];
  const post = (path, cookie, fields) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
    });
  return { store, server, base, signIn, csrfOf, post };
}

test('the doctrine pages are members only and answer GET and HEAD', async (t) => {
  const { server, base, signIn } = await site();
  t.after(() => server.close());

  const anonymous = await fetch(`${base}/doctrines`);
  assert.equal(anonymous.status, 200);
  assert.match(await anonymous.text(), /Run \/doctrines in Discord/);
  assert.equal((await fetch(`${base}/doctrines/1`)).status, 401);

  assert.equal((await signIn('300000000000000003')).status, 403); // no member role
  const { status, cookie } = await signIn('300000000000000001');
  assert.equal(status, 303);
  const reused = await fetch(`${base}/doctrines/login?t=t-300000000000000001`, { redirect: 'manual' });
  assert.equal(reused.status, 400);

  for (const method of ['GET', 'HEAD']) {
    const res = await fetch(`${base}/doctrines`, { method, headers: { cookie } });
    assert.equal(res.status, 200, method);
    assert.match(res.headers.get('content-security-policy'), /img-src https:\/\/images\.evetech\.net/);
  }
  assert.equal((await fetch(`${base}/doctrines`, { headers: { cookie: `${cookie}x` } })).status, 200); // tampered: landing page
});

test('editors add doctrines and fits, members only read them', async (t) => {
  const { store, server, base, signIn, csrfOf, post } = await site();
  t.after(() => server.close());
  const fc = (await signIn('300000000000000002')).cookie;
  const pilot = (await signIn('300000000000000001')).cookie;
  const fcCsrf = csrfOf(await (await fetch(`${base}/doctrines`, { headers: { cookie: fc } })).text());

  assert.equal((await post('/doctrines', fc, { _csrf: 'wrong', name: 'Ferox fleet' })).status, 403);
  const created = await post('/doctrines', fc, { _csrf: fcCsrf, name: 'Ferox fleet', fleetRole: 'Mainline', description: '' });
  assert.equal(created.status, 303);
  const path = created.headers.get('location');
  const id = Number(path.split('/').pop());
  assert.equal(store.doctrine(GUILD, id).name, 'Ferox fleet');

  const typo = await post(`${path}/fits`, fc, { _csrf: fcCsrf, role: 'DPS', eft: FEROX.replace('Hammerhead II', 'Hammerhed II') });
  assert.equal(typo.status, 400);
  const typoPage = await typo.text();
  assert.match(typoPage, /EVE doesn&#39;t know these names: Hammerhed II/);
  assert.match(typoPage, /Hammerhed II x5/); // the pasted fit is kept in the form

  assert.equal((await post(`${path}/fits`, fc, { _csrf: fcCsrf, role: 'DPS', eft: FEROX.replaceAll('\n', '\r\n') })).status, 303);
  const [fit] = store.doctrineFits({ doctrineId: id });
  assert.equal(fit.ship_type_id, 37480);
  assert.equal(fit.eft, FEROX.trim());

  const page = await (await fetch(`${base}${path}`, { headers: { cookie: pilot } })).text();
  assert.match(page, /images\.evetech\.net\/types\/37480\/icon/);
  assert.match(page, /data-copy="eft-\d+"/);
  assert.match(page, /\[Ferox, Mainline Ferox\]/);
  assert.doesNotMatch(page, /Add a fit/); // members don't see the editor tools

  const pilotCsrf = csrfOf(page);
  assert.equal((await post(`${path}/delete`, pilot, { _csrf: pilotCsrf })).status, 403);
  assert.equal((await post(`${path}/delete`, fc, { _csrf: fcCsrf })).status, 303);
  assert.equal(store.doctrine(GUILD, id), undefined);
});

test('guilds.json doctrines block is validated', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'fw-doctrines-')), 'guilds.json');
  Object.assign(process.env, {
    DISCORD_TOKEN: 'x', EVE_CLIENT_ID: 'x', EVE_CLIENT_SECRET: 'x', CONTACT_EMAIL: 'x',
    EVE_CALLBACK_URL: 'http://localhost:8080/callback', GUILDS_FILE: file, MANAGER_GUILD_ID: '',
  });
  const write = (doctrines) => writeFileSync(file, JSON.stringify({ guilds: { '111111111111111111': { name: 'Test', doctrines } } }));
  write({ viewerRoleIds: ['222222222222222222'] });
  const { config, loadGuilds } = await import('../src/config.js');

  const doctrines = loadGuilds().get('111111111111111111').doctrines;
  assert.deepEqual([...doctrines.viewerRoleIds], ['222222222222222222']);
  assert.equal(doctrines.editorRoleIds.size, 0);
  assert.equal(config.publicUrl, 'http://localhost:8080');

  write({ viewerRoleIds: [], editorRoleIds: [333333333333333333], public: true });
  assert.throws(() => loadGuilds(), (err) =>
    ['unknown field "public"', 'at least one role in viewerRoleIds', 'must be in quotes'].every((s) => err.message.includes(s)));
});
