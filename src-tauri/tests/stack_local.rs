//! Sharing skills as a stack file, against a throwaway $HOME on this machine.

use harness_manager_lib::config::{Config, MachineConfig};
use harness_manager_lib::scan;
use harness_manager_lib::stack::{self, ExportItem, InstallItem};
use std::fs;
use std::os::unix::fs::PermissionsExt;

#[tokio::test]
async fn export_preview_install() {
    let home = std::env::temp_dir().join(format!("hm-stack-{}", std::process::id()));
    let _ = fs::remove_dir_all(&home);
    fs::create_dir_all(home.join(".local/bin")).unwrap();
    for bin in ["claude", "codex"] {
        let p = home.join(".local/bin").join(bin);
        fs::write(&p, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
    }
    let skill = home.join(".claude/skills/release-notes");
    fs::create_dir_all(skill.join("scripts")).unwrap();
    fs::write(skill.join("SKILL.md"), "---\nname: release-notes\ndescription: Draft release notes.\n---\n\nDo it.\n").unwrap();
    fs::write(skill.join("scripts/run me.sh"), "#!/bin/sh\necho hi\n").unwrap();
    fs::set_permissions(skill.join("scripts/run me.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(skill.join(".hidden"), "not shared").unwrap();
    unsafe { std::env::set_var("HOME", &home) };
    let cfg = Config {
        machines: vec![MachineConfig { id: "local".into(), label: None, ssh: None }],
        fleet: None,
        updates: Default::default(),
    };
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let src_tree = inv.skills.iter().find(|s| s.name == "release-notes").unwrap().tree_sha.clone();

    // Export: one file, never overwritten.
    let item = ExportItem { machine: "local".into(), location: "claude-skills".into(), skill: "release-notes".into() };
    let out = stack::export(&cfg, "My stack", "for you", std::slice::from_ref(&item), "~/my.skillstack").await.unwrap();
    assert_eq!(out.path, home.join("my.skillstack").display().to_string());
    let again = stack::export(&cfg, "My stack", "", std::slice::from_ref(&item), "~/my.skillstack").await;
    assert!(again.unwrap_err().to_string().contains("already exists"));
    let content = fs::read_to_string(home.join("my.skillstack")).unwrap();
    let mode = fs::metadata(home.join("my.skillstack")).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600, "the stack stays private until sent");
    assert!(!content.contains("not shared"), "dotfiles stay out");

    // Preview: the tree hash matches what the scan reports for the source.
    let p = stack::preview(&content).unwrap();
    assert_eq!((p.name.as_str(), p.note.as_str()), ("My stack", "for you"));
    assert_eq!(p.skills[0].tree, src_tree);
    assert_eq!(p.skills[0].files, ["SKILL.md", "scripts/run me.sh"]);
    assert_eq!(p.skills[0].description.as_deref(), Some("Draft release notes."));

    // Install into a new folder: identical tree, executable bit kept.
    let into = |expected: Option<&str>| InstallItem {
        skill: "release-notes".into(),
        machine: "local".into(),
        location: "codex-skills".into(),
        expected_tree: expected.map(str::to_string),
    };
    let r = stack::install(&cfg, &content, &[into(None)]).await.unwrap();
    assert!(r[0].ok, "{r:?}");
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let copy = inv.skills.iter().find(|s| s.name == "release-notes" && s.location == "codex-skills").unwrap();
    assert_eq!(copy.tree_sha, src_tree);
    let mode = fs::metadata(home.join(".codex/skills/release-notes/scripts/run me.sh")).unwrap().permissions().mode();
    assert!(mode & 0o111 != 0, "{mode:o}");

    // An existing copy is replaced only with its current hash, and backed up.
    fs::write(home.join(".codex/skills/release-notes/SKILL.md"), "mine\n").unwrap();
    // A read-only folder inside the old copy must not leave the skill half deleted.
    let ro = home.join(".codex/skills/release-notes/assets");
    fs::create_dir(&ro).unwrap();
    fs::write(ro.join("a.txt"), "a\n").unwrap();
    fs::set_permissions(&ro, fs::Permissions::from_mode(0o555)).unwrap();
    let r = stack::install(&cfg, &content, &[into(None)]).await.unwrap();
    assert!(!r[0].ok, "{r:?}");
    assert_eq!(fs::read_to_string(home.join(".codex/skills/release-notes/SKILL.md")).unwrap(), "mine\n");
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let cur = inv.skills.iter().find(|s| s.name == "release-notes" && s.location == "codex-skills").unwrap();
    fs::set_permissions(home.join(".codex/skills/release-notes"), fs::Permissions::from_mode(0o750)).unwrap();
    let r = stack::install(&cfg, &content, &[into(Some(&cur.tree_sha))]).await.unwrap();
    assert!(r[0].ok && r[0].message.contains("backed up"), "{r:?}");
    let mode = fs::metadata(home.join(".codex/skills/release-notes")).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o750, "the folder keeps its permissions");
    assert!(!home.join(".codex/skills/release-notes/assets").exists());
    let left: Vec<_> = fs::read_dir(home.join(".codex/skills")).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(left, ["release-notes"], "the old copy is cleaned up");
    assert!(fs::read_to_string(home.join(".codex/skills/release-notes/SKILL.md")).unwrap().contains("Do it."));

    // A tampered file is refused before anything is written.
    let evil = content.replace("\"scripts/run me.sh\"", "\"../../evil.sh\"");
    assert!(stack::install(&cfg, &evil, &[into(None)]).await.is_err());
    assert!(!home.join(".codex/evil.sh").exists());

    // A file name that differs only in case is refused (it would collide on macOS).
    let folded = content.replace("\"scripts/run me.sh\"", "\"skill.md\"");
    assert!(stack::preview(&folded).unwrap_err().to_string().contains("only in case"));
    // ...and so is a folder that differs only in case (scripts/ vs Scripts/).
    let folders = content.replace("\"scripts/run me.sh\"", "\"Scripts/x\",\"exec\":false,\"data\":\"\"},{\"path\":\"scripts/run me.sh\"");
    let err = stack::preview(&folders).unwrap_err().to_string();
    assert!(err.contains("only in case"), "{err}");

    // A dangling symlink where a new skill would go is a conflict: nothing is written
    // where it points.
    let link = home.join(".claude/skills/new-one");
    std::os::unix::fs::symlink(home.join("elsewhere/new-one"), &link).unwrap();
    let renamed = content.replace("\"release-notes\"", "\"new-one\"").replace("name: release-notes", "name: new-one");
    let r = stack::install(&cfg, &renamed, &[InstallItem { skill: "new-one".into(), machine: "local".into(), location: "claude-skills".into(), expected_tree: None }]).await.unwrap();
    assert!(!r[0].ok, "{r:?}");
    assert!(!home.join("elsewhere").exists());
    fs::remove_file(&link).unwrap();

    // A file whose name starts with a dash is installed like any other.
    let dashed = renamed.replace("\"scripts/run me.sh\"", "\"-notes.md\"");
    let r = stack::install(&cfg, &dashed, &[InstallItem { skill: "new-one".into(), machine: "local".into(), location: "claude-skills".into(), expected_tree: None }]).await.unwrap();
    assert!(r[0].ok, "{r:?}");
    assert!(home.join(".claude/skills/new-one/-notes.md").exists());

    // Overwriting through a symlinked skill replaces the target and keeps the link.
    let target = home.join("shared/release-notes");
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    fs::rename(home.join(".codex/skills/release-notes"), &target).unwrap();
    fs::write(target.join("SKILL.md"), "old\n").unwrap();
    std::os::unix::fs::symlink(&target, home.join(".codex/skills/release-notes")).unwrap();
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let cur = inv.skills.iter().find(|s| s.name == "release-notes" && s.location == "codex-skills").unwrap();
    let r = stack::install(&cfg, &content, &[into(Some(&cur.tree_sha))]).await.unwrap();
    assert!(r[0].ok, "{r:?}");
    assert!(fs::symlink_metadata(home.join(".codex/skills/release-notes")).unwrap().file_type().is_symlink());
    assert!(fs::read_to_string(target.join("SKILL.md")).unwrap().contains("Do it."));
    assert!(fs::read_dir(home.join("shared")).unwrap().count() == 1, "no temp folder left behind");

    // A skill with a symlink inside cannot be exported (the link would be lost).
    std::os::unix::fs::symlink("SKILL.md", skill.join("alias.md")).unwrap();
    let err = stack::export(&cfg, "x", "", std::slice::from_ref(&item), "~/links.skillstack").await.unwrap_err();
    assert!(format!("{err:#}").contains("alias.md is a symlink"), "{err:#}");
    assert!(!home.join("links.skillstack").exists());

    // Backups keep the read-only folder; make it removable.
    std::process::Command::new("chmod").arg("-R").arg("u+w").arg(&home).status().unwrap();
    fs::remove_dir_all(&home).unwrap();
}
