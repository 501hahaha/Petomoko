# Release preparation

This document describes local release preparation. The source code uses the MIT License, but bundled artwork and animation media remain subject to separate redistribution approval. This document does not authorize public publication.

## Local build

```powershell
npm ci
npm run typecheck
npm run build
npm run release:check
npm run package:win
npm run release:credentials -- --asar release/win-unpacked/resources/app.asar
npm run release:checksums
```

The Windows x64 build produces an NSIS installer and a portable executable in `release/`. The exact artifacts must be inspected before distribution. The initial preview is unsigned; signing and automatic updates are future work and must not be implied by an unsigned preview package.

The desktop store defaults to `https://api.qiebanpet.ltd`. An approved HTTPS origin can be supplied with `PENGUIN_PET_STORE_PUBLIC_ORIGIN` at build time. An explicitly empty value disables the store. Packaged clients ignore development and pilot endpoints. Test the QR flow using the intended Mini Program version and account permissions before distributing a build. A working QR request alone does not establish that a public Mini Program is available.

The credential check reports the file, line and finding type. Use it on the unpacked build and on the `app.asar` extracted from each final executable, or verify that the installer and portable contain the same inspected payload. Separately scan the Git history reachable from the branch and tags selected for publication. Keep signing keys and provider credentials outside the worktree and the release directory.

## Release integrity

The entire `.agents/` directory, the WeChat Mini Program, and its private store service are maintained in the private development repository. Use a desktop-only public branch or snapshot whose reachable history excludes these paths and the associated build scripts, deployments, and private runbooks. `node scripts/check-public-release.mjs --source-ref <public-ref>` checks that boundary on the exact branch or tag selected for publication. `npm run release:check` also rejects these paths in the candidate worktree. Git source archives honor the `.agents/` export exclusion. Desktop clients may still call the store's documented HTTP APIs.

The release directory is the single artifact source. Upload the exact same files and `SHA256SUMS.txt` to GitHub Releases and any official mirror. A mirror must not rebuild, rename, patch, or replace an artifact. If a mirror differs from the checksum manifest, remove it from the official download page until it is corrected.

## GitHub Actions

The checked-in quality workflow validates install, typecheck, build, and public-release hygiene. It does not create repositories, push tags, publish Releases, deploy a website, or synchronize a mirror.

## Approval gate

Before any public write, the owner must confirm all of the following:

- GitHub owner/organization and repository name;
- MIT source license and GitHub Security Advisory reporting path;
- artwork and media redistribution rights;
- version/tag and release notes;
- signing identity, if signing is enabled;
- official website/mirror domains and storage destinations. The default download destination is GitHub Releases, with no separate domain.

Only after explicit approval may an operator add a Git remote, push source or tags, create a Draft Release, publish a Release, deploy a site, or synchronize a mirror. The final approval request must list the exact destination and files that will become public.
