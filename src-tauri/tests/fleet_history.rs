//! Auto-commits, history, pull preview and revert against a throwaway $HOME and a local bare remote.

use harness_manager_lib::config::{Config, FleetConfig, MachineConfig};
use harness_manager_lib::fleet::{self, Prefer};
use std::fs;
use std::path::Path;
use std::process::Command;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

fn skill(name: &str, desc: &str) -> String {
    format!("---\nname: {name}\ndescription: {desc}\n---\nbody\n")
}

/// One test, because every step shares the process-wide $HOME.
#[tokio::test]
async fn autocommit_history_pull_and_revert() {
    let home = std::env::temp_dir().join(format!("hm-fleet-history-{}", std::process::id()));
    let _ = fs::remove_dir_all(&home);
    fs::create_dir_all(&home).unwrap();
    unsafe { std::env::set_var("HOME", &home) };
    let cfg = Config {
        machines: vec![MachineConfig { id: "local".into(), label: None, ssh: None }],
        fleet: Some(FleetConfig { path: "~/fleet".into(), skills: None, agents: None, machine: None }),
        updates: Default::default(),
    };
    let f = cfg.fleet_info().unwrap();

    let remote = home.join("remote.git");
    let repo = home.join("fleet");
    let other = home.join("other");
    git(&home, &["init", "-q", "--bare", remote.to_str().unwrap()]);
    git(&home, &["clone", "-q", remote.to_str().unwrap(), repo.to_str().unwrap()]);
    fs::create_dir_all(repo.join("skills/demo")).unwrap();
    fs::create_dir_all(repo.join("skills/other")).unwrap();
    fs::write(repo.join("skills/demo/SKILL.md"), skill("demo", "d")).unwrap();
    fs::write(repo.join("skills/other/SKILL.md"), skill("other", "o")).unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-qm", "init"]);
    git(&repo, &["push", "-q", "-u", "origin", "main"]);
    git(&repo, &["config", "user.name", "t"]);
    git(&repo, &["config", "user.email", "t@t"]);

    // An edit made in hm is committed alone; an edit made outside stays uncommitted.
    fs::write(repo.join("skills/demo/SKILL.md"), skill("demo", "d2")).unwrap();
    fs::write(repo.join("skills/other/SKILL.md"), skill("other", "outside")).unwrap();
    let c = fleet::autocommit(&cfg, "Edit demo", &[fleet::skill_path(&f, "demo")]).await.unwrap();
    assert!(c.ok && c.message.starts_with("Committed "), "{}", c.message);
    assert_eq!(git(&repo, &["status", "--porcelain"]).trim(), "M skills/other/SKILL.md");
    let again = fleet::autocommit(&cfg, "Edit demo", &[fleet::skill_path(&f, "demo")]).await.unwrap();
    assert_eq!(again.message, "Nothing to commit");

    // A new skill folder and a deleted one are committed too.
    fs::create_dir_all(repo.join("skills/fresh")).unwrap();
    fs::write(repo.join("skills/fresh/SKILL.md"), skill("fresh", "f")).unwrap();
    let c = fleet::autocommit(&cfg, "Add fresh", &[fleet::skill_path(&f, "fresh")]).await.unwrap();
    assert!(c.ok, "{}", c.message);
    git(&repo, &["checkout", "-q", "--", "skills/other"]);

    // History: two local commits, the initial one pushed.
    let h = fleet::log(&cfg, 10).await.unwrap();
    let subjects: Vec<_> = h.commits.iter().map(|c| (c.subject.as_str(), c.pushed)).collect();
    assert_eq!(subjects, vec![("Add fresh", false), ("Edit demo", false), ("init", true)]);
    assert_eq!(h.commits[1].files, vec!["skills/demo/SKILL.md"]);
    assert_eq!(h.upstream.as_deref(), Some("origin/main"));

    // Deploy copies the working tree: with uncommitted repo changes it records nothing.
    fs::write(repo.join("skills/other/SKILL.md"), skill("other", "dirty")).unwrap();
    fleet::record_deployed(&cfg, &["local".into()]).await.unwrap();
    assert!(fleet::log(&cfg, 10).await.unwrap().machines.is_empty());
    git(&repo, &["checkout", "-q", "--", "skills/other"]);

    // Deploy records where a machine is.
    fleet::record_deployed(&cfg, &["local".into()]).await.unwrap();
    let h = fleet::log(&cfg, 10).await.unwrap();
    assert_eq!(h.machines.get("local"), Some(&h.commits[0].id));

    // Show gives both versions of each changed file.
    let files = fleet::show(&cfg, &h.commits[1].id).await.unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].before.as_deref(), Some(skill("demo", "d").as_str()));
    assert_eq!(files[0].after.as_deref(), Some(skill("demo", "d2").as_str()));
    let files = fleet::show(&cfg, &h.commits[0].id).await.unwrap();
    assert_eq!((files[0].before.as_deref(), files[0].path.as_str()), (None, "skills/fresh/SKILL.md"));
    assert!(fleet::show(&cfg, "HEAD; rm -rf /").await.is_err());

    // Another machine changes demo upstream: Pull shows the commit, the diff and the conflict.
    git(&home, &["clone", "-q", remote.to_str().unwrap(), other.to_str().unwrap()]);
    fs::write(other.join("skills/demo/SKILL.md"), skill("demo", "theirs")).unwrap();
    git(&other, &["commit", "-qam", "Their demo"]);
    git(&other, &["push", "-q"]);
    git(&repo, &["fetch", "-q"]);
    let inc = fleet::incoming(&cfg).await.unwrap();
    assert_eq!(inc.commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), vec!["Their demo"]);
    assert_eq!(inc.unpushed, 2);
    assert_eq!(inc.conflicts, vec!["skills/demo/SKILL.md"]);
    let demo = inc.files.iter().find(|c| c.path == "skills/demo/SKILL.md").unwrap();
    assert_eq!(demo.after.as_deref(), Some(skill("demo", "theirs").as_str()));

    // Without a choice the conflicting pull stops and changes nothing; "mine" keeps ours.
    let head = git(&repo, &["rev-parse", "HEAD"]);
    let p = fleet::pull_with(&cfg, None).await.unwrap();
    assert!(!p.ok, "{}", p.message);
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), head);
    let p = fleet::pull_with(&cfg, Some(Prefer::Mine)).await.unwrap();
    assert!(p.ok, "{}", p.message);
    assert_eq!(fs::read_to_string(repo.join("skills/demo/SKILL.md")).unwrap(), skill("demo", "d2"));
    assert!(git(&repo, &["log", "--format=%s"]).contains("Their demo"));

    // Revert undoes a commit with a new commit.
    let h = fleet::log(&cfg, 10).await.unwrap();
    let fresh = h.commits.iter().find(|c| c.subject == "Add fresh").unwrap();
    let r = fleet::revert(&cfg, &fresh.id).await.unwrap();
    assert!(r.ok, "{}", r.message);
    assert!(!repo.join("skills/fresh").exists());

    // Pull preferring the remote side.
    git(&other, &["pull", "-q", "--rebase"]);
    fs::write(other.join("skills/demo/SKILL.md"), skill("demo", "theirs2")).unwrap();
    git(&other, &["commit", "-qam", "Their demo 2"]);
    git(&other, &["push", "-q"]);
    fs::write(repo.join("skills/demo/SKILL.md"), skill("demo", "mine2")).unwrap();
    fleet::autocommit(&cfg, "Edit demo", &[fleet::skill_path(&f, "demo")]).await.unwrap();
    let p = fleet::pull_with(&cfg, Some(Prefer::Remote)).await.unwrap();
    assert!(p.ok, "{}", p.message);
    assert_eq!(fs::read_to_string(repo.join("skills/demo/SKILL.md")).unwrap(), skill("demo", "theirs2"));

    // An uncommitted edit that clashes with what comes in is reported, not passed as success.
    fs::write(other.join("skills/demo/SKILL.md"), skill("demo", "theirs3")).unwrap();
    git(&other, &["commit", "-qam", "Their demo 3"]);
    git(&other, &["push", "-q"]);
    fs::write(repo.join("skills/demo/SKILL.md"), skill("demo", "uncommitted")).unwrap();
    let p = fleet::pull_with(&cfg, None).await.unwrap();
    assert!(!p.ok && p.message.contains("clash"), "{}", p.message);

    let _ = fs::remove_dir_all(&home);
}
