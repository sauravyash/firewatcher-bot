import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { fit, fmtEve, parseWhen } from './sov.js';
import { keepBoard, savedBoard } from './board.js';

// Fleet calendar: FCs schedule fleets with /fleet, each gets a post with RSVP buttons, reminders go out
// before form-up, and a pinned board lists what's coming up.

const TICK_MS = 30_000;
// Reminders at T-15 minutes and at form-up. A reminder more than LATE_LIMIT late (bot was down) is skipped.
export const REMINDER_STAGES = [900, 0];
const LATE_LIMIT = 300;
const RSVP_OPEN_AFTER = 2 * 3600; // RSVPs stay open this long after form-up
const BOARD_KEEP_STARTED = 3600; // started fleets stay on the board this long
const BOARD_AHEAD = 14 * 86400;
const BOARD_MAX = 20;
const FLEET_RETENTION = 90 * 86400;
const MAX_MENTIONS = 50;

export const FLEET_TYPES = {
  cta: { label: 'CTA', emoji: '🚨', color: 0xe74c3c },
  strat: { label: 'Strat op', emoji: '⚔️', color: 0xe67e22 },
  defense: { label: 'Home defense', emoji: '🛡️', color: 0x3498db },
  roam: { label: 'Roam', emoji: '🏴‍☠️', color: 0x9b59b6 },
  mining: { label: 'Mining', emoji: '⛏️', color: 0xf1c40f },
  training: { label: 'Training', emoji: '🎓', color: 0x2ecc71 },
  other: { label: 'Fleet', emoji: '🚀', color: 0x95a5a6 },
};

export const RSVP = {
  yes: { label: 'Going', emoji: '✅', style: ButtonStyle.Success },
  maybe: { label: 'Maybe', emoji: '❔', style: ButtonStyle.Secondary },
  no: { label: "Can't make it", emoji: '❌', style: ButtonStyle.Secondary },
};

const BUTTON_PREFIX = 'fleet:rsvp:';
const ephemeral = { flags: MessageFlags.Ephemeral };
const nowSec = () => Math.floor(Date.now() / 1000);

const idOption = (o) =>
  o.setName('id').setDescription('Fleet number (from the post or /fleet list)').setRequired(true).setAutocomplete(true);
const detailOptions = (s, required) =>
  s
    .addStringOption((o) => o.setName('doctrine').setDescription('Doctrine or ships to bring').setMaxLength(80))
    .addStringOption((o) => o.setName('formup').setDescription('Form-up system or structure').setMaxLength(60))
    .addStringOption((o) => o.setName('comms').setDescription('e.g. Mumble Fleet 1').setMaxLength(80))
    .addStringOption((o) => o.setName('notes').setDescription('Anything else pilots should know').setMaxLength(500))
    .addUserOption((o) => o.setName('fc').setDescription(required ? 'Fleet commander (default: you)' : 'Fleet commander'));

export const fleetCommands = [
  new SlashCommandBuilder()
    .setName('fleet')
    .setDescription('Fleet calendar')
    .addSubcommand((s) =>
      detailOptions(
        s
          .setName('create')
          .setDescription('Schedule a fleet')
          .addStringOption((o) => o.setName('name').setDescription('Fleet name').setRequired(true).setMaxLength(80))
          .addStringOption((o) =>
            o.setName('when').setDescription('Form-up: EVE time (18:30, 2026-12-10 18:30) or time from now (2h 30m)').setRequired(true),
          )
          .addStringOption((o) =>
            o
              .setName('type')
              .setDescription('Kind of fleet (default: Fleet)')
              .addChoices(...Object.entries(FLEET_TYPES).map(([value, t]) => ({ name: t.label, value }))),
          ),
        true,
      ).addBooleanOption((o) => o.setName('ping').setDescription('Ping the fleet role (default: yes)')),
    )
    .addSubcommand((s) =>
      detailOptions(
        s
          .setName('edit')
          .setDescription('Change a scheduled fleet')
          .addIntegerOption(idOption)
          .addStringOption((o) => o.setName('name').setDescription('Fleet name').setMaxLength(80))
          .addStringOption((o) => o.setName('when').setDescription('New form-up time')),
        false,
      ),
    )
    .addSubcommand((s) =>
      s
        .setName('cancel')
        .setDescription('Cancel a scheduled fleet')
        .addIntegerOption(idOption)
        .addStringOption((o) => o.setName('reason').setDescription('Shown on the post').setMaxLength(200)),
    )
    .addSubcommand((s) => s.setName('list').setDescription('Upcoming fleets')),
].map((c) => c.toJSON());

// --- Pure helpers (exported for tests) ---

/**
 * Whether a fleet needs a reminder now. Returns null, or { reminded, send, stage }: the new count of stages
 * passed, whether to actually post (reminders long past are counted but skipped), and the stage reached.
 */
export function reminderDue(fleet, now) {
  const left = fleet.starts_at - now;
  const due = REMINDER_STAGES.filter((s) => left <= s).length;
  if (due <= fleet.reminded) return null;
  return { reminded: due, send: left >= -LATE_LIMIT, stage: REMINDER_STAGES[due - 1] };
}

/** RSVP rows grouped by answer, oldest first. */
export function groupRsvps(rows) {
  const groups = { yes: [], maybe: [], no: [] };
  for (const r of [...rows].sort((a, b) => a.updated_at - b.updated_at)) groups[r.status]?.push(r.discord_id);
  return groups;
}

/** Mentions that fit in one embed field, with a count of the rest. Mentions in embeds don't ping. */
export function mentionList(ids, max = 1024) {
  if (!ids.length) return '—';
  const out = [];
  let size = 0;
  for (const [i, id] of ids.entries()) {
    const mention = `<@${id}>`;
    const more = `+${ids.length - i} more`;
    if (size + mention.length + 1 > max - more.length - 1) {
      out.push(more);
      break;
    }
    out.push(mention);
    size += mention.length + 1;
  }
  return out.join(' ');
}

/** The post for a fleet: its details, who's coming, and the RSVP buttons while it's open. */
export function fleetMessage(fleet, rsvpRows, now) {
  const type = FLEET_TYPES[fleet.type] ?? FLEET_TYPES.other;
  const cancelled = fleet.status === 'cancelled';
  const groups = groupRsvps(rsvpRows);
  const embed = new EmbedBuilder()
    .setColor(cancelled ? 0x555555 : type.color)
    .setTitle(`${cancelled ? 'Cancelled: ' : ''}${type.emoji} ${fleet.name}`)
    .addFields(
      { name: 'Form-up', value: `<t:${fleet.starts_at}:F> · <t:${fleet.starts_at}:R>\n${fmtEve(fleet.starts_at)}` },
      { name: 'FC', value: `<@${fleet.fc_id}>`, inline: true },
      { name: 'Type', value: type.label, inline: true },
    )
    .setFooter({ text: `Fleet #${fleet.id}` });
  if (fleet.doctrine) embed.addFields({ name: 'Doctrine', value: fleet.doctrine, inline: true });
  if (fleet.formup) embed.addFields({ name: 'Location', value: fleet.formup, inline: true });
  if (fleet.comms) embed.addFields({ name: 'Comms', value: fleet.comms, inline: true });
  const description = [fleet.notes, cancelled && `**Cancelled.**${fleet.cancel_reason ? ` ${fleet.cancel_reason}` : ''}`];
  if (description.some(Boolean)) embed.setDescription(description.filter(Boolean).join('\n\n'));
  for (const [status, r] of Object.entries(RSVP)) {
    embed.addFields({ name: `${r.emoji} ${r.label} (${groups[status].length})`, value: mentionList(groups[status]), inline: status !== 'no' });
  }

  const open = !cancelled && now < fleet.starts_at + RSVP_OPEN_AFTER;
  const buttons = Object.entries(RSVP).map(([status, r]) =>
    new ButtonBuilder().setCustomId(`${BUTTON_PREFIX}${fleet.id}:${status}`).setStyle(r.style).setEmoji(r.emoji).setLabel(r.label),
  );
  return { embeds: [embed], components: open ? [new ActionRowBuilder().addComponents(buttons)] : [] };
}

/** One board line: "🚨 `#12` **Fortizar defense** · Dec 20 18:30 EVE (in 2 hours) · Muninns · ✅ 14". */
export function boardLine(fleet, going, link) {
  const type = FLEET_TYPES[fleet.type] ?? FLEET_TYPES.other;
  const name = link ? `[${fleet.name}](${link})` : fleet.name;
  const doctrine = fleet.doctrine ? ` · ${fleet.doctrine}` : '';
  return `${type.emoji} \`#${fleet.id}\` **${name}** · ${fmtEve(fleet.starts_at)} (<t:${fleet.starts_at}:R>)${doctrine} · ✅ ${going}`;
}

// --- The calendar ---

export class FleetCalendar {
  constructor({ client, store, verifier }) {
    this.client = client;
    this.store = store;
    this.verifier = verifier;
    this.boards = new Map(); // guildId → last board text, so unchanged boards aren't edited
  }

  /** Servers with a "fleets" block, read live so guilds.json edits apply on the next sync. */
  fleetGuilds() {
    return [...this.verifier.guilds.values()].filter((g) => g.fleets);
  }

  start() {
    const run = () => this.tick().catch((err) => console.error('Fleet tick failed:', err.message));
    run();
    setInterval(run, TICK_MS);
  }

  async send(channelId, message, guildName) {
    try {
      const channel = await this.client.channels.fetch(channelId);
      return await channel.send(message);
    } catch (err) {
      console.error(`Couldn't post in fleet channel ${channelId} (${guildName}): ${err.message}`);
      return null;
    }
  }

  link(fleet) {
    return fleet.message_id ? `https://discord.com/channels/${fleet.guild_id}/${fleet.channel_id}/${fleet.message_id}` : null;
  }

  /** Re-renders a fleet's post, e.g. after an edit. */
  async refreshPost(fleet) {
    if (!fleet.message_id) return;
    try {
      const channel = await this.client.channels.fetch(fleet.channel_id);
      const message = await channel.messages.fetch(fleet.message_id);
      await message.edit(fleetMessage(fleet, this.store.rsvps(fleet.id), nowSec()));
    } catch (err) {
      console.warn(`Couldn't update the post for fleet #${fleet.id}: ${err.message}`);
    }
  }

  /** A message to the pilots who said they're coming (or might), plus the fleet role if asked. */
  notice(g, fleet, text, { role = false } = {}) {
    const groups = groupRsvps(this.store.rsvps(fleet.id));
    const users = [...groups.yes, ...groups.maybe].slice(0, MAX_MENTIONS);
    const roleId = role && fleet.ping && g.fleets.pingRoleId;
    const mentions = [roleId && `<@&${roleId}>`, ...users.map((id) => `<@${id}>`)].filter(Boolean).join(' ');
    const link = this.link(fleet);
    return {
      content: [text + (link ? ` ${link}` : ''), mentions].filter(Boolean).join('\n'),
      allowedMentions: { users, roles: roleId ? [roleId] : [] },
    };
  }

  async tick() {
    const now = nowSec();
    this.store.pruneFleets(now - FLEET_RETENTION);
    for (const g of this.fleetGuilds()) {
      for (const fleet of this.store.upcomingFleets(g.guildId, now - LATE_LIMIT - TICK_MS)) {
        const due = reminderDue(fleet, now);
        if (!due) continue;
        this.store.setFleetReminded(fleet.id, due.reminded);
        if (!due.send) continue;
        const where = fleet.formup ? ` in **${fleet.formup}**` : '';
        const comms = fleet.comms ? ` Comms: ${fleet.comms}.` : '';
        const text = due.stage > 0
          ? `⏰ **${fleet.name}** forms up${where} <t:${fleet.starts_at}:R>.${comms}`
          : `🚀 **${fleet.name}** is forming now${where}.${comms}`;
        await this.send(fleet.channel_id ?? g.fleets.channelId, this.notice(g, fleet, text, { role: due.stage === 0 }), g.name);
      }
      await this.updateBoard(g).catch((err) => console.error(`Fleet board update failed (${g.name}):`, err.message));
    }
  }

  /** The pinned "Upcoming fleets" message in the fleet channel. */
  async updateBoard(g) {
    const now = nowSec();
    const fleets = this.store.upcomingFleets(g.guildId, now - BOARD_KEEP_STARTED).filter((f) => f.starts_at <= now + BOARD_AHEAD);
    const lines = fleets.slice(0, BOARD_MAX).map((f) => boardLine(f, this.store.rsvpCount(f.id, 'yes'), this.link(f)));
    if (fleets.length > BOARD_MAX) lines.push(`…and ${fleets.length - BOARD_MAX} more. Use \`/fleet list\`.`);
    const text = lines.length ? fit(lines) : 'Nothing scheduled. FCs can add a fleet with `/fleet create`.';
    const channelId = g.fleets.channelId;
    const key = `fleetboard:${g.guildId}`;
    if (this.boards.get(g.guildId) === `${channelId}|${text}` && savedBoard(this.store, key).channelId === channelId) return;

    const embed = new EmbedBuilder()
      .setColor(0xe67e22)
      .setTitle('Upcoming fleets')
      .setDescription(text)
      .setFooter({ text: 'Times are EVE time (UTC). RSVP on each fleet post.' });
    await keepBoard({ client: this.client, store: this.store, key, channelId, payload: { embeds: [embed] } });
    this.boards.set(g.guildId, `${channelId}|${text}`);
  }

  // --- /fleet and the RSVP buttons ---

  isFc(interaction, fleets) {
    if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return true;
    const roles = interaction.member?.roles;
    const ids = roles?.cache ? [...roles.cache.keys()] : (roles ?? []);
    return ids.some((id) => fleets.fcRoleIds.has(id));
  }

  /** FC staff can change any fleet; anyone else only fleets they made or lead. */
  canChange(interaction, fleets, fleet) {
    return this.isFc(interaction, fleets) || [fleet.created_by, fleet.fc_id].includes(interaction.user.id);
  }

  async handleInteraction(interaction) {
    const g = this.verifier.guilds.get(interaction.guildId);
    if (interaction.isButton()) return this.rsvp(interaction, g);
    if (interaction.isAutocomplete()) {
      if (!g?.fleets) return interaction.respond([]);
      const typed = String(interaction.options.getFocused()).toLowerCase();
      const choices = this.store
        .upcomingFleets(g.guildId, nowSec() - BOARD_KEEP_STARTED)
        .filter((f) => `${f.id} ${f.name}`.toLowerCase().includes(typed))
        .slice(0, 25)
        .map((f) => ({ name: `#${f.id} ${f.name} · ${fmtEve(f.starts_at)}`.slice(0, 100), value: f.id }));
      return interaction.respond(choices);
    }
    if (!interaction.isChatInputCommand()) return;
    if (!g?.fleets) return interaction.reply({ ...ephemeral, content: "The fleet calendar isn't set up on this server." });

    switch (interaction.options.getSubcommand()) {
      case 'create':
        return this.create(interaction, g);
      case 'edit':
        return this.edit(interaction, g);
      case 'cancel':
        return this.cancel(interaction, g);
      case 'list': {
        const now = nowSec();
        const fleets = this.store.upcomingFleets(g.guildId, now - BOARD_KEEP_STARTED);
        const lines = fleets.map((f) => boardLine(f, this.store.rsvpCount(f.id, 'yes'), this.link(f)));
        return interaction.reply({ ...ephemeral, content: lines.length ? fit(lines, 1900) : 'No fleets scheduled.' });
      }
    }
  }

  /** Reads the when option. Returns { startsAt } or { error } for the reply. */
  readWhen(interaction) {
    const now = nowSec();
    const startsAt = parseWhen(interaction.options.getString('when', true), now);
    if (startsAt === null) {
      return { error: "I couldn't read that time. Use EVE time like `18:30` or `2026-12-10 18:30`, or time from now like `2h 30m`." };
    }
    if (startsAt <= now) return { error: 'That time has already passed.' };
    return { startsAt };
  }

  async create(interaction, g) {
    if (!this.isFc(interaction, g.fleets)) return interaction.reply({ ...ephemeral, content: 'Only FCs can schedule fleets.' });
    const when = this.readWhen(interaction);
    if (when.error) return interaction.reply({ ...ephemeral, content: when.error });
    await interaction.deferReply(ephemeral);

    const text = (name) => interaction.options.getString(name)?.trim() ?? '';
    let fleet = this.store.addFleet(g.guildId, {
      name: text('name'),
      type: interaction.options.getString('type') ?? 'other',
      startsAt: when.startsAt,
      doctrine: text('doctrine'),
      formup: text('formup'),
      comms: text('comms'),
      notes: text('notes'),
      fcId: interaction.options.getUser('fc')?.id ?? interaction.user.id,
      ping: interaction.options.getBoolean('ping') ?? true,
      createdBy: interaction.user.id,
    });

    const roleId = fleet.ping && g.fleets.pingRoleId;
    const message = await this.send(g.fleets.channelId, {
      ...fleetMessage(fleet, [], nowSec()),
      content: roleId ? `<@&${roleId}> New fleet` : undefined,
      allowedMentions: { roles: roleId ? [roleId] : [] },
    }, g.name);
    if (!message) {
      this.store.removeFleet(g.guildId, fleet.id);
      return interaction.editReply(`I couldn't post in <#${g.fleets.channelId}>. Check my permissions there.`);
    }
    fleet = this.store.setFleetMessage(fleet.id, message.channelId, message.id);
    await this.updateBoard(g).catch((err) => console.error('Fleet board update failed:', err.message));
    return interaction.editReply(`Scheduled fleet \`#${fleet.id}\` for <t:${fleet.starts_at}:F>: ${this.link(fleet)}`);
  }

  async edit(interaction, g) {
    const fleet = this.store.fleet(g.guildId, interaction.options.getInteger('id', true));
    if (!fleet || fleet.status !== 'scheduled') return interaction.reply({ ...ephemeral, content: "There's no scheduled fleet with that number." });
    if (!this.canChange(interaction, g.fleets, fleet)) {
      return interaction.reply({ ...ephemeral, content: 'Only FCs, or whoever made or leads this fleet, can change it.' });
    }
    const fields = {};
    for (const name of ['name', 'doctrine', 'formup', 'comms', 'notes']) {
      const value = interaction.options.getString(name);
      if (value != null) fields[name] = value.trim();
    }
    const fc = interaction.options.getUser('fc');
    if (fc) fields.fc_id = fc.id;
    if (interaction.options.getString('when') != null) {
      const when = this.readWhen(interaction);
      if (when.error) return interaction.reply({ ...ephemeral, content: when.error });
      if (when.startsAt !== fleet.starts_at) fields.starts_at = when.startsAt;
    }
    if (!Object.keys(fields).length) return interaction.reply({ ...ephemeral, content: 'Nothing to change.' });
    await interaction.deferReply(ephemeral);

    const updated = this.store.updateFleet(g.guildId, fleet.id, fields);
    await this.refreshPost(updated);
    if (fields.starts_at) {
      const text = `🕒 **${updated.name}** moved to <t:${updated.starts_at}:F> (<t:${updated.starts_at}:R>).`;
      await this.send(updated.channel_id, this.notice(g, updated, text), g.name);
    }
    await this.updateBoard(g).catch((err) => console.error('Fleet board update failed:', err.message));
    return interaction.editReply(`Updated fleet \`#${updated.id}\`.`);
  }

  async cancel(interaction, g) {
    const fleet = this.store.fleet(g.guildId, interaction.options.getInteger('id', true));
    if (!fleet || fleet.status !== 'scheduled') return interaction.reply({ ...ephemeral, content: "There's no scheduled fleet with that number." });
    if (!this.canChange(interaction, g.fleets, fleet)) {
      return interaction.reply({ ...ephemeral, content: 'Only FCs, or whoever made or leads this fleet, can cancel it.' });
    }
    await interaction.deferReply(ephemeral);
    const reason = interaction.options.getString('reason')?.trim() ?? '';
    const cancelled = this.store.cancelFleet(g.guildId, fleet.id, reason);
    await this.refreshPost(cancelled);
    if (fleet.starts_at > nowSec() - RSVP_OPEN_AFTER) {
      const text = `❌ **${cancelled.name}** (<t:${cancelled.starts_at}:F>) is cancelled.${reason ? ` ${reason}` : ''}`;
      await this.send(cancelled.channel_id, this.notice(g, cancelled, text), g.name);
    }
    await this.updateBoard(g).catch((err) => console.error('Fleet board update failed:', err.message));
    return interaction.editReply(`Cancelled fleet \`#${cancelled.id}\`.`);
  }

  async rsvp(interaction, g) {
    const [id, status] = interaction.customId.slice(BUTTON_PREFIX.length).split(':');
    const fleet = this.store.fleet(interaction.guildId, Number(id));
    if (!g?.fleets || !fleet || !RSVP[status]) return interaction.reply({ ...ephemeral, content: 'This fleet no longer exists.' });
    const now = nowSec();
    if (fleet.status !== 'scheduled' || now >= fleet.starts_at + RSVP_OPEN_AFTER) {
      await interaction.update(fleetMessage(fleet, this.store.rsvps(fleet.id), now));
      return interaction.followUp({ ...ephemeral, content: 'RSVPs for this fleet are closed.' });
    }
    // Clicking your current answer again takes it back.
    const current = this.store.rsvp(fleet.id, interaction.user.id);
    if (current?.status === status) this.store.removeRsvp(fleet.id, interaction.user.id);
    else this.store.setRsvp(fleet.id, interaction.user.id, status);
    return interaction.update(fleetMessage(fleet, this.store.rsvps(fleet.id), now));
  }
}

export const isFleetButton = (interaction) => interaction.isButton() && interaction.customId.startsWith(BUTTON_PREFIX);
