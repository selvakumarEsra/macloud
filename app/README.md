# macloud app

A Mac app for macloud (Rust + [Tauri 2](https://tauri.app)). It is a thin shell around the
`macloud` command line in the folder above, which it bundles: the app runs it with
`MACLOUD_GUI=1` (no prompts, progress as `@@{json}` events) and shows the results.

| Path | What |
|---|---|
| `ui/` | The window: plain HTML/CSS/JS, no build step (`app.js` = wizard, dashboard, dialogs) |
| `src-tauri/src/lib.rs` | Commands the window calls: overview, Mac stats, Cloudflare check, settings, jobs |
| `src-tauri/tauri.conf.json` | Window, security policy, bundled CLI (`../../macloud`, `guest/`, `ci/`) |
| `build-mac.sh` | Build `macloud.app` + `.dmg` and install to /Applications |

Build: `./build-mac.sh` (needs Xcode Command Line Tools, Rust, Node).
Develop: `npm install && npx tauri dev`.

Secrets (Cloudflare / Coolify tokens) go to the CLI on stdin or in the environment, never on
the command line, and are stored only in your macloud folder's `config.env` / `nodes/*.env`
(mode 600).
