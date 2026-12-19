---
id: RELEASE-DOC
title: Releases and website downloads
owner: "@selva"
priority: high
version: 1
---

<!-- id: RELEASE-DOC -->
# Releases and website downloads

How macloud gets from a git tag to a download button. The app works only on macOS with Apple
Silicon (the CLI refuses other machines and drives UTM through macOS-only tools), so a release
ships one artifact: an Apple Silicon disk image. Windows and Linux builds are out of scope until
the app is ported. Code signing with an Apple Developer ID is out of scope for now; the app is
ad-hoc signed and the website explains how to open it the first time.

<!-- id: REQ-REL-001 -->
## Pushing a version tag MUST publish a GitHub Release with the Mac disk image

Pushing a tag shaped `v<major>.<minor>.<patch>` builds the app on a GitHub-hosted macOS runner and
publishes a GitHub Release for that tag, with the disk image attached. The build can also be
started by hand for an existing tag.

implementations:
  - .github/workflows/release.yml

## Acceptance
<!-- id: REQ-REL-001.A1 -->
- Pushing tag `v2.0.0` produces a published (not draft) GitHub Release named `macloud 2.0.0`.
<!-- id: REQ-REL-001.A2 -->
- The release has an asset named exactly `macloud-macos-arm64.dmg`, so
  `https://github.com/<owner>/<repo>/releases/latest/download/macloud-macos-arm64.dmg` always serves the newest build.
<!-- id: REQ-REL-001.A3 -->
- The app inside the disk image is an arm64 build that opens on macOS 13 or later.
<!-- id: REQ-REL-001.A4 -->
- Pushing a tag that isn't shaped `v<major>.<minor>.<patch>` starts no release build.
<!-- id: REQ-REL-001.A5 -->
- The release notes say the app is unsigned and link to the first-open steps on the website.

<!-- id: REQ-REL-002 -->
## The released app's version MUST match its tag

The version shown by the app and the tag it was released from never disagree.

implementations:
  - .github/workflows/release.yml
  - app/src-tauri/tauri.conf.json
  - app/src-tauri/Cargo.toml
  - app/package.json

## Acceptance
<!-- id: REQ-REL-002.A1 -->
- If the tag's version differs from the version in `tauri.conf.json`, `Cargo.toml` or `package.json`,
  the build fails before compiling and names the file that disagrees. No release is published.

<!-- id: REQ-REL-003 -->
## A downloaded app MUST open after the user approves it once

An unsigned app downloaded from the internet must not be reported by macOS as "damaged". After
the user approves it once (System Settings → Privacy & Security → Open Anyway), it opens normally.

implementations:
  - app/src-tauri/tauri.conf.json

## Acceptance
<!-- id: REQ-REL-003.A1 -->
- The `.app` bundle carries a valid ad-hoc code signature (`codesign --verify --deep --strict` passes in CI).

<!-- id: REQ-REL-004 -->
## The website MUST offer the latest release as a direct download

The "Get started" section leads with a download of the latest disk image, keeps build-from-source as
an alternative, and explains how to open an unsigned app the first time.

implementations:
  - site/index.html
  - site/main.js
  - site/style.css

## Acceptance
<!-- id: REQ-REL-004.A1 -->
- On `<owner>.github.io/<repo>/`, the primary download button points to
  `https://github.com/<owner>/<repo>/releases/latest/download/macloud-macos-arm64.dmg`.
<!-- id: REQ-REL-004.A2 -->
- A second link points to the repository's Releases page (all versions).
<!-- id: REQ-REL-004.A3 -->
- The page gives the first-open steps for an unsigned app (Open Anyway in Privacy & Security).
<!-- id: REQ-REL-004.A4 -->
- The build-from-source steps (`app/build-mac.sh`) are still on the page.
<!-- id: REQ-REL-004.A5 -->
- The page still works with no JavaScript: the button falls back to a link that reaches the download.

<!-- id: REQ-REL-005 -->
## The website MUST deploy to GitHub Pages on every change to it

implementations:
  - .github/workflows/pages.yml

## Acceptance
<!-- id: REQ-REL-005.A1 -->
- A push to `main` that changes `site/` deploys the site to GitHub Pages.
<!-- id: REQ-REL-005.A2 -->
- `.github/workflows/pages.yml` is active in the repository, and `ci/github/pages.yml` stays an identical copy.

<!-- id: REQ-REL-006 -->
## The repository MUST NOT contain a user's local settings or secrets

The repository is public. Personal settings, tokens and build output stay on the machine.

implementations:
  - .gitignore

## Acceptance
<!-- id: REQ-REL-006.A1 -->
- `config.env`, `config.env.bak`, `nodes/*.env` and any `*.env` other than `config.env.example` are ignored by git.
<!-- id: REQ-REL-006.A2 -->
- `app/node_modules/` and `app/src-tauri/target/` are ignored by git.
<!-- id: REQ-REL-006.A3 -->
- No committed file contains a Cloudflare token, a Coolify token, a Telegram bot token or a personal email address.
