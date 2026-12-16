//! Protocol v1 endpoints for the browser extension's native host.

use crate::auth::{constant_time_eq, random_token};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::routing::{get, post};
use axum::{Json, Router};
use prism_core::ipc::{CHALLENGE_HEADER, IpcHandler, IpcInfo, health_proof};
use prism_core::manager::Core;
use serde_json::{Value, json};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Clone)]
pub struct IpcAuth {
    token: Arc<String>,
    file: PathBuf,
    publish_file: bool,
    published: bool,
}

impl IpcAuth {
    /// An env token is shared with the extension, which already knows the server URL;
    /// it must never overwrite or delete the desktop app's `ipc.json`.
    pub fn new(file: PathBuf, env_token: Option<&str>) -> Self {
        Self {
            token: Arc::new(env_token.map(str::to_owned).unwrap_or_else(random_token)),
            file,
            publish_file: env_token.is_none(),
            published: false,
        }
    }

    pub fn file(&self) -> &Path {
        &self.file
    }

    /// Publish the host-visible address once the listener is bound.
    pub fn publish(&mut self, port: u16) -> io::Result<()> {
        if !self.publish_file {
            return Ok(());
        }
        let info = IpcInfo {
            port,
            token: self.token.to_string(),
            pid: std::process::id(),
            version: env!("CARGO_PKG_VERSION").into(),
            // `/v1/health` proves it holds the token, as the desktop app does.
            challenge: true,
        };
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = self.file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&info)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        }
        std::fs::rename(&tmp, &self.file)?;
        self.published = true;
        Ok(())
    }

    pub fn authorized(&self, headers: &HeaderMap) -> bool {
        let Some(value) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) else {
            return false;
        };
        let Some(given) = value.strip_prefix("Bearer ") else {
            return false;
        };
        constant_time_eq(given.trim().as_bytes(), self.token.as_bytes())
    }
}

impl Drop for IpcAuth {
    fn drop(&mut self) {
        // Only remove a file we actually wrote, and only while it is still ours.
        if self.published
            && let Ok(bytes) = std::fs::read(&self.file)
            && let Ok(info) = serde_json::from_slice::<IpcInfo>(&bytes)
            && info.token == *self.token
        {
            let _ = std::fs::remove_file(&self.file);
        }
    }
}

struct IpcState {
    handler: Core,
    auth: IpcAuth,
}

pub fn router(core: Core, auth: IpcAuth) -> Router {
    Router::new()
        .route("/v1/health", get(health))
        .route("/v1/message", post(message))
        .with_state(Arc::new(IpcState { handler: core, auth }))
}

async fn health(State(state): State<Arc<IpcState>>, headers: HeaderMap) -> Json<Value> {
    let mut body = json!({"ok": true, "app": "prism"});
    // The native host asks with a fresh random challenge before each message: the HMAC under
    // the token shows this server wrote `ipc.json`, not a program that took the port since.
    if let Some(challenge) = headers
        .get(CHALLENGE_HEADER)
        .and_then(|v| v.to_str().ok())
        .filter(|c| !c.is_empty() && c.len() <= 128)
    {
        body["proof"] = Value::String(health_proof(&state.auth.token, challenge));
    }
    Json(body)
}

async fn message(
    State(state): State<Arc<IpcState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    if !state.auth.authorized(&headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"ok": false, "error": {"code": "unauthorized", "message": "bad token"}})),
        );
    }
    let id = body.get("id").cloned();
    let mut reply = state.handler.handle(body).await;
    if let (Some(id), Some(obj)) = (id, reply.as_object_mut()) {
        obj.entry("id").or_insert(id);
    }
    (StatusCode::OK, Json(reply))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publishes_owner_only_info_and_cleans_up_its_own_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("nested").join("ipc.json");
        let mut auth = IpcAuth::new(file.clone(), None);
        assert_eq!(auth.token.len(), 64);
        auth.publish(4321).unwrap();
        let info: IpcInfo = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(info.port, 4321);
        assert_eq!(info.token, *auth.token);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        drop(auth);
        assert!(!file.exists());
    }

    #[test]
    fn env_token_never_publishes_or_deletes_the_desktop_ipc_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("ipc.json");
        let foreign = serde_json::to_vec(&json!({
            "port": 1234, "token": "desktop-token", "pid": 1, "version": "1.0.0"
        })).unwrap();
        std::fs::write(&file, &foreign).unwrap();
        let mut auth = IpcAuth::new(file.clone(), Some("from-env"));
        assert_eq!(auth.token.as_str(), "from-env");
        auth.publish(4321).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), foreign);
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, "Bearer from-env".parse().unwrap());
        assert!(auth.authorized(&headers));
        drop(auth);
        assert!(file.exists());
    }

    #[test]
    fn keeps_a_file_written_by_another_instance() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("ipc.json");
        let mut auth = IpcAuth::new(file.clone(), None);
        auth.publish(1234).unwrap();
        std::fs::write(&file, b"{\"token\":\"somebody-else\"}").unwrap();
        drop(auth);
        assert!(file.exists());
    }

    async fn state(dir: &Path) -> Arc<IpcState> {
        let auth = IpcAuth::new(dir.join("ipc.json"), Some("secret"));
        let core = Core::start(prism_core::manager::CoreOptions {
            data_dir: dir.to_path_buf(),
            ipc: false,
            clipboard: false,
        })
        .await
        .unwrap();
        Arc::new(IpcState { handler: core, auth })
    }

    #[tokio::test]
    async fn health_does_not_disclose_the_version() {
        let dir = tempfile::tempdir().unwrap();
        let body = health(State(state(dir.path()).await), HeaderMap::new()).await;
        assert_eq!(body.0["ok"], true);
        assert_eq!(body.0["app"], "prism");
        assert!(body.0.get("version").is_none());
        assert!(body.0.get("proof").is_none());
    }

    #[tokio::test]
    async fn health_proves_it_holds_the_token() {
        let mut headers = HeaderMap::new();
        headers.insert(CHALLENGE_HEADER, "abc123".parse().unwrap());
        let dir = tempfile::tempdir().unwrap();
        let body = health(State(state(dir.path()).await), headers).await;
        assert_eq!(body.0["proof"], health_proof("secret", "abc123"));
    }
}
