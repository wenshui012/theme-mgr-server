// Theme Manager server storage plugin for SillyTavern.
// Stores metadata and externalizes user-supplied images out of browser storage.

'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const info = {
    id: 'theme-manager',
    name: 'Theme Manager Storage',
    description: 'Server-side persistence backend for the Theme Manager extension.',
};

const DATA_DIR = path.join(__dirname, 'data');
const IMAGES_DIR = path.join(DATA_DIR, 'images');
const DATA_FILE = path.join(DATA_DIR, 'theme-manager.json');
const IMAGE_URL_PREFIX = '/api/plugins/theme-manager/images/';

const DATA_URL_RE = /^data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/;
const SAFE_IMAGE_NAME_RE = /^[a-f0-9]{40}\.[a-z0-9]+$/i;
const ALLOWED_EXTENSIONS = new Set(['jpg', 'png', 'webp', 'gif', 'bmp']);
const IMAGE_KEYS = new Set(['imageData', 'thumbData', 'previewData', 'fabImage']);

function ensureDirsSync() {
    fs.mkdirSync(IMAGES_DIR, { recursive: true });
}

function extFromMime(mime) {
    const m = String(mime || '').toLowerCase();
    if (m === 'jpeg' || m === 'jpg' || m === 'pjpeg') return 'jpg';
    if (m === 'png') return 'png';
    if (m === 'webp') return 'webp';
    if (m === 'gif') return 'gif';
    if (m === 'bmp') return 'bmp';
    return null;
}

function isValidImageName(name) {
    if (!SAFE_IMAGE_NAME_RE.test(name)) return false;
    const ext = name.split('.').pop().toLowerCase();
    return ALLOWED_EXTENSIONS.has(ext);
}

async function writeJsonAtomic(filePath, data) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = filePath + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await fsp.rename(tmp, filePath);
}

async function readDataFile() {
    try {
        const text = await fsp.readFile(DATA_FILE, 'utf8');
        return JSON.parse(text);
    } catch (err) {
        if (err && err.code === 'ENOENT') return null;
        throw err;
    }
}

async function storeBase64Image(dataUrl) {
    const m = DATA_URL_RE.exec(dataUrl);
    if (!m) return null;

    const ext = extFromMime(m[1]);
    if (!ext) return null;

    const raw = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
    const hash = crypto.createHash('sha1').update(raw).digest('hex');
    const name = hash + '.' + ext;
    const filePath = path.join(IMAGES_DIR, name);

    try {
        await fsp.access(filePath);
    } catch {
        await fsp.writeFile(filePath, raw);
    }

    return { name, url: IMAGE_URL_PREFIX + name };
}

async function imageToDataUrl(name) {
    if (!isValidImageName(name)) return null;
    const filePath = path.join(IMAGES_DIR, name);
    if (!filePath.startsWith(IMAGES_DIR + path.sep) && filePath !== path.join(IMAGES_DIR, name)) return null;

    try {
        const buf = await fsp.readFile(filePath);
        const ext = name.split('.').pop().toLowerCase();
        const mimeMap = { jpg: 'jpeg', png: 'png', webp: 'webp', gif: 'gif', bmp: 'bmp' };
        const mime = mimeMap[ext] || 'jpeg';
        return 'data:image/' + mime + ';base64,' + buf.toString('base64');
    } catch {
        return null;
    }
}

async function externalizeImages(value, keyHint = '') {
    if (!value || typeof value !== 'object') return;

    if (Array.isArray(value)) {
        for (const item of value) {
            await externalizeImages(item);
        }
        return;
    }

    for (const key of Object.keys(value)) {
        const item = value[key];
        if (typeof item === 'string' && IMAGE_KEYS.has(key)) {
            if (item.startsWith('data:image/')) {
                const stored = await storeBase64Image(item);
                if (stored && stored.url) value[key] = stored.url;
            }
            continue;
        }
        if (item && typeof item === 'object') {
            await externalizeImages(item, key);
        }
    }
}

function collectReferencedImages(value, refs) {
    if (!value || typeof value !== 'object') return;

    if (Array.isArray(value)) {
        value.forEach(item => collectReferencedImages(item, refs));
        return;
    }

    for (const key of Object.keys(value)) {
        const item = value[key];
        if (typeof item === 'string' && IMAGE_KEYS.has(key) && item.startsWith(IMAGE_URL_PREFIX)) {
            const name = path.basename(item);
            if (isValidImageName(name)) refs.add(name);
            continue;
        }
        if (item && typeof item === 'object') collectReferencedImages(item, refs);
    }
}

async function gcImages(dryRun) {
    const data = await readDataFile();
    const refs = new Set();
    collectReferencedImages(data, refs);

    let files = [];
    try {
        files = await fsp.readdir(IMAGES_DIR);
    } catch (err) {
        if (err && err.code === 'ENOENT') return { kept: 0, removed: 0, files: [] };
        throw err;
    }

    const removable = files.filter(f => isValidImageName(f) && !refs.has(f));
    if (!dryRun) {
        for (const file of removable) {
            try { await fsp.unlink(path.join(IMAGES_DIR, file)); } catch { /* ignore */ }
        }
    }

    return { kept: refs.size, removed: removable.length, files: removable };
}

async function init(router) {
    router.use(express.json({ limit: '64mb' }));

    router.get('/status', (_req, res) => {
        res.json({ ok: true, version: 1, name: info.name });
    });

    router.get('/data', async (_req, res) => {
        try {
            const data = await readDataFile();
            res.json({ ok: true, data: data || null });
        } catch (err) {
            console.error('[theme-manager] GET /data failed:', err.message);
            res.status(500).json({ ok: false, error: 'Failed to read data' });
        }
    });

    router.put('/data', async (req, res) => {
        try {
            const body = req.body;
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
                return res.status(400).json({ ok: false, error: 'Body must be a JSON object' });
            }
            await externalizeImages(body);
            await writeJsonAtomic(DATA_FILE, body);
            res.json({ ok: true, data: body });
        } catch (err) {
            console.error('[theme-manager] PUT /data failed:', err.message);
            res.status(500).json({ ok: false, error: 'Failed to write data' });
        }
    });

    router.post('/images', async (req, res) => {
        try {
            const { dataUrl } = req.body || {};
            if (typeof dataUrl !== 'string' || !dataUrl) {
                return res.status(400).json({ ok: false, error: 'Missing dataUrl field' });
            }
            const stored = await storeBase64Image(dataUrl);
            if (!stored) {
                return res.status(400).json({ ok: false, error: 'Invalid image format. Allowed: jpg/png/webp/gif/bmp' });
            }
            res.json({ ok: true, name: stored.name, url: stored.url });
        } catch (err) {
            console.error('[theme-manager] POST /images failed:', err.message);
            res.status(500).json({ ok: false, error: 'Failed to store image' });
        }
    });

    router.post('/images/batch-fetch', async (req, res) => {
        try {
            const { urls } = req.body || {};
            if (!Array.isArray(urls)) return res.status(400).json({ ok: false, error: 'urls must be an array' });

            const images = {};
            for (const url of urls) {
                if (typeof url !== 'string' || !url.startsWith(IMAGE_URL_PREFIX) || images[url]) continue;
                const name = path.basename(url);
                const dataUrl = await imageToDataUrl(name);
                if (dataUrl) images[url] = dataUrl;
            }
            res.json({ ok: true, images });
        } catch (err) {
            console.error('[theme-manager] POST /images/batch-fetch failed:', err.message);
            res.status(500).json({ ok: false, error: 'Failed to fetch images' });
        }
    });

    router.get('/images/:name', (req, res) => {
        const name = path.basename(req.params.name || '');
        if (!isValidImageName(name)) return res.status(400).json({ ok: false, error: 'Invalid image name' });

        const filePath = path.join(IMAGES_DIR, name);
        if (!filePath.startsWith(IMAGES_DIR + path.sep)) return res.status(403).json({ ok: false, error: 'Forbidden' });

        res.sendFile(filePath, err => {
            if (!err) return;
            if (err.code === 'ENOENT') res.status(404).json({ ok: false, error: 'Not found' });
            else { try { res.status(500).end(); } catch { /* noop */ } }
        });
    });

    router.post('/gc', async (req, res) => {
        try {
            const result = await gcImages(!!(req.body && req.body.dryRun));
            res.json({ ok: true, ...result });
        } catch (err) {
            console.error('[theme-manager] POST /gc failed:', err.message);
            res.status(500).json({ ok: false, error: 'Failed to gc images' });
        }
    });

    router.use((err, _req, res, _next) => {
        if (err.type === 'entity.too.large') {
            res.status(413).json({ ok: false, error: 'Data is too large. Export first or migrate in smaller batches.' });
        } else {
            console.error('[theme-manager] Unexpected error:', err.message);
            res.status(500).json({ ok: false, error: 'Internal server error' });
        }
    });

    ensureDirsSync();
    console.log('[theme-manager] Plugin loaded. Data dir: ' + DATA_DIR);
}

async function exit() {
    // No cleanup needed.
}

module.exports = { init, exit, info };
