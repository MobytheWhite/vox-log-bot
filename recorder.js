// recorder.js
// This file handles the "listening" part: joining a voice channel and saving
// each person's voice into their OWN audio file (one file per speaker).
// Keeping speakers separate is what lets us say exactly who said what later.

const fs = require('fs');
const path = require('path');
const {
  joinVoiceChannel,
  EndBehaviorType,
  VoiceConnectionStatus,
  entersState,
} = require('@discordjs/voice');
const prism = require('prism-media');

// Audio format we save in: mono, 48,000 samples per second, 16-bit.
// 16-bit = 2 bytes per sample, so 48 samples/ms * 2 bytes = 96 bytes per millisecond.
const BYTES_PER_MS = 96;

class Recording {
  constructor(voiceChannel, startedByUserId, workDir) {
    this.voiceChannel = voiceChannel; // the voice channel we're recording
    this.startedByUserId = startedByUserId; // who typed /record start (gets the DM)
    this.workDir = workDir; // temp folder where audio files are saved
    this.startTime = 0; // set when recording begins (ms since 1970)
    this.connection = null; // our live connection to the voice channel
    this.tracks = new Map(); // userId -> { file, stream, bytes } (one per speaker)
    this.segments = []; // list of "this person spoke from here to here"
    this.active = new Map(); // userId -> the stream currently being recorded
    fs.mkdirSync(workDir, { recursive: true });
  }

  // Join the channel and start listening.
  async start() {
    this.connection = joinVoiceChannel({
      channelId: this.voiceChannel.id,
      guildId: this.voiceChannel.guild.id,
      adapterCreator: this.voiceChannel.guild.voiceAdapterCreator,
      selfDeaf: false, // IMPORTANT: if the bot is "deafened" Discord sends it no audio
      selfMute: true, // the bot never talks, so stay muted
    });

    // Wait up to 20 seconds for the connection to be ready, otherwise give up.
    try {
      await entersState(this.connection, VoiceConnectionStatus.Ready, 20_000);
    } catch (err) {
      this.connection.destroy();
      throw new Error('Could not connect to the voice channel (check bot permissions).');
    }

    this.startTime = Date.now();

    // The "receiver" tells us whenever someone starts talking.
    this.connection.receiver.speaking.on('start', (userId) => this.listenTo(userId));
  }

  // Get (or create) the audio file for one person.
  getTrack(userId) {
    if (!this.tracks.has(userId)) {
      const file = path.join(this.workDir, `track-${userId}.pcm`);
      this.tracks.set(userId, {
        file,
        stream: fs.createWriteStream(file),
        bytes: 0, // how many bytes written so far (= how long the track is)
      });
    }
    return this.tracks.get(userId);
  }

  // Called each time a person starts talking. Records until they go quiet.
  listenTo(userId) {
    if (this.active.has(userId)) return; // already recording this person

    const track = this.getTrack(userId);

    // Discord sends NOTHING while someone is silent, so we fill the gap with
    // zeros (digital silence). That keeps every track lined up with real time,
    // which matters when we mix them together and order the transcript.
    const startMs = Date.now() - this.startTime;
    let expectedBytes = Math.floor(startMs * BYTES_PER_MS);
    expectedBytes -= expectedBytes % 2; // samples are 2 bytes, keep it even
    if (track.bytes < expectedBytes) {
      const padding = Buffer.alloc(expectedBytes - track.bytes); // Buffer.alloc = all zeros
      track.stream.write(padding);
      track.bytes += padding.length;
    }

    const segment = { userId, startMs, byteStart: track.bytes, byteEnd: track.bytes };

    // Ask Discord for this person's audio. It arrives compressed (Opus).
    // "AfterSilence 1000" means: stop this clip after 1 second of quiet.
    const opusStream = this.connection.receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: 1000 },
    });

    // The decoder turns compressed Opus into raw audio (PCM) we can save.
    const decoder = new prism.opus.Decoder({ rate: 48000, channels: 1, frameSize: 960 });

    // Every chunk of decoded audio gets appended to the person's file.
    decoder.on('data', (chunk) => {
      track.stream.write(chunk);
      track.bytes += chunk.length;
      segment.byteEnd = track.bytes;
    });

    // When the clip is over, remember it (if it actually contained audio).
    const finish = () => {
      if (!this.active.has(userId)) return;
      this.active.delete(userId);
      if (segment.byteEnd > segment.byteStart) this.segments.push(segment);
    };
    // Remember how to finish this clip early (used when /record stop is typed).
    this.active.set(userId, { opusStream, finish });

    decoder.on('end', finish);
    decoder.on('close', finish);
    decoder.on('error', (e) => { console.error('Decoder error:', e.message); finish(); });
    opusStream.on('error', (e) => { console.error('Stream error:', e.message); finish(); });

    opusStream.pipe(decoder); // connect: Discord audio -> decoder -> our file
  }

  // Stop recording, close files, and return everything we captured.
  async stop() {
    // Stop listening for new speakers, and end any clips still in progress.
    this.connection.receiver.speaking.removeAllListeners('start');
    for (const { opusStream, finish } of [...this.active.values()]) {
      finish(); // save the clip as it is so far
      opusStream.destroy();
    }
    await new Promise((r) => setTimeout(r, 300)); // give decoders a moment to flush

    this.connection.destroy(); // leave the voice channel

    // Close every file and wait until it's fully written to disk.
    await Promise.all(
      [...this.tracks.values()].map(
        (t) => new Promise((resolve) => t.stream.end(resolve))
      )
    );

    return {
      startedAt: this.startTime,
      durationMs: Date.now() - this.startTime,
      tracks: this.tracks,
      segments: this.segments,
    };
  }
}

module.exports = { Recording, BYTES_PER_MS };
