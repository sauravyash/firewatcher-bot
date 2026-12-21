import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PermissionFlagsBits } from 'discord.js';

// verifier.js loads config.js, which reads .env settings at import time.
const dir = mkdtempSync(join(tmpdir(), 'fw-apps-'));
const file = join(dir, 'guilds.json');
writeFileSync(file, JSON.stringify({ guilds: { '111111111111111111': { name: 'Test' } } }));
Object.assign(process.env, {
  DISCORD_TOKEN: 'x', EVE_CLIENT_ID: 'x', EVE_CLIENT_SECRET: 'x', CONTACT_EMAIL: 'x',
  EVE_CALLBACK_URL: 'http://localhost:8080/callback', GUILDS_FILE: file, MANAGER_GUILD_ID: '',
});
const { Store } = await import('../src/db.js');
const { loadGuilds } = await import('../src/config.js');
const { Verifier } = await import('../src/verifier.js');
const { ApplicationDesk, canReview, checkApplicant, cooldownUntil, unmetRequirements } = await import('../src/applications.js');

const GUILD = '111111111111111111';
const REVIEW_CHANNEL = '222222222222222222';
const FC = '333333333333333333';
const LOGI = '444444444444444444';
const FC_REVIEWER = '555555555555555555';
const VERIFIED = '666666666666666666';
const MEMBER = '700000000000000001';
const REVIEWER = '700000000000000002';
const ALLIANCE = 99014522;

const now = () => Math.floor(Date.now() / 1000);
const writeGuild = (extra) => writeFileSync(file, JSON.stringify({ guilds: { [GUILD]: { name: 'Test', ...extra } } }));
const goodApplications = {
  reviewChannelId: REVIEW_CHANNEL,
  roles: [
    {
      roleId: FC,
      label: 'FC',
      description: 'Lead fleets',
      questions: ['Why do you want to FC?', { label: 'Timezone', long: false, placeholder: 'e.g. EU' }],
      reviewerRoleIds: [FC_REVIEWER],
      requirements: { verified: true, minCharacters: 2, alliances: [ALLIANCE] },
    },
    { roleId: LOGI, label: 'Logi', questions: ['Which logi ships can you fly?'] },
  ],
};

function guildWithApps() {
  writeGuild({ verifiedRoleId: VERIFIED, applications: goodApplications });
  return loadGuilds().get(GUILD);
}

function linkChar(store, discordId, characterId, allianceId = ALLIANCE) {
  store.upsertCharacter({ discordId, characterId, name: `Pilot ${characterId}`, ownerHash: `h${characterId}`, corporationId: 98000001, allianceId });
}

// --- Config ---

test('guilds.json applications block is read with defaults', () => {
  const apps = guildWithApps().applications;
  assert.equal(apps.reviewChannelId, REVIEW_CHANNEL);
  assert.equal(apps.cooldownDays, 7);
  const [fc, logi] = apps.roles;
  assert.deepEqual([...fc.reviewerRoleIds], [FC_REVIEWER]);
  assert.deepEqual(fc.questions, [
    { label: 'Why do you want to FC?', placeholder: '', long: true, required: true },
    { label: 'Timezone', placeholder: 'e.g. EU', long: false, required: true },
  ]);
  assert.deepEqual({ ...fc.requirements, alliances: [...fc.requirements.alliances] },
    { verified: true, minCharacters: 2, corporations: new Set(), alliances: [ALLIANCE] });
  assert.equal(logi.requirements.verified, false);
  assert.equal(logi.reviewerRoleIds.size, 0);
  writeGuild({});
  assert.equal(loadGuilds().get(GUILD).applications, null);
});

test('guilds.json applications block rejects mistakes', () => {
  writeGuild({
    verifiedRoleId: VERIFIED,
    applications: {
      reviewChannelId: 222222222222222222,
      cooldownDays: -1,
      typo: true,
      roles: [
        { roleId: FC, label: 'FC', questions: [], extra: 1 },
        { roleId: FC, label: 'x'.repeat(39), questions: ['a', 'b', 'c', 'd', 'e', 'f'] },
        { roleId: VERIFIED, label: 'Verified', questions: [{ label: 'y'.repeat(46), long: 'yes' }], requirements: { minCharacters: 1.5, colour: 1 } },
      ],
    },
  });
  assert.throws(() => loadGuilds(), (err) => [
    'unknown field "typo"',
    'must be in quotes',
    'cooldownDays',
    'unknown field "extra"',
    'questions must be a list of 1 to 5',
    'already listed at roles[0]',
    'label must be text of 1 to 38',
    "handed out by verification",
    'label must be text of 1 to 45',
    'long must be true or false',
    'minCharacters',
    'unknown field "colour"',
  ].every((s) => err.message.includes(s) || assert.fail(`missing "${s}" in:\n${err.message}`)));
  writeGuild({ applications: { roles: [] } });
  assert.throws(() => loadGuilds(), /at least one role[\s\S]*missing reviewChannelId/);
});

// --- Requirements and cooldown ---

test('unmetRequirements', () => {
  const req = (r) => ({ verified: false, minCharacters: 0, corporations: new Set(), alliances: new Set(), ...r });
  const char = (corporation_id, alliance_id) => ({ corporation_id, alliance_id });
  assert.deepEqual(unmetRequirements(req({}), []), []);
  assert.match(unmetRequirements(req({ verified: true }), [])[0], /\/verify/);
  assert.match(unmetRequirements(req({ alliances: new Set([ALLIANCE]) }), [])[0], /\/verify/); // implies verified
  assert.deepEqual(unmetRequirements(req({ verified: true }), [char(1, 2)]), []);
  assert.match(unmetRequirements(req({ minCharacters: 2 }), [char(1, 2)])[0], /at least 2 characters \(you have 1\)/);
  assert.equal(unmetRequirements(req({ minCharacters: 2, alliances: new Set([ALLIANCE]) }), [char(1, 2)]).length, 2);
  assert.deepEqual(unmetRequirements(req({ alliances: new Set([ALLIANCE]) }), [char(1, 2), char(3, ALLIANCE)]), []);
  assert.deepEqual(unmetRequirements(req({ corporations: new Set([1]) }), [char(1, null)]), []);
});

test('cooldownUntil', () => {
  const t = 1_000_000;
  assert.equal(cooldownUntil(null, 7, t), null);
  assert.equal(cooldownUntil({ decided_at: t - 86_400 }, 7, t), t + 6 * 86_400);
  assert.equal(cooldownUntil({ decided_at: t - 8 * 86_400 }, 7, t), null);
  assert.equal(cooldownUntil({ decided_at: t }, 0, t), null);
});

test('checkApplicant: role, already held, pending, cooldown and requirements', () => {
  const store = new Store(':memory:');
  const g = guildWithApps();
  const check = (roleId, roleIds = new Set()) => checkApplicant(store, g, MEMBER, roleIds, roleId);

  assert.match(check('999999999999999999').error, /isn't open/);
  assert.match(check(LOGI, new Set([LOGI])).error, /already have the \*\*Logi\*\* role/);
  assert.equal(check(LOGI).role.label, 'Logi'); // no requirements
  assert.match(check(FC).error, /\/verify/);
  linkChar(store, MEMBER, 1);
  assert.match(check(FC).error, /at least 2 characters/);
  linkChar(store, MEMBER, 2, 99000001);
  assert.equal(check(FC).role.roleId, FC);

  const app = store.addApplication(GUILD, MEMBER, FC, [{ question: 'q', answer: 'a' }]);
  assert.match(check(FC).error, /waiting for review/);
  assert.equal(store.decideApplication(GUILD, app.id, 'denied', REVIEWER, 'Not yet'), true);
  assert.match(check(FC).error, /was denied\. You can apply again <t:\d+:R>/);
  store.db.prepare('UPDATE applications SET decided_at = ?').run(now() - 8 * 86_400);
  assert.equal(check(FC).role.roleId, FC);
});

// --- Storage ---

test('applications store: no duplicate pending, one decision, grants', () => {
  const store = new Store(':memory:');
  const answers = [{ question: 'Why?', answer: 'Because' }];
  const app = store.addApplication(GUILD, MEMBER, FC, answers);
  assert.deepEqual(app.answers, answers);
  assert.equal(app.status, 'pending');
  assert.equal(store.addApplication(GUILD, MEMBER, FC, answers), null); // already pending
  assert.ok(store.addApplication(GUILD, MEMBER, LOGI, answers)); // another role is fine

  assert.equal(store.decideApplication(GUILD, app.id, 'approved', REVIEWER), true);
  assert.equal(store.decideApplication(GUILD, app.id, 'denied', REVIEWER, 'late'), false); // second reviewer loses
  assert.equal(store.grantedRoles(GUILD, MEMBER).size, 0); // not a grant until the role is added
  store.reopenApplication(GUILD, app.id);
  assert.equal(store.application(GUILD, app.id).status, 'pending');
  store.decideApplication(GUILD, app.id, 'approved', REVIEWER);
  store.markGranted(GUILD, app.id);
  store.reopenApplication(GUILD, app.id); // no effect once granted
  assert.deepEqual([...store.grantedRoles(GUILD, MEMBER)], [FC]);
  assert.equal(store.grantedRoles('999999999999999999', MEMBER).size, 0);

  assert.deepEqual(store.applications(GUILD).map((a) => a.role_id), [LOGI, FC]);
  assert.deepEqual(store.applications(GUILD, { status: 'pending' }).map((a) => a.role_id), [LOGI]);
  assert.equal(store.applications(GUILD, { discordId: REVIEWER }).length, 0);

  store.endGrants(GUILD, MEMBER, FC);
  assert.equal(store.grantedRoles(GUILD, MEMBER).size, 0);
  assert.ok(store.addApplication(GUILD, MEMBER, FC, answers)); // can apply again
});

// --- Role sync ---

/** A member in a fake guild where every role exists. roles.add/remove change the cache like Discord does. */
function fakeClient(roleIds) {
  const roles = new Map(roleIds.map((id) => [id, { id }]));
  const guild = { id: GUILD, roles: { cache: roles } };
  const member = {
    id: MEMBER,
    guild,
    manageable: false,
    roles: {
      cache: new Map(),
      async add(ids) { for (const id of [ids].flat()) this.cache.set(id, roles.get(id)); },
      async remove(ids) { for (const id of [ids].flat()) this.cache.delete(id); },
    },
  };
  guild.members = { fetch: async () => member };
  return { client: { guilds: { fetch: async () => guild } }, member };
}

test('role sync keeps roles granted through applications', async () => {
  const store = new Store(':memory:');
  writeGuild({ applications: goodApplications });
  const guilds = loadGuilds();
  const { client, member } = fakeClient([FC, LOGI]);
  const verifier = new Verifier({ client, store, eve: {}, config: { guilds } });
  linkChar(store, MEMBER, 1, 99000001);
  // Staff point a panel entry for another alliance at the FC role, so the sync now manages FC.
  store.addRoleEntry(GUILD, { kind: 'alliance', eveId: ALLIANCE, name: 'Fireball.', ticker: 'FIRE', roleId: FC }, { id: REVIEWER, name: 'r' });

  await member.roles.add(FC);
  await verifier.syncMemberIn(guilds.get(GUILD), MEMBER);
  assert.equal(member.roles.cache.has(FC), false, 'without a grant the sync removes it');

  const app = store.addApplication(GUILD, MEMBER, FC, []);
  store.decideApplication(GUILD, app.id, 'approved', REVIEWER);
  await member.roles.add(FC);
  store.markGranted(GUILD, app.id);
  await verifier.syncMemberIn(guilds.get(GUILD), MEMBER);
  assert.equal(member.roles.cache.has(FC), true, 'a granted role survives the sync');

  // Staff take the role away in Discord: the grant ends, and the sync manages the role again.
  await member.roles.remove(FC);
  await verifier.syncMemberIn(guilds.get(GUILD), MEMBER);
  assert.equal(store.grantedRoles(GUILD, MEMBER).size, 0);
  assert.equal(member.roles.cache.has(FC), false, 'the sync never adds a granted role back');
});

// --- Reviewing ---

function interactionBase({ userId = REVIEWER, roles = [], manageGuild = false } = {}) {
  const replies = [];
  return {
    replies,
    guildId: GUILD,
    user: { id: userId, username: 'someone' },
    member: { roles },
    memberPermissions: { has: (bit) => manageGuild && bit === PermissionFlagsBits.ManageGuild },
    isChatInputCommand: () => false,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    reply: async (r) => replies.push(['reply', r]),
    deferReply: async () => replies.push(['defer']),
    deferUpdate: async () => replies.push(['deferUpdate']),
    editReply: async (r) => replies.push(['edit', r]),
    followUp: async (r) => replies.push(['followUp', r]),
    showModal: async (m) => replies.push(['modal', m.toJSON()]),
  };
}

test('canReview: reviewer roles or Manage Server', () => {
  const fc = guildWithApps().applications.roles[0];
  assert.equal(canReview(interactionBase({ roles: [FC_REVIEWER] }), fc), true);
  assert.equal(canReview(interactionBase({ roles: [LOGI] }), fc), false);
  assert.equal(canReview(interactionBase({ manageGuild: true }), fc), true);
  assert.equal(canReview(interactionBase({ roles: [FC_REVIEWER] }), undefined), false);
});

test('apply, review and approve end to end', async () => {
  const store = new Store(':memory:');
  writeGuild({ applications: goodApplications });
  const guilds = loadGuilds();
  const { client, member } = fakeClient([FC, LOGI]);
  const sent = [];
  const dms = [];
  client.channels = { fetch: async () => ({ id: REVIEW_CHANNEL, send: async (m) => (sent.push(m), { id: '900000000000000001' }) }) };
  client.users = { fetch: async (id) => ({ send: async (m) => dms.push([id, m]) }) };
  client.guilds.cache = new Map();
  const verifier = new Verifier({ client, store, eve: {}, config: { guilds } });
  const desk = new ApplicationDesk({ client, store, eve: { ticker: async () => 'FIRE' }, verifier });
  linkChar(store, MEMBER, 1);
  linkChar(store, MEMBER, 2);

  // Picking FC opens the form with its questions.
  const pick = { ...interactionBase({ userId: MEMBER }), customId: 'apply:pick', values: [FC], isStringSelectMenu: () => true };
  await desk.handleInteraction(pick);
  const [kind, modal] = pick.replies[0];
  assert.equal(kind, 'modal');
  assert.equal(modal.custom_id, `apply:form:${FC}`);
  assert.deepEqual(modal.components.map((r) => r.components[0].label), ['Why do you want to FC?', 'Timezone']);

  // Sending it posts the review message.
  const answers = { q0: ' I like broadcasting ', q1: 'EU' };
  const submit = {
    ...interactionBase({ userId: MEMBER }),
    customId: `apply:form:${FC}`,
    isModalSubmit: () => true,
    fields: { getTextInputValue: (id) => answers[id] },
  };
  await desk.handleInteraction(submit);
  assert.match(submit.replies.at(-1)[1], /sent to the reviewers/);
  const [app] = store.applications(GUILD);
  assert.deepEqual(app.answers, [{ question: 'Why do you want to FC?', answer: 'I like broadcasting' }, { question: 'Timezone', answer: 'EU' }]);
  assert.equal(app.review_message_id, '900000000000000001');
  const review = sent[0].embeds[0].toJSON();
  assert.equal(review.title, `FC application #${app.id}`);
  assert.match(review.fields.at(-1).value, /Pilot 1\*\* \[FIRE\] <FIRE>/);
  assert.deepEqual(sent[0].components[0].toJSON().components.map((b) => b.custom_id), [`apply:approve:${app.id}`, `apply:deny:${app.id}`]);

  // Only FC reviewers decide, never the applicant.
  const button = (opts) => ({
    ...interactionBase(opts), customId: `apply:approve:${app.id}`, isButton: () => true, message: { embeds: [review] },
  });
  const outsider = button({ roles: [LOGI] });
  await desk.handleInteraction(outsider);
  assert.match(outsider.replies[0][1].content, /Only reviewers for \*\*FC\*\*/);
  const self = button({ userId: MEMBER, manageGuild: true });
  await desk.handleInteraction(self);
  assert.match(self.replies[0][1].content, /your own application/);

  const approve = button({ roles: [FC_REVIEWER] });
  await desk.handleInteraction(approve);
  assert.equal(member.roles.cache.has(FC), true);
  assert.deepEqual([...store.grantedRoles(GUILD, MEMBER)], [FC]);
  assert.match(dms[0][1], /approved/);
  const edited = approve.replies.at(-1)[1];
  assert.deepEqual(edited.components, []);
  assert.match(edited.embeds[0].toJSON().fields.at(-1).value, /Approved by <@700000000000000002>/);

  const again = button({ roles: [FC_REVIEWER] });
  await desk.handleInteraction(again);
  assert.match(again.replies[0][1].content, /already approved/);
});

test('deny asks for a reason and DMs it', async () => {
  const store = new Store(':memory:');
  writeGuild({ applications: goodApplications });
  const guilds = loadGuilds();
  const { client } = fakeClient([FC, LOGI]);
  const dms = [];
  client.users = { fetch: async (id) => ({ send: async (m) => dms.push([id, m]) }) };
  client.guilds.cache = new Map();
  const verifier = new Verifier({ client, store, eve: {}, config: { guilds } });
  const desk = new ApplicationDesk({ client, store, eve: {}, verifier });
  const app = store.addApplication(GUILD, MEMBER, LOGI, [{ question: 'Ships?', answer: 'None' }]);
  const message = { embeds: [{ title: `Logi application #${app.id}`, fields: [] }] };

  const deny = { ...interactionBase({ manageGuild: true }), customId: `apply:deny:${app.id}`, isButton: () => true, message };
  await desk.handleInteraction(deny);
  assert.equal(deny.replies[0][1].custom_id, `apply:reason:${app.id}`);

  const reason = {
    ...interactionBase({ manageGuild: true }),
    customId: `apply:reason:${app.id}`,
    isModalSubmit: () => true,
    message,
    fields: { getTextInputValue: () => 'Train Guardian first' },
  };
  await desk.handleInteraction(reason);
  const saved = store.application(GUILD, app.id);
  assert.equal(saved.status, 'denied');
  assert.equal(saved.reason, 'Train Guardian first');
  assert.match(dms[0][1], /denied\.\n> Train Guardian first/);
  assert.match(reason.replies.at(-1)[1].embeds[0].toJSON().fields[0].value, /Denied by[\s\S]*Train Guardian first/);
  assert.equal(store.grantedRoles(GUILD, MEMBER).size, 0);
});
