//! End-to-end tests of scan + write operations against a throwaway $HOME on this machine.

use harness_manager_lib::config::{Config, FleetConfig, MachineConfig};
use harness_manager_lib::{fleet, ops, scan};
use ops::WriteOutcome;
use std::fs;

fn setup() -> (Config, std::path::PathBuf) {
    let home = std::env::temp_dir().join(format!("hm-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&home);
    let skill = home.join(".claude/skills/demo");
    fs::create_dir_all(skill.join("refs")).unwrap();
    fs::write(skill.join("SKILL.md"), "---\nname: demo\ndescription: d\n---\nbody\n").unwrap();
    fs::write(skill.join("refs/a.md"), "ref\n").unwrap();
    fs::create_dir_all(home.join(".codex")).unwrap();
    fs::write(home.join(".codex/AGENTS.md"), "# rules\n").unwrap();
    // Child shells inherit HOME from this process.
    unsafe { std::env::set_var("HOME", &home) };
    let cfg = Config {
        machines: vec![MachineConfig { id: "local".into(), label: None, ssh: None }],
        fleet: Some(FleetConfig { path: "~/fleet".into(), skills: None, agents: None, machine: None }),
        updates: Default::default(),
    };
    (cfg, home)
}

#[tokio::test]
async fn scan_edit_conflict_and_sync() {
    let (cfg, home) = setup();

    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let demo = inv.skills.iter().find(|s| s.name == "demo").unwrap();
    assert_eq!(demo.file_count, 2);
    assert!(demo.lints.is_empty(), "{:?}", demo.lints);
    let agents = inv.instructions.iter().find(|i| i.location == "codex-agents-md").unwrap();
    assert_eq!(agents.content, "# rules\n");

    // Edit with the right hash succeeds and backs up.
    let new = "---\nname: demo\ndescription: d2\n---\nbody2\n";
    match ops::write_skill_md(&cfg, "local", "claude-skills", "demo", new, Some(&demo.md_sha)).await.unwrap() {
        WriteOutcome::Ok { backup, .. } => assert!(fs::read_to_string(backup.unwrap()).unwrap().contains("body\n")),
        o => panic!("{o:?}"),
    }
    assert_eq!(fs::read_to_string(home.join(".claude/skills/demo/SKILL.md")).unwrap(), new);

    // Stale hash -> conflict, file untouched.
    let r = ops::write_skill_md(&cfg, "local", "claude-skills", "demo", "x", Some(&demo.md_sha)).await.unwrap();
    assert!(matches!(r, WriteOutcome::Conflict { .. }));
    assert_eq!(fs::read_to_string(home.join(".claude/skills/demo/SKILL.md")).unwrap(), new);

    // Instructions edit and delete.
    let new_agents_sha = match ops::write_instructions(&cfg, "local", "codex-agents-md", "# new\n", Some(&agents.sha))
        .await
        .unwrap()
    {
        WriteOutcome::Ok { sha, .. } => sha,
        o => panic!("{o:?}"),
    };
    // Stale hash -> conflict, instruction file untouched.
    let r = ops::remove_instructions(&cfg, "local", "codex-agents-md", &agents.sha).await.unwrap();
    assert!(matches!(r, WriteOutcome::Conflict { .. }));
    assert!(home.join(".codex/AGENTS.md").exists());
    // Non-instruction location is rejected.
    assert!(ops::remove_instructions(&cfg, "local", "claude-skills", &new_agents_sha).await.is_err());
    // Right hash -> backed up and removed.
    match ops::remove_instructions(&cfg, "local", "codex-agents-md", &new_agents_sha).await.unwrap() {
        WriteOutcome::Ok { backup, .. } => assert_eq!(fs::read_to_string(backup.unwrap()).unwrap(), "# new\n"),
        o => panic!("{o:?}"),
    }
    assert!(!home.join(".codex/AGENTS.md").exists());
    // Removing an already-deleted file returns conflict.
    let r = ops::remove_instructions(&cfg, "local", "codex-agents-md", &new_agents_sha).await.unwrap();
    assert!(matches!(r, WriteOutcome::Conflict { .. }));

    // Two creates for the same missing file must leave exactly one winner.
    let (a, b) = tokio::join!(
        ops::write_instructions(&cfg, "local", "codex-agents-md", "# first\n", None),
        ops::write_instructions(&cfg, "local", "codex-agents-md", "# second\n", None)
    );
    let expected = match (a.unwrap(), b.unwrap()) {
        (WriteOutcome::Ok { backup: None, .. }, WriteOutcome::Conflict { .. }) => "# first\n",
        (WriteOutcome::Conflict { .. }, WriteOutcome::Ok { backup: None, .. }) => "# second\n",
        outcomes => panic!("{outcomes:?}"),
    };
    assert_eq!(fs::read_to_string(home.join(".codex/AGENTS.md")).unwrap(), expected);

    // A dangling symlink is also an occupied destination.
    let override_path = home.join(".codex/AGENTS.override.md");
    let missing_path = home.join("missing.md");
    std::os::unix::fs::symlink(&missing_path, &override_path).unwrap();
    let r = ops::write_instructions(&cfg, "local", "codex-agents-override-md", "", None).await.unwrap();
    assert!(matches!(r, WriteOutcome::Conflict { .. }));
    assert_eq!(fs::read_link(&override_path).unwrap(), missing_path);
    assert!(!missing_path.exists());
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    assert!(inv.locations["codex-agents-override-md"]);
    assert!(!inv.instructions.iter().any(|f| f.location == "codex-agents-override-md"));

    fs::remove_file(override_path).unwrap();
    let r = ops::write_instructions(&cfg, "local", "codex-agents-override-md", "", None).await.unwrap();
    assert!(matches!(r, WriteOutcome::Ok { backup: None, .. }));
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let new_file = inv.instructions.iter().find(|f| f.location == "codex-agents-override-md").unwrap();
    assert!(new_file.content.is_empty());

    // Sync to a location where the skill is missing (creates it, including the parent dir).
    let r = ops::sync_skill(&cfg, "local", "claude-skills", "demo", "local", "agents-skills", None).await.unwrap();
    assert!(matches!(r, WriteOutcome::Ok { .. }), "{r:?}");
    assert_eq!(fs::read_to_string(home.join(".agents/skills/demo/refs/a.md")).unwrap(), "ref\n");

    // Trees now match.
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let trees: Vec<_> = inv.skills.iter().filter(|s| s.name == "demo").map(|s| s.tree_sha.clone()).collect();
    assert_eq!(trees.len(), 2);
    assert_eq!(trees[0], trees[1]);

    // Overwriting an existing target without its hash is refused.
    let r = ops::sync_skill(&cfg, "local", "claude-skills", "demo", "local", "agents-skills", None).await.unwrap();
    assert!(matches!(r, WriteOutcome::Conflict { .. }));

    // Path traversal in skill names is rejected.
    assert!(ops::write_skill_md(&cfg, "local", "claude-skills", "../x", "", None).await.is_err());

    let files = ops::skill_files(&cfg, "local", "agents-skills", "demo").await.unwrap();
    assert_eq!(files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["SKILL.md", "refs/a.md"]);

    // ---- Fleet repo -------------------------------------------------------
    let repo = home.join("fleet");
    let w = |rel: &str, body: &str| {
        let p = repo.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, body).unwrap();
    };
    w("skills/demo/SKILL.md", "---\nname: demo\ndescription: repo\n---\nrepo\n");
    w("skills/elsewhere/SKILL.md", "---\nname: elsewhere\ndescription: d\nmetadata:\n  machines: [other]\n---\n");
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
    git(&["commit", "-qm", "init"]);
    // A copy of a skill that is not meant for this machine.
    fs::create_dir_all(home.join(".claude/skills/elsewhere")).unwrap();
    fs::write(home.join(".claude/skills/elsewhere/SKILL.md"), "x\n").unwrap();

    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    assert_eq!(inv.skills.iter().filter(|s| s.location == "fleet").count(), 2);
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap();
    let removes: Vec<_> = plan.actions.iter().filter(|a| matches!(a, fleet::Action::Remove { .. })).collect();
    assert_eq!(removes.len(), 1, "{:?}", plan.actions);
    assert!(!plan.actions.iter().any(|a| matches!(a, fleet::Action::Install { skill, .. } if skill == "demo")));
    assert!(!plan.actions.iter().any(|a| matches!(a, fleet::Action::Install { skill, .. } if skill == "elsewhere")));
    // The demo copies differ and were never deployed: left alone unless overwritten.
    let mut locs: Vec<&str> = plan.edited.iter().map(|e| e.location.as_str()).collect();
    locs.sort();
    assert_eq!(locs, ["agents-skills", "claude-skills"], "{:?}", plan.edited);
    assert!(plan.edited.iter().all(|e| e.skill == "demo" && e.deployed.is_none() && !e.repo_changed));
    let mut actions = plan.actions.clone();
    for e in &plan.edited {
        actions.push(fleet::Action::Install {
            skill: "demo".into(),
            machine: "local".into(),
            location: e.location.clone(),
            expected: Some(e.tree.clone()),
            reason: fleet::Reason::Overwrite,
            item: fleet::Item::Skill,
        });
    }

    let results = fleet::apply(&cfg, actions, &plan.stamps).await.unwrap();
    assert!(results.iter().all(|r| r.ok), "{results:?}");
    assert!(!home.join(".claude/skills/elsewhere").exists());
    assert_eq!(fs::read_to_string(home.join(".claude/skills/demo/SKILL.md")).unwrap(), "---\nname: demo\ndescription: repo\n---\nrepo\n");
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let repo_demo = inv.skills.iter().find(|s| s.name == "demo" && s.location == "fleet").unwrap().tree_sha.clone();
    let copy = inv.skills.iter().find(|s| s.name == "demo" && s.location == "claude-skills").unwrap();
    assert_eq!(copy.deployed.as_deref(), Some(repo_demo.as_str()), "deploy records the version");
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap();
    assert!(plan.actions.is_empty() && plan.edited.is_empty(), "{:?} {:?}", plan.actions, plan.edited);

    // The repo moves on: the deployed copy is just old, so it is updated.
    let demo_md = repo.join("skills/demo/SKILL.md");
    fs::write(&demo_md, "---\nname: demo\ndescription: repo\n---\nrepo v2\n").unwrap();
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap();
    assert!(plan.edited.is_empty(), "{:?}", plan.edited);
    let updates = plan.actions.iter().filter(|a| matches!(a,
        fleet::Action::Install { skill, expected: Some(_), reason: fleet::Reason::Repo, .. } if skill == "demo")).count();
    assert_eq!(updates, 2, "{:?}", plan.actions);
    fs::write(&demo_md, "---\nname: demo\ndescription: repo\n---\nrepo\n").unwrap();

    // Edited on the machine: never in the actions; adopting it previews no other change
    // here (it is the only copy), and a repo change on top is flagged.
    let machine_md = home.join(".claude/skills/demo/SKILL.md");
    fs::write(&machine_md, "---\nname: demo\ndescription: repo\n---\nmachine edit\n").unwrap();
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap();
    assert!(!plan.actions.iter().any(|a| matches!(a, fleet::Action::Install { skill, .. } if skill == "demo")), "{:?}", plan.actions);
    let [e] = plan.edited.as_slice() else { panic!("{:?}", plan.edited) };
    assert!(e.deployed.is_some() && !e.repo_changed, "{e:?}");
    // Adopting it would update the other, untouched copy on this machine.
    assert_eq!(e.adopt, [fleet::Action::Install {
        skill: "demo".into(),
        machine: "local".into(),
        location: "agents-skills".into(),
        expected: Some(e.repo_tree.clone()),
        reason: fleet::Reason::Repo,
        item: fleet::Item::Skill,
    }]);
    fs::write(&demo_md, "---\nname: demo\ndescription: repo\n---\nrepo v3\n").unwrap();
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap();
    let [e] = plan.edited.as_slice() else { panic!("{:?}", plan.edited) };
    assert!(e.repo_changed, "{e:?}");

    // Adopt the machine edit: it becomes the repo version, and the copy counts as deployed.
    let r = fleet::add(&cfg, "local", "claude-skills", "demo", None, Some(&e.repo_tree)).await.unwrap();
    assert!(matches!(r, WriteOutcome::Ok { .. }), "{r:?}");
    assert!(fs::read_to_string(&demo_md).unwrap().contains("machine edit"));
    assert!(!repo.join("skills/demo/.hm-deployed").exists(), "the stamp never travels into the repo");
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    let plan = fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap();
    assert!(plan.edited.is_empty(), "{:?}", plan.edited);
    assert_eq!(plan.stamps.len(), 1, "{:?}", plan.stamps);
    fleet::apply(&cfg, plan.actions, &plan.stamps).await.unwrap();
    let inv = scan::scan(&cfg, &cfg.machines[0]).await.unwrap();
    assert!(fleet::plan(&cfg, std::slice::from_ref(&inv), None).unwrap().stamps.is_empty());
    git(&["add", "-A", "skills/demo"]);
    git(&["commit", "-qm", "adopt"]);

    // Add a machine-local skill to the fleet, restricted to this machine.
    fs::create_dir_all(home.join(".codex/skills/local-one")).unwrap();
    fs::write(home.join(".codex/skills/local-one/SKILL.md"), "---\nname: local-one\ndescription: d\n---\nhi\n").unwrap();
    let r = fleet::add(&cfg, "local", "codex-skills", "local-one", Some(&["local".to_string()]), None).await.unwrap();
    assert!(matches!(r, WriteOutcome::Ok { .. }), "{r:?}");
    let md = fs::read_to_string(repo.join("skills/local-one/SKILL.md")).unwrap();
    assert!(md.contains("machines: [local]"), "{md}");

    let st = fleet::status(&cfg, false).await.unwrap();
    assert_eq!(st.error, None);
    assert_eq!(st.changes.len(), 1, "{:?}", st.changes);
    fs::write(repo.join("README.md"), "outside skills\n").unwrap();
    let st = fleet::status(&cfg, false).await.unwrap();
    assert_eq!(st.other_changes, 1);

    // Commit identity for the throwaway repo.
    git(&["config", "user.name", "t"]);
    git(&["config", "user.email", "t@t"]);
    let c = fleet::commit(&cfg, "Add local-one", false).await.unwrap();
    assert!(c.ok, "{}", c.message);
    let st = fleet::status(&cfg, false).await.unwrap();
    assert!(st.changes.is_empty());
    assert_eq!(st.other_changes, 1, "README must not be committed");

    fs::remove_dir_all(&home).unwrap();
}
