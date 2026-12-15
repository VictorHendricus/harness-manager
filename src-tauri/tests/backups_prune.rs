//! Only the newest 10 backups are kept.

use harness_manager_lib::config::{Config, MachineConfig};
use harness_manager_lib::{ops, scan};
use ops::WriteOutcome;
use std::fs;

#[tokio::test]
async fn keeps_only_the_newest_ten_backups() {
    let home = std::env::temp_dir().join(format!("hm-prune-{}", std::process::id()));
    let _ = fs::remove_dir_all(&home);
    fs::create_dir_all(home.join(".codex")).unwrap();
    fs::write(home.join(".codex/AGENTS.md"), "v0\n").unwrap();
    // Child shells inherit HOME from this process.
    unsafe { std::env::set_var("HOME", &home) };
    let cfg = Config {
        machines: vec![MachineConfig { id: "local".into(), label: None, ssh: None }],
        fleet: None,
        updates: Default::default(),
    };
    let backups = home.join(".local/state/harness-manager/backups");
    // Stale ones from earlier runs sort before anything made now.
    for i in 0..15 {
        fs::create_dir_all(backups.join(format!("2020010{}T000000-1{i:02}", i % 10))).unwrap();
    }

    // Backups of read-only skill folders keep their permissions; they must still be removable.
    let ro = backups.join("20200100T000000-100/ro");
    fs::create_dir_all(&ro).unwrap();
    fs::write(ro.join("f"), "x").unwrap();
    fs::set_permissions(&ro, std::os::unix::fs::PermissionsExt::from_mode(0o555)).unwrap();

    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let cur = inv.instructions.iter().find(|x| x.location == "codex-agents-md").unwrap().sha.clone();
    let last = match ops::write_instructions(&cfg, "local", "codex-agents-md", "v1\n", Some(&cur)).await.unwrap() {
        WriteOutcome::Ok { backup, .. } => backup,
        o => panic!("{o:?}"),
    };
    let names: Vec<_> = fs::read_dir(&backups).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    assert_eq!(names.len(), 10, "{names:?}");
    assert!(!names.contains(&"20200100T000000-100".to_string()), "the oldest are the ones dropped: {names:?}");
    assert!(fs::read_to_string(last.unwrap()).unwrap() == "v0\n", "the newest backup survives");
}
