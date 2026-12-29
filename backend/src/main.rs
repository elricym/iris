mod agents;
mod assets;
#[cfg(target_os = "macos")]
mod desktop;
mod document;
mod git;
mod history;
#[cfg(target_os = "macos")]
mod menu;
mod revisions;
mod search;
mod service;
mod sources;
mod system;
#[cfg(target_os = "macos")]
fn main() -> std::process::ExitCode {
    desktop::run()
}
#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("Iris desktop requires macOS");
}

#[cfg(test)]
mod tests;
