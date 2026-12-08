// settings.js
// Remembers each server's choices (like "post results in #recordings") in a small
// file called settings.json, so they survive restarting the bot.
// Each server (Discord calls it a "guild") has its own entry, keyed by its ID.

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'settings.json');

// Read the whole file. If it doesn't exist yet (or is damaged), start empty.
function loadAll() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return {};
  }
}

// Get one server's settings, e.g. { postChannelId: '123', includeAudio: false }
function getGuildSettings(guildId) {
  return loadAll()[guildId] || {};
}

// Change some of one server's settings and save them. Only the keys you pass change.
function setGuildSettings(guildId, changes) {
  const all = loadAll();
  all[guildId] = { ...(all[guildId] || {}), ...changes };
  fs.writeFileSync(FILE, JSON.stringify(all, null, 2));
  return all[guildId];
}

module.exports = { getGuildSettings, setGuildSettings };
