import { TokenRevokedError } from './eve.js';
import { fmtEve } from './sov.js';

// Alerts that need a director login (see vault.js): structure notifications (under attack, reinforced,
// entosis, skyhooks...) and each corp's structures (fuel, reinforcement timers). Alerts go to every
// server whose sov block lists the director's alliance.

const NOTIFICATION_SCOPE = 'esi-characters.read_notifications.v1';
const STRUCTURE_SCOPE = 'esi-corporations.read_structures.v1';
const NOTIFICATION_EVERY_S = 600; // ESI caches notifications 10 minutes per character
const STRUCTURE_POLL_MS = 30 * 60_000; // ESI caches corp structures an hour
const TICK_MS = 60_000;
// Older notifications (a new login's backlog, or the bot was down) still make timers, but aren't announced.
const FRESH_S = 6 * 3600;
const SEEN_RETENTION_S = 45 * 86400;
// Fuel warnings at 7, 3 and 1 days left. The last one pings.
export const FUEL_DAYS = [7, 3, 1];
// Two reports of the same reinforcement (notification and structure list) within this many seconds are one timer.
const SAME_TIMER_S = 900;
const FILETIME_UNIX_OFFSET_S = 11644473600;

/**
 * The structure notifications the bot reports. timer: the reinforcement this starts, made into a timer.
 * Sov hub reinforcements aren't here: the public campaign alerts already cover them.
 */
export const NOTIFICATIONS = {
  StructureUnderAttack: { icon: '💥', text: 'is under attack', ping: true },
  StructureLostShields: { icon: '🛡️', text: 'lost shields. Armor timer', ping: true, timer: 'armor' },
  StructureLostArmor: { icon: '🧱', text: 'lost armor. Hull timer', ping: true, timer: 'hull' },
  StructureDestroyed: { icon: '☠️', text: 'was destroyed', ping: true },
  StructureWentLowPower: { icon: '🪫', text: 'went low power', ping: true },
  StructureNoReagentsAlert: { icon: '🧪', text: 'is out of reagents', ping: true },
  StructureLowReagentsAlert: { icon: '🧪', text: 'is low on reagents', ping: false },
  StructureServicesOffline: { icon: '🔌', text: 'has services offline', ping: false },
  StructureUnanchoring: { icon: '⚓', text: 'started unanchoring', ping: false },
  EntosisCaptureStarted: { icon: '📡', text: 'is being entosised', ping: true },
  SovStructureDestroyed: { icon: '☠️', text: 'was destroyed', ping: true },
  SkyhookUnderAttack: { icon: '💥', text: 'is under attack', ping: true },
  SkyhookLostShields: { icon: '🛡️', text: 'lost shields. Reinforced until', ping: true, timer: 'reinforced' },
  SkyhookDestroyed: { icon: '☠️', text: 'was destroyed', ping: true },
  MercenaryDenAttacked: { icon: '💥', text: 'is under attack', ping: false },
  MercenaryDenReinforced: { icon: '🛡️', text: 'was reinforced', ping: false, timer: 'reinforced' },
  OrbitalAttacked: { icon: '💥', text: 'is under attack', ping: false },
  OrbitalReinforced: { icon: '🛡️', text: 'was reinforced', ping: false, timer: 'reinforced' },
};

// Corp structure states that mean a reinforcement timer is running, and what comes out at its end.
const REINFORCE_STATES = { armor_reinforce: 'armor', hull_reinforce: 'hull' };

// --- Pure helpers (exported for tests) ---

/**
 * Notification text is YAML. Only the top-level scalar fields are needed (ids, times, percentages), so
 * this reads `key: value` lines and skips nested lists. YAML anchors (`&id001 123`) are dropped.
 */
export function parseNotificationText(text) {
  const out = {};
  for (const line of String(text ?? '').split('\n')) {
    const m = line.match(/^([A-Za-z]\w*):\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim().replace(/^&\w+\s+/, '');
    if (value === '' || value.startsWith('*')) continue;
    if (/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(value)) value = Number(value);
    else if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    out[m[1]] = value;
  }
  return out;
}

/** Windows FILETIME (100 ns ticks since 1601) to unix seconds. */
export function filetimeToUnix(ticks) {
  return Math.round(ticks / 1e7 - FILETIME_UNIX_OFFSET_S);
}

/**
 * What a notification means, or null if it isn't one the bot reports. timerEnd is set for
 * reinforcements: from timeLeft (a duration in 100 ns ticks) or an absolute exit time.
 */
export function readNotification(n) {
  const def = NOTIFICATIONS[n.type];
  if (!def) return null;
  const f = parseNotificationText(n.text);
  const at = Math.floor(Date.parse(n.timestamp) / 1000);
  const structureId = f.structureID ?? f.itemID ?? null;
  const systemId = f.solarsystemID ?? f.solarSystemID ?? null;
  let timerEnd = null;
  if (def.timer) {
    if (typeof f.timeLeft === 'number') timerEnd = at + Math.round(f.timeLeft / 1e7);
    else if (typeof f.reinforceExitTime === 'number') timerEnd = filetimeToUnix(f.reinforceExitTime);
    else if (typeof f.decloakTime === 'number') timerEnd = filetimeToUnix(f.decloakTime);
  }
  return {
    def,
    type: n.type,
    at,
    // Each director gets their own copy of a corp notification, with its own id.
    key: `${n.type}:${n.timestamp}:${structureId ?? systemId ?? ''}`,
    structureId,
    systemId,
    typeId: f.structureTypeID ?? f.typeID ?? null,
    shield: f.shieldPercentage,
    armor: f.armorPercentage,
    hull: f.hullPercentage,
    timerEnd,
  };
}

/** How many fuel warnings apply: 0 with over 7 days left (or no fuel data), up to 3 at a day or less. */
export function fuelStage(fuelExpires, now) {
  if (!fuelExpires) return 0;
  const left = fuelExpires - now;
  return FUEL_DAYS.filter((d) => left <= d * 86400).length;
}

/** "3d 4h", "5h 20m", "out" */
export function fmtLeft(seconds) {
  if (seconds <= 0) return 'out';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d ? `${d}d ${h}h` : `${h}h ${m}m`;
}

const ts = (iso) => (iso ? Math.floor(Date.parse(iso) / 1000) : null);

// --- The watcher ---

export class StructureWatcher {
  constructor({ store, eve, vault, sovWatcher }) {
    this.store = store;
    this.eve = eve;
    this.vault = vault;
    this.sov = sovWatcher;
    this.nextPoll = new Map(); // characterId → unix second its notifications are next read
    this.problems = new Map(); // characterId → why its structures couldn't be read (for /sov structures)
  }

  start() {
    if (!this.vault.enabled) return;
    const every = (ms, name, fn) => {
      const run = () => fn().catch((err) => console.error(`Structure ${name} failed:`, err.message));
      setTimeout(run, 90_000); // after the vault's first login check
      setInterval(run, ms);
    };
    every(TICK_MS, 'notification poll', () => this.pollNotifications());
    every(STRUCTURE_POLL_MS, 'structure poll', () => this.pollStructures());
  }

  /** Servers that want alerts about this alliance. */
  guildsFor(allianceId) {
    return allianceId ? this.sov.sovGuilds().filter((g) => g.sov.allianceIds.has(allianceId)) : [];
  }

  /** "Fortizar "X-7 - Home" in X-7OMU" from whatever is known about a structure. */
  async describe({ structureId, systemId, typeId }) {
    const known = structureId ? this.store.corpStructure(structureId) : null;
    const sys = systemId ?? known?.system_id;
    const type = typeId ?? known?.type_id;
    const names = await this.sov.nameOf([sys, type].filter(Boolean));
    const typeName = names.get(type) ?? 'Structure';
    const named = known?.name ? ` "${known.name}"` : '';
    return { label: `${typeName}${named}`, system: names.get(sys) ?? (sys ? `system ${sys}` : 'unknown system'), systemId: sys };
  }

  /**
   * Adds a reinforcement timer unless the same one is already on the board (from the other source).
   * Returns the timer and whether it's new.
   */
  addReinforceTimer(g, { structureId, systemId, system, label, endsAt, stage }) {
    const prefix = `reinforce:${structureId ?? systemId}:`;
    const existing = this.store.timerNear(g.guildId, prefix, endsAt, SAME_TIMER_S);
    if (existing) return { timer: existing, created: false };
    const timer = this.store.addTimer(g.guildId, {
      systemId, systemName: system, structure: `${label} (${stage})`, notes: 'Defend', endsAt,
      sourceKey: `${prefix}${stage}:${endsAt}`, createdBy: 'bot',
    });
    return { timer, created: Boolean(timer) };
  }

  // --- Notifications ---

  /** Reads each login's notifications every 10 minutes, spreading logins of one corp across that window. */
  async pollNotifications() {
    const now = Math.floor(Date.now() / 1000);
    this.store.pruneNotifications(now - SEEN_RETENTION_S);
    const logins = this.vault.logins(NOTIFICATION_SCOPE).filter((l) => this.guildsFor(l.alliance_id).length);
    const byCorp = Map.groupBy(logins, (l) => l.corporation_id);
    for (const group of byCorp.values()) {
      group.forEach((l, i) => {
        if (!this.nextPoll.has(l.character_id)) this.nextPoll.set(l.character_id, now + Math.floor((i * NOTIFICATION_EVERY_S) / group.length));
      });
    }
    for (const login of logins) {
      if (this.nextPoll.get(login.character_id) > now) continue;
      this.nextPoll.set(login.character_id, now + NOTIFICATION_EVERY_S);
      try {
        const token = await this.vault.accessToken(login.character_id);
        const notifications = await this.eve.esi(`/characters/${login.character_id}/notifications/`, { token });
        await this.handleNotifications(login, notifications, now);
      } catch (err) {
        if (!(err instanceof TokenRevokedError)) console.error(`Notifications for ${login.name} failed:`, err.message);
      }
    }
  }

  async handleNotifications(login, notifications, now) {
    const guilds = this.guildsFor(login.alliance_id);
    const events = notifications
      .map(readNotification)
      .filter(Boolean)
      .sort((a, b) => a.at - b.at)
      .filter((e) => this.store.markNotificationSeen(e.key));
    if (!events.length) return;

    for (const g of guilds) {
      const lines = [];
      let ping = false;
      for (const e of events) {
        const where = await this.describe(e);
        const fresh = e.at >= now - FRESH_S;
        let timerText = '';
        if (e.timerEnd && e.timerEnd > now) {
          const { timer } = this.addReinforceTimer(g, { ...e, ...where, endsAt: e.timerEnd, stage: e.def.timer });
          timerText = ` <t:${e.timerEnd}:R> (${fmtEve(e.timerEnd)})${timer ? ` · timer \`#${timer.id}\`` : ''}`;
        }
        if (!fresh) continue;
        const hp = typeof e.shield === 'number'
          ? ` (S ${Math.round(e.shield)}% · A ${Math.round(e.armor ?? 0)}% · H ${Math.round(e.hull ?? 0)}%)`
          : '';
        lines.push(`${e.def.icon} **${where.label}** in **${where.system}** ${e.def.text}${timerText}${hp}`);
        ping ||= e.def.ping;
      }
      if (lines.length) await this.sov.postAlert(g, 'Structure alerts', lines, ping ? 0xe74c3c : 0xf39c12, { ping });
      else await this.sov.updateBoard(g).catch(() => {});
    }
  }

  // --- Corp structures: fuel and reinforcement timers ---

  async pollStructures() {
    const logins = this.vault.logins(STRUCTURE_SCOPE).filter((l) => this.guildsFor(l.alliance_id).length);
    for (const [corporationId, group] of Map.groupBy(logins, (l) => l.corporation_id)) {
      let rows = null;
      for (const login of group) {
        try {
          const token = await this.vault.accessToken(login.character_id);
          rows = await this.eve.esiPaged(`/corporations/${corporationId}/structures/`, { token });
          this.problems.delete(login.character_id);
          break;
        } catch (err) {
          if (err instanceof TokenRevokedError) continue;
          // 403: the character doesn't hold Station Manager in game. Try the corp's next login.
          const why = err.status === 403 ? 'needs the Station Manager role in game' : err.message;
          this.problems.set(login.character_id, { name: login.name, why });
          if (err.status !== 403) console.error(`Structures for corp ${corporationId} via ${login.name} failed:`, err.message);
        }
      }
      if (rows) await this.handleStructures(corporationId, group[0].alliance_id, rows);
    }
  }

  async handleStructures(corporationId, allianceId, rows) {
    const now = Math.floor(Date.now() / 1000);
    const before = new Map(this.store.corpStructures(corporationId).map((s) => [s.structure_id, s]));
    const snapshot = rows.map((r) => {
      const fuelExpires = ts(r.fuel_expires);
      const stage = fuelStage(fuelExpires, now);
      const previous = before.get(r.structure_id)?.fuel_stage ?? 0;
      return {
        structure_id: r.structure_id,
        alliance_id: allianceId,
        name: r.name ?? null,
        system_id: r.system_id,
        type_id: r.type_id,
        fuel_expires: fuelExpires,
        state: r.state,
        state_timer_end: ts(r.state_timer_end),
        // Warn once per stage. A refuel lowers the stage, so the warnings can come again later.
        fuel_stage: stage,
        warn: stage > previous,
      };
    });
    this.store.replaceCorpStructures(corporationId, snapshot);

    for (const g of this.guildsFor(allianceId)) {
      const fuel = [];
      let urgent = false;
      const timers = [];
      for (const s of snapshot) {
        const where = await this.describe({ structureId: s.structure_id, systemId: s.system_id, typeId: s.type_id });
        if (s.warn) {
          fuel.push(`⛽ **${where.label}** in **${where.system}** has **${fmtLeft(s.fuel_expires - now)}** of fuel left (until ${fmtEve(s.fuel_expires)}).`);
          urgent ||= s.fuel_stage === FUEL_DAYS.length;
        }
        const stage = REINFORCE_STATES[s.state];
        if (stage && s.state_timer_end > now) {
          const { timer, created } = this.addReinforceTimer(g, {
            structureId: s.structure_id, systemId: s.system_id, system: where.system, label: where.label, endsAt: s.state_timer_end, stage,
          });
          if (created) timers.push(`🛡️ **${where.label}** in **${where.system}** is reinforced: ${stage} timer <t:${s.state_timer_end}:R> (${fmtEve(s.state_timer_end)}) · timer \`#${timer.id}\``);
        }
      }
      if (timers.length) await this.sov.postAlert(g, 'Structures reinforced', timers, 0xe74c3c);
      if (fuel.length) await this.sov.postAlert(g, 'Structure fuel', fuel, urgent ? 0xe74c3c : 0xf39c12, { ping: urgent });
    }
  }

  /** Lines for /sov structures: every known structure of the server's alliances, least fuel first. */
  async statusLines(g) {
    const now = Math.floor(Date.now() / 1000);
    const lines = [];
    for (const s of this.store.structuresForAlliances(g.sov.allianceIds)) {
      const where = await this.describe({ structureId: s.structure_id, systemId: s.system_id, typeId: s.type_id });
      const fuel = s.fuel_expires ? `⛽ ${fmtLeft(s.fuel_expires - now)}` : '⛽ no fuel data';
      const state = REINFORCE_STATES[s.state] ? ` · 🛡️ ${REINFORCE_STATES[s.state]} timer <t:${s.state_timer_end}:R>` : '';
      lines.push(`**${where.system}** · ${where.label} · ${fuel}${state}`);
    }
    for (const { name, why } of this.problems.values()) lines.push(`⚠️ Can't read structures with ${name}'s login: ${why}.`);
    return lines;
  }
}
