import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { TokenRevokedError } from './eve.js';
import { LinkError } from './verifier.js';

// Director logins: ESI refresh tokens for characters with in-game corp roles, so the bot can read things
// public ESI doesn't show (structure notifications, structure fuel). Each token is encrypted with
// TOKEN_KEY before it reaches the database.

/** What a director login asks for. The EVE application must have these scopes enabled. */
export const DIRECTOR_SCOPES = [
  'esi-characters.read_notifications.v1', // reinforced / under attack / fuel / skyhook notifications
  'esi-corporations.read_structures.v1', // fuel and timers (in game: Station Manager or Director)
  // Mining ledger (in game: Accountant) and moon extractions (Station Manager). Logins saved before this
  // was added don't have it; the pollers check each login's own scopes, so those keep working for the rest.
  'esi-industry.read_corporation_mining.v1',
];

const SCOPE_LABELS = {
  'esi-characters.read_notifications.v1': 'read your character notifications',
  'esi-corporations.read_structures.v1': "read your corp's structures",
  'esi-industry.read_corporation_mining.v1': "read your corp's mining records (including moon extractions)",
};

/** "read A, read B and read C" */
const scopeList = () => DIRECTOR_SCOPES.map((s) => SCOPE_LABELS[s]).join(', ').replace(/, ([^,]*)$/, ' and $1');

const CHECK_EVERY_MS = 12 * 60 * 60_000;
const ACCESS_MARGIN_S = 60; // refresh a little before the access token expires
const ephemeral = { flags: MessageFlags.Ephemeral };

// --- Encryption (AES-256-GCM). The character id is bound in as associated data, so an encrypted token
// copied onto another character's row fails to decrypt. Stored as iv.tag.ciphertext in base64url.

export function encryptSecret(key, characterId, plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`esi:${characterId}`));
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}

export function decryptSecret(key, characterId, blob) {
  const [iv, tag, data] = blob.split('.').map((p) => Buffer.from(p, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(`esi:${characterId}`));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export const esiCommands = [
  new SlashCommandBuilder()
    .setName('esi')
    .setDescription('Director logins that let the bot read structure alerts')
    .addSubcommand((s) => s.setName('add').setDescription('Give the bot a director login for one of your characters'))
    .addSubcommand((s) => s.setName('list').setDescription('Show saved director logins'))
    .addSubcommand((s) =>
      s
        .setName('remove')
        .setDescription('Delete a saved director login')
        .addStringOption((o) => o.setName('character').setDescription('Character').setRequired(true).setAutocomplete(true)),
    ),
].map((c) => c.toJSON());

export class TokenVault {
  /** key: 32-byte Buffer from TOKEN_KEY, or null to turn director logins off. */
  constructor({ client, store, eve, verifier, key }) {
    this.client = client;
    this.store = store;
    this.eve = eve;
    this.verifier = verifier;
    this.key = key;
    this.access = new Map(); // characterId → { token, expiresAt }
    this.refreshing = new Map(); // characterId → in-flight refresh, so a rotated token is never used twice
  }

  get enabled() {
    return Boolean(this.key);
  }

  /** Re-checks every working login now and then, so a revoked one is noticed before it's needed. */
  start() {
    if (!this.enabled) return;
    const run = () => this.checkAll().catch((err) => console.error('Director login check failed:', err.message));
    setTimeout(run, 60_000);
    setInterval(run, CHECK_EVERY_MS);
  }

  /** Called from the SSO callback for an /esi add login. Returns the text for the browser. */
  async addFromLogin(discordId, login) {
    if (!this.enabled) throw new LinkError('Director logins are turned off on this bot.');
    const character = this.store.getCharacter(login.characterId);
    if (!character || character.discord_id !== discordId) {
      throw new LinkError(`${login.name} isn't linked to your Discord account. Link it with /verify first, then run /esi add again.`);
    }
    if (character.owner_hash !== login.ownerHash) {
      throw new LinkError(`${login.name} changed EVE accounts since you linked it. Run /verify for it again, then /esi add.`);
    }
    const missing = DIRECTOR_SCOPES.filter((s) => !login.scopes.includes(s));
    if (missing.length) throw new LinkError(`EVE didn't grant everything the bot needs (missing ${missing.join(', ')}). Try /esi add again.`);
    if (!login.refreshToken) throw new LinkError("EVE didn't send a refresh token. Try /esi add again.");

    this.store.saveToken({
      characterId: login.characterId,
      discordId,
      scopes: login.scopes,
      refreshToken: encryptSecret(this.key, login.characterId, login.refreshToken),
    });
    this.access.set(login.characterId, { token: login.accessToken, expiresAt: login.expiresAt });
    console.log(`Saved a director login for ${login.name} (${login.characterId})`);
    return `Saved a director login for ${login.name}. The bot can now ${scopeList()}. You can close this tab.`;
  }

  /**
   * A working access token for a character's director login. Throws TokenRevokedError if EVE refuses it
   * (the login is then marked dead and its owner told).
   */
  async accessToken(characterId) {
    const cached = this.access.get(characterId);
    if (cached && cached.expiresAt - ACCESS_MARGIN_S > Date.now() / 1000) return cached.token;
    if (!this.refreshing.has(characterId)) {
      this.refreshing.set(characterId, this.refresh(characterId).finally(() => this.refreshing.delete(characterId)));
    }
    return this.refreshing.get(characterId);
  }

  async refresh(characterId) {
    const row = this.store.token(characterId);
    if (!row) throw new Error(`No director login for character ${characterId}`);
    if (row.status === 'dead') throw new TokenRevokedError(`The director login for ${row.name} stopped working`);
    try {
      const result = await this.eve.refresh(decryptSecret(this.key, characterId, row.refresh_token));
      if (result.characterId !== characterId || result.ownerHash !== row.owner_hash) {
        throw new TokenRevokedError(`${row.name} moved to another EVE account`);
      }
      this.store.updateTokenSecret(characterId, encryptSecret(this.key, characterId, result.refreshToken));
      this.access.set(characterId, { token: result.accessToken, expiresAt: result.expiresAt });
      return result.accessToken;
    } catch (err) {
      if (err instanceof TokenRevokedError) await this.markDead(row, err.message);
      throw err;
    }
  }

  async markDead(row, reason) {
    this.access.delete(row.character_id);
    this.store.markTokenDead(row.character_id, reason);
    console.warn(`Director login for ${row.name} (${row.character_id}) stopped working: ${reason}`);
    try {
      const user = await this.client.users.fetch(row.discord_id);
      await user.send(
        `⚠️ The director login you gave the bot for **${row.name}** stopped working, so sov and mining alerts ` +
          "may miss things. It's usually revoked on EVE's side or the character changed accounts. Run `/esi add` " +
          'again to replace it, or `/esi remove` to drop it.',
      );
    } catch (err) {
      console.warn(`Couldn't DM ${row.discord_id} about the dead login: ${err.message}`);
    }
  }

  /** Refreshes every working login. Temporary failures (EVE down) are logged and retried next time. */
  async checkAll() {
    for (const row of this.store.tokens().filter((t) => t.status === 'ok')) {
      try {
        await this.accessToken(row.character_id);
      } catch (err) {
        if (!(err instanceof TokenRevokedError)) console.error(`Director login check for ${row.name} failed:`, err.message);
      }
    }
  }

  /** Working logins with a scope, for the pollers in the next step. */
  logins(scope) {
    return this.store.tokens().filter((t) => t.status === 'ok' && t.scopes.split(' ').includes(scope));
  }

  // --- /esi ---

  isAdmin(interaction) {
    return Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild));
  }

  /** Who may add a director login on this server: sov directorRoleIds (or opsRoleIds), and server managers. */
  canAdd(interaction, sov) {
    if (this.isAdmin(interaction)) return true;
    const roles = interaction.member?.roles;
    const ids = roles?.cache ? [...roles.cache.keys()] : (roles ?? []);
    const allowed = sov.directorRoleIds.size ? sov.directorRoleIds : sov.opsRoleIds;
    return ids.some((id) => allowed.has(id));
  }

  /** Logins this member can see or remove: their own, or for server managers, any whose owner is on this server. */
  async visibleLogins(interaction) {
    const all = this.store.tokens();
    if (!this.isAdmin(interaction)) return all.filter((t) => t.discord_id === interaction.user.id);
    const onServer = await Promise.all(all.map((t) => this.verifier.fetchMember(interaction.guildId, t.discord_id).catch(() => null)));
    return all.filter((t, i) => t.discord_id === interaction.user.id || onServer[i]);
  }

  async handleInteraction(interaction) {
    const g = this.verifier.guilds.get(interaction.guildId);
    if (interaction.isAutocomplete()) {
      const typed = interaction.options.getFocused().toLowerCase();
      const logins = await this.visibleLogins(interaction);
      return interaction.respond(
        logins.filter((t) => t.name.toLowerCase().includes(typed)).slice(0, 25).map((t) => ({ name: t.name, value: String(t.character_id) })),
      );
    }
    if (!interaction.isChatInputCommand()) return;
    if (!this.enabled) return interaction.reply({ ...ephemeral, content: 'Director logins are turned off on this bot (no TOKEN_KEY).' });

    switch (interaction.options.getSubcommand()) {
      case 'add': {
        if (!g?.sov) return interaction.reply({ ...ephemeral, content: "Sov alerts aren't set up on this server." });
        if (!this.canAdd(interaction, g.sov)) {
          return interaction.reply({ ...ephemeral, content: 'Only directors and sov staff can add a director login here.' });
        }
        const state = randomBytes(24).toString('base64url');
        this.store.addPending(state, interaction.user.id, 'esi');
        const button = new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setLabel('Log in with EVE Online')
          .setURL(this.eve.authorizeUrl(state, DIRECTOR_SCOPES));
        return interaction.reply({
          ...ephemeral,
          content:
            'Log in with a character that holds **Director** or **Station Manager** (and **Accountant** for the ' +
            'mining leaderboard) in game, and that you have ' +
            'already linked with `/verify`. This link is only for you and expires in 10 minutes.\n\n' +
            `The bot will ${scopeList()}, for sov and mining alerts only. ` +
            'It keeps an encrypted login token, nothing else. Delete it any time with `/esi remove`, or revoke ' +
            "the app in your EVE account's third-party applications.",
          components: [new ActionRowBuilder().addComponents(button)],
        });
      }

      case 'list': {
        await interaction.deferReply(ephemeral);
        const logins = await this.visibleLogins(interaction);
        if (!logins.length) return interaction.editReply('No director logins saved. Add one with `/esi add`.');
        const lines = logins.map((t) => {
          const state = t.status === 'ok' ? '🟢' : `🔴 stopped working: ${t.last_error ?? 'unknown'}`;
          const owner = t.discord_id === interaction.user.id ? '' : ` · <@${t.discord_id}>`;
          const checked = t.refreshed_at ? ` · checked <t:${t.refreshed_at}:R>` : '';
          return `${state} **${t.name}**${owner}${checked}`;
        });
        return interaction.editReply({ content: lines.join('\n').slice(0, 1900), allowedMentions: { parse: [] } });
      }

      case 'remove': {
        await interaction.deferReply(ephemeral);
        const characterId = Number(interaction.options.getString('character', true));
        const login = (await this.visibleLogins(interaction)).find((t) => t.character_id === characterId);
        if (!login) return interaction.editReply("There's no saved director login for that character that you can remove.");
        this.store.removeToken(characterId);
        this.access.delete(characterId);
        return interaction.editReply(
          `Deleted the director login for **${login.name}**. To be thorough, also revoke the app in your EVE account's third-party applications.`,
        );
      }
    }
  }
}
