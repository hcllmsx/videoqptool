// VideoQPTool Electron 预加载脚本
// 在沙箱渲染进程与原生对话框之间提供最小安全桥接
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('videoqptool', {
    isElectron: true,
    // 打开原生多选文件对话框，返回所选视频的绝对路径数组
    selectVideoFiles: (defaultPath) => ipcRenderer.invoke('vqt:select-video-files', defaultPath),
    // 打开原生目录选择对话框，返回目录绝对路径
    selectDirectory: (defaultPath) => ipcRenderer.invoke('vqt:select-directory', defaultPath),
    // 拖放文件在 Electron 中的真实磁盘路径（浏览器模式返回空串）
    getPathForFile: (file) => {
        try {
            return webUtils.getPathForFile(file) || '';
        } catch (e) {
            return '';
        }
    }
});
