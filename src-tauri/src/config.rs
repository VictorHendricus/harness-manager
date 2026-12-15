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
//! agents = "agents"        # folder with the global instructions, AGENTS.md (default "agents")
//! machine = "laptop"       # where the checkout lives (default: the local machine)
//!
//! [updates]
//! prereleases = false      # also offer GitHub pre-releases
//! ```

use anyhow::{Context, Result, bail};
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
    pub agents: Option<String>,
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
    /// Folder holding the global instructions inside the repo, relative to the repo.
    pub agents_sub: String,
    /// The repo's instructions file ([`INSTRUCTIONS_FILE`] in the agents folder), relative to `$HOME`.
    pub agents_file_rel: String,
}

/// Name of the global instructions file in the fleet repo's agents folder.
pub const INSTRUCTIONS_FILE: &str = "AGENTS.md";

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

/// An SSH destination as the system `ssh` understands it: an alias or `user@host`.
/// It is passed after `--`, but a leading `-` or whitespace is still never meaningful.
pub fn check_ssh_dest(dest: &str) -> Result<()> {
    if dest.is_empty()
        || dest.starts_with('-')
        || dest.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        bail!("`{dest}` is not a valid ssh destination");
    }
    Ok(())
}

/// A short machine id for an ssh destination (`me@build.example.com` -> `build`),
/// unique among `taken`.
pub fn suggest_machine_id(dest: &str, taken: &[&str]) -> String {
    let host = dest.rsplit('@').next().unwrap_or(dest);
    let short = if host.parse::<std::net::IpAddr>().is_ok() {
        host
    } else {
        host.split('.').next().unwrap_or(host)
    };
    let clean: String = short
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' { c } else { '-' })
        .collect();
    let base = match clean.trim_matches('-') {
        "" => "machine".to_string(),
        b => b.to_string(),
    };
    let mut id = base.clone();
    let mut n = 2;
    while taken.contains(&id.as_str()) {
        id = format!("{base}-{n}");
        n += 1;
    }
    id
}

fn toml_str(s: &str) -> String {
    toml::Value::String(s.to_string()).to_string()
}

/// Config text with `m` appended as a new `[[machines]]` entry. Appending (rather than
/// re-serialising) keeps the user's comments and layout. With no file yet, the implicit
/// local machine is written first, since a config file replaces the default of "just
/// this machine".
pub fn with_machine_appended(existing: Option<&str>, local_id: &str, m: &MachineConfig) -> Result<String> {
    let mut text = match existing {
        Some(t) => t.trim_end().to_string(),
        None => format!("[[machines]]\nid = {}", toml_str(local_id)),
    };
    text.push_str(&format!("\n\n[[machines]]\nid = {}\n", toml_str(&m.id)));
    if let Some(label) = &m.label {
        text.push_str(&format!("label = {}\n", toml_str(label)));
    }
    if let Some(ssh) = &m.ssh {
        text.push_str(&format!("ssh = {}\n", toml_str(ssh)));
    }
    toml::from_str::<Config>(&text)
        .context("the config file could not be edited automatically; add the machine by hand")?;
    Ok(text)
}

impl Config {
    /// Add an ssh machine to the config file and return it.
    pub fn add_machine(dest: &str) -> Result<MachineConfig> {
        check_ssh_dest(dest)?;
        let cfg = Config::load()?;
        if let Some(m) = cfg.machines.iter().find(|m| m.ssh.as_deref() == Some(dest)) {
            bail!("`{dest}` is already added as {}", m.display());
        }
        let taken: Vec<&str> = cfg.machines.iter().map(|m| m.id.as_str()).collect();
        let m = MachineConfig { id: suggest_machine_id(dest, &taken), label: None, ssh: Some(dest.to_string()) };

        let path = config_path();
        let existing = if path.exists() {
            Some(std::fs::read_to_string(&path).with_context(|| format!("reading {}", path.display()))?)
        } else {
            None
        };
        let text = with_machine_appended(existing.as_deref(), &local_hostname(), &m)?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        }
        let tmp = path.with_extension("toml.tmp");
        std::fs::write(&tmp, text).with_context(|| format!("writing {}", tmp.display()))?;
        std::fs::rename(&tmp, &path).with_context(|| format!("replacing {}", path.display()))?;
        Ok(m)
    }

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
        let escapes = |p: &str| p.starts_with('/') || p.split('/').any(|c| c == "..");
        let agents_sub = clean(f.agents.as_deref().unwrap_or("agents"));
        // A folder that is empty or leaves the repo is never used for the instructions.
        let agents_sub = if agents_sub.is_empty() || escapes(&agents_sub) { "agents".to_string() } else { agents_sub };
        if repo_rel.is_empty() || escapes(&repo_rel) {
            return None;
        }
        Some(FleetInfo {
            skills_rel: format!("{repo_rel}/{skills_sub}"),
            agents_file_rel: format!("{repo_rel}/{agents_sub}/{INSTRUCTIONS_FILE}"),
            machine,
            repo_rel,
            skills_sub,
            agents_sub,
        })
    }

    pub fn machine(&self, id: &str) -> Result<&MachineConfig> {
        self.machines
            .iter()
            .find(|m| m.id == id)
            .with_context(|| format!("unknown machine `{id}`"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ssh(id: &str, dest: &str) -> MachineConfig {
        MachineConfig { id: id.into(), label: None, ssh: Some(dest.into()) }
    }

    #[test]
    fn append_keeps_existing_text() {
        let old = "# my machines\n[[machines]]\nid = \"laptop\"  # home\n\n[fleet]\npath = \"~/fleet\"\n";
        let new = with_machine_appended(Some(old), "ignored", &ssh("server", "server")).unwrap();
        assert!(new.starts_with(old.trim_end()), "{new}");
        let cfg: Config = toml::from_str(&new).unwrap();
        assert_eq!(cfg.machines.len(), 2);
        assert_eq!(cfg.machines[1].ssh.as_deref(), Some("server"));
        assert_eq!(cfg.fleet.unwrap().path, "~/fleet");
    }

    #[test]
    fn first_write_keeps_the_local_machine() {
        let new = with_machine_appended(None, "athena", &ssh("vps", "ovh-vps")).unwrap();
        let cfg: Config = toml::from_str(&new).unwrap();
        assert_eq!(cfg.machines.len(), 2);
        assert_eq!((cfg.machines[0].id.as_str(), cfg.machines[0].ssh.as_deref()), ("athena", None));
        assert_eq!(cfg.machines[1].id, "vps");
    }

    #[test]
    fn append_quotes_awkward_values() {
        let m = ssh("a\"b", "me@host\\x");
        let new = with_machine_appended(None, "l", &m).unwrap();
        let cfg: Config = toml::from_str(&new).unwrap();
        assert_eq!(cfg.machines[1].id, "a\"b");
        assert_eq!(cfg.machines[1].ssh.as_deref(), Some("me@host\\x"));
    }

    #[test]
    fn inline_machines_array_is_refused_not_corrupted() {
        let old = "machines = [{ id = \"a\" }]\n";
        assert!(with_machine_appended(Some(old), "l", &ssh("b", "b")).is_err());
    }

    #[test]
    fn ids_are_short_and_unique() {
        assert_eq!(suggest_machine_id("ovh-vps", &[]), "ovh-vps");
        assert_eq!(suggest_machine_id("me@build.example.com", &[]), "build");
        assert_eq!(suggest_machine_id("root@10.0.0.5", &[]), "10-0-0-5");
        assert_eq!(suggest_machine_id("server", &["server", "server-2"]), "server-3");
    }

    #[test]
    fn destinations_cannot_look_like_options() {
        assert!(check_ssh_dest("-oProxyCommand=x").is_err());
        assert!(check_ssh_dest("a b").is_err());
        assert!(check_ssh_dest("").is_err());
        assert!(check_ssh_dest("me@host").is_ok());
    }
}
