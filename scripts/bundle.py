"""Assemble the Rust binary and the unmodified React distribution as a macOS bundle."""
import json
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def run(*args):
    subprocess.run(args, check=True)


def build_icon(output):
    with tempfile.TemporaryDirectory() as directory:
        icons = Path(directory) / "Iris.iconset"
        icons.mkdir()
        for size in [16, 32, 128, 256, 512]:
            for scale in [1, 2]:
                name = f"icon_{size}x{size}" + ("@2x" if scale == 2 else "") + ".png"
                run("sips", "-s", "format", "png", "-Z", str(size * scale),
                    "resources/icon.png", "--out", icons / name)
        run("iconutil", "-c", "icns", icons, "-o", output)


def bundle(exe, dist, app):
    app.parent.mkdir(parents=True, exist_ok=True)
    identifier = "com.iris.nsh.rust"
    version = os.environ.get("IRIS_VERSION", "0.1.0")
    with tempfile.TemporaryDirectory(dir=app.parent) as staging:
        root = Path(staging) / app.name
        contents = root / "Contents"
        macos, resources = contents / "MacOS", contents / "Resources"
        macos.mkdir(parents=True)
        shutil.copy2(exe, macos / "Iris")
        shutil.copytree(dist, resources / "dist")
        build_icon(resources / "Iris.icns")
        docs = json.loads(Path("backend/documents.json").read_text())
        for item in docs["CFBundleDocumentTypes"]:
            item["LSHandlerRank"] = "Alternate"
        info = {
            "CFBundleName": "Iris", "CFBundleDisplayName": "Iris Rust",
            "CFBundleExecutable": "Iris", "CFBundleIconFile": "Iris.icns",
            "CFBundlePackageType": "APPL", "CFBundleIdentifier": identifier,
            "CFBundleShortVersionString": version, "CFBundleVersion": version.split("-")[0],
            "NSPrincipalClass": "NSApplication", "NSHighResolutionCapable": True,
            "LSMinimumSystemVersion": "14.0", "CFBundleSupportedPlatforms": ["MacOSX"],
            **docs,
        }
        (contents / "Info.plist").write_bytes(plistlib.dumps(info))
        nsh = resources / "nsh"
        (nsh / "assets").mkdir(parents=True)
        (nsh / "app.json").write_text(json.dumps({"id": identifier, "version": version, "name": "Iris Rust"}))
        feed = os.environ.get("IRIS_NSH_UPDATE_URL")
        key = os.environ.get("IRIS_NSH_UPDATE_PUBLIC_KEY")
        if feed or key:
            if not (feed and key and feed.startswith("https://")):
                raise ValueError("An NSH update feed needs an HTTPS URL and its own verification key")
            (nsh / "assets/nsh-updater.json").write_text(json.dumps({
                "id": identifier, "version": version, "url": feed, "publicKey": key,
            }))
        licenses = resources / "Licenses"
        licenses.mkdir()
        for folder, name in [("", "Iris"), ("node_modules/lucide-react", "Lucide"),
                             ("node_modules/react", "React"), ("node_modules/mygo-runtime", "TypeScript client")]:
            source = Path(folder) / "LICENSE"
            if source.exists():
                shutil.copyfile(source, licenses / (name + ".txt"))
        shutil.copyfile("backend/NSH-LICENSE", licenses / "Native Shell.txt")
        identity = os.environ.get("MACOS_SIGNING_IDENTITY") or "-"
        flags = [] if identity == "-" else ["--options", "runtime", "--timestamp"]
        run("codesign", "--force", *flags, "--sign", identity, root)
        run("codesign", "--verify", "--deep", "--strict", root)
        if app.exists():
            if not app.is_dir() or app.is_symlink() or not (app / "Contents/Info.plist").exists():
                raise ValueError("Unexpected build destination")
            app.rename(Path(staging) / "previous.app")
        root.rename(app)
    print(app)


if __name__ == "__main__":
    bundle(*map(Path, sys.argv[1:]))
