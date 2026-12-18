import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// vault.js imports the verifier, which loads config.js, which reads .env settings at import time.
const dir = mkdtempSync(join(tmpdir(), 'fw-vault-'));
writeFileSync(join(dir, 'guilds.json'), JSON.stringify({ guilds: { '111111111111111111': { name: 'Test' } } }));
Object.assign(process.env, {
  DISCORD_TOKEN: 'x', EVE_CLIENT_ID: 'x', EVE_CLIENT_SECRET: 'x', CONTACT_EMAIL: 'x',
  EVE_CALLBACK_URL: 'http://localhost:8080/callback', GUILDS_FILE: join(dir, 'guilds.json'), MANAGER_GUILD_ID: '',
});
const { Store } = await import('../src/db.js');
const { TokenRevokedError } = await import('../src/eve.js');
const { LinkError } = await import('../src/verifier.js');
const { DIRECTOR_SCOPES, TokenVault, decryptSecret, encryptSecret } = await import('../src/vault.js');

const KEY = randomBytes(32);
const CHAR = 2112000001;
const OWNER = 'owner-hash-1';

test('secrets round-trip and are tied to their character', () => {
  const blob = encryptSecret(KEY, CHAR, 'refresh-abc');
  assert.notEqual(blob, encryptSecret(KEY, CHAR, 'refresh-abc')); // fresh IV each time
  assert.equal(decryptSecret(KEY, CHAR, blob), 'refresh-abc');
  assert.throws(() => decryptSecret(KEY, CHAR + 1, blob)); // copied onto another character
  assert.throws(() => decryptSecret(randomBytes(32), CHAR, blob)); // wrong key
  const [iv, tag, data] = blob.split('.');
  assert.throws(() => decryptSecret(KEY, CHAR, [iv, tag, `A${data.slice(1)}`].join('.'))); // tampered
});

test('an old database gains the pending login purpose column', () => {
  const file = join(dir, 'old.db');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE pending_logins (state TEXT PRIMARY KEY, discord_id TEXT NOT NULL, created_at INTEGER NOT NULL)');
  old.prepare('INSERT INTO pending_logins VALUES (?, ?, ?)').run('s1', 'd1', Math.floor(Date.now() / 1000));
  old.close();
  const store = new Store(file);
  assert.deepEqual(store.popPending('s1'), { discordId: 'd1', purpose: 'verify' });
  store.addPending('s2', 'd2', 'esi');
  assert.deepEqual(store.popPending('s2'), { discordId: 'd2', purpose: 'esi' });
  assert.equal(store.popPending('s2'), null); // single use
});

function setup({ refresh } = {}) {
  const store = new Store(':memory:');
  store.upsertCharacter({ discordId: 'd1', characterId: CHAR, name: 'Director Dan', ownerHash: OWNER, corporationId: 1, allianceId: 2 });
  const dms = [];
  const client = { users: { fetch: async (id) => ({ send: async (text) => dms.push([id, text]) }) } };
  const eve = { refresh: refresh ?? (async () => { throw new Error('unexpected refresh'); }) };
  const vault = new TokenVault({ client, store, eve, verifier: {}, key: KEY });
  return { store, vault, dms };
}

const login = (overrides = {}) => ({
  characterId: CHAR, name: 'Director Dan', ownerHash: OWNER, scopes: [...DIRECTOR_SCOPES],
  accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: Math.floor(Date.now() / 1000) + 1200, ...overrides,
});

test('addFromLogin checks the character, then stores the token encrypted', async () => {
  const { store, vault } = setup();
  await assert.rejects(vault.addFromLogin('someone-else', login()), LinkError);
  await assert.rejects(vault.addFromLogin('d1', login({ ownerHash: 'other' })), LinkError);
  await assert.rejects(vault.addFromLogin('d1', login({ scopes: ['publicData'] })), LinkError);
  await assert.rejects(vault.addFromLogin('d1', login({ characterId: 999, name: 'Stranger' })), LinkError);

  assert.match(await vault.addFromLogin('d1', login()), /Saved a director login for Director Dan/);
  const row = store.token(CHAR);
  assert.equal(row.status, 'ok');
  assert.ok(!row.refresh_token.includes('refresh-1'));
  assert.equal(decryptSecret(KEY, CHAR, row.refresh_token), 'refresh-1');
  assert.equal(await vault.accessToken(CHAR), 'access-1'); // fresh from the login, no refresh needed
  assert.equal(vault.logins(DIRECTOR_SCOPES[1]).length, 1);
});

test('accessToken refreshes once for concurrent callers and saves the rotated token', async () => {
  let calls = 0;
  const { store, vault } = setup({
    refresh: async (token) => {
      calls += 1;
      assert.equal(token, 'refresh-1');
      await new Promise((r) => setTimeout(r, 10));
      return { characterId: CHAR, ownerHash: OWNER, accessToken: 'access-2', refreshToken: 'refresh-2', expiresAt: Math.floor(Date.now() / 1000) + 1200 };
    },
  });
  await vault.addFromLogin('d1', login({ expiresAt: 0 })); // already expired
  const [a, b] = await Promise.all([vault.accessToken(CHAR), vault.accessToken(CHAR)]);
  assert.deepEqual([a, b, calls], ['access-2', 'access-2', 1]);
  assert.equal(decryptSecret(KEY, CHAR, store.token(CHAR).refresh_token), 'refresh-2');
});

test('a refused or transferred login is marked dead and its owner told', async () => {
  for (const refresh of [
    async () => { throw new TokenRevokedError('invalid_grant'); },
    async () => ({ characterId: CHAR, ownerHash: 'new-owner', accessToken: 'x', refreshToken: 'y', expiresAt: 9e9 }),
  ]) {
    const { store, vault, dms } = setup({ refresh });
    await vault.addFromLogin('d1', login({ expiresAt: 0 }));
    await assert.rejects(vault.accessToken(CHAR), TokenRevokedError);
    assert.equal(store.token(CHAR).status, 'dead');
    assert.equal(dms.length, 1);
    assert.equal(dms[0][0], 'd1');
    await assert.rejects(vault.accessToken(CHAR), TokenRevokedError); // no second refresh attempt or DM
    assert.equal(dms.length, 1);
    assert.equal(vault.logins(DIRECTOR_SCOPES[0]).length, 0);
  }
});

test('a temporary EVE failure leaves the login working', async () => {
  const { store, vault, dms } = setup({ refresh: async () => { throw new Error('EVE token request failed: 503'); } });
  await vault.addFromLogin('d1', login({ expiresAt: 0 }));
  await assert.rejects(vault.accessToken(CHAR), /503/);
  assert.equal(store.token(CHAR).status, 'ok');
  assert.equal(dms.length, 0);
});

test('logins are deleted with their character or when it changes hands', () => {
  const { store } = setup();
  const save = () => store.saveToken({ characterId: CHAR, discordId: 'd1', scopes: DIRECTOR_SCOPES, refreshToken: 'enc' });
  const relink = (discordId, ownerHash) =>
    store.upsertCharacter({ discordId, characterId: CHAR, name: 'Director Dan', ownerHash, corporationId: 1, allianceId: 2 });

  save();
  relink('d1', OWNER); // re-verifying the same character keeps it
  assert.ok(store.token(CHAR));
  relink('d2', OWNER); // another Discord account
  assert.equal(store.token(CHAR), undefined);

  relink('d1', OWNER);
  save();
  relink('d1', 'sold'); // another EVE account
  assert.equal(store.token(CHAR), undefined);

  relink('d1', OWNER);
  save();
  store.removeCharacter('d1', CHAR);
  assert.equal(store.token(CHAR), undefined);
});

test('TOKEN_KEY must be 32 bytes of base64', async () => {
  process.env.TOKEN_KEY = randomBytes(16).toString('base64');
  await assert.rejects(import('../src/config.js?short'), /TOKEN_KEY must be 32 random bytes/);
  process.env.TOKEN_KEY = KEY.toString('base64');
  const { config } = await import('../src/config.js?good');
  assert.ok(config.tokenKey.equals(KEY));
  delete process.env.TOKEN_KEY;
});
