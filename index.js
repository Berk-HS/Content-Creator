const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`This bot needs Node.js 22.13 or newer, and this host runs ${process.versions.node}. Choose Node.js 22 or 24 in your hosting panel.`);
  process.exit(1);
}
process.removeAllListeners('warning');
process.on('warning', (w) => { if (!/SQLite/.test(w.message)) console.warn(`${w.name}: ${w.message}`); });

require('dotenv').config({ path: require('node:path').join(__dirname, '.env'), quiet: true });
const { ActivityType, Client, Events, GatewayIntentBits, Options, PermissionsBitField, PermissionFlagsBits: P } = require('discord.js');

const TOKEN = (process.env.DISCORD_TOKEN || '').trim();
const GUILD_ID = (process.env.GUILD_ID || '1511466057297170663').trim();
if (!TOKEN) {
  console.error('DISCORD_TOKEN is empty. Put your bot token in the .env file or in the Environment tab of your host.');
  process.exit(1);
}

const { db } = require('./src/db');
const core = require('./src/core');
const { commands, autocomplete } = require('./src/commands');
const scheduler = require('./src/scheduler');
const { EPHEMERAL, UserError, bad } = require('./src/util');

const areas = { role: require('./src/roles'), post: require('./src/content'), cash: require('./src/credits'), me: require('./src/credits'), setup: require('./src/setup') };

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  allowedMentions: { parse: [] },
  presence: { activities: [{ name: 'your content • /post', type: ActivityType.Watching }] },
  makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 20, ReactionManager: 0 }),
  ...(process.env.DISCORD_API ? { rest: { api: process.env.DISCORD_API } } : {}),
});
core.ctx.client = client;

const PERMISSIONS = new PermissionsBitField([
  P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory, P.AddReactions, P.UseExternalEmojis,
  P.ManageRoles, P.ManageChannels, P.ManageMessages, P.PinMessages, P.MentionEveryone,
]);
const invite = () => `https://discord.com/oauth2/authorize?client_id=${client.application.id}&scope=bot+applications.commands&permissions=${PERMISSIONS.bitfield}&guild_id=${GUILD_ID}&disable_guild_select=true`;

let started = false;
async function begin(guild) {
  if (started) return;
  started = true;
  core.ctx.guild = guild;
  await guild.members.fetch();
  await guild.commands.set(Object.values(commands).map((c) => c.data));
  core.syncCreators();
  scheduler.start();
  console.log(`✅ Online as ${client.user.tag} in "${guild.name}". Next step in Discord: type /setup`);
}
const safeBegin = (guild) => begin(guild).catch((e) => { started = false; console.error('Could not start in the server, trying again in 30 seconds:', e.message); setTimeout(() => safeBegin(guild), 30_000); });

client.once(Events.ClientReady, () => {
  const guild = client.guilds.cache.get(GUILD_ID);
  if (guild) return safeBegin(guild);
  console.log(`The bot is online but not in your server yet. Open this link to add it:\n\n${invite()}\n`);
});
client.on(Events.GuildCreate, (guild) => { if (guild.id === GUILD_ID) safeBegin(guild); });
client.on(Events.GuildMemberUpdate, (_, m) => { if (started && m.guild.id === GUILD_ID && !m.user.bot && core.isCreator(m)) core.ensureCreator(m.id); });

async function handle(i) {
  if (!started || i.guildId !== GUILD_ID) {
    if (i.isRepliable()) await i.reply({ ...bad('I am still starting. Try again in a few seconds.'), flags: EPHEMERAL });
    return;
  }
  if (i.isAutocomplete()) return autocomplete(i);
  if (i.isChatInputCommand()) return commands[i.commandName]?.execute(i);
  if (i.isMessageComponent() || i.isModalSubmit()) {
    const [area, action, id] = i.customId.split(':');
    return i.isModalSubmit() ? areas[area]?.modal(i, action, id) : areas[area]?.component(i, action, id);
  }
}
client.on(Events.InteractionCreate, async (i) => {
  try { await handle(i); } catch (e) {
    const known = e instanceof UserError;
    if (!known) console.error(`Error in ${i.commandName ?? i.customId}:`, e);
    if (!i.isRepliable()) return;
    const payload = bad(known ? e.message : 'Something went wrong on my side. Please try again in a moment.');
    try {
      if (i.deferred && i.ephemeral) await i.editReply(payload);
      else if (i.deferred || i.replied) await i.followUp({ ...payload, flags: EPHEMERAL });
      else await i.reply({ ...payload, flags: EPHEMERAL });
    } catch (e2) { console.error('Could not show the error:', e2.message); }
  }
});
client.on(Events.Error, (e) => console.error('Connection error:', e.message));
process.on('unhandledRejection', (e) => console.error('Unhandled error:', e));

// Some hosts only keep an app alive when it answers on a port.
if (process.env.PORT) require('node:http').createServer((_, res) => { res.writeHead(client.isReady() ? 200 : 503); res.end(client.isReady() ? 'online' : 'starting'); }).listen(process.env.PORT);

for (const s of ['SIGINT', 'SIGTERM']) process.on(s, async () => { await client.destroy().catch(() => {}); try { db.close(); } catch { /* already closed */ } process.exit(0); });

client.login(TOKEN).catch((e) => {
  if (e.code === 'TokenInvalid' || /invalid token/i.test(e.message)) console.error('Discord refused the token. Copy it again: Developer Portal → your app → Bot → Reset Token.');
  else if (/disallowed intents/i.test(e.message)) console.error('Turn on "Server Members Intent": Developer Portal → your app → Bot → Privileged Gateway Intents → Save, then restart.');
  else console.error('Could not connect to Discord:', e.message);
  process.exit(1);
});
