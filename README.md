# kliptara

cli + self-hosted local studio untuk downtik & media tools api (tiktok, instagram, x/twitter, facebook, threads, youtube, 60/120fps patcher, kromalab hdr/sdr converter, compressor, video-to-audio, gif maker, trimmer, & link resolver).

![version](https://img.shields.io/npm/v/kliptara?color=black&label=npm)
![node](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen)
![license](https://img.shields.io/badge/license-MIT-blue)

## fitur utama

### 1. multi-platform media downloader
- **tiktok** — multi-provider fallback otomatis (`tiktokio` -> `savetik` -> `ssstik` -> `tikdownloader`).
- **instagram** — download media via `indown`.
- **x / twitter** — support `direct` dengan fallback `tweeload`.
- **facebook** — support `snapsave` dengan fallback `fdown`.
- **threads** — download media via `threadster`.
- **youtube** — ekstrak metadata & daftar kualitas video via `@distube/ytdl-core` (fallback `@coflyn/scrapr`), plus direct streaming **youtube to mp3 (320kbps)**.

### 2. media processing tools (ffmpeg + async job queue)
- **60/120fps patcher** — scale 1080p & patch frame-rate ke 60 atau 120 fps (`libx264`, `yuv420p`, `+faststart`).
- **kromalab hdr <-> sdr converter** — konversi `hdr-to-sdr` (bt.2020 ke bt.709) atau `sdr-to-hdr` (hevc 10-bit `smpte2084` / hvc1 metadata).
- **video compressor** — kompres video dengan 3 level (`low`, `medium`, `high`).
- **video to audio** — ekstrak audio ke `mp3` atau `m4a` (bitrate `128k`, `192k`, `320k`).
- **video to gif** — render gif dengan palettegen/paletteuse (custom `start`, `duration`, `fps`, `width`).
- **video trimmer** — potong video cepat tanpa re-encode (`-c copy`).
- **unified job status** — semua proses media jalan di background dan bisa di-polling lewat endpoint status.

### 3. link resolver
- resolve/unshorten link langsung untuk `mediafire.com`, `pixeldrain.com`, `sfile.mobi` / `sfile.co`, dan url shortener umum lainnya.

### 4. fitur server & sistem
- **multiplatform ffmpeg auto-detect** — otomatis deteksi ffmpeg di windows (`ffmpeg-static`), termux (`/data/data/com.termux/files/usr/bin/ffmpeg`), linux, & macos.
- **auto storage cleanup** — bersihin otomatis file hasil render (ttl 1 jam) & upload (ttl 30 menit) tiap 10 menit, sekaligus melindungi file yang sedang diproses atau diunduh.
- **cors enabled & upload limit** — mendukung file upload hingga `500 MB`.

## prasyarat

- [node.js](https://nodejs.org/) versi `>= 18.0.0`
- `ffmpeg` (windows otomatis pakai `ffmpeg-static`; linux/termux/macos otomatis deteksi dari sistem atau via env `FFMPEG_PATH`)

## instalasi & cara pakai

jalankan langsung tanpa install global:
```bash
npx kliptara
```

atau install secara global:
```bash
npm install -g kliptara
kliptara
```

### mode server (local studio api)

```bash
# via global install
kliptara serve

# atau via npx
npx kliptara serve
```

### pengembangan lokal (dari source)

```bash
git clone [https://github.com/antoneeh10/kliptara-cli.git](https://github.com/antoneeh10/kliptara-cli.git)
cd kliptara-cli
npm install

# jalankan cli
npm start

# jalankan via script serve
npm run serve

# jalankan api server langsung (src/server.js)
npm run api
```

## environment variables (opsional)

| variabel | default | fungsi |
|---|---|---|
| `PORT` | `3000` | port server express |
| `PUBLIC_BASE_URL` | auto dari request | base url publik untuk link download hasil render |
| `FFMPEG_PATH` | auto-detect | path custom binary ffmpeg |
| `RENDERED_FILE_TTL` | `3600000` (1 jam) | waktu simpan file hasil render (ms) |
| `UPLOAD_FILE_TTL` | `1800000` (30 menit) | waktu simpan file upload sementara (ms) |

## daftar endpoint api

base path: `http://localhost:3000/api`

| method | endpoint | parameter / body | keterangan |
|---|---|---|---|
| `GET` | `/` | - | status api & daftar endpoint |
| `GET` | `/health` | - | health check & uptime |
| `GET` | `/api/tiktok` | `?url=...` | download tiktok (multi-provider fallback) |
| `GET` | `/api/instagram` | `?url=...` | download instagram |
| `GET` | `/api/x` / `/api/twitter` | `?url=...` | download x / twitter |
| `GET` | `/api/facebook` / `/api/fb` | `?url=...` | download facebook |
| `GET` | `/api/threads` | `?url=...` | download threads |
| `GET` | `/api/youtube` | `?url=...` | metadata & link download youtube |
| `GET` | `/api/youtube/mp3` | `?url=...` | stream/convert youtube ke mp3 320kbps |
| `POST` | `/api/patch-video` | `videoFile`, `targetFps` (`60` \| `120`) | patch fps video ke 60/120fps (1080p) |
| `POST` | `/api/convert-hdr` | `videoFile`, `mode` (`hdr-to-sdr` \| `sdr-to-hdr`) | konversi kromalab hdr <-> sdr |
| `POST` | `/api/compress-video` | `videoFile`, `level` (`low` \| `medium` \| `high`) | kompres ukuran video |
| `POST` | `/api/video-to-audio` | `videoFile`, `format` (`mp3` \| `m4a`), `bitrate` (`128k` \| `192k` \| `320k`) | ekstrak audio dari video |
| `POST` | `/api/video-to-gif` | `videoFile`, `start`, `duration` (1-15), `fps` (5-24), `width` (240-720) | convert video ke gif |
| `POST` | `/api/trim-video` | `videoFile`, `start`, `duration` (>0) | potong video cepat (`-c copy`) |
| `GET` | `/api/job/status/:jobId` | `:jobId` | cek progress & link hasil job media |
| `GET` | `/api/resolve` | `?url=...` | resolver mediafire, pixeldrain, sfile, unshorten |

## kredit & teknologi

proyek ini dibangun dengan bantuan library open-source berikut:

- **[@coflyn/scrapr](https://www.npmjs.com/package/@coflyn/scrapr)** (MIT) — engine ekstraksi & scraper media multi-platform serta link resolver.
- **[@distube/ytdl-core](https://www.npmjs.com/package/@distube/ytdl-core)** — ekstraksi metadata & streaming youtube.
- **[fluent-ffmpeg](https://www.npmjs.com/package/fluent-ffmpeg)** & **[ffmpeg-static](https://www.npmjs.com/package/ffmpeg-static)** — pemrosesan video/audio, patching frame-rate, dan konversi warna.
- **[express](https://expressjs.com/)** & **[multer](https://www.npmjs.com/package/multer)** — api server & multipart file upload handler.
- **[axios](https://axios-http.com/)** & **[picocolors](https://www.npmjs.com/package/picocolors)** — http client & styling output cli.
- **hd patcher (60/120 fps) & kromalab hdr/sdr** — dikembangkan secara mandiri oleh tim kliptara.

## kontribusi & isu

menemukan bug atau mau request fitur? buka issue langsung di:
https://github.com/antoneeh10/kliptara-cli/issues

## lisensi

MIT © Ardian Aidil Pratama (yanz)