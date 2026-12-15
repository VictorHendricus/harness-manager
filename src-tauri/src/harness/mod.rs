//! Harness adapters.
//!
//! An adapter declares *where* a harness reads instructions and skills from. Most of
//! an adapter is data, so supporting a new harness (Gemini CLI, Cursor, ...) means
//! adding one file here and registering it in [`all`].
//!
//! Locations are shared: the same directory can be read by several harnesses
//! (e.g. OpenCode also reads `~/.claude/skills`). Locations are therefore keyed by a
//! stable `id`; adapters that reference the same id must agree on its path.

mod antigravity;
mod claude;
mod codex;
mod opencode;

use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LocationKind {
    /// A single always-loaded instructions file (CLAUDE.md, AGENTS.md).
    Instructions,
    /// A directory of `<name>/SKILL.md` skill folders.
    SkillsDir,
}

/// How a harness relates to a location.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    /// The harness's own native location.
    Native,
    /// Read for compatibility with another harness's layout.
    Compat,
}

#[derive(Debug, Clone)]
pub struct LocationSpec {
    pub id: &'static str,
    /// Path relative to `$HOME`.
    pub home_rel: &'static str,
    pub kind: LocationKind,
    pub role: Role,
    pub label: &'static str,
}

pub trait HarnessAdapter: Send + Sync {
    fn id(&self) -> &'static str;
    fn name(&self) -> &'static str;
    /// Executable names used to detect an installation.
    fn binaries(&self) -> &'static [&'static str];
    /// Global (user-level) locations this harness reads.
    fn global_locations(&self) -> Vec<LocationSpec>;
    /// Skills location to install into when deploying, unless the harness already
    /// sees the skill through another location it reads.
    fn skills_install(&self) -> Option<&'static str> {
        None
    }
    /// Instructions file to write when deploying the fleet's global instructions.
    fn instructions_install(&self) -> Option<&'static str> {
        None
    }
}

pub fn all() -> Vec<Box<dyn HarnessAdapter>> {
    vec![
        Box::new(claude::ClaudeCode),
        Box::new(codex::Codex),
        Box::new(opencode::OpenCode),
        Box::new(antigravity::Antigravity),
    ]
}

#[derive(Debug, Clone, Serialize)]
pub struct HarnessInfo {
    pub id: &'static str,
    pub name: &'static str,
    pub binaries: &'static [&'static str],
    pub skills_install: Option<&'static str>,
    pub instructions_install: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Consumer {
    pub harness: &'static str,
    pub role: Role,
}

/// A location merged across all adapters that read it.
#[derive(Debug, Clone, Serialize)]
pub struct Location {
    pub id: String,
    pub home_rel: String,
    pub kind: LocationKind,
    pub label: String,
    pub consumers: Vec<Consumer>,
}

/// Id of the pseudo-location for the fleet repository's skills folder. It exists only
/// on the fleet machine and no harness reads it.
pub const FLEET: &str = "fleet";

/// Id of the pseudo-location for the fleet repository's global instructions file
/// (`agents/AGENTS.md`). Like [`FLEET`], it exists only on the fleet machine.
pub const FLEET_AGENTS: &str = "fleet-agents";

/// A location that belongs to the fleet repository rather than to a harness.
pub fn is_fleet(id: &str) -> bool {
    id == FLEET || id == FLEET_AGENTS
}

/// Locations present on `machine`: every harness location, plus the fleet repo's
/// skills folder and instructions file on the fleet machine.
pub fn locations_for(cfg: &crate::config::Config, machine: &str) -> Vec<Location> {
    let mut locs = locations();
    if let Some(f) = cfg.fleet_info()
        && f.machine == machine
    {
        locs.push(Location {
            id: FLEET.into(),
            label: format!("~/{}", f.skills_rel),
            home_rel: f.skills_rel.clone(),
            kind: LocationKind::SkillsDir,
            consumers: Vec::new(),
        });
        locs.push(fleet_agents_location(&f));
    }
    locs
}

/// The fleet repo's instructions file as a location.
pub fn fleet_agents_location(f: &crate::config::FleetInfo) -> Location {
    Location {
        id: FLEET_AGENTS.into(),
        label: format!("~/{}", f.agents_file_rel),
        home_rel: f.agents_file_rel.clone(),
        kind: LocationKind::Instructions,
        consumers: Vec::new(),
    }
}

pub fn harness_infos() -> Vec<HarnessInfo> {
    all()
        .iter()
        .map(|a| HarnessInfo {
            id: a.id(),
            name: a.name(),
            binaries: a.binaries(),
            skills_install: a.skills_install(),
            instructions_install: a.instructions_install(),
        })
        .collect()
}

/// All known locations, merged by id, in declaration order.
pub fn locations() -> Vec<Location> {
    let mut order: Vec<&'static str> = Vec::new();
    let mut by_id: BTreeMap<&'static str, Location> = BTreeMap::new();
    for adapter in all() {
        for spec in adapter.global_locations() {
            let entry = by_id.entry(spec.id).or_insert_with(|| {
                order.push(spec.id);
                Location {
                    id: spec.id.into(),
                    home_rel: spec.home_rel.into(),
                    kind: spec.kind,
                    label: spec.label.into(),
                    consumers: Vec::new(),
                }
            });
            debug_assert_eq!(entry.home_rel, spec.home_rel, "location {} path mismatch", spec.id);
            // Prefer the native owner's label.
            if spec.role == Role::Native {
                entry.label = spec.label.into();
            }
            entry.consumers.push(Consumer { harness: adapter.id(), role: spec.role });
        }
    }
    order.into_iter().filter_map(|id| by_id.remove(id)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_locations_merge() {
        let locs = locations();
        let claude_skills = locs.iter().find(|l| l.id == "claude-skills").unwrap();
        assert!(claude_skills.consumers.iter().any(|c| c.harness == "opencode"));
        let ids: std::collections::HashSet<_> = locs.iter().map(|l| l.id.as_str()).collect();
        assert_eq!(ids.len(), locs.len());
    }
}
