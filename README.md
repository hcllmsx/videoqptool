# 视频切片工具（VideoQPTool）

## 简介

视频切片工具是一款基于本地 FFmpeg 的视频转 HLS（m3u8 + ts）工具，支持 H.264 / H.265 编码，可调分辨率、帧率、CRF、码率与 TS 分片时长，通过浏览器界面操作，提供 Windows 安装版。由莫莫先生开发。

## 使用说明

运行 `VideoQPTool-v版本号-Setup.exe`，按向导完成安装，可从桌面快捷方式或开始菜单「视频切片工具」启动。程序启动后自动打开操作界面，上传视频并开始转换即可。

- 目录设置：默认不复制待转换视频，转换结果直接在导入视频所在目录旁边生成。点击右上角「系统设置」打开独立设置页，可分别设置「队列目录」（扫描该目录中的视频加入队列，文件保持原位）和「输出目录」（转换结果根目录），留空即恢复默认；目录设置仅对之后提交的任务生效。也可点「快捷设置数据位置…」，在所选位置新建 `videoqptool-data` 文件夹（若选中的已是该文件夹则不重复创建），内含 `uploads` 与 `output` 并自动指向；发生异常时自动回退到软件安装目录。
- 配置文件（`config.json`、`presets.json`）保存在安装目录（exe 同目录）；若安装到系统保护目录（如 `C:\Program Files`）导致不可写，会自动回退到用户目录 `%APPDATA%\videoqptool`。卸载安装版时安装目录会被删除，请提前备份数据。
- 若启动失败（如端口被占用），会弹出系统错误提示框。
- 桌面版通过原生文件选择/拖放直接引用视频路径；若以浏览器方式运行（`node server.js`），受浏览器安全限制，选择的文件仍会上传到 `uploads` 目录后再转换。
- FFmpeg 查找顺序：程序资源目录 → 数据目录 `ffmpeg\bin` → 系统 PATH。推荐从 [gyan.dev](https://www.gyan.dev/ffmpeg/builds/) 或 [FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds/releases) 下载带 `gpl` 字样的 Windows 编译版，解压后将 `ffmpeg.exe` 放入数据目录 `ffmpeg\bin` 或加入系统 PATH。
- 最新版本请扫描下方夸克网盘二维码下载，程序也会自动检查更新。

<p align="center">
  <img src="docs/img/quark-videoqptool.svg" width="200" alt="夸克网盘下载二维码" />
</p>

## 致谢

logo 图像来源于 [Icon-Icons](https://icon-icons.com/icon/slow-motion-video/117417)

音频素材来源于 [Freesound: RICHERlandTV](https://freesound.org/people/RICHERlandTV/)

音频素材来源于 [Freesound: Kenneth_Cooney](https://freesound.org/people/Kenneth_Cooney/)

音频素材来源于 [Freesound: Abacagi](https://freesound.org/people/Abacagi/)

音频素材来源于 [Freesound: elisfir](https://freesound.org/people/elisfir/)

## 开源许可

基于 GPL-3.0 协议开源，详见 [LICENSE](LICENSE)。
