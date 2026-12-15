//! Fleet repo git operations against a throwaway $HOME and a local bare remote.

use harness_manager_lib::config::{Config, FleetConfig, MachineConfig};
use harness_manager_lib::fleet;
use std::fs;
use std::path::Path;

fn git(dir: &Path, args: &[&str]) {
    let ok = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(dir)
        .status()
        .unwrap()
        .success();
    assert!(ok, "git {args:?}");
}

/// Someone else pushed while this machine committed: the push is rejected, the
/// commit result says why, and Pull then Push gets the repo back in sync.
#[tokio::test]
async fn commit_push_rejected_then_pull_and_push() {
    let home = std::env::temp_dir().join(format!("hm-fleet-git-{}", std::process::id()));
    let _ = fs::remove_dir_all(&home);
    fs::create_dir_all(&home).unwrap();
    // Child shells inherit HOME from this process.
    unsafe { std::env::set_var("HOME", &home) };
    let cfg = Config {
        machines: vec![MachineConfig { id: "local".into(), label: None, ssh: None }],
        fleet: Some(FleetConfig { path: "~/fleet".into(), skills: None, agents: None, machine: None }),
        updates: Default::default(),
    };

    let remote = home.join("remote.git");
    let repo = home.join("fleet");
    let other = home.join("other");
    git(&home, &["init", "-q", "--bare", remote.to_str().unwrap()]);
    git(&home, &["clone", "-q", remote.to_str().unwrap(), repo.to_str().unwrap()]);
    fs::create_dir_all(repo.join("skills/demo")).unwrap();
    fs::write(repo.join("skills/demo/SKILL.md"), "---\nname: demo\ndescription: d\n---\n").unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-qm", "init"]);
    git(&repo, &["push", "-q", "-u", "origin", "main"]);
    git(&repo, &["config", "user.name", "t"]);
    git(&repo, &["config", "user.email", "t@t"]);

    // Another machine pushes a commit outside skills/.
    git(&home, &["clone", "-q", remote.to_str().unwrap(), other.to_str().unwrap()]);
    fs::write(other.join("backup.json"), "{}\n").unwrap();
    git(&other, &["add", "-A"]);
    git(&other, &["commit", "-qm", "auto backup"]);
    git(&other, &["push", "-q"]);

    fs::write(repo.join("skills/demo/SKILL.md"), "---\nname: demo\ndescription: d2\n---\n").unwrap();
    let c = fleet::commit(&cfg, "Update demo", true).await.unwrap();
    assert!(!c.ok, "{}", c.message);
    assert!(c.message.starts_with("Committed "), "{}", c.message);
    assert!(c.message.contains("Pull, then push again"), "{}", c.message);

    let p = fleet::pull(&cfg).await.unwrap();
    assert!(p.ok, "{}", p.message);
    assert!(repo.join("backup.json").exists());
    let p = fleet::push(&cfg).await.unwrap();
    assert!(p.ok, "{}", p.message);
    let st = fleet::status(&cfg, true).await.unwrap();
    assert_eq!((st.ahead, st.behind), (0, 0));

    let _ = fs::remove_dir_all(&home);
}
