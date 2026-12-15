use super::{HarnessAdapter, LocationKind::*, LocationSpec, Role::*};

/// Claude Code (`claude`).
pub struct ClaudeCode;

impl HarnessAdapter for ClaudeCode {
    fn id(&self) -> &'static str {
        "claude-code"
    }
    fn name(&self) -> &'static str {
        "Claude Code"
    }
    fn binaries(&self) -> &'static [&'static str] {
        &["claude"]
    }
    fn skills_install(&self) -> Option<&'static str> {
        Some("claude-skills")
    }
    fn instructions_install(&self) -> Option<&'static str> {
        Some("claude-md")
    }
    fn global_locations(&self) -> Vec<LocationSpec> {
        vec![
            LocationSpec {
                id: "claude-md",
                home_rel: ".claude/CLAUDE.md",
                kind: Instructions,
                role: Native,
                label: "~/.claude/CLAUDE.md",
            },
            LocationSpec {
                id: "claude-skills",
                home_rel: ".claude/skills",
                kind: SkillsDir,
                role: Native,
                label: "~/.claude/skills",
            },
        ]
    }
}
