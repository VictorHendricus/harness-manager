//! The fleet repo's global instructions (`agents/AGENTS.md`) against a throwaway $HOME:
//! deploy to every installed harness, update, edit detection, adopting a machine's edit.

use harness_manager_lib::config::{Config, FleetConfig, MachineConfig};
use harness_manager_lib::fleet::{self, Action, Item, Reason};
use harness_manager_lib::{ops, scan};
use ops::WriteOutcome;
use std::fs;
use std::os::unix::fs::PermissionsExt;

fn install_stub(home: &std::path::Path, bin: &str) {
    let p = home.join(".local/bin").join(bin);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(&p, "#!/bin/sh\n").unwrap();
    fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
}

fn instructions(actions: &[Action]) -> Vec<(&str, bool)> {
    let mut v: Vec<_> = actions
        .iter()
        .filter_map(|a| match a {
            Action::Install { item: Item::Instructions, location, expected, .. } => Some((location.as_str(), expected.is_some())),
            _ => None,
        })
        .collect();
    v.sort();
    v
}

#[tokio::test]
async fn instructions_deploy_edit_and_adopt() {
    let home = std::env::temp_dir().join(format!("hm-instr-{}", std::process::id()));
    let _ = fs::remove_dir_all(&home);
    fs::create_dir_all(&home).unwrap();
    install_stub(&home, "claude");
    install_stub(&home, "codex");
    unsafe { std::env::set_var("HOME", &home) };
    let cfg = Config {
        machines: vec![MachineConfig { id: "local".into(), label: None, ssh: None }],
        fleet: Some(FleetConfig { path: "~/fleet".into(), skills: None, agents: None, machine: None }),
        updates: Default::default(),
    };
    let scan = || async { scan::scan(&cfg, &cfg.machines[0]).await.unwrap() };

    let repo = home.join("fleet");
    let repo_file = repo.join("agents/AGENTS.md");
    fs::create_dir_all(repo.join("skills")).unwrap();
    fs::create_dir_all(repo.join("agents")).unwrap();
    fs::write(&repo_file, "# global v1\n").unwrap();
    let git = |args: &[&str]| {
        let ok = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main"])
            .args(args)
            .current_dir(&repo)
            .status()
            .unwrap()
            .success();
        assert!(ok, "git {args:?}");
    };
    git(&["init", "-q"]);
    git(&["add", "-A"]);
    git(&["commit", "-qm", "init", "--allow-empty"]);

    // Both installed harnesses get their own instructions file.
    let inv = scan().await;
    assert!(inv.instructions.iter().any(|i| i.location == "fleet-agents"), "the repo file is scanned");
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap();
    assert_eq!(instructions(&plan.actions), [("claude-md", false), ("codex-agents-md", false)], "{:?}", plan.actions);
    let results = fleet::apply(&cfg, plan.actions, &plan.stamps).await.unwrap();
    assert!(results.iter().all(|r| r.ok), "{results:?}");
    assert_eq!(fs::read_to_string(home.join(".claude/CLAUDE.md")).unwrap(), "# global v1\n");
    assert_eq!(fs::read_to_string(home.join(".codex/AGENTS.md")).unwrap(), "# global v1\n");
    let inv = scan().await;
    let repo_sha = inv.instructions.iter().find(|i| i.location == "fleet-agents").unwrap().sha.clone();
    let claude = inv.instructions.iter().find(|i| i.location == "claude-md").unwrap();
    assert_eq!(claude.deployed.as_deref(), Some(repo_sha.as_str()), "deploy records the version");
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap();
    assert!(plan.actions.is_empty() && plan.edited.is_empty() && plan.stamps.is_empty(), "{plan:?}");

    // The repo moves on: untouched copies are just old, so they are updated.
    fs::write(&repo_file, "# global v2\n").unwrap();
    let inv = scan().await;
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), Some("AGENTS.md")).unwrap();
    assert_eq!(instructions(&plan.actions), [("claude-md", true), ("codex-agents-md", true)], "{:?}", plan.actions);
    assert!(plan.actions.iter().all(|a| matches!(a, Action::Install { reason: Reason::Repo, .. })));
    // A plan for one skill never touches the instructions.
    assert!(instructions(&fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap().actions).len() == 2);
    assert!(fleet::plan(&cfg, std::slice::from_ref(&inv), Some("nope")).is_err());
    let results = fleet::apply(&cfg, plan.actions, &plan.stamps).await.unwrap();
    assert!(results.iter().all(|r| r.ok), "{results:?}");
    assert_eq!(fs::read_to_string(home.join(".codex/AGENTS.md")).unwrap(), "# global v2\n");

    // Edited on a machine: left alone, and adopting it updates the other copy.
    fs::write(home.join(".codex/AGENTS.md"), "# global v2\nmachine edit\n").unwrap();
    let inv = scan().await;
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap();
    assert!(plan.actions.is_empty(), "{:?}", plan.actions);
    let [e] = plan.edited.as_slice() else { panic!("{:?}", plan.edited) };
    assert_eq!((e.item, e.skill.as_str(), e.location.as_str()), (Item::Instructions, "AGENTS.md", "codex-agents-md"));
    assert!(e.deployed.is_some() && !e.repo_changed, "{e:?}");
    assert_eq!(instructions(&e.adopt), [("claude-md", true)], "{:?}", e.adopt);
    let (edit_sha, repo_tree) = (e.tree.clone(), e.repo_tree.clone());

    // A stale view of the repo file is refused; the right one adopts the edit.
    let r = fleet::add_instructions(&cfg, "local", "codex-agents-md", Some("stale")).await.unwrap();
    assert!(matches!(r, WriteOutcome::Conflict { .. }), "{r:?}");
    let r = fleet::add_instructions(&cfg, "local", "codex-agents-md", Some(&repo_tree)).await.unwrap();
    assert!(matches!(r, WriteOutcome::Ok { .. }), "{r:?}");
    assert_eq!(fs::read_to_string(&repo_file).unwrap(), "# global v2\nmachine edit\n");
    assert!(!home.join(".local/state/harness-manager/deployed/fleet-agents").exists(), "the repo copy is never stamped");
    let inv = scan().await;
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap();
    assert!(plan.edited.is_empty(), "{:?}", plan.edited);
    assert_eq!(instructions(&plan.actions), [("claude-md", true)], "{:?}", plan.actions);
    assert_eq!(plan.stamps.len(), 1, "the edited copy now matches the repo: {:?}", plan.stamps);
    assert_eq!(plan.stamps[0].tree, edit_sha);
    fleet::apply(&cfg, plan.actions, &plan.stamps).await.unwrap();
    let inv = scan().await;
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap();
    assert!(plan.actions.is_empty() && plan.edited.is_empty() && plan.stamps.is_empty(), "{plan:?}");

    // An edit on a machine and a repo change at once: flagged, and overwriting needs the approved sha.
    fs::write(&repo_file, "# global v3\n").unwrap();
    fs::write(home.join(".claude/CLAUDE.md"), "# mine\n").unwrap();
    let inv = scan().await;
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap();
    let [e] = plan.edited.iter().filter(|e| e.location == "claude-md").collect::<Vec<_>>()[..] else { panic!("{:?}", plan.edited) };
    assert!(e.repo_changed, "{e:?}");
    let overwrite = |expected: &str| Action::Install {
        skill: "AGENTS.md".into(),
        machine: "local".into(),
        location: "claude-md".into(),
        expected: Some(expected.into()),
        reason: Reason::Overwrite,
        item: Item::Instructions,
    };
    let r = fleet::apply(&cfg, vec![overwrite("stale")], &[]).await.unwrap();
    assert!(!r[0].ok && fs::read_to_string(home.join(".claude/CLAUDE.md")).unwrap() == "# mine\n", "{r:?}");
    let r = fleet::apply(&cfg, vec![overwrite(&e.tree)], &[]).await.unwrap();
    assert!(r[0].ok, "{r:?}");
    assert_eq!(fs::read_to_string(home.join(".claude/CLAUDE.md")).unwrap(), "# global v3\n");
    assert!(fs::read_dir(home.join(".local/state/harness-manager/backups")).unwrap().count() > 0, "overwrites are backed up");

    // Status and commit cover the agents folder, and nothing else in the repo.
    fs::write(repo.join("README.md"), "outside\n").unwrap();
    let st = fleet::status(&cfg, false).await.unwrap();
    assert_eq!(st.error, None);
    assert_eq!(st.changes.iter().map(|c| c.path.as_str()).collect::<Vec<_>>(), ["agents/AGENTS.md"]);
    assert_eq!(st.other_changes, 1);
    let d = fleet::diff(&cfg).await.unwrap();
    assert!(d.ok && d.message.contains("+# global v3"), "{}", d.message);
    git(&["config", "user.name", "t"]);
    git(&["config", "user.email", "t@t"]);
    let c = fleet::commit(&cfg, "Update instructions", false).await.unwrap();
    assert!(c.ok, "{}", c.message);
    let st = fleet::status(&cfg, false).await.unwrap();
    assert!(st.changes.is_empty());
    assert_eq!(st.other_changes, 1, "README must not be committed");

    // Without an agents file in the repo, instructions are not deployed at all.
    fs::remove_file(&repo_file).unwrap();
    let inv = scan().await;
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap();
    assert!(plan.actions.is_empty() && plan.edited.is_empty(), "{plan:?}");
    assert!(fleet::plan(&cfg, std::slice::from_ref(&inv), Some("AGENTS.md")).is_err());

    fs::remove_dir_all(&home).unwrap();
}

