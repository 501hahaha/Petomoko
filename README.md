# Petomoko

Petomoko is an Electron + TypeScript desktop companion with optional local Agent and messaging-channel integrations.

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

This repository contains the Electron client. It does not bundle a prelaunch catalog, commercial pet packs, the store backend, or the WeChat Mini Program. Without a configured store origin, the online store stays unavailable. Local pet styles and the bundled penguin work independently of the online store.

## Development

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

The [MIT License](LICENSE) covers the source code. See [Releases](https://github.com/501hahaha/PenguinDesktopPet/releases) for published downloads. The source version can be ahead of the latest installer.

## Artwork and media

Artwork, animations, trademarks and third-party icons have separate rights. Check permissions and attribution before redistributing them. See [the penguin asset note](assets/penguin/README.md).

## Contributing and security

Read [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [PRIVACY.md](PRIVACY.md), and [RELEASE.md](RELEASE.md) before sharing changes or preparing a release.
