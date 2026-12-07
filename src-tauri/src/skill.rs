//! SKILL.md / instruction-file parsing and lints.

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Frontmatter {
    pub name: Option<String>,
    pub description: Option<String>,
    /// Machines this skill is meant for (`metadata.machines` / `metadata.machine`).
    /// `None` = every machine.
    pub machines: Option<Vec<String>>,
    /// Where the skill was installed from (`metadata.source`, e.g. `owner/repo`).
    pub source: Option<String>,
    /// Tree hash of the upstream folder at install time (`metadata.source_tree`).
    pub source_tree: Option<String>,
    /// Raw YAML text between the `---` fences.
    pub raw: String,
    pub error: Option<String>,
}

/// Split `---\n<yaml>\n---` from the top of a markdown file.
pub fn split_frontmatter(content: &str) -> Option<(&str, &str)> {
    let rest = content.strip_prefix("---\n").or_else(|| content.strip_prefix("---\r\n"))?;
    let mut offset = 0;
    for line in rest.split_inclusive('\n') {
        if line.trim_end() == "---" {
            return Some((&rest[..offset], &rest[offset + line.len()..]));
        }
        offset += line.len();
    }
    None
}

pub fn parse_frontmatter(content: &str) -> Option<Frontmatter> {
    let (yaml, _) = split_frontmatter(content)?;
    let mut fm = Frontmatter { name: None, description: None, machines: None, source: None, source_tree: None, raw: yaml.to_string(), error: None };
    match serde_yaml::from_str::<serde_yaml::Value>(yaml) {
        Ok(v) => {
            fm.name = v.get("name").and_then(|x| x.as_str()).map(str::to_string);
            fm.description = v.get("description").and_then(|x| x.as_str()).map(str::to_string);
            let meta = v.get("metadata");
            fm.machines = ["machines", "machine"]
                .iter()
                .find_map(|k| meta.and_then(|m| m.get(k)).or_else(|| v.get(k)))
                .and_then(string_list)
                .filter(|l| !l.is_empty());
            let meta_str = |k: &str| meta.and_then(|m| m.get(k)).and_then(|x| x.as_str()).map(str::to_string);
            fm.source = meta_str("source");
            fm.source_tree = meta_str("source_tree");
        }
        Err(e) => fm.error = Some(e.to_string()),
    }
    Some(fm)
}

fn string_list(v: &serde_yaml::Value) -> Option<Vec<String>> {
    let list: Vec<String> = match v {
        serde_yaml::Value::String(s) => s.split(',').map(|x| x.trim().to_string()).collect(),
        serde_yaml::Value::Sequence(seq) => {
            seq.iter().filter_map(|x| x.as_str()).map(|x| x.trim().to_string()).collect()
        }
        _ => return None,
    };
    Some(list.into_iter().filter(|x| !x.is_empty()).collect())
}

fn is_target_key(line: &str) -> bool {
    let t = line.trim_start();
    t.starts_with("machines:") || t.starts_with("machine:")
}

fn indent(line: &str) -> usize {
    line.len() - line.trim_start().len()
}

/// A line that holds YAML content (not blank, not a comment).
fn is_key(line: &str) -> bool {
    let t = line.trim_start();
    !t.is_empty() && !t.starts_with('#')
}

/// Rewrite the frontmatter so the skill targets `machines` (empty = every machine).
/// Existing `machine`/`machines` keys, top-level or under `metadata`, are replaced.
pub fn with_targets(content: &str, machines: &[String]) -> Option<String> {
    let (yaml, body) = split_frontmatter(content)?;
    let lines: Vec<&str> = yaml.lines().collect();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let l = lines[i];
        let top = indent(l) == 0;
        let in_meta = !top && out_in_metadata(&out);
        if is_target_key(l) && (top || in_meta) {
            // Skip the key and any deeper-indented continuation (block lists).
            let base = indent(l);
            i += 1;
            while let Some(n) = lines.get(i) {
                let ni = indent(n);
                let list_item = ni == base && n.trim_start().starts_with("- ");
                if n.trim().is_empty() || !(ni > base || list_item) {
                    break;
                }
                i += 1;
            }
            continue;
        }
        out.push(l.to_string());
        i += 1;
    }
    // Drop an empty `metadata:` block.
    if let Some(pos) = out.iter().position(|l| l.trim_end() == "metadata:") {
        let has_child = out.get(pos + 1).is_some_and(|n| indent(n) > 0 && !n.trim().is_empty());
        if !has_child {
            out.remove(pos);
        }
    }
    if !machines.is_empty() {
        let entry = format!("machines: [{}]", machines.join(", "));
        match out.iter().position(|l| l.trim_end() == "metadata:") {
            Some(pos) => {
                let ind = out[pos + 1..].iter().find(|n| is_key(n)).map(|n| indent(n)).filter(|n| *n > 0).unwrap_or(2);
                out.insert(pos + 1, format!("{}{entry}", " ".repeat(ind)));
            }
            None => {
                out.push("metadata:".into());
                out.push(format!("  {entry}"));
            }
        }
    }
    let mut s = String::from("---\n");
    for l in out {
        s.push_str(&l);
        s.push('\n');
    }
    s.push_str("---\n");
    s.push_str(body);
    Some(s)
}

/// The SKILL.md without the frontmatter keys this app writes (targets, source,
/// source tree), to compare a copy's own content with another copy's.
pub fn without_app_meta(content: &str) -> String {
    let stripped = with_meta(content, "source", None)
        .and_then(|c| with_meta(&c, "source_tree", None))
        .and_then(|c| with_targets(&c, &[]));
    stripped.unwrap_or_else(|| content.to_string())
}

/// Set (or with `None`, remove) a scalar `metadata.<key>` entry in the frontmatter.
pub fn with_meta(content: &str, key: &str, value: Option<&str>) -> Option<String> {
    let (yaml, body) = split_frontmatter(content)?;
    let prefix = format!("{key}:");
    let mut out: Vec<String> = Vec::new();
    // Indent of `metadata:`'s direct children; deeper keys with the same name are left alone.
    let mut child = None;
    for l in yaml.lines() {
        if is_key(l) {
            if indent(l) == 0 {
                child = None;
            } else if out_in_metadata(&out) && indent(l) == *child.get_or_insert(indent(l)) && l.trim_start().starts_with(&prefix) {
                continue;
            }
        }
        out.push(l.to_string());
    }
    if let Some(v) = value {
        // A JSON string is a valid YAML double-quoted scalar.
        let entry = format!("{key}: {}", serde_json::to_string(v).ok()?);
        match out.iter().position(|l| l.trim_end() == "metadata:") {
            Some(pos) => {
                // Append at the end of the metadata block.
                let mut end = pos + 1;
                while out.get(end).is_some_and(|n| indent(n) > 0 || n.trim().is_empty()) {
                    end += 1;
                }
                let ind = out[pos + 1..].iter().find(|n| is_key(n)).map(|n| indent(n)).filter(|n| *n > 0).unwrap_or(2);
                out.insert(end, format!("{}{entry}", " ".repeat(ind)));
            }
            None => {
                out.push("metadata:".into());
                out.push(format!("  {entry}"));
            }
        }
    } else if let Some(pos) = out.iter().position(|l| l.trim_end() == "metadata:")
        && !out.get(pos + 1).is_some_and(|n| indent(n) > 0 && !n.trim().is_empty()) {
            out.remove(pos);
        }
    let mut s = String::from("---\n");
    for l in out {
        s.push_str(&l);
        s.push('\n');
    }
    s.push_str("---\n");
    s.push_str(body);
    Some(s)
}

/// Whether the last top-level key before the current position is `metadata:`.
fn out_in_metadata(out: &[String]) -> bool {
    out.iter()
        .rev()
        .find(|l| indent(l) == 0 && is_key(l))
        .is_some_and(|l| l.trim_end() == "metadata:")
}

const MAX_DESCRIPTION: usize = 1024;
const MAX_SKILL_LINES: usize = 500;

pub fn lint_skill(dir_name: &str, content: &str, fm: Option<&Frontmatter>) -> Vec<String> {
    let mut out = Vec::new();
    let Some(fm) = fm else {
        out.push("No YAML frontmatter".into());
        return out;
    };
    if let Some(e) = &fm.error {
        out.push(format!("Frontmatter is not valid YAML: {e}"));
    }
    match &fm.name {
        None => out.push("Frontmatter has no `name`".into()),
        Some(n) if n != dir_name => {
            out.push(format!("`name: {n}` does not match folder `{dir_name}`"))
        }
        _ => {}
    }
    match &fm.description {
        None => out.push("Frontmatter has no `description`".into()),
        Some(d) if d.trim().is_empty() => out.push("`description` is empty".into()),
        Some(d) if d.chars().count() > MAX_DESCRIPTION => out.push(format!(
            "`description` is {} characters (limit {MAX_DESCRIPTION})",
            d.chars().count()
        )),
        _ => {}
    }
    let lines = content.lines().count();
    if lines > MAX_SKILL_LINES {
        out.push(format!("SKILL.md is {lines} lines; consider moving detail to reference files"));
    }
    out
}

/// A skill name valid on every harness: lowercase letters, digits and single dashes.
pub fn check_new_name(name: &str) -> Result<(), String> {
    let ok = !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('-')
        && !name.ends_with('-')
        && !name.contains("--")
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if ok {
        Ok(())
    } else {
        Err(format!("`{name}` is not a valid skill name: use lowercase letters, digits and single dashes (max 64)"))
    }
}

/// SKILL.md for a new skill. The description is one line, so newlines collapse to spaces.
pub fn render_new(name: &str, description: &str, body: &str) -> Result<String, String> {
    check_new_name(name)?;
    let description = description.split_whitespace().collect::<Vec<_>>().join(" ");
    if description.is_empty() {
        return Err("a description is required: it tells the agent when to use the skill".into());
    }
    if description.chars().count() > MAX_DESCRIPTION {
        return Err(format!("the description is longer than {MAX_DESCRIPTION} characters"));
    }
    let yaml = serde_yaml::to_string(&description).map_err(|e| e.to_string())?;
    let body = body.trim();
    let body = if body.is_empty() { format!("# {name}") } else { body.to_string() };
    Ok(format!("---\nname: {name}\ndescription: {}\n---\n\n{body}\n", yaml.trim_end()))
}

pub fn lint_instructions(content: &str) -> Vec<String> {
    let mut out = Vec::new();
    let tokens = content.len() / 4;
    if tokens > 10_000 {
        out.push(format!("~{tokens} tokens loaded into every session"));
    }
    if content.trim().is_empty() {
        out.push("File is empty".into());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_frontmatter() {
        let c = "---\nname: foo\ndescription: \"does things\"\n---\n# Foo\n";
        let fm = parse_frontmatter(c).unwrap();
        assert_eq!(fm.name.as_deref(), Some("foo"));
        assert_eq!(fm.description.as_deref(), Some("does things"));
        assert!(lint_skill("foo", c, Some(&fm)).is_empty());
        assert_eq!(lint_skill("bar", c, Some(&fm)).len(), 1);
    }

    #[test]
    fn meta_roundtrip() {
        let c = "---\nname: a\ndescription: d\nmetadata:\n  machines: [x]\nother: 1\n---\nbody\n";
        let c2 = with_meta(c, "source", Some("o/r")).unwrap();
        let c3 = with_meta(&c2, "source_tree", Some("abc")).unwrap();
        let c4 = with_meta(&c3, "source", Some("o/r2")).unwrap();
        let fm = parse_frontmatter(&c4).unwrap();
        assert_eq!(fm.source.as_deref(), Some("o/r2"));
        assert_eq!(fm.source_tree.as_deref(), Some("abc"));
        assert_eq!(fm.machines, Some(vec!["x".to_string()]));
        assert!(c4.contains("other: 1\n") && c4.ends_with("---\nbody\n"));
        let bare = with_meta("---\nname: a\n---\nb", "source", Some("s")).unwrap();
        assert_eq!(parse_frontmatter(&bare).unwrap().source.as_deref(), Some("s"));
        let back = with_meta(&bare, "source", None).unwrap();
        assert_eq!(back, "---\nname: a\n---\nb");
        let nested = "---\nname: a\nmetadata:\n  provenance:\n    source: x\n    author: y\n---\nb";
        assert!(with_meta(nested, "source", Some("o/r")).unwrap().contains("    source: x\n"));
        let commented = "---\nmetadata:\n    # note\n  source_tree: old\n---\nb";
        assert!(!with_meta(commented, "source_tree", None).unwrap().contains("old"));
        let replaced = with_meta(commented, "source_tree", Some("new")).unwrap();
        assert_eq!(parse_frontmatter(&replaced).unwrap().source_tree.as_deref(), Some("new"));
        let top = "---\nmetadata:\n  author: z\n# note\n  source: old\n---\nb";
        assert_eq!(parse_frontmatter(&with_meta(top, "source", Some("new")).unwrap()).unwrap().source.as_deref(), Some("new"));
    }

    #[test]
    fn app_meta_is_ignored_when_comparing() {
        let up = "---\nname: a\nmetadata:\n  author: z\n---\nbody\n";
        let ours = with_meta(up, "source", Some("o/r")).and_then(|c| with_meta(&c, "source_tree", Some("t"))).unwrap();
        let ours = with_targets(&ours, &["x".into()]).unwrap();
        assert_ne!(ours, up);
        assert_eq!(without_app_meta(&ours), without_app_meta(up));
        assert_ne!(without_app_meta(&ours.replace("body", "edited")), without_app_meta(up));
    }

    #[test]
    fn targets_roundtrip() {
        let c = "---\nname: a\ndescription: d\nmetadata:\n  machine: server\n  other: 1\n---\nbody\n";
        let fm = parse_frontmatter(c).unwrap();
        assert_eq!(fm.machines, Some(vec!["server".to_string()]));

        let two = with_targets(c, &["laptop".into(), "server".into()]).unwrap();
        assert_eq!(
            two,
            "---\nname: a\ndescription: d\nmetadata:\n  machines: [laptop, server]\n  other: 1\n---\nbody\n"
        );
        let all = with_targets(c, &[]).unwrap();
        assert_eq!(all, "---\nname: a\ndescription: d\nmetadata:\n  other: 1\n---\nbody\n");
        assert_eq!(parse_frontmatter(&all).unwrap().machines, None);

        let plain = "---\nname: b\ndescription: d\n---\nx\n";
        let added = with_targets(plain, &["vps".into()]).unwrap();
        assert_eq!(added, "---\nname: b\ndescription: d\nmetadata:\n  machines: [vps]\n---\nx\n");
        assert_eq!(with_targets(&added, &[]).unwrap(), plain);

        let block = "---\nname: c\nmetadata:\n  machines:\n    - a\n    - b\n---\n";
        assert_eq!(parse_frontmatter(block).unwrap().machines, Some(vec!["a".into(), "b".into()]));
        assert_eq!(with_targets(block, &[]).unwrap(), "---\nname: c\n---\n");
    }

    #[test]
    fn missing_frontmatter() {
        assert!(parse_frontmatter("# no fm").is_none());
        assert_eq!(lint_skill("x", "# no fm", None), vec!["No YAML frontmatter".to_string()]);
    }

    #[test]
    fn new_skill_is_lint_clean_and_roundtrips() {
        let md = render_new("release-notes", "Draft notes: from PRs, since the\nlast tag.", "# Notes\n\n1. Do it.\n\n").unwrap();
        let fm = parse_frontmatter(&md).unwrap();
        assert_eq!(fm.error, None);
        assert_eq!(fm.name.as_deref(), Some("release-notes"));
        assert_eq!(fm.description.as_deref(), Some("Draft notes: from PRs, since the last tag."));
        assert!(lint_skill("release-notes", &md, Some(&fm)).is_empty());
        assert!(md.ends_with("1. Do it.\n"));
        let empty = render_new("a", "d", "  ").unwrap();
        assert!(empty.ends_with("\n# a\n"), "{empty}");
    }

    #[test]
    fn new_skill_rejects_bad_input() {
        for bad in ["", "Has Caps", "a/b", "-a", "a-", "a--b", "..", &"x".repeat(65)] {
            assert!(check_new_name(bad).is_err(), "{bad}");
        }
        assert!(check_new_name("a-b-2").is_ok());
        assert!(render_new("ok", "   ", "x").is_err());
        assert!(render_new("ok", &"d".repeat(1025), "x").is_err());
    }
}
