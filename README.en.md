# UCast Bridge

[Türkçe](README.md) · **English**

[![Tests](https://github.com/ridvansevik/ucast-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/ridvansevik/ucast-bridge/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platform: Windows | macOS | Linux](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)
![Node.js 18+](https://img.shields.io/badge/node-18%2B-339933)

**Cast anything to your UCast TV box from your PC or phone:** web videos, live streams, IPTV, local movies and satellite channels, with on-the-fly transcoding, subtitles and a full remote control.

It replaces the discontinued **UCast** phone app for TV boxes and satellite receivers with a UCast receiver. It's a panel that runs on your computer (the app is called **SunGate Cast**): from a browser (computer or phone) it sends videos, IPTV, local files and satellite channels to the TV and works as a remote control.

### Highlights

- 🎬 **Send anything:** YouTube, Twitch, X and Vimeo links, direct streams, movies on your computer, photos and videos uploaded from your phone
- 📺 **IPTV:** M3U playlists, Xtream Codes accounts, TV guide, favourites
- 🔁 **Live stream follow:** when the stream you're watching ends, it switches to the next live stream on X by itself
- 💬 **Subtitles & resume:** embedded, external and OpenSubtitles subtitles, resume where you left off, skip intro, next episode
- 📱 **Remote from anywhere:** Android app, Chrome / Edge extension, your phone's browser
- 🔒 **Runs on your own computer:** no sign-up, no cloud; settings, history and stats stay on your PC

### Quick start

1. Download and unzip the code (**Code › Download ZIP** or the [latest release](https://github.com/ridvansevik/ucast-bridge/releases/latest)).
2. Double-click `Baslat.bat` (Windows) · `mac-linux/Baslat.command` (macOS) · `mac-linux/baslat.sh` (Linux). It installs Node.js, FFmpeg and yt-dlp if they're missing, asking first.
3. The panel opens at `http://localhost:3000`. Press **Settings › Find TV** and send a video.

Details: [Installation](#installation-one-click).

The panel speaks **Turkish and English**. On first visit it follows your browser's language; you can change it under **Settings › Dil / Language**. The one-click launcher follows your system language (force it with `SUNGATE_LANG=en` or `tr`).

## Which devices does it work with?

The app's name (SunGate Cast) comes from Sungate, but it **isn't specific to Sungate**. It talks to the **UCast receiver** inside the device, which ships with the same software on many satellite receivers and Android TV boxes. The code doesn't check the device's brand or name, and neither did the original UCast app.

| Status | Device |
|---|---|
| Tested, works | Sungate VIP Star Plus HD (UCast receiver `dvb_ucast_512M`) |
| Expected to work | Any device that mentions **UCast** in its menu or settings, and that the original UCast phone app could find and send videos to |
| Won't work | Devices without a UCast receiver: Chromecast, Miracast, DLNA and AirPlay are different protocols |

**Is your device compatible?** With the computer and TV on the same network, start SunGate and press **Settings › Find TV**. If the device shows up, it has a UCast receiver. If it doesn't, enter the TV's IP address by hand and send a video.

Some features depend on the device: satellite channels only exist on satellite receivers, image sending may be disabled on some models, and video is converted to the safest common format (8-bit H.264, up to 1080p). Protocol details (in Turkish): [docs/TV_Protokolu.md](docs/TV_Protokolu.md).

## Features (summary)

- **Home:** what's playing on the TV now, a box to paste links, and rows for *Continue watching*, *Up next*, *New episodes* (newly aired and this week's episodes of the shows you watch, from TMDB), *Live TV* (with the current programme) and *For you*.
- **Send a link:** YouTube, Twitch, Vimeo and X links are resolved with `yt-dlp`; direct `.m3u8`/`.mp4` streams are sent as they are; on movie sites a headless browser finds the video. You can start at any minute.
- **Files on the computer:** movies and series play on the TV with subtitles (`.srt`, `.vtt`, `.ass`, embedded tracks), audio language selection, resume where you left off, skip intro, next episode, subtitle-to-audio sync (speech found by the [Silero VAD v6](https://github.com/snakers4/silero-vad) neural network, run locally in plain JavaScript), subtitles from OpenSubtitles, and seeking with the TV's own remote.
- **Phone uploads:** photos, videos and music from the phone; several photos become a slideshow.
- **IPTV:** M3U lists, Xtream Codes accounts (live, movies, series, catch-up), dead-channel check, favourites shared between devices, an EPG/TV guide grid.
- **Satellite & TV:** fetch the box's channel list, switch channels, scheduled playback and recording of live streams (convert to MP4, cut clips).
- **What to watch? (TMDB):** a poster showcase of your own library with mood-based suggestions (free TMDB key required).
- **Browser extension** (`tarayici-eklentisi/`) and a Tampermonkey script: send the video you're watching on a site to the TV with one click. The extension sends the video address (and the cookie / Referer the site needs for it) only to the SunGate server you set (by default this computer, `localhost:3000`); it sends data nowhere else.
- **Listen on headphones:** while a film, series or recorded video plays, the picture stays on the TV and the sound plays on your phone, kept in sync with the TV (with a ±0.1 s delay adjustment). Not available for live streams.
- **Remote:** all keys, touchpad, sleep timer, keyboard shortcuts. Add it to your phone's home screen.
- **Ambient screen:** when nothing is playing, the TV shows a big clock, the date, the weather (set your city in Settings; with an icon, the condition in large text — rainy, snowy, windy —, feels-like temperature, chance of rain and a "rain expected around 17:00" heads-up) and the photos you sent from your phone, with soft transitions. Scenic photos of your city are fetched automatically too (Wikimedia Commons, freely licensed, credited on screen). The screen is silent. It also shows a countdown to the next prayer time (iftar / sahur during Ramadan), dollar / euro / gram gold rates and your team's last and next match. Open it from the remote; it closes by itself when the TV switches to something else, and can open automatically when a film ends.
- **Connect with a QR code:** a QR code at the top right of the ambient screen, and in Settings, opens the remote when scanned with the camera of a phone on the same Wi-Fi (no app needed). It only contains the panel's address: if you set a panel password, the phone still asks for it. The one on the TV can be turned off in Settings.
- **Time machine:** pick a year (1968–2015) on the home page and the TV becomes a non-stop channel with that year's Turkish ads, news, matches, songs and series from YouTube, with title cards in between and an optional old-TV look.
- **Guess the year:** a party game. The TV plays old Turkish footage and everyone guesses its year on their own phone after scanning the QR code on the screen (up to 12 players, no app or password needed).
- **Multi-view:** watch 2–4 live channels on the TV at the same time. Tap a channel on the panel to hear it; channels can be swapped without interrupting the picture.
- **Guest mode:** turn it on in Settings › Security (needs a panel password). Guests who scan the QR code on the ambient screen get only a small remote: pause / resume, volume and, if you allow it, your favourite channels. Files, settings and the panel stay closed to them, enforced by the server. Access lasts 24 hours; "Renew the QR code" removes everyone at once. Your own signed-in phone still opens the full remote from the same code.
- **Earthquake alert:** when an earthquake happens around the city set for the ambient screen, the screen shows its magnitude, place, distance and time in large text (30 minutes; 2 hours for 5 and above), and an open panel shows a notification. Data from AFAD and EMSC, checked every minute. Reported from magnitude 3 (configurable) within 150 km, 4.5 within 300 km and 5.5 within 600 km. **This is not an early warning:** agencies publish the data a few minutes after the earthquake. It is not drawn over films or channels.
- **Clear errors:** every error shows what happened, what to do and the technical detail; the **Log** button shows server logs live.
- **Skip sponsors on YouTube (SponsorBlock):** when a YouTube video is sent to the TV, sponsor segments, self-promotion and "subscribe" reminders marked by the [SponsorBlock](https://github.com/ajayyy/SponsorBlock) community are skipped automatically. Only the first 4 characters of the video ID's SHA-256 hash are sent. Can be turned off in Settings.
- **YouTube subtitles:** with "Add subtitles to YouTube videos" on in Settings, YouTube videos go to the TV with subtitles in the **Subtitle language**: the video's own subtitles first, then YouTube's automatic captions, then auto-translation. The subtitles are burned into the picture, so the video is converted; off by default.
- **Chapters while playing:** if the YouTube video or the movie file has chapters, the remote shows a chapter list under "go to minute"; pick one or use ⏮ / ⏭ to jump.
- **Up next queue:** add links or files with **Add to queue**; when the current video ends, the next one starts after a 20-second countdown that can be cancelled from the remote. The queue is shared across devices.
- **Device test:** Settings › Device test plays seven 12-second test videos on the TV (H.264 1080p control, H.264 720p 50 fps, 720p 5 Mbps, 1080p 7 Mbps, H.264 1080p 60 fps, H.265 1080p, H.265 10-bit) and asks whether each plays fine. Formats the TV plays are saved, and matching movie files and 60 fps YouTube videos are then copied instead of re-encoded: less CPU load, no quality loss. Without a test the safe defaults stay in place; the result can be deleted in Settings.
- **Picture quality tuned to the box (VMAF):** Encoder settings were measured on 5 clips (match, series, documentary, animation, dark film) with VMAF (NEG) and CAMBI, including the box's 720p→1080p upscale. Live streams no longer use `-tune zerolatency`, which disabled B-frames: at the same 2 Mbps a match scores 66.4 instead of 59.6, for about 0.4 s more start-up delay. Bitrate matters most (720p at 2 → 4 Mbps: +6–16 points), so the device test now checks whether the box and home network handle 720p at 5 Mbps and 1080p at 7 Mbps; if they pass, the cap rises to 4 Mbps (720p) and 6 Mbps (1080p). A deband filter and `aq-mode=3` did not help and are not used. The x264 quality target is now crf 19 everywhere (crf 23 left the 4 Mbps cap unused: a match got 2.9 Mbps and scored 72.2, crf 19 gives 4.2 Mbps and 76.2). With the NVIDIA encoder, live streams also use the newer `p5`/`hq`/adaptive-quantization settings (match 73.8 → 77.1, under half the CPU of x264, no extra start-up delay).
- **Smooth match broadcasts (50 fps):** If the TV passes the "H.264 720p 50 fps" device test, live streams (IPTV, network channels, YouTube/Twitch/X live) go out smoothly at 720p: interlaced broadcasts (1080i) are deinterlaced field by field (25 → 50 fps) and 50/60 fps sources are no longer halved. 1080p needs the "1080p 60 fps" test. Without it, 50 fps channels of unknown frame rate now drop evenly to 25 instead of unevenly to 30.
- **In-between frames for matches (25 → 50 fps):** with smooth streaming on, an NVIDIA graphics card adds in-between frames to 25/30 fps progressive match streams (FFmpeg 9.1 `fruc_vulkan`, optical flow), so the TV gets 50/60 fps. Put `ffmpeg.exe` from the gyan.dev FFmpeg 9.1 full build into `vendor/ffmpeg/`; the system FFmpeg stays as it is. Can be turned off in Settings. Matches are recognised by their sound: every 20–30 s a 10 s sample of the outgoing stream's audio goes through Google's YAMNet audio classifier (Apache-2.0, plain JavaScript, no TensorFlow) and a small model trained on 61 videos; in-between frames turn on when 4 of the last 5 samples say "match" and off when 4 say otherwise. While off, frames are repeated so the frame rate the TV receives never changes. Each channel's verdict is remembered.
- **Live stream follow (X):** type a search on the "Open a link" page (e.g. `president live stream`). When the stream you are watching closes, the same search is run on X and the first live stream in the results opens on the TV automatically; ended streams are skipped, and if none is live it searches again every minute. While you watch, a **backup stream** is found in the background every few minutes (its video is not downloaded, only checked that it is live); when the stream closes, the backup opens before any search. While the next stream is searched for, the TV connection stays open with a "searching for the next live stream" screen, and the new stream starts on the same connection (no info bar). The panel lists the streams found in the last search: open one from the list, or use **Skip to next** to leave the current stream (if no other stream is live, the current one stays on). In **Account preferences**, list accounts to try first and accounts never to open (@handle or display name); the **Block** button in the list also blocks an account. Images and videos on the search page are not downloaded. X search needs a sign-in, so sign in once in the window opened by "Sign in to X" on the computer (the session stays in `veri/x-tarayici`). If you sign in to X with Google, that window is refused: with x.com open in Chrome on the computer, use **Send X session to SunGate** in the SunGate extension (reload the extension in chrome://extensions after updating). If X asks for verification, follow stops and the remote says so.
- **Black bar cropping:** some old films arrive as a small picture with black on all four sides. In local files, and in videos longer than 20 minutes on YouTube and similar sites, the bars are found automatically and the picture is enlarged. **Fill the screen** also enlarges widescreen films (a little is cut from both sides); film sites and direct links are only checked when it is selected. Change it in Settings, when choosing a file, or from the remote during playback.
- **Sharper picture:** converted video is scaled with Lanczos and passed through contrast adaptive sharpening (AMD CAS); sources smaller than 720p are enlarged on the computer instead of by the TV. VMAF with encoding included, on footage from five TRT channels (720p, 2 Mbps): 360p source 76 → 84, 480p 86 → 92, 1080p 90 → 94. Turn it off with "Sharpen the picture" in Settings.
- **HDR movies:** HDR10 and HLG files (most 4K / H.265 10-bit releases) used to look washed out on the TV. HDR is now detected and the colours are converted to normal SDR (BT.2390 tone curve, applied through a pre-computed colour table so even 4K HDR converts faster than real time).
- **No skipped scenes on "too many requests" (HTTP 429):** movie-site HLS is now read through a local relay that spaces out requests and waits (Retry-After or backoff) before retrying, instead of FFmpeg retrying instantly and then skipping the segment.

The full feature list is in the [Turkish README](README.md#özellikler).

## Installation (one click)

Copy the folder to your computer and double-click the **Baslat** ("Start") file:

| System | File to double-click |
|---|---|
| Windows | `Baslat.bat` |
| macOS | `mac-linux/Baslat.command` |
| Linux | `mac-linux/baslat.sh` (choose "Run" / "Run in terminal" if asked) |

On first run it finds and installs what's missing, asking first each time (Enter = yes): Node.js 18+, npm packages, FFmpeg, yt-dlp and the settings file (`veri/config.json`, created from `veri/config.example.json`). Then it starts the server, opens the panel in the browser and prints the address to open on your phone (e.g. `http://192.168.1.20:3000`).

| Windows | macOS (`mac-linux/`) | Linux (`mac-linux/`) | What it does |
|---|---|---|---|
| `Baslat.bat` | `Baslat.command` | `baslat.sh` | Installs what's missing, starts the server, opens the panel |
| `Durdur.bat` | `Durdur.command` | `durdur.sh` | Stops the server |
| `Islemler.bat` | `Islemler.command` | `islemler.sh` | Menu: background start, status, update the YouTube engine (if YouTube stops working), start with the computer (on/off), install the YouTube "Cast" component |

Everything SunGate creates while running (settings, resume points, watch history, recordings, phone uploads, logs, caches) lives in the `veri/` ("data") folder; downloaded tools (yt-dlp, the YouTube "Cast" component) live in `vendor/`. Files left in the main folder by older versions are moved there automatically on first start.

All of these call the same script: `node scripts/sungate.js <command>` (`baslat` start, `durdur` stop, `durum` status, `guncelle` update, `otomatik ac|kapat` autostart on/off, `youtube-kur`, `islemler` menu). `npm start` only runs the server.

> On first run, save the TV's address with **Settings › Find TV**. If the firewall asks, allow Node.js on **private networks**; otherwise the TV can't connect to the computer.

## Phone app (no computer needed)

`mobil/` contains the Android app **SunGate Mobil** (`public/SunGate-Mobil.apk`). The phone sends commands to the TV directly, so the remote, phone photos/videos, IPTV lists and direct links work without the computer. YouTube/site links, conversion, subtitles burned into the picture, recording and scheduling need the computer. (The phone app is in Turkish only for now.)

**In-app browser:** "Tarayıcıyı aç" on the Link tab is the phone version of the Chrome extension. Open a video site inside the app, start the video, press **TV'de aç**. The browser watches every request of the page (embedded players included), recognises video addresses with the extension's rules (`VideoDetect.java` = `detect.js`) and sends them to the computer with the site's cookies and Referer. The video continues from the minute you were watching. DRM-protected videos cannot be sent.

**The computer sleeps when idle, the phone wakes it up:** Set Settings › **Put the computer to sleep when idle (min)**. With nothing playing, recording or being followed, the panel unused and nobody at the keyboard for that long, the computer goes to sleep (the server sleeps with it). The phone app learns the network card's MAC address while the computer is on, and sends a Wake-on-LAN packet when you send a video, open the full panel or press "Bilgisayarı uyandır". Scheduled streams wake the computer 2 minutes early (a Windows task, no admin rights needed). One-time setup in an **admin** PowerShell: `powercfg /deviceenablewake "<Wi-Fi card name>"` (list the names with `powercfg /devicequery wake_programmable`). A wired connection wakes more reliably.

## Translations

- Panel: `public/i18n/i18n.js` (translation layer) and `public/i18n/en.js` (English dictionary). The key is the Turkish text itself (`{0}`, `{1}`… for values filled in at runtime); missing keys fall back to Turkish with a console warning.
- Server error messages stay in Turkish in the API (other clients rely on them); the panel translates them with the same dictionary.
- Launcher: `scripts/sungate.en.js`.
- List untranslated texts: `node scripts/i18n-extract.js`. `npm test` fails if a Turkish text in the panel or a server error message has no English translation.

## Tests

```bash
npm test
```

Automated tests (`test/`) cover encryption, HLS playlist handling, error messages, settings validation, scheduling, security checks, translations and the browser script. They never send commands to the TV and never write to `config.json`.

## Security

The server only answers requests from the home network (192.168.x.x, 10.x.x.x etc.), and only when opened by IP address, `localhost` or the computer's network name; requests via a foreign domain (DNS rebinding) are rejected. File, settings and proxy APIs can't be called from other websites. An optional panel password keeps guests on your Wi-Fi out. Still, don't run the server on a network that is open to the internet.

## License and disclaimer

Released under the [MIT License](LICENSE).

This project is not affiliated with, or endorsed by, Sungate, UCast or any other manufacturer. Brand names are used only to describe compatibility. The code that talks to the device was written independently for interoperability and contains none of the manufacturer's code or files.

SunGate Cast is only a casting tool and provides no content. You are responsible for making sure you have the right to watch whatever videos, channel lists and files you send.
