// 基础更新检查：以已发布的 GitHub Release tag 为唯一版本源
const fs = require('fs');
const path = require('path');
const https = require('https');

const REPO = 'hcllmsx/videoqptool';
const RELEASE_URL = `https://github.com/${REPO}/releases/latest`;
const API_PATH = `/repos/${REPO}/releases/latest`;
const PROXIES = ['https://gh-proxy.com/', ''];
const TIMEOUT_MS = 6000;
const VERSION_RE = /^\d+(\.\d+)+$/;

function getLocalVersion() {
    try {
        return fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim();
    } catch (e) {
        return require('./package.json').version;
    }
}

function compareVersions(a, b) {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
        const x = pa[i] || 0;
        const y = pb[i] || 0;
        if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
}

function parseNotes(body) {
    if (typeof body !== 'string') return '';
    const before = body.split(/^---\s*$/m)[0];
    const lines = before.split(/\r?\n/);
    const out = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('### ') || trimmed.startsWith('- ')) {
            out.push(trimmed);
        }
    }
    return out.join('\n');
}

function fetchJson(prefix) {
    return new Promise((resolve, reject) => {
        const target = new URL(prefix + 'https://api.github.com' + API_PATH);
        const req = https.get(target, {
            headers: {
                'User-Agent': 'VideoQPTool',
                'Accept': 'application/vnd.github+json'
            }
        }, (res) => {
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error('HTTP ' + res.statusCode));
                return;
            }
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                data += chunk;
                if (data.length > 2 * 1024 * 1024) req.destroy(new Error('response too large'));
            });
            res.on('end', () => {
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    reject(e);
                }
            });
        });
        req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('timeout')));
        req.on('error', reject);
    });
}

// 代理镜像 → GitHub 官方源 → 显式返回失败；单次超时 6 秒
async function checkUpdate() {
    const localVersion = getLocalVersion();
    let lastError = null;
    for (const prefix of PROXIES) {
        try {
            const data = await fetchJson(prefix);
            const tag = data && typeof data.tag_name === 'string' ? data.tag_name : '';
            const remoteVersion = tag.replace(/^v/, '');
            if (!VERSION_RE.test(remoteVersion)) {
                lastError = new Error('invalid tag');
                continue;
            }
            return {
                ok: true,
                hasUpdate: compareVersions(remoteVersion, localVersion) > 0,
                localVersion,
                latestVersion: remoteVersion,
                notes: parseNotes(data.body),
                url: RELEASE_URL
            };
        } catch (err) {
            lastError = err;
        }
    }
    return { ok: false, error: -1, localVersion, message: lastError ? lastError.message : 'unavailable' };
}

module.exports = { checkUpdate, getLocalVersion, compareVersions, parseNotes, RELEASE_URL };
