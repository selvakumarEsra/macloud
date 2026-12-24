//! macloud desktop app — a thin, safe shell around the `macloud` CLI.
//!
//! The CLI does all the infrastructure work (UTM, cloud-init, Coolify, Cloudflare, monitoring).
//! This app:
//!   * installs the bundled CLI to ~/.macloud/cli (a stable path for its LaunchAgents),
//!   * runs it with MACLOUD_GUI=1 (no prompts, no colours, "@@{json}" progress events),
//!   * streams job output to the window, and
//!   * reads this Mac's resources directly (sysinfo).
//!
//! Secrets (Cloudflare / Coolify tokens) are passed to the CLI on stdin or in the environment,
//! never on the command line.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};

const MAX_JOB_LINES: usize = 4000;
const PATH_ENV: &str = "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

// ---------------------------------------------------------------------------------------------
// state

#[derive(Serialize, Deserialize, Clone, Default)]
struct Settings {
    /// folder holding config.env and nodes/ (MACLOUD_HOME for the CLI)
    macloud_home: Option<String>,
}

#[derive(Serialize, Clone)]
struct Job {
    id: String,
    kind: String,
    title: String,
    vm: Option<String>,
    started: u64,
    finished: Option<u64>,
    code: Option<i32>,
    lines: Vec<String>,
    events: Vec<Value>,
}

#[derive(Serialize, Clone)]
struct JobSummary {
    id: String,
    kind: String,
    title: String,
    vm: Option<String>,
    started: u64,
    finished: Option<u64>,
    code: Option<i32>,
    last_line: Option<String>,
    last_event: Option<Value>,
}

struct App {
    settings: Mutex<Settings>,
    settings_path: PathBuf,
    cli: Mutex<PathBuf>,
    sys: Mutex<Option<sysinfo::System>>,
    jobs: Arc<Mutex<HashMap<String, Job>>>,
    next_job: Mutex<u64>,
}

type AppState<'a> = State<'a, App>;

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn home() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/tmp".into()))
}

fn default_macloud_home() -> PathBuf {
    if let Ok(p) = std::env::var("MACLOUD_APP_HOME") {
        return PathBuf::from(p);
    }
    home().join("Library").join("Application Support").join("macloud")
}

impl App {
    fn macloud_home(&self) -> PathBuf {
        self.settings
            .lock()
            .unwrap()
            .macloud_home
            .clone()
            .map(PathBuf::from)
            .unwrap_or_else(default_macloud_home)
    }

    fn save_settings(&self) -> Result<(), String> {
        let s = self.settings.lock().unwrap().clone();
        if let Some(dir) = self.settings_path.parent() {
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        fs::write(&self.settings_path, serde_json::to_vec_pretty(&s).unwrap()).map_err(|e| e.to_string())
    }

    /// A `macloud` command with the app's environment (stdout/stderr piped).
    fn cli_command(&self, args: &[String], env: &[(String, String)]) -> Command {
        let cli = self.cli.lock().unwrap().clone();
        let mut c = Command::new("/bin/bash");
        c.arg(cli).args(args);
        c.env("MACLOUD_GUI", "1")
            .env("MACLOUD_HOME", self.macloud_home())
            .env("PATH", format!("{}:{}", std::env::var("PATH").unwrap_or_default(), PATH_ENV))
            .env("LANG", "en_US.UTF-8")
            .env_remove("MACLOUD_CF_TOKEN")
            .env_remove("MACLOUD_CF_ACCOUNT")
            .env_remove("MACLOUD_GRAFANA_PASSWORD")
            .env_remove("MACLOUD_COOLIFY_PASSWORD");
        for (k, v) in env {
            c.env(k, v);
        }
        c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        c
    }

    /// Run the CLI to completion: (exit code, stdout, stderr).
    fn run_capture(&self, args: &[String], env: &[(String, String)], stdin: Option<&str>) -> Result<(i32, String, String), String> {
        let mut child = self.cli_command(args, env).spawn().map_err(|e| format!("can't run macloud: {e}"))?;
        if let Some(mut si) = child.stdin.take() {
            if let Some(input) = stdin {
                let _ = si.write_all(input.as_bytes());
                let _ = si.write_all(b"\n");
            }
        }
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        Ok((
            out.status.code().unwrap_or(-1),
            strip_ansi(&String::from_utf8_lossy(&out.stdout)),
            strip_ansi(&String::from_utf8_lossy(&out.stderr)),
        ))
    }
}

// ---------------------------------------------------------------------------------------------
// helpers

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for n in chars.by_ref() {
                    if n.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

fn valid_name(n: &str) -> bool {
    !n.is_empty()
        && n.len() <= 40
        && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        && n.chars().next().map(|c| c.is_ascii_alphanumeric()).unwrap_or(false)
}

fn valid_domain(d: &str) -> bool {
    let labels: Vec<&str> = d.split('.').collect();
    d.len() <= 253
        && labels.len() >= 2
        && labels.iter().all(|l| {
            !l.is_empty()
                && l.len() <= 63
                && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
                && !l.starts_with('-')
                && !l.ends_with('-')
        })
}

/// Cloudflare account IDs are 32 hex characters
fn valid_account(a: &str) -> bool {
    a.len() == 32 && a.chars().all(|c| c.is_ascii_hexdigit())
}

fn valid_key(k: &str) -> bool {
    !k.is_empty()
        && k.chars().next().map(|c| c.is_ascii_uppercase()).unwrap_or(false)
        && k.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

fn sysctl(name: &str) -> String {
    Command::new("/usr/sbin/sysctl")
        .args(["-n", name])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

/// Copy the bundled CLI to ~/.macloud/cli, file by file, only where contents differ.
/// Each file is written to a temp name and renamed, so a running script is never half-replaced.
fn sync_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            sync_dir(&from, &to)?;
        } else {
            let same = match (fs::read(&from), fs::read(&to)) {
                (Ok(a), Ok(b)) => a == b,
                _ => false,
            };
            if !same {
                let tmp = dst.join(format!(".{}.tmp", entry.file_name().to_string_lossy()));
                fs::copy(&from, &tmp)?; // keeps the permission bits
                fs::rename(&tmp, &to)?;
            }
        }
    }
    Ok(())
}

fn install_cli(app: &tauri::App) -> PathBuf {
    if let Ok(p) = std::env::var("MACLOUD_CLI") {
        return PathBuf::from(p); // development / tests
    }
    let dest = home().join(".macloud").join("cli");
    if let Ok(res) = app.path().resource_dir() {
        let src = res.join("cli");
        if src.join("macloud").exists() {
            if let Err(e) = sync_dir(&src, &dest) {
                eprintln!("macloud: couldn't install the CLI to {}: {e}", dest.display());
                return src.join("macloud");
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(dest.join("macloud"), fs::Permissions::from_mode(0o755));
            }
        }
    }
    dest.join("macloud")
}

// ---------------------------------------------------------------------------------------------
// commands: app + settings

#[tauri::command]
fn app_info(state: AppState) -> Value {
    static CHIP: OnceLock<(String, String)> = OnceLock::new();
    let (chip, model) = CHIP.get_or_init(|| (sysctl("machdep.cpu.brand_string"), sysctl("hw.model")));
    let s = state.settings.lock().unwrap().clone();
    json!({
        "macloud_home": state.macloud_home(),
        "home_chosen": s.macloud_home.is_some(),
        "default_home": default_macloud_home(),
        "cli": *state.cli.lock().unwrap(),
        "host_name": sysinfo::System::host_name().unwrap_or_default(),
        "os_version": sysinfo::System::long_os_version().unwrap_or_default(),
        "chip": chip,
        "model": model,
        "version": env!("CARGO_PKG_VERSION"),
    })
}

/// Folders that already hold a macloud setup (config.env + nodes/), e.g. ~/dev/mac-private-cloud.
#[tauri::command]
fn detect_homes(state: AppState) -> Vec<Value> {
    let h = home();
    let mut roots = vec![h.clone(), default_macloud_home(), state.macloud_home()];
    for sub in ["dev", "Developer", "Documents", "Projects", "src", "code"] {
        roots.push(h.join(sub));
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut found = vec![];
    let mut check = |p: PathBuf| {
        if p.join("config.env").is_file() && (p.join("nodes").is_dir() || p.join("macloud").is_file()) {
            let key = p.to_string_lossy().to_string();
            if seen.insert(key.clone()) {
                let nodes: Vec<String> = fs::read_dir(p.join("nodes"))
                    .map(|rd| {
                        rd.filter_map(|e| e.ok())
                            .filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".env")).map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                found.push(json!({ "path": key, "nodes": nodes }));
            }
        }
    };
    for r in roots {
        check(r.clone());
        if let Ok(rd) = fs::read_dir(&r) {
            for e in rd.flatten() {
                if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    check(e.path());
                }
            }
        }
    }
    found
}

#[tauri::command]
fn use_home(state: AppState, path: Option<String>) -> Result<String, String> {
    let p = match path {
        Some(p) if !p.trim().is_empty() => {
            let p = p.trim();
            let p = if let Some(rest) = p.strip_prefix("~/") { home().join(rest) } else { PathBuf::from(p) };
            if !p.is_absolute() {
                return Err("Use a full path, e.g. /Users/you/dev/mac-private-cloud".into());
            }
            p
        }
        _ => default_macloud_home(),
    };
    fs::create_dir_all(&p).map_err(|e| format!("can't create {}: {e}", p.display()))?;
    state.settings.lock().unwrap().macloud_home = Some(p.to_string_lossy().to_string());
    state.save_settings()?;
    Ok(p.to_string_lossy().to_string())
}

// ---------------------------------------------------------------------------------------------
// commands: data

#[tauri::command]
async fn overview(app: AppHandle) -> Result<Value, String> {
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app2.state::<App>();
        let (code, out, err) = state.run_capture(&["overview".into()], &[], None)?;
        if code != 0 {
            return Err(last_error(&err, &out));
        }
        serde_json::from_str::<Value>(out.trim()).map_err(|e| format!("unexpected output from macloud overview: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn last_error(err: &str, out: &str) -> String {
    err.lines()
        .chain(out.lines())
        .rfind(|l| l.contains("xx ") || l.contains("!! "))
        .map(|l| l.trim().trim_start_matches("xx ").trim_start_matches("!! ").to_string())
        .unwrap_or_else(|| err.lines().last().unwrap_or("macloud failed").trim().to_string())
}

#[derive(Serialize)]
struct MacStats {
    cpu_percent: f32,
    cores: usize,
    mem_total: u64,
    mem_used: u64,
    mem_available: u64,
    swap_total: u64,
    swap_used: u64,
    disk_total: u64,
    disk_available: u64,
    load: [f64; 3],
    uptime: u64,
}

#[tauri::command]
fn mac_stats(state: AppState) -> MacStats {
    let mut guard = state.sys.lock().unwrap();
    if guard.is_none() {
        *guard = sysinfo::System::new().ok();
    }
    let disks = sysinfo::Disks::new_with_refreshed_list().ok();
    // macOS keeps user data on the Data volume; "/" is the sealed system snapshot
    let (disk_total, disk_available) = disks
        .as_ref()
        .and_then(|ds| {
            ds.iter()
                .find(|d| d.mount_point() == Path::new("/System/Volumes/Data"))
                .or_else(|| ds.iter().find(|d| d.mount_point() == Path::new("/")))
                .map(|d| (d.total_space(), d.available_space()))
        })
        .unwrap_or((0, 0));
    let load = sysinfo::System::load_average().map(|l| [l.one, l.five, l.fifteen]).unwrap_or([0.0; 3]);
    let uptime = sysinfo::System::uptime().unwrap_or(0);
    let Some(sys) = guard.as_mut() else {
        return MacStats { cpu_percent: 0.0, cores: 0, mem_total: 0, mem_used: 0, mem_available: 0, swap_total: 0, swap_used: 0, disk_total, disk_available, load, uptime };
    };
    sys.refresh_cpu_usage();
    sys.refresh_memory();
    MacStats {
        cpu_percent: sys.global_cpu_usage(),
        cores: sys.cpus().len(),
        mem_total: sys.total_memory(),
        mem_used: sys.used_memory(),
        mem_available: sys.available_memory(),
        swap_total: sys.total_swap(),
        swap_used: sys.used_swap(),
        disk_total,
        disk_available,
        load,
        uptime,
    }
}

/// Can this Cloudflare token run <domain>? (zone found, tunnel + DNS permissions, conflicts)
#[tauri::command]
async fn cf_check(app: AppHandle, domain: String, token: Option<String>, node: Option<String>, account: Option<String>) -> Result<Value, String> {
    if !domain.is_empty() && !valid_domain(&domain) {
        return Ok(json!({"ok": false, "error": format!("Not a valid domain: {domain}")}));
    }
    let account = account.map(|a| a.trim().to_lowercase()).filter(|a| !a.is_empty());
    if let Some(a) = &account {
        if !valid_account(a) {
            return Ok(json!({"ok": false, "error": "An Account ID is 32 letters and digits (Cloudflare dashboard → your domain → Overview → Account ID)"}));
        }
    }
    if let Some(n) = &node {
        if !valid_name(n) {
            return Err("bad node name".into());
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        let mut args = vec!["cf-check".to_string(), domain];
        if let Some(n) = node {
            args.push("--node".into());
            args.push(n);
        }
        let mut env: Vec<(String, String)> = token
            .filter(|t| !t.trim().is_empty())
            .map(|t| vec![("MACLOUD_CF_TOKEN".to_string(), t.trim().to_string())])
            .unwrap_or_default();
        if let Some(a) = account {
            env.push(("MACLOUD_CF_ACCOUNT".into(), a));
        }
        let (_, out, err) = state.run_capture(&args, &env, None)?;
        serde_json::from_str::<Value>(out.trim()).map_err(|_| last_error(&err, &out))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Deserialize)]
struct ConfigItem {
    key: String,
    /// None = remove the key
    value: Option<String>,
    /// None = config.env, else nodes/<node>.env
    node: Option<String>,
}

#[tauri::command]
async fn save_config(app: AppHandle, items: Vec<ConfigItem>) -> Result<(), String> {
    for it in &items {
        if !valid_key(&it.key) {
            return Err(format!("bad setting name {}", it.key));
        }
        if let Some(n) = &it.node {
            if !valid_name(n) {
                return Err(format!("bad node name {n}"));
            }
        }
        if it.value.as_deref().map(|v| v.contains('\n')).unwrap_or(false) {
            return Err(format!("{} can't contain a line break", it.key));
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        for it in items {
            let mut args = vec!["set-config".to_string()];
            if let Some(n) = it.node {
                args.push("--node".into());
                args.push(n);
            }
            if it.value.is_none() {
                args.push("--unset".into());
            }
            args.push(it.key.clone());
            let (code, out, err) = state.run_capture(&args, &[], it.value.as_deref())?;
            if code != 0 {
                return Err(format!("{}: {}", it.key, last_error(&err, &out)));
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn valid_container(c: &str) -> bool {
    !c.is_empty() && c.len() <= 128
        && c.chars().next().map(|x| x.is_ascii_alphanumeric()).unwrap_or(false)
        && c.chars().all(|x| x.is_ascii_alphanumeric() || "_.-".contains(x))
}

fn valid_unit(u: &str) -> bool {
    !u.is_empty() && u.len() <= 128 && u.chars().all(|x| x.is_ascii_alphanumeric() || "@_.:-".contains(x))
}

/// A JSON snapshot from inside a VM: CPU, memory, disk, network, containers, services, ports.
/// quick = only the numbers (for the dashboard cards).
#[tauri::command]
async fn vm_stats(app: AppHandle, name: String, quick: Option<bool>) -> Result<Value, String> {
    if !valid_name(&name) {
        return Err("bad VM name".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        let mut args = vec!["vm-stats".to_string(), name];
        if quick.unwrap_or(false) {
            args.push("--quick".into());
        }
        let (_, out, err) = state.run_capture(&args, &[], None)?;
        serde_json::from_str::<Value>(out.trim().lines().last().unwrap_or("")).map_err(|_| last_error(&err, &out))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The size a VM really has in UTM: {cpus, memory_mb, disk_gb}, null where it couldn't be read.
#[tauri::command]
async fn vm_size(app: AppHandle, name: String) -> Result<Value, String> {
    if !valid_name(&name) {
        return Err("bad VM name".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        let (_, out, err) = state.run_capture(&["vm-size".into(), name], &[], None)?;
        serde_json::from_str::<Value>(out.trim().lines().last().unwrap_or("")).map_err(|_| last_error(&err, &out))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Metric history for a VM from Prometheus on the control VM.
#[tauri::command]
async fn vm_history(app: AppHandle, name: String, minutes: u32) -> Result<Value, String> {
    if !valid_name(&name) || !(5..=10080).contains(&minutes) {
        return Err("bad arguments".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        let (_, out, err) = state.run_capture(&["vm-history".into(), name, minutes.to_string()], &[], None)?;
        serde_json::from_str::<Value>(out.trim().lines().last().unwrap_or("")).map_err(|_| last_error(&err, &out))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Public dashboards on the control VM: {public, domain, grafana, coolify, …} or {error}.
#[tauri::command]
async fn public_admin_status(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        let (_, out, err) = state.run_capture(&["public-admin".into(), "status".into()], &[], None)?;
        serde_json::from_str::<Value>(out.trim().lines().last().unwrap_or("")).map_err(|_| last_error(&err, &out))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Coolify's servers ({servers:[{name, ip, uuid, reachable}]} or {error}), to show which VMs are added.
#[tauri::command]
async fn coolify_servers(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        let (_, out, err) = state.run_capture(&["coolify".into(), "servers".into()], &[], None)?;
        serde_json::from_str::<Value>(out.trim().lines().last().unwrap_or("")).map_err(|_| last_error(&err, &out))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Logs from a VM: system, provision, container:<name> or service:<unit>.
#[tauri::command]
async fn vm_logs(app: AppHandle, name: String, source: String, lines: u32) -> Result<String, String> {
    if !valid_name(&name) || !(1..=5000).contains(&lines) {
        return Err("bad arguments".into());
    }
    let ok = match source.split_once(':') {
        None => source == "system" || source == "provision",
        Some(("container", c)) => valid_container(c),
        Some(("service", u)) => valid_unit(u),
        _ => false,
    };
    if !ok {
        return Err("unknown log source".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        let (code, out, err) = state.run_capture(&["vm-logs".into(), name, source, lines.to_string()], &[], None)?;
        if code != 0 && out.trim().is_empty() {
            return Err(last_error(&err, &out));
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Short read-only commands whose text the app shows in a dialog.
#[tauri::command]
async fn capture(app: AppHandle, what: String, name: Option<String>) -> Result<String, String> {
    let n = name.clone().unwrap_or_default();
    if name.is_some() && !valid_name(&n) {
        return Err("bad node name".into());
    }
    let args: Vec<String> = match what.as_str() {
        "coolify-admin" => vec!["coolify".into(), "admin".into()],
        "grafana-password" => vec!["monitor".into(), "password".into()],
        "tunnel" => vec!["tunnel".into(), n],
        "logs" => vec!["logs".into(), n],
        "doctor" => vec!["doctor".into(), n],
        "info" => vec!["info".into(), n],
        _ => return Err(format!("unknown: {what}")),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        let (_, out, err) = state.run_capture(&args, &[], None)?;
        Ok(format!("{out}{err}").trim().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------------------------
// commands: jobs (long-running CLI commands with live output)

#[derive(Deserialize, Default)]
struct JobParams {
    name: Option<String>,
    domain: Option<String>,
    cpus: Option<u32>,
    memory_gb: Option<u32>,
    disk_gb: Option<u32>,
    /// Cloudflare token for this VM only (else: the control VM's / config.env's)
    token: Option<String>,
    /// Cloudflare account ID for that token (optional: found from the domain)
    account: Option<String>,
    action: Option<String>,
    container: Option<String>,
    confirm: Option<String>,
    force: Option<bool>,
    /// new admin passwords for the public dashboards (environment only, never argv)
    grafana_password: Option<String>,
    coolify_password: Option<String>,
}

#[tauri::command]
fn start_job(app: AppHandle, state: AppState, kind: String, params: Option<JobParams>) -> Result<String, String> {
    let p = params.unwrap_or_default();
    let name = p.name.clone().unwrap_or_default();
    let need_name = || -> Result<(), String> {
        if valid_name(&name) { Ok(()) } else { Err("VM names use letters, digits and -".into()) }
    };
    let mut env: Vec<(String, String)> = vec![];
    let mut stdin: Option<String> = None;
    let (args, title): (Vec<String>, String) = match kind.as_str() {
        "setup" => (vec!["-y".into(), "setup".into()], "Setting up macloud".into()),
        "host-setup" => (vec!["-y".into(), "host-setup".into()], "Preparing this Mac".into()),
        "new-node" => {
            need_name()?;
            let mut a: Vec<String> = vec!["-y".into(), "new-node".into(), name.clone()];
            if let Some(d) = p.domain.as_deref().filter(|d| !d.is_empty()) {
                if !valid_domain(d) {
                    return Err(format!("Not a valid domain: {d}"));
                }
                a.extend(["--domain".into(), d.to_string()]);
            }
            if let Some(c) = p.cpus { a.extend(["--cpus".into(), c.to_string()]); }
            if let Some(m) = p.memory_gb { a.extend(["--memory".into(), m.to_string()]); }
            if let Some(d) = p.disk_gb { a.extend(["--disk".into(), d.to_string()]); }
            if let Some(t) = p.token.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
                env.push(("MACLOUD_CF_TOKEN".into(), t.to_string()));
                if let Some(a) = p.account.as_deref().map(|a| a.trim().to_lowercase()).filter(|a| !a.is_empty()) {
                    if !valid_account(&a) {
                        return Err("An Account ID is 32 letters and digits".into());
                    }
                    env.push(("MACLOUD_CF_ACCOUNT".into(), a));
                }
            }
            (a, format!("Creating {name}"))
        }
        "vm" => {
            need_name()?;
            let action = p.action.clone().unwrap_or_default();
            let label = match action.as_str() {
                "start" => "Starting",
                "stop" => "Stopping",
                "restart" => "Restarting",
                "force-stop" => "Force stopping",
                "reprovision" => "Re-provisioning",
                "wait" => "Watching",
                _ => return Err(format!("unknown action {action}")),
            };
            let args = if action == "force-stop" {
                vec!["stop".into(), name.clone(), "--force".into()]
            } else {
                vec![action, name.clone()]
            };
            (args, format!("{label} {name}"))
        }
        "resize" => {
            need_name()?;
            if p.cpus.is_none() && p.memory_gb.is_none() && p.disk_gb.is_none() {
                return Err("Nothing to change".into());
            }
            if p.cpus == Some(0) || p.memory_gb == Some(0) || p.disk_gb == Some(0) {
                return Err("Sizes must be at least 1".into());
            }
            let mut a: Vec<String> = vec!["-y".into(), "resize".into(), name.clone()];
            if let Some(c) = p.cpus { a.extend(["--cpus".into(), c.to_string()]); }
            if let Some(m) = p.memory_gb { a.extend(["--memory".into(), m.to_string()]); }
            if let Some(d) = p.disk_gb { a.extend(["--disk".into(), d.to_string()]); }
            if p.force.unwrap_or(false) { a.push("--force".into()); }
            (a, format!("Resizing {name}"))
        }
        "container" => {
            need_name()?;
            let c = p.container.clone().unwrap_or_default();
            if !valid_container(&c) {
                return Err("bad container name".into());
            }
            let action = p.action.clone().unwrap_or_default();
            let label = match action.as_str() {
                "start" => "Starting",
                "stop" => "Stopping",
                "restart" => "Restarting",
                _ => return Err(format!("unknown action {action}")),
            };
            (vec!["container".into(), name.clone(), c.clone(), action], format!("{label} {c} on {name}"))
        }
        "domain" => {
            need_name()?;
            let d = p.domain.clone().unwrap_or_default();
            if !valid_domain(&d) {
                return Err(format!("Not a valid domain: {d}"));
            }
            let mut a = vec!["domain".into(), name.clone(), d.clone()];
            if p.force.unwrap_or(false) { a.push("--force".into()); }
            // another Cloudflare account for this VM: token and account ID go in the environment, never argv
            if let Some(t) = p.token.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
                env.push(("MACLOUD_CF_TOKEN".into(), t.to_string()));
                if let Some(acct) = p.account.as_deref().map(|a| a.trim().to_lowercase()).filter(|a| !a.is_empty()) {
                    if !valid_account(&acct) {
                        return Err("An Account ID is 32 letters and digits".into());
                    }
                    env.push(("MACLOUD_CF_ACCOUNT".into(), acct));
                }
            }
            (a, format!("{name} → {d}"))
        }
        "destroy" => {
            need_name()?;
            let c = p.confirm.clone().unwrap_or_default();
            if c != name {
                return Err("Type the VM's name to confirm".into());
            }
            (vec!["destroy".into(), name.clone(), format!("--confirm={c}")], format!("Deleting {name}"))
        }
        "coolify-auto" => (vec!["coolify".into(), "login".into(), "--auto".into()], "Connecting Coolify".into()),
        "coolify-token" => {
            let t = p.token.clone().unwrap_or_default();
            if t.trim().is_empty() || t.contains('\n') {
                return Err("Paste the Coolify API token".into());
            }
            stdin = Some(t.trim().to_string());
            (vec!["coolify".into(), "login".into(), "--stdin".into()], "Connecting Coolify".into())
        }
        "coolify-sync" => (vec!["coolify".into(), "sync".into()], "Adding VMs to Coolify".into()),
        "public-admin" => {
            let action = p.action.clone().unwrap_or_default();
            if action != "on" && action != "off" {
                return Err("Pick on or off".into());
            }
            for (k, v) in [("MACLOUD_GRAFANA_PASSWORD", &p.grafana_password), ("MACLOUD_COOLIFY_PASSWORD", &p.coolify_password)] {
                if let Some(pw) = v.as_deref().filter(|x| !x.is_empty()) {
                    env.push((k.into(), pw.to_string()));
                }
            }
            let title = if action == "on" { "Publishing Coolify and Grafana" } else { "Making Coolify and Grafana private" };
            (vec!["public-admin".into(), action], title.into())
        }
        "coolify-add" => {
            if !valid_name(&name) {
                return Err("Pick a VM".into());
            }
            (vec!["coolify".into(), "add".into(), name.clone()], format!("Adding {name} to Coolify"))
        }
        "mac-agent" => (vec!["monitor".into(), "host-agent".into(), "enable".into()], "Mac metrics agent".into()),
        _ => return Err(format!("unknown job {kind}")),
    };

    // one job per VM at a time (two creates of the same VM would fight)
    let vm = if name.is_empty() { None } else { Some(name.clone()) };
    {
        let jobs = state.jobs.lock().unwrap();
        if let Some(j) = jobs.values().find(|j| {
            j.finished.is_none() && j.kind != "container" && kind != "container" && (j.vm == vm || j.kind == "setup" || kind == "setup")
        }) {
            return Err(format!("Wait for “{}” to finish first", j.title));
        }
    }

    let id = {
        let mut n = state.next_job.lock().unwrap();
        *n += 1;
        format!("job-{}-{}", now(), *n)
    };
    let mut child = state.cli_command(&args, &env).spawn().map_err(|e| format!("can't run macloud: {e}"))?;
    if let Some(mut si) = child.stdin.take() {
        if let Some(s) = &stdin {
            let _ = si.write_all(s.as_bytes());
            let _ = si.write_all(b"\n");
        }
        // dropped here: the CLI sees end-of-input and never waits for a keyboard
    }
    state.jobs.lock().unwrap().insert(
        id.clone(),
        Job { id: id.clone(), kind: kind.clone(), title: title.clone(), vm, started: now(), finished: None, code: None, lines: vec![], events: vec![] },
    );
    let _ = app.emit("job-started", json!({"id": id, "title": title, "kind": kind}));

    let mut readers = vec![];
    for stream in [child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>)]
        .into_iter()
        .flatten()
    {
        let jobs = state.jobs.clone();
        let app = app.clone();
        let id = id.clone();
        readers.push(thread::spawn(move || read_stream(stream, jobs, app, id)));
    }
    let jobs = state.jobs.clone();
    let app2 = app.clone();
    let id2 = id.clone();
    thread::spawn(move || {
        for r in readers {
            let _ = r.join();
        }
        let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(-1);
        if let Some(j) = jobs.lock().unwrap().get_mut(&id2) {
            j.finished = Some(now());
            j.code = Some(code);
        }
        let _ = app2.emit("job-done", json!({"id": id2, "code": code}));
    });
    Ok(id)
}

/// Split output on \n and \r (progress lines), strip colours, turn "@@{json}" lines into events.
fn read_stream(mut s: Box<dyn Read + Send>, jobs: Arc<Mutex<HashMap<String, Job>>>, app: AppHandle, id: String) {
    let mut buf = [0u8; 8192];
    let mut pending: Vec<u8> = vec![];
    let flush = |raw: &[u8]| {
        let line = strip_ansi(&String::from_utf8_lossy(raw)).trim_end().to_string();
        if line.trim().is_empty() {
            return;
        }
        if let Some(js) = line.strip_prefix("@@") {
            if let Ok(ev) = serde_json::from_str::<Value>(js) {
                if let Some(j) = jobs.lock().unwrap().get_mut(&id) {
                    j.events.push(ev.clone());
                }
                let _ = app.emit("job-event", json!({"id": id, "event": ev}));
            }
            return;
        }
        if let Some(j) = jobs.lock().unwrap().get_mut(&id) {
            j.lines.push(line.clone());
            if j.lines.len() > MAX_JOB_LINES {
                let cut = j.lines.len() - MAX_JOB_LINES;
                j.lines.drain(0..cut);
            }
        }
        let _ = app.emit("job-line", json!({"id": id, "line": line}));
    };
    loop {
        match s.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                for &b in &buf[..n] {
                    if b == b'\n' || b == b'\r' {
                        flush(&pending);
                        pending.clear();
                    } else {
                        pending.push(b);
                    }
                }
            }
        }
    }
    if !pending.is_empty() {
        flush(&pending);
    }
}

#[tauri::command]
fn jobs(state: AppState) -> Vec<JobSummary> {
    let mut v: Vec<JobSummary> = state
        .jobs
        .lock()
        .unwrap()
        .values()
        .map(|j| JobSummary {
            id: j.id.clone(),
            kind: j.kind.clone(),
            title: j.title.clone(),
            vm: j.vm.clone(),
            started: j.started,
            finished: j.finished,
            code: j.code,
            last_line: j.lines.last().cloned(),
            last_event: j.events.last().cloned(),
        })
        .collect();
    v.sort_by_key(|j| std::cmp::Reverse(j.started));
    v
}

#[tauri::command]
fn job(state: AppState, id: String) -> Option<Job> {
    state.jobs.lock().unwrap().get(&id).cloned()
}

// ---------------------------------------------------------------------------------------------
// commands: open things

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) || url.contains(char::is_whitespace) {
        return Err("only http(s) links".into());
    }
    Command::new("/usr/bin/open").arg(&url).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Terminal.app with `macloud ssh <vm>`
#[tauri::command]
fn open_ssh(state: AppState, name: String) -> Result<(), String> {
    if !valid_name(&name) {
        return Err("bad node name".into());
    }
    let cli = state.cli.lock().unwrap().to_string_lossy().replace('\'', "");
    let home = state.macloud_home().to_string_lossy().replace('\'', "");
    let cmd = format!("MACLOUD_HOME='{home}' '{cli}' ssh {name}");
    let script = format!("tell application \"Terminal\"\n activate\n do script \"{}\"\nend tell", cmd.replace('\\', "\\\\").replace('"', "\\\""));
    Command::new("/usr/bin/osascript").arg("-e").arg(script).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
fn reveal_config(state: AppState) -> Result<(), String> {
    Command::new("/usr/bin/open").arg(state.macloud_home()).spawn().map(|_| ()).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------------------------

pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let settings_path = app
                .path()
                .app_config_dir()
                .unwrap_or_else(|_| home().join(".macloud"))
                .join("settings.json");
            let settings: Settings = fs::read(&settings_path)
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default();
            let cli = install_cli(app);
            let mut sys = sysinfo::System::new().ok();
            if let Some(s) = sys.as_mut() {
                s.refresh_cpu_usage();
            }
            app.manage(App {
                settings: Mutex::new(settings),
                settings_path,
                cli: Mutex::new(cli),
                sys: Mutex::new(sys),
                jobs: Arc::new(Mutex::new(HashMap::new())),
                next_job: Mutex::new(0),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            detect_homes,
            use_home,
            overview,
            mac_stats,
            cf_check,
            save_config,
            capture,
            vm_stats,
            vm_size,
            vm_history,
            vm_logs,
            coolify_servers,
            public_admin_status,
            start_job,
            jobs,
            job,
            open_url,
            open_ssh,
            reveal_config
        ])
        .run(tauri::generate_context!())
        .expect("error while running macloud");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_domains() {
        assert!(valid_name("cloud-node-01"));
        assert!(!valid_name("-x"));
        assert!(!valid_name("a b"));
        assert!(!valid_name("a;rm"));
        assert!(valid_domain("app1.com"));
        assert!(valid_domain("vm1.example.co.uk"));
        assert!(!valid_domain("app1"));
        assert!(!valid_domain("-a.com"));
        assert!(!valid_domain("a..com"));
        assert!(!valid_domain("a.com; rm -rf"));
        assert!(valid_account("0123456789abcdef0123456789ABCDEF"));
        assert!(!valid_account("acc1"));
        assert!(!valid_account("0123456789abcdef0123456789abcdeg"));
        assert!(valid_container("coolify-proxy"));
        assert!(valid_container("app_web.1"));
        assert!(!valid_container("a;b"));
        assert!(!valid_container("-x"));
        assert!(valid_unit("ssh.service"));
        assert!(valid_unit("getty@tty1.service"));
        assert!(!valid_unit("a b"));
        assert!(valid_key("TUNNEL_DOMAIN"));
        assert!(!valid_key("tunnel"));
        assert!(!valid_key("A=B"));
    }

    #[test]
    fn ansi() {
        assert_eq!(strip_ansi("\u{1b}[1;32m ✓\u{1b}[0m ok"), " ✓ ok");
    }
}
