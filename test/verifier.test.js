import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// verifier.js loads config.js, which reads .env settings at import time.
const GUILD = '111111111111111111';
const MEMBER = '700000000000000001';
const CORP_ROLE = '222222222222222222';
const AMARR = '333333333333333333';
const GALLENTE = '444444444444444444';
const file = join(mkdtempSync(join(tmpdir(), 'fw-verifier-')), 'guilds.json');
writeFileSync(file, JSON.stringify({
  guilds: {
    [GUILD]: {
      name: 'Test', amarrMilitiaRoleId: AMARR, gallenteMilitiaRoleId: GALLENTE,
      corpRoles: [{ name: 'Corp', roleId: CORP_ROLE, corporations: [98000001] }],
    },
  },
}));
Object.assign(process.env, {
  DISCORD_TOKEN: 'x', EVE_CLIENT_ID: 'x', EVE_CLIENT_SECRET: 'x', CONTACT_EMAIL: 'x',
  EVE_CALLBACK_URL: 'http://localhost:8080/callback', GUILDS_FILE: file, MANAGER_GUILD_ID: '',
});
const { Store } = await import('../src/db.js');
const { loadGuilds } = await import('../src/config.js');
const { EveClient } = await import('../src/eve.js');
const { Verifier } = await import('../src/verifier.js');

const AMARR_EMPIRE = 500003;
const DELETED_CORP = 1000001; // where ESI's affiliation lookup puts deleted characters

/** A member with a live main (1) and an alt (2), and an ESI whose reply for the alt is `altError`. */
function setup(altError, altCorp, heldRoles) {
  const store = new Store(':memory:');
  const link = (characterId, corporationId) =>
    store.upsertCharacter({ discordId: MEMBER, characterId, name: `Pilot ${characterId}`, ownerHash: `h${characterId}`, corporationId, allianceId: null });
  link(1, 98000001);
  link(2, altCorp);

  const eve = new EveClient({ clientId: 'x', clientSecret: 'x', callbackUrl: 'http://localhost/callback', contactEmail: 'x' });
  eve.esi = async (path) => {
    if (path === '/characters/1/') return { faction_id: AMARR_EMPIRE };
    if (path === '/characters/2/') throw Object.assign(new Error(`ESI ${path} failed: ${altError}`), { status: altError });
    return {};
  };

  const cache = new Map(heldRoles.map((id) => [id, { id }]));
  const guild = { id: GUILD, roles: { cache: new Map() } };
  const member = {
    id: MEMBER, guild, manageable: false,
    roles: {
      cache,
      add: async (ids) => ids.forEach((id) => cache.set(id, { id })),
      remove: async (ids) => ids.forEach((id) => cache.delete(id)),
    },
  };
  guild.members = { fetch: async () => member };
  const guilds = loadGuilds();
  const verifier = new Verifier({ client: { guilds: { fetch: async () => guild } }, store, eve, config: { guilds } });
  return { sync: () => verifier.syncMemberIn(guilds.get(GUILD), MEMBER), cache };
}

test('a deleted alt is skipped and the member still syncs from their other characters', async () => {
  const { sync, cache } = setup(404, DELETED_CORP, [GALLENTE]);
  await sync();
  assert.deepEqual([...cache.keys()].sort(), [CORP_ROLE, AMARR].sort()); // gained the main's roles, lost the stale one
});

test('an ESI outage still stops the sync, so no roles are taken away on bad data', async () => {
  const { sync, cache } = setup(503, 98000001, [GALLENTE]);
  await assert.rejects(sync(), { status: 503 });
  assert.deepEqual([...cache.keys()], [GALLENTE]);
});
