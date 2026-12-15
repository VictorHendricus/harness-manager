//! Creating and deleting skills against a throwaway $HOME on this machine.

use harness_manager_lib::config::{Config, FleetConfig, MachineConfig};
use harness_manager_lib::ops::{self, NewTarget, WriteOutcome};
use harness_manager_lib::scan;
use std::fs;
use std::os::unix::fs::PermissionsExt;

fn target(location: &str) -> NewTarget {
    NewTarget { machine: "local".into(), location: location.into() }
}

#[tokio::test]
async fn create_then_delete() {
    let home = std::env::temp_dir().join(format!("hm-create-{}", std::process::id()));
    let _ = fs::remove_dir_all(&home);
    // Stub harness binaries so the scan sees claude and codex as installed.
    fs::create_dir_all(home.join(".local/bin")).unwrap();
    for bin in ["claude", "codex"] {
        let p = home.join(".local/bin").join(bin);
        fs::write(&p, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
    }
    unsafe { std::env::set_var("HOME", &home) };
    let cfg = Config {
        machines: vec![MachineConfig { id: "local".into(), label: None, ssh: None }],
        fleet: Some(FleetConfig { path: "~/fleet".into(), skills: None, agents: None, machine: None }),
        updates: Default::default(),
    };

    // Create in two harness folders and the fleet repo (all folders are new).
    let targets = [target("claude-skills"), target("codex-skills"), target("fleet")];
    let r = ops::create_skill(&cfg, "release-notes", "Draft release notes.", "# Notes\n\n1. Do it.", &targets)
        .await
        .unwrap();
    assert!(r.iter().all(|r| r.ok), "{r:?}");
    for dir in [".claude/skills", ".codex/skills", "fleet/skills"] {
        let md = fs::read_to_string(home.join(dir).join("release-notes/SKILL.md")).unwrap();
        assert!(md.starts_with("---\nname: release-notes\ndescription: Draft release notes.\n---\n"), "{md}");
    }

    // The scan sees them, lint-clean.
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let copies: Vec<_> = inv.skills.iter().filter(|s| s.name == "release-notes").collect();
    assert_eq!(copies.len(), 3, "{:?}", inv.skills.iter().map(|s| &s.dir).collect::<Vec<_>>());
    assert!(copies.iter().all(|c| c.lints.is_empty()), "{:?}", copies[0].lints);

    // Creating again never overwrites; other targets in the same call still succeed.
    fs::write(home.join(".claude/skills/release-notes/SKILL.md"), "mine\n").unwrap();
    let r = ops::create_skill(&cfg, "release-notes", "Other.", "x", &[target("claude-skills")]).await.unwrap();
    assert!(!r[0].ok && r[0].message.contains("already exists"), "{r:?}");
    assert_eq!(fs::read_to_string(home.join(".claude/skills/release-notes/SKILL.md")).unwrap(), "mine\n");
    let r = ops::create_skill(&cfg, "second", "Two.", "x", &[target("claude-skills"), target("claude-md")])
        .await
        .unwrap();
    assert!(r[0].ok, "{r:?}");
    assert!(!r[1].ok, "an instructions file is not a skills folder: {r:?}");

    // Bad input is rejected before anything is written.
    assert!(ops::create_skill(&cfg, "Bad Name", "d", "x", &[target("claude-skills")]).await.is_err());
    assert!(ops::create_skill(&cfg, "ok-name", "", "x", &[target("claude-skills")]).await.is_err());
    assert!(ops::create_skill(&cfg, "ok-name", "d", "x", &[]).await.is_err());
    assert!(!home.join(".claude/skills/ok-name").exists());

    // Delete: a stale hash is a conflict and removes nothing.
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let second = inv.skills.iter().find(|s| s.name == "second").unwrap();
    let r = ops::remove_skill(&cfg, "local", "claude-skills", "second", "stale").await.unwrap();
    assert!(matches!(r, WriteOutcome::Conflict { .. }));
    assert!(home.join(".claude/skills/second/SKILL.md").exists());

    // The right hash removes the folder and leaves a backup.
    let r = ops::remove_skill(&cfg, "local", "claude-skills", "second", &second.tree_sha).await.unwrap();
    let WriteOutcome::Ok { .. } = r else { panic!("{r:?}") };
    assert!(!home.join(".claude/skills/second").exists());
    let backups = home.join(".local/state/harness-manager/backups");
    assert!(fs::read_dir(&backups).unwrap().count() > 0);

    // Deleting from the fleet repo works the same way; other copies stay.
    let repo = inv.skills.iter().find(|s| s.name == "release-notes" && s.location == "fleet").unwrap();
    let r = ops::remove_skill(&cfg, "local", "fleet", "release-notes", &repo.tree_sha).await.unwrap();
    assert!(matches!(r, WriteOutcome::Ok { .. }));
    assert!(!home.join("fleet/skills/release-notes").exists());
    assert!(home.join(".codex/skills/release-notes/SKILL.md").exists());

    // Names that escape the folder are refused.
    assert!(ops::remove_skill(&cfg, "local", "claude-skills", "../.codex", "x").await.is_err());

    // Probing reports installed harnesses without touching any files.
    let p = scan::probe(&cfg.machines[0]).await.unwrap();
    assert_eq!(p.harnesses, ["claude-code", "codex"]);

    fs::remove_dir_all(&home).unwrap();
}
