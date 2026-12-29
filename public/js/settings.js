/* ══════════════════════════════════════════
   VideoQPTool - 系统设置独立页面
   ══════════════════════════════════════════ */

(function () {
    'use strict';

    // ── DOM 元素（必须在 init() 调用之前声明）──
    const $ = (sel) => document.querySelector(sel);
    const queueDirInput = $('#queueDirInput');
    const outputDirInput = $('#outputDirInput');
    const dirHint = $('#dirHint');
    const toastContainer = $('#toastContainer');
    const ffmpegInfo = $('#ffmpegInfo');
    const installDirInfo = $('#installDirInfo');
    const dataDirInfo = $('#dataDirInfo');

    const nativeBridge = window.videoqptool || null;
    const IS_ELECTRON = !!(nativeBridge && nativeBridge.isElectron);
    const CONFIG_SYNC_KEY = 'vqt_dir_config_updated';
    let dirConfig = { queueDir: '', outputDir: '', installDir: '', dataDir: '' };

    init();

    function init() {
        loadConfig();
        loadStatus();
        loadVersion();

        bindClick('chooseQueueDirBtn', () => pickDirectory('queueDir'));
        bindClick('chooseOutputDirBtn', () => pickDirectory('outputDir'));
        bindClick('clearQueueDirBtn', () => saveDirConfig({ queueDir: '' }));
        bindClick('clearOutputDirBtn', () => saveDirConfig({ outputDir: '' }));
        bindClick('setupDataDirBtn', setupQuickDataDir);
        bindClick('closeSettingsBtn', () => window.close());
    }

    function bindClick(id, handler) {
        const el = document.getElementById(id);
        if (el) el.addEventListener('click', handler);
    }

    function notifyMainPage() {
        try {
            localStorage.setItem(CONFIG_SYNC_KEY, String(Date.now()));
        } catch (e) { /* 忽略 */ }
    }

    async function loadVersion() {
        try {
            const res = await fetch('/api/version');
            const data = await res.json();
            if (data && data.version) {
                $('#settingsVersion').textContent = data.version;
            }
        } catch (e) { /* 忽略 */ }
    }

    async function loadStatus() {
        try {
            const res = await fetch('/api/status');
            const data = await res.json();
            ffmpegInfo.textContent = data.ffmpegAvailable
                ? `已就绪 (${data.ffmpegVersion})`
                : '未找到';
            installDirInfo.textContent = data.installDir || '-';
        } catch (e) {
            ffmpegInfo.textContent = '获取失败';
        }
    }

    async function loadConfig() {
        try {
            const res = await fetch('/api/config');
            if (!res.ok) return;
            dirConfig = await res.json();
            renderDirConfig();
            dataDirInfo.textContent = dirConfig.dataDir || '-';
            installDirInfo.textContent = dirConfig.installDir || '-';
        } catch (e) {
            showToast('读取目录配置失败', 'error');
        }
    }

    function renderDirConfig() {
        queueDirInput.value = dirConfig.queueDir || '';
        queueDirInput.title = dirConfig.queueDir || '未设置：不复制视频文件，直接引用原路径';
        outputDirInput.value = dirConfig.outputDir || '';
        outputDirInput.title = dirConfig.outputDir || '未设置：转换结果在源视频所在目录旁边生成';

        const lines = [];
        lines.push(dirConfig.queueDir
            ? `队列目录：${dirConfig.queueDir}（仅扫描引用，不复制文件）`
            : '默认不复制视频文件，可从任意位置选择或拖放视频');
        lines.push(dirConfig.outputDir
            ? `输出目录：${dirConfig.outputDir}（每个任务单独生成文件夹）`
            : '输出目录未设置：转换结果直接在源视频所在目录旁边生成');
        dirHint.textContent = lines.join('；') + '。目录设置仅对之后提交的任务生效。';
    }

    async function pickDirectory(field) {
        let chosen = '';
        if (IS_ELECTRON) {
            chosen = await nativeBridge.selectDirectory(dirConfig[field] || dirConfig.dataDir || undefined);
            if (!chosen) return; // 用户取消
        } else {
            chosen = prompt('请输入目录的绝对路径：', dirConfig[field] || '');
            if (chosen === null) return;
            chosen = chosen.trim();
            if (!chosen) {
                await saveDirConfig({ [field]: '' });
                return;
            }
        }
        await saveDirConfig({ [field]: chosen });
    }

    async function saveDirConfig(patch) {
        try {
            const body = {
                queueDir: patch.queueDir !== undefined ? patch.queueDir : dirConfig.queueDir,
                outputDir: patch.outputDir !== undefined ? patch.outputDir : dirConfig.outputDir
            };
            const res = await fetch('/api/config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            const data = await res.json();
            if (!res.ok) {
                showToast(data.error || '保存目录设置失败', 'error');
                return false;
            }
            dirConfig = data;
            renderDirConfig();
            notifyMainPage();
            showToast('目录设置已更新（仅对新任务生效）', 'success', false);
            return true;
        } catch (err) {
            showToast('保存目录设置失败: ' + err.message, 'error');
            return false;
        }
    }

    async function setupQuickDataDir() {
        let location = '';
        if (IS_ELECTRON) {
            location = await nativeBridge.selectDirectory(dirConfig.dataDir || undefined);
            if (!location) return; // 用户取消
        } else {
            location = prompt('请输入要放置 videoqptool-data 文件夹的位置（绝对路径）：', dirConfig.dataDir || '');
            if (location === null) return;
            location = location.trim();
        }
        try {
            const res = await fetch('/api/setup-data-dir', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ location })
            });
            const data = await res.json();
            if (!res.ok) {
                showToast(data.error || '快捷设置目录失败', 'error');
                return;
            }
            await loadConfig();
            notifyMainPage();
            if (data.fallback) {
                showToast('设置异常，已自动回退到软件安装目录：' + data.dataRoot, 'warning', true);
            } else {
                showToast('已创建并指向：' + data.dataRoot, 'success', true);
            }
        } catch (err) {
            showToast('快捷设置目录失败: ' + err.message, 'error');
        }
    }

    function showToast(message, type = 'info') {
        const toast = document.createElement('div');
        toast.className = `toast ${type}`;
        toast.innerHTML = `<span>${escapeHtml(message)}</span>`;
        toastContainer.appendChild(toast);
        setTimeout(() => {
            toast.style.animation = 'toastOut 0.3s ease forwards';
            setTimeout(() => toast.remove(), 300);
        }, 4000);
    }

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str || '';
        return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
})();
