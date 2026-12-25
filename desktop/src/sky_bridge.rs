use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use serde_json::{Map, Value, json};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::projects::{data_dir, write_atomic};

const SKY_PORT: u16 = 47321;
const SKY_HOST: &str = "127.0.0.1:47321";
const PAGE_ORIGIN: &str = "http://127.0.0.1:4390";
const CONNECT_TIMEOUT: Duration = Duration::from_millis(1500);
const STREAM_IDLE: Duration = Duration::from_secs(45);
const MAX_STATUS_BYTES: u64 = 64 * 1024;
const MAX_LINE_BYTES: u64 = 64 * 1024;
const MAX_EVENT_BYTES: usize = 256 * 1024;
const LAUNCH_MODE: &str = "SEAM_SKY_LAUNCH";
const PATH_ENV: &str = "SEAM_SKY_PATH";
const EVENT: &str = "seam:sky-event";
#[cfg(windows)]
const SKY_BINARY: &str = "sky.exe";
#[cfg(not(windows))]
const SKY_BINARY: &str = "sky";

#[derive(Default)]
struct Link {
    stop: AtomicBool,
    socket: Mutex<Option<TcpStream>>,
}

impl Link {
    fn stop(&self) {
        self.stop.store(true, Ordering::Release);
        let socket = self
            .socket
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(socket) = socket {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }

    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Acquire)
    }
}

#[derive(Default)]
pub struct SkyStreams(Mutex<HashMap<u64, Arc<Link>>>);

impl SkyStreams {
    fn links(&self) -> std::sync::MutexGuard<'_, HashMap<u64, Arc<Link>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn finish(&self, id: u64, link: &Arc<Link>) -> bool {
        let mut links = self.links();
        if links
            .get(&id)
            .is_some_and(|current| Arc::ptr_eq(current, link))
        {
            links.remove(&id);
        }
        !link.stopped()
    }
}

pub fn stop_all(app: &AppHandle) {
    let links: Vec<_> = app.state::<SkyStreams>().links().drain().collect();
    for (_, link) in links {
        link.stop();
    }
}

fn config_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("config.json"))
}

fn read_config(app: &AppHandle) -> Result<Map<String, Value>, String> {
    match fs::read_to_string(config_file(app)?) {
        Ok(saved) => Ok(match serde_json::from_str(&saved) {
            Ok(Value::Object(config)) => config,
            _ => Map::new(),
        }),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(error.to_string()),
    }
}

fn is_sky_binary(path: &Path) -> bool {
    let named = path
        .file_name()
        .and_then(OsStr::to_str)
        .is_some_and(|name| {
            name == SKY_BINARY || (cfg!(windows) && name.eq_ignore_ascii_case(SKY_BINARY))
        });
    path.is_absolute() && named && fs::metadata(path).is_ok_and(|meta| meta.is_file())
}

fn candidates(saved: &str) -> Vec<PathBuf> {
    let mut list = Vec::new();
    if !saved.is_empty() {
        list.push(PathBuf::from(saved));
    }
    if let Some(env) = std::env::var_os(PATH_ENV).filter(|path| !path.is_empty()) {
        list.push(PathBuf::from(env));
    }
    if cfg!(windows)
        && let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    {
        list.push(local.join("Programs").join("Sky").join("sky.exe"));
        list.push(local.join("Sky").join("sky.exe"));
    }
    list
}

fn sky_config(app: &AppHandle) -> Result<(Value, Option<PathBuf>), String> {
    let config = read_config(app)?;
    let configured = config
        .get("skyPath")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let found: Vec<(PathBuf, bool)> = candidates(configured)
        .into_iter()
        .map(|path| {
            let exists = is_sky_binary(&path);
            (path, exists)
        })
        .collect();
    let resolved = found
        .iter()
        .find(|(_, exists)| *exists)
        .map(|(path, _)| path.clone());
    let report = json!({
        "configuredPath": configured,
        "resolvedPath": resolved.as_ref().map(|path| path.to_string_lossy()),
        "exists": resolved.is_some(),
        "candidates": found
            .iter()
            .map(|(path, exists)| json!({ "path": path.to_string_lossy(), "exists": exists }))
            .collect::<Vec<_>>(),
    });
    Ok((report, resolved))
}

#[tauri::command]
pub async fn seam_sky_config(app: AppHandle) -> Result<Value, String> {
    sky_config(&app).map(|(report, _)| report)
}

#[tauri::command]
pub async fn seam_sky_set_config(app: AppHandle, path: String) -> Result<Value, String> {
    let path = path.trim();
    if !path.is_empty() && !is_sky_binary(Path::new(path)) {
        return Err(format!(
            "Choose the {SKY_BINARY} file of an installed or built Sky app, as a full path."
        ));
    }
    let mut config = read_config(&app)?;
    if path.is_empty() {
        config.remove("skyPath");
    } else {
        config.insert("skyPath".into(), json!(path));
    }
    let saved = serde_json::to_string_pretty(&config).map_err(|error| error.to_string())?;
    write_atomic(&config_file(&app)?, saved.as_bytes())?;
    sky_config(&app).map(|(report, _)| report)
}

#[tauri::command]
pub async fn seam_sky_launch(app: AppHandle) -> Result<Value, String> {
    let (_, resolved) = sky_config(&app)?;
    let path = resolved.ok_or("Sky binary not found. Set its path in Settings.")?;
    let shown = path.to_string_lossy().into_owned();
    if std::env::var(LAUNCH_MODE).is_ok_and(|mode| mode == "dry") {
        return Ok(json!({ "ok": true, "path": shown, "dryRun": true }));
    }
    let mut command = Command::new(&path);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(folder) = path.parent() {
        command.current_dir(folder);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    command
        .spawn()
        .map(drop)
        .map_err(|error| format!("Sky did not start: {error}"))?;
    Ok(json!({ "ok": true, "path": shown }))
}

fn open_sky(path: &str, accept: &str, idle: Duration) -> Result<TcpStream, String> {
    let address = SocketAddr::from(([127, 0, 0, 1], SKY_PORT));
    let mut socket = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT)
        .map_err(|error| format!("Sky is not answering: {error}"))?;
    socket
        .set_read_timeout(Some(idle))
        .and_then(|()| socket.set_write_timeout(Some(CONNECT_TIMEOUT)))
        .map_err(|error| error.to_string())?;
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {SKY_HOST}\r\nOrigin: {PAGE_ORIGIN}\r\nAccept: {accept}\r\nConnection: close\r\n\r\n"
    );
    socket
        .write_all(request.as_bytes())
        .map_err(|error| error.to_string())?;
    Ok(socket)
}

fn accepted(status_line: &str) -> Result<(), String> {
    if status_line.split(' ').nth(1) == Some("200") {
        Ok(())
    } else {
        Err(format!("Sky answered {}.", status_line.trim()))
    }
}

fn probe() -> Result<Value, String> {
    let socket = open_sky("/status", "application/json", CONNECT_TIMEOUT)?;
    let mut reply = Vec::new();
    socket
        .take(MAX_STATUS_BYTES)
        .read_to_end(&mut reply)
        .map_err(|error| error.to_string())?;
    let reply = String::from_utf8_lossy(&reply);
    let (head, body) = reply
        .split_once("\r\n\r\n")
        .ok_or("Sky sent an incomplete reply.")?;
    accepted(head.lines().next().unwrap_or_default())?;
    serde_json::from_str(body).map_err(|_| "Sky sent a status this app cannot read.".to_owned())
}

#[tauri::command]
pub async fn seam_sky_probe() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(probe)
        .await
        .map_err(|error| error.to_string())?
}

fn forward(app: &AppHandle, id: u64, name: &str, data: &str) {
    let data = serde_json::from_str(data).unwrap_or_else(|_| Value::String(data.to_owned()));
    let _ = app.emit_to(
        "main",
        EVENT,
        json!({ "stream": id, "event": name, "data": data }),
    );
}

fn read_line<'a>(
    reader: &mut BufReader<TcpStream>,
    line: &'a mut Vec<u8>,
) -> Result<Option<&'a str>, String> {
    line.clear();
    let read = reader
        .by_ref()
        .take(MAX_LINE_BYTES + 1)
        .read_until(b'\n', line)
        .map_err(|error| error.to_string())?;
    if read == 0 || read as u64 > MAX_LINE_BYTES {
        return Ok(None);
    }
    Ok(std::str::from_utf8(line).ok())
}

fn pump(app: &AppHandle, id: u64, link: &Link, aspect: f64) -> Result<(), String> {
    let socket = open_sky(
        &format!("/events?aspect={aspect:.4}"),
        "text/event-stream",
        STREAM_IDLE,
    )?;
    *link.socket.lock().unwrap_or_else(PoisonError::into_inner) =
        Some(socket.try_clone().map_err(|error| error.to_string())?);
    if link.stopped() {
        let _ = socket.shutdown(Shutdown::Both);
        return Ok(());
    }
    let mut reader = BufReader::new(socket);
    let mut line = Vec::new();
    accepted(read_line(&mut reader, &mut line)?.unwrap_or_default())?;
    while read_line(&mut reader, &mut line)?.is_some_and(|header| !header.trim_end().is_empty()) {}
    let mut name = String::from("message");
    let mut data = String::new();
    while !link.stopped() {
        let Some(field) = read_line(&mut reader, &mut line)? else {
            break;
        };
        let field = field.trim_end_matches(['\r', '\n']);
        if field.is_empty() {
            if !data.is_empty() {
                forward(app, id, &name, &data);
            }
            name.replace_range(.., "message");
            data.clear();
        } else if let Some(value) = field.strip_prefix("event:") {
            value.trim_start().clone_into(&mut name);
        } else if let Some(value) = field.strip_prefix("data:") {
            let value = value.strip_prefix(' ').unwrap_or(value);
            if data.len() + value.len() + 1 > MAX_EVENT_BYTES {
                break;
            }
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(value);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn seam_sky_attach(
    app: AppHandle,
    streams: State<'_, SkyStreams>,
    stream: u64,
    aspect: f64,
) -> Result<(), String> {
    if !aspect.is_finite() || aspect <= 0. {
        return Err("Send the canvas aspect as a positive number.".into());
    }
    let link = Arc::new(Link::default());
    let previous = streams.links().insert(stream, Arc::clone(&link));
    if let Some(previous) = previous {
        previous.stop();
    }
    let aspect = aspect.clamp(0.1, 10.);
    let worker = Arc::clone(&link);
    let spawned = std::thread::Builder::new()
        .name("sky-bridge".into())
        .spawn(move || {
            let ended = pump(&app, stream, &worker, aspect);
            if app.state::<SkyStreams>().finish(stream, &worker) {
                let reason = ended
                    .err()
                    .unwrap_or_else(|| "Sky closed the pen stream.".into());
                forward(
                    &app,
                    stream,
                    "closed",
                    &json!({ "reason": reason }).to_string(),
                );
            }
        });
    if let Err(error) = spawned {
        streams.links().remove(&stream);
        return Err(error.to_string());
    }
    Ok(())
}

#[tauri::command]
pub fn seam_sky_detach(streams: State<'_, SkyStreams>, stream: Option<u64>) {
    let stopped: Vec<Arc<Link>> = {
        let mut links = streams.links();
        match stream {
            Some(id) => links.remove(&id).into_iter().collect(),
            None => links.drain().map(|(_, link)| link).collect(),
        }
    };
    for link in stopped {
        link.stop();
    }
}
