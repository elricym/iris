use crate::service::{App, Method};
use nsh_core::{
    desktop::MenuRole as Role,
    element::desktop::{MenuItem as Menu, set_application_menu},
    prelude::*,
};
use nsh_platform_macos::{
    objc2::MainThreadMarker,
    objc2_app_kit::{NSApplication, NSEvent},
};
use serde_json::json;
use std::sync::Arc;

pub fn application(app: &Arc<App>) {
    let check = app.clone();
    let set = app.clone();
    let role = Menu::role;
    set_application_menu(vec![
        Menu::submenu(
            "Iris",
            [
                role(Role::About),
                Menu::new(app.tr("检查更新…", "Check for updates…")).on_select(move || {
                    let app = check.clone();
                    std::thread::spawn(move || {
                        let _ = app.platform_call(Method::CheckForUpdates, &[json!(true)]);
                    });
                }),
                Menu::new(app.tr("将 Iris 设为默认应用", "Change default Markdown app")).on_select(
                    move || {
                        let app = set.clone();
                        std::thread::spawn(move || {
                            let result = app
                                .platform_call(Method::GetDefaultMarkdownAppStatus, &[])
                                .and_then(|current| {
                                    let method = if current["isDefault"] == true {
                                        Method::RestoreDefaultMarkdownApp
                                    } else {
                                        Method::SetDefaultMarkdownApp
                                    };
                                    app.platform_call(method, &[])
                                });
                            if let Err(e) = result {
                                app.event("default-app:changed", json!({"error":e.to_string()}));
                            }
                        });
                    },
                ),
                Menu::separator(),
                role(Role::Hide),
                role(Role::HideOthers),
                role(Role::ShowAll),
                Menu::separator(),
                role(Role::Quit),
            ],
        ),
        Menu::submenu(
            app.tr("编辑", "Edit"),
            [
                role(Role::Undo),
                role(Role::Redo),
                Menu::separator(),
                role(Role::Cut),
                role(Role::Copy),
                role(Role::Paste),
                role(Role::SelectAll),
            ],
        ),
        Menu::submenu(app.tr("显示", "View"), [role(Role::ToggleFullScreen)]),
        Menu::submenu(
            app.tr("窗口", "Window"),
            [role(Role::Minimize), role(Role::Zoom), role(Role::Close)],
        ),
    ]);
}
// Use only the live mouse-down gesture in the app's own window.
pub fn drag(clicks: u64) {
    drop(run_on_main_thread(move || {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let app = NSApplication::sharedApplication(mtm);
        let Some(window) = app.keyWindow() else {
            return;
        };
        if clicks == 2 {
            window.performZoom(None);
        } else if NSEvent::pressedMouseButtons() & 1 != 0
            && let Some(event) = app.currentEvent()
        {
            window.performWindowDragWithEvent(&event);
        }
    }));
}
