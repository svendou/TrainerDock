# TrainerDock

TrainerDock 是一款 Windows 桌面应用，可搜索 FLiNG 修改器、收藏条目、选择独立版下载，并检查已下载游戏是否有新版。FLiNG 自动更新版通过原站入口打开。

## 安装与使用

从 [GitHub Releases](../../releases/latest) 下载 Windows x64 的 `-setup.exe` 并安装。安装器会在需要时联网安装 WebView2。

- 在「发现」中输入游戏名称，搜索结果来自 FLiNG 公开目录。
- 打开游戏后，按兼容版本选择要下载的独立版。文件按游戏和版本保存在本地，可从「我的库」打开下载目录。
- 在「我的库」点击「检查更新」可检查新版。下载新版时保留已有版本。

TrainerDock 按需从原站下载并保存文件。双击运行文件由你在 Windows 中操作。本项目是 [FLiNG Trainer](https://flingtrainer.com/) 的第三方客户端。

## 0.2.5 新增

- 界面升级：卡片封面、通知中心、右键菜单、折叠侧边栏、快捷键（F1 查看）。
- 下载队列：可设置同时下载数，支持排队、取消与重试，ZIP 下载后可自动解压并直接启动。
- 安全与防误报：检测下载目录是否在 Windows Defender 排除项，一键加白（需 UAC 授权）；记录并校验 SHA-256；发现文件被杀毒软件删除时提醒。
- 启动增强：可选以管理员身份启动、关联本机游戏并一起启动、显示与停止运行中的修改器。
- 存档备份：为每款游戏选择存档目录，启动前自动备份，可手动备份与还原。

## 开发

需要 Rust stable、Node.js 24 和 Windows 的 MSVC 构建工具。Windows 端开发还需安装 WebView2 Runtime。

```sh
npm ci
npm run tauri dev
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

Windows 打包流程由 GitHub Actions 执行。把开发分支合并到 `main` 后，在 `main` 的提交上推送与项目版本一致的 `v*` 标签即可生成并发布 Windows x64 安装包。

在 `release-notes/<标签>.md` 里每行以 `- ` 开头写一条用户可见的改动。软件内更新弹窗从目标版本的 Git 标签读取这份说明。
