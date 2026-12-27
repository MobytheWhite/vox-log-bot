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
  ChannelType,
  escapeMarkdown,
} = require('discord.js');
const { Recording } = require('./recorder');
const { transcribeRecording, describeStats, mixToMp3, formatTime } = require('./processor');
const { getSummaryConfig, summarizeTranscript, splitIntoChunks } = require('./summary');
const { getGuildSettings, setGuildSettings } = require('./settings');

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
  .addSubcommand((s) =>
    s
      .setName('start')
      .setDescription('Join your voice channel and start recording')
      .addBooleanOption((o) => o.setName('dm_me').setDescription('DM me a copy of the results (only matters if a results channel is set up)'))
  )
  .addSubcommand((s) => s.setName('stop').setDescription('Stop recording and send you the results'))
  .addSubcommand((s) =>
    s
      .setName('setup')
      .setDescription('Choose a text channel where results are also posted (server managers only)')
      .addChannelOption((o) =>
        o
          .setName('channel')
          .setDescription('Where to post the summary and transcript. Leave empty to turn channel posting off.')
          .addChannelTypes(ChannelType.GuildText)
      )
      .addBooleanOption((o) => o.setName('include_audio').setDescription('Also post the mp3 in that channel (default: no)'))
      .addBooleanOption((o) => o.setName('dm_copy').setDescription('Also DM a copy to whoever starts the recording (default: yes)'))
  );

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

// ---------- posting the whole transcript as messages ----------

// Discord only shows a small preview of an attached .txt file, so we ALSO type the
// whole thing out as normal messages. One message can hold 2,000 characters, so a
// long call becomes many messages in a row. "target" is a person (DM) or a channel.
async function sendFullText(target, title, text) {
  // escapeMarkdown stops things like *stars* or _underscores_ changing how the words look.
  // splitIntoChunks cuts between lines, so a sentence isn't chopped in half.
  const pieces = splitIntoChunks(escapeMarkdown(`${title}\n${text}`), 2000);
  for (const piece of pieces) {
    // Discord makes us wait if we send quickly; discord.js handles that waiting for us.
    await target.send({
      content: piece,
      allowedMentions: { parse: [] }, // never ping anyone from words in the call
      flags: MessageFlags.SuppressEmbeds, // no big link previews in the middle of the text
    });
  }
}

// Sends the long summary (if it didn't fit in the first message), then every line of the transcript.
async function sendTranscriptMessages(target, summary, transcript) {
  if (!transcript) return; // nobody spoke, so there is nothing to type out
  if (summary && summary.length > 1500) await sendFullText(target, '**Summary**', summary);
  await sendFullText(target, '**Full transcript**', transcript);
}

// ---------- posting results to a channel ----------

// Posts the summary + transcript (and optionally the mp3) in the server's chosen
// channel. Returns the channel on success. Throws a plain-English error if it can't.
async function postToChannel(guild, settings, { starterName, voiceName, summary, transcript, transcriptText, mp3Files }) {
  const channel = await guild.channels.fetch(settings.postChannelId).catch(() => null);
  if (!channel) throw new Error('that channel no longer exists. Run /record setup again.');

  // Check the bot is actually allowed to post there before trying.
  const me = guild.members.me;
  const missing = ['ViewChannel', 'SendMessages', 'AttachFiles'].filter((p) => !channel.permissionsFor(me).has(PermissionFlagsBits[p]));
  if (missing.length) {
    throw new Error(`I'm missing these permissions in that channel: ${missing.join(', ')}.`);
  }

  await channel.send({
    content:
      `📝 **Call recorded in #${voiceName}** (started by ${starterName})` +
      (summary && summary.length <= 1500 ? `\n\n**Summary**\n${summary}` : ''),
    files: [new AttachmentBuilder(Buffer.from(transcriptText, 'utf8'), { name: 'transcript.txt' })],
    allowedMentions: { parse: [] }, // never ping anyone from names in the text
  });

  if (settings.includeAudio) {
    for (let i = 0; i < mp3Files.length; i++) {
      const label = mp3Files.length > 1 ? ` (part ${i + 1} of ${mp3Files.length})` : '';
      await channel.send({ content: `🎧 Audio recording${label}`, files: [new AttachmentBuilder(mp3Files[i], { name: path.basename(mp3Files[i]) })] });
    }
  }
  // Last: the whole transcript, typed out as messages.
  await sendTranscriptMessages(channel, summary, transcript);
  return channel;
}

// ---------- finishing a recording ----------

// Stops the recording, builds the transcript + mp3, and DMs them to the person
// who started it. Used by /record stop AND by the auto-stop when the call empties.
async function finishRecording(guildId, statusFn = () => {}) {
  const rec = recordings.get(guildId);
  if (!rec) return;
  recordings.delete(guildId); // free up the slot right away

  const guild = client.guilds.cache.get(guildId);
  const starter = await client.users.fetch(rec.startedByUserId);

  // A progress message in the starter's DMs that we keep editing as the work moves along.
  // (The slash-command reply above can only be edited for about 15 minutes, which isn't
  // enough for a multi-hour call. Editing a DM message has no time limit.)
  // Everything is also printed in the bot's window, so you can watch it there too.
  let progressMsg = null;
  let lastProgressEdit = 0;
  async function progress(text, force = false) {
    console.log('[progress]', text);
    if (!rec.dmCopy) return; // this person didn't want DMs, so only print in the window
    const now = Date.now();
    if (!force && now - lastProgressEdit < 15000) return; // don't edit more than every 15 seconds
    lastProgressEdit = now;
    try {
      if (!progressMsg) progressMsg = await starter.send(text);
      else await progressMsg.edit(text);
    } catch {
      // Progress messages are only a nicety. If one fails, carry on with the real work.
    }
  }

  try {
    await statusFn('⏳ Stopped. Transcribing and building the mp3 (long calls can take a while; progress is in your DMs)…');
    await progress('⏳ Recording stopped. Saving the audio…', true);
    const result = await rec.stop();

    // Look up a nice display name for each speaker.
    const names = new Map();
    for (const userId of result.tracks.keys()) {
      const member = await guild.members.fetch(userId).catch(() => null);
      names.set(userId, member ? member.displayName : `User ${userId}`);
    }
    const nameOf = (id) => names.get(id) || `User ${id}`;

    // Do the transcription and the mp3 mixing at the same time to save time.
    await progress(`⏳ Transcribing ${formatTime(result.durationMs)} of audio…`, true);
    const [transcription, mp3Files] = await Promise.all([
      transcribeRecording(result, nameOf, (done, total) =>
        progress(`⏳ Transcribing… ${done} of ${total} clips (${Math.round((done / Math.max(total, 1)) * 100)}%)`)
      ),
      mixToMp3(result, rec.workDir),
    ]);
    const transcript = transcription.text;
    await progress('⏳ Transcript finished. Writing the summary…', true);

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
      summary = await summarizeTranscript(transcript, {
        channel: rec.voiceChannel.name,
        // The summary step can report its own progress (e.g. "part 3 of 12") through this.
        onProgress: (text) => progress('⏳ ' + text),
      });
    } catch (err) {
      console.error('Summary failed:', err);
      summaryNote = `(Summary unavailable: ${err.message})\n\n`;
    }

    const body = transcript
      ? (summary ? `SUMMARY\n${summary}\n\n${'-'.repeat(40)}\nFULL TRANSCRIPT\n\n` : summaryNote) + transcript
      : '(No speech was detected.)\n\nDetails: ' + describeStats(transcription.stats);
    const transcriptText = header + body;
    await progress('⏳ Sending the transcript and audio…', true);

    // Step 1: if this server picked a results channel with /record setup, post there.
    const settings = getGuildSettings(guildId);
    let postedIn = null;
    let postError = null;
    if (settings.postChannelId) {
      try {
        postedIn = await postToChannel(guild, settings, {
          starterName: starter.displayName || starter.username,
          voiceName: rec.voiceChannel.name,
          summary,
          transcript,
          transcriptText,
          mp3Files,
        });
      } catch (err) {
        console.error('Posting to channel failed:', err);
        postError = `⚠️ I couldn't post the results in <#${settings.postChannelId}>: ${err.message}`;
      }
    }

    // Step 2: DM a copy. This happens if the person asked for one, OR if the channel
    // post didn't work (so the results never get lost).
    const sendDm = rec.dmCopy || !postedIn;
    if (sendDm) {
      if (postError) await starter.send(postError).catch(() => {});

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

      // Last DMs: the whole transcript, typed out as messages.
      await sendTranscriptMessages(starter, summary, transcript);
    }

    let doneMessage = '✅ Done!';
    if (postedIn) doneMessage += ` The results are in <#${postedIn.id}>.`;
    if (sendDm) doneMessage += ' Check your DMs too.';
    await progress('✅ All done! The transcript and audio are below.', true);
    await statusFn(doneMessage);
  } catch (err) {
    console.error('Processing failed:', err);
    await progress('❌ Something went wrong while processing: ' + err.message, true);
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

    // Decide whether this person gets a DM copy. With no results channel, the DM is the
    // only way to deliver, so it's always on. With a channel, it follows the server's
    // default unless they ticked "dm_me" themselves.
    const serverSettings = getGuildSettings(guildId);
    const channelOn = !!serverSettings.postChannelId;
    const wantDm = !channelOn || (interaction.options.getBoolean('dm_me') ?? serverSettings.dmCopy !== false);

    // Make sure we CAN DM this person before we start (otherwise the results get lost).
    if (wantDm) {
      try {
        await interaction.user.send(`🔴 Recording started in **#${voiceChannel.name}**. I'll DM you the results when you run \`/record stop\`.`);
      } catch {
        return interaction.editReply('I can\'t DM you. Turn on "Allow direct messages from server members" in your privacy settings, then try again (or untick dm_me).');
      }
    }

    const workDir = path.join(os.tmpdir(), 'call-recordings', `${guildId}-${Date.now()}`);
    const rec = new Recording(voiceChannel, interaction.user.id, workDir);
    rec.dmCopy = wantDm; // remembered until the recording finishes
    try {
      await rec.start();
    } catch (err) {
      return interaction.editReply('❌ ' + err.message);
    }
    recordings.set(guildId, rec);

    // This message is public on purpose: everyone in the call should know they're being recorded.
    const postTo = getGuildSettings(guildId).postChannelId;
    await interaction.editReply(
      `🔴 **Recording started** in **${voiceChannel.name}** — everyone in this call is being recorded and transcribed. Run \`/record stop\` to finish.` +
        (postTo ? `\nThe results will be posted in <#${postTo}>${wantDm ? ' and DMed to the person who started it' : ''}.` : '')
    );
  }

  if (sub === 'setup') {
    // Only server managers can change where results go.
    if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply({ content: 'Only server managers (people with the Manage Server permission) can do this.', flags: MessageFlags.Ephemeral });
    }
    const channel = interaction.options.getChannel('channel');
    const includeAudio = interaction.options.getBoolean('include_audio') ?? false;
    const dmCopy = interaction.options.getBoolean('dm_copy') ?? true;

    // No channel given = turn channel posting off (results go to DMs only).
    if (!channel) {
      setGuildSettings(guildId, { postChannelId: null, includeAudio: false, dmCopy: true });
      return interaction.reply({ content: 'Channel posting is **off**. Results go to the DMs of whoever starts the recording.', flags: MessageFlags.Ephemeral });
    }

    // Try posting a hello message there. This proves the bot has the right permissions.
    try {
      await channel.send({
        content: '✅ **Vox Log Bot is set up here.** After each recording I\'ll post the summary and transcript in this channel' + (includeAudio ? ', plus the mp3.' : '.'),
        allowedMentions: { parse: [] },
      });
    } catch {
      return interaction.reply({
        content: `I can't post in ${channel}. Give my role **View Channel**, **Send Messages** and **Attach Files** there, then run this again.`,
        flags: MessageFlags.Ephemeral,
      });
    }
    setGuildSettings(guildId, { postChannelId: channel.id, includeAudio, dmCopy });
    return interaction.reply({
      content:
        `Done! Results will be posted in ${channel}` + (includeAudio ? ' (with the mp3)' : '') +
        (dmCopy ? ', and a copy is DMed to whoever starts the recording (they can untick it with `dm_me`).' : '. No DM copies unless someone ticks `dm_me` when starting.') + '\n' +
        '⚠️ Everyone who can see that channel will be able to read the transcripts, so pick a channel only the right people can see.',
      flags: MessageFlags.Ephemeral,
    });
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
