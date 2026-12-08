// index.js
// Vox Log Bot - the main file. It logs the bot into Discord, registers the /record commands,
// and ties everything together: record -> transcribe + mix -> DM the results.

require('dotenv').config(); // loads your secrets from the .env file

// Before doing anything else, make sure the setup is complete. These checks
// print a plain-English message instead of a confusing crash later on.
if (!process.env.DISCORD_TOKEN) {
  console.error('Missing DISCORD_TOKEN. Copy .env.example to .env and fill it in (see README).');
  process.exit(1);
}
// Check the speech-to-text settings (which service, model and key to use).
const { getTranscribeConfig } = require('./processor');
try {
  const cfg = getTranscribeConfig();
  console.log(`Transcription service: ${cfg.name} (model: ${cfg.model})`);
} catch (err) {
  console.error(err.message + ' (see README)');
  process.exit(1);
}
// Check the optional summary settings (blank = summaries are off).
try {
  const sum = require('./summary').getSummaryConfig();
  console.log(sum ? `Summary service: ${sum.name} (model: ${sum.model})` : 'Summaries: off (set SUMMARY_PROVIDER in .env to turn on)');
} catch (err) {
  console.error(err.message + ' (see README)');
  process.exit(1);
}
const ffmpegBinary = require('ffmpeg-static'); // path to the bundled ffmpeg program
if (!ffmpegBinary || !require('fs').existsSync(ffmpegBinary)) {
  console.error('ffmpeg was not downloaded. Run this once, then start again:\n  node node_modules/ffmpeg-static/install.js');
  process.exit(1);
}
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  PermissionFlagsBits,
  AttachmentBuilder,
  MessageFlags,
} = require('discord.js');
const { Recording } = require('./recorder');
const { transcribeRecording, describeStats, mixToMp3, formatTime } = require('./processor');
const { getSummaryConfig, summarizeTranscript } = require('./summary');

// "Intents" = which kinds of events we want Discord to send us.
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

// Remember the active recording for each server (guild). Only one per server.
const recordings = new Map(); // guildId -> Recording

// The slash command definition: /record start and /record stop
const recordCommand = new SlashCommandBuilder()
  .setName('record')
  .setDescription('Record the voice call and DM you a transcript + mp3')
  .setDMPermission(false)
  .addSubcommand((s) => s.setName('start').setDescription('Join your voice channel and start recording'))
  .addSubcommand((s) => s.setName('stop').setDescription('Stop recording and send you the results'));

// When the bot is online, register the command with Discord.
client.once('clientReady', async () => {
  console.log(`Vox Log Bot logged in as ${client.user.tag}`);
  if (process.env.GUILD_ID) {
    // Registering for one server shows up instantly (good for testing).
    const guild = await client.guilds.fetch(process.env.GUILD_ID);
    await guild.commands.set([recordCommand]);
  } else {
    // Registering globally can take up to an hour to appear.
    await client.application.commands.set([recordCommand]);
  }
  console.log('Slash command registered.');
});

// ---------- finishing a recording ----------

// Stops the recording, builds the transcript + mp3, and DMs them to the person
// who started it. Used by /record stop AND by the auto-stop when the call empties.
async function finishRecording(guildId, statusFn = () => {}) {
  const rec = recordings.get(guildId);
  if (!rec) return;
  recordings.delete(guildId); // free up the slot right away

  const guild = client.guilds.cache.get(guildId);
  const starter = await client.users.fetch(rec.startedByUserId);

  try {
    await statusFn('⏳ Stopped. Transcribing and building the mp3 (this can take a few minutes)…');
    const result = await rec.stop();

    // Look up a nice display name for each speaker.
    const names = new Map();
    for (const userId of result.tracks.keys()) {
      const member = await guild.members.fetch(userId).catch(() => null);
      names.set(userId, member ? member.displayName : `User ${userId}`);
    }
    const nameOf = (id) => names.get(id) || `User ${id}`;

    // Do the transcription and the mp3 mixing at the same time to save time.
    const [transcription, mp3Files] = await Promise.all([
      transcribeRecording(result, nameOf),
      mixToMp3(result, rec.workDir),
    ]);
    const transcript = transcription.text;

    // Build the text file with a little header.
    const header =
      `Vox Log — ${guild.name} / #${rec.voiceChannel.name}\n` +
      `Recorded: ${new Date(result.startedAt).toLocaleString()}\n` +
      `Length: ${formatTime(result.durationMs)}\n` +
      `Speakers: ${[...names.values()].join(', ') || 'none'}\n` +
      `${'-'.repeat(40)}\n\n`;

    // Optional: ask a chat AI for a short summary. If it fails, we carry on without one.
    let summary = null;
    let summaryNote = '';
    try {
      summary = await summarizeTranscript(transcript, { channel: rec.voiceChannel.name });
    } catch (err) {
      console.error('Summary failed:', err);
      summaryNote = `(Summary unavailable: ${err.message})\n\n`;
    }

    const body = transcript
      ? (summary ? `SUMMARY\n${summary}\n\n${'-'.repeat(40)}\nFULL TRANSCRIPT\n\n` : summaryNote) + transcript
      : '(No speech was detected.)\n\nDetails: ' + describeStats(transcription.stats);
    const transcriptText = header + body;

    // 1st DM: the transcript as a .txt file.
    await starter.send({
      content:
        `📝 Here's the transcript from **#${rec.voiceChannel.name}**.` +
        // Short summaries also go right in the message so you can read them without opening the file.
        (summary && summary.length <= 1500 ? `\n\n**Summary**\n${summary}` : ''),
      files: [new AttachmentBuilder(Buffer.from(transcriptText, 'utf8'), { name: 'transcript.txt' })],
    });

    // Next DMs: the mp3 (one message per part if the call was long).
    for (let i = 0; i < mp3Files.length; i++) {
      const label = mp3Files.length > 1 ? ` (part ${i + 1} of ${mp3Files.length})` : '';
      await starter.send({
        content: `🎧 Audio recording${label}`,
        files: [new AttachmentBuilder(mp3Files[i], { name: path.basename(mp3Files[i]) })],
      });
    }

    await statusFn('✅ Done! Check your DMs.');
  } catch (err) {
    console.error('Processing failed:', err);
    await statusFn('❌ Something went wrong while processing: ' + err.message);
    await starter.send('❌ Recording processing failed: ' + err.message).catch(() => {});
  } finally {
    // Delete the temporary audio files so the disk doesn't fill up.
    fs.rmSync(rec.workDir, { recursive: true, force: true });
  }
}

// ---------- handling the slash commands ----------

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'record') return;

  const sub = interaction.options.getSubcommand();
  const guildId = interaction.guildId;

  if (sub === 'start') {
    if (recordings.has(guildId)) {
      return interaction.reply({ content: 'Already recording in this server.', flags: MessageFlags.Ephemeral });
    }
    // The person must be sitting in a voice channel.
    const voiceChannel = interaction.member.voice.channel;
    if (!voiceChannel) {
      return interaction.reply({ content: 'Join a voice channel first, then run this again.', flags: MessageFlags.Ephemeral });
    }

    await interaction.deferReply(); // we need a moment, tell Discord "working on it"

    // Make sure we CAN DM this person before we start (otherwise the results get lost).
    try {
      await interaction.user.send(`🔴 Recording started in **#${voiceChannel.name}**. I'll DM you the results when you run \`/record stop\`.`);
    } catch {
      return interaction.editReply('I can\'t DM you. Turn on "Allow direct messages from server members" in your privacy settings, then try again.');
    }

    const workDir = path.join(os.tmpdir(), 'call-recordings', `${guildId}-${Date.now()}`);
    const rec = new Recording(voiceChannel, interaction.user.id, workDir);
    try {
      await rec.start();
    } catch (err) {
      return interaction.editReply('❌ ' + err.message);
    }
    recordings.set(guildId, rec);

    // This message is public on purpose: everyone in the call should know they're being recorded.
    await interaction.editReply(
      `🔴 **Recording started** in **${voiceChannel.name}** — everyone in this call is being recorded and transcribed. Run \`/record stop\` to finish.`
    );
  }

  if (sub === 'stop') {
    const rec = recordings.get(guildId);
    if (!rec) return interaction.reply({ content: 'Nothing is being recorded right now.', flags: MessageFlags.Ephemeral });

    // Only the person who started it (or a server manager) can stop it.
    const isStarter = interaction.user.id === rec.startedByUserId;
    const isManager = interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild);
    if (!isStarter && !isManager) {
      return interaction.reply({ content: 'Only the person who started the recording (or a server manager) can stop it.', flags: MessageFlags.Ephemeral });
    }

    await interaction.deferReply();
    await finishRecording(guildId, (msg) => interaction.editReply(msg).catch(() => {}));
  }
});

// Safety net: if everyone leaves the call, stop automatically so we don't record forever.
client.on('voiceStateUpdate', (oldState) => {
  const rec = recordings.get(oldState.guild.id);
  if (!rec) return;
  const channel = client.channels.cache.get(rec.voiceChannel.id);
  const humansLeft = channel ? channel.members.filter((m) => !m.user.bot).size : 0;
  if (humansLeft === 0) finishRecording(oldState.guild.id);
});

// Log in. If the token is wrong, explain it plainly instead of crashing.
client.login(process.env.DISCORD_TOKEN).catch((err) => {
  console.error('Could not log in to Discord: ' + err.message);
  console.error('Check that DISCORD_TOKEN in your .env file is the token from Developer Portal -> Bot -> Reset Token.');
  process.exit(1);
});
