import { DatabaseSync } from 'node:sqlite';

const PENDING_TTL_SECONDS = 10 * 60;
// Unfinished logins stay around this long (after the link stops working) so we can see who tried to verify.
const PENDING_KEEP_SECONDS = 24 * 60 * 60;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS characters (
  character_id   INTEGER PRIMARY KEY,
  discord_id     TEXT    NOT NULL,
  name           TEXT    NOT NULL,
  owner_hash     TEXT    NOT NULL,
  corporation_id INTEGER,
  alliance_id    INTEGER,
  is_main        INTEGER NOT NULL DEFAULT 0,
  linked_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_characters_discord ON characters (discord_id);

-- purpose: 'verify' (link a character) or 'esi' (save a director login). Older databases get the
-- column from migrate().
CREATE TABLE IF NOT EXISTS pending_logins (
  state      TEXT PRIMARY KEY,
  discord_id TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  purpose    TEXT    NOT NULL DEFAULT 'verify'
);

-- Director logins: refresh tokens for linked characters, encrypted with TOKEN_KEY (see vault.js). Deleted
-- with the character, and when it moves to another Discord account or EVE account. status is 'ok' or
-- 'dead' (EVE stopped accepting it; kept so /esi list can say so until it's re-added or removed).
CREATE TABLE IF NOT EXISTS esi_tokens (
  character_id  INTEGER PRIMARY KEY,
  discord_id    TEXT    NOT NULL,
  scopes        TEXT    NOT NULL,
  refresh_token TEXT    NOT NULL,
  added_at      INTEGER NOT NULL,
  refreshed_at  INTEGER,
  status        TEXT    NOT NULL DEFAULT 'ok',
  last_error    TEXT
);

-- Role manager: alliances and corps on a server, each optionally tied to a Discord role.
-- One alliance or corp may appear more than once with different roles.
CREATE TABLE IF NOT EXISTS role_entries (
  id              INTEGER PRIMARY KEY,
  guild_id        TEXT    NOT NULL,
  kind            TEXT    NOT NULL CHECK (kind IN ('alliance', 'corporation')),
  eve_id          INTEGER NOT NULL,
  name            TEXT    NOT NULL,
  ticker          TEXT    NOT NULL,
  alliance_id     INTEGER,
  role_id         TEXT,
  notes           TEXT    NOT NULL DEFAULT '',
  suggest_corps   INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  updated_by      TEXT    NOT NULL,
  updated_by_name TEXT    NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_role_entries_unique ON role_entries (guild_id, kind, eve_id, IFNULL(role_id, ''));

CREATE TABLE IF NOT EXISTS role_log (
  id         INTEGER PRIMARY KEY,
  guild_id   TEXT    NOT NULL,
  at         INTEGER NOT NULL,
  actor_id   TEXT    NOT NULL,
  actor_name TEXT    NOT NULL,
  action     TEXT    NOT NULL,
  summary    TEXT    NOT NULL
);

-- Sov timers on a server. source_key is set for timers the bot made itself (e.g. "campaign:123"), so a
-- second sighting doesn't add it twice; manual timers have none. pinged counts the pings already sent.
CREATE TABLE IF NOT EXISTS timers (
  id          INTEGER PRIMARY KEY,
  guild_id    TEXT    NOT NULL,
  system_id   INTEGER,
  system_name TEXT    NOT NULL,
  structure   TEXT    NOT NULL,
  notes       TEXT    NOT NULL DEFAULT '',
  ends_at     INTEGER NOT NULL,
  source_key  TEXT,
  created_by  TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  pinged      INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_timers_source ON timers (guild_id, source_key) WHERE source_key IS NOT NULL;

-- The last seen sov structures of watched alliances, to spot systems gained or lost and ADM changes.
CREATE TABLE IF NOT EXISTS sov_holdings (
  structure_id INTEGER PRIMARY KEY,
  alliance_id  INTEGER NOT NULL,
  system_id    INTEGER NOT NULL,
  type_id      INTEGER NOT NULL,
  adm          REAL,
  vuln_start   TEXT,
  vuln_end     TEXT
);

-- Structure notifications already handled. Several directors in one corp get their own copy of each
-- corp notification, so the key is built from its content (type, time, structure), not its id.
CREATE TABLE IF NOT EXISTS seen_notifications (
  key     TEXT PRIMARY KEY,
  seen_at INTEGER NOT NULL
);

-- The last seen Upwell structures of corps with a director login, for fuel warnings, names and
-- /sov structures. fuel_stage counts the fuel warnings already sent (see structures.js).
CREATE TABLE IF NOT EXISTS corp_structures (
  structure_id    INTEGER PRIMARY KEY,
  corporation_id  INTEGER NOT NULL,
  alliance_id     INTEGER,
  name            TEXT,
  system_id       INTEGER NOT NULL,
  type_id         INTEGER NOT NULL,
  fuel_expires    INTEGER,
  state           TEXT,
  state_timer_end INTEGER,
  fuel_stage      INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_corp_structures_corp ON corp_structures (corporation_id);

-- Mining from the corp mining observers (refineries), read through director logins (see mining.js). One
-- row per observer, character, ore type and day: ESI reports a running total for the day, so a later read
-- replaces the quantity. corporation_id is the corp that owns the observer. isk is quantity times the
-- type's price when the row was last written (NULL until a price is known).
CREATE TABLE IF NOT EXISTS mining_ledger (
  observer_id             INTEGER NOT NULL,
  character_id            INTEGER NOT NULL,
  type_id                 INTEGER NOT NULL,
  day                     TEXT    NOT NULL,
  corporation_id          INTEGER NOT NULL,
  recorded_corporation_id INTEGER,
  quantity                INTEGER NOT NULL,
  isk                     REAL,
  updated_at              INTEGER NOT NULL,
  PRIMARY KEY (observer_id, character_id, type_id, day)
);
CREATE INDEX IF NOT EXISTS idx_mining_ledger_day ON mining_ledger (day);

-- ESI /markets/prices, refreshed with the mining poll. price is adjusted_price, or average_price when
-- CCP has no adjusted price for the type.
CREATE TABLE IF NOT EXISTS market_prices (
  type_id    INTEGER PRIMARY KEY,
  price      REAL    NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Moon extractions of corps in a mining block. notified counts the alerts already sent (heads-up, arrival).
CREATE TABLE IF NOT EXISTS moon_extractions (
  structure_id   INTEGER NOT NULL,
  chunk_arrival  INTEGER NOT NULL,
  corporation_id INTEGER NOT NULL,
  moon_id        INTEGER NOT NULL,
  started_at     INTEGER NOT NULL,
  natural_decay  INTEGER NOT NULL,
  notified       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (structure_id, chunk_arrival)
);

-- Scheduled fleets. reminded counts the reminders already sent; status is 'scheduled' or 'cancelled'.
-- channel_id/message_id point at the fleet's post, which carries the RSVP buttons.
CREATE TABLE IF NOT EXISTS fleets (
  id            INTEGER PRIMARY KEY,
  guild_id      TEXT    NOT NULL,
  name          TEXT    NOT NULL,
  type          TEXT    NOT NULL,
  starts_at     INTEGER NOT NULL,
  doctrine      TEXT    NOT NULL DEFAULT '',
  formup        TEXT    NOT NULL DEFAULT '',
  comms         TEXT    NOT NULL DEFAULT '',
  notes         TEXT    NOT NULL DEFAULT '',
  fc_id         TEXT    NOT NULL,
  ping          INTEGER NOT NULL DEFAULT 1,
  status        TEXT    NOT NULL DEFAULT 'scheduled',
  cancel_reason TEXT    NOT NULL DEFAULT '',
  channel_id    TEXT,
  message_id    TEXT,
  reminded      INTEGER NOT NULL DEFAULT 0,
  created_by    TEXT    NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fleets_guild_start ON fleets (guild_id, starts_at);

-- Who said they're coming to a fleet: status is 'yes', 'maybe' or 'no'. Foreign keys are off in this
-- database, so the store deletes these along with their fleet.
CREATE TABLE IF NOT EXISTS fleet_rsvps (
  fleet_id   INTEGER NOT NULL,
  discord_id TEXT    NOT NULL,
  status     TEXT    NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (fleet_id, discord_id)
);

-- Small bits of bot state that survive restarts, such as the id of each timer board message.
CREATE TABLE IF NOT EXISTS bot_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Single-use sign-in links that /manage-roles (purpose 'roles') and /doctrines (purpose 'doctrines')
-- hand out. Older databases get the purpose column from migrate().
CREATE TABLE IF NOT EXISTS panel_links (
  token      TEXT PRIMARY KEY,
  guild_id   TEXT    NOT NULL,
  discord_id TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  purpose    TEXT    NOT NULL DEFAULT 'roles'
);

-- Doctrines on a server and their fits (see doctrines.js). type_ids holds the item type ids found in the
-- fit's EFT text, resolved once when it's saved, as JSON { "lowercased name": id }.
CREATE TABLE IF NOT EXISTS doctrines (
  id              INTEGER PRIMARY KEY,
  guild_id        TEXT    NOT NULL,
  name            TEXT    NOT NULL,
  description     TEXT    NOT NULL DEFAULT '',
  fleet_role      TEXT    NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  updated_by      TEXT    NOT NULL,
  updated_by_name TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS doctrine_fits (
  id              INTEGER PRIMARY KEY,
  doctrine_id     INTEGER NOT NULL,
  name            TEXT    NOT NULL,
  ship_type_id    INTEGER NOT NULL,
  ship_name       TEXT    NOT NULL,
  role            TEXT    NOT NULL,
  eft             TEXT    NOT NULL,
  type_ids        TEXT    NOT NULL,
  notes           TEXT    NOT NULL DEFAULT '',
  min_skills      TEXT    NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  updated_by      TEXT    NOT NULL,
  updated_by_name TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_doctrine_fits_doctrine ON doctrine_fits (doctrine_id);

-- Role applications (see applications.js). answers is JSON [{ question, answer }]. A pending one blocks
-- another for the same role. An approved one is a grant once granted_at is set (the role was actually
-- added), until ended_at (the member no longer had the role); the verifier's role sync never takes away
-- a role that's under a grant.
CREATE TABLE IF NOT EXISTS applications (
  id                INTEGER PRIMARY KEY,
  guild_id          TEXT    NOT NULL,
  discord_id        TEXT    NOT NULL,
  role_id           TEXT    NOT NULL,
  answers           TEXT    NOT NULL,
  status            TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
  created_at        INTEGER NOT NULL,
  review_channel_id TEXT,
  review_message_id TEXT,
  decided_by        TEXT,
  decided_at        INTEGER,
  reason            TEXT,
  granted_at        INTEGER,
  ended_at          INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_applications_pending ON applications (guild_id, discord_id, role_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_applications_member ON applications (guild_id, discord_id);
`;

const now = () => Math.floor(Date.now() / 1000);

export class Store {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Columns added after a table was first created. CREATE TABLE IF NOT EXISTS leaves old tables alone. */
  migrate() {
    const columns = (table) => this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!columns('pending_logins').includes('purpose')) {
      this.db.exec("ALTER TABLE pending_logins ADD COLUMN purpose TEXT NOT NULL DEFAULT 'verify'");
    }
    if (!columns('panel_links').includes('purpose')) {
      this.db.exec("ALTER TABLE panel_links ADD COLUMN purpose TEXT NOT NULL DEFAULT 'roles'");
    }
  }

  // --- SSO login state (ties an EVE login back to the Discord user who asked for it) ---

  addPending(state, discordId, purpose = 'verify') {
    this.db.prepare('DELETE FROM pending_logins WHERE created_at < ?').run(now() - PENDING_KEEP_SECONDS);
    this.db
      .prepare('INSERT INTO pending_logins (state, discord_id, created_at, purpose) VALUES (?, ?, ?, ?)')
      .run(state, discordId, now(), purpose);
  }

  /** Single use: returns { discordId, purpose } for a valid state and deletes it. */
  popPending(state) {
    const row = this.db.prepare('SELECT discord_id, created_at, purpose FROM pending_logins WHERE state = ?').get(state);
    if (!row) return null;
    this.db.prepare('DELETE FROM pending_logins WHERE state = ?').run(state);
    if (row.created_at < now() - PENDING_TTL_SECONDS) return null;
    return { discordId: row.discord_id, purpose: row.purpose };
  }

  // --- Characters ---

  getCharacter(characterId) {
    return this.db.prepare('SELECT * FROM characters WHERE character_id = ?').get(characterId);
  }

  findCharacterByName(name) {
    return this.db.prepare('SELECT * FROM characters WHERE name = ? COLLATE NOCASE').get(name);
  }

  /** Main first, then alts alphabetically. */
  charactersFor(discordId) {
    return this.db
      .prepare('SELECT * FROM characters WHERE discord_id = ? ORDER BY is_main DESC, name')
      .all(discordId);
  }

  allCharacters() {
    return this.db.prepare('SELECT * FROM characters').all();
  }

  allDiscordIds() {
    return this.db.prepare('SELECT DISTINCT discord_id FROM characters').all().map((r) => r.discord_id);
  }

  /** Links (or re-links) a character. The first character a user links becomes their main. */
  upsertCharacter({ discordId, characterId, name, ownerHash, corporationId, allianceId }) {
    // A director login belongs to the Discord and EVE accounts that saved it.
    const existing = this.getCharacter(characterId);
    if (existing && (existing.discord_id !== discordId || existing.owner_hash !== ownerHash)) this.removeToken(characterId);
    const hasOtherMain = this.db
      .prepare('SELECT 1 FROM characters WHERE discord_id = ? AND is_main = 1 AND character_id != ?')
      .get(discordId, characterId);
    this.db
      .prepare(
        `INSERT INTO characters
           (character_id, discord_id, name, owner_hash, corporation_id, alliance_id, is_main, linked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (character_id) DO UPDATE SET
           discord_id = excluded.discord_id,
           name = excluded.name,
           owner_hash = excluded.owner_hash,
           corporation_id = excluded.corporation_id,
           alliance_id = excluded.alliance_id,
           is_main = excluded.is_main`,
      )
      .run(characterId, discordId, name, ownerHash, corporationId, allianceId, hasOtherMain ? 0 : 1, now());
  }

  setMain(discordId, characterId) {
    const owned = this.db
      .prepare('SELECT 1 FROM characters WHERE discord_id = ? AND character_id = ?')
      .get(discordId, characterId);
    if (!owned) return false;
    this.db
      .prepare('UPDATE characters SET is_main = (character_id = ?) WHERE discord_id = ?')
      .run(characterId, discordId);
    return true;
  }

  removeCharacter(discordId, characterId) {
    const { changes } = this.db
      .prepare('DELETE FROM characters WHERE discord_id = ? AND character_id = ?')
      .run(discordId, characterId);
    if (changes) this.removeToken(characterId);
    this.ensureMain(discordId);
    return changes > 0;
  }

  /** If a user lost their main (unlinked or transferred away), promote their oldest alt. */
  ensureMain(discordId) {
    const hasMain = this.db.prepare('SELECT 1 FROM characters WHERE discord_id = ? AND is_main = 1').get(discordId);
    if (hasMain) return;
    this.db
      .prepare(
        `UPDATE characters SET is_main = 1 WHERE character_id = (
           SELECT character_id FROM characters WHERE discord_id = ? ORDER BY linked_at LIMIT 1)`,
      )
      .run(discordId);
  }

  updateAffiliation(characterId, corporationId, allianceId) {
    this.db
      .prepare('UPDATE characters SET corporation_id = ?, alliance_id = ? WHERE character_id = ?')
      .run(corporationId, allianceId, characterId);
  }

  // --- Web sign-in links (same single-use pattern as the SSO state) ---

  addPanelLink(token, guildId, discordId, purpose = 'roles') {
    this.db.prepare('DELETE FROM panel_links WHERE created_at < ?').run(now() - PENDING_TTL_SECONDS);
    this.db
      .prepare('INSERT INTO panel_links (token, guild_id, discord_id, created_at, purpose) VALUES (?, ?, ?, ?, ?)')
      .run(token, guildId, discordId, now(), purpose);
  }

  /**
   * Single use: returns { guildId, discordId } for a valid link and deletes it. A link only works for
   * the page it was made for, so a doctrines link can't open the role manager.
   */
  popPanelLink(token, purpose = 'roles') {
    const row = this.db.prepare('SELECT * FROM panel_links WHERE token = ? AND purpose = ?').get(token, purpose);
    if (!row) return null;
    this.db.prepare('DELETE FROM panel_links WHERE token = ?').run(token);
    if (row.created_at < now() - PENDING_TTL_SECONDS) return null;
    return { guildId: row.guild_id, discordId: row.discord_id };
  }

  // --- Role manager entries ---

  roleEntries(guildId) {
    return this.db.prepare('SELECT * FROM role_entries WHERE guild_id = ? ORDER BY name COLLATE NOCASE').all(guildId);
  }

  roleEntry(guildId, id) {
    return this.db.prepare('SELECT * FROM role_entries WHERE guild_id = ? AND id = ?').get(guildId, id);
  }

  findRoleEntry(guildId, kind, eveId, roleId) {
    return this.db
      .prepare("SELECT * FROM role_entries WHERE guild_id = ? AND kind = ? AND eve_id = ? AND IFNULL(role_id, '') = ?")
      .get(guildId, kind, eveId, roleId ?? '');
  }

  addRoleEntry(guildId, { kind, eveId, name, ticker, allianceId, roleId, notes, suggestCorps }, actor) {
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO role_entries (guild_id, kind, eve_id, name, ticker, alliance_id, role_id, notes, suggest_corps,
           created_at, updated_at, updated_by, updated_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(guildId, kind, eveId, name, ticker, allianceId ?? null, roleId ?? null, notes ?? '',
        suggestCorps === false ? 0 : 1, now(), now(), actor.id, actor.name);
    return this.roleEntry(guildId, Number(lastInsertRowid));
  }

  /** Updates the given fields and stamps who changed the entry. */
  updateRoleEntry(guildId, id, fields, actor) {
    const columns = {
      roleId: 'role_id', notes: 'notes', suggestCorps: 'suggest_corps', name: 'name', ticker: 'ticker', allianceId: 'alliance_id',
    };
    const keys = Object.keys(fields).filter((k) => k in columns);
    const values = keys.map((k) => (k === 'suggestCorps' ? (fields[k] ? 1 : 0) : fields[k]));
    this.db
      .prepare(
        `UPDATE role_entries SET ${keys.map((k) => `${columns[k]} = ?, `).join('')}
           updated_at = ?, updated_by = ?, updated_by_name = ?
         WHERE guild_id = ? AND id = ?`,
      )
      .run(...values, now(), actor.id, actor.name, guildId, id);
    return this.roleEntry(guildId, id);
  }

  removeRoleEntry(guildId, id) {
    return this.db.prepare('DELETE FROM role_entries WHERE guild_id = ? AND id = ?').run(guildId, id).changes > 0;
  }

  /** Entries pointing at a role, other than the one given. */
  entriesUsingRole(guildId, roleId, exceptId = null) {
    return this.db
      .prepare('SELECT * FROM role_entries WHERE guild_id = ? AND role_id = ? AND id IS NOT ?')
      .all(guildId, roleId, exceptId);
  }

  logRoleAction(guildId, actor, action, summary) {
    this.db
      .prepare('INSERT INTO role_log (guild_id, at, actor_id, actor_name, action, summary) VALUES (?, ?, ?, ?, ?, ?)')
      .run(guildId, now(), actor.id, actor.name, action, summary);
  }

  roleLog(guildId, limit = 40) {
    return this.db.prepare('SELECT * FROM role_log WHERE guild_id = ? ORDER BY id DESC LIMIT ?').all(guildId, limit);
  }

  // --- Sov timers ---

  /**
   * Adds a timer. With a sourceKey already on this server, nothing is added and null is returned, so
   * the bot can report each campaign once.
   */
  addTimer(guildId, { systemId, systemName, structure, notes, endsAt, sourceKey, createdBy }) {
    const { changes, lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO timers (guild_id, system_id, system_name, structure, notes, ends_at, source_key, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      )
      .run(guildId, systemId ?? null, systemName, structure, notes ?? '', endsAt, sourceKey ?? null, createdBy, now());
    return changes ? this.timer(guildId, Number(lastInsertRowid)) : null;
  }

  timer(guildId, id) {
    return this.db.prepare('SELECT * FROM timers WHERE guild_id = ? AND id = ?').get(guildId, id);
  }

  timerBySource(guildId, sourceKey) {
    return this.db.prepare('SELECT * FROM timers WHERE guild_id = ? AND source_key = ?').get(guildId, sourceKey);
  }

  /** Timers ending after `since` (unix seconds), soonest first. */
  timersSince(guildId, since) {
    return this.db.prepare('SELECT * FROM timers WHERE guild_id = ? AND ends_at >= ? ORDER BY ends_at, id').all(guildId, since);
  }

  setTimerEnd(guildId, id, endsAt) {
    this.db.prepare('UPDATE timers SET ends_at = ?, pinged = 0 WHERE guild_id = ? AND id = ?').run(endsAt, guildId, id);
  }

  setTimerPinged(id, pinged) {
    this.db.prepare('UPDATE timers SET pinged = ? WHERE id = ?').run(pinged, id);
  }

  /** A timer on this server whose source key starts with `prefix`, ending within `window` seconds of endsAt. */
  timerNear(guildId, prefix, endsAt, window) {
    return this.db
      .prepare(
        `SELECT * FROM timers WHERE guild_id = ? AND substr(source_key, 1, ?) = ? AND abs(ends_at - ?) <= ?
         ORDER BY abs(ends_at - ?) LIMIT 1`,
      )
      .get(guildId, prefix.length, prefix, endsAt, window, endsAt);
  }

  removeTimer(guildId, id) {
    return this.db.prepare('DELETE FROM timers WHERE guild_id = ? AND id = ?').run(guildId, id).changes > 0;
  }

  /** Forgets timers that ended before `before` (unix seconds). */
  pruneTimers(before) {
    this.db.prepare('DELETE FROM timers WHERE ends_at < ?').run(before);
  }

  // --- Sov holdings snapshot ---

  sovHoldings() {
    return this.db.prepare('SELECT * FROM sov_holdings').all();
  }

  /** Replaces the whole snapshot in one transaction. Rows are in the shape sovHoldings returns. */
  replaceSovHoldings(rows) {
    const insert = this.db.prepare(
      `INSERT INTO sov_holdings (structure_id, alliance_id, system_id, type_id, adm, vuln_start, vuln_end)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM sov_holdings');
      for (const r of rows) {
        insert.run(r.structure_id, r.alliance_id, r.system_id, r.type_id, r.adm ?? null, r.vuln_start ?? null, r.vuln_end ?? null);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // --- Director logins (values are already encrypted by the vault) ---

  /** Saves or replaces a character's director login, marking it working again. */
  saveToken({ characterId, discordId, scopes, refreshToken }) {
    this.db
      .prepare(
        `INSERT INTO esi_tokens (character_id, discord_id, scopes, refresh_token, added_at, refreshed_at, status, last_error)
         VALUES (?, ?, ?, ?, ?, ?, 'ok', NULL)
         ON CONFLICT (character_id) DO UPDATE SET
           discord_id = excluded.discord_id, scopes = excluded.scopes, refresh_token = excluded.refresh_token,
           added_at = excluded.added_at, refreshed_at = excluded.refreshed_at, status = 'ok', last_error = NULL`,
      )
      .run(characterId, discordId, scopes.join(' '), refreshToken, now(), now());
  }

  /** After a refresh: EVE may have issued a new refresh token. */
  updateTokenSecret(characterId, refreshToken) {
    this.db
      .prepare("UPDATE esi_tokens SET refresh_token = ?, refreshed_at = ?, status = 'ok', last_error = NULL WHERE character_id = ?")
      .run(refreshToken, now(), characterId);
  }

  markTokenDead(characterId, error) {
    this.db.prepare("UPDATE esi_tokens SET status = 'dead', last_error = ? WHERE character_id = ?").run(error, characterId);
  }

  /** With the character's name and owner hash. */
  token(characterId) {
    return this.db
      .prepare(
        `SELECT t.*, c.name, c.owner_hash, c.corporation_id, c.alliance_id FROM esi_tokens t
         JOIN characters c ON c.character_id = t.character_id WHERE t.character_id = ?`,
      )
      .get(characterId);
  }

  tokens() {
    return this.db
      .prepare(
        `SELECT t.*, c.name, c.owner_hash, c.corporation_id, c.alliance_id FROM esi_tokens t
         JOIN characters c ON c.character_id = t.character_id ORDER BY c.name COLLATE NOCASE`,
      )
      .all();
  }

  removeToken(characterId) {
    return this.db.prepare('DELETE FROM esi_tokens WHERE character_id = ?').run(characterId).changes > 0;
  }

  // --- Structure notifications and corp structures ---

  /** Records a notification as handled. True the first time, false if it was seen before. */
  markNotificationSeen(key) {
    return this.db.prepare('INSERT OR IGNORE INTO seen_notifications (key, seen_at) VALUES (?, ?)').run(key, now()).changes > 0;
  }

  pruneNotifications(before) {
    this.db.prepare('DELETE FROM seen_notifications WHERE seen_at < ?').run(before);
  }

  corpStructure(structureId) {
    return this.db.prepare('SELECT * FROM corp_structures WHERE structure_id = ?').get(structureId);
  }

  corpStructures(corporationId) {
    return this.db.prepare('SELECT * FROM corp_structures WHERE corporation_id = ?').all(corporationId);
  }

  /** Structures of corps in these alliances, least fuel first (unfuelled last). */
  structuresForAlliances(allianceIds) {
    const ids = [...allianceIds];
    if (!ids.length) return [];
    return this.db
      .prepare(
        `SELECT * FROM corp_structures WHERE alliance_id IN (${ids.map(() => '?').join(',')})
         ORDER BY fuel_expires IS NULL, fuel_expires, name`,
      )
      .all(...ids);
  }

  /** Replaces one corp's structures in one transaction. */
  replaceCorpStructures(corporationId, rows) {
    const insert = this.db.prepare(
      `INSERT INTO corp_structures (structure_id, corporation_id, alliance_id, name, system_id, type_id, fuel_expires,
         state, state_timer_end, fuel_stage, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM corp_structures WHERE corporation_id = ?').run(corporationId);
      for (const r of rows) {
        insert.run(r.structure_id, corporationId, r.alliance_id ?? null, r.name ?? null, r.system_id, r.type_id,
          r.fuel_expires ?? null, r.state ?? null, r.state_timer_end ?? null, r.fuel_stage ?? 0, now());
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // --- Doctrines ---

  doctrines(guildId) {
    return this.db.prepare('SELECT * FROM doctrines WHERE guild_id = ? ORDER BY name COLLATE NOCASE').all(guildId);
  }

  doctrine(guildId, id) {
    return this.db.prepare('SELECT * FROM doctrines WHERE guild_id = ? AND id = ?').get(guildId, id);
  }

  addDoctrine(guildId, { name, description, fleetRole }, actor) {
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO doctrines (guild_id, name, description, fleet_role, created_at, updated_at, updated_by, updated_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(guildId, name, description ?? '', fleetRole ?? '', now(), now(), actor.id, actor.name);
    return Number(lastInsertRowid);
  }

  updateDoctrine(guildId, id, { name, description, fleetRole }, actor) {
    return this.db
      .prepare(
        `UPDATE doctrines SET name = ?, description = ?, fleet_role = ?, updated_at = ?, updated_by = ?, updated_by_name = ?
         WHERE guild_id = ? AND id = ?`,
      )
      .run(name, description ?? '', fleetRole ?? '', now(), actor.id, actor.name, guildId, id).changes > 0;
  }

  /** Removes a doctrine and its fits. */
  removeDoctrine(guildId, id) {
    this.db.exec('BEGIN');
    try {
      const { changes } = this.db.prepare('DELETE FROM doctrines WHERE guild_id = ? AND id = ?').run(guildId, id);
      if (changes) this.db.prepare('DELETE FROM doctrine_fits WHERE doctrine_id = ?').run(id);
      this.db.exec('COMMIT');
      return changes > 0;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Fits of one doctrine, or of every doctrine on a server with guildId. */
  doctrineFits({ doctrineId, guildId }) {
    if (doctrineId != null) return this.db.prepare('SELECT * FROM doctrine_fits WHERE doctrine_id = ? ORDER BY id').all(doctrineId);
    return this.db
      .prepare('SELECT f.* FROM doctrine_fits f JOIN doctrines d ON d.id = f.doctrine_id WHERE d.guild_id = ? ORDER BY f.id')
      .all(guildId);
  }

  doctrineFit(doctrineId, id) {
    return this.db.prepare('SELECT * FROM doctrine_fits WHERE doctrine_id = ? AND id = ?').get(doctrineId, id);
  }

  /** fit: { name, shipTypeId, shipName, role, eft, typeIds, notes, minSkills }. typeIds is stored as JSON. */
  addDoctrineFit(doctrineId, fit, actor) {
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO doctrine_fits (doctrine_id, name, ship_type_id, ship_name, role, eft, type_ids, notes, min_skills,
           created_at, updated_at, updated_by, updated_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(doctrineId, fit.name, fit.shipTypeId, fit.shipName, fit.role, fit.eft, JSON.stringify(fit.typeIds),
        fit.notes ?? '', fit.minSkills ?? '', now(), now(), actor.id, actor.name);
    this.touchDoctrine(doctrineId, actor);
    return Number(lastInsertRowid);
  }

  updateDoctrineFit(doctrineId, id, fit, actor) {
    const { changes } = this.db
      .prepare(
        `UPDATE doctrine_fits SET name = ?, ship_type_id = ?, ship_name = ?, role = ?, eft = ?, type_ids = ?, notes = ?,
           min_skills = ?, updated_at = ?, updated_by = ?, updated_by_name = ?
         WHERE doctrine_id = ? AND id = ?`,
      )
      .run(fit.name, fit.shipTypeId, fit.shipName, fit.role, fit.eft, JSON.stringify(fit.typeIds), fit.notes ?? '',
        fit.minSkills ?? '', now(), actor.id, actor.name, doctrineId, id);
    if (changes) this.touchDoctrine(doctrineId, actor);
    return changes > 0;
  }

  removeDoctrineFit(doctrineId, id, actor) {
    const { changes } = this.db.prepare('DELETE FROM doctrine_fits WHERE doctrine_id = ? AND id = ?').run(doctrineId, id);
    if (changes) this.touchDoctrine(doctrineId, actor);
    return changes > 0;
  }

  /** A change to a fit counts as a change to its doctrine, so "last updated" covers both. */
  touchDoctrine(id, actor) {
    this.db.prepare('UPDATE doctrines SET updated_at = ?, updated_by = ?, updated_by_name = ? WHERE id = ?').run(now(), actor.id, actor.name, id);
  }

  // --- Mining ledger, prices and moon extractions (see mining.js) ---

  /** Replaces the market price list in one transaction. rows: [{ type_id, price }]. */
  replacePrices(rows) {
    const insert = this.db.prepare(
      'INSERT INTO market_prices (type_id, price, updated_at) VALUES (?, ?, ?) ON CONFLICT (type_id) DO UPDATE SET price = excluded.price, updated_at = excluded.updated_at',
    );
    inTransaction(this.db, () => {
      for (const r of rows) insert.run(r.type_id, r.price, now());
    });
  }

  /** Map<typeId, price> for the given types (all of them with no argument). */
  prices(typeIds) {
    const rows = this.db.prepare('SELECT type_id, price FROM market_prices').all();
    const all = new Map(rows.map((r) => [r.type_id, r.price]));
    return typeIds ? new Map(typeIds.filter((id) => all.has(id)).map((id) => [id, all.get(id)])) : all;
  }

  /**
   * Saves ledger rows from one observer. A row seen before has its quantity replaced, since ESI reports
   * a running total for each day. Its value is only redone when the quantity changes, so a finished day
   * keeps the price from around when it was mined. Returns how many rows were new or changed.
   */
  saveMiningRows(observerId, corporationId, rows) {
    const prices = this.prices([...new Set(rows.map((r) => r.type_id))]);
    const upsert = this.db.prepare(
      `INSERT INTO mining_ledger (observer_id, character_id, type_id, day, corporation_id, recorded_corporation_id, quantity, isk, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (observer_id, character_id, type_id, day) DO UPDATE SET
         quantity = excluded.quantity, isk = excluded.isk, recorded_corporation_id = excluded.recorded_corporation_id,
         updated_at = excluded.updated_at
       WHERE quantity != excluded.quantity OR (isk IS NULL AND excluded.isk IS NOT NULL)`,
    );
    let changed = 0;
    inTransaction(this.db, () => {
      for (const r of rows) {
        const price = prices.get(r.type_id);
        changed += upsert.run(observerId, r.character_id, r.type_id, r.day, corporationId, r.recorded_corporation_id ?? null,
          r.quantity, price == null ? null : r.quantity * price, now()).changes;
      }
    });
    return changed;
  }

  /** Values ledger rows that had no price when they were saved. */
  priceUnvaluedMining() {
    this.db.exec(
      `UPDATE mining_ledger SET isk = quantity * (SELECT price FROM market_prices p WHERE p.type_id = mining_ledger.type_id)
       WHERE isk IS NULL AND type_id IN (SELECT type_id FROM market_prices)`,
    );
  }

  pruneMining(beforeDay) {
    this.db.prepare('DELETE FROM mining_ledger WHERE day < ?').run(beforeDay);
  }

  /**
   * ISK mined at the given corps' observers from day `from` up to (not including) `to`, best first. Linked
   * characters are summed per Discord member; others stand alone. Days are YYYY-MM-DD, null for no limit.
   */
  miningTotals(corporationIds, from, to) {
    const ids = [...corporationIds];
    if (!ids.length) return [];
    return this.db
      .prepare(
        `SELECT c.discord_id, CASE WHEN c.discord_id IS NULL THEN l.character_id END AS character_id,
                SUM(IFNULL(l.isk, 0)) AS isk, SUM(l.quantity) AS quantity, COUNT(DISTINCT l.character_id) AS characters
         FROM mining_ledger l LEFT JOIN characters c ON c.character_id = l.character_id
         WHERE l.corporation_id IN (${ids.map(() => '?').join(',')}) AND l.day >= IFNULL(?, '') AND l.day < IFNULL(?, '9999')
         GROUP BY IFNULL('d' || c.discord_id, 'c' || l.character_id)
         ORDER BY isk DESC, quantity DESC`,
      )
      .all(...ids, from ?? null, to ?? null);
  }

  moonExtractions(corporationIds) {
    const ids = [...corporationIds];
    if (!ids.length) return [];
    return this.db
      .prepare(`SELECT * FROM moon_extractions WHERE corporation_id IN (${ids.map(() => '?').join(',')}) ORDER BY chunk_arrival`)
      .all(...ids);
  }

  /**
   * Saves one corp's current extractions, keeping what was already sent for each. Extractions gone from
   * the list before their chunk arrived were cancelled and are dropped. Ones whose chunk already arrived
   * stay until their alerts are sent, since ESI drops an extraction once its chunk is in.
   */
  saveMoonExtractions(corporationId, rows, at = now()) {
    const upsert = this.db.prepare(
      `INSERT INTO moon_extractions (structure_id, chunk_arrival, corporation_id, moon_id, started_at, natural_decay)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (structure_id, chunk_arrival) DO UPDATE SET moon_id = excluded.moon_id, natural_decay = excluded.natural_decay`,
    );
    inTransaction(this.db, () => {
      const keep = new Set(rows.map((r) => `${r.structure_id}:${r.chunk_arrival}`));
      for (const old of this.moonExtractions([corporationId])) {
        if (old.chunk_arrival > at && !keep.has(`${old.structure_id}:${old.chunk_arrival}`)) {
          this.db.prepare('DELETE FROM moon_extractions WHERE structure_id = ? AND chunk_arrival = ?').run(old.structure_id, old.chunk_arrival);
        }
      }
      for (const r of rows) upsert.run(r.structure_id, r.chunk_arrival, corporationId, r.moon_id, r.started_at, r.natural_decay);
    });
  }

  setMoonNotified(structureId, chunkArrival, notified) {
    this.db.prepare('UPDATE moon_extractions SET notified = ? WHERE structure_id = ? AND chunk_arrival = ?').run(notified, structureId, chunkArrival);
  }

  pruneMoonExtractions(before) {
    this.db.prepare('DELETE FROM moon_extractions WHERE natural_decay < ?').run(before);
  }

  // --- Role applications ---

  /** Saves a new pending application, or returns null if one for this role is already pending. */
  addApplication(guildId, discordId, roleId, answers) {
    const { changes, lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO applications (guild_id, discord_id, role_id, answers, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      )
      .run(guildId, discordId, roleId, JSON.stringify(answers), now());
    return changes ? this.application(guildId, Number(lastInsertRowid)) : null;
  }

  /** With answers parsed. */
  application(guildId, id) {
    const row = this.db.prepare('SELECT * FROM applications WHERE guild_id = ? AND id = ?').get(guildId, id);
    return row ? { ...row, answers: JSON.parse(row.answers) } : null;
  }

  /** Newest first. Filters: status, discordId. */
  applications(guildId, { status, discordId, limit = 25 } = {}) {
    return this.db
      .prepare(
        `SELECT * FROM applications WHERE guild_id = ? AND (? IS NULL OR status = ?) AND (? IS NULL OR discord_id = ?)
         ORDER BY id DESC LIMIT ?`,
      )
      .all(guildId, status ?? null, status ?? null, discordId ?? null, discordId ?? null, limit)
      .map((row) => ({ ...row, answers: JSON.parse(row.answers) }));
  }

  pendingApplication(guildId, discordId, roleId) {
    return this.db
      .prepare("SELECT * FROM applications WHERE guild_id = ? AND discord_id = ? AND role_id = ? AND status = 'pending'")
      .get(guildId, discordId, roleId);
  }

  /** The member's latest denial for this role, for the cooldown. */
  lastDenial(guildId, discordId, roleId) {
    return this.db
      .prepare(
        `SELECT * FROM applications WHERE guild_id = ? AND discord_id = ? AND role_id = ? AND status = 'denied'
         ORDER BY decided_at DESC LIMIT 1`,
      )
      .get(guildId, discordId, roleId);
  }

  /** Forgets an application whose review message couldn't be posted. */
  removeApplication(guildId, id) {
    this.db.prepare('DELETE FROM applications WHERE guild_id = ? AND id = ?').run(guildId, id);
  }

  setReviewMessage(id, channelId, messageId) {
    this.db.prepare('UPDATE applications SET review_channel_id = ?, review_message_id = ? WHERE id = ?').run(channelId, messageId, id);
  }

  /**
   * Moves a pending application to 'approved' or 'denied'. Only the first of two reviewers clicking at
   * once wins: false means it was no longer pending.
   */
  decideApplication(guildId, id, status, deciderId, reason = null) {
    return this.db
      .prepare(
        `UPDATE applications SET status = ?, decided_by = ?, decided_at = ?, reason = ?
         WHERE guild_id = ? AND id = ? AND status = 'pending'`,
      )
      .run(status, deciderId, now(), reason, guildId, id).changes > 0;
  }

  /** Puts an approval back to pending when the role couldn't be added. */
  reopenApplication(guildId, id) {
    this.db
      .prepare(
        `UPDATE applications SET status = 'pending', decided_by = NULL, decided_at = NULL, reason = NULL
         WHERE guild_id = ? AND id = ? AND status = 'approved' AND granted_at IS NULL`,
      )
      .run(guildId, id);
  }

  /** The role was added: from now on the role sync leaves it alone. */
  markGranted(guildId, id) {
    this.db.prepare("UPDATE applications SET granted_at = ? WHERE guild_id = ? AND id = ? AND status = 'approved'").run(now(), guildId, id);
  }

  /** Role ids this member holds through an approved application on this server. */
  grantedRoles(guildId, discordId) {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT role_id FROM applications WHERE guild_id = ? AND discord_id = ? AND status = 'approved'
           AND granted_at IS NOT NULL AND ended_at IS NULL`,
      )
      .all(guildId, discordId);
    return new Set(rows.map((r) => r.role_id));
  }

  /** The member no longer has the role (staff removed it, or they left): the grant is over. */
  endGrants(guildId, discordId, roleId) {
    this.db
      .prepare(
        `UPDATE applications SET ended_at = ? WHERE guild_id = ? AND discord_id = ? AND role_id = ?
           AND status = 'approved' AND granted_at IS NOT NULL AND ended_at IS NULL`,
      )
      .run(now(), guildId, discordId, roleId);
  }

  // --- Fleet calendar ---

  addFleet(guildId, { name, type, startsAt, doctrine, formup, comms, notes, fcId, ping, createdBy }) {
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO fleets (guild_id, name, type, starts_at, doctrine, formup, comms, notes, fc_id, ping, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(guildId, name, type, startsAt, doctrine, formup, comms, notes, fcId, ping ? 1 : 0, createdBy, now());
    return this.fleet(guildId, Number(lastInsertRowid));
  }

  fleet(guildId, id) {
    return this.db.prepare('SELECT * FROM fleets WHERE guild_id = ? AND id = ?').get(guildId, id);
  }

  /** Scheduled (not cancelled) fleets forming up at or after `since`, soonest first. */
  upcomingFleets(guildId, since) {
    return this.db
      .prepare("SELECT * FROM fleets WHERE guild_id = ? AND status = 'scheduled' AND starts_at >= ? ORDER BY starts_at, id")
      .all(guildId, since);
  }

  /** Changes the given columns. A new start time resets the reminders. */
  updateFleet(guildId, id, fields) {
    const allowed = ['name', 'doctrine', 'formup', 'comms', 'notes', 'fc_id', 'starts_at'];
    const cols = Object.keys(fields).filter((c) => allowed.includes(c));
    if (cols.length) {
      const reset = cols.includes('starts_at') ? ', reminded = 0' : '';
      this.db
        .prepare(`UPDATE fleets SET ${cols.map((c) => `${c} = ?`).join(', ')}${reset} WHERE guild_id = ? AND id = ?`)
        .run(...cols.map((c) => fields[c]), guildId, id);
    }
    return this.fleet(guildId, id);
  }

  setFleetMessage(id, channelId, messageId) {
    this.db.prepare('UPDATE fleets SET channel_id = ?, message_id = ? WHERE id = ?').run(channelId, messageId, id);
    return this.db.prepare('SELECT * FROM fleets WHERE id = ?').get(id);
  }

  setFleetReminded(id, reminded) {
    this.db.prepare('UPDATE fleets SET reminded = ? WHERE id = ?').run(reminded, id);
  }

  cancelFleet(guildId, id, reason) {
    this.db.prepare("UPDATE fleets SET status = 'cancelled', cancel_reason = ? WHERE guild_id = ? AND id = ?").run(reason, guildId, id);
    return this.fleet(guildId, id);
  }

  removeFleet(guildId, id) {
    this.db.prepare('DELETE FROM fleet_rsvps WHERE fleet_id IN (SELECT id FROM fleets WHERE guild_id = ? AND id = ?)').run(guildId, id);
    this.db.prepare('DELETE FROM fleets WHERE guild_id = ? AND id = ?').run(guildId, id);
  }

  /** Forgets fleets (and their RSVPs) that formed up before `before`. */
  pruneFleets(before) {
    this.db.prepare('DELETE FROM fleet_rsvps WHERE fleet_id IN (SELECT id FROM fleets WHERE starts_at < ?)').run(before);
    this.db.prepare('DELETE FROM fleets WHERE starts_at < ?').run(before);
  }

  rsvps(fleetId) {
    return this.db.prepare('SELECT * FROM fleet_rsvps WHERE fleet_id = ?').all(fleetId);
  }

  rsvp(fleetId, discordId) {
    return this.db.prepare('SELECT * FROM fleet_rsvps WHERE fleet_id = ? AND discord_id = ?').get(fleetId, discordId);
  }

  rsvpCount(fleetId, status) {
    return this.db.prepare('SELECT count(*) AS n FROM fleet_rsvps WHERE fleet_id = ? AND status = ?').get(fleetId, status).n;
  }

  setRsvp(fleetId, discordId, status) {
    this.db
      .prepare(
        `INSERT INTO fleet_rsvps (fleet_id, discord_id, status, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (fleet_id, discord_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
      )
      .run(fleetId, discordId, status, now());
  }

  removeRsvp(fleetId, discordId) {
    this.db.prepare('DELETE FROM fleet_rsvps WHERE fleet_id = ? AND discord_id = ?').run(fleetId, discordId);
  }

  // --- Small persistent state ---

  getState(key) {
    return this.db.prepare('SELECT value FROM bot_state WHERE key = ?').get(key)?.value ?? null;
  }

  setState(key, value) {
    this.db
      .prepare('INSERT INTO bot_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }
}

/** Runs fn inside BEGIN/COMMIT, rolling back if it throws. */
function inTransaction(db, fn) {
  db.exec('BEGIN');
  try {
    fn();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
