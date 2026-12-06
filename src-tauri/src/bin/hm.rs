//! `hm` — command-line companion: inventory and drift report without the GUI.
//!
//!   hm scan            per-machine summary
//!   hm drift           skills whose copies differ
//!   hm script          print the scan script (debugging)
//!   hm sync <skill> <machine>:<location>   copy that copy over every differing copy
//!   hm fleet           fleet repo status and deploy plan
//!   hm deploy [skill]  apply the deploy plan
//!   hm find <query>     search the skills registry
//!   hm fetch <source>   stage a registry source for review (does not import)
//!   hm version          version and commit this build was made from
//!   hm update [--install]  check the source checkout for updates (and install them)
//!   hm dump            JSON {setup, inventories} (UI fixture for browser mock mode)

use harness_manager_lib::{config::Config, fleet, harness, registry, scan, update};
use std::collections::BTreeMap;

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
        let u = update::check().await;
        if let Some(e) = &u.error {
            anyhow::bail!("{e}");
        }
        if u.behind == 0 {
            println!("Up to date with {}.", u.upstream.as_deref().unwrap_or("upstream"));
            return Ok(());
        }
        println!("{} new commit(s) on {}:", u.behind, u.upstream.as_deref().unwrap_or("upstream"));
        for c in &u.changes {
            println!("  - {c}");
        }
        if std::env::args().nth(2).as_deref() == Some("--install") {
            println!("Running install.sh --update in {} …", u.source_dir);
            let r = update::install().await?;
            print!("{}", r.log);
            if !r.ok {
                anyhow::bail!("update failed");
            }
        } else {
            println!("Run `hm update --install` (or ./install.sh --update in {}).", u.source_dir);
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
                "{} on {}: {} @ {} ({} skill changes uncommitted, ahead {}, behind {})",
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
                println!("  everything matches the repo");
            }
            if cmd == "deploy" {
                for r in fleet::apply(&cfg, plan.actions).await? {
                    println!("{} {} {}", if r.ok { "ok  " } else { "FAIL" }, serde_json::to_string(&r.action)?, r.message);
                }
            }
        }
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
        other => anyhow::bail!("unknown command `{other}` (scan | drift | sync | fleet | deploy | find | fetch | version | update | dump | script)"),
    }
    Ok(())
}
