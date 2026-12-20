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

// Takes the list of spoken lines (one per sentence or so), puts them in time order,
// and tidies them up. Back-to-back lines from the same person are joined ONLY when they
// are very close together AND the joined line stays short, so every line keeps its own
// [time]. The "short" limit is 10 seconds; change it with TRANSCRIPT_LINE_SECONDS in .env
// (a smaller number = a [time] more often, a bigger number = longer paragraphs).
// lines look like: { startMs, endMs, userId, name, text }
function buildTranscript(lines, mergeGapMs = 1500, maxLineMs = (Number(process.env.TRANSCRIPT_LINE_SECONDS) || 10) * 1000) {
  const sorted = [...lines].sort((a, b) => a.startMs - b.startMs);
  const merged = [];
  for (const line of sorted) {
    const last = merged[merged.length - 1];
    if (
      last &&
      last.userId === line.userId &&
      line.startMs - last.endMs <= mergeGapMs && // very close together...
      line.endMs - last.startMs <= maxLineMs // ...and the joined line is still short
    ) {
      last.text += ' ' + line.text;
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

// Send one clip to the transcription service. Returns { text, segments } where segments
// is a list of { start, end, text } with times in seconds from the start of the clip, so
// we know exactly WHEN each sentence was said (segments is [] if the service can't tell us).
async function transcribeClip(client, config, wavBuffer) {
  const file = await OpenAI.toFile(wavBuffer, 'clip.wav');
  // Ask for sentence-by-sentence times. OpenAI's newer "gpt-4o" models can't do this, so
  // for those we ask for plain text and fall back to one time per clip.
  const wantSegments = config.name !== 'openai' || /^whisper/.test(config.model);
  const result = await client.audio.transcriptions.create({
    file,
    model: config.model,
    ...(wantSegments ? { response_format: 'verbose_json' } : {}),
    ...(process.env.TRANSCRIBE_LANGUAGE ? { language: process.env.TRANSCRIBE_LANGUAGE } : {}),
    // Optional hint for spelling: names, nicknames, game terms. Set TRANSCRIBE_PROMPT in .env,
    // for example:  TRANSCRIBE_PROMPT=Moby, Babylon Industries, Barricade, WoW raid, guild
    ...(process.env.TRANSCRIBE_PROMPT ? { prompt: process.env.TRANSCRIBE_PROMPT } : {}),
  });
  const segments = Array.isArray(result.segments)
    ? result.segments
        .map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: (s.text || '').trim() }))
        .filter((s) => s.text)
    : [];
  return { text: (result.text || '').trim(), segments };
}

// ---------- joining small clips into bigger ones ----------

// The recorder cuts a new "clip" every time someone pauses for one second, so a
// few hours of talking turns into thousands of tiny clips. Whisper is slower AND
// less accurate on tiny clips (it has no context), so we glue one person's
// clips together when they are close in time.
const MERGE_GAP_MS = 3000; // join two clips from the same person if they're within 3 seconds
const MAX_CLIP_MS = 30000; // but never make a clip longer than 30 seconds

// Takes the clips (each has userId, startMs, byteStart, byteEnd) and returns a shorter
// list of longer clips. Because each person's track file is padded with silence between
// their clips, reading from the first clip's start to the last clip's end gets everything.
function mergeClips(clips) {
  // Sort each person's clips into the order they were spoken.
  const byUser = new Map();
  for (const c of clips) {
    if (!byUser.has(c.userId)) byUser.set(c.userId, []);
    byUser.get(c.userId).push(c);
  }

  const merged = [];
  for (const list of byUser.values()) {
    list.sort((a, b) => a.byteStart - b.byteStart);
    let current = null;
    for (const c of list) {
      const gapOk = current && c.byteStart - current.byteEnd <= MERGE_GAP_MS * BYTES_PER_MS;
      const sizeOk = current && c.byteEnd - current.byteStart <= MAX_CLIP_MS * BYTES_PER_MS;
      if (gapOk && sizeOk) {
        current.byteEnd = c.byteEnd; // stretch the current clip to include this one
      } else {
        if (current) merged.push(current);
        current = { userId: c.userId, startMs: c.startMs, byteStart: c.byteStart, byteEnd: c.byteEnd };
      }
    }
    if (current) merged.push(current);
  }

  // Put everyone's clips back in time order.
  return merged.sort((a, b) => a.startMs - b.startMs);
}

// Go through every spoken clip, transcribe it, and return the finished transcript.
// nameOf(userId) is a function that gives us a display name for each person.
// onProgress (optional) is called now and then with (clipsDone, clipsTotal) so the
// caller can show how far along we are.
async function transcribeRecording(recording, nameOf, onProgress) {
  const config = getTranscribeConfig();
  const client = new OpenAI({ apiKey: config.apiKey, baseURL: config.baseURL });

  // A scoreboard of what happened to each clip. If the transcript comes out
  // empty, this tells us why. (A "clip" = one stretch of someone talking.)
  const stats = {
    captured: recording.segments.length, // little clips the recorder saved
    tooShort: 0, // under 0.6 seconds (coughs, clicks, mic bumps), skipped
    tooQuiet: 0, // almost silent, skipped
    sent: 0, // bigger (joined-up) clips sent to the transcription service
    emptyReply: 0, // the service answered, but with no words
    failed: 0, // the service could not be reached or returned an error
    firstError: '', // the first error message, if any
    loudest: 0, // loudest clip heard (0 = silence, ~32000 = max)
  };

  // Step 1: drop clips shorter than 0.6 seconds.
  const MIN_BYTES = 600 * BYTES_PER_MS;
  const longEnough = recording.segments.filter((s) => s.byteEnd - s.byteStart >= MIN_BYTES);
  stats.tooShort = recording.segments.length - longEnough.length;

  // Step 2: drop clips that are basically silence (checked clip by clip, before joining).
  const loudClips = [];
  for (const s of longEnough) {
    const track = recording.tracks.get(s.userId);
    const level = loudness(readSlice(track.file, s.byteStart, s.byteEnd));
    stats.loudest = Math.max(stats.loudest, Math.round(level));
    if (level < 150) {
      stats.tooQuiet++;
    } else {
      loudClips.push(s);
    }
  }

  // Step 3: glue each person's nearby clips into longer ones (faster + more accurate).
  const clips = mergeClips(loudClips);
  console.log(`Transcribing: ${loudClips.length} clips joined into ${clips.length} bigger clips.`);

  const lines = [];
  let done = 0; // how many of the bigger clips are finished
  let lastReport = 0; // when we last printed progress

  // Print (and pass along) progress at most once every 10 seconds, plus once at the end.
  function reportProgress() {
    const now = Date.now();
    if (done !== clips.length && now - lastReport < 10000) return;
    lastReport = now;
    console.log(`Transcribing: ${done} of ${clips.length} clips (${Math.round((done / Math.max(clips.length, 1)) * 100)}%)`);
    if (onProgress) {
      try { onProgress(done, clips.length); } catch (e) { /* progress is only a nicety, never stop for it */ }
    }
  }

  // Transcribe one bigger clip (tries twice if the first attempt fails).
  async function doClip(clip) {
    const track = recording.tracks.get(clip.userId);
    const pcm = readSlice(track.file, clip.byteStart, clip.byteEnd);

    stats.sent++;
    let text = '';
    let segments = [];
    let failedBoth = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        ({ text, segments } = await transcribeClip(client, config, pcmToWav(pcm)));
        failedBoth = false;
        break; // got an answer (it may be empty), stop retrying
      } catch (err) {
        failedBoth = true;
        if (!stats.firstError) stats.firstError = err.message;
        console.error('Transcription failed (attempt ' + (attempt + 1) + '):', err.message);
      }
    }
    if (failedBoth) { stats.failed++; return; }
    if (!text) { stats.emptyReply++; return; }

    if (segments.length > 0) {
      // One line per sentence, each with its own exact time (clip start + time inside the clip).
      for (const seg of segments) {
        lines.push({
          userId: clip.userId,
          name: nameOf(clip.userId),
          startMs: clip.startMs + Math.round(seg.start * 1000),
          endMs: clip.startMs + Math.round(seg.end * 1000),
          text: seg.text,
        });
      }
    } else {
      // The service gave no sentence times: use one line for the whole clip.
      lines.push({
        userId: clip.userId,
        name: nameOf(clip.userId),
        startMs: clip.startMs,
        endMs: clip.startMs + (clip.byteEnd - clip.byteStart) / BYTES_PER_MS,
        text,
      });
    }
  }

  // Work through the clips a few at a time. (The Whisper server handles one at a
  // time anyway, so extra workers just keep it busy with no waiting between clips.)
  let next = 0;
  async function worker() {
    while (next < clips.length) {
      const clip = clips[next++];
      await doClip(clip);
      done++;
      reportProgress();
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
  // normal volume.
  //
  // Discord often delivers voices very quietly (a normal-sounding mic can come through
  // 30-40 dB down), which made the mp3 sound silent. "dynaudnorm" is an automatic volume
  // booster: it raises quiet speech (up to 30x) so voices come out at a normal level.
  // The "t=0.003" part leaves pure background noise alone so it isn't boosted into hiss.
  // "alimiter" at the end stops the loudest moments from distorting.
  const n = trackFiles.length;
  const boost = 'dynaudnorm=f=250:g=15:m=30:s=5:t=0.003';
  const filter =
    n > 1
      ? `amix=inputs=${n}:duration=longest:normalize=0,${boost},alimiter=limit=0.95`
      : `${boost},alimiter=limit=0.95`;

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

  const parts = fs
    .readdirSync(outDir)
    .filter((f) => /^recording-part\d+\.mp3$/.test(f))
    .sort()
    .map((f) => path.join(outDir, f));

  // Safety check: listen to the finished mp3 (with ffmpeg, not ears) and print how loud it is.
  // If the loudest point is near total silence, say so loudly in this window.
  if (parts.length > 0) {
    const v = await checkVolume(parts[0]);
    if (!v) {
      console.log('mp3 check: could not measure the volume.');
    } else if (v.max === '-inf' || Number(v.max) < -60) {
      console.error(`mp3 check: the mp3 is SILENT (loudest point ${v.max} dB). Something is wrong with the mix.`);
    } else {
      console.log(`mp3 check: ${parts.length} part(s), first part loudest point ${v.max} dB, average ${v.mean} dB (looks fine).`);
    }
  }
  return parts;
}

// Measures how loud an mp3 is using ffmpeg's "volumedetect". Returns { mean, max } in dB
// (0 dB is the loudest possible; -20 dB is a normal voice level; "-inf" is pure silence).
function checkVolume(file) {
  return new Promise((resolve) => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-']);
    let text = '';
    p.stderr.on('data', (d) => (text += d));
    p.on('error', () => resolve(null));
    p.on('close', () => {
      const mean = /mean_volume: (-inf|-?[\d.]+) dB/.exec(text);
      const max = /max_volume: (-inf|-?[\d.]+) dB/.exec(text);
      resolve(max ? { mean: mean ? mean[1] : '?', max: max[1] } : null);
    });
  });
}

module.exports = { getTranscribeConfig, describeStats, transcribeRecording, mixToMp3, buildTranscript, pcmToWav, formatTime };
