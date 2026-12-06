use std::process::Command;

fn main() {
    // Embed the source checkout and commit, so the app can check its own repo for updates.
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
    let commit = Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(&dir)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    println!("cargo:rustc-env=HM_COMMIT={commit}");
    println!("cargo:rustc-env=HM_SOURCE_DIR={}", dir.display());
    for f in ["HEAD", "logs/HEAD"] {
        let p = dir.join(".git").join(f);
        if p.exists() {
            println!("cargo:rerun-if-changed={}", p.display());
        }
    }
    tauri_build::build()
}
