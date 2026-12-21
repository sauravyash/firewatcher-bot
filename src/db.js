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
