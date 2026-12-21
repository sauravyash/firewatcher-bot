import { readFileSync } from 'node:fs';

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name} (see .env.example)`);
  return value;
}

function idList(value) {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// EVE faction ids. Faction warfare pairs the empires into two warzone sides; the pirate factions
// fight the empires on their own.
const CALDARI_STATE = 500001;
const MINMATAR_REPUBLIC = 500002;
const AMARR_EMPIRE = 500003;
const GALLENTE_FEDERATION = 500004;
const GURISTAS_PIRATES = 500010;
const ANGEL_CARTEL = 500011;

// Settings key → the militia factions that earn that role.
const MILITIA_ROLES = {
  amarrMilitiaRoleId: [AMARR_EMPIRE, CALDARI_STATE],
  gallenteMilitiaRoleId: [GALLENTE_FEDERATION, MINMATAR_REPUBLIC],
  amarrRoleId: [AMARR_EMPIRE],
  caldariRoleId: [CALDARI_STATE],
  gallenteRoleId: [GALLENTE_FEDERATION],
  minmatarRoleId: [MINMATAR_REPUBLIC],
  guristasRoleId: [GURISTAS_PIRATES],
  angelRoleId: [ANGEL_CARTEL],
};

const GUILD_KEYS = [
  'name', 'verifiedRoleId', 'corpRoles', 'allianceRoles', 'corpMemberRoleId', 'allowedCorporations',
  'allowedAlliances', ...Object.keys(MILITIA_ROLES), 'rolesFrom', 'setNicknames', 'nickFormat',
  'verifyChannelId', 'verifyPanelChannels', 'sov', 'applications', 'fleets', 'mining', 'doctrines',
];

const SOV_KEYS = ['allianceIds', 'alertChannelId', 'timerChannelId', 'pingRoleId', 'opsRoleIds', 'directorRoleIds', 'admWarnBelow'];

const DOCTRINE_KEYS = ['viewerRoleIds', 'editorRoleIds'];
const MINING_KEYS = ['corporationIds', 'channelId', 'moonChannelId', 'pingRoleId', 'monthlyResults', 'top'];

const APPLICATION_KEYS = ['reviewChannelId', 'cooldownDays', 'roles'];
const APPLICATION_ROLE_KEYS = ['roleId', 'label', 'description', 'questions', 'reviewerRoleIds', 'requirements'];
const QUESTION_KEYS = ['label', 'placeholder', 'long', 'required'];
const REQUIREMENT_KEYS = ['verified', 'minCharacters', 'corporations', 'alliances'];

const FLEET_KEYS = ['channelId', 'pingRoleId', 'fcRoleIds'];

const DISCORD_ID = /^\d{17,20}$/;

/** Collects every problem instead of stopping at the first, so a bad edit can be fixed in one pass. */
class Problems {
  list = [];

  add(at, message) {
    this.list.push(`${at}: ${message}`);
  }

  isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  /** Flags misspelled or unknown fields, which would otherwise be silently ignored. */
  knownKeys(at, obj, keys) {
    if (!this.isObject(obj)) {
      this.add(at, 'must be an object { ... }');
      return false;
    }
    for (const key of Object.keys(obj)) {
      if (!keys.includes(key)) this.add(at, `unknown field "${key}" (expected one of: ${keys.join(', ')})`);
    }
    return true;
  }

  discordId(at, obj, key, { optional = false } = {}) {
    const value = obj[key];
    if (value == null || value === '') {
      if (!optional) this.add(at, `missing ${key}`);
      return null;
    }
    // Discord ids are too big for JSON numbers, which silently round them.
    if (typeof value === 'number') {
      this.add(at, `${key} must be in quotes (${value} may already be rounded; copy the id from Discord again)`);
      return null;
    }
    if (typeof value !== 'string' || !DISCORD_ID.test(value)) {
      this.add(at, `${key} must be a Discord id written as a string, e.g. "123456789012345678"`);
      return null;
    }
    return value;
  }

  discordIds(at, obj, key) {
    const value = obj[key] ?? [];
    if (!Array.isArray(value) && typeof value !== 'string') {
      this.add(at, `${key} must be a list of Discord ids, e.g. ["123456789012345678"]`);
      return new Set();
    }
    const list = Array.isArray(value) ? value : idList(value);
    return new Set(list.map((v, i) => this.discordId(at, { [`${key}[${i}]`]: v }, `${key}[${i}]`)).filter(Boolean));
  }

  eveId(at, value) {
    const id = Number(value);
    if (!/^\d+$/.test(String(value ?? '')) || !Number.isSafeInteger(id) || id === 0) {
      this.add(at, `${JSON.stringify(value)} is not an EVE id (a whole number)`);
      return null;
    }
    return id;
  }

  eveIds(at, obj, key) {
    const value = obj[key] ?? [];
    if (!Array.isArray(value) && typeof value !== 'string') {
      this.add(at, `${key} must be a list of EVE ids`);
      return new Set();
    }
    const list = Array.isArray(value) ? value : idList(value);
    return new Set(list.map((v) => this.eveId(`${at} → ${key}`, v)).filter((id) => id !== null));
  }

  /** Throws one error listing everything wrong. */
  check(source) {
    if (this.list.length) throw new Error(`${source} has problems:\n  - ${this.list.join('\n  - ')}`);
  }
}

/**
 * Turns one server's raw settings (from guilds.json or the single-server .env variables) into the
 * shape the verifier uses. `where` names the source in error messages.
 */
function guildConfig(guildId, raw, where, p) {
  const optional = { optional: true };
  if (!DISCORD_ID.test(guildId)) p.add(where, `"${guildId}" is not a Discord server id`);
  if (!p.knownKeys(where, raw, GUILD_KEYS)) return null;

  // One role per corp or group of corps/alliances: [{ name, roleId, corporations, alliances }].
  const corpRoles = [];
  if (raw.corpRoles != null && !Array.isArray(raw.corpRoles)) p.add(where, 'corpRoles must be a list [ ... ]');
  (Array.isArray(raw.corpRoles) ? raw.corpRoles : []).forEach((r, i) => {
    const at = `${where} → corpRoles[${i}]${typeof r?.name === 'string' ? ` (${r.name})` : ''}`;
    if (!p.knownKeys(at, r, ['name', 'roleId', 'corporations', 'alliances'])) return;
    const rule = {
      name: r.name || `corpRoles[${i}]`,
      roleId: p.discordId(at, r, 'roleId'),
      corporations: p.eveIds(at, r, 'corporations'),
      alliances: p.eveIds(at, r, 'alliances'),
    };
    if (!rule.corporations.size && !rule.alliances.size) p.add(at, 'list at least one id in corporations or alliances');
    corpRoles.push(rule);
  });

  // Shorthand for one role per alliance: [{ name, allianceId, roleId }]. Several alliances may share a
  // role, and one alliance may earn several roles (e.g. its own role plus a friendlies role).
  const seenAlliances = new Map();
  if (raw.allianceRoles != null && !Array.isArray(raw.allianceRoles)) p.add(where, 'allianceRoles must be a list [ ... ]');
  (Array.isArray(raw.allianceRoles) ? raw.allianceRoles : []).forEach((r, i) => {
    const at = `${where} → allianceRoles[${i}]${typeof r?.name === 'string' ? ` (${r.name})` : ''}`;
    if (!p.knownKeys(at, r, ['name', 'allianceId', 'roleId'])) return;
    const allianceId = p.eveId(`${at} → allianceId`, r.allianceId);
    const roleId = p.discordId(at, r, 'roleId');
    if (allianceId === null) return;
    // Only the same alliance and role twice is a mistake.
    const key = `${allianceId}:${roleId}`;
    if (seenAlliances.has(key)) {
      p.add(at, `alliance ${allianceId} with this role is already listed at allianceRoles[${seenAlliances.get(key)}]`);
      return;
    }
    seenAlliances.set(key, i);
    corpRoles.push({ name: r.name || `allianceRoles[${i}]`, roleId, corporations: new Set(), alliances: new Set([allianceId]) });
  });

  // The original single corp member role. With no corps or alliances listed, everyone qualifies.
  const corpMemberRoleId = p.discordId(where, raw, 'corpMemberRoleId', optional);
  if (corpMemberRoleId) {
    corpRoles.push({
      name: 'corp member',
      roleId: corpMemberRoleId,
      corporations: p.eveIds(where, raw, 'allowedCorporations'),
      alliances: p.eveIds(where, raw, 'allowedAlliances'),
    });
  }

  if (raw.rolesFrom != null && raw.rolesFrom !== '' && !['any', 'main'].includes(raw.rolesFrom)) {
    p.add(where, 'rolesFrom must be "any" or "main"');
  }
  if (raw.setNicknames != null && ![true, false, 'true', 'false', ''].includes(raw.setNicknames)) {
    p.add(where, 'setNicknames must be true or false');
  }
  if (raw.nickFormat != null && typeof raw.nickFormat !== 'string') p.add(where, 'nickFormat must be text');

  const guild = {
    guildId,
    name: raw.name || guildId,

    // Optional: given to anyone with at least one linked character.
    verifiedRoleId: p.discordId(where, raw, 'verifiedRoleId', optional),
    // Each given if a character is in one of the rule's corps or alliances.
    corpRoles,
    // Optional faction warfare roles: given if a character's corp is enlisted with one of the factions.
    // Independent of the corp roles, so allies and other FW pilots get them too.
    militiaRoles: Object.entries(MILITIA_ROLES)
      .map(([key, factions]) => ({ roleId: p.discordId(where, raw, key, optional), factions: new Set(factions) }))
      .filter((r) => r.roleId),
    // "any": a role applies if ANY linked character qualifies. "main": only the main counts.
    rolesFrom: raw.rolesFrom === 'main' ? 'main' : 'any',

    setNicknames: raw.setNicknames !== false && raw.setNicknames !== 'false',
    // Placeholders: {name} {corp} {alliance}. Empty [] brackets are stripped.
    nickFormat: raw.nickFormat || '[{corp}] {name}',

    // Optional: messages here from members with no linked character get a reply with the verify button.
    verifyChannelId: p.discordId(where, raw, 'verifyChannelId', optional),
    // Optional: channels where the verify panel is kept as the latest message.
    verifyPanelChannels: p.discordIds(where, raw, 'verifyPanelChannels'),

    // Optional: sov alerts and the timer board (see sovConfig).
    sov: sovConfig(raw.sov, `${where} → sov`, p),

    // Optional: mining leaderboard and moon chunk alerts (see miningConfig).
    mining: miningConfig(raw.mining, `${where} → mining`, p),
    // Optional: the fleet calendar (see fleetsConfig).
    fleets: fleetsConfig(raw.fleets, `${where} → fleets`, p),
    // Optional: the doctrine pages and /doctrines (see doctrinesConfig).
    doctrines: doctrinesConfig(raw.doctrines, `${where} → doctrines`, p),
  };
  // Optional: roles members apply for, reviewed by staff. The sync hands out and takes away the
  // verified, corp and militia roles by itself, so applying for one of those would fight it.
  const syncedRoles = new Set([guild.verifiedRoleId, ...guild.corpRoles.map((r) => r.roleId), ...guild.militiaRoles.map((r) => r.roleId)]);
  guild.applications = applicationsConfig(raw.applications, `${where} → applications`, p, syncedRoles);
  return guild;
}

/**
 * Optional role applications for a server: roles members apply for with /apply, and who reviews them.
 * Null when the server has no "applications" block. Discord's own limits are checked here so a bad
 * setting shows up at startup rather than as a failed modal: 25 options in a select menu, 5 inputs
 * in a modal, 45 characters in a modal title or input label.
 */
function applicationsConfig(raw, at, p, syncedRoles) {
  if (raw == null) return null;
  if (!p.knownKeys(at, raw, APPLICATION_KEYS)) return null;
  let cooldownDays = 7;
  if (raw.cooldownDays != null) {
    cooldownDays = raw.cooldownDays;
    if (typeof cooldownDays !== 'number' || cooldownDays < 0 || cooldownDays > 365) {
      p.add(at, 'cooldownDays must be a number of days from 0 (no wait) to 365');
    }
  }
  const roles = [];
  if (!Array.isArray(raw.roles) || !raw.roles.length) p.add(at, 'roles must be a list with at least one role [ { ... } ]');
  else if (raw.roles.length > 25) p.add(at, 'at most 25 roles (the most a Discord select menu can show)');
  const seen = new Map();
  (Array.isArray(raw.roles) ? raw.roles : []).forEach((r, i) => {
    const where = `${at} → roles[${i}]${typeof r?.label === 'string' ? ` (${r.label})` : ''}`;
    if (!p.knownKeys(where, r, APPLICATION_ROLE_KEYS)) return;
    const roleId = p.discordId(where, r, 'roleId');
    if (roleId && seen.has(roleId)) p.add(where, `this role is already listed at roles[${seen.get(roleId)}]`);
    if (roleId) seen.set(roleId, i);
    if (roleId && syncedRoles.has(roleId)) {
      p.add(where, 'this role is handed out by verification (verifiedRoleId, corp, alliance or militia roles), so it can\'t also be applied for');
    }
    if (typeof r.label !== 'string' || !r.label.trim() || r.label.length > 38) p.add(where, 'label must be text of 1 to 38 characters');
    if (r.description != null && (typeof r.description !== 'string' || r.description.length > 100)) {
      p.add(where, 'description must be text of up to 100 characters');
    }
    roles.push({
      roleId,
      label: typeof r.label === 'string' ? r.label.trim() : '',
      description: typeof r.description === 'string' ? r.description : '',
      questions: questionsConfig(r.questions, where, p),
      // Who can approve or deny. Members with Manage Server always can.
      reviewerRoleIds: p.discordIds(where, r, 'reviewerRoleIds'),
      requirements: requirementsConfig(r.requirements, `${where} → requirements`, p),
    });
  });
  return {
    // Where applications are posted for review.
    reviewChannelId: p.discordId(at, raw, 'reviewChannelId'),
    // How long after a denial before the member can apply for the same role again.
    cooldownDays,
    roles,
  };
}

/** Each question is text, or { label, placeholder, long, required }. */
function questionsConfig(raw, at, p) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 5) {
    p.add(at, 'questions must be a list of 1 to 5 questions (a Discord form holds at most 5)');
    return [];
  }
  return raw.map((q, i) => {
    const where = `${at} → questions[${i}]`;
    const question = typeof q === 'string' ? { label: q } : q;
    if (!p.knownKeys(where, question, QUESTION_KEYS)) return { label: '', placeholder: '', long: true, required: true };
    if (typeof question.label !== 'string' || !question.label.trim() || question.label.length > 45) {
      p.add(where, 'label must be text of 1 to 45 characters');
    }
    if (question.placeholder != null && (typeof question.placeholder !== 'string' || question.placeholder.length > 100)) {
      p.add(where, 'placeholder must be text of up to 100 characters');
    }
    for (const key of ['long', 'required']) {
      if (question[key] != null && typeof question[key] !== 'boolean') p.add(where, `${key} must be true or false`);
    }
    return {
      label: String(question.label ?? '').trim(),
      placeholder: question.placeholder ?? '',
      // A multi-line box. Short answers are one line.
      long: question.long !== false,
      required: question.required !== false,
    };
  });
}

/** What an applicant must meet before the form opens. No block: anyone can apply. */
function requirementsConfig(raw, at, p) {
  const none = { verified: false, minCharacters: 0, corporations: new Set(), alliances: new Set() };
  if (raw == null) return none;
  if (!p.knownKeys(at, raw, REQUIREMENT_KEYS)) return none;
  if (raw.verified != null && typeof raw.verified !== 'boolean') p.add(at, 'verified must be true or false');
  const minCharacters = raw.minCharacters ?? 0;
  if (!Number.isInteger(minCharacters) || minCharacters < 0 || minCharacters > 50) {
    p.add(at, 'minCharacters must be a whole number from 0 to 50');
  }
  return {
    verified: raw.verified === true,
    minCharacters: Number.isInteger(minCharacters) ? minCharacters : 0,
    // At least one linked character in one of these. Neither listed: any corp or alliance.
    corporations: p.eveIds(at, raw, 'corporations'),
    alliances: p.eveIds(at, raw, 'alliances'),
  };
}

/**
 * Optional doctrine fits on the website for a server's members. Null when the server has no "doctrines"
 * block. Fits tell hostiles what the alliance flies, so the pages are never public: viewerRoleIds is required.
 */
function doctrinesConfig(raw, at, p) {
  if (raw == null) return null;
  if (!p.knownKeys(at, raw, DOCTRINE_KEYS)) return null;
  const viewerRoleIds = p.discordIds(at, raw, 'viewerRoleIds');
  if (!viewerRoleIds.size) p.add(at, 'list at least one role in viewerRoleIds (for example the Member role)');
  return {
    // Who can see the doctrines.
    viewerRoleIds,
    // Who can add, edit and remove doctrines and fits. Members with Manage Server always can.
    editorRoleIds: p.discordIds(at, raw, 'editorRoleIds'),
  };
}

/**
 * Optional sov alerts for a server: campaigns against, and ADM of, the listed alliances' sov structures,
 * plus a timer board. Null when the server has no "sov" block.
 */
function sovConfig(raw, at, p) {
  if (raw == null) return null;
  if (!p.knownKeys(at, raw, SOV_KEYS)) return null;
  const allianceIds = p.eveIds(at, raw, 'allianceIds');
  if (!allianceIds.size) p.add(at, 'list at least one alliance in allianceIds');
  const alertChannelId = p.discordId(at, raw, 'alertChannelId');
  let admWarnBelow = 2;
  if (raw.admWarnBelow != null) {
    admWarnBelow = Number(raw.admWarnBelow);
    if (typeof raw.admWarnBelow !== 'number' || admWarnBelow < 0 || admWarnBelow > 6) {
      p.add(at, 'admWarnBelow must be a number from 0 (off) to 6');
    }
  }
  return {
    allianceIds,
    // Campaigns, systems gained or lost, and ADM warnings.
    alertChannelId,
    // The timer board and timer pings. Defaults to the alert channel.
    timerChannelId: p.discordId(at, raw, 'timerChannelId', { optional: true }) ?? alertChannelId,
    // Optional: mentioned on campaigns, lost systems and timer pings.
    pingRoleId: p.discordId(at, raw, 'pingRoleId', { optional: true }),
    // Who can use /timer and /sov. Empty: only members with Manage Server.
    opsRoleIds: p.discordIds(at, raw, 'opsRoleIds'),
    // Who can add a director login with /esi add. Empty: the opsRoleIds.
    directorRoleIds: p.discordIds(at, raw, 'directorRoleIds'),
    // Warn when a system's ADM drops below this. 0 turns ADM warnings off.
    admWarnBelow,
  };
}

/**
 * Optional mining leaderboard and moon chunk alerts for a server, from the listed corps' refineries
 * through director logins. Null when the server has no "mining" block.
 */
function miningConfig(raw, at, p) {
  if (raw == null) return null;
  if (!p.knownKeys(at, raw, MINING_KEYS)) return null;
  const corporationIds = p.eveIds(at, raw, 'corporationIds');
  if (!corporationIds.size) p.add(at, 'list at least one corporation in corporationIds');
  const channelId = p.discordId(at, raw, 'channelId');
  if (raw.monthlyResults != null && typeof raw.monthlyResults !== 'boolean') p.add(at, 'monthlyResults must be true or false');
  let top = 10;
  if (raw.top != null) {
    top = raw.top;
    if (!Number.isInteger(top) || top < 3 || top > 25) p.add(at, 'top must be a whole number from 3 to 25');
  }
  return {
    // Corps whose mining observers and moon extractions to read (EVE ids). A director login from each is needed.
    corporationIds,
    // Monthly results go here.
    channelId,
    // Moon chunk alerts. Defaults to channelId.
    moonChannelId: p.discordId(at, raw, 'moonChannelId', { optional: true }) ?? channelId,
    // Optional: mentioned on moon chunk alerts.
    pingRoleId: p.discordId(at, raw, 'pingRoleId', { optional: true }),
    // Post last month's leaderboard on the 1st. Default true.
    monthlyResults: raw.monthlyResults !== false,
    // How many miners the leaderboard shows.
    top,
  };
}

/** Optional fleet calendar for a server. Null when the server has no "fleets" block. */
function fleetsConfig(raw, at, p) {
  if (raw == null) return null;
  if (!p.knownKeys(at, raw, FLEET_KEYS)) return null;
  return {
    // Fleet posts with RSVP buttons, reminders, and the pinned "Upcoming fleets" board.
    channelId: p.discordId(at, raw, 'channelId'),
    // Optional: mentioned when a fleet is posted and when it forms up, unless the FC turns the ping off.
    pingRoleId: p.discordId(at, raw, 'pingRoleId', { optional: true }),
    // Who can schedule fleets and change any fleet. Empty: only members with Manage Server.
    fcRoleIds: p.discordIds(at, raw, 'fcRoleIds'),
  };
}

/** Per-server settings from the GUILDS_FILE JSON, keyed by Discord server id. */
function guildsFromFile(path) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`Could not read GUILDS_FILE ${path}: ${err.message}`);
  }
  const p = new Problems();
  p.knownKeys(path, parsed, ['guilds']);
  const entries = Object.entries(p.isObject(parsed?.guilds) ? parsed.guilds : {});
  if (!entries.length) p.add(path, 'no servers under "guilds" (see guilds.example.json)');
  const guilds = new Map(entries.map(([id, raw]) => [id, guildConfig(id, raw, `${path} → ${id}`, p)]));
  p.check(path);
  return guilds;
}

/** The original single-server setup, configured entirely from .env. */
function guildFromEnv() {
  if (process.env.MEMBER_ROLE_ID && !process.env.CORP_MEMBER_ROLE_ID) {
    throw new Error('MEMBER_ROLE_ID was renamed to CORP_MEMBER_ROLE_ID; update your .env');
  }
  const guildId = required('GUILD_ID');
  const env = (name) => process.env[name] || undefined;
  const raw = {
    verifiedRoleId: env('VERIFIED_ROLE_ID'),
    corpMemberRoleId: env('CORP_MEMBER_ROLE_ID'),
    allowedCorporations: env('ALLOWED_CORPORATIONS'),
    allowedAlliances: env('ALLOWED_ALLIANCES'),
    amarrMilitiaRoleId: env('AMARR_MILITIA_ROLE_ID'),
    gallenteMilitiaRoleId: env('GALLENTE_MILITIA_ROLE_ID'),
    amarrRoleId: env('AMARR_FACTION_ROLE_ID'),
    caldariRoleId: env('CALDARI_FACTION_ROLE_ID'),
    gallenteRoleId: env('GALLENTE_FACTION_ROLE_ID'),
    minmatarRoleId: env('MINMATAR_FACTION_ROLE_ID'),
    guristasRoleId: env('GURISTAS_FACTION_ROLE_ID'),
    angelRoleId: env('ANGEL_FACTION_ROLE_ID'),
    rolesFrom: env('ROLES_FROM'),
    setNicknames: env('SET_NICKNAMES'),
    nickFormat: env('NICK_FORMAT'),
    verifyChannelId: env('VERIFY_CHANNEL_ID'),
    verifyPanelChannels: env('VERIFY_PANEL_CHANNELS'),
  };
  const p = new Problems();
  const guild = guildConfig(guildId, raw, '.env', p);
  p.check('.env');
  return new Map([[guildId, guild]]);
}

/** Map<guildId, settings>. With GUILDS_FILE set, the single-server variables in .env are ignored. */
export function loadGuilds() {
  return process.env.GUILDS_FILE ? guildsFromFile(process.env.GUILDS_FILE) : guildFromEnv();
}

/**
 * The role manager panel (/manage-roles), or null when MANAGER_GUILD_ID is empty. It serves one
 * server, which must also be one of the bot's servers so its entries become role rules.
 */
function managerFromEnv(guilds, callbackUrl) {
  const guildId = process.env.MANAGER_GUILD_ID;
  if (!guildId) return null;
  const p = new Problems();
  const raw = {
    guildId,
    // Root: full control (Head Of IT). Admin: everything except removing entries and deleting roles (Admins).
    rootRoleId: process.env.MANAGER_ROOT_ROLE_ID || '1556710981512462407',
    adminRoleId: process.env.MANAGER_ADMIN_ROLE_ID || '1437498228273844335',
  };
  for (const key of Object.keys(raw)) p.discordId('.env', raw, key);
  if (!guilds.has(guildId)) p.add('.env', `MANAGER_GUILD_ID ${guildId} must be one of the bot's servers (GUILDS_FILE or GUILD_ID)`);
  p.check('.env');
  return {
    ...raw,
    // Where the panel's links point. Defaults to the host that serves the EVE callback.
    publicUrl: (process.env.PUBLIC_URL || new URL(callbackUrl).origin).replace(/\/+$/, ''),
    // Default name for roles the panel creates. Placeholders: {ticker} {name}.
    roleNameFormat: process.env.ROLE_NAME_FORMAT || '[{ticker}] {name}',
  };
}

/**
 * The key that encrypts director logins (TOKEN_KEY: 32 random bytes in base64), or null to turn them
 * off. Losing it only means directors have to run /esi add again.
 */
function tokenKeyFromEnv() {
  const value = process.env.TOKEN_KEY;
  if (!value) return null;
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) {
    throw new Error('TOKEN_KEY must be 32 random bytes in base64. Make one with: node -e "console.log(crypto.randomBytes(32).toString(\'base64\'))"');
  }
  return key;
}

const guilds = loadGuilds();
const callbackUrl = required('EVE_CALLBACK_URL');

export const config = {
  discordToken: required('DISCORD_TOKEN'),

  // The servers at startup. The verifier reloads GUILDS_FILE on every sync (see Verifier.reloadGuilds).
  guilds,
  manager: managerFromEnv(guilds, callbackUrl),

  eve: {
    clientId: required('EVE_CLIENT_ID'),
    clientSecret: required('EVE_CLIENT_SECRET'),
    callbackUrl,
  },
  contactEmail: required('CONTACT_EMAIL'),
  tokenKey: tokenKeyFromEnv(),
  // Where links to the website point (the doctrine pages). Defaults to the host that serves the EVE callback.
  publicUrl: (process.env.PUBLIC_URL || new URL(callbackUrl).origin).replace(/\/+$/, ''),

  webPort: Number(process.env.WEB_PORT || 8080),
  dbPath: process.env.DB_PATH || 'firewatcher-bot.db',
  syncMinutes: Number(process.env.SYNC_MINUTES || 60),
};
