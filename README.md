# Petomoko

Petomoko is an Electron + TypeScript desktop companion with optional local Agent and messaging-channel integrations.

## Windows x64

[Petomoko 1.0.10 安装版](https://github.com/501hahaha/Petomoko/releases/download/v1.0.10/Petomoko-1.0.10-win-x64-setup.exe) · [便携版](https://github.com/501hahaha/Petomoko/releases/download/v1.0.10/Petomoko-1.0.10-win-x64-portable.exe) · [SHA-256 校验文件](https://github.com/501hahaha/Petomoko/releases/download/v1.0.10/SHA256SUMS.txt)

1.0.10 已移除旧版内置的代理认证信息。请停止使用旧版。如果你的代理服务接受过该认证值，请在服务端撤销并更换。当前 Windows 安装包和便携包未做代码签名，请在运行前核对文件哈希。详见[更新说明](https://github.com/501hahaha/Petomoko/releases/tag/v1.0.10)。

## Current capabilities

- Transparent, frameless, always-on-top desktop pet with sprite/video animation states.
- Settings window with themes, Agent configuration, and local preferences.
- Project Hub can import local projects, inspect changes and review candidate baselines. The public build starts without the maintainers' development baseline.
- Optional Claude Code, Codex app-server, DeepSeek Harness, CodeBuddy CLI, Hermes, and custom-command Agent adapters. CodeBuddy CLI is not the separate WorkBuddy desktop application.
- DeepSeek Harness replies stream `--json` turn/step/tool progress into the pet's task supervision and only return the final answer to the Bot.
- Independent DeepSeek Harness sessions (Web/terminal) are supervised from the Harness projection cache as worker tasks; only lifecycle and workspace basename are used, and the pet's own bot workspace is excluded.
- Optional Codex 5-hour usage monitoring per Codex Agent: at the reset time the pet notifies an opted-in task-notification Bot with the task workspace, a short thread reference and a best-effort desktop screenshot; replying `继续` in that Bot conversation resumes the recorded Codex thread. A per-Agent switch can send `继续` automatically instead of waiting for the reply.
- Optional WeChat iLink Bot, QQ Bot, Feishu Bot, and DingTalk Bot channels.
- Per-channel status, QR login flows, local conversation history, and encrypted credential storage where supported by the host platform.

The project is still an active preview. Some channels and Agent integrations require external accounts, local CLI installations, or provider-side configuration and are not enabled by default.

## Desktop source

This repository contains the Electron client. It does not bundle a prelaunch catalog, commercial pet packs, the store backend, or the WeChat Mini Program. The desktop client uses the Petomoko HTTPS service at `https://api.qiebanpet.ltd` by default. Sign in by scanning the Mini Program code with WeChat and confirming on your phone. Local pet styles and the bundled penguin work independently of the online store.

## 在 Windows 上从源码启动

请使用 Node.js 22.12 或更高的 22.x 版本和 Git。旧版 v1.0.9 安装包和便携包已撤下。已有旧克隆的用户请先在别处备份未提交的工作，再克隆到新目录。请勿将旧历史合并回公开分支。

在 PowerShell 中执行以下命令。

~~~powershell
git clone https://github.com/501hahaha/Petomoko.git
cd Petomoko
npm ci
npm run dev
~~~

首次启动后，右键单击桌宠或托盘图标即可打开设置。默认企鹅包含 7 个基础动作。个人账号、聊天记录、项目清单、额外风格和付费素材不会随代码分发。

| 功能 | 首次使用时需要做什么 |
| --- | --- |
| 本地桌宠、主题和桌宠感知 | 可直接使用。导入 MOV 时需安装 FFmpeg 和 FFprobe，并加入 PATH。其他风格请自行提供有使用权的素材。 |
| Project Hub | 从设置添加自己的工程。项目列表初始为空，AI 分析需要单独配置 Agent。 |
| AI Agent 和 Bot | 按所选方式安装 CLI 或配置 Provider。在机器人中心分别登录或配置各渠道。旧版 Claude 兼容 HTTP 代理使用主进程环境变量 PENGUIN_WECHAT_CLAUDE_AUTH_TOKEN，请自行配置新的凭据。 |
| B 站查询 | 需要 DeepSeek Harness 的 desktop 配置、dsh-bili-scroll 2.5.3 及其 Python 运行环境。部分内容还需要登录。 |
| 在线商店 | 打开「宠物商店」，用微信扫描小程序码，在手机上点「确认登录」。无需另注册商城账号。当前使用微信小程序体验版，扫码需要体验权限。 |

普通使用无需设置商城地址。自建服务可在开发时用 `PENGUIN_PET_STORE_API_BASE_URL` 覆盖地址，打包时用 `PENGUIN_PET_STORE_PUBLIC_ORIGIN` 指定可信的 HTTPS 地址。环境变量请在启动或构建前设置。请勿把真实凭据写进源码、示例文件或提交记录。

## Development

For a clean checkout, use Git and Node.js 22.12 or later in the 22.x line. The old v1.0.9 Windows binaries were withdrawn. Back up local work and clone into a new directory after the history cleanup. Avoid merging older branches into the current public history.

```powershell
npm ci
npm run dev
```

Quality checks and a production renderer/main build:

```powershell
npm run typecheck
npm run build
npm run test:agent-onboarding
npm run release:check
```

Start the built application with:

```powershell
npm start
```

## Local packaging

The current release preparation targets Windows x64:

```powershell
npm run package:dir   # unpacked application directory
npm run package:win   # NSIS installer and portable executable
npm run release:checksums
```

Artifacts are written to `release/`, which is intentionally ignored by Git. The checksum command writes `release/SHA256SUMS.txt` after artifacts exist.

## Privacy and credentials

- Settings, conversation history, event logs, imported sessions, and credentials are runtime data stored in the operating system's application-data area, not in this repository.
- Platform credentials are handled in the Electron main process. Renderer code receives redacted status and user-facing labels rather than complete secrets.
- The application does not intentionally send telemetry to a project-owned analytics service. When you configure a messaging platform or Agent provider, messages and credentials are sent to that provider according to your configuration and its policies.
- Do not commit `.env`, token files, databases, logs, screenshots, backups, or copied application-data directories. Use `.env.example` only as a variable-name reference.
- Before a public release, run `npm run release:check` and inspect the complete diff.

## Open-source status

The [MIT License](LICENSE) covers the source code. See [GitHub Releases](https://github.com/501hahaha/Petomoko/releases) for Windows builds, verification instructions and security notes.

## Artwork and media

Artwork, animations, trademarks and third-party icons have separate rights. Check permissions and attribution before redistributing them. See [the penguin asset note](assets/penguin/README.md).

## Contributing and security

Read [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [PRIVACY.md](PRIVACY.md), and [RELEASE.md](RELEASE.md) before sharing changes or preparing a release.
