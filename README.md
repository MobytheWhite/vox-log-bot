# Vox Log Bot

A Discord bot that records a voice call, writes a **who-said-what transcript**, and DMs you the transcript plus an **mp3** of the whole call.

```
/record start   ->  the bot joins your voice channel and records
/record stop    ->  you get a DM with transcript.txt and the mp3
```

**This bot is self-hosted.** You run your own copy with your own Discord bot and your own OpenAI key. Nobody else's recordings pass through you, and nobody else pays for yours. No coding is needed. You copy and paste a few commands.

---

## Please read first: recording consent

Recording people can be illegal without their permission, depending on where you live. The bot posts a public "Recording started" message when it begins, but **telling people and getting their OK is your responsibility.** Only record calls where everyone knows and agrees.

## What it costs

- The bot itself is free.
- Transcription uses OpenAI's speech-to-text API, which is billed per minute of audio. It is a fraction of a cent per minute, but you need a funded OpenAI API account (see step 2). Check OpenAI's pricing page for current rates.
- It only works while the computer running it is on. See "Keeping it running" at the bottom.

---

## Setup (about 15 minutes)

### 1. Install Node.js
Download the **LTS** version from https://nodejs.org and install it with the default options.

### 2. Get an OpenAI API key
1. Sign in at https://platform.openai.com (this is separate from ChatGPT).
2. Under **Settings -> Billing**, add a payment method and a few dollars of credit.
3. Go to https://platform.openai.com/api-keys, click **Create new secret key**, and copy it. It starts with `sk-` and is shown only once.

### 3. Create your Discord bot
1. Go to https://discord.com/developers/applications and click **New Application**. Give it a name.
2. Open the **Bot** tab and click **Reset Token**. Copy the token somewhere safe for the next step. **Never share it.** Anyone with it can control your bot.
3. (Recommended) On the same tab, turn **off** "Public Bot" so only you can add it to servers.
4. Copy your **Application ID** from the **General Information** tab.
5. Build your invite link by pasting your Application ID in place of `YOUR_APPLICATION_ID`:
   ```
   https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&permissions=1051648&scope=bot%20applications.commands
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
OPENAI_API_KEY=sk-your-openai-key
GUILD_ID=your-server-id
```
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
| `Missing DISCORD_TOKEN` / `Missing OPENAI_API_KEY` | Your `.env` file is missing, misnamed (it must be `.env`, not `.env.txt`), or that line is empty. On Windows, turn on **View -> File name extensions** in File Explorer to check. |
| `Could not log in to Discord` | The token is wrong or was reset. Create a new one under Bot -> Reset Token and paste it into `.env`. |
| `/record` doesn't show up | Check that `GUILD_ID` is your server's ID and that the bot was added with the invite link. Restart the bot. |
| "I can't DM you" | Allow direct messages from server members in your Discord privacy settings. |
| Transcript is empty or garbled | Check that you have OpenAI credit. If everyone speaks one language, set `TRANSCRIBE_LANGUAGE=en` (or your language code) in `.env`. |

---

## Keeping it running

The bot only works while your computer is on and the terminal window is open. To keep it online all the time, run it on an always-on host. This repo includes a `Dockerfile`, so services like Railway or Fly.io can run it. Set the same three values (`DISCORD_TOKEN`, `OPENAI_API_KEY`, `GUILD_ID`) as variables in their dashboard instead of using a `.env` file. Don't run two copies with the same token at once.

## How it works

- `recorder.js` joins the voice channel and saves each person's audio to its own file.
- `processor.js` transcribes each spoken clip with OpenAI, merges the lines in time order, and mixes the tracks into an mp3 with ffmpeg.
- `index.js` handles the `/record` commands and sends the DMs.

Audio is stored only in a temporary folder and deleted after your results are sent. Clips are sent to OpenAI for transcription, so their privacy policy applies to that audio.

## License

MIT. See [LICENSE](LICENSE).
