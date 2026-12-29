// Loopback only serves tokenized preview data. The RPC bridge is a WKUserScript
// in the top frame and cannot be called through these URLs.
use crate::service::{hash, pathstr};
use anyhow::{Result, ensure};
use axum::{
    Router,
    body::Body,
    extract::{Path as Params, State},
    http::{HeaderMap, StatusCode, header},
    response::Response,
    routing::get,
};
use parking_lot::{Mutex, RwLock};
use std::{
    collections::HashMap,
    net::TcpListener,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

#[derive(Default)]
pub struct Assets(Mutex<Option<Arc<Server>>>);
struct Server {
    host: String,
    token: String,
    roots: RwLock<HashMap<String, PathBuf>>,
}
impl Assets {
    pub fn url(&self, dir: &Path, path: &str) -> Result<String> {
        let dir = dir.canonicalize()?;
        let file = crate::document::inside(&dir, path, false)?;
        ensure!(file.is_file(), "Expected file");
        let mut state = self.0.lock();
        if state.is_none() {
            let listener = TcpListener::bind(("127.0.0.1", 0))?;
            listener.set_nonblocking(true)?;
            let server = Arc::new(Server {
                host: listener.local_addr()?.to_string(),
                token: hex::encode(rand::random::<[u8; 32]>()),
                roots: Default::default(),
            });
            let router = Router::new()
                .route("/v/{key}/{root}/{*file}", get(serve))
                .with_state(server.clone());
            std::thread::Builder::new()
                .name("iris-preview".into())
                .spawn(move || {
                    tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap()
                        .block_on(async {
                            let socket = tokio::net::TcpListener::from_std(listener).unwrap();
                            let _ = axum::serve(socket, router).await;
                        });
                })?;
            *state = Some(server);
        }
        let server = state.as_ref().unwrap();
        let key = hash(pathstr(&dir));
        server.roots.write().insert(key.clone(), dir);
        let mut url = url::Url::parse(&format!(
            "http://{}/v/{}/{}",
            server.host, server.token, key
        ))?;
        url.path_segments_mut()
            .unwrap()
            .extend(path.split('/').filter(|x| !x.is_empty() && *x != "."));
        Ok(url.to_string())
    }
    pub fn revoke(&self, dir: &Path) {
        if let Some(server) = self.0.lock().as_ref() {
            server.roots.write().retain(|_, p| !p.starts_with(dir));
        }
    }
    pub fn owns(&self, url: &url::Url) -> bool {
        self.0.lock().as_ref().is_some_and(|server| {
            url.as_str().contains(&server.token)
                || (url.port()
                    == server
                        .host
                        .split(':')
                        .next_back()
                        .and_then(|v| v.parse().ok())
                    && url.host_str().is_some_and(|s| {
                        s.ends_with("localhost")
                            || s.trim_matches(['[', ']'])
                                .parse::<std::net::IpAddr>()
                                .is_ok_and(|a| a.is_loopback() || a.is_unspecified())
                    }))
        })
    }
}
fn range(value: &str, len: u64) -> Option<(u64, u64)> {
    let (l, r) = value.strip_prefix("bytes=")?.split_once('-')?;
    if len == 0 {
        return None;
    }
    let start = if l.is_empty() {
        len.saturating_sub(r.parse().ok()?)
    } else {
        l.parse().ok()?
    };
    let end = if r.is_empty() || l.is_empty() {
        len - 1
    } else {
        r.parse::<u64>().ok()?.min(len - 1)
    };
    (start <= end).then_some((start, end))
}
async fn serve(
    State(server): State<Arc<Server>>,
    Params((token, key, path)): Params<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let deny = StatusCode::FORBIDDEN;
    if headers.get(header::HOST).and_then(|v| v.to_str().ok()) != Some(&server.host)
        || token != server.token
    {
        return Err(deny);
    }
    let missing = StatusCode::NOT_FOUND;
    let root = server.roots.read().get(&key).cloned().ok_or(missing)?;
    let full = crate::document::inside(&root, &path, false).map_err(|_| missing)?;
    let mut file = tokio::fs::File::open(&full).await.map_err(|_| missing)?;
    let meta = file.metadata().await.map_err(|_| missing)?;
    if !meta.is_file() {
        return Err(missing);
    }
    let len = meta.len();
    let mime = mime_guess::from_path(&full)
        .first_or_octet_stream()
        .to_string();
    let mut res = Response::builder()
        .header(header::CONTENT_TYPE, &mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if mime != "application/pdf" {
        res = res.header(
            header::CONTENT_SECURITY_POLICY,
            "sandbox allow-scripts allow-forms allow-popups",
        );
    }
    let n = if let Some(raw) = headers.get(header::RANGE) {
        let Some((start, end)) = raw.to_str().ok().and_then(|v| range(v, len)) else {
            return Ok(res
                .status(416)
                .header(header::CONTENT_RANGE, format!("bytes */{len}"))
                .body(Body::empty())
                .unwrap());
        };
        file.seek(std::io::SeekFrom::Start(start))
            .await
            .map_err(|_| missing)?;
        res = res
            .status(206)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"));
        end - start + 1
    } else {
        len
    };
    Ok(res
        .header(header::CONTENT_LENGTH, n)
        .body(Body::from_stream(ReaderStream::new(file.take(n))))
        .unwrap())
}
