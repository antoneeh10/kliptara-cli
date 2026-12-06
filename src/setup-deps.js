const fs = require('fs');
const os = require('os');
const pc = require('picocolors');

function checkLocalEnvironment() {
  const platform = os.platform();

  if (process.env.FFMPEG_PATH) {
    if (!fs.existsSync(process.env.FFMPEG_PATH)) {
      throw new Error(`FFMPEG_PATH gak ketemu di: ${process.env.FFMPEG_PATH}`);
    }
    return { ok: true, ffmpeg: process.env.FFMPEG_PATH };
  }

  if (platform === 'win32') {
    const binary = require('ffmpeg-static');
    if (!binary || !fs.existsSync(binary)) {
      throw new Error('ffmpeg-static binary gak ketemu, coba jalankan npm install ulang bre!');
    }
    return { ok: true, ffmpeg: binary };
  }

  const systemPaths = [
    '/data/data/com.termux/files/usr/bin/ffmpeg',
    '/usr/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/opt/homebrew/bin/ffmpeg'
  ];

  const found = systemPaths.find((p) => fs.existsSync(p));
  if (!found) {
    console.log(pc.yellow('\n  [!] ffmpeg belum keinstall di sistem linux/termux lu.'));
    console.log(pc.dim('      install dulu via: pkg install ffmpeg (termux) atau sudo apt install ffmpeg\n'));
    throw new Error('FFmpeg sistem tidak ditemukan.');
  }

  return { ok: true, ffmpeg: found };
}

module.exports = { checkLocalEnvironment };