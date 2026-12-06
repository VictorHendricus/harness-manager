//! App configuration: which machines to manage and how to reach them.
//!
//! Lives at `~/.config/harness-manager/config.toml`:
//!
//! ```toml
//! [[machines]]
//! id = "laptop"            # local machine (no `ssh` key)
//!
//! [[machines]]
//! id = "server"
//! ssh = "server"           # an alias or user@host understood by the system `ssh`
//!
//! [fleet]                  # optional: a git repo that defines which skills go where
//! path = "~/fleet"         # repo checkout, relative to $HOME on the fleet machine
//! skills = "skills"        # skills folder inside the repo (default "skills")
//! machine = "laptop"       # where the checkout lives (default: the local machine)
//!
//! [updates]
//! prereleases = false      # also offer GitHub pre-releases
//! ```

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    #[serde(default)]
    pub machines: Vec<MachineConfig>,
    #[serde(default)]
    pub fleet: Option<FleetConfig>,
    #[serde(default)]
    pub updates: UpdatesConfig,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdatesConfig {
    /// Also offer pre-releases (betas), not just stable releases.
    #[serde(default)]
    pub prereleases: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FleetConfig {
    pub path: String,
    #[serde(default)]
    pub skills: Option<String>,
    #[serde(default)]
    pub machine: Option<String>,
}

/// Resolved fleet settings.
#[derive(Debug, Clone, Serialize)]
pub struct FleetInfo {
    pub machine: String,
    /// Repo path relative to `$HOME`.
    pub repo_rel: String,
    /// Skills folder inside the repo, relative to the repo.
    pub skills_sub: String,
    /// Skills folder relative to `$HOME`.
    pub skills_rel: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MachineConfig {
    pub id: String,
    /// Display name; defaults to `id`.
    #[serde(default)]
    pub label: Option<String>,
    /// SSH destination (alias from `~/.ssh/config`, or `user@host`). Absent = this machine.
    #[serde(default)]
    pub ssh: Option<String>,
}

impl MachineConfig {
    pub fn display(&self) -> &str {
        self.label.as_deref().unwrap_or(&self.id)
    }
}

pub fn config_path() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("harness-manager")
        .join("config.toml")
}

fn local_hostname() -> String {
    std::fs::read_to_string("/etc/hostname")
        .map(|s| s.trim().to_string())
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "local".into())
}

impl Config {
    pub fn load() -> Result<Config> {
        let path = config_path();
        if !path.exists() {
            return Ok(Config {
                machines: vec![MachineConfig { id: local_hostname(), label: None, ssh: None }],
                fleet: None,
                updates: UpdatesConfig::default(),
            });
        }
        let text = std::fs::read_to_string(&path)
            .with_context(|| format!("reading {}", path.display()))?;
        let cfg: Config =
            toml::from_str(&text).with_context(|| format!("parsing {}", path.display()))?;
        Ok(cfg)
    }

    pub fn fleet_info(&self) -> Option<FleetInfo> {
        let f = self.fleet.as_ref()?;
        let machine = match &f.machine {
            Some(m) => m.clone(),
            None => self.machines.iter().find(|m| m.ssh.is_none())?.id.clone(),
        };
        let clean = |p: &str| {
            p.trim()
                .trim_start_matches("$HOME/")
                .trim_start_matches("~/")
                .trim_matches('/')
                .to_string()
        };
        let repo_rel = clean(&f.path);
        let skills_sub = clean(f.skills.as_deref().unwrap_or("skills"));
        if repo_rel.is_empty() || repo_rel.starts_with('/') || repo_rel.split('/').any(|c| c == "..") {
            return None;
        }
        Some(FleetInfo { skills_rel: format!("{repo_rel}/{skills_sub}"), machine, repo_rel, skills_sub })
    }

    pub fn machine(&self, id: &str) -> Result<&MachineConfig> {
        self.machines
            .iter()
            .find(|m| m.id == id)
            .with_context(|| format!("unknown machine `{id}`"))
    }
}
