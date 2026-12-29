use crate::{
    menu,
    service::{App as Service, Cancel},
    system,
};
use futures_channel::mpsc;
use futures_util::StreamExt;
use nsh_core::{
    desktop::{TitleBarOptions, TitleBarStyle, WindowAttributes},
    element::desktop::{current_window, on_app_quit, on_reopen, window},
    prelude::*,
    web_resource::{WebResource, WebResourceRequest},
};
use nsh_platform_macos as platform;
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    path::PathBuf,
    rc::Rc,
    sync::{
        Arc, LazyLock, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::runtime::Runtime;

static DIST: OnceLock<PathBuf> = OnceLock::new();
static RUNTIME: LazyLock<Runtime> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(2)
        .build()
        .unwrap()
});
fn start_url() -> String {
    url::Url::from_file_path(DIST.get().unwrap().join("index.html"))
        .unwrap()
        .into()
}
fn resource(req: WebResourceRequest) {
    let Some(path) = req
        .url()
        .strip_prefix("iris://app/")
        .and_then(|p| p.split(['?', '#']).next())
    else {
        return req.fail();
    };
    let root = DIST.get().unwrap();
    let Ok(path) = root.join(path).canonicalize() else {
        return req.fail();
    };
    if !path.starts_with(root) || !path.is_file() {
        return req.fail();
    }
    let mime = mime_guess::from_path(&path)
        .first_or_octet_stream()
        .to_string();
    RUNTIME.spawn_blocking(move || match std::fs::read(path) {
        Ok(bytes) => req.respond(WebResource::new(mime, bytes)),
        Err(_) => req.fail(),
    });
}

// Large JSON replies take the WKURLSchemeHandler data path. Keys are
// unpredictable and single-use. This route cannot initiate service calls.
type Blobs = parking_lot::Mutex<HashMap<String, (std::time::Instant, Vec<u8>)>>;
static DATA: LazyLock<Blobs> = LazyLock::new(Default::default);
fn transfer(req: WebResourceRequest) {
    if let Some(key) = req.url().strip_prefix("iris-reply://data/")
        && let Some((time, bytes)) = DATA.lock().remove(key)
        && time.elapsed().as_secs() < 60
    {
        req.respond(WebResource::new("application/json", bytes));
    } else {
        req.fail();
    }
}
fn send(view: ElementRef, secret: &str, frame: Value) {
    let start = start_url();
    let mut data = if let Some(body) = frame["encoded"].as_str() {
        format!(r#"{{"id":{},"result":{body}}}"#, frame["id"])
    } else {
        frame.to_string()
    };
    if data.len() > 64 * 1024 {
        let key = hex::encode(rand::random::<[u8; 24]>());
        let mut map = DATA.lock();
        map.retain(|_, (time, _)| time.elapsed().as_secs() < 60);
        if map.len() < 64 {
            map.insert(key.clone(), (std::time::Instant::now(), data.into_bytes()));
            data = json!({"id":frame["id"],"transfer":key}).to_string();
            RUNTIME.spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                DATA.lock().remove(&key);
            });
        }
    }
    let data = json!(data);
    view.inject_java_script(format!(r#"if(location.href.split('#')[0]==="{start}")window.__irisReceive?.("{secret}",JSON.parse({data}));"#));
}
fn surface() -> impl IntoElement {
    let view = element_ref();
    let secret = hex::encode(rand::random::<[u8; 32]>());
    let mut script = include_str!("bridge.js")
        .replace("__IRIS_CHANNEL__", &secret)
        .replace("__IRIS_URL__", &start_url());
    if cfg!(feature = "probe") {
        script.push_str(&std::env::var("IRIS_PROBE").unwrap_or_default());
    }
    let (tx, mut rx) = mpsc::unbounded::<Value>();
    let home = PathBuf::from(std::env::var_os("HOME").expect("HOME"));
    let app = Arc::new(Service::new(home.join(".iris-rust"), tx));
    app.start_updates();
    for arg in std::env::args().skip(1).filter(|a| !a.starts_with('-')) {
        if let Ok(file) = std::fs::canonicalize(arg) {
            app.open(file.to_string_lossy().into_owned());
        }
    }
    let open_app = app.clone();
    spawn(async move {
        loop {
            let paths = next_open_files().await;
            if paths.is_empty() {
                break;
            }
            current_window().show();
            current_window().focus();
            for path in paths {
                open_app.open(path.to_string_lossy().into_owned());
            }
        }
    });
    let calls = Rc::new(RefCell::new(HashMap::<u64, Cancel>::new()));
    let active = calls.clone();
    let channel = secret.clone();
    spawn(async move {
        while let Some(frame) = rx.next().await {
            if frame["event"] == "iris:restart" {
                nsh_core::element::desktop::restart();
                continue;
            }
            if let Some(id) = frame["id"].as_u64()
                && active
                    .borrow_mut()
                    .remove(&id)
                    .is_none_or(|c| c.load(Ordering::Relaxed))
            {
                continue;
            }
            send(view, &channel, frame);
        }
    });
    let drops = app.clone();
    let quitting = Rc::new(Cell::new(false));
    let closing = quitting.clone();
    nsh_core::element::desktop::on_quit_request(move || {
        closing.set(true);
        view.inject_java_script("window.dispatchEvent(new KeyboardEvent('keydown',{key:'w',metaKey:true,bubbles:true,cancelable:true}))");
        let closing = closing.clone();
        set_timeout(std::time::Duration::from_secs(5), move || {
            if closing.replace(false) {
                nsh_core::element::desktop::cancel_quit_request();
            }
        });
    });
    let on_exit = app.clone();
    on_app_quit(move || {
        let a = on_exit.clone();
        async move {
            a.agents.shutdown();
        }
    });
    web_view(start_url())
        .flex_1()
        .element_ref(&view)
        .url_scheme("iris", resource)
        .url_scheme("iris-reply", transfer)
        .allow_navigation(Vec::<String>::new())
        .injected_java_script_before_content(script)
        .on_error(|error: &str| eprintln!("Iris WebView: {error}"))
        .on_file_drop(move |event: &FileDropEvent| {
            let paths: Vec<_> = event
                .uris
                .iter()
                .filter_map(|uri| url::Url::parse(uri).ok()?.to_file_path().ok())
                .collect();
            let (x, y) = event
                .page_position
                .map(|p| (p.x.0, p.y.0))
                .unwrap_or_default();
            drops.event("mygo:file-drop", json!({"paths":paths,"x":x,"y":y}));
        })
        .on_message(move |data: &str| {
            let Ok(frame) = serde_json::from_str::<Value>(data) else {
                return;
            };
            if frame["secret"].as_str() != Some(&secret) {
                return;
            }
            if let Some(id) = frame["cancel"].as_u64() {
                if let Some(c) = calls.borrow_mut().remove(&id) {
                    c.store(true, Ordering::Relaxed);
                }
                return;
            }
            let (Some(id), Some(method), Some(args)) = (
                frame["id"].as_u64(),
                frame["method"].as_str(),
                frame["args"].as_array(),
            ) else {
                return;
            };
            if cfg!(feature = "probe") {
                eprintln!("RPC {method}");
            }
            if let Some(name) = method.strip_prefix("AppService.")
                && let Err(err) = crate::service::Method::parse(name, args)
            {
                send(view, &secret, json!({"id":id,"error":err.to_string()}));
                return;
            }
            if calls.borrow().contains_key(&id) {
                return;
            }
            let cancel = Arc::new(AtomicBool::new(false));
            calls.borrow_mut().insert(id, cancel.clone());
            let app = app.clone();
            let tx = app.events.clone();
            match method {
                "AppService.PickRepoFolder" => {
                    spawn(async move {
                        let response = match file_dialog().open_folder().await {
                            Ok(dir) => json!({"id":id,"result":dir.unwrap_or_default()}),
                            Err(error) => json!({"id":id,"error":error}),
                        };
                        let _ = tx.unbounded_send(response);
                    });
                }
                "AppService.CopyText" => {
                    let text = args
                        .first()
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    spawn(async move {
                        set_clipboard_text(text).await;
                        let _ = tx.unbounded_send(json!({"id":id,"result":null}));
                    });
                }
                "Window.Close" => {
                    if quitting.replace(false) {
                        nsh_core::element::desktop::quit();
                    } else {
                        current_window().hide();
                    }
                    let _ = tx.unbounded_send(json!({"id":id,"result":null}));
                }
                "AppService.SetLocale" => {
                    app.english.store(
                        args.first()
                            .and_then(Value::as_str)
                            .is_some_and(|tag| tag.starts_with("en")),
                        Ordering::Relaxed,
                    );
                    menu::application(&app);
                    let _ = tx.unbounded_send(json!({"id":id,"result":null}));
                }
                "Window.Drag" => {
                    menu::drag(args.first().and_then(Value::as_u64).unwrap_or(0));
                    let _ = tx.unbounded_send(json!({"id":id,"result":null}));
                }
                "Test.Report" if cfg!(feature = "probe") => {
                    println!("IRIS_PROBE {}", frame["args"]);
                    let _ = tx.unbounded_send(json!({"id":id,"result":null}));
                }
                _ => {
                    let method = method.strip_prefix("AppService.").unwrap_or("").to_string();
                    let args = args.clone();
                    RUNTIME.spawn_blocking(move || {
                        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            if method == "ListFiles" {
                                crate::service::Method::parse(&method, &args)?;
                                let root = std::path::Path::new(crate::service::string(&args[0]));
                                let nodes = crate::document::tree(root, root, &cancel)?;
                                let text = serde_json::to_string(&nodes)?;
                                return anyhow::Ok(json!({"id":id,"encoded":text}));
                            }
                            let result = app.dispatch(&method, &args, &cancel)?;
                            Ok(json!({"id":id,"result":result}))
                        }));
                        let reply = match result {
                            Ok(Ok(reply)) => reply,
                            Ok(Err(err)) => json!({"id":id,"error":err.to_string()}),
                            Err(_) => json!({"id":id,"error":"Backend request failed"}),
                        };
                        let _ = tx.unbounded_send(reply);
                    });
                }
            }
        })
}
#[component]
fn Iris() -> impl IntoElement {
    on_reopen(|| {
        let w = nsh_core::element::desktop::main_window();
        w.show();
        w.focus();
    });
    let mut title = TitleBarOptions::default();
    title.style = TitleBarStyle::Hidden;
    title.height = Some(px(44.));
    title.controls_offset = Some(point(px(16.), px(16.)));
    let mut attrs = WindowAttributes::default();
    attrs.title_bar = Some(title);
    attrs.close_on_press = Some(false);
    attrs.min_size = Some(Some(size(px(820.), px(540.))));
    window()
        .id("main")
        .restore_bounds(true)
        .title("Iris".to_string())
        .attributes(attrs)
        .on_close_press(|_| current_window().hide())
        .content(surface)
}
pub fn run() -> std::process::ExitCode {
    let exe = std::env::current_exe().unwrap();
    let mut dist = exe.parent().unwrap().join("../Resources/dist");
    if cfg!(feature = "probe") && !dist.is_dir() {
        dist = PathBuf::from("dist");
    }
    DIST.set(dist.canonicalize().expect("Missing Iris frontend assets"))
        .unwrap();
    platform::run_app(
        // CFBundleDocumentTypes makes Finder send file URLs. The Rust root
        // also needs to opt into delivery through next_open_files.
        platform::AppSource::Rust(
            platform::Root::of::<Iris>()
                .app_id(system::BUNDLE)
                .url_schemes([nsh_core::file_type::FILE_SCHEME]),
        ),
        platform::AppOptions {
            size: (1280, 820),
            title: "Iris".into(),
            app_id: system::BUNDLE.into(),
            ..Default::default()
        },
    )
}
