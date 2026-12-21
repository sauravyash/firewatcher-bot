import { EmbedBuilder, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { TokenRevokedError } from './eve.js';
import { fmtEve } from './sov.js';

// Mining leaderboard and moon chunk alerts, read through director logins (see vault.js) from the corp
// mining observers (refineries) of the corps a server's "mining" block lists.

export const MINING_SCOPE = 'esi-industry.read_corporation_mining.v1';
const LEDGER_POLL_MS = 60 * 60_000; // ESI caches observers and their ledgers an hour
const EXTRACTION_POLL_MS = 30 * 60_000; // ESI caches extractions 30 minutes
const TICK_MS = 60_000;
// A heads-up this long before a chunk arrives, then an alert when it does.
export const CHUNK_WARN_S = 3600;
// Ledger rows are kept this long, so "all time" means the last 13 months or so.
export const RETENTION_DAYS = 400;
// Mining late on the last day of a month reaches the ledger hours later, so the monthly results wait.
const MONTHLY_DELAY_S = 12 * 3600;
const TOP_DEFAULT = 10;

const ephemeral = { flags: MessageFlags.Ephemeral };
const nowSec = () => Math.floor(Date.now() / 1000);
const ts = (iso) => Math.floor(Date.parse(iso) / 1000);

export const miningCommands = [
  new SlashCommandBuilder()
    .setName('mining')
    .setDescription('Mining leaderboard and moon chunks')
    .addSubcommand((s) =>
      s
        .setName('top')
        .setDescription('Top miners by ISK value')
        .addStringOption((o) =>
          o
            .setName('period')
            .setDescription('Default: this month')
            .addChoices(
              { name: 'This month', value: 'month' },
              { name: 'Last month', value: 'last' },
              { name: 'All time', value: 'all' },
            ),
        ),
    )
    .addSubcommand((s) => s.setName('moons').setDescription('Moon chunks on their way')),
].map((c) => c.toJSON());

// --- Pure helpers (exported for tests) ---

const day = (y, m) => new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
const monthName = (y, m) => new Date(Date.UTC(y, m, 1)).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * The days a period covers, as YYYY-MM-DD bounds (from inclusive, to exclusive; null for no bound), in
 * EVE time. period is "month" (this month), "last" (last month) or "all".
 */
export function periodRange(period, now) {
  const d = new Date(now * 1000);
  const [y, m] = [d.getUTCFullYear(), d.getUTCMonth()];
  if (period === 'last') return { key: day(y, m - 1).slice(0, 7), from: day(y, m - 1), to: day(y, m), label: monthName(y, m - 1) };
  if (period === 'all') return { key: 'all', from: null, to: null, label: 'All time' };
  return { key: day(y, m).slice(0, 7), from: day(y, m), to: day(y, m + 1), label: monthName(y, m) };
}

/** Unix second the current month started (EVE time). */
export function monthStartUnix(now) {
  const d = new Date(now * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
}

/**
 * The price an ore is valued at: CCP's adjusted_price, or average_price when there's none. Null if
 * neither is known. adjusted_price is CCP's smoothed price over weeks of trades: it exists for nearly
 * every ore and moon ore, including ones barely traded raw, and one silly order can't move it.
 */
export function pickPrice(row) {
  for (const p of [row.adjusted_price, row.average_price]) if (typeof p === 'number' && p > 0) return p;
  return null;
}

/** Observer ledger rows from ESI in the shape the store keeps. */
export function ledgerRows(rows) {
  return rows.map((r) => ({
    character_id: r.character_id,
    type_id: r.type_id,
    day: String(r.last_updated).slice(0, 10),
    quantity: r.quantity,
    recorded_corporation_id: r.recorded_corporation_id ?? null,
  }));
}

/** Moon extractions from ESI in the shape the store keeps. */
export function extractionRows(rows) {
  return rows.map((r) => ({
    structure_id: r.structure_id,
    moon_id: r.moon_id,
    started_at: ts(r.extraction_start_time),
    chunk_arrival: ts(r.chunk_arrival_time),
    natural_decay: ts(r.natural_decay_time),
  }));
}

/**
 * Whether an extraction needs an alert now. notified is 1 after the heads-up and 2 after the arrival
 * alert. Returns null, or { notified, send }: send is false for alerts that came due while the bot was
 * down and are no use any more (the chunk already fractured on its own).
 */
export function chunkDue(e, now) {
  const left = e.chunk_arrival - now;
  const due = left <= 0 ? 2 : left <= CHUNK_WARN_S ? 1 : 0;
  if (due <= e.notified) return null;
  return { notified: due, send: due === 1 || now < e.natural_decay };
}

/** "1.23B", "456.7M", "12.3k" */
export function fmtIsk(n) {
  const units = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'k']];
  for (const [size, unit] of units) {
    if (Math.abs(n) >= size) return `${(n / size).toFixed(n / size >= 100 ? 0 : n / size >= 10 ? 1 : 2)}${unit}`;
  }
  return String(Math.round(n));
}

const isoDay = (unix) => new Date(unix * 1000).toISOString().slice(0, 10);

// --- The watcher ---

export class MiningWatcher {
  constructor({ client, store, eve, vault, verifier }) {
    this.client = client;
    this.store = store;
    this.eve = eve;
    this.vault = vault;
    this.verifier = verifier;
    this.problems = new Map(); // "ledger:<characterId>" or "moons:<characterId>" → why that login couldn't read
    this.moonNames = new Map();
    this.ledgerReadAt = 0; // last time every corp's ledger was read, for the monthly results
  }

  /** Servers with a "mining" block, read live so guilds.json edits apply on the next sync. */
  miningGuilds() {
    return [...this.verifier.guilds.values()].filter((g) => g.mining);
  }

  guildsForCorp(corporationId) {
    return this.miningGuilds().filter((g) => g.mining.corporationIds.has(corporationId));
  }

  start() {
    if (!this.vault.enabled) return;
    const every = (ms, name, fn) => {
      const run = () => fn().catch((err) => console.error(`Mining ${name} failed:`, err.message));
      setTimeout(run, 120_000); // after the vault's first login check
      setInterval(run, ms);
    };
    every(LEDGER_POLL_MS, 'ledger poll', () => this.pollLedger());
    every(EXTRACTION_POLL_MS, 'extraction poll', () => this.pollExtractions());
    every(TICK_MS, 'moon tick', () => this.tick());
  }

  /** Working logins with the mining scope, by corp, for corps some server watches. */
  loginsByCorp() {
    const corps = new Set(this.miningGuilds().flatMap((g) => [...g.mining.corporationIds]));
    const logins = this.vault.logins(MINING_SCOPE).filter((l) => corps.has(l.corporation_id));
    return Map.groupBy(logins, (l) => l.corporation_id);
  }

  /**
   * Runs fn(token) with the corp's logins in turn until one works. A 403 means the character lacks the
   * in-game role (`role`) and is recorded for /mining moons. Returns fn's result, or null if none worked.
   */
  async withLogin(kind, role, corporationId, logins, fn) {
    for (const login of logins) {
      const key = `${kind}:${login.character_id}`;
      try {
        const result = await fn(await this.vault.accessToken(login.character_id));
        this.problems.delete(key);
        return result;
      } catch (err) {
        if (err instanceof TokenRevokedError) continue;
        this.problems.set(key, { name: login.name, why: err.status === 403 ? `needs the ${role} role in game` : err.message });
        if (err.status !== 403) console.error(`Mining ${kind} for corp ${corporationId} via ${login.name} failed:`, err.message);
      }
    }
    return null;
  }

  // --- Ledger ---

  async refreshPrices() {
    const rows = await this.eve.esi('/markets/prices/');
    const prices = rows.map((r) => ({ type_id: r.type_id, price: pickPrice(r) })).filter((r) => r.price !== null);
    if (prices.length) this.store.replacePrices(prices);
    this.store.priceUnvaluedMining();
  }

  async pollLedger() {
    const byCorp = this.loginsByCorp();
    if (!byCorp.size) return;
    const now = nowSec();
    // Without prices the rows are still saved, and valued once prices come back.
    await this.refreshPrices().catch((err) => console.error('Market prices failed:', err.message));
    this.store.pruneMining(isoDay(now - RETENTION_DAYS * 86400));
    let allRead = true;
    for (const [corporationId, logins] of byCorp) {
      const ok = await this.withLogin('ledger', 'Accountant', corporationId, logins, (token) => this.readLedger(corporationId, token, now));
      if (!ok) allRead = false;
    }
    if (allRead) this.ledgerReadAt = now;
    await this.postMonthly(now);
  }

  async readLedger(corporationId, token, now) {
    const today = isoDay(now);
    const observers = await this.eve.esiPaged(`/corporation/${corporationId}/mining/observers/`, { token });
    for (const o of observers) {
      // An observer not updated since the day of our last read has nothing new.
      const key = `mining_observer:${o.observer_id}`;
      const readOn = this.store.getState(key);
      if (readOn && o.last_updated < readOn) continue;
      const rows = await this.eve.esiPaged(`/corporation/${corporationId}/mining/observers/${o.observer_id}/`, { token });
      this.store.saveMiningRows(o.observer_id, corporationId, ledgerRows(rows));
      this.store.setState(key, today);
    }
    return true;
  }

  /** Ranked totals for a server and period, with display names for characters not linked to anyone. */
  async ranking(g, period, now) {
    const range = periodRange(period, now);
    const rows = this.store.miningTotals(g.mining.corporationIds, range.from, range.to);
    const unlinked = rows.filter((r) => r.character_id).map((r) => r.character_id);
    let names = new Map();
    try {
      names = await this.eve.names(unlinked);
    } catch (err) {
      console.error('Miner name lookup failed:', err.message);
    }
    const label = (r) => {
      if (r.discord_id) return `<@${r.discord_id}>${r.characters > 1 ? ` (${r.characters} characters)` : ''}`;
      return `**${names.get(r.character_id) ?? `character ${r.character_id}`}**`;
    };
    return { range, rows: rows.map((r) => ({ ...r, label: label(r) })) };
  }

  /** The leaderboard embed. viewerId: shows that member's own rank when they're outside the top. */
  async leaderboard(g, period, now, viewerId = null) {
    const { range, rows } = await this.ranking(g, period, now);
    const top = g.mining.top || TOP_DEFAULT;
    const medal = ['🥇', '🥈', '🥉'];
    const lines = rows.slice(0, top).map((r, i) => `${medal[i] ?? `**${i + 1}.**`} ${r.label} · **${fmtIsk(r.isk)} ISK**`);
    const mine = viewerId ? rows.findIndex((r) => r.discord_id === viewerId) : -1;
    if (mine >= top) lines.push('', `You: **#${mine + 1}** · ${fmtIsk(rows[mine].isk)} ISK`);
    const total = rows.reduce((sum, r) => sum + r.isk, 0);
    return new EmbedBuilder()
      .setColor(0xf1c40f)
      .setTitle(`Mining leaderboard · ${range.label}`)
      .setDescription(lines.length ? lines.join('\n') : 'No mining recorded yet.')
      .setFooter({ text: `${rows.length} miner(s) · ${fmtIsk(total)} ISK in all · ore valued at CCP's adjusted price` });
  }

  /**
   * Posts last month's leaderboard once, after the month has been over long enough for the ledger to
   * catch up and the ledger was read after that.
   */
  async postMonthly(now) {
    const last = periodRange('last', now);
    for (const g of this.miningGuilds()) {
      const key = `mining_monthly:${g.guildId}`;
      const posted = this.store.getState(key);
      // First run: last month may be only partly recorded, so start with this month.
      if (posted === null) {
        this.store.setState(key, last.key);
        continue;
      }
      if (posted >= last.key || this.ledgerReadAt < monthStartUnix(now) + MONTHLY_DELAY_S) continue;
      this.store.setState(key, last.key);
      if (!g.mining.monthlyResults) continue;
      const embed = await this.leaderboard(g, 'last', now);
      await this.send(g.mining.channelId, { embeds: [embed], allowedMentions: { parse: [] } }, g.name);
    }
  }

  // --- Moon extractions ---

  async pollExtractions() {
    const now = nowSec();
    for (const [corporationId, logins] of this.loginsByCorp()) {
      const rows = await this.withLogin('moons', 'Station Manager', corporationId, logins, (token) =>
        this.eve.esiPaged(`/corporation/${corporationId}/mining/extractions/`, { token }));
      if (rows) this.store.saveMoonExtractions(corporationId, extractionRows(rows), now);
    }
    await this.tick();
  }

  async tick() {
    const now = nowSec();
    this.store.pruneMoonExtractions(now - 86400);
    const corps = new Set(this.miningGuilds().flatMap((g) => [...g.mining.corporationIds]));
    for (const e of this.store.moonExtractions(corps)) {
      const due = chunkDue(e, now);
      if (!due) continue;
      this.store.setMoonNotified(e.structure_id, e.chunk_arrival, due.notified);
      if (!due.send) continue;
      const where = await this.describe(e);
      const text = due.notified === 1
        ? `🌘 Moon chunk at **${where}** arrives <t:${e.chunk_arrival}:R> (${fmtEve(e.chunk_arrival)}).`
        : `🌕 Moon chunk at **${where}** is in. Fracture it now, or it breaks up on its own <t:${e.natural_decay}:R>.`;
      for (const g of this.guildsForCorp(e.corporation_id)) {
        const role = g.mining.pingRoleId;
        await this.send(g.mining.moonChannelId, {
          content: [role && `<@&${role}>`, text].filter(Boolean).join(' '),
          allowedMentions: role ? { roles: [role] } : { parse: [] },
        }, g.name);
      }
    }
  }

  /** 'Athanor "X-7 - Moon ore" · X-7OMU I - Moon 1', from whatever is known. */
  async describe(e) {
    if (!this.moonNames.has(e.moon_id)) {
      try {
        this.moonNames.set(e.moon_id, (await this.eve.esi(`/universe/moons/${e.moon_id}/`)).name);
      } catch (err) {
        console.error(`Moon ${e.moon_id} lookup failed:`, err.message);
      }
    }
    const moon = this.moonNames.get(e.moon_id) ?? `moon ${e.moon_id}`;
    const structure = this.store.corpStructure(e.structure_id)?.name;
    return structure ? `${structure}** · **${moon}` : moon;
  }

  async send(channelId, message, guildName) {
    try {
      const channel = await this.client.channels.fetch(channelId);
      return await channel.send(message);
    } catch (err) {
      console.error(`Couldn't post mining message in ${channelId} (${guildName}): ${err.message}`);
      return null;
    }
  }

  /** Lines for /mining moons: chunks on their way, then logins that can't read mining data. */
  async moonLines(g, now) {
    const lines = [];
    for (const e of this.store.moonExtractions(g.mining.corporationIds)) {
      if (e.natural_decay <= now) continue;
      const state = e.chunk_arrival <= now ? `🌕 in, breaks up <t:${e.natural_decay}:R>` : `🌘 <t:${e.chunk_arrival}:R> · ${fmtEve(e.chunk_arrival)}`;
      lines.push(`**${await this.describe(e)}** · ${state}`);
    }
    const corps = g.mining.corporationIds;
    const tokens = this.store.tokens().filter((t) => t.status === 'ok' && corps.has(t.corporation_id));
    for (const t of tokens) {
      if (!t.scopes.split(' ').includes(MINING_SCOPE)) {
        lines.push(`⚠️ ${t.name}'s director login was saved before mining was added. Run \`/esi add\` again to include it.`);
      }
      for (const kind of ['ledger', 'moons']) {
        const p = this.problems.get(`${kind}:${t.character_id}`);
        if (p) lines.push(`⚠️ Can't read ${kind === 'ledger' ? 'the mining ledger' : 'moon extractions'} with ${p.name}'s login: ${p.why}.`);
      }
    }
    if (!tokens.some((t) => t.scopes.split(' ').includes(MINING_SCOPE))) {
      lines.push('No director login can read mining yet. A director with Accountant and Station Manager needs to run `/esi add`.');
    }
    return lines;
  }

  // --- /mining ---

  /** Members with a linked character in one of the block's corps, and server managers. */
  canView(interaction, g) {
    if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return true;
    return this.store.charactersFor(interaction.user.id).some((c) => g.mining.corporationIds.has(c.corporation_id));
  }

  async handleInteraction(interaction) {
    if (!interaction.isChatInputCommand()) return;
    const g = this.verifier.guilds.get(interaction.guildId);
    if (!g?.mining) return interaction.reply({ ...ephemeral, content: "Mining isn't set up on this server." });
    if (!this.canView(interaction, g)) {
      return interaction.reply({ ...ephemeral, content: 'Only members of the corps on this leaderboard can use this.' });
    }
    const now = nowSec();
    switch (interaction.options.getSubcommand()) {
      case 'top': {
        await interaction.deferReply();
        const period = interaction.options.getString('period') ?? 'month';
        return interaction.editReply({ embeds: [await this.leaderboard(g, period, now, interaction.user.id)], allowedMentions: { parse: [] } });
      }
      case 'moons': {
        await interaction.deferReply(ephemeral);
        const lines = await this.moonLines(g, now);
        return interaction.editReply(lines.length ? lines.join('\n').slice(0, 1900) : 'No moon chunks on their way.');
      }
    }
  }
}
