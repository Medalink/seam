use std::ffi::OsString;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tauri::{AppHandle, Manager};

const DATA_DIR: &str = "SEAM_DATA_DIR";
const MAX_PROJECT_BYTES: usize = 16 * 1024 * 1024;
const MAX_THUMBNAIL_CHARS: usize = 256 * 1024;
const NUMBERS: [&str; 6] = [
    "widthCm",
    "heightCm",
    "momme",
    "folds",
    "layers",
    "appliedMl",
];
const MISSING: &str = "No saved project has that id.";

pub fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(dir) = std::env::var_os(DATA_DIR).filter(|dir| !dir.is_empty()) {
        return Ok(PathBuf::from(dir));
    }
    app.path()
        .app_local_data_dir()
        .map_err(|error| format!("The app data folder is unavailable: {error}"))
}

fn projects_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("projects"))
}

fn valid_id(id: &str) -> bool {
    id.strip_prefix("seam-").is_some_and(|rest| {
        (4..=59).contains(&rest.len())
            && rest
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    })
}

fn project_file(app: &AppHandle, id: &str, suffix: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err("Project ids start with seam- followed by 4 to 59 lowercase letters, digits and hyphens.".into());
    }
    Ok(projects_dir(app)?.join(format!("{id}{suffix}")))
}

pub fn write_atomic(file: &Path, data: &[u8]) -> Result<(), String> {
    let folder = file.parent().ok_or("The data folder is missing.")?;
    fs::create_dir_all(folder).map_err(|error| error.to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos());
    let mut temp = OsString::from(file);
    temp.push(format!(".{}-{stamp}.tmp", std::process::id()));
    let temp = PathBuf::from(temp);
    let written = fs::write(&temp, data).and_then(|()| fs::rename(&temp, file));
    if written.is_err() {
        let _ = fs::remove_file(&temp);
    }
    written.map_err(|error| error.to_string())
}

fn civil_date(days: u64) -> (u64, u64, u64) {
    let shifted = days + 719_468;
    let era = shifted / 146_097;
    let day_of_era = shifted - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    };
    (year_of_era + era * 400 + u64::from(month <= 2), month, day)
}

fn iso_now() -> String {
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let seconds = elapsed.as_secs();
    let (year, month, day) = civil_date(seconds / 86_400);
    let clock = seconds % 86_400;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        clock / 3600,
        clock % 3600 / 60,
        clock % 60,
        elapsed.subsec_millis()
    )
}

fn text(meta: &Value, key: &str, limit: usize) -> String {
    meta.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .chars()
        .take(limit)
        .collect()
}

fn project_meta(id: &str, meta: Option<&Value>) -> Result<Value, String> {
    let meta = meta
        .filter(|meta| meta.is_object())
        .ok_or("Send the project meta as an object.")?;
    let name = text(meta, "name", 80);
    if name.is_empty() {
        return Err("Name the project.".into());
    }
    let thumbnail = meta
        .get("thumbnail")
        .and_then(Value::as_str)
        .filter(|image| image.starts_with("data:image/") && image.len() <= MAX_THUMBNAIL_CHARS)
        .unwrap_or_default();
    let mut normalized = json!({
        "id": id,
        "name": name,
        "updatedAt": iso_now(),
        "weave": text(meta, "weave", 40),
        "thumbnail": thumbnail,
    });
    for key in NUMBERS {
        let number = meta
            .get(key)
            .filter(|value| value.is_number())
            .cloned()
            .unwrap_or_else(|| json!(0));
        normalized[key] = number;
    }
    Ok(normalized)
}

fn updated_at(meta: &Value) -> &str {
    meta.get("updatedAt")
        .and_then(Value::as_str)
        .unwrap_or_default()
}

#[tauri::command]
pub async fn seam_projects_list(app: AppHandle) -> Result<Value, String> {
    let entries = match fs::read_dir(projects_dir(&app)?) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(json!({ "projects": [] })),
        Err(error) => return Err(error.to_string()),
    };
    let mut projects: Vec<Value> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".meta.json"))
        .filter_map(|entry| fs::read_to_string(entry.path()).ok())
        .filter_map(|saved| serde_json::from_str::<Value>(&saved).ok())
        .filter(|meta| meta.get("id").and_then(Value::as_str).is_some_and(valid_id))
        .collect();
    projects.sort_by(|a, b| updated_at(b).cmp(updated_at(a)));
    Ok(json!({ "projects": projects }))
}

#[tauri::command]
pub async fn seam_project_get(app: AppHandle, id: String) -> Result<Value, String> {
    let saved = fs::read_to_string(project_file(&app, &id, ".json")?).map_err(|error| {
        if error.kind() == ErrorKind::NotFound {
            MISSING.to_owned()
        } else {
            error.to_string()
        }
    })?;
    serde_json::from_str(&saved).map_err(|_| "The saved project is not valid JSON.".to_owned())
}

#[tauri::command]
pub async fn seam_project_save(
    app: AppHandle,
    id: String,
    payload: Value,
) -> Result<Value, String> {
    let Value::Object(mut payload) = payload else {
        return Err("Send the project as an object.".into());
    };
    let state = payload
        .remove("state")
        .filter(Value::is_object)
        .ok_or("Send the project state as an object.")?;
    let meta = project_meta(&id, payload.get("meta"))?;
    let project = json!({ "meta": meta, "state": state }).to_string();
    if project.len() > MAX_PROJECT_BYTES {
        return Err("The project is larger than 16 MiB.".into());
    }
    write_atomic(&project_file(&app, &id, ".json")?, project.as_bytes())?;
    write_atomic(
        &project_file(&app, &id, ".meta.json")?,
        meta.to_string().as_bytes(),
    )?;
    Ok(json!({ "ok": true, "meta": meta }))
}

#[tauri::command]
pub async fn seam_project_delete(app: AppHandle, id: String) -> Result<Value, String> {
    let mut removed = false;
    for suffix in [".meta.json", ".json"] {
        match fs::remove_file(project_file(&app, &id, suffix)?) {
            Ok(()) => removed = true,
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    if !removed {
        return Err(MISSING.into());
    }
    Ok(json!({ "ok": true }))
}
