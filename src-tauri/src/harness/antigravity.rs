use super::{HarnessAdapter, LocationKind::*, LocationSpec, Role::*};

/// Google Antigravity: the app/IDE and its CLI (`agy`).
///
/// Paths follow <https://antigravity.google/docs/customization-discovery/>. Everything
/// lives under `~/.gemini/config/`; the top-level `~/.gemini/GEMINI.md`, `AGENTS.md` and
/// `skills/` are also read but are shared with Gemini CLI, so they are marked `Compat`
/// and do not by themselves mark Antigravity as installed.
pub struct Antigravity;

impl HarnessAdapter for Antigravity {
    fn id(&self) -> &'static str {
        "antigravity"
    }
    fn name(&self) -> &'static str {
        "Antigravity"
    }
    fn binaries(&self) -> &'static [&'static str] {
        &["agy", "antigravity", "/Applications/Antigravity.app", "~/Applications/Antigravity.app"]
    }
    fn skills_install(&self) -> Option<&'static str> {
        Some("antigravity-skills")
    }
    fn instructions_install(&self) -> Option<&'static str> {
        Some("antigravity-agents-md")
    }
    fn global_locations(&self) -> Vec<LocationSpec> {
        vec![
            LocationSpec {
                id: "antigravity-gemini-md",
                home_rel: ".gemini/config/GEMINI.md",
                kind: Instructions,
                role: Native,
                label: "~/.gemini/config/GEMINI.md",
            },
            LocationSpec {
                id: "antigravity-agents-md",
                home_rel: ".gemini/config/AGENTS.md",
                kind: Instructions,
                role: Native,
                label: "~/.gemini/config/AGENTS.md",
            },
            LocationSpec {
                id: "gemini-md",
                home_rel: ".gemini/GEMINI.md",
                kind: Instructions,
                role: Compat,
                label: "~/.gemini/GEMINI.md",
            },
            LocationSpec {
                id: "gemini-agents-md",
                home_rel: ".gemini/AGENTS.md",
                kind: Instructions,
                role: Compat,
                label: "~/.gemini/AGENTS.md",
            },
            LocationSpec {
                id: "antigravity-skills",
                home_rel: ".gemini/config/skills",
                kind: SkillsDir,
                role: Native,
                label: "~/.gemini/config/skills",
            },
            // Legacy IDE location, still read.
            LocationSpec {
                id: "antigravity-legacy-skills",
                home_rel: ".gemini/antigravity/skills",
                kind: SkillsDir,
                role: Native,
                label: "~/.gemini/antigravity/skills",
            },
            // CLI only.
            LocationSpec {
                id: "antigravity-cli-skills",
                home_rel: ".gemini/antigravity-cli/skills",
                kind: SkillsDir,
                role: Native,
                label: "~/.gemini/antigravity-cli/skills",
            },
            LocationSpec {
                id: "gemini-skills",
                home_rel: ".gemini/skills",
                kind: SkillsDir,
                role: Compat,
                label: "~/.gemini/skills",
            },
        ]
    }
}
