# Dockerfile: a recipe that tells Railway how to build and run Vox Log Bot.

# Start from a small Linux image that already has Node.js 22 installed.
FROM node:22-slim

# Work inside /app in the container.
WORKDIR /app

# Copy only the package lists first so Docker can reuse the install step
# if your code changes but your dependencies don't.
COPY package.json package-lock.json ./

# Install the bot's libraries (skipping dev-only ones), then run ffmpeg-static's
# download step by hand. Newer npm versions can skip that step silently.
RUN npm ci --omit=dev && node node_modules/ffmpeg-static/install.js

# Now copy in the rest of the bot's code.
COPY . .

# The command that starts the bot when the container runs.
CMD ["node", "index.js"]
