use crate::service::*;
use anyhow::{Context, Result, bail, ensure};
use nsh_updater::{
    Available, Config,
    install::{Installation, Staged},
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

pub const BUNDLE: &str = "com.iris.nsh.rust";
pub const VERSION: &str = match option_env!("IRIS_VERSION") {
    Some(v) => v,
    None => env!("CARGO_PKG_VERSION"),
};

#[derive(Default)]
pub struct Updates {
    state: Mutex<Value>,
    candidate: Mutex<Option<Available>>,
    staged: Mutex<Option<Staged>>,
}
fn resources() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let bundle = exe.parent()?.parent()?.parent()?;
    if bundle.extension()?.to_str()? != "app" {
        return None;
    }
    Some(bundle.join("Contents/Resources/nsh"))
}
fn config() -> Option<(Config, Installation)> {
    let bytes = fs::read(resources()?.join("assets").join(nsh_updater::CONFIG_ASSET)).ok()?;
    let config = Config::parse(&bytes).ok()?;
    if config.id != BUNDLE || config.public_key.as_ref()?.is_empty() || config.version != VERSION {
        return None;
    }
    let app = Installation::current(BUNDLE, &bytes)?;
    Some((config, app))
}
fn get(url: &str) -> Result<reqwest::blocking::Response> {
    let http = reqwest::blocking::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(90))
        .user_agent("Iris")
        .build()?;
    Ok(http
        .get(url)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.without_url())?)
}
impl App {
    fn publish(&self, status: &str, manual: bool, extra: Value) -> Value {
        let mut state = json!({"status":status,"currentVersion":VERSION,"manualCheck":manual});
        if let Value::Object(fields) = extra {
            state.as_object_mut().unwrap().extend(fields)
        }
        *self.updates.state.lock() = state.clone();
        self.event("update:state", state.clone());
        state
    }
    fn check_updates(&self, manual: bool) -> Json {
        let previous = self.updates.state.lock().clone();
        if matches!(
            string(&previous["status"]),
            "downloading" | "checking" | "ready"
        ) {
            return Ok(previous);
        }
        let Some((config, app)) = config() else {
            return Ok(self.publish(
                "disabled",
                manual,
                json!({"disabledReason":"not_configured"}),
            ));
        };
        if !app.can_install() {
            return Ok(self.publish(
                "disabled",
                manual,
                json!({"disabledReason":"readonly_location"}),
            ));
        }
        self.publish("checking", manual, Value::Null);
        let mut manifest = vec![];
        let mut signature = vec![];
        get(&config.manifest_url())?
            .take(2 << 20)
            .read_to_end(&mut manifest)?;
        get(&config.signature_url().context("Missing signature URL")?)?
            .take(4096)
            .read_to_end(&mut signature)?;
        let update = config.check(&manifest, Some(&signature), &nsh_updater::platform())?;
        *self.updates.candidate.lock() = update.clone();
        Ok(if let Some(info) = update {
            self.publish("available",manual,json!({"latestVersion":info.version,"releaseNotes":info.notes.unwrap_or_default(),"totalBytes":info.size.unwrap_or_default()}))
        } else {
            self.publish("idle", manual, Value::Null)
        })
    }
    fn stage_update(&self, info: Available) -> Result<()> {
        let (_, app) = config().context("No trusted update source")?;
        let mut download = nsh_updater::Download::new(
            info.sha256.as_deref().context("No archive hash")?,
            info.size,
        );
        let mut file = tempfile::NamedTempFile::new()?;
        let mut response = get(&info.url)?;
        let mut buf = [0u8; 65536];
        let mut total = 0u64;
        loop {
            let n = response.read(&mut buf)?;
            if n == 0 {
                break;
            }
            total += n as u64;
            ensure!(total <= 512 << 20, "Update too large");
            download.update(&buf[..n])?;
            file.write_all(&buf[..n])?;
            if total % 1048576 < n as u64 {
                self.publish("downloading",true,json!({"latestVersion":info.version,"downloadedBytes":total,"totalBytes":info.size.unwrap_or(0),
          "progress":info.size.filter(|n|*n>0).map(|n|total as f64/n as f64).unwrap_or(0.)}));
            }
        }
        download.finish()?;
        file.flush()?;
        *self.updates.staged.lock() = Some(app.stage(file.path())?);
        self.publish(
            "ready",
            true,
            json!({"latestVersion":info.version,"progress":1.0}),
        );
        Ok(())
    }
    pub fn start_updates(self: &Arc<Self>) {
        if config().is_none() {
            return;
        }
        let weak = Arc::downgrade(self);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(15));
            while let Some(app) = weak.upgrade() {
                let _ = app.platform_call(Method::CheckForUpdates, &[json!(false)]);
                drop(app);
                std::thread::sleep(Duration::from_secs(1800))
            }
        });
    }
    pub fn platform_call(self: &Arc<Self>, op: Method, a: &[Value]) -> Json {
        use Method::*;
        match op {
            GetUpdateState => {
                let value = self.updates.state.lock().clone();
                if !value.is_null() {
                    return Ok(value);
                }
                if config().is_none() {
                    Ok(
                        json!({"status":"disabled","currentVersion":VERSION,"disabledReason":"not_configured"}),
                    )
                } else {
                    Ok(json!({"status":"idle","currentVersion":VERSION}))
                }
            }
            CheckForUpdates => {
                let manual = flag(&a[0]);
                Ok(self.check_updates(manual).unwrap_or_else(|e| {
                    self.publish("error", manual, json!({"error":e.to_string()}))
                }))
            }
            StartUpdateDownload => {
                let info = self
                    .updates
                    .candidate
                    .lock()
                    .take()
                    .context("No new version available")?;
                self.publish(
                    "downloading",
                    true,
                    json!({"latestVersion":info.version,"progress":0.0}),
                );
                let app = self.clone();
                std::thread::spawn(move || {
                    if let Err(e) = app.stage_update(info) {
                        app.publish("error", true, json!({"error":e.to_string()}));
                    }
                });
                Ok(Value::Null)
            }
            RelaunchToUpdate => {
                ensure!(self.agents_idle(), "Stop running agents before updating");
                self.updates
                    .staged
                    .lock()
                    .take()
                    .context("Update is not ready")?
                    .finish()?;
                self.event("iris:restart", Value::Null);
                Ok(Value::Null)
            }
            GetDefaultMarkdownAppStatus | SetDefaultMarkdownApp | RestoreDefaultMarkdownApp => {
                self.association(op)
            }
            _ => unreachable!(),
        }
    }
    #[cfg(not(target_os = "macos"))]
    fn association(&self, op: Method) -> Json {
        ensure!(op == Method::GetDefaultMarkdownAppStatus, "macOS required");
        Ok(
            json!({"supported":false,"canSet":false,"isDefault":false,"bundleId":"","currentHandlerName":"","currentHandlerId":""}),
        )
    }
    #[cfg(target_os = "macos")]
    fn association(&self, op: Method) -> Json {
        use core_foundation::{
            base::TCFType,
            string::{CFString, CFStringRef},
        };
        #[link(name = "CoreServices", kind = "framework")]
        unsafe extern "C" {
            fn LSCopyDefaultRoleHandlerForContentType(uti: CFStringRef, roles: u32) -> CFStringRef;
            fn LSSetDefaultRoleHandlerForContentType(
                uti: CFStringRef,
                roles: u32,
                id: CFStringRef,
            ) -> i32;
            fn UTTypeCreatePreferredIdentifierForTag(
                class: CFStringRef,
                tag: CFStringRef,
                conforms: CFStringRef,
            ) -> CFStringRef;
        }
        let class = CFString::new("public.filename-extension");
        let md = CFString::new("md");
        // Both Create and Copy functions return owned strings. Keep the Rust
        // wrappers alive for every call that borrows their CF pointers.
        let uti = unsafe {
            let raw = UTTypeCreatePreferredIdentifierForTag(
                class.as_concrete_TypeRef(),
                md.as_concrete_TypeRef(),
                std::ptr::null(),
            );
            if raw.is_null() {
                CFString::new("net.daringfireball.markdown")
            } else {
                CFString::wrap_under_create_rule(raw)
            }
        };
        let query = || unsafe {
            let raw = LSCopyDefaultRoleHandlerForContentType(uti.as_concrete_TypeRef(), u32::MAX);
            if raw.is_null() {
                String::new()
            } else {
                CFString::wrap_under_create_rule(raw).to_string()
            }
        };
        let can_set = resources().is_some();
        if op != Method::GetDefaultMarkdownAppStatus {
            ensure!(can_set, "Run the packaged application");
            let current = query();
            let backup = self.config.join("markdown-handler.json");
            let target = if op == Method::SetDefaultMarkdownApp {
                if current != BUNDLE && !current.is_empty() {
                    write_json(&backup, &json!(current))?;
                }
                BUNDLE.into()
            } else {
                ensure!(current == BUNDLE, "Iris is not the current handler");
                read_json(&backup)
                    .ok()
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_else(|| "com.apple.TextEdit".into())
            };
            let target = CFString::new(&target);
            let status = unsafe {
                LSSetDefaultRoleHandlerForContentType(
                    uti.as_concrete_TypeRef(),
                    u32::MAX,
                    target.as_concrete_TypeRef(),
                )
            };
            if status != 0 {
                bail!("Launch Services returned {status}")
            }
        }
        let current = query();
        let result = json!({"supported":true,"canSet":can_set,"isDefault":current==BUNDLE,"bundleId":BUNDLE,
         "currentHandlerId":current,"currentHandlerName":current.rsplit('.').next().unwrap_or("")});
        if op != Method::GetDefaultMarkdownAppStatus {
            self.event("default-app:changed", json!({"status":result}));
        }
        Ok(result)
    }
}
