<p align="center">
  <img src="public/logo.png" width="96" height="96" alt="ReVid logo">
</p>

<h1 align="center">ReVid</h1>

A desktop video player for learning a language from the things you already
watch. Point it at a folder of episodes and it transcribes them, translates the
lines into Chinese, and gives you a definition for any word you click.

> Sibling project of [RePic](https://github.com/Jeffrey0117/RePic) — RePic handles images, ReVid handles videos.

![ReVid playing an episode: chapter strip, countdown to the end of the chapter, subtitles with their Chinese translation](docs/screenshot.png)

## Download

[**Latest release**](https://github.com/Jeffrey0117/ReVid/releases/latest) —
Windows installer. The Windows build updates itself from then on. It opens
`.mp4`, `.webm`, `.mov`, `.avi` and `.mkv`, and the installer registers those
types plus `.revid`.

macOS builds from source in one command, with two caveats worth reading
first: [docs/MACOS.md](docs/MACOS.md).

## What it does

**Subtitles, from nothing.** Open a video that has no subtitles and ReVid
offers to enable auto subtitles. The first time, that downloads
[whisper.cpp](https://github.com/ggml-org/whisper.cpp) and its `medium` model
(Windows; on macOS you install `whisper-cpp` yourself). After that it
transcribes on its own: the CUDA build is tried first and the CPU build takes
over when it fails. Cues appear in the player while the rest of the file is
still being transcribed, and the rest of the folder is worked through in the
background, one video at a time. An `.srt` already sitting next to a video is
used as it is.

**Chinese translation.** Each line is translated into Traditional Chinese and
shown under the original — original only, Chinese only, both, or off. The
default engine is Google Translate and needs no key; Gemini can be chosen
instead with your own API key. Either way the subtitle text is sent to that
service, so this part needs the internet.

**Subtitles you can put where you want them.** Drag the overlay up or down,
pull a corner to scale the whole thing, pull a side to widen the background
without growing the text, double-click to put it back at its usual height.
Style presets, size, colour, outline and a timing nudge are in the subtitle
settings. Over-long cues — transcription routinely emits six sentences as one
block — are split into two lines at a time and advance as the cue plays.

**Word lookup.** Click a word in a subtitle or in the transcript panel for its
definition from a built-in English–Chinese dictionary; it works offline.

**Transcript.** A side panel lists every line; click one to jump there.
Search covers the transcripts of the whole folder or of its sibling folders.
`[` and `]` mark an A–B loop, `\` clears it.

**Chapters.** Reads `.chapters.json` / `.chapters.vtt` sidecars into the
library, draws a strip of chapter blocks over the bottom of the video, tints the
real progress bar with their colours, and shows the current chapter plus a
countdown to its end.

**Watch on your phone or another computer.** Share the open folder
(Settings → Watch on another device) and ReVid serves a player page on the
local network — subtitles included, nothing to install on the other device.
The address carries a key, and a request without it is refused. When the
open folder is a season folder (`S01`, `Season 2`, `第2季`), the other seasons
next to it are served too.

**Split playback.** A bundled plugin plays one video on several computers in
step over that same share, each machine taking the full sound, the low end, or
everything above it — a small speaker and a subwoofer in two different boxes.
A second bundled plugin is a 5-band equalizer.

**Plays from a URL.** Paste an `.mp4`, `.webm` or `.m3u8` address to play it
directly or download it (HLS streams are muxed into a single MP4). A YouTube
link opens in Online Video.

**Online Video.** A second library for YouTube videos and course pages: folders,
remembered position, a music mode that shrinks the window to a small
always-on-top bar, import and export as `.revid` files, and optional cloud sync
after signing in.

**Editing when you need it.** Spatial crop and trim, screenshots, GIF export,
compression, audio extraction, speed changes, batch crop and concatenation —
through ffmpeg — plus batch rename. Batch cut takes a stretch of audio you
pick, such as an intro, finds it in every file of a folder, and cuts each file
at that point.

**Auto-play-next**, off by default and set per folder: a five-second countdown
at the end of an episode that any keypress or click cancels.

Also: picture-in-picture, pinning the window on top, a prompt to resume where
you stopped, volume boost, export of subtitles as `.srt`, PDF export of a
transcript or study notes, an episode guide from Wikipedia, upload to your own
HTTP endpoint, and dark/light themes in English and Traditional Chinese.

### Locked in the released build

The player has two more modes, **Learn** and **Edit**. Learn underlines words
rarer than a level you set, keeps a word list (exportable as CSV), repeats a
line, and has a shadowing mode that pauses after each line so you can say it.
Edit corrects transcript lines and cuts picked lines into a clip. Both belong to
an advanced tier: in the installer their buttons show a lock and there is no
way to unlock them yet. They are on when the app is run from source with
`npm run electron:dev`.

## Keys

| Where | Keys |
|-------|------|
| Player | `Space` / `K` play, `←` `→` seek 5 s, `↑` `↓` volume, `M` mute, `F` fullscreen, `0` restart, `N` / `P` next / previous video |
| Player | `[` `]` A–B loop, `\` clear it |
| Editor | `Space` play, `←` `→` one frame (`Shift`: one second), `[` `]` trim points |
| Anywhere | `Esc` leaves the editor, the course or the view |

## In the browser

The subtitle logic — how a long cue is split and how the overlay is sized — is
published as
[subtitle-overlay-kit](https://github.com/Jeffrey0117/subtitle-overlay-kit).
ReVid carries a copy of it (`electron/vendor/`) and uses it in both the player
and the page it serves to other devices.
[revid-web](https://github.com/Jeffrey0117/revid-web) — a userscript and a
browser extension — puts the same subtitle behaviour on video in a web page.

## Tech Stack

| Layer | Tech |
|-------|------|
| Shell | Electron 45 |
| UI | React 19 + Vite 8 + Tailwind CSS v4 |
| Player | Plyr, hls.js for `.m3u8` |
| Video processing | ffmpeg (via `ffmpeg-static`) |
| Speech to text | whisper.cpp (CUDA or CPU), downloaded on first use |
| Library format | `.revid` — one JSON file per folder |
| Updates | electron-updater + GitHub Releases (not on macOS) |

Subtitles, their translations and chapters live in a `.revid` file inside the
folder they belong to, so they travel with the videos over a copy or a network
share. Playback position, subtitle placement and the word list stay on this
computer, and the Online Video library is kept in the app's own data folder.

## Developing

Needs Node 22.12 or newer.

```bash
npm install
npm run electron:dev   # vite dev server (port 3001) + electron
npm run dev            # the interface alone in a browser, without the desktop API
npm test               # node:test, no framework
npm run build          # the interface into dist/
npm run electron:build # installer for this machine's system into release/ (Windows: NSIS)
npm run dist:mac       # macOS .dmg — must run on macOS
```

`npm run release` builds and publishes to GitHub Releases; the tagged release
is normally built by the workflow in `.github/workflows/release.yml`.

Two optional environment variables: `REVID_WHISPER_CLI` points at your own
whisper CLI (used when ReVid has not downloaded one), and `REVID_DEBUG_PORT`
opens a remote-debugging port for `npm run electron:dev`.

Plain `.jsx` and `.cjs`, no TypeScript. Architecture notes for contributors (and
for Claude) are in [CLAUDE.md](CLAUDE.md).

## License

MIT
