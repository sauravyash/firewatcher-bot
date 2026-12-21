import { Client, Events, GatewayIntentBits, MessageFlags } from 'discord.js';
import { config } from './config.js';
import { Store } from './db.js';
import { EveClient } from './eve.js';
import { Verifier } from './verifier.js';
import { startWebServer } from './web.js';
import {
  commandData,
  handleInteraction,
  keepPanelAtBottom,
  refreshAllPanels,
  remindUnverified,
  welcomeMember,
} from './commands.js';
import { RoleManager, manageRolesCommand } from './panel.js';
import { SovWatcher, sovCommands } from './sov.js';
import { TokenVault, esiCommands } from './vault.js';
import { StructureWatcher } from './structures.js';
import { DoctrineLibrary, doctrinesCommand } from './doctrines.js';
import { MiningWatcher, miningCommands } from './mining.js';
import { ApplicationDesk, applicationCommands } from './applications.js';
import { FleetCalendar, fleetCommands } from './fleets.js';

// GuildMembers (privileged: enable "Server Members Intent" in the Developer Portal) is only for join
// events. Members are still fetched one at a time over REST when needed. GuildMessages is for the verify
// channel; message content isn't needed, only who posted where.
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages],
});
const store = new Store(config.dbPath);
const eve = new EveClient({ ...config.eve, contactEmail: config.contactEmail });
const verifier = new Verifier({ client, store, eve, config });
const roleManager = config.manager ? new RoleManager({ client, store, eve, verifier, config }) : null;
const sovWatcher = new SovWatcher({ client, store, eve, verifier });
const vault = new TokenVault({ client, store, eve, verifier, key: config.tokenKey });
sovWatcher.structures = new StructureWatcher({ store, eve, vault, sovWatcher });
const doctrines = new DoctrineLibrary({ client, store, eve, verifier, config });
const mining = new MiningWatcher({ client, store, eve, vault, verifier });
const applications = new ApplicationDesk({ client, store, eve, verifier });
const fleetCalendar = new FleetCalendar({ client, store, verifier });
const deps = { store, eve, verifier, roleManager, sovWatcher, vault, applications, fleetCalendar, mining, doctrines, config };

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag}`);
  for (const { guildId, name } of config.guilds.values()) {
    try {
      const guild = await c.guilds.fetch(guildId);
      // Guild-scoped commands show up instantly. /manage-roles only exists on the role manager's server,
      // /timer, /sov and /esi only on servers with a "sov" block (/esi also needs TOKEN_KEY), and /fleet
      // only on servers with a "fleets" block.
      const commands = [...commandData];
      if (guildId === config.manager?.guildId) commands.push(manageRolesCommand);
      if (config.guilds.get(guildId).sov) commands.push(...sovCommands, ...(vault.enabled ? esiCommands : []));
      // /doctrines only on servers with a "doctrines" block.
      if (config.guilds.get(guildId).doctrines) commands.push(doctrinesCommand);
      // /mining on servers with a "mining" block; its data comes through director logins, so it needs TOKEN_KEY.
      if (config.guilds.get(guildId).mining && vault.enabled) commands.push(...miningCommands);
      // /apply and /applications only on servers with an "applications" block.
      if (config.guilds.get(guildId).applications) commands.push(...applicationCommands);
      if (config.guilds.get(guildId).fleets) commands.push(...fleetCommands);
      await guild.commands.set(commands);
      console.log(`Serving ${guild.name} (${guildId})`);
    } catch (err) {
      console.error(`Could not set up ${name}: is the bot invited to that server?`, err.message);
    }
  }
  startWebServer(deps);
  refreshAllPanels(c, deps);

  // Sync once at startup so role changes in the settings reach every linked member without waiting.
  verifier.syncAll().catch((err) => console.error('Startup sync failed:', err));

  setInterval(() => verifier.syncAll().catch((err) => console.error('Periodic sync failed:', err)), config.syncMinutes * 60_000);

  // Campaign, sov structure and timer polling. Idle on servers without a "sov" block.
  sovWatcher.start();
  // Re-checks saved director logins twice a day. Idle without TOKEN_KEY.
  vault.start();
  // Structure notifications, fuel and reinforcement timers through those logins.
  sovWatcher.structures.start();
  // Mining ledger, monthly results and moon chunk alerts through those logins.
  mining.start();
  // Fleet reminders and the upcoming fleets board. Idle on servers without a "fleets" block.
  fleetCalendar.start();
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    await handleInteraction(interaction, deps);
  } catch (err) {
    console.error('Command failed:', err);
    if (!interaction.isRepliable()) return;
    const reply = { content: 'Something went wrong. Please try again.', flags: MessageFlags.Ephemeral };
    if (interaction.deferred || interaction.replied) await interaction.editReply(reply).catch(() => {});
    else await interaction.reply(reply).catch(() => {});
  }
});

client.on(Events.GuildMemberAdd, (member) => {
  welcomeMember(member, deps).catch((err) => console.error(`Welcoming ${member.user.tag} failed:`, err));
});

client.on(Events.MessageCreate, (message) => {
  remindUnverified(message, deps).catch((err) => console.error('Verify channel reminder failed:', err.message));
  keepPanelAtBottom(message, deps);
});

client.login(config.discordToken).catch((err) => {
  if (/disallowed intents/i.test(err.message)) {
    console.error('Turn on "Server Members Intent" under Bot > Privileged Gateway Intents in the Discord Developer Portal.');
  }
  throw err;
});
