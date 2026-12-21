import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';

// Role applications: members apply for roles listed in a server's "applications" block, and reviewers
// approve or deny them in the review channel. Approved roles are recorded as grants, which the
// verifier's role sync never takes away (see Verifier.syncMemberIn).

export const applicationCommands = [
  new SlashCommandBuilder().setName('apply').setDescription('Apply for a role on this server'),
  // No default permissions: reviewers are picked by role in guilds.json, so access is checked per use.
  new SlashCommandBuilder()
    .setName('applications')
    .setDescription('Role applications')
    .addSubcommand((s) =>
      s
        .setName('list')
        .setDescription('Recent applications for the roles you review')
        .addStringOption((o) =>
          o
            .setName('status')
            .setDescription('Which applications (default: pending)')
            .addChoices(
              { name: 'Pending', value: 'pending' },
              { name: 'Approved', value: 'approved' },
              { name: 'Denied', value: 'denied' },
              { name: 'All', value: 'all' },
            ),
        )
        .addUserOption((o) => o.setName('member').setDescription('Only this member')),
    )
    .addSubcommand((s) => s.setName('post-panel').setDescription('Post an "Apply for a role" panel in this channel (Manage Server)')),
].map((c) => c.toJSON());

const ephemeral = { flags: MessageFlags.Ephemeral };
const noPings = { allowedMentions: { parse: [] } };
const DAY = 86_400;
const MISSING_ACCESS = 50001;
const MISSING_PERMISSIONS = 50013;
const COLORS = { pending: 0x3498db, approved: 0x2ecc71, denied: 0xe74c3c };
// Discord's limits: 1024 characters in an embed field, 6000 in a whole embed. Five long answers at
// 900 each plus the characters field stays under the embed limit.
const LONG_ANSWER_MAX = 900;
const SHORT_ANSWER_MAX = 100;
const REASON_MAX = 500;

const nowSec = () => Math.floor(Date.now() / 1000);
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const row = (...components) => new ActionRowBuilder().addComponents(...components);

/** Role ids of the member behind an interaction, from a full member or the raw API shape. */
function memberRoleIds(interaction) {
  const roles = interaction.member?.roles;
  return new Set(roles?.cache ? roles.cache.keys() : (roles ?? []));
}

/** Lines to join into a message, cut at whole lines so it fits in `max` characters. */
function fit(lines, max) {
  let out = '';
  for (const [i, line] of lines.entries()) {
    const more = `\n…and ${lines.length - i} more`;
    if (out.length + line.length + 1 + more.length > max) return out + more;
    out += (out ? '\n' : '') + line;
  }
  return out;
}

/**
 * What an applicant with these linked characters is still missing for a role, as sentences to show
 * them. Empty when they qualify. A corp or alliance requirement implies being verified.
 */
export function unmetRequirements(requirements, chars) {
  const { verified, minCharacters, corporations, alliances } = requirements;
  const byAffiliation = corporations.size > 0 || alliances.size > 0;
  if (!chars.length && (verified || minCharacters > 0 || byAffiliation)) {
    return ['Link your EVE character with `/verify` first.'];
  }
  const unmet = [];
  if (chars.length < minCharacters) {
    unmet.push(`Link at least ${minCharacters} characters (you have ${chars.length}). Run \`/verify\` again for each alt.`);
  }
  if (byAffiliation && !chars.some((c) => corporations.has(c.corporation_id) || alliances.has(c.alliance_id))) {
    unmet.push('Have a linked character in one of the corporations or alliances this role is for.');
  }
  return unmet;
}

/** When a member may apply again after a denial (unix seconds), or null if they may now. */
export function cooldownUntil(denial, cooldownDays, now = nowSec()) {
  if (!denial || !cooldownDays) return null;
  const until = denial.decided_at + Math.round(cooldownDays * DAY);
  return until > now ? until : null;
}

/**
 * Whether a member may apply for a role right now: { role } if so, or { error } with what to tell
 * them. Checked when they pick the role and again when they send the form.
 */
export function checkApplicant(store, guildConfig, discordId, roleIds, roleId) {
  const apps = guildConfig.applications;
  const role = apps?.roles.find((r) => r.roleId === roleId);
  if (!role) return { error: "That role isn't open for applications any more." };
  if (roleIds.has(roleId)) return { error: `You already have the **${role.label}** role.` };
  if (store.pendingApplication(guildConfig.guildId, discordId, roleId)) {
    return { error: `You already have an application for **${role.label}** waiting for review. You'll get a DM when it's decided.` };
  }
  const until = cooldownUntil(store.lastDenial(guildConfig.guildId, discordId, roleId), apps.cooldownDays);
  if (until) return { error: `Your last application for **${role.label}** was denied. You can apply again <t:${until}:R>.` };
  const unmet = unmetRequirements(role.requirements, store.charactersFor(discordId));
  if (unmet.length) return { error: `To apply for **${role.label}**:\n${unmet.map((u) => `- ${u}`).join('\n')}` };
  return { role };
}

/** Members with Manage Server, or one of the role's reviewer roles. A role no longer configured: Manage Server only. */
export function canReview(interaction, role) {
  if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return true;
  if (!role) return false;
  const ids = memberRoleIds(interaction);
  return [...role.reviewerRoleIds].some((id) => ids.has(id));
}

export class ApplicationDesk {
  constructor({ client, store, eve, verifier }) {
    this.client = client;
    this.store = store;
    this.eve = eve;
    this.verifier = verifier;
  }

  async handleInteraction(interaction) {
    const g = this.verifier.guilds.get(interaction.guildId);
    if (!g?.applications) {
      return interaction.reply({ ...ephemeral, content: "Role applications aren't set up on this server." });
    }

    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'apply') return interaction.reply({ ...ephemeral, ...this.picker(g) });
      const sub = interaction.options.getSubcommand();
      if (sub === 'list') return this.list(interaction, g);
      if (sub === 'post-panel') return this.postPanel(interaction, g);
      return;
    }

    const [, action, arg] = interaction.customId.split(':');
    if (interaction.isButton() && action === 'open') return interaction.reply({ ...ephemeral, ...this.picker(g) });
    if (interaction.isStringSelectMenu() && action === 'pick') return this.pick(interaction, g);
    if (interaction.isModalSubmit() && action === 'form') return this.submit(interaction, g, arg);
    if (interaction.isButton() && action === 'approve') return this.approve(interaction, g, Number(arg));
    if (interaction.isButton() && action === 'deny') return this.askReason(interaction, g, Number(arg));
    if (interaction.isModalSubmit() && action === 'reason') return this.deny(interaction, g, Number(arg));
  }

  // --- Applying ---

  /** The role picker, built from the live settings so it's never out of date. */
  picker(g) {
    const menu = new StringSelectMenuBuilder()
      .setCustomId('apply:pick')
      .setPlaceholder('Choose a role')
      .addOptions(
        g.applications.roles.map((r) => ({ label: r.label, value: r.roleId, ...(r.description ? { description: r.description } : {}) })),
      );
    return { content: 'Which role would you like to apply for?', components: [row(menu)] };
  }

  /**
   * The panel staff post with /applications post-panel. Its button opens a fresh private picker rather
   * than carrying the menu itself: a menu on a shared message keeps showing the last pick, so someone who
   * closed the form couldn't pick the same role again, and its roles would go stale when settings change.
   */
  panel(g) {
    const roles = g.applications.roles.map((r) => `**${r.label}**${r.description ? `: ${r.description}` : ''}`);
    const embed = new EmbedBuilder()
      .setColor(0xe67e22)
      .setTitle('Apply for a role')
      .setDescription(
        'Click **Apply** to choose a role and answer a few questions. Staff review every application, ' +
          "and you'll get a DM with the result.\n\n" +
          fit(roles, 3500),
      );
    const button = new ButtonBuilder().setCustomId('apply:open').setStyle(ButtonStyle.Primary).setLabel('Apply');
    return { embeds: [embed], components: [row(button)] };
  }

  pick(interaction, g) {
    const check = checkApplicant(this.store, g, interaction.user.id, memberRoleIds(interaction), interaction.values[0]);
    if (check.error) return interaction.reply({ ...ephemeral, content: check.error });
    return interaction.showModal(this.form(check.role));
  }

  form(role) {
    const modal = new ModalBuilder().setCustomId(`apply:form:${role.roleId}`).setTitle(`Apply: ${role.label}`);
    for (const [i, q] of role.questions.entries()) {
      const input = new TextInputBuilder()
        .setCustomId(`q${i}`)
        .setLabel(q.label)
        .setStyle(q.long ? TextInputStyle.Paragraph : TextInputStyle.Short)
        .setRequired(q.required)
        .setMaxLength(q.long ? LONG_ANSWER_MAX : SHORT_ANSWER_MAX);
      if (q.placeholder) input.setPlaceholder(q.placeholder);
      modal.addComponents(row(input));
    }
    return modal;
  }

  async submit(interaction, g, roleId) {
    await interaction.deferReply(ephemeral);
    // Things may have changed while the form was open, including the settings.
    const check = checkApplicant(this.store, g, interaction.user.id, memberRoleIds(interaction), roleId);
    if (check.error) return interaction.editReply(check.error);
    const { role } = check;
    const answer = (i) => {
      try {
        return interaction.fields.getTextInputValue(`q${i}`).trim();
      } catch {
        return ''; // a question added after the form was opened
      }
    };
    const answers = role.questions.map((q, i) => ({ question: q.label, answer: answer(i) }));

    const app = this.store.addApplication(g.guildId, interaction.user.id, roleId, answers);
    if (!app) return interaction.editReply(`You already have an application for **${role.label}** waiting for review.`);
    try {
      const channel = await this.client.channels.fetch(g.applications.reviewChannelId);
      const message = await channel.send(await this.reviewMessage(app, role.label));
      this.store.setReviewMessage(app.id, channel.id, message.id);
    } catch (err) {
      // Without a review message nobody could decide it, and it would block applying again.
      this.store.removeApplication(g.guildId, app.id);
      console.error(`Couldn't post application #${app.id} in ${g.name}'s review channel: ${err.message}`);
      return interaction.editReply(
        "Your application couldn't be sent to the reviewers because I can't post in the review channel. Please let a server admin know.",
      );
    }
    return interaction.editReply(
      `Thanks! Your application for **${role.label}** was sent to the reviewers. You'll get a DM when it's decided, so keep DMs from this server open.`,
    );
  }

  // --- Reviewing ---

  /** The review channel post: answers, linked characters and the decision buttons. */
  async reviewMessage(app, label) {
    const chars = this.store.charactersFor(app.discord_id);
    const lines = await Promise.all(chars.map((c) => this.describe(c)));
    const embed = new EmbedBuilder()
      .setColor(COLORS.pending)
      .setTitle(clip(`${label} application #${app.id}`, 256))
      .setDescription(`From <@${app.discord_id}>, <t:${app.created_at}:R>`)
      .addFields(
        ...app.answers.map((a) => ({ name: a.question, value: clip(a.answer || '(no answer)', 1024) })),
        { name: `Linked characters (${chars.length})`, value: fit(lines, 1024) || 'None' },
      );
    return {
      embeds: [embed],
      components: [
        row(
          new ButtonBuilder().setCustomId(`apply:approve:${app.id}`).setStyle(ButtonStyle.Success).setLabel('Approve'),
          new ButtonBuilder().setCustomId(`apply:deny:${app.id}`).setStyle(ButtonStyle.Danger).setLabel('Deny'),
        ),
      ],
      ...noPings,
    };
  }

  async describe(c) {
    const corp = await this.eve.ticker('corporations', c.corporation_id).catch(() => null);
    const alliance = await this.eve.ticker('alliances', c.alliance_id).catch(() => null);
    const tags = [corp && `[${corp}]`, alliance && `<${alliance}>`].filter(Boolean).join(' ');
    return `${c.is_main ? '★' : '•'} **${c.name}** ${tags}`.trim();
  }

  /** The configured label, or the Discord role's name for a role no longer in the settings. */
  label(g, roleId) {
    return g.applications.roles.find((r) => r.roleId === roleId)?.label
      ?? this.client.guilds.cache.get(g.guildId)?.roles.cache.get(roleId)?.name
      ?? 'role';
  }

  /** The application if this reviewer may decide it now, or null after telling them why not. */
  async reviewable(interaction, g, id) {
    const app = this.store.application(g.guildId, id);
    const fail = (content) => interaction.reply({ ...ephemeral, content }).then(() => null);
    if (!app) return fail('That application no longer exists.');
    const role = g.applications.roles.find((r) => r.roleId === app.role_id);
    if (!canReview(interaction, role)) return fail(`Only reviewers for **${this.label(g, app.role_id)}** can decide this.`);
    if (app.discord_id === interaction.user.id) return fail("You can't decide your own application.");
    if (app.status !== 'pending') return fail(`This application was already ${app.status}.`);
    return app;
  }

  async approve(interaction, g, id) {
    const app = await this.reviewable(interaction, g, id);
    if (!app) return;
    await interaction.deferUpdate();
    const label = this.label(g, app.role_id);
    const followUp = (content) => interaction.followUp({ ...ephemeral, content });
    if (!this.store.decideApplication(g.guildId, id, 'approved', interaction.user.id)) {
      return followUp('Another reviewer decided this application first.');
    }
    const member = await this.verifier.fetchMember(g.guildId, app.discord_id).catch(() => null);
    try {
      if (!member) throw new Error('not in the server');
      await member.roles.add(app.role_id, `Application #${id} approved by ${interaction.user.username}`);
    } catch (err) {
      this.store.reopenApplication(g.guildId, id);
      console.error(`Couldn't give ${label} for application #${id} in ${g.name}: ${err.message}`);
      return followUp(
        member
          ? `I couldn't give them **${label}**. Make sure I have Manage Roles and my role is above **${label}**, then try again.`
          : "They're no longer in this server, so I can't give them the role. Deny the application instead.",
      );
    }
    // From here on the role sync leaves the role alone.
    this.store.markGranted(g.guildId, id);
    const told = await this.dm(app.discord_id, `✅ Your application for **${label}** in **${interaction.guild?.name ?? g.name}** was approved. You now have the role.`);
    return interaction.editReply(this.decided(interaction.message, 'approved', `Approved by <@${interaction.user.id}> <t:${nowSec()}:R>`, told));
  }

  async askReason(interaction, g, id) {
    if (!(await this.reviewable(interaction, g, id))) return;
    const input = new TextInputBuilder()
      .setCustomId('reason')
      .setLabel('Reason (sent to the applicant)')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true)
      .setMaxLength(REASON_MAX);
    return interaction.showModal(
      new ModalBuilder().setCustomId(`apply:reason:${id}`).setTitle(`Deny application #${id}`).addComponents(row(input)),
    );
  }

  async deny(interaction, g, id) {
    // Checked again: another reviewer may have decided it while this form was open.
    const app = await this.reviewable(interaction, g, id);
    if (!app) return;
    await interaction.deferUpdate();
    const reason = interaction.fields.getTextInputValue('reason').trim();
    if (!this.store.decideApplication(g.guildId, id, 'denied', interaction.user.id, reason)) {
      return interaction.followUp({ ...ephemeral, content: 'Another reviewer decided this application first.' });
    }
    const label = this.label(g, app.role_id);
    const server = interaction.guild?.name ?? g.name;
    const told = await this.dm(app.discord_id, `Your application for **${label}** in **${server}** was denied.\n> ${reason.replaceAll('\n', '\n> ')}`);
    return interaction.editReply(
      this.decided(interaction.message, 'denied', `Denied by <@${interaction.user.id}> <t:${nowSec()}:R>\n${clip(reason, 900)}`, told),
    );
  }

  /** The review message with its decision added and the buttons removed. */
  decided(message, status, text, told) {
    const embed = EmbedBuilder.from(message.embeds[0])
      .setColor(COLORS[status])
      .addFields({ name: 'Decision', value: told ? text : `${text}\n(Couldn't DM them: their DMs are closed.)` });
    return { embeds: [embed], components: [], ...noPings };
  }

  async dm(discordId, content) {
    try {
      const user = await this.client.users.fetch(discordId);
      await user.send(content);
      return true;
    } catch (err) {
      console.warn(`Couldn't DM ${discordId} about their application: ${err.message}`);
      return false;
    }
  }

  // --- Staff commands ---

  async list(interaction, g) {
    const reviewable = (roleId) => canReview(interaction, g.applications.roles.find((r) => r.roleId === roleId));
    if (!g.applications.roles.some((r) => canReview(interaction, r))) {
      return interaction.reply({ ...ephemeral, content: 'Only application reviewers can use this.' });
    }
    const status = interaction.options.getString('status') ?? 'pending';
    const member = interaction.options.getUser('member');
    const apps = this.store
      .applications(g.guildId, { status: status === 'all' ? null : status, discordId: member?.id, limit: 50 })
      .filter((a) => reviewable(a.role_id));
    const lines = apps.map((a) => {
      const link = a.review_message_id
        ? ` · [review](https://discord.com/channels/${g.guildId}/${a.review_channel_id}/${a.review_message_id})`
        : '';
      return `\`#${a.id}\` **${this.label(g, a.role_id)}** · <@${a.discord_id}> · ${a.status} <t:${a.decided_at ?? a.created_at}:R>${link}`;
    });
    return interaction.reply({ ...ephemeral, ...noPings, content: lines.length ? fit(lines, 1900) : `No ${status === 'all' ? '' : `${status} `}applications.` });
  }

  async postPanel(interaction, g) {
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply({ ...ephemeral, content: 'Only members with Manage Server can post the panel.' });
    }
    await interaction.deferReply(ephemeral);
    try {
      const channel = interaction.channel ?? (await interaction.client.channels.fetch(interaction.channelId));
      await channel.send(this.panel(g));
    } catch (err) {
      if (err.code !== MISSING_ACCESS && err.code !== MISSING_PERMISSIONS) throw err;
      return interaction.editReply(
        "I can't post in this channel. Give my role **View Channel**, **Send Messages** and **Embed Links** here, then try again.",
      );
    }
    return interaction.editReply('Posted. Re-post it after changing the roles in guilds.json so its list stays current.');
  }
}
