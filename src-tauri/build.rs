fn main() {
    let mut attributes = tauri_build::Attributes::new();
    // The Rust test harness also runs on non-elevated CI workers.
    if std::env::var("PROFILE").as_deref() == Ok("release") {
        let windows = tauri_build::WindowsAttributes::new()
            .app_manifest(include_str!("windows-app.manifest"));
        attributes = attributes.windows_attributes(windows);
    }
    tauri_build::try_build(attributes).expect("build TrainerDock resources");
}
