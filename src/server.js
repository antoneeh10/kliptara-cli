const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const multer = require('multer');
const scrapr = require('@coflyn/scrapr');
const ytdl = require('@distube/ytdl-core');
const ffmpeg = require('fluent-ffmpeg');
const axios = require('axios');

// ==========================================
// MULTIPLATFORM FFMPEG CONFIGURATION
// ==========================================

function detectFFmpeg() {
    if (process.env.FFMPEG_PATH) {
        if (!fs.existsSync(process.env.FFMPEG_PATH)) {
            throw new Error('FFMPEG_PATH tidak ditemukan!');
        }

        return process.env.FFMPEG_PATH;
    }

    const platform = os.platform();

    if (platform === 'win32') {
        const binary = require('ffmpeg-static');

        if (!binary || !fs.existsSync(binary)) {
            throw new Error('FFmpeg Windows binary tidak ditemukan!');
        }

        return binary;
    }

    const systemPaths = [
        '/data/data/com.termux/files/usr/bin/ffmpeg',
        '/usr/bin/ffmpeg',
        '/usr/local/bin/ffmpeg',
        '/opt/homebrew/bin/ffmpeg'
    ];

    const binary = systemPaths.find(p => fs.existsSync(p));

    if (!binary) {
        throw new Error(
            `FFmpeg tidak ditemukan pada platform ${platform}. Atur FFMPEG_PATH.`
        );
    }

    return binary;
}

const ffmpegPath = detectFFmpeg();

ffmpeg.setFfmpegPath(ffmpegPath);

console.log(`[FFmpeg] Platform: ${os.platform()}`);
console.log(`[FFmpeg] Binary: ${ffmpegPath}`);

// ==========================================
// SERVER CONFIGURATION
// ==========================================

const app = express();
const PORT = process.env.PORT || 3000;
const API_BASE = '/api';

const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '')
    .replace(/\/+$/, '');

app.set('trust proxy', 1);

const uploadsDir = path.join(__dirname, 'uploads');
const outputDir = path.join(__dirname, 'public', 'rendered');

fs.mkdirSync(uploadsDir, { recursive: true });
fs.mkdirSync(outputDir, { recursive: true });

// ==========================================
// AUTOMATIC STORAGE CLEANUP
// ==========================================

const RENDERED_PATTERN = /^(patched|hdr|compressed|audio|gif|trimmed)_.*\.(mp4|mp3|m4a|gif)$/i;

// rendered: 1 jam
const RENDERED_FILE_TTL =
    Number(process.env.RENDERED_FILE_TTL) || 60 * 60 * 1000;

// uploads: 30 menit
const UPLOAD_FILE_TTL =
    Number(process.env.UPLOAD_FILE_TTL) || 30 * 60 * 1000;

// pemeriksaan setiap 10 menit
const CLEANUP_INTERVAL = 10 * 60 * 1000;

// file yang sedang diproses
const activeUploads = new Set();

// jumlah koneksi download aktif per file
const activeDownloads = new Map();

let cleanupRunning = false;

function protectDownload(filename) {
    activeDownloads.set(
        filename,
        (activeDownloads.get(filename) || 0) + 1
    );
}

function releaseDownload(filename) {
    const count = activeDownloads.get(filename) || 0;

    if (count <= 1) {
        activeDownloads.delete(filename);
    } else {
        activeDownloads.set(filename, count - 1);
    }
}

async function cleanDirectory(directory, ttl, pattern, protectedFiles) {
    const files = await fs.promises.readdir(directory);
    const now = Date.now();

    let deleted = 0;

    for (const filename of files) {
        if (!pattern.test(filename)) continue;
        if (protectedFiles.has(filename)) continue;

        const filePath = path.join(directory, filename);

        try {
            const stats = await fs.promises.stat(filePath);

            if (!stats.isFile()) continue;

            if (now - stats.mtimeMs >= ttl) {
                await fs.promises.unlink(filePath);
                deleted++;

                console.log(`[Cleanup] Deleted: ${filename}`);
            }
        } catch (err) {
            if (err.code !== 'ENOENT') {
                console.error(
                    `[Cleanup Error] ${filename}:`,
                    err.message
                );
            }
        }
    }

    return deleted;
}

async function cleanupStorage() {
    if (cleanupRunning) return;

    cleanupRunning = true;

    try {
        // folder rendered (melindungi semua file hasil)
        const renderedProtected = new Set(activeDownloads.keys());

        const renderedDeleted = await cleanDirectory(
            outputDir,
            RENDERED_FILE_TTL,
            RENDERED_PATTERN,
            renderedProtected
        );

        // folder uploads
        const uploadsProtected = new Set(
            [...activeUploads].map(file => path.basename(file))
        );

        const uploadsDeleted = await cleanDirectory(
            uploadsDir,
            UPLOAD_FILE_TTL,
            /^video_.*$/i,
            uploadsProtected
        );

        if (renderedDeleted || uploadsDeleted) {
            console.log(
                `[Cleanup] Rendered: ${renderedDeleted}, Uploads: ${uploadsDeleted}`
            );
        }
    } catch (err) {
        console.error('[Cleanup Error]:', err.message);
    } finally {
        cleanupRunning = false;
    }
}

cleanupStorage();

const cleanupTimer = setInterval(
    cleanupStorage,
    CLEANUP_INTERVAL
);

cleanupTimer.unref();

// ==========================================
// CORS CONFIGURATION
// ==========================================

app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');

    res.setHeader(
        'Access-Control-Allow-Methods',
        'GET, POST, OPTIONS'
    );

    res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization'
    );

    if (req.method === 'OPTIONS') {
        return res.sendStatus(204);
    }

    next();
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// lindungi file yang sedang diunduh
app.use('/rendered', (req, res, next) => {
    const filename = path.basename(req.path);

    if (!RENDERED_PATTERN.test(filename)) {
        return next();
    }

    protectDownload(filename);

    let released = false;

    const release = () => {
        if (released) return;

        released = true;
        releaseDownload(filename);
    };

    res.on('finish', release);
    res.on('close', release);

    next();
}, express.static(outputDir));

// ==========================================
// MULTER CONFIGURATION
// ==========================================

const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, uploadsDir);
    },

    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname);
        cb(null, `video_${Date.now()}${ext}`);
    }
});

const upload = multer({
    storage,
    limits: {
        fileSize: 500 * 1024 * 1024
    }
});

// ==========================================
// YOUTUBE CONFIGURATION
// ==========================================

const YTDL_OPTIONS = {
    requestOptions: {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept-Language': 'en-US,en;q=0.9'
        }
    }
};

function normalizeYtUrl(url) {
    if (!url) return '';

    return url.replace(
        'music.youtube.com',
        'www.youtube.com'
    );
}

function sanitizeFilename(title) {
    return (title || 'Audio_YouTube')
        .replace(/[^a-zA-Z0-9\s]/g, '')
        .trim()
        .replace(/\s+/g, '_');
}

// ==========================================
// API STATUS
// ==========================================

app.get('/', (req, res) => {
    res.json({
        status: true,
        name: 'DownTik & Media Tools API',
        version: '1.4.0',
        message: 'API server is running.',
        platform: os.platform(),
        endpoints: [
            `${API_BASE}/tiktok`,
            `${API_BASE}/instagram`,
            `${API_BASE}/x`,
            `${API_BASE}/twitter`,
            `${API_BASE}/facebook`,
            `${API_BASE}/fb`,
            `${API_BASE}/threads`,
            `${API_BASE}/youtube`,
            `${API_BASE}/youtube/mp3`,
            `${API_BASE}/patch-video`,
            `${API_BASE}/convert-hdr`,
            `${API_BASE}/compress-video`,
            `${API_BASE}/video-to-audio`,
            `${API_BASE}/video-to-gif`,
            `${API_BASE}/trim-video`,
            `${API_BASE}/job/status/:jobId`,
            `${API_BASE}/patch-video/status/:jobId`,
            `${API_BASE}/resolve`
        ]
    });
});

app.get('/health', (req, res) => {
    res.json({
        status: true,
        uptime: process.uptime(),
        platform: os.platform()
    });
});

// ==========================================
// 1. TIKTOK API (MULTI-PROVIDER FALLBACK)
// ==========================================

app.get(`${API_BASE}/tiktok`, async (req, res) => {
    const { url } = req.query;

    if (!url) {
        return res.status(400).json({
            status: false,
            message: 'URL TikTok wajib diisi!'
        });
    }

    // urutan fallback (snaptik di-skip karena hd sering 403 forbidden)
    const providers = [
        { name: 'tiktokio', fn: scrapr.tiktok.tiktokio },
        { name: 'savetik', fn: scrapr.tiktok.savetik },
        { name: 'ssstik', fn: scrapr.tiktok.ssstik },
        { name: 'tikdownloader', fn: scrapr.tiktok.tikdownloader }
    ];

    let lastError = null;

    for (const provider of providers) {
        try {
            if (typeof provider.fn !== 'function') continue;

            const data = await provider.fn(url);

            if (data && data.status !== false && data.result) {
                return res.json({
                    ...data,
                    provider: provider.name
                });
            }
        } catch (err) {
            console.warn(`[TikTok Fallback] ${provider.name} gagal:`, err.message);
            lastError = err;
        }
    }

    return res.status(500).json({
        status: false,
        message: lastError?.message || 'Semua provider TikTok gagal mengambil video.'
    });
});

// ==========================================
// 2. INSTAGRAM API
// ==========================================

app.get(`${API_BASE}/instagram`, async (req, res) => {
    const { url } = req.query;

    if (!url) {
        return res.status(400).json({
            status: false,
            message: 'URL Instagram wajib diisi!'
        });
    }

    try {
        const data = await scrapr.instagram.indown(url);
        res.json(data);
    } catch (err) {
        res.status(500).json({
            status: false,
            message: err.message
        });
    }
});

// ==========================================
// 2B. X / TWITTER API
// ==========================================

app.get([`${API_BASE}/x`, `${API_BASE}/twitter`], async (req, res) => {
    const { url } = req.query;

    if (!url) {
        return res.status(400).json({
            status: false,
            message: 'URL X / Twitter wajib diisi!'
        });
    }

    try {
        let data = await scrapr.twitter.direct(url);

        if (!data || data.status === false) {
            data = await scrapr.twitter.tweeload(url);
        }

        return res.json(data);
    } catch (err) {
        try {
            const fallbackData = await scrapr.twitter.tweeload(url);
            return res.json(fallbackData);
        } catch (fallbackErr) {
            return res.status(500).json({
                status: false,
                message: fallbackErr.message || err.message
            });
        }
    }
});

// ==========================================
// 2C. FACEBOOK API
// ==========================================

app.get([`${API_BASE}/facebook`, `${API_BASE}/fb`], async (req, res) => {
    const { url } = req.query;

    if (!url) {
        return res.status(400).json({
            status: false,
            message: 'URL Facebook wajib diisi!'
        });
    }

    try {
        let data = await scrapr.facebook.snapsave(url);

        if (!data || data.status === false) {
            data = await scrapr.facebook.fdown(url);
        }

        return res.json(data);
    } catch (err) {
        try {
            const fallbackData = await scrapr.facebook.fdown(url);
            return res.json(fallbackData);
        } catch (fallbackErr) {
            return res.status(500).json({
                status: false,
                message: fallbackErr.message || err.message
            });
        }
    }
});

// ==========================================
// 2D. THREADS API
// ==========================================

app.get(`${API_BASE}/threads`, async (req, res) => {
    const { url } = req.query;

    if (!url) {
        return res.status(400).json({
            status: false,
            message: 'URL Threads wajib diisi!'
        });
    }

    try {
        const data = await scrapr.threads.threadster(url);
        return res.json(data);
    } catch (err) {
        return res.status(500).json({
            status: false,
            message: err.message
        });
    }
});

// ==========================================
// 3. YOUTUBE METADATA API
// ==========================================

app.get(`${API_BASE}/youtube`, async (req, res) => {
    let { url } = req.query;

    if (!url) {
        return res.status(400).json({
            status: false,
            message: 'URL YouTube wajib diisi!'
        });
    }

    url = normalizeYtUrl(url);

    try {
        const info = await ytdl.getInfo(url, YTDL_OPTIONS);
        const formats = info.formats || [];

        const downloadLinks = [];
        const seenQualities = new Set();

        formats.forEach(f => {
            if (
                f.qualityLabel &&
                !seenQualities.has(f.qualityLabel) &&
                f.url
            ) {
                seenQualities.add(f.qualityLabel);

                downloadLinks.push({
                    url: f.url,
                    quality: f.qualityLabel,
                    type: f.container || 'mp4'
                });
            }
        });

        downloadLinks.sort((a, b) =>
            (parseInt(b.quality) || 0) -
            (parseInt(a.quality) || 0)
        );

        return res.json({
            status: true,
            result: {
                title: info.videoDetails?.title || 'YouTube Video',
                thumbnail:
                    info.videoDetails?.thumbnails?.pop()?.url || '',
                downloads: downloadLinks
            }
        });
    } catch (err) {
        console.error('YTDL Metadata Warning:', err.message);

        try {
            const data = await scrapr.youtube.ytmp3(url);
            return res.json(data);
        } catch (scraprErr) {
            return res.status(500).json({
                status: false,
                message: 'Gagal mengekstrak metadata YouTube'
            });
        }
    }
});

// ==========================================
// 4. YOUTUBE MP3 CONVERTER
// ==========================================

app.get(`${API_BASE}/youtube/mp3`, async (req, res) => {
    let { url } = req.query;

    if (!url) {
        return res.status(400).send(
            'URL YouTube diperlukan'
        );
    }

    url = normalizeYtUrl(url);

    try {
        const info = await ytdl.getInfo(url, YTDL_OPTIONS);

        const cleanTitle = sanitizeFilename(
            info.videoDetails?.title
        );

        res.setHeader('Content-Type', 'audio/mpeg');

        res.setHeader(
            'Content-Disposition',
            `attachment; filename="${cleanTitle}.mp3"`
        );

        const audioStream = ytdl(url, {
            quality: 'highestaudio',
            filter: 'audioonly',
            ...YTDL_OPTIONS
        });

        const ffmpegProc = ffmpeg(audioStream)
            .audioBitrate(320)
            .toFormat('mp3')
            .on('error', async (err) => {
                console.error(
                    'FFmpeg Stream Error:',
                    err.message
                );

                if (!res.headersSent) {
                    await fallbackScraprMp3(url, res);
                }
            });

        return ffmpegProc.pipe(res, { end: true });
    } catch (err) {
        console.error(
            'YTDL Direct Stream Gagal:',
            err.message
        );

        return await fallbackScraprMp3(url, res);
    }
});

// ==========================================
// MP3 FALLBACK ENGINE
// ==========================================

async function fallbackScraprMp3(url, res) {
    try {
        const data = await scrapr.youtube.ytmp3(url);

        if (data.status && data.result) {
            const rawTitle =
                data.result.title || 'Audio_YouTube';

            const cleanTitle = sanitizeFilename(rawTitle);

            const audioObj =
                data.result.downloads?.find(d =>
                    d.type === 'audio' ||
                    d.quality?.includes('mp3')
                ) ||
                data.result.downloads?.[0];

            if (audioObj?.url) {
                const response = await axios({
                    method: 'get',
                    url: audioObj.url,
                    responseType: 'stream'
                });

                if (!res.headersSent) {
                    res.setHeader(
                        'Content-Type',
                        'audio/mpeg'
                    );

                    res.setHeader(
                        'Content-Disposition',
                        `attachment; filename="${cleanTitle}.mp3"`
                    );
                }

                return response.data.pipe(res);
            }
        }

        if (!res.headersSent) {
            res.status(500).send(
                'Gagal mengunduh MP3 dari semua provider'
            );
        }
    } catch (err) {
        console.error('MP3 Fallback Error:', err.message);

        if (!res.headersSent) {
            res.status(500).send(
                'Error sistem saat konversi MP3'
            );
        }
    }
}

// ==========================================
// SHARED ASYNC JOB QUEUE
// ==========================================

const renderJobs = new Map();

// bersihkan riwayat job lama tiap 30 menit biar RAM aman
const jobCleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, job] of renderJobs.entries()) {
        if (now - job.createdAt > 60 * 60 * 1000) {
            renderJobs.delete(id);
        }
    }
}, 30 * 60 * 1000);

jobCleanupTimer.unref();

// ==========================================
// 5A. VIDEO HD PATCHER (/api/patch-video)
// ==========================================

app.post(
    `${API_BASE}/patch-video`,
    upload.single('videoFile'),
    (req, res) => {
        if (!req.file) {
            return res.status(400).json({
                status: false,
                message: 'Mana file videonya bre?'
            });
        }

        const inputPath = req.file.path;
        activeUploads.add(inputPath);

        const targetFps = parseInt(req.body.targetFps);

        if (![60, 120].includes(targetFps)) {
            activeUploads.delete(inputPath);
            fs.unlink(inputPath, () => {});

            return res.status(400).json({
                status: false,
                message: 'FPS harus 60 atau 120!'
            });
        }

        const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const outputFileName = `patched_${targetFps}fps_${Date.now()}.mp4`;
        const outputPath = path.join(outputDir, outputFileName);
        const baseUrl = PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;

        renderJobs.set(jobId, {
            type: 'patch-video',
            status: 'processing',
            progress: 0,
            createdAt: Date.now()
        });

        console.log(`[Patching Video] Job ${jobId} -> 1080p @ ${targetFps} FPS`);

        ffmpeg(inputPath)
            .videoFilters([
                'scale=1080:-2:flags=bilinear',
                `fps=${targetFps}`,
                'format=yuv420p'
            ])
            .videoBitrate('6000k')
            .audioCodec('aac')
            .videoCodec('libx264')
            .outputOptions([
                '-preset', 'ultrafast',
                '-threads', '3',
                '-tune', 'fastdecode',
                '-movflags', '+faststart'
            ])
            .on('progress', (progress) => {
                const job = renderJobs.get(jobId);
                if (job && progress.percent) {
                    job.progress = Math.min(99, Math.round(progress.percent));
                }
            })
            .on('error', (err) => {
                console.error(`FFmpeg Patch Error [${jobId}]:`, err.message);
                activeUploads.delete(inputPath);
                fs.unlink(inputPath, () => {});
                fs.unlink(outputPath, () => {});

                renderJobs.set(jobId, {
                    type: 'patch-video',
                    status: 'error',
                    message: 'Gagal nge-patch video: ' + err.message,
                    createdAt: Date.now()
                });
            })
            .on('end', () => {
                console.log(`[Patching Selesai] Job ${jobId} berhasil di-render!`);
                activeUploads.delete(inputPath);
                fs.unlink(inputPath, () => {});

                renderJobs.set(jobId, {
                    type: 'patch-video',
                    status: 'done',
                    progress: 100,
                    result: {
                        downloadUrl: `${baseUrl}/rendered/${outputFileName}`,
                        fileName: outputFileName
                    },
                    createdAt: Date.now()
                });
            })
            .save(outputPath);

        return res.status(202).json({
            status: true,
            message: 'Video sedang diproses di background...',
            jobId,
            statusUrl: `${baseUrl}${API_BASE}/job/status/${jobId}`
        });
    }
);

// ==========================================
// 5B. HDR <-> SDR CONVERTER (/api/convert-hdr)
// ==========================================

app.post(
    `${API_BASE}/convert-hdr`,
    upload.single('videoFile'),
    (req, res) => {
        if (!req.file) {
            return res.status(400).json({
                status: false,
                message: 'Pilih file video terlebih dahulu!'
            });
        }

        const inputPath = req.file.path;
        activeUploads.add(inputPath);

        const mode = (req.body.mode || '').toLowerCase();
        const validModes = ['hdr-to-sdr', 'sdr-to-hdr'];

        if (!validModes.includes(mode)) {
            activeUploads.delete(inputPath);
            fs.unlink(inputPath, () => {});

            return res.status(400).json({
                status: false,
                message: 'Parameter mode wajib hdr-to-sdr atau sdr-to-hdr!'
            });
        }

        const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const outputFileName = `hdr_${mode}_${Date.now()}.mp4`;
        const outputPath = path.join(outputDir, outputFileName);
        const baseUrl = PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;

        renderJobs.set(jobId, {
            type: 'convert-hdr',
            mode,
            status: 'processing',
            progress: 0,
            createdAt: Date.now()
        });

        console.log(`[Convert HDR] Job ${jobId} -> Mode: ${mode}`);

        let command = ffmpeg(inputPath).audioCodec('aac');

        if (mode === 'hdr-to-sdr') {
            command = command
                .videoCodec('libx264')
                .videoFilters([
                    'colorspace=all=bt709:iall=bt2020:fast=1',
                    'format=yuv420p'
                ])
                .videoBitrate('8000k')
                .outputOptions([
                    '-preset', 'ultrafast',
                    '-threads', '3',
                    '-pix_fmt', 'yuv420p',
                    '-colorspace', 'bt709',
                    '-color_primaries', 'bt709',
                    '-color_trc', 'bt709',
                    '-movflags', '+faststart'
                ]);
        } else {
            const masterDisplay = 'G(15000,30000)B(7500,3000)R(32000,16500)WP(15635,16450)L(10000000,1)';
            const maxCll = '1000,400';

            const x265HdrParams = [
                'log-level=error',
                'hdr-opt=1',
                'repeat-headers=1',
                'colorprim=bt709',
                'transfer=smpte2084',
                'colormatrix=bt709',
                `master-display=${masterDisplay}`,
                `max-cll=${maxCll}`
            ].join(':');

            const hevcMetaBsf = [
                'colour_primaries=1',
                'transfer_characteristics=16',
                'matrix_coefficients=1',
                'chroma_sample_loc_type=2'
            ].join(':');

            command = command
                .videoCodec('libx265')
                .videoFilters([
                    'curves=master=0/0 0.25/0.24 0.5/0.51 0.75/0.81 1/0.92',
                    'eq=saturation=0.93:contrast=1.02',
                    'format=yuv420p10le'
                ])
                .videoBitrate('10000k')
                .outputOptions([
                    '-preset', 'ultrafast',
                    '-threads', '3',
                    '-x265-params', x265HdrParams,
                    '-bsf:v', `hevc_metadata=${hevcMetaBsf}`,
                    '-tag:v', 'hvc1',
                    '-pix_fmt', 'yuv420p10le',
                    '-colorspace', 'bt709',
                    '-color_primaries', 'bt709',
                    '-color_trc', 'smpte2084',
                    '-movflags', '+faststart'
                ]);
        }

        command
            .on('start', (cmdLine) => {
                console.log(`[FFmpeg Cmd] ${cmdLine}`);
            })
            .on('progress', (progress) => {
                const job = renderJobs.get(jobId);
                if (job && progress.percent) {
                    job.progress = Math.min(99, Math.round(progress.percent));
                }
            })
            .on('error', (err, stdout, stderr) => {
                console.error(`FFmpeg HDR Error [${jobId}]:`, err.message);
                if (stderr) {
                    console.error(`[FFmpeg Stderr]:\n${stderr.slice(-600)}`);
                }

                activeUploads.delete(inputPath);
                fs.unlink(inputPath, () => {});
                fs.unlink(outputPath, () => {});

                renderJobs.set(jobId, {
                    type: 'convert-hdr',
                    mode,
                    status: 'error',
                    message: 'Gagal mengonversi HDR/SDR: ' + err.message,
                    createdAt: Date.now()
                });
            })
            .on('end', () => {
                console.log(`[Convert HDR Selesai] Job ${jobId} (${mode}) berhasil!`);
                activeUploads.delete(inputPath);
                fs.unlink(inputPath, () => {});

                renderJobs.set(jobId, {
                    type: 'convert-hdr',
                    mode,
                    status: 'done',
                    progress: 100,
                    result: {
                        downloadUrl: `${baseUrl}/rendered/${outputFileName}`,
                        fileName: outputFileName,
                        mode
                    },
                    createdAt: Date.now()
                });
            })
            .save(outputPath);

        return res.status(202).json({
            status: true,
            message: 'Konversi HDR/SDR sedang diproses...',
            jobId,
            mode,
            statusUrl: `${baseUrl}${API_BASE}/job/status/${jobId}`
        });
    }
);

// ==========================================
// 5C. VIDEO COMPRESSOR (/api/compress-video)
// ==========================================

app.post(
    `${API_BASE}/compress-video`,
    upload.single('videoFile'),
    (req, res) => {
        if (!req.file) {
            return res.status(400).json({
                status: false,
                message: 'Pilih file video yang mau dikompres!'
            });
        }

        const inputPath = req.file.path;
        activeUploads.add(inputPath);

        const level = (req.body.level || 'medium').toLowerCase();
        const crfMap = { low: 24, medium: 28, high: 32 };
        const crf = crfMap[level] || 28;
        const maxWidth = level === 'high' ? 720 : (level === 'medium' ? 1080 : 1280);

        const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const outputFileName = `compressed_${level}_${Date.now()}.mp4`;
        const outputPath = path.join(outputDir, outputFileName);
        const baseUrl = PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;

        renderJobs.set(jobId, {
            type: 'compress-video',
            mode: level,
            status: 'processing',
            progress: 0,
            createdAt: Date.now()
        });

        console.log(`[Compress Video] Job ${jobId} -> Level: ${level} (CRF ${crf})`);

        ffmpeg(inputPath)
            .videoCodec('libx264')
            .audioCodec('aac')
            .audioBitrate('128k')
            .videoFilters([
                `scale='min(${maxWidth},iw)':-2`,
                'format=yuv420p'
            ])
            .outputOptions([
                '-crf', String(crf),
                '-preset', 'ultrafast',
                '-threads', '3',
                '-movflags', '+faststart'
            ])
            .on('progress', (progress) => {
                const job = renderJobs.get(jobId);
                if (job && progress.percent) {
                    job.progress = Math.min(99, Math.round(progress.percent));
                }
            })
            .on('error', (err) => {
                console.error(`FFmpeg Compress Error [${jobId}]:`, err.message);
                activeUploads.delete(inputPath);
                fs.unlink(inputPath, () => {});
                fs.unlink(outputPath, () => {});

                renderJobs.set(jobId, {
                    type: 'compress-video',
                    mode: level,
                    status: 'error',
                    message: 'Gagal mengompres video: ' + err.message,
                    createdAt: Date.now()
                });
            })
            .on('end', () => {
                console.log(`[Compress Selesai] Job ${jobId} berhasil!`);
                activeUploads.delete(inputPath);
                fs.unlink(inputPath, () => {});

                renderJobs.set(jobId, {
                    type: 'compress-video',
                    mode: level,
                    status: 'done',
                    progress: 100,
                    result: {
                        downloadUrl: `${baseUrl}/rendered/${outputFileName}`,
                        fileName: outputFileName,
                        level
                    },
                    createdAt: Date.now()
                });
            })
            .save(outputPath);

        return res.status(202).json({
            status: true,
            message: 'Video sedang dikompres di background...',
            jobId,
            level,
            statusUrl: `${baseUrl}${API_BASE}/job/status/${jobId}`
        });
    }
);

// ==========================================
// 5D. VIDEO TO AUDIO (/api/video-to-audio)
// ==========================================

app.post(
    `${API_BASE}/video-to-audio`,
    upload.single('videoFile'),
    (req, res) => {
        if (!req.file) {
            return res.status(400).json({
                status: false,
                message: 'Pilih file video yang mau diekstrak audionya!'
            });
        }

        const inputPath = req.file.path;
        activeUploads.add(inputPath);

        const format = (req.body.format || 'mp3').toLowerCase() === 'm4a' ? 'm4a' : 'mp3';
        const allowedBitrates = ['128k', '192k', '320k'];
        const bitrate = allowedBitrates.includes(req.body.bitrate) ? req.body.bitrate : '192k';

        const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const outputFileName = `audio_${Date.now()}.${format}`;
        const outputPath = path.join(outputDir, outputFileName);
        const baseUrl = PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;

        renderJobs.set(jobId, {
            type: 'video-to-audio',
            mode: format,
            status: 'processing',
            progress: 0,
            createdAt: Date.now()
        });

        console.log(`[Video to Audio] Job ${jobId} -> ${format.toUpperCase()} @ ${bitrate}`);

        ffmpeg(inputPath)
            .noVideo()
            .audioBitrate(bitrate)
            .audioCodec(format === 'm4a' ? 'aac' : 'libmp3lame')
            .toFormat(format === 'm4a' ? 'ipod' : 'mp3')
            .on('progress', (progress) => {
                const job = renderJobs.get(jobId);
                if (job && progress.percent) {
                    job.progress = Math.min(99, Math.round(progress.percent));
                }
            })
            .on('error', (err) => {
                console.error(`FFmpeg Audio Error [${jobId}]:`, err.message);
                activeUploads.delete(inputPath);
                fs.unlink(inputPath, () => {});
                fs.unlink(outputPath, () => {});

                renderJobs.set(jobId, {
                    type: 'video-to-audio',
                    mode: format,
                    status: 'error',
                    message: 'Gagal mengekstrak audio: ' + err.message,
                    createdAt: Date.now()
                });
            })
            .on('end', () => {
                console.log(`[Video to Audio Selesai] Job ${jobId} berhasil!`);
                activeUploads.delete(inputPath);
                fs.unlink(inputPath, () => {});

                renderJobs.set(jobId, {
                    type: 'video-to-audio',
                    mode: format,
                    status: 'done',
                    progress: 100,
                    result: {
                        downloadUrl: `${baseUrl}/rendered/${outputFileName}`,
                        fileName: outputFileName,
                        format,
                        bitrate
                    },
                    createdAt: Date.now()
                });
            })
            .save(outputPath);

        return res.status(202).json({
            status: true,
            message: 'Audio sedang diekstrak di background...',
            jobId,
            format,
            statusUrl: `${baseUrl}${API_BASE}/job/status/${jobId}`
        });
    }
);

// ==========================================
// 5E. VIDEO TO GIF (/api/video-to-gif)
// ==========================================

app.post(
    `${API_BASE}/video-to-gif`,
    upload.single('videoFile'),
    (req, res) => {
        if (!req.file) {
            return res.status(400).json({
                status: false,
                message: 'Pilih file video yang mau dijadikan GIF!'
            });
        }

        const inputPath = req.file.path;
        activeUploads.add(inputPath);

        const start = Math.max(0, parseFloat(req.body.start) || 0);
        const duration = Math.min(15, Math.max(1, parseFloat(req.body.duration) || 5));
        const fps = Math.min(24, Math.max(5, parseInt(req.body.fps) || 12));
        const width = Math.min(720, Math.max(240, parseInt(req.body.width) || 480));

        const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const outputFileName = `gif_${Date.now()}.gif`;
        const outputPath = path.join(outputDir, outputFileName);
        const baseUrl = PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;

        renderJobs.set(jobId, {
            type: 'video-to-gif',
            status: 'processing',
            progress: 0,
            createdAt: Date.now()
        });

        console.log(`[Video to GIF] Job ${jobId} -> start ${start}s, dur ${duration}s, ${fps}fps, ${width}px`);

        ffmpeg(inputPath)
            .setStartTime(start)
            .setDuration(duration)
            .complexFilter([
                `fps=${fps},scale=${width}:-1:flags=lanczos,split[s0][s1]`,
                '[s0]palettegen=max_colors=128[p]',
                '[s1][p]paletteuse=dither=bayer'
            ])
            .outputOptions(['-loop', '0'])
            .on('progress', (progress) => {
                const job = renderJobs.get(jobId);
                if (job && progress.percent) {
                    job.progress = Math.min(99, Math.round(progress.percent));
                }
            })
            .on('error', (err) => {
                console.error(`FFmpeg GIF Error [${jobId}]:`, err.message);
                activeUploads.delete(inputPath);
                fs.unlink(inputPath, () => {});
                fs.unlink(outputPath, () => {});

                renderJobs.set(jobId, {
                    type: 'video-to-gif',
                    status: 'error',
                    message: 'Gagal membuat GIF: ' + err.message,
                    createdAt: Date.now()
                });
            })
            .on('end', () => {
                console.log(`[Video to GIF Selesai] Job ${jobId} berhasil!`);
                activeUploads.delete(inputPath);
                fs.unlink(inputPath, () => {});

                renderJobs.set(jobId, {
                    type: 'video-to-gif',
                    status: 'done',
                    progress: 100,
                    result: {
                        downloadUrl: `${baseUrl}/rendered/${outputFileName}`,
                        fileName: outputFileName
                    },
                    createdAt: Date.now()
                });
            })
            .save(outputPath);

        return res.status(202).json({
            status: true,
            message: 'GIF sedang dirender di background...',
            jobId,
            statusUrl: `${baseUrl}${API_BASE}/job/status/${jobId}`
        });
    }
);

// ==========================================
// 5F. VIDEO TRIMMER (/api/trim-video)
// ==========================================

app.post(
    `${API_BASE}/trim-video`,
    upload.single('videoFile'),
    (req, res) => {
        if (!req.file) {
            return res.status(400).json({
                status: false,
                message: 'Pilih file video yang mau dipotong!'
            });
        }

        const inputPath = req.file.path;
        activeUploads.add(inputPath);

        const start = Math.max(0, parseFloat(req.body.start) || 0);
        const duration = parseFloat(req.body.duration);

        if (!duration || duration <= 0) {
            activeUploads.delete(inputPath);
            fs.unlink(inputPath, () => {});

            return res.status(400).json({
                status: false,
                message: 'Parameter duration (detik) wajib lebih dari 0!'
            });
        }

        const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const outputFileName = `trimmed_${Date.now()}.mp4`;
        const outputPath = path.join(outputDir, outputFileName);
        const baseUrl = PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;

        renderJobs.set(jobId, {
            type: 'trim-video',
            status: 'processing',
            progress: 0,
            createdAt: Date.now()
        });

        console.log(`[Trim Video] Job ${jobId} -> start ${start}s, dur ${duration}s`);

        ffmpeg(inputPath)
            .setStartTime(start)
            .setDuration(duration)
            .outputOptions([
                '-c', 'copy',
                '-movflags', '+faststart'
            ])
            .on('progress', (progress) => {
                const job = renderJobs.get(jobId);
                if (job && progress.percent) {
                    job.progress = Math.min(99, Math.round(progress.percent));
                }
            })
            .on('error', (err) => {
                console.error(`FFmpeg Trim Error [${jobId}]:`, err.message);
                activeUploads.delete(inputPath);
                fs.unlink(inputPath, () => {});
                fs.unlink(outputPath, () => {});

                renderJobs.set(jobId, {
                    type: 'trim-video',
                    status: 'error',
                    message: 'Gagal memotong video: ' + err.message,
                    createdAt: Date.now()
                });
            })
            .on('end', () => {
                console.log(`[Trim Video Selesai] Job ${jobId} berhasil!`);
                activeUploads.delete(inputPath);
                fs.unlink(inputPath, () => {});

                renderJobs.set(jobId, {
                    type: 'trim-video',
                    status: 'done',
                    progress: 100,
                    result: {
                        downloadUrl: `${baseUrl}/rendered/${outputFileName}`,
                        fileName: outputFileName
                    },
                    createdAt: Date.now()
                });
            })
            .save(outputPath);

        return res.status(202).json({
            status: true,
            message: 'Video sedang dipotong di background...',
            jobId,
            statusUrl: `${baseUrl}${API_BASE}/job/status/${jobId}`
        });
    }
);

// ==========================================
// 5G. UNIFIED JOB STATUS ENDPOINT
// ==========================================

function handleJobStatus(req, res) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

    const job = renderJobs.get(req.params.jobId);

    if (!job) {
        return res.status(404).json({
            status: false,
            message: 'Job tidak ditemukan atau sudah kedaluwarsa'
        });
    }

    return res.json({
        status: true,
        type: job.type || 'patch-video',
        mode: job.mode || null,
        jobStatus: job.status,
        progress: job.progress || 0,
        message: job.message || null,
        result: job.result || null
    });
}

app.get(`${API_BASE}/job/status/:jobId`, handleJobStatus);
app.get(`${API_BASE}/patch-video/status/:jobId`, handleJobStatus);

// ==========================================
// 6. LINK RESOLVER
// ==========================================

app.get(`${API_BASE}/resolve`, async (req, res) => {
    const { url } = req.query;

    if (!url) {
        return res.status(400).json({
            status: false,
            message: 'URL wajib diisi!'
        });
    }

    try {
        let data;

        if (url.includes('mediafire.com')) {
            data = await scrapr.resolver.mediafire(url);
        } else if (url.includes('pixeldrain.com')) {
            data = await scrapr.resolver.pixeldrain(url);
        } else if (
            url.includes('sfile.mobi') ||
            url.includes('sfile.co')
        ) {
            data = await scrapr.resolver.sfile(url);
        } else {
            data = await scrapr.resolver.unshorten(url);
        }

        res.json(data);
    } catch (err) {
        res.status(500).json({
            status: false,
            message: err.message
        });
    }
});

// ==========================================
// 404 HANDLER
// ==========================================

app.use((req, res) => {
    res.status(404).json({
        status: false,
        message: 'Endpoint tidak ditemukan',
        path: req.originalUrl
    });
});

// ==========================================
// GLOBAL ERROR HANDLER
// ==========================================

app.use((err, req, res, next) => {
    console.error('Server Error:', err.message);

    if (res.headersSent) {
        return next(err);
    }

    res.status(err.status || 500).json({
        status: false,
        message: err.message || 'Internal Server Error'
    });
});

// ==========================================
// START SERVER
// ==========================================

app.listen(PORT, () => {
    console.log('================================');
    console.log(' DownTik & Media Tools API');
    console.log('================================');
    console.log(` PLATFORM : ${os.platform()}`);
    console.log(` FFMPEG   : ${ffmpegPath}`);
    console.log(` PORT     : ${PORT}`);
    console.log(` API      : http://localhost:${PORT}/api`);
    console.log(` STATUS   : http://localhost:${PORT}/`);
    console.log('--------------------------------');
    console.log(' STORAGE CLEANUP');
    console.log(` RENDERED : ${RENDERED_FILE_TTL / 60000} minutes`);
    console.log(` UPLOADS  : ${UPLOAD_FILE_TTL / 60000} minutes`);
    console.log(` INTERVAL : ${CLEANUP_INTERVAL / 60000} minutes`);
    console.log(' MODE     : API ONLY');
    console.log('================================');
});