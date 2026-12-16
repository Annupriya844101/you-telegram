# YOU with Telegram storage

A premium music player (daily dashboard, albums, artists, playlists, likes, queue, sleep timer) whose uploads are stored in your private Telegram group. The group is the storage server. A small Node server sends each upload to the group through your bot and streams songs back when you play them.

## Setup

1. **Create a bot.** In Telegram, open @BotFather, send `/newbot`, and copy the token.
2. **Add the bot to your private group.** Make it an admin so it can post and delete messages.
3. **Find the group's chat ID.** Send any message in the group, then open
   `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser. Look for `"chat":{"id":-100...}`. The number, including the minus sign, is your `CHAT_ID`.
4. **Configure.** Copy `.env.example` to `.env` and fill in `BOT_TOKEN`, `CHAT_ID` and a long `APP_PASSWORD`.
5. **Run.** You need Node 20.6 or newer.

```bash
npm install
npm start
```

Open http://localhost:3000. YOU shows its logo, asks for your password, then opens. Tick "Keep me signed in" to skip the password on that device. Use the Create tab to upload songs or make playlists.

## Limits to know

- **Upload: 50 MB per file** (Telegram Bot API limit). Most songs are well under that.
- **Playback: 20 MB per file.** Bots can only download files up to 20 MB through the normal Bot API. Larger songs upload fine but will not play. To lift both limits (up to 2 GB), run Telegram's own [local Bot API server](https://github.com/tdlib/telegram-bot-api) and set `TELEGRAM_API_ROOT` in `.env` to its address (for example `http://localhost:8081`). Its file paths are local, so streaming needs a small change too.
- **Formats:** MP3 and M4A are sent as audio messages. Other formats (FLAC, WAV, OGG) are stored as documents and play if your browser supports them.
- **Likes, playlists and stats** (screen time, song and artist of the day) are saved in `data/state.json` on the server, so they follow you across devices.
- **Library index:** song names live in `data/library.json` on the machine running the server. The audio itself is in Telegram. Back that file up, because a bot cannot read old group history to rebuild it.
- **Public hosting:** if you put this on the internet, use HTTPS. The password and a login rate limit protect it, but it is a single shared password.
- **Your music only.** Store songs you own or have the right to keep. A group reported for sharing copyrighted music can be banned, and you would lose the files.

## API

| Method | Path | What it does |
| --- | --- | --- |
| POST | `/api/login` | `{ "password": "...", "remember": true }` sets a session cookie (30 days if remember) |
| POST | `/api/logout` | clears the session |
| GET | `/api/tracks` | list stored songs |
| POST | `/api/upload` | multipart `file`, optional `title`, `artist` |
| GET | `/api/stream/:id` | stream a song (supports seeking) |
| PATCH | `/api/tracks/:id` | edit title, artist, album |
| GET | `/api/stream/:id?dl=1` | download as a file |
| GET / PUT | `/api/state` | likes, playlists and daily stats |
| DELETE | `/api/tracks/:id` | delete from the group and the library |
