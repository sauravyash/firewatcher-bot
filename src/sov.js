import { EmbedBuilder, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';

// Sov alerts from public ESI data (no tokens): campaigns against our sov structures, systems gained or
// lost, ADM warnings, and a timer board with pings before each timer.

const CAMPAIGN_POLL_MS = 60_000; // ESI caches campaigns 5 seconds; once a minute is plenty
const STRUCTURE_POLL_MS = 120_000; // ESI caches sov structures 2 minutes
const TICK_MS = 30_000; // timer pings and board updates
// Pings at T-60, T-15 and T-0 minutes. A ping more than LATE_LIMIT past the timer (bot was down) is skipped.
export const PING_STAGES = [3600, 900, 0];
const LATE_LIMIT = 300;
const BOARD_KEEP_ENDED = 3600; // ended timers stay on the board this long
const TIMER_RETENTION = 7 * 86400;
// /sovereignty/structures lists every sov structure in the game. A short list means ESI hiccupped, and
// treating it as real would report every system as lost.
const MIN_SOV_STRUCTURES = 100;
const BOARD_TITLE = 'Sov timers';
const BOARD_MAX = 25;
const UNKNOWN_MESSAGE = 10008;
const UNKNOWN_CHANNEL = 10003;

const CAMPAIGN_LABELS = {
  tcu_defense: 'TCU',
  ihub_defense: 'Sov Hub',
  station_defense: 'Station',
  station_freeport: 'Station freeport',
};

const ephemeral = { flags: MessageFlags.Ephemeral };
const nowSec = () => Math.floor(Date.now() / 1000);

export const sovCommands = [
  new SlashCommandBuilder()
    .setName('timer')
    .setDescription('Sov and structure timers')
    .addSubcommand((s) =>
      s
        .setName('add')
        .setDescription('Add a timer to the board')
        .addStringOption((o) => o.setName('system').setDescription('Solar system').setRequired(true).setAutocomplete(true))
        .addStringOption((o) =>
          o.setName('structure').setDescription('e.g. Sov Hub, Fortizar armor, Skyhook').setRequired(true).setMaxLength(60),
        )
        .addStringOption((o) =>
          o
            .setName('when')
            .setDescription('Time left (1d 4h 30m) or EVE time (18:30, 2026-12-10 18:30)')
            .setRequired(true),
        )
        .addStringOption((o) => o.setName('notes').setDescription('Optional notes, e.g. offensive / defensive').setMaxLength(120)),
    )
    .addSubcommand((s) => s.setName('list').setDescription('Show upcoming timers'))
    .addSubcommand((s) =>
      s
        .setName('remove')
        .setDescription('Remove a timer')
        .addIntegerOption((o) => o.setName('id').setDescription('Timer number from the board').setRequired(true)),
    ),
  new SlashCommandBuilder()
    .setName('sov')
    .setDescription('Sovereignty overview')
    .addSubcommand((s) => s.setName('status').setDescription('Holdings, lowest ADM, campaigns and next timers'))
    .addSubcommand((s) => s.setName('structures').setDescription('Corp structures from director logins, least fuel first')),
].map((c) => c.toJSON());

// --- Pure helpers (exported for tests) ---

/**
 * A timer's end from what someone typed, in unix seconds, or null if it can't be read. Accepts time left
 * ("1d 4h 30m", "in 45m") or an EVE (UTC) time ("18:30" is the next 18:30, "2026-12-10 18:30" or the
 * in-game "2026.12.10 18:30").
 */
export function parseWhen(text, now) {
  const t = String(text).trim().toLowerCase().replace(/^in\s+/, '').replace(/\s*(eve|utc)$/, '');
  const abs = t.match(/^(?:(\d{4})[-./](\d{1,2})[-./](\d{1,2})[ t]+)?(\d{1,2}):(\d{2})$/);
  if (abs) {
    const [, y, mo, d, h, mi] = abs.map(Number);
    if (h > 23 || mi > 59) return null;
    if (y) {
      const date = new Date(Date.UTC(y, mo - 1, d, h, mi));
      if (date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null; // e.g. Feb 30
      return date.getTime() / 1000;
    }
    const today = new Date(now * 1000);
    let ts = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), h, mi) / 1000;
    if (ts <= now) ts += 86400;
    return ts;
  }
  if (!/^(\d+\s*[dhms]\s*)+$/.test(t)) return null;
  const unit = { d: 86400, h: 3600, m: 60, s: 1 };
  let total = 0;
  for (const [, n, u] of t.matchAll(/(\d+)\s*([dhms])/g)) total += Number(n) * unit[u];
  return total > 0 ? now + total : null;
}

/**
 * Whether a timer needs a ping now. Returns null, or { pinged, send }: the new count of stages passed,
 * and whether to actually post (late pings for timers long over are skipped but still counted).
 */
export function pingDue(timer, now) {
  const left = timer.ends_at - now;
  const due = PING_STAGES.filter((s) => left <= s).length;
  if (due <= timer.pinged) return null;
  return { pinged: due, send: left >= -LATE_LIMIT };
}

/** Sov structures from ESI in the shape the store keeps. */
export function normalizeStructure(r) {
  return {
    structure_id: r.structure_id,
    alliance_id: r.alliance_id,
    system_id: r.solar_system_id,
    type_id: r.structure_type_id,
    adm: r.vulnerability_occupancy_level ?? null,
    vuln_start: r.vulnerable_start_time ?? null,
    vuln_end: r.vulnerable_end_time ?? null,
  };
}

/**
 * Compares two snapshots of watched structures. Gains are only reported for alliances watched last time
 * too (a newly watched alliance isn't a gain), and losses only for alliances still watched.
 */
export function diffHoldings(before, after, { watchedBefore, watchedNow }) {
  const prev = new Map(before.map((r) => [r.structure_id, r]));
  const next = new Map(after.map((r) => [r.structure_id, r]));
  return {
    gained: after.filter((r) => !prev.has(r.structure_id) && watchedBefore.has(r.alliance_id)),
    lost: before.filter((r) => !next.has(r.structure_id) && watchedNow.has(r.alliance_id)),
    kept: after.filter((r) => prev.has(r.structure_id)).map((r) => ({ before: prev.get(r.structure_id), after: r })),
  };
}

/** True when ADM just fell below the warning level. A level of 0 turns warnings off. */
export function admDropped(before, after, threshold) {
  if (!threshold || after.adm == null || after.adm >= threshold) return false;
  return before.adm == null || before.adm >= threshold;
}

/** "Dec 10 18:30 EVE" */
export function fmtEve(ts) {
  const d = new Date(ts * 1000);
  const month = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  return `${month} ${d.getUTCDate()} ${d.toISOString().slice(11, 16)} EVE`;
}

export function timerLine(t, now) {
  const state = t.ends_at <= now ? '🔴' : '⏳';
  const notes = t.notes ? ` · ${t.notes}` : '';
  return `${state} \`#${t.id}\` **${t.system_name}** · ${t.structure} · <t:${t.ends_at}:R> · ${fmtEve(t.ends_at)}${notes}`;
}

/** Lines for a list of timers, cut to fit one embed. */
function timerLines(timers, now) {
  const lines = timers.slice(0, BOARD_MAX).map((t) => timerLine(t, now));
  if (timers.length > BOARD_MAX) lines.push(`…and ${timers.length - BOARD_MAX} more. Use \`/timer list\`.`);
  return lines;
}

/** Cuts lines to fit an embed description. */
function fit(lines, max = 4000) {
  const out = [];
  let size = 0;
  for (const line of lines) {
    if (size + line.length + 1 > max) {
      out.push('…');
      break;
    }
    out.push(line);
    size += line.length + 1;
  }
  return out.join('\n');
}

// --- The watcher ---

export class SovWatcher {
  constructor({ client, store, eve, verifier }) {
    this.client = client;
    this.store = store;
    this.eve = eve;
    this.verifier = verifier;
    this.holdings = store.sovHoldings();
    this.campaigns = [];
    this.boards = new Map(); // guildId → last board text, so unchanged boards aren't edited
    this.structures = null; // the StructureWatcher, for /sov structures (set in index.js)
  }

  /** Servers with a "sov" block, read live so guilds.json edits apply on the next sync. */
  sovGuilds() {
    return [...this.verifier.guilds.values()].filter((g) => g.sov);
  }

  start() {
    const every = (ms, name, fn) => {
      const run = () => fn().catch((err) => console.error(`Sov ${name} failed:`, err.message));
      run();
      setInterval(run, ms);
    };
    every(CAMPAIGN_POLL_MS, 'campaign poll', () => this.pollCampaigns());
    every(STRUCTURE_POLL_MS, 'structure poll', () => this.pollStructures());
    every(TICK_MS, 'timer tick', () => this.tick());
  }

  async send(channelId, message, guildName) {
    try {
      const channel = await this.client.channels.fetch(channelId);
      return await channel.send(message);
    } catch (err) {
      console.error(`Couldn't post sov alert in ${channelId} (${guildName}): ${err.message}`);
      return null;
    }
  }

  ping(sov) {
    return sov.pingRoleId
      ? { content: `<@&${sov.pingRoleId}>`, allowedMentions: { roles: [sov.pingRoleId] } }
      : { allowedMentions: { parse: [] } };
  }

  async nameOf(ids) {
    try {
      return await this.eve.names(ids);
    } catch (err) {
      console.error('Sov name lookup failed:', err.message);
      return new Map();
    }
  }

  // --- Campaigns: entosis fights over our structures ---

  async pollCampaigns() {
    const guilds = this.sovGuilds();
    if (!guilds.length) return;
    this.campaigns = await this.eve.sovCampaigns();
    const names = await this.nameOf(this.campaigns.map((c) => c.solar_system_id));
    const now = nowSec();

    for (const g of guilds) {
      const ours = this.campaigns.filter((c) => g.sov.allianceIds.has(c.defender_id));
      const key = `campaigns:${g.guildId}`;
      const seen = new Set(JSON.parse(this.store.getState(key) ?? '[]'));
      const lines = [];
      let urgent = false;

      for (const c of ours) {
        const system = names.get(c.solar_system_id) ?? `system ${c.solar_system_id}`;
        const label = CAMPAIGN_LABELS[c.event_type] ?? c.event_type;
        const start = Math.floor(Date.parse(c.start_time) / 1000);
        const sourceKey = `campaign:${c.campaign_id}`;
        const existing = this.store.timerBySource(g.guildId, sourceKey);
        if (existing && existing.ends_at !== start) this.store.setTimerEnd(g.guildId, existing.id, start);
        if (seen.has(c.campaign_id)) continue;

        const timer = existing ?? this.store.addTimer(g.guildId, {
          systemId: c.solar_system_id, systemName: system, structure: label, notes: 'Defend (entosis)',
          endsAt: start, sourceKey, createdBy: 'bot',
        });
        const when = start > now ? `Command nodes spawn <t:${start}:R> (${fmtEve(start)}).` : 'The fight is on now.';
        lines.push(`⚔️ **${label}** in **${system}** is contested. ${when}${timer ? ` Timer \`#${timer.id}\`.` : ''}`);
        urgent = true;
      }
      const ourIds = new Set(ours.map((c) => c.campaign_id));
      for (const id of seen) {
        if (!ourIds.has(id)) {
          const timer = this.store.timerBySource(g.guildId, `campaign:${id}`);
          lines.push(`🏁 The fight${timer ? ` over the ${timer.structure} in **${timer.system_name}**` : ''} is over.`);
        }
      }
      this.store.setState(key, JSON.stringify([...ourIds]));
      if (lines.length) await this.postAlert(g, 'Sov campaigns', lines, urgent ? 0xe74c3c : 0x95a5a6);
    }
  }

  async postAlert(g, title, lines, color, { ping = true } = {}) {
    const embed = new EmbedBuilder().setColor(color).setTitle(title).setDescription(fit(lines)).setTimestamp();
    const mention = ping ? this.ping(g.sov) : { allowedMentions: { parse: [] } };
    await this.send(g.sov.alertChannelId, { ...mention, embeds: [embed] }, g.name);
    if (ping) await this.updateBoard(g).catch((err) => console.error(`Timer board update failed (${g.name}):`, err.message));
  }

  // --- Sov structures: systems gained or lost, ADM ---

  async pollStructures() {
    const guilds = this.sovGuilds();
    if (!guilds.length) return;
    const all = await this.eve.sovStructures();
    if (all.length < MIN_SOV_STRUCTURES) {
      console.warn(`Sov structures poll returned only ${all.length} rows; skipping it.`);
      return;
    }
    const watchedNow = new Set(guilds.flatMap((g) => [...g.sov.allianceIds]));
    const current = all.filter((r) => watchedNow.has(r.alliance_id)).map(normalizeStructure);
    const before = this.store.sovHoldings();
    const watchedState = this.store.getState('sov_watched');

    this.store.replaceSovHoldings(current);
    this.store.setState('sov_watched', JSON.stringify([...watchedNow]));
    this.holdings = current;
    // Look up names for everything we hold now and just lost, for the alerts and autocomplete.
    const ids = [...current, ...before].flatMap((r) => [r.system_id, r.type_id]);
    this.names = await this.nameOf(ids);
    if (watchedState === null) return; // first run: nothing to compare with

    const diff = diffHoldings(before, current, { watchedBefore: new Set(JSON.parse(watchedState)), watchedNow });
    const where = (r) => `**${this.names.get(r.type_id) ?? 'Sov structure'}** in **${this.names.get(r.system_id) ?? r.system_id}**`;
    for (const g of guilds) {
      const mine = (r) => g.sov.allianceIds.has(r.alliance_id);
      const lost = diff.lost.filter(mine).map((r) => `🔥 Lost ${where(r)}.`);
      const gained = diff.gained.filter(mine).map((r) => `🏳️ Gained ${where(r)}.`);
      const adm = diff.kept
        .filter(({ before: b, after: a }) => mine(a) && admDropped(b, a, g.sov.admWarnBelow))
        .map(({ after: a }) => `📉 ADM in **${this.names.get(a.system_id) ?? a.system_id}** fell to **${a.adm.toFixed(1)}** (warning below ${g.sov.admWarnBelow}). Rat and mine there.`);
      if (lost.length) await this.postAlert(g, 'Sov lost', lost, 0xe74c3c);
      if (gained.length || adm.length) {
        await this.postAlert(g, 'Sov update', [...gained, ...adm], 0xf1c40f, { ping: false });
      }
    }
  }

  // --- Timers: pings and the board ---

  async tick() {
    const now = nowSec();
    this.store.pruneTimers(now - TIMER_RETENTION);
    for (const g of this.sovGuilds()) {
      for (const t of this.store.timersSince(g.guildId, now - LATE_LIMIT - TICK_MS)) {
        const due = pingDue(t, now);
        if (!due) continue;
        this.store.setTimerPinged(t.id, due.pinged);
        if (!due.send) continue;
        const what = `**${t.structure}** in **${t.system_name}**`;
        const text = t.ends_at > now
          ? `⏰ ${what} comes out <t:${t.ends_at}:R> (${fmtEve(t.ends_at)}).`
          : `🔴 ${what} is out now.`;
        const mention = this.ping(g.sov);
        await this.send(g.sov.timerChannelId, {
          ...mention,
          content: [mention.content, text, t.notes && `> ${t.notes}`].filter(Boolean).join('\n'),
        }, g.name);
      }
      await this.updateBoard(g).catch((err) => console.error(`Timer board update failed (${g.name}):`, err.message));
    }
  }

  /** Keeps one board message per server up to date, editing it in place. */
  async updateBoard(g) {
    const now = nowSec();
    const timers = this.store.timersSince(g.guildId, now - BOARD_KEEP_ENDED);
    const text = timers.length ? timerLines(timers, now).join('\n') : 'No timers. Add one with `/timer add`.';
    const channelId = g.sov.timerChannelId;
    const key = `board:${g.guildId}`;
    const [savedChannel, savedMessage] = (this.store.getState(key) ?? '/').split('/');
    if (this.boards.get(g.guildId) === `${channelId}|${text}` && savedChannel === channelId) return;

    const embed = new EmbedBuilder()
      .setColor(0xe67e22)
      .setTitle(BOARD_TITLE)
      .setDescription(text)
      .setFooter({ text: 'Updated automatically. /timer add to add one, /timer remove to drop one.' });
    const channel = await this.client.channels.fetch(channelId);
    let message = null;
    if (savedChannel === channelId && savedMessage) {
      try {
        message = await channel.messages.fetch(savedMessage);
        await message.edit({ embeds: [embed] });
      } catch (err) {
        if (err.code !== UNKNOWN_MESSAGE) throw err;
        message = null; // someone deleted the board; post a new one
      }
    } else if (savedChannel && savedMessage) {
      // The timer channel changed: tidy up the old board.
      this.client.channels.fetch(savedChannel)
        .then((c) => c.messages.delete(savedMessage))
        .catch((err) => { if (![UNKNOWN_MESSAGE, UNKNOWN_CHANNEL].includes(err.code)) console.warn('Old board not deleted:', err.message); });
    }
    if (!message) {
      message = await channel.send({ embeds: [embed], flags: MessageFlags.SuppressNotifications });
      message.pin().catch(() => {}); // needs Pin Messages; the board works without it
      this.store.setState(key, `${channelId}/${message.id}`);
    }
    this.boards.set(g.guildId, `${channelId}|${text}`);
  }

  // --- /timer and /sov ---

  canUse(interaction, sov) {
    if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return true;
    const roles = interaction.member?.roles;
    const ids = roles?.cache ? [...roles.cache.keys()] : (roles ?? []);
    return ids.some((id) => sov.opsRoleIds.has(id));
  }

  async handleInteraction(interaction) {
    const g = this.verifier.guilds.get(interaction.guildId);
    if (interaction.isAutocomplete()) {
      if (!g?.sov || !this.canUse(interaction, g.sov)) return interaction.respond([]);
      const typed = interaction.options.getFocused().toLowerCase();
      const systems = [...new Set(this.holdings.filter((h) => g.sov.allianceIds.has(h.alliance_id)).map((h) => this.names?.get(h.system_id)))]
        .filter((n) => n && n.toLowerCase().includes(typed))
        .sort()
        .slice(0, 25);
      return interaction.respond(systems.map((n) => ({ name: n, value: n })));
    }
    if (!interaction.isChatInputCommand()) return;
    if (!g?.sov) return interaction.reply({ ...ephemeral, content: "Sov alerts aren't set up on this server." });
    if (!this.canUse(interaction, g.sov)) {
      return interaction.reply({ ...ephemeral, content: 'Only sov ops staff can use this.' });
    }

    const sub = `${interaction.commandName} ${interaction.options.getSubcommand()}`;
    switch (sub) {
      case 'timer add':
        return this.addTimer(interaction, g);
      case 'timer list': {
        const now = nowSec();
        const timers = this.store.timersSince(g.guildId, now - BOARD_KEEP_ENDED);
        return interaction.reply({
          ...ephemeral,
          content: timers.length ? fit(timers.map((t) => timerLine(t, now)), 1900) : 'No upcoming timers.',
        });
      }
      case 'timer remove': {
        const id = interaction.options.getInteger('id', true);
        const timer = this.store.timer(g.guildId, id);
        if (!timer || !this.store.removeTimer(g.guildId, id)) {
          return interaction.reply({ ...ephemeral, content: `There's no timer #${id}.` });
        }
        await interaction.reply({ ...ephemeral, content: `Removed timer #${id} (${timer.structure} in ${timer.system_name}).` });
        return this.updateBoard(g).catch((err) => console.error('Timer board update failed:', err.message));
      }
      case 'sov status':
        return interaction.reply({ ...ephemeral, embeds: [this.statusEmbed(g)] });
      case 'sov structures': {
        await interaction.deferReply(ephemeral);
        const lines = this.structures ? await this.structures.statusLines(g) : [];
        return interaction.editReply(
          lines.length ? fit(lines, 1900) : 'No structure data yet. A director with Station Manager needs to run `/esi add`.',
        );
      }
    }
  }

  async addTimer(interaction, g) {
    await interaction.deferReply(ephemeral);
    const now = nowSec();
    const endsAt = parseWhen(interaction.options.getString('when', true), now);
    if (endsAt === null) {
      return interaction.editReply("I couldn't read that time. Use time left like `1d 4h 30m`, or EVE time like `18:30` or `2026-12-10 18:30`.");
    }
    if (endsAt <= now) return interaction.editReply('That time has already passed.');

    const typed = interaction.options.getString('system', true).trim();
    const systemId = await this.eve.idForName('systems', typed);
    if (!systemId) return interaction.editReply(`There's no solar system called "${typed}".`);
    const systemName = (await this.nameOf([systemId])).get(systemId) ?? typed;

    const timer = this.store.addTimer(g.guildId, {
      systemId,
      systemName,
      structure: interaction.options.getString('structure', true).trim(),
      notes: interaction.options.getString('notes')?.trim() ?? '',
      endsAt,
      createdBy: interaction.user.id,
    });
    await this.updateBoard(g).catch((err) => console.error('Timer board update failed:', err.message));
    return interaction.editReply(`Added timer \`#${timer.id}\`: ${timer.structure} in **${systemName}**, <t:${endsAt}:R> (${fmtEve(endsAt)}).`);
  }

  statusEmbed(g) {
    const now = nowSec();
    const mine = this.holdings.filter((h) => g.sov.allianceIds.has(h.alliance_id));
    const name = (id) => this.names?.get(id) ?? String(id);
    const systems = new Map();
    for (const h of mine) {
      const s = systems.get(h.system_id) ?? { system: name(h.system_id), adm: h.adm, vulnStart: h.vuln_start };
      if (h.adm != null && (s.adm == null || h.adm < s.adm)) s.adm = h.adm;
      systems.set(h.system_id, s);
    }
    const lowest = [...systems.values()]
      .filter((s) => s.adm != null)
      .sort((a, b) => a.adm - b.adm)
      .slice(0, 8)
      .map((s) => {
        const vuln = s.vulnStart ? ` · vulnerable from <t:${Math.floor(Date.parse(s.vulnStart) / 1000)}:t>` : '';
        return `**${s.system}** ADM ${s.adm.toFixed(1)}${vuln}`;
      });
    const campaigns = this.campaigns
      .filter((c) => g.sov.allianceIds.has(c.defender_id))
      .map((c) => {
        const start = Math.floor(Date.parse(c.start_time) / 1000);
        const score = c.defender_score != null ? ` · defender ${Math.round(c.defender_score * 100)}%` : '';
        return `⚔️ ${CAMPAIGN_LABELS[c.event_type] ?? c.event_type} in **${name(c.solar_system_id)}** <t:${start}:R>${score}`;
      });
    const timers = this.store.timersSince(g.guildId, now).slice(0, 5).map((t) => timerLine(t, now));

    return new EmbedBuilder()
      .setColor(0xe67e22)
      .setTitle('Sov status')
      .addFields(
        { name: 'Holdings', value: `${systems.size} system(s), ${mine.length} sov structure(s)` },
        { name: 'Lowest ADM', value: fit(lowest, 1000) || 'None' },
        { name: 'Campaigns against us', value: fit(campaigns, 1000) || 'None' },
        { name: 'Next timers', value: fit(timers, 1000) || 'None' },
      )
      .setTimestamp();
  }
}
