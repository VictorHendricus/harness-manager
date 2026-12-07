//! Find machines the user can already reach: the concrete `Host` entries of
//! `~/.ssh/config` (following `Include`).
//!
//! Wildcard patterns (`Host *`, `Host *.example.com`, `!negations`) are not machines and
//! are skipped. A line naming several hosts (`Host server server.tailnet.ts.net`) is one
//! machine under its first name.

use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SshHost {
    /// Name to pass to `ssh`.
    pub alias: String,
    /// Other names the same `Host` line gives it.
    pub aliases: Vec<String>,
}

const MAX_INCLUDE_DEPTH: usize = 8;

/// Hosts in the user's `~/.ssh/config`, in file order. Empty when there is none.
pub fn ssh_hosts() -> Vec<SshHost> {
    let Some(home) = dirs::home_dir() else { return Vec::new() };
    let dir = home.join(".ssh");
    let mut hosts = Vec::new();
    read_file(&dir.join("config"), &dir, &home, 0, &mut hosts);
    hosts
}

fn read_file(path: &Path, base: &Path, home: &Path, depth: usize, out: &mut Vec<SshHost>) {
    if let Ok(text) = std::fs::read_to_string(path) {
        parse(&text, base, home, depth, out);
    }
}

/// Split `Keyword value`, `Keyword=value` and `Keyword = value`.
fn keyword(line: &str) -> Option<(&str, &str)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let sep = |c: char| c.is_whitespace() || c == '=';
    let i = line.find(sep).unwrap_or(line.len());
    Some((&line[..i], line[i..].trim_start_matches(sep)))
}

fn words(s: &str) -> impl Iterator<Item = &str> {
    // Drop a trailing comment, then unquote.
    let s = s.split(" #").next().unwrap_or(s);
    s.split_whitespace().map(|w| w.trim_matches('"')).filter(|w| !w.is_empty())
}

pub fn parse(text: &str, base: &Path, home: &Path, depth: usize, out: &mut Vec<SshHost>) {
    for line in text.lines() {
        let Some((kw, rest)) = keyword(line) else { continue };
        if kw.eq_ignore_ascii_case("host") {
            let names: Vec<&str> = words(rest)
                .filter(|n| !n.starts_with('-') && !n.contains(['*', '?', '!']))
                .collect();
            let Some((first, others)) = names.split_first() else { continue };
            let known = |n: &str| out.iter().any(|h| h.alias == n || h.aliases.iter().any(|a| a == n));
            if names.iter().any(|n| known(n)) {
                continue;
            }
            out.push(SshHost {
                alias: first.to_string(),
                aliases: others.iter().map(|s| s.to_string()).collect(),
            });
        } else if kw.eq_ignore_ascii_case("include") && depth < MAX_INCLUDE_DEPTH {
            for pat in words(rest) {
                for file in expand(pat, base, home) {
                    read_file(&file, base, home, depth + 1, out);
                }
            }
        }
    }
}

/// Resolve an `Include` pattern; relative paths are relative to `~/.ssh`. Wildcards are
/// supported in the last path component, which covers `config.d/*`.
fn expand(pat: &str, base: &Path, home: &Path) -> Vec<PathBuf> {
    let path = match pat.strip_prefix("~/") {
        Some(rest) => home.join(rest),
        None if Path::new(pat).is_absolute() => PathBuf::from(pat),
        None => base.join(pat),
    };
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return Vec::new() };
    if !name.contains(['*', '?']) {
        return vec![path];
    }
    let (Some(dir), pattern) = (path.parent(), name) else { return Vec::new() };
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name().to_str().is_some_and(|n| wildcard(pattern, n)))
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .collect();
    files.sort();
    files
}

/// Glob match with `*` and `?`.
fn wildcard(pat: &str, s: &str) -> bool {
    fn go(p: &[char], s: &[char]) -> bool {
        match p.split_first() {
            None => s.is_empty(),
            Some(('*', rest)) => (0..=s.len()).any(|i| go(rest, &s[i..])),
            Some(('?', rest)) => !s.is_empty() && go(rest, &s[1..]),
            Some((c, rest)) => s.first() == Some(c) && go(rest, &s[1..]),
        }
    }
    go(&pat.chars().collect::<Vec<_>>(), &s.chars().collect::<Vec<_>>())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hosts(text: &str) -> Vec<SshHost> {
        let mut out = Vec::new();
        parse(text, Path::new("/nonexistent"), Path::new("/nonexistent"), 0, &mut out);
        out
    }

    #[test]
    fn concrete_hosts_only() {
        let h = hosts(
            "Host *\n  ServerAliveInterval 30\n\
             Host ovh-vps vps.tail.ts.net\n  User ubuntu\n\
             host=eliezer\n\
             Host *.internal !bad\n\
             HOST \"quoted\" # trailing comment\n\
             # Host commented\n",
        );
        let names: Vec<_> = h.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(names, ["ovh-vps", "eliezer", "quoted"]);
        assert_eq!(h[0].aliases, ["vps.tail.ts.net"]);
    }

    #[test]
    fn duplicates_collapse() {
        assert_eq!(hosts("Host a\nHost b a\nHost a\n").len(), 1);
    }

    #[test]
    fn globs() {
        assert!(wildcard("*", "anything"));
        assert!(wildcard("conf*.d", "config.d"));
        assert!(wildcard("a?c", "abc"));
        assert!(!wildcard("a?c", "ac"));
        assert!(!wildcard("*.conf", "x.cfg"));
    }

    #[test]
    fn include_follows_files_and_globs() {
        let dir = std::env::temp_dir().join(format!("hm-ssh-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("conf.d")).unwrap();
        std::fs::write(dir.join("conf.d/one"), "Host one\n").unwrap();
        std::fs::write(dir.join("conf.d/two"), "Host two\nInclude loop\n").unwrap();
        std::fs::write(dir.join("loop"), "Include loop\nHost looped\n").unwrap();
        let mut out = Vec::new();
        parse("Include conf.d/*\nHost last\n", &dir, &dir, 0, &mut out);
        let names: Vec<_> = out.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(&names[..3], ["one", "two", "looped"]);
        assert_eq!(names.last(), Some(&"last"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
