#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');
const { Readable } = require('stream');
const { finished } = require('stream/promises');
const pc = require('picocolors');
const { checkLocalEnvironment } = require('../src/setup-deps');

const CLOUD_API = 'https://apis-tkzrv.takeserver.web.id';
const LOCAL_API_PORT = Number(process.env.PORT) || 3000;
const LOCAL_API = `http://127.0.0.1:${LOCAL_API_PORT}`;
const WEB_UI_PORT = 4321;

let ACTIVE_API = CLOUD_API;
let localServerProcess = null;
let uiServerInstance = null;
let isShuttingDown = false;

// --- SAPU RATA SEMUA PROSES ANAK BIAR PORT GAK NYANGKUT (EADDRINUSE) ---
function killProcessTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: 'ignore' });
    } else {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        proc.kill('SIGKILL');
      }
    }
  } catch {
    // proses sudah mati
  }
}

function cleanShutdown(exitCode = 0, msg = '') {
  if (isShuttingDown) return;
  isShuttingDown = true;

  try {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write('\x1b[?25h');
  } catch {}

  if (uiServerInstance) {
    try {
      uiServerInstance.close();
    } catch {}
    uiServerInstance = null;
  }

  if (localServerProcess) {
    killProcessTree(localServerProcess);
    localServerProcess = null;
  }

  if (msg) console.log(msg);
  process.exit(exitCode);
}

process.on('SIGINT', () => cleanShutdown(0, pc.dim('\n\n  [ok] server & cli dimatikan bersih tanpa sisa.\n')));
process.on('SIGTERM', () => cleanShutdown(0));
process.on('SIGHUP', () => cleanShutdown(0));
process.on('uncaughtException', (err) => {
  console.error(pc.red(`\n  [fatal] ${err.message}\n`));
  cleanShutdown(1);
});

function renderBanner(subtitle = 'downtik & media tools cli (v1.4.0)') {
  process.stdout.write('\x1b[2J\x1b[H');
  console.log(pc.cyan(`
   _  ___     ___ ____ _____  _    ____      _    
  | |/ / |   |_ _|  _ \\_   _|/ \\  |  _ \\    / \\   
  | ' /| |    | || |_) || | / _ \\ | |_) |  / _ \\  
  | . \\| |___ | ||  __/ | |/ ___ \\|  _ <  / ___ \\ 
  |_|\\_\\_____|___|_|    |_/_/   \\_\\_| \\_\\/_/   \\_\\
  `));
  console.log(pc.dim(`  ${subtitle}`));
  console.log(pc.dim('  navigasi: [atas/bawah] pilih | [enter] lanjut | [esc / panah kiri] back\n'));
}

// --- RAW BYTE SELECT (0ms RESPON, ANTI FREEZE WINDOWS) ---
function rawSelect(title, options, initialValue) {
  return new Promise((resolve) => {
    let idx = Math.max(0, options.findIndex((o) => o.value === initialValue));
    const stdin = process.stdin;
    const stdout = process.stdout;

    const render = (first = false) => {
      if (!first) {
        stdout.write(`\x1b[${options.length + 1}A\x1b[J`);
      }
      stdout.write(`${pc.cyan('?')} ${pc.bold(title)}\n`);
      options.forEach((opt, i) => {
        const active = i === idx;
        const pointer = active ? pc.green(' > ') : '   ';
        const label = active ? pc.green(pc.bold(opt.label)) : opt.label;
        const hint = opt.hint ? pc.dim(` (${opt.hint})`) : '';
        stdout.write(`${pointer}${label}${hint}\n`);
      });
    };

    const cleanup = () => {
      stdin.removeListener('data', onData);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\x1b[?25h');
    };

    const onData = (buf) => {
      const s = buf.toString('utf8');
      if (s === '\x03') {
        cleanup();
        cleanShutdown(0, pc.dim('\n\n  [ok] keluar & bersihkan semua proses.\n'));
        return;
      }
      if (s === '\x1b' || s === '\x1b[D' || s === '\x7f' || s === '\x08') {
        cleanup();
        resolve('__esc__');
        return;
      }
      if (s === '\x1b[A' || s === 'w' || s === 'k') {
        idx = (idx - 1 + options.length) % options.length;
        render(false);
        return;
      }
      if (s === '\x1b[B' || s === 's' || s === 'j') {
        idx = (idx + 1) % options.length;
        render(false);
        return;
      }
      if (s === '\r' || s === '\n') {
        cleanup();
        resolve(options[idx].value);
        return;
      }
    };

    stdout.write('\x1b[?25l');
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    render(true);
    stdin.on('data', onData);
  });
}

// --- RAW BYTE TEXT INPUT ---
function rawInput(title, placeholder, initialValue = '', validateFn) {
  return new Promise((resolve) => {
    let value = initialValue || '';
    let errorMsg = '';
    const stdin = process.stdin;
    const stdout = process.stdout;

    const render = (first = false) => {
      if (!first) {
        stdout.write('\x1b[2A\x1b[J');
      }
      const displayVal = value ? pc.white(value) : pc.dim(placeholder);
      stdout.write(`${pc.cyan('?')} ${pc.bold(title)}\n`);
      stdout.write(`  ${pc.cyan('>')} ${displayVal}${errorMsg ? `  ${pc.red(`[${errorMsg}]`)}` : ''}\n`);
    };

    const cleanup = () => {
      stdin.removeListener('data', onData);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
    };

    const onData = (buf) => {
      const s = buf.toString('utf8');
      if (s === '\x03') {
        cleanup();
        cleanShutdown(0, pc.dim('\n\n  [ok] keluar & bersihkan semua proses.\n'));
        return;
      }
      if (s === '\x1b') {
        cleanup();
        resolve('__esc__');
        return;
      }
      if (s === '\r' || s === '\n') {
        if (value.trim().toLowerCase() === 'back') {
          cleanup();
          resolve('__esc__');
          return;
        }
        const err = validateFn ? validateFn(value) : null;
        if (err) {
          errorMsg = err;
          render(false);
          return;
        }
        cleanup();
        resolve(value.trim());
        return;
      }
      if (s === '\x7f' || s === '\x08') {
        value = value.slice(0, -1);
        errorMsg = '';
        render(false);
        return;
      }
      if (s.startsWith('\x1b')) return;

      const clean = s.replace(/[\r\n\x00-\x1f]/g, '');
      if (clean) {
        value += clean;
        errorMsg = '';
        render(false);
      }
    };

    stdout.write('\x1b[?25h');
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    render(true);
    stdin.on('data', onData);
  });
}

function startAsciiSpinner(baseText) {
  const frames = [
    '[>     ]', '[=>    ]', '[==>   ]', '[ ===> ]',
    '[  ===>]', '[   ==>]', '[    =>]', '[     >]',
    '[    <=]', '[   <==]', '[  <===]', '[ <=== ]',
    '[<===  ]', '[<==   ]', '[<=    ]', '[<     ]',
  ];
  let idx = 0;
  process.stdout.write('\x1b[?25l');

  const timer = setInterval(() => {
    const frame = frames[idx % frames.length];
    idx++;
    process.stdout.write(`\r\x1b[K  ${pc.cyan(frame)} ${baseText}`);
  }, 70);

  return {
    update: (newText) => {
      baseText = newText;
    },
    stop: (finalMsg) => {
      clearInterval(timer);
      process.stdout.write('\r\x1b[K\x1b[?25h');
      console.log(`  ${finalMsg}`);
    },
  };
}

function normalizeExt(rawType, defaultExt = 'mp4') {
  if (!rawType) return defaultExt;
  const clean = rawType.toLowerCase().replace(/^\./, '').trim();
  if (['image', 'img', 'photo', 'picture'].includes(clean)) return 'png';
  if (['audio', 'music'].includes(clean)) return 'mp3';
  if (clean === 'video') return 'mp4';
  return clean;
}

function extractMediaOptions(data) {
  const downloads = data.result?.downloads || data.downloads || data.data?.downloads;
  if (Array.isArray(downloads) && downloads.length > 0) {
    return downloads
      .filter((item) => item && item.url)
      .map((item, idx) => {
        const ext = normalizeExt(item.type, 'mp4');
        return {
          url: item.url,
          label: `${item.quality || `opsi ${idx + 1}`} (${ext})`,
          ext,
          quality: item.quality || 'default',
        };
      });
  }

  const singleUrl =
    data.result?.downloadUrl ||
    data.url ||
    data.video_url ||
    data.download_url ||
    data.result?.url ||
    data.data?.url;

  return singleUrl ? [{ url: singleUrl, label: 'default', ext: 'mp4', quality: 'default' }] : [];
}

async function isLocalServerAlive() {
  try {
    const res = await fetch(`${LOCAL_API}/health`);
    return res.ok;
  } catch {
    return false;
  }
}

async function bootLocalEngine(withWebUi = false) {
  checkLocalEnvironment();
  const serverFile = path.resolve(__dirname, '../src/server.js');

  if (!(await isLocalServerAlive())) {
    localServerProcess = spawn(process.execPath, [serverFile], {
      stdio: withWebUi ? 'inherit' : 'ignore',
      detached: process.platform !== 'win32',
      env: { ...process.env, PORT: String(LOCAL_API_PORT) },
    });

    localServerProcess.on('exit', () => {
      localServerProcess = null;
    });

    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (await isLocalServerAlive()) break;
    }

    if (!(await isLocalServerAlive())) {
      cleanShutdown(1, pc.red(`\n  gagal nyalain server lokal di port ${LOCAL_API_PORT} bre.\n`));
    }
  }

  if (withWebUi) {
    const uiHtmlPath = path.resolve(__dirname, '../src/ui.html');
    uiServerInstance = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      fs.createReadStream(uiHtmlPath).pipe(res);
    });

    uiServerInstance.listen(WEB_UI_PORT, '127.0.0.1', () => {
      const uiUrl = `http://127.0.0.1:${WEB_UI_PORT}`;
      console.log(pc.green(`\n  [ok] web studio lokal nyala di ${uiUrl}`));
      console.log(pc.dim(`  [ok] api engine terhubung ke ${LOCAL_API}`));
      console.log(pc.dim('  tekan Ctrl+C buat matiin semua server tanpa sisa\n'));

      const openCmd = process.platform === 'win32' ? 'start' : process.platform === 'darwin' ? 'open' : 'xdg-open';
      spawn(openCmd, [uiUrl], { shell: true, stdio: 'ignore', detached: true }).unref();
    });
  }
}

async function pollJobStatus(jobId, anim) {
  const statusUrl = `${ACTIVE_API}/api/job/status/${jobId}`;

  while (true) {
    await new Promise((r) => setTimeout(r, 1500));
    const res = await fetch(statusUrl);
    if (!res.ok) throw new Error(`gagal cek status job (${res.status})`);

    const job = await res.json();
    const state = (job.jobStatus || job.status || '').toLowerCase();
    const pct = typeof job.progress === 'number' ? ` (${job.progress}%)` : '';

    if (state === 'done' && job.result?.downloadUrl) {
      return job.result.downloadUrl;
    }
    if (state === 'error' || state === 'failed') {
      throw new Error(job.message || 'job gagal diproses FFmpeg di server');
    }
    anim.update(`rendering ffmpeg di server${pct}...`);
  }
}

async function uploadVideoToProcessor({ endpoint, fileBlob, fileName, extraFields = {}, anim }) {
  const form = new FormData();
  form.append('videoFile', fileBlob, fileName);

  for (const [k, v] of Object.entries(extraFields)) {
    if (v !== undefined && v !== null) {
      form.append(k, String(v));
    }
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    body: form,
  });

  const data = await res.json();
  if (!res.ok || !data.status) {
    throw new Error(data.message || `endpoint ${endpoint} bales ${res.status}`);
  }

  if (!data.jobId) {
    throw new Error('server tidak mengembalikan jobId');
  }

  anim.update(`job #${data.jobId} masuk antrian FFmpeg...`);
  return await pollJobStatus(data.jobId, anim);
}

async function main() {
  const args = process.argv.slice(2);

  if (args[0] === 'serve' || args[0] === 'web') {
    renderBanner('self-hosted web studio mode');
    await bootLocalEngine(true);
    return;
  }

  const platformPlaceholders = {
    auto: 'https://...',
    tiktok: 'https://vt.tiktok.com/...',
    instagram: 'https://www.instagram.com/reel/...',
    x: 'https://x.com/.../status/...',
    facebook: 'https://www.facebook.com/watch/?v=...',
    threads: 'https://www.threads.net/@.../post/...',
    youtube: 'https://youtu.be/...',
  };

  let step = 0;
  let hostMode = 'cloud';
  let action = 'dl_video';
  let platform = 'tiktok';
  let targetInput = '';

  // opsi ffmpeg tools
  let targetFps = '60';
  let hdrMode = 'sdr-to-hdr';
  let compressLevel = 'medium';
  let audioFormat = 'mp3';
  let audioBitrate = '192k';
  let startSec = '0';
  let durationSec = '5';
  let gifFps = '12';
  let gifWidth = '480';

  const localOnlyActions = [
    'patch_local',
    'hdr_local',
    'compress_local',
    'audio_local',
    'gif_local',
    'trim_local',
  ];

  while (step <= 4) {
    const modeLabel = hostMode === 'local' ? `localhost:${LOCAL_API_PORT} (self-hosted)` : 'cloud api (takeserver)';
    renderBanner(`engine: ${modeLabel}`);

    const isLocalFile = localOnlyActions.includes(action);
    const skipPlatform = isLocalFile || action === 'yt_mp3';
    const needStep4 = [
      'dl_patch',
      'patch_local',
      'dl_hdr',
      'hdr_local',
      'compress_local',
      'audio_local',
      'gif_local',
      'trim_local',
    ].includes(action);

    if (step === 0) {
      const res = await rawSelect('pilih mode server eksekusi:', [
        { value: 'cloud', label: 'cloud server (takeserver)', hint: 'praktis tanpa bebanin cpu pc' },
        { value: 'local', label: 'self-hosted localhost (pc sendiri)', hint: `jalankan engine di localhost:${LOCAL_API_PORT}` },
        { value: 'web', label: 'buka web studio lokal (browser)', hint: `localhost:${WEB_UI_PORT}` },
        { value: 'exit', label: 'keluar', hint: 'cabut dulu' },
      ], hostMode);

      if (res === '__esc__' || res === 'exit') {
        cleanShutdown(0, pc.dim('\n  cabut dulu bre.\n'));
        return;
      }

      if (res === 'web') {
        await bootLocalEngine(true);
        return;
      }

      hostMode = res;
      ACTIVE_API = hostMode === 'local' ? LOCAL_API : CLOUD_API;

      if (hostMode === 'local') {
        await bootLocalEngine(false);
      }

      step = 1;
      continue;
    }

    if (step === 1) {
      const res = await rawSelect('mau ngapain hari ini bre?', [
        { value: 'dl_video', label: 'download media sosmed', hint: 'video / foto slide' },
        { value: 'dl_patch', label: 'download + patch 60/120fps', hint: '1080p smooth motion' },
        { value: 'dl_hdr', label: 'download + kromalab hdr/sdr', hint: 'convert hdr10 / anti silau' },
        { value: 'yt_mp3', label: 'youtube ke mp3', hint: '320kbps direct stream' },
        { value: 'patch_local', label: 'patch fps file lokal', hint: '/api/patch-video' },
        { value: 'hdr_local', label: 'kromalab hdr/sdr file lokal', hint: '/api/convert-hdr' },
        { value: 'compress_local', label: 'compress video lokal', hint: '/api/compress-video' },
        { value: 'audio_local', label: 'video to audio (mp3/m4a)', hint: '/api/video-to-audio' },
        { value: 'gif_local', label: 'video to gif', hint: '/api/video-to-gif' },
        { value: 'trim_local', label: 'trim / potong video lokal', hint: '/api/trim-video' },
      ], action);

      if (res === '__esc__') {
        step = 0;
        continue;
      }

      action = res;
      step = (localOnlyActions.includes(action) || action === 'yt_mp3') ? 3 : 2;
      continue;
    }

    if (step === 2) {
      const res = await rawSelect('pilih platform sumbernya:', [
        { value: 'tiktok', label: 'tiktok', hint: '/api/tiktok' },
        { value: 'instagram', label: 'instagram', hint: '/api/instagram' },
        { value: 'x', label: 'x / twitter', hint: '/api/x' },
        { value: 'facebook', label: 'facebook', hint: '/api/facebook' },
        { value: 'threads', label: 'threads', hint: '/api/threads' },
        { value: 'youtube', label: 'youtube', hint: '/api/youtube' },
        { value: 'auto', label: 'auto-resolve link', hint: '/api/resolve' },
      ], platform);

      if (res === '__esc__') {
        step = 1;
        continue;
      }

      platform = res;
      step = 3;
      continue;
    }

    if (step === 3) {
      let res;
      if (isLocalFile) {
        res = await rawInput(
          'masukin path file video lokalnya:',
          './video.mp4',
          targetInput && !targetInput.startsWith('http') ? targetInput : '',
          (val) => {
            if (!val.trim()) return 'jangan kosong coy!';
            if (!fs.existsSync(val.trim())) return 'file gak ketemu bre!';
            return null;
          }
        );
      } else {
        const targetLabel = action === 'yt_mp3' ? 'youtube' : platform === 'auto' ? 'medianya' : platform;
        res = await rawInput(
          `masukin link ${targetLabel}:`,
          platformPlaceholders[targetLabel] || 'https://...',
          targetInput && targetInput.startsWith('http') ? targetInput : '',
          (val) => {
            if (!val.trim()) return 'jangan kosong coy!';
            if (!val.trim().startsWith('http')) return 'harus diawali http:// atau https://';
            return null;
          }
        );
      }

      if (res === '__esc__') {
        step = skipPlatform ? 1 : 2;
        continue;
      }

      targetInput = res;
      step = needStep4 ? 4 : 5;
      continue;
    }

    if (step === 4) {
      if (action === 'dl_patch' || action === 'patch_local') {
        const res = await rawSelect('mau di-patch ke berapa fps?', [
          { value: '60', label: '60 fps', hint: '1080p mulus standar' },
          { value: '120', label: '120 fps', hint: '1080p rata kanan' },
        ], targetFps);

        if (res === '__esc__') { step = 3; continue; }
        targetFps = res;
      } else if (action === 'dl_hdr' || action === 'hdr_local') {
        const res = await rawSelect('pilih mode kromalab:', [
          { value: 'sdr-to-hdr', label: 'sdr -> hdr (hevc 10-bit smpte2084)', hint: 'bikin nyala terang' },
          { value: 'hdr-to-sdr', label: 'hdr -> sdr (bt.709)', hint: 'tone-map biar gak silau' },
        ], hdrMode);

        if (res === '__esc__') { step = 3; continue; }
        hdrMode = res;
      } else if (action === 'compress_local') {
        const res = await rawSelect('pilih level kompresi:', [
          { value: 'low', label: 'low', hint: 'crf 24, max 1280px (kualitas terjaga)' },
          { value: 'medium', label: 'medium', hint: 'crf 28, max 1080px (seimbang)' },
          { value: 'high', label: 'high', hint: 'crf 32, max 720px (ukuran paling kecil)' },
        ], compressLevel);

        if (res === '__esc__') { step = 3; continue; }
        compressLevel = res;
      } else if (action === 'audio_local') {
        const fmt = await rawSelect('pilih format audio:', [
          { value: 'mp3', label: 'mp3', hint: 'libmp3lame' },
          { value: 'm4a', label: 'm4a', hint: 'aac / ipod' },
        ], audioFormat);

        if (fmt === '__esc__') { step = 3; continue; }
        audioFormat = fmt;

        const br = await rawSelect('pilih bitrate audio:', [
          { value: '128k', label: '128k', hint: 'hemat ruang' },
          { value: '192k', label: '192k', hint: 'standar' },
          { value: '320k', label: '320k', hint: 'rata kanan' },
        ], audioBitrate);

        if (br === '__esc__') { step = 3; continue; }
        audioBitrate = br;
      } else if (action === 'gif_local') {
        const st = await rawInput('mulai dari detik ke- (start):', '0', startSec, (v) =>
          isNaN(parseFloat(v)) || parseFloat(v) < 0 ? 'minimal 0 detik' : null
        );
        if (st === '__esc__') { step = 3; continue; }
        startSec = st;

        const dur = await rawInput('durasi gif (1-15 detik):', '5', durationSec, (v) => {
          const n = parseFloat(v);
          return isNaN(n) || n < 1 || n > 15 ? 'harus 1 sampai 15 detik' : null;
        });
        if (dur === '__esc__') { step = 3; continue; }
        durationSec = dur;

        const fps = await rawInput('fps gif (5-24):', '12', gifFps, (v) => {
          const n = parseInt(v);
          return isNaN(n) || n < 5 || n > 24 ? 'harus 5 sampai 24 fps' : null;
        });
        if (fps === '__esc__') { step = 3; continue; }
        gifFps = fps;

        const w = await rawInput('lebar gif dalam px (240-720):', '480', gifWidth, (v) => {
          const n = parseInt(v);
          return isNaN(n) || n < 240 || n > 720 ? 'harus 240 sampai 720 px' : null;
        });
        if (w === '__esc__') { step = 3; continue; }
        gifWidth = w;
      } else if (action === 'trim_local') {
        const st = await rawInput('mulai potong dari detik ke- (start):', '0', startSec, (v) =>
          isNaN(parseFloat(v)) || parseFloat(v) < 0 ? 'minimal 0 detik' : null
        );
        if (st === '__esc__') { step = 3; continue; }
        startSec = st;

        const dur = await rawInput('durasi potongan (detik, > 0):', '10', durationSec, (v) => {
          const n = parseFloat(v);
          return isNaN(n) || n <= 0 ? 'harus lebih dari 0 detik' : null;
        });
        if (dur === '__esc__') { step = 3; continue; }
        durationSec = dur;
      }

      step = 5;
      continue;
    }
  }

  // --- EKSEKUSI ---
  renderBanner(`engine: ${hostMode === 'local' ? `localhost:${LOCAL_API_PORT}` : 'cloud api'}`);
  let anim = startAsciiSpinner('menghubungi server downtik v1.4.0...');

  try {
    let mediaUrl = null;
    let fileExt = action === 'yt_mp3' ? 'mp3' : 'mp4';

    if (localOnlyActions.includes(action)) {
      const filePath = path.resolve(targetInput);
      const fileBlob = new Blob([fs.readFileSync(filePath)], { type: 'video/mp4' });
      const fileName = path.basename(filePath);

      if (action === 'patch_local') {
        anim.update(`uploading ke /api/patch-video (${targetFps}fps)...`);
        mediaUrl = await uploadVideoToProcessor({
          endpoint: `${ACTIVE_API}/api/patch-video`,
          fileBlob,
          fileName,
          extraFields: { targetFps: Number(targetFps) },
          anim,
        });
      } else if (action === 'hdr_local') {
        anim.update(`uploading ke kromalab (${hdrMode})...`);
        mediaUrl = await uploadVideoToProcessor({
          endpoint: `${ACTIVE_API}/api/convert-hdr`,
          fileBlob,
          fileName,
          extraFields: { mode: hdrMode },
          anim,
        });
      } else if (action === 'compress_local') {
        anim.update(`uploading ke /api/compress-video (${compressLevel})...`);
        mediaUrl = await uploadVideoToProcessor({
          endpoint: `${ACTIVE_API}/api/compress-video`,
          fileBlob,
          fileName,
          extraFields: { level: compressLevel },
          anim,
        });
      } else if (action === 'audio_local') {
        anim.update(`uploading ke /api/video-to-audio (${audioFormat} @ ${audioBitrate})...`);
        mediaUrl = await uploadVideoToProcessor({
          endpoint: `${ACTIVE_API}/api/video-to-audio`,
          fileBlob,
          fileName,
          extraFields: { format: audioFormat, bitrate: audioBitrate },
          anim,
        });
        fileExt = audioFormat;
      } else if (action === 'gif_local') {
        anim.update(`uploading ke /api/video-to-gif (${durationSec}s @ ${gifFps}fps)...`);
        mediaUrl = await uploadVideoToProcessor({
          endpoint: `${ACTIVE_API}/api/video-to-gif`,
          fileBlob,
          fileName,
          extraFields: {
            start: Number(startSec),
            duration: Number(durationSec),
            fps: Number(gifFps),
            width: Number(gifWidth),
          },
          anim,
        });
        fileExt = 'gif';
      } else if (action === 'trim_local') {
        anim.update(`uploading ke /api/trim-video (start ${startSec}s, dur ${durationSec}s)...`);
        mediaUrl = await uploadVideoToProcessor({
          endpoint: `${ACTIVE_API}/api/trim-video`,
          fileBlob,
          fileName,
          extraFields: { start: Number(startSec), duration: Number(durationSec) },
          anim,
        });
      }
    } else if (action === 'yt_mp3') {
      const params = new URLSearchParams({ url: targetInput });
      mediaUrl = `${ACTIVE_API}/api/youtube/mp3?${params.toString()}`;
      fileExt = 'mp3';
    } else {
      const route = platform === 'auto' ? `${ACTIVE_API}/api/resolve` : `${ACTIVE_API}/api/${platform}`;
      const params = new URLSearchParams({ url: targetInput });
      const res = await fetch(`${route}?${params.toString()}`);

      const data = await res.json();
      if (!res.ok || data.status === false) {
        throw new Error(data.message || `endpoint ${route} bales ${res.status}`);
      }

      const options = extractMediaOptions(data);
      if (options.length === 0) {
        throw new Error(`url media gak ketemu di response: ${JSON.stringify(data).slice(0, 120)}`);
      }

      const title = data.result?.title;
      const author = data.result?.author?.username || data.result?.author?.name;
      if (title || author) {
        anim.stop(pc.green(`ketemu: ${title ? title.slice(0, 50) : 'media'} ${author ? pc.dim(`(@${author})`) : ''}\n`));
      } else {
        anim.stop(pc.green('metadata media berhasil ditarik!\n'));
      }

      let chosen = options[0];
      if (options.length > 1) {
        const selectedUrl = await rawSelect(
          'pilih item / kualitas yang mau diunduh:',
          options.map((opt, idx) => ({
            value: opt.url,
            label: opt.ext === 'png' ? `slide ${idx + 1} - ${opt.label}` : opt.label,
            hint: opt.quality === 'HD' ? 'bening rata kanan' : undefined,
          })),
          options[0].url
        );
        if (selectedUrl === '__esc__') {
          cleanShutdown(0, pc.dim('\n  unduhan dibatalkan bre.\n'));
          return;
        }
        chosen = options.find((o) => o.url === selectedUrl) || options[0];
        console.log('');
      }

      mediaUrl = chosen.url;
      fileExt = chosen.ext;

      anim = startAsciiSpinner('memproses media...');

      if (action === 'dl_patch' || action === 'dl_hdr') {
        anim.update('menarik video sumber dari cdn untuk dirender...');
        const srcRes = await fetch(mediaUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        });
        if (!srcRes.ok) throw new Error(`gagal tarik video sumber (${srcRes.status})`);

        const srcBuffer = Buffer.from(await srcRes.arrayBuffer());
        const srcBlob = new Blob([srcBuffer], { type: 'video/mp4' });

        if (action === 'dl_patch') {
          anim.update(`mengunggah ke /api/patch-video (${targetFps}fps)...`);
          mediaUrl = await uploadVideoToProcessor({
            endpoint: `${ACTIVE_API}/api/patch-video`,
            fileBlob: srcBlob,
            fileName: `source_${Date.now()}.mp4`,
            extraFields: { targetFps: Number(targetFps) },
            anim,
          });
        } else {
          anim.update(`mengunggah ke kromalab (${hdrMode})...`);
          mediaUrl = await uploadVideoToProcessor({
            endpoint: `${ACTIVE_API}/api/convert-hdr`,
            fileBlob: srcBlob,
            fileName: `source_${Date.now()}.mp4`,
            extraFields: { mode: hdrMode },
            anim,
          });
        }
        fileExt = 'mp4';
      }
    }

    // --- SIMPAN FILE KE LOKAL ---
    anim.update('ngunduh file hasil ke penyimpanan lokal...');
    const mediaRes = await fetch(mediaUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    if (!mediaRes.ok || !mediaRes.body) {
      throw new Error(`gagal narik stream file (${mediaRes.status})`);
    }

    const resMime = mediaRes.headers.get('content-type') || '';
    if (resMime.startsWith('image/gif')) fileExt = 'gif';
    else if (resMime.startsWith('image/')) fileExt = 'png';
    else if (resMime.includes('audio/mpeg')) fileExt = 'mp3';
    else if (resMime.includes('audio/mp4') || resMime.includes('audio/x-m4a')) fileExt = 'm4a';

    const tagMap = {
      dl_video: platform,
      dl_patch: `${platform}_${targetFps}fps`,
      dl_hdr: `${platform}_kromalab_${hdrMode}`,
      yt_mp3: 'youtube_mp3',
      patch_local: `patched_${targetFps}fps`,
      hdr_local: `kromalab_${hdrMode}`,
      compress_local: `compressed_${compressLevel}`,
      audio_local: `audio_${audioFormat}`,
      gif_local: 'gif',
      trim_local: 'trimmed',
    };
    const fileName = `kliptara_${tagMap[action] || 'media'}_${Date.now()}.${fileExt}`;
    const outPath = path.resolve(process.cwd(), fileName);

    const fileStream = fs.createWriteStream(outPath);
    await finished(Readable.fromWeb(mediaRes.body).pipe(fileStream));

    anim.stop(pc.green('kelar bre! file berhasil kesimpen.'));
    cleanShutdown(0, `  lokasi: ${pc.cyan(outPath)}\n`);
  } catch (err) {
    anim.stop(pc.red('waduh error pas proses bre.'));
    cleanShutdown(1, `  ${pc.dim(err.message)}\n`);
  }
}

main();