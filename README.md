# Vox Log Bot

A Discord bot that records a voice call, writes a **who-said-what transcript**, and DMs you the transcript plus an **mp3** of the whole call.

```
/record start   ->  the bot joins your voice channel and records
/record stop    ->  you get a DM with transcript.txt, the mp3, and the whole transcript as messages
```

**This bot is self-hosted.** You run your own copy with your own Discord bot and your own speech-to-text key. Nobody else's recordings pass through you, and nobody else pays for yours. No coding is needed. You copy and paste a few commands.

---

## Please read first: recording consent

Recording people can be illegal without their permission, depending on where you live. The bot posts a public "Recording started" message when it begins, but **telling people and getting their OK is your responsibility.** Only record calls where everyone knows and agrees.

## What it costs

- The bot itself is free.
- Transcription uses a speech-to-text service of your choice (OpenAI by default, or Groq, or one running on your own computer). They bill per minute of audio, usually a fraction of a cent per minute. Check your service's pricing page for current rates.
- It only works while the computer running it is on. See "Keeping it running" at the bottom.

---

## Setup (about 15 minutes)

### 1. Install Node.js
Download the **LTS** version from https://nodejs.org and install it with the default options.

### 2. Choose a speech-to-text service and get its API key
The bot sends each person's speech to a speech-to-text service. Pick one:

| Service | `TRANSCRIBE_PROVIDER` | Get a key at | Notes |
|---|---|---|---|
| **OpenAI** (default) | `openai` | https://platform.openai.com/api-keys | Needs a payment method and a few dollars of credit under Settings -> Billing. |
| **Groq** | `groq` | https://console.groq.com | Fast Whisper models. Check their site for current pricing and free-tier limits. |
| **Another service** or **your own computer** | `custom` | (varies) | Works with any service that copies OpenAI's speech-to-text format. Also set `TRANSCRIBE_BASE_URL` and `TRANSCRIBE_MODEL` (see below). |

**Important:** a chat subscription (ChatGPT Plus, Claude Pro, etc.) does **not** include an API key. API access is a separate sign-up that is billed separately. Also, not every AI can transcribe audio. Claude, for example, cannot, so use one of the services above.

### 3. Create your Discord bot
1. Go to https://discord.com/developers/applications and click **New Application**. Give it a name.
2. Open the **Bot** tab and click **Reset Token**. Copy the token somewhere safe for the next step. **Never share it.** Anyone with it can control your bot.
3. (Recommended) On the same tab, turn **off** "Public Bot" so only you can add it to servers.
4. Copy your **Application ID** from the **General Information** tab.
5. Build your invite link by pasting your Application ID in place of `YOUR_APPLICATION_ID`:
   ```
   https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&permissions=1084416&scope=bot%20applications.commands
   ```
6. Open that link, pick your server, and click **Authorize**.

### 4. Get your server ID
In Discord, go to **User Settings -> Advanced** and turn on **Developer Mode**. Then right-click your server's icon and choose **Copy Server ID**.

### 5. Download this project
Click the green **Code** button on GitHub, then **Download ZIP**. Right-click the ZIP and choose **Extract All** (Windows) or double-click it (Mac). Open the extracted folder.

### 6. Open a terminal in that folder
- **Windows:** in File Explorer, click the address bar, type `cmd`, and press Enter.
  (Make sure the folder is *extracted*. If the black window shows `C:\>` and not your folder, it opened in the wrong place.)
- **Mac:** right-click the folder and choose **New Terminal at Folder**.

### 7. Install it
```
npm install
```

### 8. Add your settings
Make a copy of the example settings file and open it:

- **Windows:**
  ```
  copy .env.example .env
  notepad .env
  ```
- **Mac/Linux:**
  ```
  cp .env.example .env
  open -e .env
  ```

Paste your values after the equals signs, with no spaces and no quote marks:
```
DISCORD_TOKEN=your-bot-token
TRANSCRIBE_PROVIDER=openai
TRANSCRIBE_API_KEY=your-key-for-that-service
GUILD_ID=your-server-id
```
To use Groq instead, set `TRANSCRIBE_PROVIDER=groq` and paste your Groq key.
Save and close. **Never upload or share your `.env` file.**

### 9. Start it
```
npm start
```
You should see `Vox Log Bot logged in as ...` and `Slash command registered.`
Leave this window open. Closing it stops the bot.

---

## Using it

1. Join a voice channel in your server.
2. Type `/record start`. The bot joins and posts a public notice.
3. Talk.
4. Type `/record stop`. After a minute or so (longer for long calls), the bot DMs you the transcript and the mp3.

Tips:
- You must allow DMs from server members (**Server menu -> Privacy Settings**), or the bot can't send your results.
- Only the person who started the recording, or someone with the Manage Server permission, can stop it.
- If everyone leaves the call, the bot stops by itself and sends the results.
- Discord limits DM files to about 10 MB, so long calls arrive as 25-minute mp3 parts.
- Each person is recorded on their own track, so the transcript labels are exact. They use each person's server nickname.

---

## Troubleshooting

| What you see | What to do |
|---|---|
| `npm install` says `EPERM ... mkdir 'C:\'` | The terminal opened in the wrong folder (usually because the ZIP wasn't extracted). Extract it, then open the terminal from inside the extracted folder. |
| `ffmpeg was not downloaded` | Run `node node_modules/ffmpeg-static/install.js` once, then `npm start` again. |
| `Missing DISCORD_TOKEN` / `Missing API key ...` | Your `.env` file is missing, misnamed (it must be `.env`, not `.env.txt`), or that line is empty. On Windows, turn on **View -> File name extensions** in File Explorer to check. |
| `Could not log in to Discord` | The token is wrong or was reset. Create a new one under Bot -> Reset Token and paste it into `.env`. |
| Whisper install says `onnxruntime` has "no matching distributions" | Your Python is too new or is 32-bit. Install Python 3.12 (64-bit), delete the `whisper-server\.venv` folder, and redo step 3 with `py -3.12 -m venv .venv`. |
| Transcript says clips "failed" with `Connection error` | The bot can't reach the Whisper server. Check that the Whisper window is still open and says `Listening`. Use `http://127.0.0.1:8000/v1` (not `localhost`) for `TRANSCRIBE_BASE_URL`, because `localhost` can resolve to an address the server isn't listening on. |
| `/record` doesn't show up | Check that `GUILD_ID` is your server's ID and that the bot was added with the invite link. Restart the bot. |
| "I can't DM you" | Allow direct messages from server members in your Discord privacy settings. |
| The mp3 seems silent, but the bot's `mp3 check:` line says it is loud | The file is fine; Windows is playing sound to the wrong output (a TV or monitor over HDMI is a common one). Right-click the speaker icon > Sound settings > Output, and choose your speakers or headset. |
| Transcription is very slow | You are probably transcribing on your processor. With an Nvidia card, follow "Faster with an Nvidia graphics card" above. Without one, use a smaller model such as `--model small`. |
| Transcript is empty or garbled | Check that your account with the service you chose has credit or a valid key. If everyone speaks one language, set `TRANSCRIBE_LANGUAGE=en` (or your language code) in `.env`. |

---

## Using a different AI service

Set these in `.env`:

- `TRANSCRIBE_PROVIDER` is `openai`, `groq` or `custom`.
- `TRANSCRIBE_API_KEY` is the key for that service.
- `TRANSCRIBE_MODEL` is optional. Leave it blank to use the provider's default (`gpt-4o-transcribe` for OpenAI, `whisper-large-v3-turbo` for Groq).
- For `custom`, also set `TRANSCRIBE_BASE_URL` (for example `http://127.0.0.1:8000/v1` for a Whisper server on your own PC, which needs no key) and `TRANSCRIBE_MODEL`.

The service must support OpenAI's `/audio/transcriptions` format. Many do, including Groq and most self-hosted Whisper servers. Services with a different format, such as Google Gemini, aren't supported yet.

## Free option: run Whisper on your own computer

This costs nothing per minute and your audio never leaves your PC. The trade-offs: it uses your computer's processor, so long calls take longer to transcribe, and it only works while the Whisper window is open and the bot runs on the same computer. There are two ways to do it. **Option A is simpler.**

### Option A: the included Python server (no Docker)

This repo includes a small server in the `whisper-server` folder that runs Whisper with Python.

1. **Install Python 3.12 (64-bit)** from https://www.python.org/downloads/windows/ (pick the "Windows installer (64-bit)" for a 3.12.x release). Don't use the very newest Python: some of the server's parts aren't available for it yet. On the first installer screen, **tick "Add python.exe to PATH"** before you click Install. If you have several Pythons installed, use `py -3.12` in place of `py` in step 3.
2. **Open a terminal inside the `whisper-server` folder.** In File Explorer, open `whisper-server`, click the address bar, type `cmd`, and press Enter.
3. **Install the server's parts** (a few minutes, one time only). Run these two lines:
   ```
   py -m venv .venv
   .\.venv\Scripts\python -m pip install -r requirements.txt
   ```
4. **Start it.** For English, run:
   ```
   .\.venv\Scripts\python whisper_server.py --model small.en
   ```
   For other languages, leave off `.en`, as in `--model small`. The first run downloads the model (a few hundred MB), so wait until it prints `Listening on http://127.0.0.1:8000`. **Leave this window open.** Closing it stops the server.
5. **Check it:** open http://localhost:8000 in your browser. You should see `{"status":"ok", ...}`.
6. **Point the bot at it** by editing these lines in `.env`:
   ```
   TRANSCRIBE_PROVIDER=custom
   TRANSCRIBE_BASE_URL=http://127.0.0.1:8000/v1
   TRANSCRIBE_MODEL=whisper-local
   TRANSCRIBE_API_KEY=
   ```
   The model name here is just a label, because the server uses whichever model you started it with. No key is needed. Then start the bot in a **second** terminal window with `npm start`. It should print `Transcription service: custom`.

Model sizes: `tiny` and `base` are fastest but make more mistakes. `small` is a good balance on a normal PC. `medium` and `large-v3` are the most accurate but need a lot more memory and are slow without a graphics card.

#### Faster with an Nvidia graphics card (optional, recommended for long calls)

With an Nvidia card, transcription can be many times faster, so multi-hour calls take minutes instead of hours.

1. Update your Nvidia driver (newer cards, like the RTX 50 series, need a recent one).
2. From the `whisper-server` folder, install two extra packages once:
   ```
   .\.venv\Scripts\python -m pip install -r requirements-gpu.txt
   ```
3. Start the server **without** `--model`:
   ```
   .\.venv\Scripts\python whisper_server.py
   ```
   It tries your graphics card first and uses the accurate `large-v3-turbo` model. If the card can't be used, it prints why and falls back to your processor with the `small` model, so nothing breaks. Look for `Model ready: ... on cuda.` to confirm the card is in use. The launcher window (below) does this automatically.

Each time you want to record, start the Whisper server first (step 4), then the bot.

### Option B: Docker (advanced)

Only use this if you already have Docker working. These steps follow the instructions of an open-source Whisper server called [Speaches](https://speaches.ai). If its steps change, check their website.

1. Install **Docker Desktop** from https://www.docker.com/products/docker-desktop and wait until it says it's running. Check it works with `docker run --rm hello-world`, which should print "Hello from Docker!". If it prints nothing, Docker itself is broken on your PC, so use Option A.
2. Start the server (paste as one line):
   ```
   docker run --rm --detach --publish 8000:8000 --name speaches --volume hf-hub-cache:/home/ubuntu/.cache/huggingface/hub ghcr.io/speaches-ai/speaches:latest-cpu
   ```
3. Download a speech model. For English:
   ```
   curl.exe -X POST http://127.0.0.1:8000/v1/models/Systran/faster-distil-whisper-small.en
   ```
   (In PowerShell you must type `curl.exe`, because plain `curl` is a different command there.) For other languages, list the options with `curl.exe "http://127.0.0.1:8000/v1/registry?task=automatic-speech-recognition"` and pick a multilingual one.
4. Use these lines in `.env`:
   ```
   TRANSCRIBE_PROVIDER=custom
   TRANSCRIBE_BASE_URL=http://127.0.0.1:8000/v1
   TRANSCRIBE_MODEL=Systran/faster-distil-whisper-small.en
   TRANSCRIBE_API_KEY=
   ```

After a PC restart, start Docker Desktop and run the `docker run` command again. Your downloaded model is kept.

**Limit for both options:** the bot and the Whisper server must run on the same computer, because `localhost` means "this machine". A bot hosted on Railway can't reach a Whisper server on your PC.

## Windows: start it with one double-click

Once everything is set up, you don't need to type commands. Double-click **`start-vox-log.bat`** in the project folder. It opens the Whisper window and the bot window for you. Double-click **`stop-vox-log.bat`** to close both. Tip: right-click `start-vox-log.bat`, choose **Show more options > Send to > Desktop (create shortcut)** to get a shortcut on your desktop.


### Optional: a Start/Stop window and a tray icon

Double-click **`open-vox-log-launcher.bat`** for a small window with Start and Stop buttons and the live output of both programs. For a coloured dot in the system tray (green = bot on, amber = starting, grey = off), install two small extras once, from the `whisper-server` folder:

```
.\.venv\Scripts\python -m pip install pystray pillow
```

With the tray on, closing the window hides it (the bot keeps running). Use the tray icon's right-click menu to reopen the window, start, stop, or quit.

The window also has a **progress bar** that follows each recording after you run `/record stop`: saving the audio, transcribing, summarizing, then sending. It is based on the lines the bot prints, so it works for long calls too.

**Want a real program instead of a `.bat` file?** Double-click **`build-launcher-exe.bat`** once (it needs the `.venv` from the setup above). After a minute or two you get **`Vox Log Bot.exe`** in the same folder, which you can pin to the taskbar or put on the desktop. Keep it in the project folder. Windows may show a SmartScreen warning for programs you build yourself; choose "More info > Run anyway". Run the build script again whenever you change `vox_log_launcher.pyw`.

## Optional: an AI summary at the top of each transcript

The bot can also write a short "what happened" summary (an overview, key moments, and any decisions or to-dos). It goes at the top of `transcript.txt`, and short ones are shown in the DM message too. It is **off** until you set `SUMMARY_PROVIDER` in `.env`.

Summaries need a *chat* AI, which is different from the speech-to-text service (Whisper only turns audio into words). Pick one:

| `SUMMARY_PROVIDER` | Cost | Setup |
|---|---|---|
| `ollama` | Free, runs on your own computer | Install [Ollama](https://ollama.com), then run `ollama pull llama3.2` once. No key needed. |
| `openai` | Paid, a few cents per long call | Put your key in `SUMMARY_API_KEY`. Default model `gpt-4o-mini`. |
| `groq` | Free tier available | Put your key in `SUMMARY_API_KEY`. Default model `llama-3.3-70b-versatile`. |
| `custom` | Depends | Any OpenAI-style service. Also set `SUMMARY_BASE_URL` and `SUMMARY_MODEL`. |

Example for the free local option, in `.env`:

```
SUMMARY_PROVIDER=ollama
```

Restart the bot and it prints which summary service it's using. Very long calls are summarised in pieces and then combined. If the summary fails for any reason, you still get your transcript, with a note saying why. Small local models (like `llama3.2`) are decent but not perfect. For noticeably better summaries, use a bigger model if your computer can handle it. With about 16 GB of graphics memory, run `ollama pull qwen2.5:14b` once and put this in `.env`:

```
SUMMARY_PROVIDER=ollama
SUMMARY_MODEL=qwen2.5:14b
SUMMARY_CHUNK_CHARS=14000
```

With less memory, try `qwen2.5:7b` and leave `SUMMARY_CHUNK_CHARS` blank. For Ollama the bot asks for an 8192-token memory per request (`SUMMARY_NUM_CTX` changes it). Summaries keep the `[time]` of each key moment, and calls that are hours long are summarized in pieces and then combined, with progress shown as `Summarizing: part X of Y`.

## Tips for long calls

The bot types out the whole transcript as messages (as well as attaching `transcript.txt`). Discord allows 2,000 characters per message, so a few hours of talking becomes a long run of messages that takes a few minutes to finish sending.

- **Progress.** While a recording is processed, the bot keeps one DM message up to date ("Transcribing... 40 of 300 clips (13%)") and prints the same in its window. The launcher window shows it as a progress bar.
- **Timestamps.** Every sentence keeps its own `[time]`, so you can jump to the right spot in the mp3. Lines from different people are interleaved in the order they spoke. Set `TRANSCRIPT_LINE_SECONDS` in `.env` to change how often a new `[time]` starts (default 10 seconds).
- **Names and slang.** Set `TRANSCRIBE_PROMPT` in `.env` to a comma-separated list of names and special words so they are spelled correctly.
- **Quiet voices.** Discord often delivers voices quietly, so the mp3 is automatically volume-boosted. After each recording the bot prints an `mp3 check:` line with how loud the result is.

## Optional: post results in a Discord channel

By default, results are DMed to whoever starts the recording. A server manager (someone with the **Manage Server** permission) can also pick a text channel for results to be posted in:

```
/record setup channel:#recordings
```

- **`include_audio`**: tick it to post the mp3 in the channel too (default: no).
- **`dm_copy`**: untick it to stop DM copies by default (default: yes).
- To turn channel posting off again, run `/record setup` with no channel.

When a channel is set up, anyone can choose per recording with the **`dm_me`** checkbox on `/record start`: tick it for a DM copy, untick it to skip. With no channel set up, results always go by DM. If posting in the channel ever fails, the bot DMs the results instead, so nothing is lost.

The bot needs **View Channel**, **Send Messages** and **Attach Files** in that channel. Newer invite links already include them. If you invited the bot with the older link, give its role **Attach Files** in Server Settings > Roles. Everyone who can see the channel can read the transcripts, so choose it carefully. The choice is saved in `settings.json`, which stays on the computer running the bot.

## Keeping it running

The bot only works while your computer is on and the terminal window is open. To keep it online all the time, run it on an always-on host. This repo includes a `Dockerfile`, so services like Railway or Fly.io can run it. Set the same values from your `.env` (`DISCORD_TOKEN`, `TRANSCRIBE_PROVIDER`, `TRANSCRIBE_API_KEY`, `GUILD_ID`) as variables in their dashboard instead of using a `.env` file. Don't run two copies with the same token at once.

## How it works

- `recorder.js` joins the voice channel and saves each person's audio to its own file.
- `processor.js` transcribes each spoken clip with OpenAI, merges the lines in time order, and mixes the tracks into an mp3 with ffmpeg.
- `index.js` handles the `/record` commands and sends the DMs.

Audio is stored only in a temporary folder and deleted after your results are sent. Clips are sent to OpenAI for transcription, so their privacy policy applies to that audio.

## License

MIT. See [LICENSE](LICENSE).
