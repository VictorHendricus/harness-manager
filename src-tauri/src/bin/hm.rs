//! `hm` — command-line companion: inventory and drift report without the GUI.
//!
//!   hm scan            per-machine summary
//!   hm drift           skills whose copies differ
//!   hm script          print the scan script (debugging)
//!   hm sync <skill> <machine>:<location>   copy that copy over every differing copy
//!   hm fleet           fleet repo status and deploy plan
//!   hm deploy [skill]  apply the deploy plan (copies edited on a machine are skipped);
//!                      `hm deploy AGENTS.md` deploys only the global instructions
//!   hm promote <skill> <machine>[:<location>]  make a machine's copy the repo version,
//!                      commit it and deploy it everywhere (`AGENTS.md` is the repo's
//!                      global instructions file, `agents/AGENTS.md`)
//!   hm find <query>     search the skills registry
//!   hm fetch <source>   stage a registry source for review (does not import)
//!   hm outdated         compare repo skills that record a source with that source now
//!   hm upgrade [--deploy] [skill...]  update those skills in the repo, commit (and deploy)
//!   hm track <skill> <source>  record the source of a repo skill installed some other way
//!   hm version          version and commit this build was made from
//!   hm update [--install]  check GitHub Releases for a newer version (and install it)
//!   hm dump            JSON {setup, inventories} (UI fixture for browser mock mode)

use harness_manager_lib::{config::Config, fleet, harness, registry, scan, update};
use registry::UpstreamStatus;
use std::collections::BTreeMap;

const USAGE: &str = "scan | drift | sync | fleet | deploy | promote | find | fetch | outdated | upgrade | track | version | update | dump | script";

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cmd = std::env::args().nth(1).unwrap_or_else(|| "scan".into());
    if cmd == "script" {
        print!("{}", scan::build_script(&harness::locations()));
        return Ok(());
    }
    if cmd == "version" {
        println!("harness-manager {} ({})", update::VERSION, &update::COMMIT[..update::COMMIT.len().min(10)]);
        return Ok(());
    }
    if cmd == "update" {
        let pre = Config::load().map(|c| c.updates.prereleases).unwrap_or(false);
        let u = update::check(pre).await;
        if let Some(e) = &u.error {
            anyhow::bail!("{e}");
        }
        let Some(r) = u.latest else {
            println!("Up to date (v{}).", u.version);
            return Ok(());
        };
        println!("{} is available{} (you have v{}).", r.tag, if r.prerelease { " (pre-release)" } else { "" }, u.version);
        println!("Release notes: {}", r.url);
        if std::env::args().nth(2).as_deref() == Some("--install") {
            let res = update::install(&r.tag).await?;
            print!("{}", res.log);
            if !res.ok {
                anyhow::bail!("update failed");
            }
        } else {
            println!("Run `hm update --install` to build and install it.");
        }
        return Ok(());
    }
    let cfg = Config::load()?;
    if cmd == "find" || cmd == "fetch" {
        let arg = std::env::args().nth(2).unwrap_or_default();
        if cmd == "find" {
            for h in registry::search(&cfg, &arg).await? {
                println!("{}@{}  {} installs", h.source, h.skill, h.installs);
            }
        } else {
            let f = registry::fetch(&cfg, &arg).await?;
            println!("staged {} ({})", f.id, f.source);
            for c in f.skills {
                println!("  {:<36} {} files  {}  lints: {:?}", c.name, c.files, &c.tree[..12.min(c.tree.len())], c.lints);
            }
        }
        return Ok(());
    }
    if matches!(cmd.as_str(), "outdated" | "upgrade" | "track") {
        let args: Vec<String> = std::env::args().skip(2).collect();
        return upstream(&cfg, &cmd, &args).await;
    }
    let (invs, errs) = harness_manager_lib::scan_all(&cfg).await;
    for e in errs {
        eprintln!("ERROR {e}");
    }
    match cmd.as_str() {
        "scan" => {
            for inv in &invs {
                let locs = harness::locations_for(&cfg, &inv.machine);
                println!("== {} ({}) in {}ms", inv.machine, inv.hostname, inv.scanned_ms);
                for (b, p) in &inv.binaries {
                    println!("   bin {b:10} {}", p.as_deref().unwrap_or("-"));
                }
                for l in &locs {
                    if !inv.locations.get(&l.id).copied().unwrap_or(false) {
                        continue;
                    }
                    let n = inv.skills.iter().filter(|s| s.location == l.id).count();
                    let lints: usize = inv
                        .skills
                        .iter()
                        .filter(|s| s.location == l.id)
                        .map(|s| s.lints.len())
                        .sum();
                    match l.kind {
                        harness::LocationKind::SkillsDir => {
                            println!("   {:32} {n} skills, {lints} lint(s)", l.label)
                        }
                        harness::LocationKind::Instructions => println!("   {:32} present", l.label),
                    }
                }
            }
        }
        "drift" => {
            let mut by_name: BTreeMap<&str, Vec<(String, &str)>> = BTreeMap::new();
            for inv in &invs {
                for s in &inv.skills {
                    by_name
                        .entry(&s.name)
                        .or_default()
                        .push((format!("{}:{}", inv.machine, s.location), &s.tree_sha));
                }
            }
            for (name, copies) in by_name {
                let mut variants: Vec<&str> = copies.iter().map(|c| c.1).collect();
                variants.sort();
                variants.dedup();
                if variants.len() > 1 {
                    println!("{name}: {} variants across {} copies", variants.len(), copies.len());
                    for (at, sha) in copies {
                        println!("    {:40} {}", at, &sha[..12.min(sha.len())]);
                    }
                }
            }
        }
        "sync" => {
            let args: Vec<String> = std::env::args().skip(2).collect();
            let [skill, src] = args.as_slice() else {
                anyhow::bail!("usage: hm sync <skill> <machine>:<location>");
            };
            let (src_m, src_l) = src.split_once(':').ok_or_else(|| anyhow::anyhow!("source must be machine:location"))?;
            let src_tree = invs
                .iter()
                .filter(|i| i.machine == src_m)
                .flat_map(|i| &i.skills)
                .find(|s| &s.name == skill && s.location == src_l)
                .map(|s| s.tree_sha.clone())
                .ok_or_else(|| anyhow::anyhow!("{skill} not found at {src}"))?;
            for inv in &invs {
                for s in inv.skills.iter().filter(|s| &s.name == skill && s.tree_sha != src_tree) {
                    let r = harness_manager_lib::ops::sync_skill(
                        &cfg, src_m, src_l, skill, &inv.machine, &s.location, Some(&s.tree_sha),
                    )
                    .await?;
                    println!("{}:{} -> {}", inv.machine, s.location, serde_json::to_string(&r)?);
                }
            }
        }
        "fleet" | "deploy" => {
            let st = fleet::status(&cfg, false).await?;
            println!(
                "{} on {}: {} @ {} ({} skill/agents changes uncommitted, ahead {}, behind {})",
                st.path, st.machine, st.branch, st.head, st.changes.len(), st.ahead, st.behind
            );
            let only = std::env::args().nth(2);
            let plan = fleet::plan(&cfg, &invs, only.as_deref())?;
            for w in &plan.warnings {
                println!("warning: {w}");
            }
            for a in &plan.actions {
                println!("  {}", serde_json::to_string(a)?);
            }
            if plan.actions.is_empty() {
                println!("  nothing to deploy");
            }
            print_edited(&plan.edited);
            if cmd == "deploy" {
                for r in fleet::apply(&cfg, plan.actions, &plan.stamps).await? {
                    println!("{} {} {}", if r.ok { "ok  " } else { "FAIL" }, serde_json::to_string(&r.action)?, r.message);
                }
            }
        }
        "promote" => promote(&cfg, &invs).await?,
        "dump" => {
            let out = serde_json::json!({
                "setup": harness_manager_lib::setup_info(&cfg),
                "inventories": invs,
                "fleet_status": if cfg.fleet_info().is_some() {
                    serde_json::to_value(harness_manager_lib::fleet::status(&cfg, false).await.ok())?
                } else {
                    serde_json::Value::Null
                },
            });
            println!("{}", serde_json::to_string(&out)?);
        }
        other => anyhow::bail!("unknown command `{other}` ({USAGE})"),
    }
    Ok(())
}

/// `outdated`, `upgrade` and `track`: skills installed from a source (`metadata.source`).
async fn upstream(cfg: &Config, cmd: &str, args: &[String]) -> anyhow::Result<()> {
    let f = cfg.fleet_info().ok_or_else(|| anyhow::anyhow!("no [fleet] repository configured"))?;
    let before = fleet::status(cfg, false).await?;
    if let Some(e) = &before.error {
        anyhow::bail!("fleet repo: {e}");
    }
    if cmd == "track" {
        let [skill, source] = args else {
            anyhow::bail!("usage: hm track <skill> <source>");
        };
        let fetched = registry::fetch(cfg, source).await?;
        let r = registry::attach(cfg, skill, source, &fetched.id, true).await?;
        if r.matches {
            println!("{skill}: now tracks {source} (identical to the upstream copy)");
        } else {
            println!("{skill}: now tracks {source}; it differs from the upstream copy, so `hm upgrade {skill}` will replace it");
        }
        commit(cfg, &before, &format!("Track {skill} from {source}")).await?;
        println!("Run `hm deploy {skill}` to install it on the machines.");
        return Ok(());
    }
    let deploy = args.iter().any(|a| a == "--deploy");
    let only: Vec<&String> = args.iter().filter(|a| !a.starts_with("--")).collect();
    if let Some(bad) = args.iter().find(|a| a.starts_with("--") && *a != "--deploy") {
        anyhow::bail!("unknown option {bad} (usage: hm {cmd} [--deploy] [skill...])");
    }
    let invs = [scan::scan(cfg, cfg.machine(&f.machine)?).await?];
    let tracked: Vec<_> = registry::tracked(cfg, &invs)?
        .into_iter()
        .filter(|s| only.is_empty() || only.contains(&&s.name))
        .collect();
    for name in &only {
        if !tracked.iter().any(|s| &&s.name == name) {
            anyhow::bail!("{name} is not a repo skill with a recorded source (see `hm track`)");
        }
    }
    if tracked.is_empty() {
        println!("No repo skill records a source. Install with the app, or record one with `hm track <skill> <source>`.");
        return Ok(());
    }
    let results = registry::outdated(cfg, &tracked).await;
    for o in &results {
        let st = match o.status {
            UpstreamStatus::Current => "up to date",
            UpstreamStatus::Update => "update available",
            UpstreamStatus::Missing => "gone from source",
            UpstreamStatus::Error => "check failed",
        };
        println!("{:<32} {:<36} {st}{}", o.name, o.source, o.message.as_ref().map(|m| format!(": {m}")).unwrap_or_default());
    }
    let todo: Vec<_> = results.iter().filter(|o| o.status == UpstreamStatus::Update).collect();
    if cmd == "outdated" {
        if !todo.is_empty() {
            println!("\nRun `hm upgrade` to update {} skill{}.", todo.len(), if todo.len() == 1 { "" } else { "s" });
        }
        return Ok(());
    }
    if todo.is_empty() {
        println!("Nothing to upgrade.");
        return Ok(());
    }
    println!();
    let mut updated: Vec<String> = Vec::new();
    for o in todo {
        let item = registry::ImportItem { name: o.name.clone(), expected_tree: Some(o.repo_tree.clone()) };
        let id = o.staging.as_deref().unwrap_or_default();
        for r in registry::import(cfg, id, &o.source, &[item], &o.targets).await? {
            println!("{} {} {}", if r.ok { "ok  " } else { "FAIL" }, r.name, r.message);
            if r.ok {
                updated.push(r.name);
            }
        }
    }
    if updated.is_empty() {
        anyhow::bail!("no skill was updated");
    }
    let message = format!("Update {} from upstream", updated.join(", "));
    commit(cfg, &before, &message).await?;
    if !deploy {
        println!("Run `hm deploy` to install the new version{} on the machines.", if updated.len() == 1 { "" } else { "s" });
        return Ok(());
    }
    let (invs, errs) = harness_manager_lib::scan_all(cfg).await;
    for e in errs {
        eprintln!("ERROR {e}");
    }
    for name in &updated {
        let plan = fleet::plan(cfg, &invs, Some(name))?;
        for w in &plan.warnings {
            println!("warning: {w}");
        }
        print_edited(&plan.edited);
        for r in fleet::apply(cfg, plan.actions, &plan.stamps).await? {
            println!("{} {} {}", if r.ok { "ok  " } else { "FAIL" }, serde_json::to_string(&r.action)?, r.message);
        }
    }
    Ok(())
}

/// Copies a deploy leaves alone because they were edited on their machine.
fn print_edited(edited: &[fleet::Edited]) {
    for e in edited {
        let why = match (&e.deployed, e.repo_changed) {
            (None, _) => "differs from the repo, no deploy record",
            (Some(_), true) => "edited on the machine, and the repo changed too",
            (Some(_), false) => "edited on the machine",
        };
        println!("  skipped {} on {}:{}: {why} (`hm promote {} {}:{}` to make it the repo version)", e.skill, e.machine, e.location, e.skill, e.machine, e.location);
    }
}

/// `hm promote <skill> <machine>[:<location>]`: copy that copy into the repo (keeping the
/// repo's target machines), commit it, and deploy it to every other copy.
async fn promote(cfg: &Config, invs: &[harness_manager_lib::scan::Inventory]) -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(2).collect();
    let [skill, at] = args.as_slice() else {
        anyhow::bail!("usage: hm promote <skill> <machine>[:<location>]");
    };
    let f = cfg.fleet_info().ok_or_else(|| anyhow::anyhow!("no [fleet] repository configured"))?;
    let (machine, location) = match at.split_once(':') {
        Some((m, l)) => (m, Some(l)),
        None => (at.as_str(), None),
    };
    let inv = invs.iter().find(|i| i.machine == machine).ok_or_else(|| anyhow::anyhow!("{machine} was not scanned"))?;
    if skill == fleet::INSTRUCTIONS {
        return promote_instructions(cfg, invs, &f, inv, location).await;
    }
    let repo = invs
        .iter()
        .find(|i| i.machine == f.machine)
        .and_then(|i| i.skills.iter().find(|s| s.location == harness::FLEET && &s.name == skill))
        .ok_or_else(|| anyhow::anyhow!("{skill} is not in the fleet repository"))?;
    let copies: Vec<_> = inv
        .skills
        .iter()
        .filter(|s| &s.name == skill && s.location != harness::FLEET && location.is_none_or(|l| l == s.location))
        .collect();
    let mut trees: Vec<&str> = copies.iter().map(|c| c.tree_sha.as_str()).collect();
    trees.sort();
    trees.dedup();
    let src = match (copies.first(), trees.len()) {
        (None, _) => anyhow::bail!("{machine} has no copy of {skill}{}", location.map(|l| format!(" in {l}")).unwrap_or_default()),
        (Some(c), 1) => c,
        _ => anyhow::bail!(
            "{machine} has differing copies of {skill}; name one: {}",
            copies.iter().map(|c| format!("{machine}:{}", c.location)).collect::<Vec<_>>().join(", ")
        ),
    };
    if src.tree_sha == repo.tree_sha {
        println!("{machine}:{} already matches the repo; deploying it.", src.location);
    } else {
        let before = fleet::status(cfg, false).await?;
        if !before.changes.is_empty() {
            anyhow::bail!("the repo's skills or agents folder has uncommitted changes; commit or discard them first");
        }
        let targets = repo.frontmatter.as_ref().and_then(|fm| fm.machines.clone()).unwrap_or_default();
        match fleet::add(cfg, machine, &src.location, skill, Some(&targets), Some(&repo.tree_sha)).await? {
            harness_manager_lib::ops::WriteOutcome::Ok { .. } => {}
            harness_manager_lib::ops::WriteOutcome::Conflict { .. } => anyhow::bail!("the repo copy changed since the scan; run it again"),
        }
        commit(cfg, &before, &format!("Update {skill} from {machine}")).await?;
    }
    let (invs, errs) = harness_manager_lib::scan_all(cfg).await;
    for e in errs {
        eprintln!("ERROR {e}");
    }
    let plan = fleet::plan(cfg, &invs, Some(skill))?;
    for w in &plan.warnings {
        println!("warning: {w}");
    }
    print_edited(&plan.edited);
    for r in fleet::apply(cfg, plan.actions, &plan.stamps).await? {
        println!("{} {} {}", if r.ok { "ok  " } else { "FAIL" }, serde_json::to_string(&r.action)?, r.message);
    }
    Ok(())
}

/// `hm promote AGENTS.md <machine>[:<location>]`: the same for the global instructions file.
async fn promote_instructions(
    cfg: &Config,
    invs: &[harness_manager_lib::scan::Inventory],
    f: &harness_manager_lib::config::FleetInfo,
    inv: &harness_manager_lib::scan::Inventory,
    location: Option<&str>,
) -> anyhow::Result<()> {
    let machine = &inv.machine;
    let repo = invs
        .iter()
        .find(|i| i.machine == f.machine)
        .and_then(|i| i.instructions.iter().find(|x| x.location == harness::FLEET_AGENTS));
    let copies: Vec<_> = inv
        .instructions
        .iter()
        .filter(|x| x.location != harness::FLEET_AGENTS && location.is_none_or(|l| l == x.location))
        .collect();
    let mut shas: Vec<&str> = copies.iter().map(|c| c.sha.as_str()).collect();
    shas.sort();
    shas.dedup();
    let src = match (copies.first(), shas.len()) {
        (None, _) => anyhow::bail!("{machine} has no instructions file{}", location.map(|l| format!(" in {l}")).unwrap_or_default()),
        (Some(c), 1) => c,
        _ => anyhow::bail!(
            "{machine} has differing instructions files; name one: {}",
            copies.iter().map(|c| format!("{machine}:{}", c.location)).collect::<Vec<_>>().join(", ")
        ),
    };
    if repo.is_some_and(|r| r.sha == src.sha) {
        println!("{machine}:{} already matches the repo; deploying it.", src.location);
    } else {
        let before = fleet::status(cfg, false).await?;
        if !before.changes.is_empty() {
            anyhow::bail!("the repo's skills or agents folder has uncommitted changes; commit or discard them first");
        }
        match fleet::add_instructions(cfg, machine, &src.location, repo.map(|r| r.sha.as_str())).await? {
            harness_manager_lib::ops::WriteOutcome::Ok { .. } => {}
            harness_manager_lib::ops::WriteOutcome::Conflict { .. } => anyhow::bail!("the repo copy changed since the scan; run it again"),
        }
        commit(cfg, &before, &format!("Update {} from {machine}", fleet::INSTRUCTIONS)).await?;
    }
    let (invs, errs) = harness_manager_lib::scan_all(cfg).await;
    for e in errs {
        eprintln!("ERROR {e}");
    }
    let plan = fleet::plan(cfg, &invs, Some(fleet::INSTRUCTIONS))?;
    for w in &plan.warnings {
        println!("warning: {w}");
    }
    print_edited(&plan.edited);
    for r in fleet::apply(cfg, plan.actions, &plan.stamps).await? {
        println!("{} {} {}", if r.ok { "ok  " } else { "FAIL" }, serde_json::to_string(&r.action)?, r.message);
    }
    Ok(())
}

/// Commit (and push when there is an upstream), unless the skills folder already had
/// uncommitted changes before this command: those are not ours to commit.
async fn commit(cfg: &Config, before: &fleet::FleetStatus, message: &str) -> anyhow::Result<()> {
    if !before.changes.is_empty() {
        println!("The repo's skills or agents folder had uncommitted changes, so this change is left uncommitted too.");
        return Ok(());
    }
    let r = fleet::commit(cfg, message, before.upstream.is_some()).await?;
    println!("{}", r.message);
    if !r.ok {
        anyhow::bail!("commit failed");
    }
    Ok(())
}
