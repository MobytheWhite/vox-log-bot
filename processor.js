// processor.js
// This file turns the raw recording into the two things you get back:
//   1. a transcript (who said what, with timestamps)
//   2. an mp3 of the whole call (everyone mixed together)

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const ffmpegPath = require('ffmpeg-static'); // a bundled copy of ffmpeg, no install needed
const OpenAI = require('openai');
const { BYTES_PER_MS } = require('./recorder');

// ---------- small helpers ----------

// Raw audio has no "header" telling programs how to play it. A WAV file is just
// raw audio with a 44-byte header on the front. We build that header by hand
// so the transcription service understands our audio.
function pcmToWav(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4); // total file size minus 8
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // size of the format block
  header.writeUInt16LE(1, 20); // 1 = plain uncompressed audio
  header.writeUInt16LE(1, 22); // 1 channel (mono)
  header.writeUInt32LE(48000, 24); // samples per second
  header.writeUInt32LE(48000 * 2, 28); // bytes per second
  header.writeUInt16LE(2, 32); // bytes per sample
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40); // size of the audio itself
  return Buffer.concat([header, pcm]);
}

// How loud is this audio? (root-mean-square, 0 = silent, ~32000 = max)
// We skip clips that are basically silence because transcription models
// sometimes invent words ("Thanks for watching!") when given silence.
function loudness(pcm) {
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

// Turn milliseconds into mm:ss (or h:mm:ss) for the transcript.
function formatTime(ms) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// Read one slice of someone's track file (from byteStart up to byteEnd).
function readSlice(file, byteStart, byteEnd) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(byteEnd - byteStart);
  fs.readSync(fd, buf, 0, buf.length, byteStart);
  fs.closeSync(fd);
  return buf;
}

// ---------- transcript ----------

// Takes the list of spoken lines, puts them in time order, and joins
// back-to-back lines from the same person into one paragraph.
// lines look like: { startMs, userId, name, text }
function buildTranscript(lines, mergeGapMs = 5000) {
  const sorted = [...lines].sort((a, b) => a.startMs - b.startMs);
  const merged = [];
  for (const line of sorted) {
    const last = merged[merged.length - 1];
    if (last && last.userId === line.userId && line.startMs - last.endMs <= mergeGapMs) {
      last.text += ' ' + line.text; // same person, a few seconds apart: join them
      last.endMs = line.endMs;
    } else {
      merged.push({ ...line });
    }
  }
  return merged.map((l) => `[${formatTime(l.startMs)}] ${l.name}: ${l.text}`).join('\n');
}

// ---------- choosing the speech-to-text service ----------

// Presets for popular services. Most speech-to-text services copy OpenAI's
// API format, so one piece of code can talk to all of them. Each preset is
// just a web address plus a default model name.
const PROVIDERS = {
  openai: { baseURL: undefined, model: 'gpt-4o-transcribe' },
  groq: { baseURL: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo' },
  custom: { baseURL: undefined, model: undefined }, // you supply both in .env
};

// Reads the .env settings and works out which service, address, model and key
// to use. Throws a plain-English error if something is missing.
function getTranscribeConfig() {
  const name = (process.env.TRANSCRIBE_PROVIDER || 'openai').toLowerCase();
  const preset = PROVIDERS[name];
  if (!preset) {
    throw new Error(`Unknown TRANSCRIBE_PROVIDER "${name}". Use openai, groq or custom.`);
  }

  // Anything set directly in .env wins over the preset.
  const baseURL = process.env.TRANSCRIBE_BASE_URL || preset.baseURL;
  const model = process.env.TRANSCRIBE_MODEL || preset.model;
  const apiKey = process.env.TRANSCRIBE_API_KEY || process.env.OPENAI_API_KEY;

  if (name === 'custom' && !baseURL) {
    throw new Error('TRANSCRIBE_PROVIDER=custom needs TRANSCRIBE_BASE_URL (the service address) in .env.');
  }
  if (!model) {
    throw new Error('Set TRANSCRIBE_MODEL in .env (the model name your service uses).');
  }
  // A service running on your own computer usually needs no key.
  const isLocal = !!baseURL && /^https?:\/\/(localhost|127\.0\.0\.1)/.test(baseURL);
  if (!apiKey && !isLocal) {
    throw new Error(`Missing API key for "${name}". Set TRANSCRIBE_API_KEY (or OPENAI_API_KEY) in .env.`);
  }
  return { name, baseURL, model, apiKey: apiKey || 'not-needed' };
}

// Send one short clip to the transcription service and get text back.
async function transcribeClip(client, config, wavBuffer) {
  const file = await OpenAI.toFile(wavBuffer, 'clip.wav');
  const result = await client.audio.transcriptions.create({
    file,
    model: config.model,
    ...(process.env.TRANSCRIBE_LANGUAGE ? { language: process.env.TRANSCRIBE_LANGUAGE } : {}),
  });
  return (result.text || '').trim();
}

// Go through every spoken clip, transcribe it, and return the finished transcript.
// nameOf(userId) is a function that gives us a display name for each person.
async function transcribeRecording(recording, nameOf) {
  const config = getTranscribeConfig();
  const client = new OpenAI({ apiKey: config.apiKey, baseURL: config.baseURL });

  // A scoreboard of what happened to each clip. If the transcript comes out
  // empty, this tells us why. (A "clip" = one stretch of someone talking.)
  const stats = {
    captured: recording.segments.length, // clips the recorder saved
    tooShort: 0, // under 0.6 seconds (coughs, clicks, mic bumps), skipped
    tooQuiet: 0, // almost silent, skipped
    sent: 0, // clips sent to the transcription service
    emptyReply: 0, // the service answered, but with no words
    failed: 0, // the service could not be reached or returned an error
    firstError: '', // the first error message, if any
    loudest: 0, // loudest clip heard (0 = silence, ~32000 = max)
  };

  // Ignore clips shorter than 0.6 seconds.
  const MIN_BYTES = 600 * BYTES_PER_MS;
  const clips = recording.segments.filter((s) => s.byteEnd - s.byteStart >= MIN_BYTES);
  stats.tooShort = recording.segments.length - clips.length;

  const lines = [];

  // Work through clips a few at a time (4 at once) so it's fast but not overwhelming.
  let next = 0;
  async function worker() {
    while (next < clips.length) {
      const clip = clips[next++];
      const track = recording.tracks.get(clip.userId);
      const pcm = readSlice(track.file, clip.byteStart, clip.byteEnd);
      const level = loudness(pcm);
      stats.loudest = Math.max(stats.loudest, Math.round(level));
      if (level < 150) { // basically silence, skip it
        stats.tooQuiet++;
        continue;
      }

      stats.sent++;
      let text = '';
      let failedBoth = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          text = await transcribeClip(client, config, pcmToWav(pcm));
          failedBoth = false;
          break; // got an answer (it may be empty), stop retrying
        } catch (err) {
          failedBoth = true;
          if (!stats.firstError) stats.firstError = err.message;
          console.error('Transcription failed (attempt ' + (attempt + 1) + '):', err.message);
        }
      }
      if (failedBoth) { stats.failed++; continue; }
      if (!text) { stats.emptyReply++; continue; }

      lines.push({
        userId: clip.userId,
        name: nameOf(clip.userId),
        startMs: clip.startMs,
        endMs: clip.startMs + (clip.byteEnd - clip.byteStart) / BYTES_PER_MS,
        text,
      });
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);

  console.log('Transcription summary:', JSON.stringify(stats));
  return { text: buildTranscript(lines), stats };
}

// Turns the scoreboard into one plain-English line for the transcript file.
function describeStats(s) {
  let line =
    `Captured ${s.captured} clip(s): ${s.tooShort} too short, ${s.tooQuiet} too quiet, ` +
    `${s.sent} sent for transcription (${s.emptyReply} came back empty, ${s.failed} failed). ` +
    `Loudest clip level: ${s.loudest}.`;
  if (s.firstError) line += ` First error: ${s.firstError}`;
  return line;
}

// ---------- mp3 ----------

// Mix everyone's separate tracks into one mp3 using ffmpeg.
// Discord DMs only allow ~10 MB per message, so long calls are cut into
// 25-minute parts. Returns a list of mp3 file paths (usually just one).
async function mixToMp3(recording, outDir) {
  const trackFiles = [...recording.tracks.values()]
    .filter((t) => t.bytes > 0)
    .map((t) => t.file);
  if (trackFiles.length === 0) return [];

  // Tell ffmpeg about each input file (they're raw audio, so describe the format).
  const args = ['-y'];
  for (const f of trackFiles) args.push('-f', 's16le', '-ar', '48000', '-ac', '1', '-i', f);

  // "amix" blends all the tracks into one. normalize=0 keeps each voice at its
  // normal volume, and "alimiter" stops the loudest moments from distorting.
  const n = trackFiles.length;
  const filter =
    n > 1
      ? `amix=inputs=${n}:duration=longest:normalize=0,alimiter=limit=0.95`
      : 'anull';

  args.push(
    '-filter_complex', `${filter}[out]`,
    '-map', '[out]',
    '-c:a', 'libmp3lame',
    '-b:a', '48k', // 48 kbps mono sounds fine for voice and keeps files small
    '-f', 'segment',
    '-segment_time', '1500', // 1500 seconds = 25 minutes per part
    path.join(outDir, 'recording-part%02d.mp3')
  );

  await new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, args);
    let stderr = '';
    p.stderr.on('data', (d) => (stderr += d));
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error('ffmpeg failed: ' + stderr.slice(-500)))
    );
  });

  return fs
    .readdirSync(outDir)
    .filter((f) => /^recording-part\d+\.mp3$/.test(f))
    .sort()
    .map((f) => path.join(outDir, f));
}

module.exports = { getTranscribeConfig, describeStats, transcribeRecording, mixToMp3, buildTranscript, pcmToWav, formatTime };
