// Release helper only. Generate a detached NSH signature for a full macOS
// archive, using the public key already embedded in the signed app.
use anyhow::{Context, Result, ensure};
use nsh_updater::{Config, MANIFEST, SIGNATURE, install::Installation};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{env, fs, path::PathBuf};

fn main() -> Result<()> {
    let archive = PathBuf::from(
        env::args_os()
            .nth(1)
            .context("Expected path to the app archive")?,
    )
    .canonicalize()?;
    let out = archive.parent().context("Missing release directory")?;
    let app = out.join("Iris Rust.app");
    let config_bytes = fs::read(app.join("Contents/Resources/nsh/assets/nsh-updater.json"))?;
    let mut config = Config::parse(&config_bytes)?;
    ensure!(config.id == "com.iris.nsh.rust", "Unexpected application");
    let name = archive
        .file_name()
        .unwrap()
        .to_str()
        .context("Invalid archive name")?;
    let bytes = fs::read(&archive)?;
    let manifest = serde_json::to_vec_pretty(&json!({
        "id": config.id, "version": config.version,
        "platforms": {"macos-aarch64": {
            "url": name, "sha256": hex::encode(Sha256::digest(&bytes)), "size": bytes.len()
        }}
    }))?;
    let key = env::var("IRIS_NSH_UPDATE_PRIVATE_KEY").context("NSH signing key missing")?;
    let signature = nsh_updater::sign(key.trim(), &manifest)?;
    // Verify as a prior version and check the exact archive layout. Dropping a
    // staged installation removes its temporary files without replacing the app.
    config.version = "0.0.0".into();
    let offer = config
        .check(&manifest, Some(signature.as_bytes()), "macos-aarch64")?
        .context("No update offered")?;
    let mut check =
        nsh_updater::Download::new(offer.sha256.as_deref().context("Missing hash")?, offer.size);
    check.update(&bytes)?;
    check.finish()?;
    let installation =
        Installation::of(&app.join("Contents/MacOS/Iris"), &config.id, &config_bytes)
            .context("Invalid NSH package")?;
    drop(installation.stage(&archive)?);
    fs::write(out.join(MANIFEST), manifest)?;
    fs::write(out.join(SIGNATURE), signature)?;
    Ok(())
}
