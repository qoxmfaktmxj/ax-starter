fn main() {
    // GPUI supplies the Common Controls 6 / PerMonitorV2 manifest.
    println!("cargo:rustc-link-arg-bins=/MANIFEST:NO");
    println!("cargo:rerun-if-changed=assets/isu.ico");
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    let icon = std::path::PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap())
        .join("assets/isu.ico");
    let rc = out.join("workspace.rc");
    std::fs::write(
        &rc,
        format!(
            "101 ICON \"{}\"\n",
            icon.display().to_string().replace('\\', "/")
        ),
    )
    .unwrap();
    let res = out.join("workspace.res");
    assert!(
        std::process::Command::new("rc.exe")
            .arg("/nologo")
            .arg("/fo")
            .arg(&res)
            .arg(&rc)
            .status()
            .expect("Windows SDK resource compiler required")
            .success()
    );
    println!("cargo:rustc-link-arg-bin=isu-workspace={}", res.display());
}
