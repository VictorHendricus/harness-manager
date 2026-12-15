use super::{HarnessAdapter, LocationKind::*, LocationSpec, Role::*};

/// OpenCode (`opencode`).
pub struct OpenCode;

impl HarnessAdapter for OpenCode {
    fn id(&self) -> &'static str {
        "opencode"
    }
    fn name(&self) -> &'static str {
        "OpenCode"
    }
    fn binaries(&self) -> &'static [&'static str] {
        &["opencode"]
    }
    fn skills_install(&self) -> Option<&'static str> {
        Some("opencode-skills")
    }
    fn instructions_install(&self) -> Option<&'static str> {
        Some("opencode-agents-md")
    }
    fn global_locations(&self) -> Vec<LocationSpec> {
        vec![
            LocationSpec {
                id: "opencode-agents-md",
                home_rel: ".config/opencode/AGENTS.md",
                kind: Instructions,
                role: Native,
                label: "~/.config/opencode/AGENTS.md",
            },
            LocationSpec {
                id: "opencode-skills",
                home_rel: ".config/opencode/skills",
                kind: SkillsDir,
                role: Native,
                label: "~/.config/opencode/skills",
            },
            LocationSpec {
                id: "opencode-skill",
                home_rel: ".config/opencode/skill",
                kind: SkillsDir,
                role: Native,
                label: "~/.config/opencode/skill",
            },
            // OpenCode also discovers Claude-style and cross-harness skills.
            LocationSpec {
                id: "claude-skills",
                home_rel: ".claude/skills",
                kind: SkillsDir,
                role: Compat,
                label: "~/.claude/skills",
            },
            LocationSpec {
                id: "agents-skills",
                home_rel: ".agents/skills",
                kind: SkillsDir,
                role: Compat,
                label: "~/.agents/skills",
            },
        ]
    }
}
