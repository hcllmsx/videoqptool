const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execSync } = require('child_process');
const { v4: uuidv4 } = require('uuid');

const app = express();
const PORT = process.env.PORT || 13838;

// ── 运行环境识别 ──────────────────────────────────────
// IS_ELECTRON: 运行在 Electron 桌面壳中（Electron 主进程直接 require 本文件）
const IS_ELECTRON = !!(process.versions && process.versions.electron);

// ── 无窗口(GUI)模式适配 ──────────────────────────────
// 打包后的 exe 是 GUI 子系统程序（双击不出现黑色终端窗口）。
// 此时 stdout/stderr 没有有效句柄，直接写入可能抛出未捕获异常，
// 因此检测到无控制台时屏蔽控制台输出，关键错误改用系统 MessageBox 弹窗。
const IS_GUI_MODE = process.platform === 'win32' && !process.stdout.isTTY;
if (IS_GUI_MODE) {
    const noop = () => { };
    console.log = noop;
    console.error = noop;
    console.warn = noop;
    console.info = noop;
}

// Windows 下用系统 MessageBox 弹窗（无窗口模式提示关键错误用）
function showMessageBox(title, text) {
    if (process.platform !== 'win32') return;
    try {
        const safe = s => String(s).replace(/'/g, "''").replace(/\r?\n/g, ' ');
        const ps = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('${safe(text)}','${safe(title)}','OK','Information')`;
        execSync(`powershell -NoProfile -NonInteractive -WindowStyle Hidden -Command "${ps.replace(/"/g, '\\"')}"`, { stdio: 'ignore', timeout: 15000, windowsHide: true });
    } catch (e) { }
}

// ── 目录配置 ──────────────────────────────────────────
// 程序所在目录（Electron 打包后为 asar 内路径；ffmpeg 查找会依次走 resources/PATH）
const EXE_DIR = __dirname;
// 软件安装目录（Electron 打包后由主进程传入；开发/Node 模式即项目目录）
const INSTALL_DIR = process.env.VIDEOQPTOOL_INSTALL_DIR
    ? path.resolve(process.env.VIDEOQPTOOL_INSTALL_DIR)
    : EXE_DIR;

function isWritableDir(dir) {
    try {
        if (!dir) return false;
        fs.mkdirSync(dir, { recursive: true });
        const probe = path.join(dir, `.write-test-${process.pid}`);
        fs.writeFileSync(probe, '');
        fs.unlinkSync(probe);
        return true;
    } catch (e) {
        return false;
    }
}

// 数据目录：优先安装目录（便携模式）；若安装目录不可写
// （例如安装到了 Program Files），则回退到用户数据目录，避免写入失败。
function resolveWritableDir(installDir) {
    if (isWritableDir(installDir)) return installDir;
    const dataDir = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const dir = path.join(dataDir, 'VideoQPTool');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

// Electron 模式下数据目录由主进程通过环境变量指定（即 userData 或安装目录，一定可写）
const BASE_DIR = process.env.VIDEOQPTOOL_DATA_DIR
    ? path.resolve(process.env.VIDEOQPTOOL_DATA_DIR)
    : resolveWritableDir(INSTALL_DIR);
const UPLOADS_DIR = path.join(BASE_DIR, 'uploads');
const OUTPUT_DIR = path.join(BASE_DIR, 'output');

[UPLOADS_DIR, OUTPUT_DIR].forEach(dir => {
    try {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    } catch (e) { /* 单个目录失败不阻塞启动 */ }
});

// 确保目录存在且可写（用于用户自定义目录校验）
function ensureWritableDir(dir) {
    if (!dir || !path.isAbsolute(dir)) return false;
    try {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        if (!fs.statSync(dir).isDirectory()) return false;
        const probe = path.join(dir, `.write-test-${process.pid}`);
        fs.writeFileSync(probe, '');
        fs.unlinkSync(probe);
        return true;
    } catch (e) {
        return false;
    }
}

// ── 用户目录配置（队列目录 / 输出目录）────────────────
// 两者均为空时为默认模式：不复制视频文件，转换结果在源文件所在目录旁边生成
const CONFIG_FILE = path.join(BASE_DIR, 'config.json');
const VIDEO_EXTS = ['.mp4', '.mkv', '.avi', '.mov', '.flv', '.wmv', '.webm', '.ts', '.m4v', '.3gp'];

function loadDirConfig() {
    const defaults = { queueDir: '', outputDir: '' };
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
            return {
                queueDir: typeof raw.queueDir === 'string' ? raw.queueDir.trim() : '',
                outputDir: typeof raw.outputDir === 'string' ? raw.outputDir.trim() : ''
            };
        }
    } catch (e) {
        // 配置异常时回退默认（旁边生成）
    }
    return defaults;
}

function saveDirConfig(cfg) {
    const next = {
        queueDir: typeof cfg.queueDir === 'string' ? cfg.queueDir.trim() : '',
        outputDir: typeof cfg.outputDir === 'string' ? cfg.outputDir.trim() : ''
    };
    try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), 'utf8');
        dirConfig = next;
        return true;
    } catch (e) {
        return false;
    }
}

let dirConfig = loadDirConfig();

// 计算单个任务的输出目录：配置了输出目录则放其下，否则在源文件旁边生成
function resolveTaskOutputDir(sourcePath, baseName, taskId) {
    const parent = dirConfig.outputDir && ensureWritableDir(dirConfig.outputDir)
        ? dirConfig.outputDir
        : path.dirname(sourcePath);
    return path.join(parent, `${baseName}_${taskId}`);
}

// 快捷选项：在指定位置创建 videoqptool-data（若已是此文件夹则不重复嵌套），
// 内含 uploads / output，并自动将队列目录、输出目录指向它们。
// 任何异常一律回退到软件安装目录。
function setupDataDirAt(location) {
    const fallback = (reason) => {
        const installBase = resolveWritableDir(INSTALL_DIR);
        const dataRoot = path.join(installBase, 'videoqptool-data');
        const uploads = path.join(dataRoot, 'uploads');
        const output = path.join(dataRoot, 'output');
        if (ensureWritableDir(uploads) && ensureWritableDir(output)) {
            const saved = saveDirConfig({ queueDir: uploads, outputDir: output });
            if (saved) {
                return { queueDir: uploads, outputDir: output, dataRoot, fallback: true, reason };
            }
        }
        return { error: `${reason}，且无法回退到安装目录` };
    };

    try {
        if (!location || typeof location !== 'string') {
            throw new Error('未选择有效位置');
        }
        const chosen = path.resolve(location);
        if (!fs.existsSync(chosen) || !fs.statSync(chosen).isDirectory()) {
            throw new Error('所选位置不是有效目录');
        }
        // 若选中的已经是 videoqptool-data，直接使用它，避免重复套一层
        const dataRoot = path.basename(chosen).toLowerCase() === 'videoqptool-data'
            ? chosen
            : path.join(chosen, 'videoqptool-data');
        const uploads = path.join(dataRoot, 'uploads');
        const output = path.join(dataRoot, 'output');
        if (!ensureWritableDir(dataRoot) || !ensureWritableDir(uploads) || !ensureWritableDir(output)) {
            throw new Error('无法创建或写入数据目录');
        }
        if (!saveDirConfig({ queueDir: uploads, outputDir: output })) {
            throw new Error('无法保存目录配置');
        }
        return { queueDir: uploads, outputDir: output, dataRoot, fallback: false };
    } catch (e) {
        return fallback(e.message || '设置目录时发生异常');
    }
}

function listVideoFiles(dir, withMeta = false) {
    const meta = withMeta ? getUploadsMeta() : {};
    return fs.readdirSync(dir)
        .filter(f => VIDEO_EXTS.includes(path.extname(f).toLowerCase()))
        .map(f => {
            const fullPath = path.join(dir, f);
            const stat = fs.statSync(fullPath);
            return {
                filename: f,
                originalname: (meta[f] && meta[f].originalname) || f,
                size: stat.size,
                mtime: stat.mtimeMs,
                sourcePath: fullPath
            };
        })
        .sort((a, b) => b.mtime - a.mtime);
}

// ── 静态文件 ──────────────────────────────────────────
// 开发模式直接读项目 public；Electron 打包后 __dirname 位于 asar 内，express 可正常读取
const PUBLIC_DIR = path.join(__dirname, 'public');

app.use(express.static(PUBLIC_DIR));
app.use(express.json());
app.use('/output', (req, res, next) => {
    const root = (dirConfig.outputDir && ensureWritableDir(dirConfig.outputDir))
        ? dirConfig.outputDir
        : OUTPUT_DIR;
    return express.static(root)(req, res, next);
});

// ── 文件上传配置 ──────────────────────────────────────
const UPLOADS_META = path.join(UPLOADS_DIR, '.metadata.json');

function getUploadsMeta() {
    try {
        if (fs.existsSync(UPLOADS_META)) {
            return JSON.parse(fs.readFileSync(UPLOADS_META, 'utf8'));
        }
    } catch (e) { }
    return {};
}

function saveUploadsMeta(meta) {
    try {
        fs.writeFileSync(UPLOADS_META, JSON.stringify(meta, null, 2), 'utf8');
    } catch (e) { }
}

// ── 预设管理 ──────────────────────────────────────────
const PRESETS_FILE = path.join(BASE_DIR, 'presets.json');

function getPresets() {
    try {
        if (fs.existsSync(PRESETS_FILE)) {
            return JSON.parse(fs.readFileSync(PRESETS_FILE, 'utf8'));
        }
    } catch (e) { }
    // 首次运行（如 exe 打包后），自动生成默认预设
    const defaults = {
        'CPU编码-h264-crf28-25fps-medium': {
            videoCodec: 'libx264', audioCodec: 'aac', resolution: 'original',
            framerate: '25', preset: 'medium', quality: 28,
            hlsSegmentType: 'mpegts', hlsSliceMode: 'time', hlsTime: 4,
            hlsSize: 10, videoBitrate: '', audioBitrate: 'original',
            audioSampleRate: 'original'
        },
        'N卡编码-h264-cq30-25fps-p7': {
            videoCodec: 'h264_nvenc', audioCodec: 'aac', resolution: 'original',
            framerate: '25', preset: 'p7', quality: 30,
            hlsSegmentType: 'mpegts', hlsSliceMode: 'time', hlsTime: 4,
            hlsSize: 10, videoBitrate: '', audioBitrate: '128k',
            audioSampleRate: '44100'
        },
        'N卡编码-h264-fmp4-cq30-25fps-p7': {
            videoCodec: 'h264_nvenc', audioCodec: 'aac', resolution: 'original',
            framerate: '25', preset: 'p7', quality: 30,
            hlsSegmentType: 'fmp4', hlsSliceMode: 'time', hlsTime: 4,
            hlsSize: 10, videoBitrate: '', audioBitrate: '128k',
            audioSampleRate: '44100'
        }
    };
    savePresets(defaults);
    return defaults;
}

function savePresets(presets) {
    try {
        fs.writeFileSync(PRESETS_FILE, JSON.stringify(presets, null, 2), 'utf8');
    } catch (e) { }
}

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname);
        cb(null, `${uuidv4()}${ext}`);
    }
});
const upload = multer({
    storage,
    limits: { fileSize: 10 * 1024 * 1024 * 1024 } // 10GB
});

// ── 任务管理 ──────────────────────────────────────────
const tasks = new Map();
const pendingQueue = [];
let activeTasks = 0;
const MAX_CONCURRENT = 1;

function processQueue() {
    if (activeTasks >= MAX_CONCURRENT || pendingQueue.length === 0) return;

    const item = pendingQueue.shift();
    const task = tasks.get(item.taskId);

    // 仅处理处于 pending 状态的任务
    if (!task || task.status !== 'pending') {
        processQueue();
        return;
    }

    activeTasks++;
    task.status = 'converting';
    task.startTime = Date.now();

    // 此时才真正创建输出文件夹，避免预先生成空文件夹
    if (task.outputDir && !fs.existsSync(task.outputDir)) {
        try {
            fs.mkdirSync(task.outputDir, { recursive: true });
        } catch (e) {
            task.status = 'error';
            task.error = '无法创建输出目录: ' + e.message;
            activeTasks--;
            processQueue();
            return;
        }
    }

    getDuration(item.inputPath).then(duration => {
        task.duration = duration;

        const ffmpeg = spawn(FFMPEG_PATH, item.args, {
            cwd: task.outputDir,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true // 无窗口模式下禁止 ffmpeg 弹出黑色控制台窗口
        });
        task.process = ffmpeg; // 保存进程引用以便终止
        let stderrData = '';

        ffmpeg.stderr.on('data', (data) => {
            const str = data.toString();
            stderrData += str;

            const timeMatch = str.match(/time=(\d{2}):(\d{2}):(\d{2})\.(\d{2})/);
            if (timeMatch) {
                const hours = parseInt(timeMatch[1]);
                const minutes = parseInt(timeMatch[2]);
                const seconds = parseInt(timeMatch[3]);
                const currentTime = hours * 3600 + minutes * 60 + seconds;
                task.currentTime = currentTime;
                if (duration > 0) {
                    task.progress = Math.min(99, Math.round((currentTime / duration) * 100));
                }
            }
        });

        ffmpeg.on('close', (code) => {
            task.process = null;
            if (task.status === 'error') {
                // 已被 abort 设置为 error，不覆盖
                activeTasks--;
                processQueue();
                return;
            }
            if (code === 0) {
                task.status = 'done';
                task.progress = 100;
                task.endTime = Date.now();
            } else {
                task.status = 'error';
                task.error = `ffmpeg 退出码: ${code}\n${stderrData.slice(-500)}`;
            }
            activeTasks--;
            processQueue();
        });

        ffmpeg.on('error', (err) => {
            task.process = null;
            task.status = 'error';
            task.error = err.message;
            activeTasks--;
            processQueue();
        });
    });
}

// ── 检测 ffmpeg ──────────────────────────────────────
function getFfmpegVersion(ffmpegPath) {
    try {
        const output = execSync(`"${ffmpegPath}" -version`, { encoding: 'utf8', windowsHide: true });
        const firstLine = output.split('\n')[0];
        const match = firstLine.match(/version\s+([^\s,]+)/i);
        return match ? match[1] : 'unknown';
    } catch {
        return 'unknown';
    }
}

function findFfmpeg() {
    let foundPath = null;

    // 1. exe 同目录下的 ffmpeg.exe
    const localFfmpeg = path.join(EXE_DIR, 'ffmpeg.exe');
    if (fs.existsSync(localFfmpeg)) {
        foundPath = localFfmpeg;
    } else {
        // 2. exe 同目录 ffmpeg 文件夹中
        const subFfmpeg = path.join(EXE_DIR, 'ffmpeg', 'ffmpeg.exe');
        if (fs.existsSync(subFfmpeg)) {
            foundPath = subFfmpeg;
        } else {
            // 3. exe 同目录 ffmpeg/bin 文件夹中
            const binFfmpeg = path.join(EXE_DIR, 'ffmpeg', 'bin', 'ffmpeg.exe');
            if (fs.existsSync(binFfmpeg)) {
                foundPath = binFfmpeg;
            } else {
                // 4. 数据目录（安装版 Program Files 不可写时的备选位置）
                const dataFfmpeg = path.join(BASE_DIR, 'ffmpeg', 'bin', 'ffmpeg.exe');
                if (fs.existsSync(dataFfmpeg)) {
                    foundPath = dataFfmpeg;
                } else {
                    // 5. Electron 资源目录（electron-builder extraResources 放置处）
                    let resourcesFfmpeg = '';
                    if (process.resourcesPath) {
                        const r = path.join(process.resourcesPath, 'ffmpeg', 'bin', 'ffmpeg.exe');
                        if (fs.existsSync(r)) resourcesFfmpeg = r;
                    }
                    if (resourcesFfmpeg) {
                        foundPath = resourcesFfmpeg;
                    } else {
                        // 6. 系统 PATH 中
                        try {
                            execSync('ffmpeg -version', { stdio: 'ignore', windowsHide: true });
                            foundPath = 'ffmpeg';
                        } catch {
                            foundPath = null;
                        }
                    }
                }
            }
        }
    }

    if (foundPath) {
        return {
            path: foundPath,
            version: getFfmpegVersion(foundPath)
        };
    }
    return null;
}

const FFMPEG_INFO = findFfmpeg();
const FFMPEG_PATH = FFMPEG_INFO ? FFMPEG_INFO.path : null;
const FFMPEG_VERSION = FFMPEG_INFO ? FFMPEG_INFO.version : null;

// ── API 路由 ──────────────────────────────────────────

// 获取 uploads 目录中已存在的本地文件列表（兼容旧上传模式）
app.get('/api/uploads', (req, res) => {
    try {
        res.json(listVideoFiles(UPLOADS_DIR, true));
    } catch (err) {
        res.status(500).json({ error: '读取目录失败: ' + err.message });
    }
});

// 获取队列目录中的视频文件（仅扫描引用，不复制）
app.get('/api/queue-files', (req, res) => {
    const queueDir = dirConfig.queueDir;
    if (!queueDir || !ensureWritableDir(queueDir)) {
        return res.json({ queueDir: queueDir || '', files: [] });
    }
    try {
        res.json({ queueDir, files: listVideoFiles(queueDir, false) });
    } catch (err) {
        res.status(500).json({ error: '读取队列目录失败: ' + err.message });
    }
});

// 获取当前目录配置
app.get('/api/config', (req, res) => {
    res.json({
        queueDir: dirConfig.queueDir,
        outputDir: dirConfig.outputDir,
        installDir: INSTALL_DIR,
        dataDir: BASE_DIR,
        queueDirReady: dirConfig.queueDir ? ensureWritableDir(dirConfig.queueDir) : false,
        outputDirReady: dirConfig.outputDir ? ensureWritableDir(dirConfig.outputDir) : false
    });
});

// 更新目录配置（留空表示恢复默认：不复制 + 源文件旁边生成）
app.post('/api/config', (req, res) => {
    const queueDir = typeof req.body.queueDir === 'string' ? req.body.queueDir.trim() : '';
    const outputDir = typeof req.body.outputDir === 'string' ? req.body.outputDir.trim() : '';
    if (queueDir && !ensureWritableDir(queueDir)) {
        return res.status(400).json({ error: '队列目录不存在或不可写' });
    }
    if (outputDir && !ensureWritableDir(outputDir)) {
        return res.status(400).json({ error: '输出目录不存在或不可写' });
    }
    if (!saveDirConfig({ queueDir, outputDir })) {
        return res.status(500).json({ error: '保存目录配置失败，已回退到安装目录' });
    }
    res.json({ ...dirConfig, installDir: INSTALL_DIR, dataDir: BASE_DIR });
});

// 快捷选项：在所选位置创建 videoqptool-data\{uploads,output} 并一键指向；异常回退安装目录
app.post('/api/setup-data-dir', (req, res) => {
    const result = setupDataDirAt(req.body && req.body.location);
    if (result.error) {
        return res.status(500).json({ error: result.error });
    }
    res.json(result);
});

// 检查 ffmpeg 与目录状态
app.get('/api/status', (req, res) => {
    res.json({
        ffmpegAvailable: !!FFMPEG_PATH,
        ffmpegPath: FFMPEG_PATH || '未找到',
        ffmpegVersion: FFMPEG_VERSION || '未知',
        uploadsDir: UPLOADS_DIR,
        outputDir: dirConfig.outputDir || OUTPUT_DIR,
        queueDir: dirConfig.queueDir || '',
        installDir: INSTALL_DIR
    });
});

// ── 预设 API ──────────────────────────────────────────

// 获取所有预设
app.get('/api/presets', (req, res) => {
    res.json(getPresets());
});

// 保存/更新预设
app.post('/api/presets', (req, res) => {
    const { name, settings } = req.body;
    if (!name || !settings) {
        return res.status(400).json({ error: '预设名称和设置不能为空' });
    }
    const presets = getPresets();
    presets[name] = settings;
    savePresets(presets);
    res.json({ success: true });
});

// 删除预设
app.delete('/api/presets/:name', (req, res) => {
    const name = decodeURIComponent(req.params.name);
    const presets = getPresets();
    if (!presets[name]) {
        return res.status(404).json({ error: '预设不存在' });
    }
    delete presets[name];
    savePresets(presets);
    res.json({ success: true });
});

// 上传视频
app.post('/api/upload', upload.single('video'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: '未选择文件' });
    }
    // multer 默认以 latin1 解析 Content-Disposition 中的文件名，中文会变乱码
    // 将 latin1 字节还原为 Buffer 再以 utf8 解码即可
    const fixedName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');

    // ── 去重检查：如果 uploads 中已存在同名同大小的文件，复用已有文件 ──
    const checkName = req.query.checkName || fixedName;
    const checkSize = parseInt(req.query.checkSize) || req.file.size;
    const meta = getUploadsMeta();

    let existingFilename = null;
    for (const [storedFileName, entry] of Object.entries(meta)) {
        if (entry && entry.originalname === checkName && entry.size === checkSize) {
            // 确认文件确实还在磁盘上
            if (fs.existsSync(path.join(UPLOADS_DIR, storedFileName))) {
                existingFilename = storedFileName;
                break;
            }
        }
    }

    if (existingFilename) {
        // 已存在相同文件，删除刚上传的重复文件
        try {
            fs.unlinkSync(req.file.path);
        } catch (e) { /* 忽略删除失败 */ }

        res.json({
            filename: existingFilename,
            originalname: checkName,
            size: checkSize,
            path: path.join(UPLOADS_DIR, existingFilename),
            reused: true
        });
        return;
    }

    // 保存原始文件名 + 文件大小到 metadata
    meta[req.file.filename] = {
        originalname: fixedName,
        size: req.file.size
    };
    saveUploadsMeta(meta);

    res.json({
        filename: req.file.filename,
        originalname: fixedName,
        size: req.file.size,
        path: req.file.path
    });
});

// 开始转换
app.post('/api/convert', (req, res) => {
    if (!FFMPEG_PATH) {
        return res.status(500).json({ error: '未找到 ffmpeg，请确保 ffmpeg 已安装或放在程序同目录下' });
    }

    const { filename, originalname, settings, presetName, sourcePath } = req.body;

    // 桌面版直接引用原文件路径；旧上传模式仍可通过 filename 在 uploads 中查找
    let inputPath;
    let displayName = originalname || filename || '';
    if (typeof sourcePath === 'string' && sourcePath && path.isAbsolute(sourcePath)) {
        inputPath = path.resolve(sourcePath);
        displayName = displayName || path.basename(inputPath);
    } else if (typeof filename === 'string' && filename) {
        inputPath = path.join(UPLOADS_DIR, path.basename(filename));
    } else {
        return res.status(400).json({ error: '缺少源文件路径' });
    }

    try {
        if (!fs.existsSync(inputPath) || !fs.statSync(inputPath).isFile()) {
            return res.status(404).json({ error: '源文件不存在' });
        }
    } catch (e) {
        return res.status(404).json({ error: '源文件不存在' });
    }

    const taskId = uuidv4().slice(0, 4);
    const baseName = path.parse(displayName).name || 'video';
    const taskOutputDir = resolveTaskOutputDir(inputPath, baseName, taskId);
    // fs.mkdirSync(taskOutputDir, { recursive: true }); // 移至任务真正启动时再创建

    const task = {
        id: taskId,
        filename: displayName,
        sourceFile: path.basename(inputPath),
        sourcePath: inputPath,
        status: 'pending',
        progress: 0,
        duration: 0,
        currentTime: 0,
        outputDir: taskOutputDir,
        startTime: null,
        error: null,
        presetName: presetName || '面板设置'
    };
    tasks.set(taskId, task);

    // 构建 ffmpeg 参数（传入 taskId 作为默认分片前缀）
    const args = buildFfmpegArgs(inputPath, taskOutputDir, settings || {}, taskId);

    // 保存到 task 以便跳过后重新入队
    task.inputPath = inputPath;
    task.args = args;

    pendingQueue.push({ taskId, inputPath, args });
    processQueue();

    res.json({ taskId, outputDir: taskOutputDir });
});

// 获取任务进度
app.get('/api/progress/:taskId', (req, res) => {
    const task = tasks.get(req.params.taskId);
    if (!task) return res.status(404).json({ error: '任务不存在' });

    res.json({
        id: task.id,
        filename: task.filename,
        sourceFile: task.sourceFile,
        sourcePath: task.sourcePath || null,
        status: task.status,
        progress: task.progress,
        duration: task.duration,
        currentTime: task.currentTime,
        error: task.error,
        elapsed: task.startTime ? Date.now() - task.startTime : 0,
        outputDir: task.outputDir,
        presetName: task.presetName,
        command: task.args ? ['ffmpeg', ...task.args].map(a => String(a).includes(' ') ? `"${a}"` : a).join(' ') : ''
    });
});

// 获取所有任务
app.get('/api/tasks', (req, res) => {
    const list = [];
    tasks.forEach(task => {
        list.push({
            id: task.id,
            filename: task.filename,
            sourceFile: task.sourceFile,
            sourcePath: task.sourcePath || null,
            status: task.status,
            progress: task.progress,
            elapsed: task.startTime ? Date.now() - task.startTime : 0,
            presetName: task.presetName,
            command: task.args ? ['ffmpeg', ...task.args].map(a => String(a).includes(' ') ? `"${a}"` : a).join(' ') : ''
        });
    });
    res.json(list);
});

// 获取输出文件列表
app.get('/api/output/:taskId', (req, res) => {
    const task = tasks.get(req.params.taskId);
    if (!task) return res.status(404).json({ error: '任务不存在' });

    if (!fs.existsSync(task.outputDir)) {
        return res.json({ files: [] });
    }

    const files = fs.readdirSync(task.outputDir).map(f => ({
        name: f,
        size: fs.statSync(path.join(task.outputDir, f)).size,
        url: `/output/${encodeURIComponent(path.basename(task.outputDir))}/${encodeURIComponent(f)}`
    }));
    res.json({ files, outputDir: task.outputDir });
});

// 在资源管理器中打开目录
app.post('/api/open-folder', (req, res) => {
    const { folderPath } = req.body;
    if (!folderPath || !fs.existsSync(folderPath)) {
        return res.status(404).json({ error: '目录不存在' });
    }

    try {
        const command = process.platform === 'win32'
            ? `start "" "${folderPath}"`
            : process.platform === 'darwin'
                ? `open "${folderPath}"`
                : `xdg-open "${folderPath}"`;
        execSync(command, { windowsHide: true });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: '无法打开目录: ' + err.message });
    }
});

// 处理自动关机与输出日志
app.post('/api/shutdown', (req, res) => {
    const { outputLog } = req.body;
    const { exec } = require('child_process');

    if (outputLog) {
        try {
            let totalSeconds = 0;
            tasks.forEach(task => {
                if ((task.status === 'done' || task.status === 'error') && task.startTime && task.endTime) {
                    totalSeconds += Math.floor((task.endTime - task.startTime) / 1000);
                }
            });

            let totalElapsedStr = '0秒';
            if (totalSeconds > 0) {
                const totalM = Math.floor(totalSeconds / 60);
                const totalS = totalSeconds % 60;
                totalElapsedStr = totalM > 0 ? `${totalM}分${totalS}秒` : `${totalS}秒`;
            }

            const logLines = [
                'VideoQPTool 批量转换日志',
                `任务完成时间: ${new Date().toLocaleString()}`,
                `耗时总计: ${totalElapsedStr}`,
                '-'.repeat(40)
            ];

            let count = 0;
            tasks.forEach(task => {
                if (task.status === 'done' || task.status === 'error') {
                    count++;
                    let elapsedStr = '未知';
                    if (task.startTime && task.endTime) {
                        const sec = Math.floor((task.endTime - task.startTime) / 1000);
                        const m = Math.floor(sec / 60);
                        const s = sec % 60;
                        elapsedStr = m > 0 ? `${m}分${s}秒` : `${s}秒`;
                    }
                    logLines.push(`[任务 ID: ${task.id}]`);
                    logLines.push(`转换参数: ${task.presetName || '面板设置'}`);
                    logLines.push(`文件名称: ${task.filename}`);
                    logLines.push(`最终状态: ${task.status === 'done' ? '成功' : '失败'}`);
                    logLines.push(`转换耗时: ${elapsedStr}`);
                    if (task.status === 'error' && task.error) {
                        logLines.push(`错误信息: ${task.error.split('\n')[0]}`);
                    }
                    logLines.push('-'.repeat(40));
                }
            });

            if (count > 0) {
                const now = new Date();
                const pad = n => n.toString().padStart(2, '0');
                const timestamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
                const logFileName = `转换日志_${timestamp}.txt`;
                const logDir = (dirConfig.outputDir && ensureWritableDir(dirConfig.outputDir))
                    ? dirConfig.outputDir
                    : BASE_DIR;
                fs.writeFileSync(path.join(logDir, logFileName), logLines.join('\n'), 'utf8');
            }
        } catch (err) {
            console.error('保存日志失败:', err);
        }
    }

    try {
        if (process.platform === 'win32') {
            exec('shutdown /s /t 30', { windowsHide: true });
        } else if (process.platform === 'darwin' || process.platform === 'linux') {
            exec('shutdown +1', { windowsHide: true });
        }
        res.json({ success: true, message: '已执行自动关机指令' });
    } catch (err) {
        res.status(500).json({ error: '执行关机失败' });
    }
});

// 取消自动关机
app.post('/api/cancel-shutdown', (req, res) => {
    const { exec } = require('child_process');
    try {
        if (process.platform === 'win32') {
            exec('shutdown /a', { windowsHide: true });
        } else if (process.platform === 'darwin' || process.platform === 'linux') {
            exec('shutdown -c', { windowsHide: true });
        }
        res.json({ success: true, message: '已取消关机' });
    } catch (err) {
        res.status(500).json({ error: '取消关机失败' });
    }
});

// 切换任务跳过状态（pending ↔ skipped）
app.post('/api/task/:taskId/toggle-skip', (req, res) => {
    const task = tasks.get(req.params.taskId);
    if (!task) return res.status(404).json({ error: '任务不存在' });

    if (task.status === 'pending') {
        task.status = 'skipped';
    } else if (task.status === 'skipped') {
        task.status = 'pending';
        // 重新加入处理队列
        if (task.inputPath && task.args) {
            pendingQueue.push({ taskId: task.id, inputPath: task.inputPath, args: task.args });
            processQueue();
        }
    } else {
        return res.status(400).json({ error: '只能切换排队中或已跳过的任务' });
    }
    res.json({ success: true, status: task.status });
});

// 终止所有转换任务
app.post('/api/abort-all', (req, res) => {
    // 1. 将排队中的任务标记为 error
    while (pendingQueue.length > 0) {
        const item = pendingQueue.shift();
        const task = tasks.get(item.taskId);
        if (task && (task.status === 'pending' || task.status === 'skipped')) {
            task.status = 'error';
            task.error = '用户终止';
        }
    }

    // 2. 杀掉正在转换的 ffmpeg 进程
    let killedCount = 0;
    tasks.forEach(task => {
        if (task.status === 'converting' && task.process) {
            task.status = 'error';
            task.error = '用户终止';
            try {
                task.process.kill('SIGKILL');
            } catch (e) { /* 忽略 */ }
            killedCount++;
        } else if (task.status === 'skipped') {
            task.status = 'error';
            task.error = '用户终止';
        }
    });

    activeTasks = 0;
    res.json({ success: true, killedCount });
});

// 删除任务记录（保留输出文件）
app.delete('/api/task/:taskId', (req, res) => {
    const task = tasks.get(req.params.taskId);
    if (!task) return res.status(404).json({ error: '任务不存在' });

    tasks.delete(req.params.taskId);
    res.json({ success: true });
});

// ── 辅助函数 ──────────────────────────────────────────

function buildFfmpegArgs(inputPath, outputDir, settings, taskId) {
    const {
        videoCodec = 'libx264',
        audioCodec = 'aac',
        resolution = 'original',
        framerate = 'original',
        videoBitrate = '',
        audioBitrate = '128k',
        audioSampleRate = 'original',
        hlsSegmentType = 'mpegts',
        hlsSliceMode = 'time',
        hlsTime = 4,
        hlsSize = 10,
        quality = 23,
        preset = 'medium',
        segmentPrefix = '',
        appleCompatible = false
    } = settings;

    // 参数范围校验：只读取 quality
    const safeQuality = Math.max(15, Math.min(35, parseInt(quality) || 23));
    const safeHlsTime = Math.max(2, Math.min(30, parseInt(hlsTime) || 4));
    const safeHlsSize = Math.max(1, Math.min(50, parseInt(hlsSize) || 10));

    // 分片命名前缀：用户指定（至少4字符） > 任务ID（关联溯源）
    let prefix = segmentPrefix.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!prefix || prefix.length < 4) {
        prefix = taskId;
    }

    const m3u8Path = path.join(outputDir, 'index.m3u8');
    const segmentExt = hlsSegmentType === 'fmp4' ? '.m4s' : '.ts';
    const segmentPath = path.join(outputDir, `${prefix}_%03d${segmentExt}`);

    const args = ['-i', inputPath, '-y'];

    // 视频编码
    if (videoCodec === 'copy') {
        args.push('-c:v', 'copy');
    } else {
        args.push('-c:v', videoCodec);

        if (videoCodec.includes('nvenc')) {
            args.push('-cq', String(safeQuality));
            args.push('-preset', preset || 'p4');
            args.push('-b:v', videoBitrate || '0');
        } else if (videoCodec.includes('qsv')) {
            args.push('-global_quality', String(safeQuality));
            args.push('-preset', preset || 'medium');
            if (videoBitrate) args.push('-b:v', videoBitrate);
        } else if (videoCodec.includes('amf')) {
            args.push('-qp_i', String(safeQuality));
            args.push('-qp_p', String(safeQuality));
            args.push('-quality', preset || 'balanced');
            if (videoBitrate) args.push('-b:v', videoBitrate);
        } else {
            // CPU
            args.push('-crf', String(safeQuality));
            args.push('-preset', preset || 'medium');
            if (videoBitrate) args.push('-b:v', videoBitrate);
        }

        // 帧率
        if (framerate !== 'original') {
            args.push('-r', String(framerate));
        }

        // HLS 兼容性与关键帧优化
        // 输出帧率：用户指定了帧率就用指定的；"保持原始"时读取源视频真实帧率（读不到才退回 25）
        const fps = framerate !== 'original'
            ? (parseInt(framerate) || 25)
            : getVideoFps(inputPath);

        if (hlsSliceMode === 'time') {
            // 按时长切片：HLS 切片点只能落在关键帧上，GOP 必须与分片时长严格对齐
            // GOP = 帧率 × 分片时长；同时用 force_key_frames 在 0、T、2T… 秒强制插关键帧，
            // 避免编码器按自己的节奏插帧导致切片时长漂移（画面场景切换、变帧率素材尤其明显）
            args.push('-pix_fmt', 'yuv420p');
            if (videoCodec.includes('264')) {
                if (hlsSegmentType === 'fmp4') {
                    args.push('-profile:v', 'high', '-level', '5.1');
                } else {
                    args.push('-profile:v', 'high');
                }
            }

            const gop = Math.max(1, Math.round(fps * safeHlsTime));
            args.push('-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0');
            args.push('-force_key_frames', `expr:gte(t,n_forced*${safeHlsTime})`);
        } else if (appleCompatible) {
            // 按大小切片：没有固定时长可对齐，保持 2 秒一个关键帧，切片粒度更细
            args.push('-pix_fmt', 'yuv420p');
            if (videoCodec.includes('264')) {
                args.push('-profile:v', 'high');
            }
            const gop = Math.max(1, Math.round(fps * 2));
            args.push('-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0');
        }


    }

    // 音频编码
    if (audioCodec === 'copy') {
        args.push('-c:a', 'copy');
    } else {
        args.push('-c:a', audioCodec);

        // 音频码率：保持原始时不指定，让 ffmpeg 自动决定
        if (audioBitrate && audioBitrate !== 'original') {
            args.push('-b:a', audioBitrate);
        } else if (appleCompatible) {
            args.push('-b:a', '128k');
        }

        // 采样率
        if (audioSampleRate !== 'original') {
            args.push('-ar', String(audioSampleRate));
        }

        if (appleCompatible) {
            args.push('-ac', '2');
        }
    }

    // 分辨率缩放
    if (resolution !== 'original') {
        const scaleMap = {
            '1080p': '1920:-2',
            '720p': '1280:-2'
        };
        if (scaleMap[resolution]) {
            args.push('-vf', `scale=${scaleMap[resolution]}`);
        }
    }

    // HLS 参数
    if (hlsSliceMode === 'size') {
        const targetBytes = safeHlsSize * 1024 * 1024;
        args.push(
            '-hls_segment_type', hlsSegmentType,
            '-hls_list_size', '0',
            '-hls_segment_filename', segmentPath,
            '-f', 'hls'
        );
        // 如果想要强行通过文件大小来约束，需要一些特殊参数
        // 注：纯粹的 -hls_segment_size 可能会存在一些限制，我们加上 fmp4 或者是强制设定片段长度的折中策略
        // 但 FFmpeg 原生的 HLS muxer 其实不支持非常精确的大小切片。
        // 一个常见方法是配合 hls_time 指定一个较大的数字，然后依靠 -hls_segment_size 或者 -fs 参数去粗略约束

        args.push('-hls_flags', 'split_by_time');
        // 实际上最好用的近似切片大小参数是在某些ffmpeg版本里的 -hls_segment_size ，但这并不是所有的版本都支持。
        // 不过由于 -fs 只能停掉整个转码任务，并非切片机制，因此我们无法使用 -fs。

        // 考虑到 ffmpeg 的标准，其实并没有直接指定"切片文件大小"的绝佳完美字段, 但通过 `-hls_segment_size` 参数可设定接近值(只对 fmp4 或带分片机制的输出有效)，为了兼容原生 ts 我们这里可以使用一个 hack
        // ffmpeg >= 4.3 提供了 -hls_segment_size，接受字节
        args.push('-hls_segment_size', String(targetBytes));

        // 保险起见，设置一个基础的长切片时间作为托底，避免遇到没有关键帧永远不切片的问题
        args.push('-hls_time', '30');
        if (hlsSegmentType === 'fmp4') {
            args.push('-hls_fmp4_init_filename', `${prefix}_init.mp4`);
        }
    } else {
        args.push(
            '-hls_segment_type', hlsSegmentType,
            '-hls_time', String(safeHlsTime),
            '-hls_list_size', '0',
            '-hls_segment_filename', segmentPath,
            '-f', 'hls'
        );
        if (hlsSegmentType === 'fmp4') {
            args.push('-hls_fmp4_init_filename', `${prefix}_init.mp4`);
        }
    }
    args.push(m3u8Path);

    return args;
}

function getFfprobePath() {
    return FFMPEG_PATH === 'ffmpeg'
        ? 'ffprobe'
        : path.join(path.dirname(FFMPEG_PATH), 'ffprobe.exe');
}

// 读取源视频真实帧率（用于 GOP 计算）；失败时退回 25
function getVideoFps(filePath) {
    try {
        const result = execSync(
            `"${getFfprobePath()}" -v error -select_streams v:0 -show_entries stream=avg_frame_rate -of default=nw=1:nk=1 "${filePath}"`,
            { encoding: 'utf8', timeout: 10000, windowsHide: true }
        ).trim();
        const [num, den] = result.split('/').map(Number);
        const fps = den ? num / den : num;
        if (Number.isFinite(fps) && fps > 0 && fps < 300) return fps;
    } catch (e) { }
    return 25;
}

function getDuration(filePath) {
    return new Promise((resolve) => {
        const ffprobePath = getFfprobePath();

        try {
            const result = execSync(
                `"${ffprobePath}" -v quiet -print_format json -show_format "${filePath}"`,
                { encoding: 'utf8', timeout: 10000, windowsHide: true }
            );
            const info = JSON.parse(result);
            resolve(parseFloat(info.format?.duration) || 0);
        } catch {
            resolve(0);
        }
    });
}

// ── 启动服务 ──────────────────────────────────────────
// 版本号以根目录 VERSION 文件为准（构建前由 scripts/sync-version.js 同步到 package.json）
let APP_VERSION = '';
try {
    APP_VERSION = fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim() || require('./package.json').version;
} catch (e) {
    APP_VERSION = require('./package.json').version;
}

// 供前端页面展示版本号（以 VERSION 文件为准）
app.get('/api/version', (req, res) => {
    res.json({ version: APP_VERSION });
});

// 基础更新检查：以已发布 Release tag 为门禁
app.get('/api/check-update', async (req, res) => {
    try {
        res.json(await require('./update-check').checkUpdate());
    } catch (e) {
        res.json({ ok: false, error: -1, localVersion: APP_VERSION });
    }
});

const server = app.listen(PORT, () => {
    // 设置命令行窗口标题
    process.title = 'VideoQPTool';
    try { process.stdout.write(`\x1b]0;VideoQPTool v${APP_VERSION}\x07`); } catch (e) { }

    const title = `视频切片工具 v${APP_VERSION} - 视频转HLS工具`;
    // 计算显示宽度（中文字符占2列）
    let tw = 0;
    for (const ch of title) tw += (ch.charCodeAt(0) > 0x7F ? 2 : 1);
    const pad = 2;
    const border = '─'.repeat(tw + pad * 2);
    console.log('');
    console.log(`  ┌${border}┐`);
    console.log(`  │${' '.repeat(pad)}${title}${' '.repeat(pad)}│`);
    console.log(`  └${border}┘`);
    console.log('');
    console.log(`  访问地址:   http://localhost:${PORT}`);
    console.log(`  队列目录:   ${dirConfig.queueDir || '未设置（不复制，直接引用原文件）'}`);
    console.log(`  输出目录:   ${dirConfig.outputDir || '未设置（在源文件旁边生成）'}`);
    console.log(`  安装目录:   ${INSTALL_DIR}`);
    console.log(`  ffmpeg: ${FFMPEG_PATH ? '✅ 已就绪' : '❌ 未找到'}`);
    console.log('');
    if (!FFMPEG_PATH) {
        console.log('  ⚠️  未找到 ffmpeg！请将 ffmpeg.exe 放到程序同目录，');
        console.log('     或确保 ffmpeg 已添加到系统 PATH 中。');
        console.log('');
    }
    console.log('');
    console.log('  ⚠️  按Ctrl+C可退出服务，关闭此窗口后也会退出服务');
    console.log('');

    // 自动打开浏览器（Electron 桌面壳中不打开，由窗口直接加载页面）
    if (!IS_ELECTRON && !process.env.VIDEOQPTOOL_NO_BROWSER) {
        try {
            const url = `http://localhost:${PORT}`;
            const startCmd = process.platform === 'win32' ? 'start' : process.platform === 'darwin' ? 'open' : 'xdg-open';
            require('child_process').exec(`${startCmd} ${url}`, { windowsHide: true });
        } catch (err) {
            // 忽略打开失败的错误
        }
    }
});

server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        const msg = `端口 ${PORT} 已被占用！\n请检查是否已经打开了一个 VideoQPTool 服务，或在任务管理器中结束相关进程。`;
        console.error('\n❌ ' + msg);
        if (IS_GUI_MODE || IS_ELECTRON) { showMessageBox('VideoQPTool 启动失败', msg); process.exit(1); return; }
    } else {
        const msg = '启动服务失败: ' + (err.message || err);
        console.error('\n❌ ' + msg);
        if (IS_GUI_MODE || IS_ELECTRON) { showMessageBox('VideoQPTool 启动失败', msg); process.exit(1); return; }
    }
    console.log('\n按任意键退出...');
    try { if (process.stdin.setRawMode) process.stdin.setRawMode(true); } catch (e) { }
    try { process.stdin.resume(); } catch (e) { }
    process.stdin.on('data', process.exit.bind(process, 1));
});

process.on('uncaughtException', (err) => {
    const msg = '发生未捕获的错误: ' + (err && err.message);
    console.error('\n❌ ' + msg);
    if (IS_GUI_MODE || IS_ELECTRON) { showMessageBox('VideoQPTool 错误', msg); process.exit(1); return; }
    console.log('\n按任意键退出...');
    try { if (process.stdin.setRawMode) process.stdin.setRawMode(true); } catch (e) { }
    try { process.stdin.resume(); } catch (e) { }
    process.stdin.on('data', process.exit.bind(process, 1));
});
