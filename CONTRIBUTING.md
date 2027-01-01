# Contributing

Thank you for helping improve Petomoko. The source code is licensed under MIT. Please submit a pull request against the desktop source branch.

## Before making a change

1. Read [the release guidelines](RELEASE.md) and [privacy notes](PRIVACY.md).
2. Keep secrets, account data, chat history, logs, screenshots, backups, and absolute personal paths out of the repository.
3. Keep platform SDKs, credentials, network lifecycle, persistence, and routing in `src/main`; keep Renderer changes focused on presentation and narrow IPC.

## Local checks

```powershell
npm install
npm run typecheck
npm run build
npm run release:check
git diff --check
```

Do not commit `release/` or local runtime data. If a test needs credentials, configure them locally through the application or an ignored `.env` file based on `.env.example`.

## Pull requests

- Explain the user-visible behavior and the affected process boundary.
- Include focused tests or manual verification steps.
- Do not include real account IDs, provider credentials, message content, or private machine paths in screenshots and logs.
- Do not add automatic public publishing, mirror synchronization, or website deployment without an explicit maintainer decision.
