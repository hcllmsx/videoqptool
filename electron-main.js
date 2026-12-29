// VideoQPTool 桌面壳（Electron 主进程）
// 职责：
//  1. 内嵌启动本地服务（server.js，Express + ffmpeg 转换逻辑完全复用）
//  2. 服务就绪后创建桌面窗口，直接加载本地页面（不打开系统浏览器）
//  3. 退出时正常关闭服务并结束进程
const { app, BrowserWindow, shell, dialog, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');

const VIDEO_EXTS = ['mp4', 'mkv', 'avi', 'mov', 'flv', 'wmv', 'webm', 'ts', 'm4v', '3gp'];

const PORT = process.env.PORT || 13838;
const APP_URL = `http://localhost:${PORT}`;

let mainWindow = null;

// 轮询等待本地服务就绪
function waitForServer(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const tryOnce = () => {
            const req = http.get(APP_URL, (res) => {
                res.resume();
                resolve();
            });
            req.on('error', () => {
                if (Date.now() - start > timeoutMs) {
                    reject(new Error('本地服务启动超时，请重试'));
                } else {
                    setTimeout(tryOnce, 250);
                }
            });
            req.setTimeout(2000, () => { req.destroy(); });
        };
        tryOnce();
    });
}

// 检测目录是否可写
function isWritableDir(dir) {
    try {
        const probe = path.join(dir, `.vqt-write-test-${process.pid}`);
        fs.writeFileSync(probe, '');
        fs.unlinkSync(probe);
        return true;
    } catch (e) {
        return false;
    }
}

// 数据目录：
//  - 安装版：安装目录（即 exe 所在目录）
//  - 若上述目录不可写（如安装到 Program Files），回退到 userData
//  - 开发模式（npm run dev 未打包）一律用 userData，避免污染 electron 开发目录
function resolveDataDir() {
    if (app.isPackaged && process.execPath) {
        const exeDir = path.dirname(process.execPath);
        if (isWritableDir(exeDir)) {
            return exeDir;
        }
    }
    return app.getPath('userData');
}

// 读取用户配置的队列目录，作为原生选文件对话框的默认位置
function readConfiguredQueueDir() {
    try {
        const cfg = JSON.parse(fs.readFileSync(path.join(resolveDataDir(), 'config.json'), 'utf8'));
        return typeof cfg.queueDir === 'string' ? cfg.queueDir : '';
    } catch (e) {
        return '';
    }
}

function registerDialogHandlers() {
    ipcMain.handle('vqt:select-video-files', async (event, defaultPath) => {
        if (!mainWindow) return [];
        const result = await dialog.showOpenDialog(mainWindow, {
            title: '选择视频文件',
            defaultPath: defaultPath || readConfiguredQueueDir() || undefined,
            properties: ['openFile', 'multiSelections'],
            filters: [
                { name: '视频文件', extensions: VIDEO_EXTS },
                { name: '所有文件', extensions: ['*'] }
            ]
        });
        return result.canceled ? [] : result.filePaths;
    });

    ipcMain.handle('vqt:select-directory', async (event, defaultPath) => {
        if (!mainWindow) return '';
        const result = await dialog.showOpenDialog(mainWindow, {
            title: '选择目录',
            defaultPath: defaultPath || resolveDataDir(),
            properties: ['openDirectory', 'createDirectory']
        });
        return result.canceled ? '' : (result.filePaths[0] || '');
    });
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 960,
        minHeight: 640,
        show: false, // 先隐藏，待窗口最大化后再显示，避免出现"先小后大"的闪烁
        autoHideMenuBar: true,
        title: '视频切片工具',
        icon: path.join(__dirname, 'videoqptool.ico'),
        backgroundColor: '#f5f6fa',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            preload: path.join(__dirname, 'preload.js')
        }
    });

    // 启动即最大化
    mainWindow.maximize();

    // 页面就绪后再显示（此时已是最大化状态）
    mainWindow.once('ready-to-show', () => {
        mainWindow.show();
    });

    // 本地页面（系统设置）允许弹出独立窗口；外链交给系统默认浏览器
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith(APP_URL)) {
            return {
                action: 'allow',
                overrideBrowserWindowOptions: {
                    title: '系统设置',
                    parent: mainWindow, // 相对主窗口居中显示
                    width: 920,
                    height: 780,
                    minWidth: 720,
                    minHeight: 680,
                    frame: false, // 无系统标题栏（最小化/最大化/关闭按钮），由页面内「关闭」按钮关闭
                    hasShadow: true,
                    autoHideMenuBar: true,
                    icon: path.join(__dirname, 'videoqptool.ico'),
                    backgroundColor: '#0a0e17',
                    webPreferences: {
                        nodeIntegration: false,
                        contextIsolation: true,
                        sandbox: true,
                        preload: path.join(__dirname, 'preload.js')
                    }
                }
            };
        }
        shell.openExternal(url);
        return { action: 'deny' };
    });
    // 拦截页面内导航到非本地地址的情况
    mainWindow.webContents.on('will-navigate', (e, url) => {
        if (!url.startsWith(APP_URL)) {
            e.preventDefault();
            shell.openExternal(url);
        }
    });

    // 阻止页面修改窗口标题
    mainWindow.on('page-title-updated', (e) => e.preventDefault());

    mainWindow.loadURL(APP_URL);

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

const { checkUpdate, RELEASE_URL } = require(path.join(__dirname, 'update-check.js'));

function silentUpdateCheck() {
    checkUpdate().then((result) => {
        if (!result || !result.ok || !result.hasUpdate || !mainWindow || mainWindow.isDestroyed()) return;
        dialog.showMessageBox(mainWindow, {
            type: 'info',
            title: '发现新版本',
            message: `发现新版本 v${result.latestVersion}`,
            detail: result.notes || '前往 Release 页面下载最新版本。',
            buttons: ['前往下载', '稍后'],
            defaultId: 0,
            cancelId: 1,
            noLink: true
        }).then(({ response }) => {
            if (response === 0) shell.openExternal(RELEASE_URL);
        });
    }).catch(() => { /* 启动静默检查失败不打扰用户 */ });
}

app.whenReady().then(async () => {
    // 数据目录（安装目录优先，不可写时回退 userData），同时告诉 server.js 不要自动打开系统浏览器
    process.env.VIDEOQPTOOL_INSTALL_DIR = app.isPackaged && process.execPath
        ? path.dirname(process.execPath)
        : __dirname;
    process.env.VIDEOQPTOOL_DATA_DIR = resolveDataDir();
    process.env.VIDEOQPTOOL_NO_BROWSER = '1';

    registerDialogHandlers();

    // 内嵌启动本地服务（server.js 检测到 VIDEOQPTOOL_DATA_DIR 后使用指定数据目录）
    try {
        require(path.join(__dirname, 'server.js'));
    } catch (err) {
        dialog.showErrorBox('视频切片工具启动失败', String((err && err.stack) || err));
        app.quit();
        return;
    }

    // 等待服务就绪后再创建窗口
    try {
        await waitForServer(15000);
    } catch (err) {
        dialog.showErrorBox('视频切片工具启动失败', String((err && err.message) || err));
        app.quit();
        return;
    }

    createWindow();
    silentUpdateCheck();
});

app.on('window-all-closed', () => {
    app.quit();
});

app.on('activate', () => {
    // macOS 点击 Dock 图标时若无窗口则重建
    if (mainWindow === null && process.platform === 'darwin') {
        createWindow();
    }
});
