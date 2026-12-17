pub mod config;
pub mod discover;
pub mod fleet;
pub mod harness;
pub mod host;
pub mod ops;
pub mod registry;
pub mod scan;
pub mod skill;
pub mod stack;
pub mod update;

use config::{Config, MachineConfig};
use harness::{FLEET, FLEET_AGENTS};
use serde::Serialize;

/// Errors cross the IPC boundary as plain strings.
type CmdResult<T> = Result<T, String>;

fn err(e: anyhow::Error) -> String {
    format!("{e:#}")
}

/// Which part of the fleet repo a write at `machine`/`location` touched, if any.
fn repo_path(cfg: &Config, machine: &str, location: &str, skill: Option<&str>) -> Option<String> {
    let f = cfg.fleet_info()?;
    if f.machine != machine {
        return None;
    }
    match (location, skill) {
        (FLEET, Some(s)) => Some(fleet::skill_path(&f, s)),
        (FLEET_AGENTS, _) => Some(fleet::agents_path(&f)),
        _ => None,
    }
}

/// Every change hm makes in the fleet repo becomes a local commit of just the paths it
/// touched. The write already happened, so a failed commit is reported, not raised.
async fn autocommit(cfg: &Config, message: &str, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }
    match fleet::autocommit(cfg, message, &paths).await {
        Ok(r) if !r.ok => eprintln!("autocommit \"{message}\": {}", r.message),
        Err(e) => eprintln!("autocommit \"{message}\": {e:#}"),
        _ => {}
    }
}

fn written(o: &ops::WriteOutcome) -> bool {
    matches!(o, ops::WriteOutcome::Ok { .. })
}

#[derive(Serialize)]
pub struct Setup {
    config_path: String,
    machines: Vec<MachineView>,
    harnesses: Vec<harness::HarnessInfo>,
    locations: Vec<harness::Location>,
    fleet: Option<config::FleetInfo>,
}

#[derive(Serialize)]
pub struct MachineView {
    id: String,
    label: String,
    ssh: Option<String>,
}

impl From<&MachineConfig> for MachineView {
    fn from(m: &MachineConfig) -> Self {
        MachineView { id: m.id.clone(), label: m.display().to_string(), ssh: m.ssh.clone() }
    }
}

pub fn setup_info(cfg: &Config) -> Setup {
    let fleet = cfg.fleet_info();
    // The repo's instructions file is listed with the harness locations (the skills
    // folder is not; the UI adds that one itself). It exists only on the fleet machine.
    let mut locations = harness::locations();
    locations.extend(fleet.as_ref().map(harness::fleet_agents_location));
    Setup {
        config_path: config::config_path().display().to_string(),
        machines: cfg.machines.iter().map(MachineView::from).collect(),
        harnesses: harness::harness_infos(),
        locations,
        fleet,
    }
}

#[tauri::command]
fn get_setup() -> CmdResult<Setup> {
    Ok(setup_info(&Config::load().map_err(err)?))
}

/// A host from `~/.ssh/config`, and whether it is already one of our machines.
#[derive(Serialize)]
pub struct SshHostView {
    #[serde(flatten)]
    host: discover::SshHost,
    /// Id of the configured machine that uses this host.
    added_as: Option<String>,
}

#[tauri::command]
fn list_ssh_hosts() -> CmdResult<Vec<SshHostView>> {
    let cfg = Config::load().map_err(err)?;
    Ok(discover::ssh_hosts()
        .into_iter()
        .map(|host| {
            let added_as = cfg
                .machines
                .iter()
                .find(|m| {
                    m.ssh.as_deref().is_some_and(|d| d == host.alias || host.aliases.iter().any(|a| a == d))
                })
                .map(|m| m.id.clone());
            SshHostView { host, added_as }
        })
        .collect())
}

/// Connect to a host and report which harnesses it has. Reads nothing else and writes nothing.
#[tauri::command]
async fn probe_host(dest: String) -> CmdResult<scan::Probe> {
    config::check_ssh_dest(&dest).map_err(err)?;
    let m = MachineConfig { id: "probe".into(), label: None, ssh: Some(dest) };
    scan::probe(&m).await.map_err(err)
}

#[tauri::command]
fn add_machine(dest: String) -> CmdResult<MachineView> {
    Config::add_machine(&dest).map(|m| MachineView::from(&m)).map_err(err)
}

#[tauri::command]
async fn scan_machine(machine: String) -> CmdResult<scan::Inventory> {
    let cfg = Config::load().map_err(err)?;
    let m = cfg.machine(&machine).map_err(err)?;
    scan::scan(&cfg, m).await.map_err(err)
}

#[tauri::command]
async fn write_instructions(
    machine: String,
    location: String,
    content: String,
    expected: Option<String>,
) -> CmdResult<ops::WriteOutcome> {
    let cfg = Config::load().map_err(err)?;
    let out = ops::write_instructions(&cfg, &machine, &location, &content, expected.as_deref())
        .await
        .map_err(err)?;
    if written(&out) {
        autocommit(&cfg, "Edit AGENTS.md", repo_path(&cfg, &machine, &location, None).into_iter().collect()).await;
    }
    Ok(out)
}

#[tauri::command]
async fn remove_instructions(
    machine: String,
    location: String,
    expected: String,
) -> CmdResult<ops::WriteOutcome> {
    let cfg = Config::load().map_err(err)?;
    let out = ops::remove_instructions(&cfg, &machine, &location, &expected).await.map_err(err)?;
    if written(&out) {
        autocommit(&cfg, "Delete AGENTS.md", repo_path(&cfg, &machine, &location, None).into_iter().collect()).await;
    }
    Ok(out)
}

#[tauri::command]
async fn write_skill_md(
    machine: String,
    location: String,
    skill: String,
    content: String,
    expected: Option<String>,
) -> CmdResult<ops::WriteOutcome> {
    let cfg = Config::load().map_err(err)?;
    let out = ops::write_skill_md(&cfg, &machine, &location, &skill, &content, expected.as_deref())
        .await
        .map_err(err)?;
    if written(&out) {
        let paths = repo_path(&cfg, &machine, &location, Some(&skill)).into_iter().collect();
        autocommit(&cfg, &format!("Edit {skill}"), paths).await;
    }
    Ok(out)
}

#[tauri::command]
async fn create_skill(
    name: String,
    description: String,
    body: String,
    targets: Vec<ops::NewTarget>,
) -> CmdResult<Vec<ops::CreateResult>> {
    let cfg = Config::load().map_err(err)?;
    let out = ops::create_skill(&cfg, &name, &description, &body, &targets).await.map_err(err)?;
    let paths = out
        .iter()
        .filter(|r| r.ok)
        .filter_map(|r| repo_path(&cfg, &r.machine, &r.location, Some(&name)))
        .collect();
    autocommit(&cfg, &format!("Add {name}"), paths).await;
    Ok(out)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn sync_skill(
    src_machine: String,
    src_location: String,
    skill: String,
    dst_machine: String,
    dst_location: String,
    expected_tree: Option<String>,
) -> CmdResult<ops::WriteOutcome> {
    let cfg = Config::load().map_err(err)?;
    let out = ops::sync_skill(
        &cfg,
        &src_machine,
        &src_location,
        &skill,
        &dst_machine,
        &dst_location,
        expected_tree.as_deref(),
    )
    .await
    .map_err(err)?;
    if written(&out) {
        let paths = repo_path(&cfg, &dst_machine, &dst_location, Some(&skill)).into_iter().collect();
        autocommit(&cfg, &format!("Take {skill} from {src_machine}"), paths).await;
    }
    Ok(out)
}

/// Scan every machine; failures become warnings.
pub async fn scan_all(cfg: &Config) -> (Vec<scan::Inventory>, Vec<String>) {
    let results = futures::future::join_all(cfg.machines.iter().map(|m| scan::scan(cfg, m))).await;
    let mut invs = Vec::new();
    let mut errs = Vec::new();
    for (m, r) in cfg.machines.iter().zip(results) {
        match r {
            Ok(i) => invs.push(i),
            Err(e) => errs.push(format!("{}: {e:#}", m.display())),
        }
    }
    (invs, errs)
}

#[tauri::command]
async fn fleet_status(fetch: bool) -> CmdResult<fleet::FleetStatus> {
    let cfg = Config::load().map_err(err)?;
    fleet::status(&cfg, fetch).await.map_err(err)
}

#[tauri::command]
async fn fleet_commit(message: String, push: bool) -> CmdResult<fleet::GitResult> {
    let cfg = Config::load().map_err(err)?;
    fleet::commit(&cfg, &message, push).await.map_err(err)
}

#[tauri::command]
async fn fleet_diff() -> CmdResult<fleet::GitResult> {
    let cfg = Config::load().map_err(err)?;
    fleet::diff(&cfg).await.map_err(err)
}

#[tauri::command]
async fn fleet_push() -> CmdResult<fleet::GitResult> {
    let cfg = Config::load().map_err(err)?;
    fleet::push(&cfg).await.map_err(err)
}

#[tauri::command]
async fn fleet_pull(prefer: Option<fleet::Prefer>) -> CmdResult<fleet::GitResult> {
    let cfg = Config::load().map_err(err)?;
    fleet::pull_with(&cfg, prefer).await.map_err(err)
}

#[tauri::command]
async fn fleet_log(limit: Option<u32>) -> CmdResult<fleet::History> {
    let cfg = Config::load().map_err(err)?;
    fleet::log(&cfg, limit.unwrap_or(100)).await.map_err(err)
}

#[tauri::command]
async fn fleet_show(id: String) -> CmdResult<Vec<fleet::FileChange>> {
    let cfg = Config::load().map_err(err)?;
    fleet::show(&cfg, &id).await.map_err(err)
}

#[tauri::command]
async fn fleet_incoming() -> CmdResult<fleet::Incoming> {
    let cfg = Config::load().map_err(err)?;
    fleet::incoming(&cfg).await.map_err(err)
}

#[tauri::command]
async fn fleet_revert(id: String) -> CmdResult<fleet::GitResult> {
    let cfg = Config::load().map_err(err)?;
    fleet::revert(&cfg, &id).await.map_err(err)
}

/// Commit the given repo paths (relative to the repo) that changed outside hm.
#[tauri::command]
async fn fleet_autocommit(message: String, paths: Vec<String>) -> CmdResult<fleet::GitResult> {
    let cfg = Config::load().map_err(err)?;
    fleet::autocommit(&cfg, &message, &paths).await.map_err(err)
}

#[tauri::command]
async fn fleet_add(
    src_machine: String,
    src_location: String,
    skill: String,
    targets: Option<Vec<String>>,
    expected_tree: Option<String>,
) -> CmdResult<ops::WriteOutcome> {
    let cfg = Config::load().map_err(err)?;
    let out = fleet::add(&cfg, &src_machine, &src_location, &skill, targets.as_deref(), expected_tree.as_deref())
        .await
        .map_err(err)?;
    if written(&out) && let Some(f) = cfg.fleet_info() {
        autocommit(&cfg, &format!("Take {skill} from {src_machine}"), vec![fleet::skill_path(&f, &skill)]).await;
    }
    Ok(out)
}

#[tauri::command]
async fn fleet_add_instructions(
    src_machine: String,
    src_location: String,
    expected: Option<String>,
) -> CmdResult<ops::WriteOutcome> {
    let cfg = Config::load().map_err(err)?;
    let out = fleet::add_instructions(&cfg, &src_machine, &src_location, expected.as_deref()).await.map_err(err)?;
    if written(&out) && let Some(f) = cfg.fleet_info() {
        autocommit(&cfg, &format!("Take AGENTS.md from {src_machine}"), vec![fleet::agents_path(&f)]).await;
    }
    Ok(out)
}

#[tauri::command]
async fn fleet_set_targets(skill: String, targets: Vec<String>) -> CmdResult<ops::WriteOutcome> {
    let cfg = Config::load().map_err(err)?;
    let out = fleet::set_targets(&cfg, &skill, &targets).await.map_err(err)?;
    if written(&out) && let Some(f) = cfg.fleet_info() {
        let to = if targets.is_empty() { "every machine".to_string() } else { targets.join(", ") };
        autocommit(&cfg, &format!("Deploy {skill} to {to}"), vec![fleet::skill_path(&f, &skill)]).await;
    }
    Ok(out)
}

#[tauri::command]
async fn fleet_plan(only: Option<String>) -> CmdResult<fleet::Plan> {
    let cfg = Config::load().map_err(err)?;
    let (invs, errs) = scan_all(&cfg).await;
    let mut plan = fleet::plan(&cfg, &invs, only.as_deref()).map_err(err)?;
    plan.warnings.extend(errs);
    Ok(plan)
}

#[tauri::command]
async fn fleet_apply(
    actions: Vec<fleet::Action>,
    stamps: Option<Vec<fleet::Stamp>>,
    complete: Option<Vec<String>>,
) -> CmdResult<Vec<fleet::ActionResult>> {
    let cfg = Config::load().map_err(err)?;
    let results = fleet::apply(&cfg, actions, &stamps.unwrap_or_default()).await.map_err(err)?;
    // A machine whose whole plan was deployed without errors now holds HEAD.
    let done: Vec<String> = complete
        .unwrap_or_default()
        .into_iter()
        .filter(|m| results.iter().all(|r| r.action.machine() != m || r.ok))
        .collect();
    if !done.is_empty()
        && let Err(e) = fleet::record_deployed(&cfg, &done).await
    {
        eprintln!("record deploy: {e:#}");
    }
    Ok(results)
}

#[tauri::command]
async fn remove_skill(
    machine: String,
    location: String,
    skill: String,
    expected_tree: String,
) -> CmdResult<ops::WriteOutcome> {
    let cfg = Config::load().map_err(err)?;
    let out = ops::remove_skill(&cfg, &machine, &location, &skill, &expected_tree).await.map_err(err)?;
    if written(&out) {
        let paths = repo_path(&cfg, &machine, &location, Some(&skill)).into_iter().collect();
        autocommit(&cfg, &format!("Delete {skill}"), paths).await;
    }
    Ok(out)
}

#[tauri::command]
async fn skill_files(
    machine: String,
    location: String,
    skill: String,
) -> CmdResult<Vec<ops::SkillFile>> {
    let cfg = Config::load().map_err(err)?;
    ops::skill_files(&cfg, &machine, &location, &skill).await.map_err(err)
}

#[tauri::command]
async fn registry_search(query: String) -> CmdResult<Vec<registry::Hit>> {
    let cfg = Config::load().map_err(err)?;
    registry::search(&cfg, &query).await.map_err(err)
}

#[tauri::command]
async fn registry_fetch(source: String) -> CmdResult<registry::Fetched> {
    let cfg = Config::load().map_err(err)?;
    registry::fetch(&cfg, &source).await.map_err(err)
}

#[tauri::command]
async fn registry_import(
    id: String,
    source: String,
    items: Vec<registry::ImportItem>,
    targets: Vec<String>,
) -> CmdResult<Vec<registry::ImportResult>> {
    let cfg = Config::load().map_err(err)?;
    let out = registry::import(&cfg, &id, &source, &items, &targets).await.map_err(err)?;
    if let Some(f) = cfg.fleet_info() {
        let ok: Vec<&str> = out.iter().filter(|r| r.ok).map(|r| r.name.as_str()).collect();
        let paths = ok.iter().map(|n| fleet::skill_path(&f, n)).collect();
        autocommit(&cfg, &format!("Install {} from {source}", ok.join(", ")), paths).await;
    }
    Ok(out)
}

/// Compare every repo skill that records a source with that source now.
#[tauri::command]
async fn registry_outdated() -> CmdResult<Vec<registry::Outdated>> {
    let cfg = Config::load().map_err(err)?;
    let f = cfg.fleet_info().ok_or("no [fleet] repository configured")?;
    let inv = scan::scan(&cfg, cfg.machine(&f.machine).map_err(err)?).await.map_err(err)?;
    let invs = [inv];
    let tracked = registry::tracked(&cfg, &invs).map_err(err)?;
    Ok(registry::outdated(&cfg, &tracked).await)
}

#[tauri::command]
async fn registry_attach(name: String, source: String, id: String, write: bool) -> CmdResult<registry::Attached> {
    let cfg = Config::load().map_err(err)?;
    let out = registry::attach(&cfg, &name, &source, &id, write).await.map_err(err)?;
    if write && let Some(f) = cfg.fleet_info() {
        autocommit(&cfg, &format!("Track {name} from {source}"), vec![fleet::skill_path(&f, &name)]).await;
    }
    Ok(out)
}

#[tauri::command]
fn stack_default_path(name: String) -> String {
    stack::default_path(&name)
}

#[tauri::command]
async fn stack_export(
    name: String,
    note: String,
    items: Vec<stack::ExportItem>,
    path: String,
) -> CmdResult<stack::Exported> {
    let cfg = Config::load().map_err(err)?;
    stack::export(&cfg, &name, &note, &items, &path).await.map_err(err)
}

#[tauri::command]
fn stack_read(content: String) -> CmdResult<stack::Preview> {
    stack::preview(&content).map_err(err)
}

#[tauri::command]
async fn stack_install(content: String, items: Vec<stack::InstallItem>) -> CmdResult<Vec<stack::InstallResult>> {
    let cfg = Config::load().map_err(err)?;
    let out = stack::install(&cfg, &content, &items).await.map_err(err)?;
    let ok: Vec<&stack::InstallResult> = out
        .iter()
        .filter(|r| r.ok && repo_path(&cfg, &r.machine, &r.location, Some(&r.skill)).is_some())
        .collect();
    let names: Vec<&str> = ok.iter().map(|r| r.skill.as_str()).collect();
    let paths = ok.iter().filter_map(|r| repo_path(&cfg, &r.machine, &r.location, Some(&r.skill))).collect();
    autocommit(&cfg, &format!("Install {} from a stack", names.join(", ")), paths).await;
    Ok(out)
}

#[tauri::command]
fn stack_reveal(path: String) -> CmdResult<()> {
    stack::reveal(&path).map_err(err)
}

#[tauri::command]
async fn update_check() -> CmdResult<update::UpdateInfo> {
    let pre = Config::load().map(|c| c.updates.prereleases).unwrap_or(false);
    Ok(update::check(pre).await)
}

#[tauri::command]
async fn update_install(tag: String) -> CmdResult<update::InstallResult> {
    update::install(&tag).await.map_err(err)
}

#[tauri::command]
fn update_relaunch(app: tauri::AppHandle) -> CmdResult<()> {
    update::relaunch().map_err(err)?;
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn open_url(url: String) -> CmdResult<()> {
    update::open_url(&url).map_err(err)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            get_setup,
            list_ssh_hosts,
            probe_host,
            add_machine,
            scan_machine,
            create_skill,
            write_instructions,
            remove_instructions,
            write_skill_md,
            sync_skill,
            skill_files,
            remove_skill,
            fleet_status,
            fleet_commit,
            fleet_push,
            fleet_diff,
            fleet_pull,
            fleet_add,
            fleet_add_instructions,
            fleet_set_targets,
            fleet_plan,
            fleet_apply,
            fleet_log,
            fleet_show,
            fleet_incoming,
            fleet_revert,
            fleet_autocommit,
            registry_search,
            registry_fetch,
            registry_import,
            registry_outdated,
            registry_attach,
            stack_default_path,
            stack_export,
            stack_read,
            stack_install,
            stack_reveal,
            update_check,
            update_install,
            update_relaunch,
            open_url
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
