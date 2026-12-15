use super::{HarnessAdapter, LocationKind::*, LocationSpec, Role::*};

/// OpenAI Codex CLI (`codex`). Assumes the default `CODEX_HOME` of `~/.codex`.
pub struct Codex;

impl HarnessAdapter for Codex {
    fn id(&self) -> &'static str {
        "codex"
    }
    fn name(&self) -> &'static str {
        "Codex"
    }
    fn binaries(&self) -> &'static [&'static str] {
        &["codex"]
    }
    fn skills_install(&self) -> Option<&'static str> {
        Some("codex-skills")
    }
    fn instructions_install(&self) -> Option<&'static str> {
        Some("codex-agents-md")
    }
    fn global_locations(&self) -> Vec<LocationSpec> {
        vec![
            LocationSpec {
                id: "codex-agents-md",
                home_rel: ".codex/AGENTS.md",
                kind: Instructions,
                role: Native,
                label: "~/.codex/AGENTS.md",
            },
            LocationSpec {
                id: "codex-agents-override-md",
                home_rel: ".codex/AGENTS.override.md",
                kind: Instructions,
                role: Native,
                label: "~/.codex/AGENTS.override.md",
            },
            LocationSpec {
                id: "codex-skills",
                home_rel: ".codex/skills",
                kind: SkillsDir,
                role: Native,
                label: "~/.codex/skills",
            },
            // Cross-harness user skills directory.
            LocationSpec {
                id: "agents-skills",
                home_rel: ".agents/skills",
                kind: SkillsDir,
                role: Native,
                label: "~/.agents/skills",
            },
        ]
    }
}
