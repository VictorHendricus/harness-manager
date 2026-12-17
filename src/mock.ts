/**
 * Browser mock mode (dev only): when the page is not running inside Tauri, answer IPC
 * calls from `public/fixture.json`, produced by `cargo run --bin hm -- dump`.
 * Writes are simulated. The fixture holds real file contents, so it is gitignored.
 */
import { mockIPC } from "@tauri-apps/api/mocks";
import type { InstructionFile, Location } from "./api";

export async function installMockIfBrowser() {
  if ("__TAURI_INTERNALS__" in window) return;
  const res = await fetch("/fixture.json");
  if (!res.ok) throw new Error("No public/fixture.json: run `cargo run --bin hm -- dump > public/fixture.json`");
  const fx = await res.json();
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  type MockInv = {
    machine: string;
    hostname: string;
    locations: Record<string, boolean>;
    instructions?: InstructionFile[];
    skills: { name: string; location: string; tree_sha: string }[];
  };
  const inventories: MockInv[] = fx.inventories;
  markDeployed(fx);
  const MOCK_HOSTS = ["ovh-vps", "build-box", "old-nas"];
  mockIPC(async (cmd, args) => {
    const a = args as Record<string, string>;
    switch (cmd) {
      case "get_setup":
        return fx.setup;
      case "list_ssh_hosts": {
        await delay(150);
        const machines: { id: string; ssh: string | null }[] = fx.setup.machines;
        const aliases = [...new Set([...machines.flatMap((m) => (m.ssh ? [m.ssh] : [])), ...MOCK_HOSTS])];
        return aliases.map((alias) => ({ alias, aliases: [], added_as: machines.find((m) => m.ssh === alias)?.id ?? null }));
      }
      case "probe_host": {
        await delay(500 + Math.random() * 1200);
        if (a.dest === "old-nas") throw "ssh connection failed: connect to host 192.168.1.40 port 22: Connection timed out";
        if (a.dest === "build-box") return { hostname: "build-box", harnesses: [] };
        return { hostname: `${a.dest}.mock`, harnesses: ["claude-code", "opencode"] };
      }
      case "add_machine": {
        await delay(300);
        const id = a.dest.replace(/^.*@/, "").split(".")[0].replace(/[^A-Za-z0-9_]/g, "-");
        const m = { id, label: id, ssh: a.dest };
        fx.setup.machines.push(m);
        const template = inventories.find((i) => i.machine !== fx.setup.machines[0].id) ?? inventories[0];
        inventories.push({ ...structuredClone(template), machine: id, hostname: id });
        return m;
      }
      case "create_skill": {
        await delay(400);
        const { name, description, body, targets } = args as unknown as {
          name: string;
          description: string;
          body: string;
          targets: { machine: string; location: string }[];
        };
        return targets.map((t) => {
          const inv = inventories.find((i) => i.machine === t.machine);
          if (!inv) return { ...t, ok: false, message: `unknown machine ${t.machine}` };
          if (inv.skills.some((s) => s.name === name && s.location === t.location))
            return { ...t, ok: false, message: "a skill with this name already exists there" };
          const content = `---\nname: ${name}\ndescription: ${description}\n---\n\n${body.trim()}\n`;
          inv.skills.push({
            location: t.location,
            name,
            dir: `/home/mock/${t.location}/${name}`,
            real_dir: null,
            md_sha: `mock-${name}`,
            tree_sha: `mock-${name}`,
            mtime: Math.floor(Date.now() / 1000),
            file_count: 1,
            content,
            frontmatter: { name, description, machines: null, source: null, source_tree: null, raw: "", error: null },
            managed_by: null,
            lints: [],
          } as MockInv["skills"][number]);
          return { ...t, ok: true, message: "created" };
        });
      }
      case "sync_skill": {
        await delay(300 + Math.random() * 400);
        const { srcMachine, srcLocation, skill, dstMachine, dstLocation } = args as unknown as Record<string, string>;
        const src = inventories.find((i) => i.machine === srcMachine)?.skills.find((s) => s.name === skill && s.location === srcLocation);
        const dst = inventories.find((i) => i.machine === dstMachine);
        if (!src || !dst) throw `no such skill: ${skill}`;
        dst.skills = dst.skills.filter((s) => !(s.name === skill && s.location === dstLocation));
        dst.skills.push({ ...structuredClone(src), location: dstLocation });
        return { status: "ok", sha: src.tree_sha, backup: null };
      }
      case "remove_skill": {
        await delay(300);
        const inv = inventories.find((i) => i.machine === a.machine);
        if (inv) inv.skills = inv.skills.filter((s) => !(s.name === a.skill && s.location === a.location));
        return { status: "ok", sha: "", backup: "~/.local/state/harness-manager/backups/mock" };
      }
      case "write_instructions": {
        await delay(300);
        const inv = inventories.find((i) => i.machine === a.machine);
        const location = (fx.setup.locations as Location[]).find((l) => l.id === a.location && l.kind === "instructions");
        if (!inv || !location) throw "Invalid instruction file destination";
        const instructions = (inv.instructions ??= []);
        const existing = instructions.find((f) => f.location === a.location);
        if ((existing?.sha ?? null) !== a.expected) return { status: "conflict", current: existing?.sha ?? "" };
        const sha = crypto.randomUUID();
        const file: InstructionFile = {
          location: location.id,
          path: existing?.path ?? `/home/mock/${location.home_rel}`,
          sha,
          mtime: Math.floor(Date.now() / 1000),
          size: new TextEncoder().encode(a.content).byteLength,
          content: a.content,
          lints: [],
        };
        if (existing) Object.assign(existing, file);
        else instructions.push(file);
        inv.locations[location.id] = true;
        return { status: "ok", sha, backup: null };
      }
      case "remove_instructions": {
        await delay(300);
        const inv = inventories.find((i) => i.machine === a.machine);
        if (inv?.instructions) {
          inv.instructions = inv.instructions.filter((f) => f.location !== a.location);
          inv.locations[a.location] = false;
        }
        return { status: "ok", sha: "", backup: "~/.local/state/harness-manager/backups/mock" };
      }
      case "scan_machine": {
        await delay(300);
        const inv = fx.inventories.find((i: { machine: string }) => i.machine === a.machine);
        if (!inv) throw `ssh connection failed: ${a.machine} unreachable (mock)`;
        return structuredClone(inv);
      }
      case "skill_files": {
        await delay(150);
        const copy = inventories.find((i) => i.machine === a.machine)?.skills.find((s) => s.name === a.skill && s.location === a.location);
        return [
          { path: "SKILL.md", size: 2048, content: (copy as { content?: string } | undefined)?.content ?? "---\nname: mock\n---\nMock file listing.\n" },
          { path: "references/notes.md", size: 512, content: "# Notes\n" },
        ];
      }
      case "fleet_status":
        await delay(a.fetch ? 600 : 100);
        return fx.fleet_status ?? { error: "no fleet in fixture" };
      case "fleet_diff":
        await delay(150);
        return { ok: true, message: "diff --git a/skills/demo/SKILL.md b/skills/demo/SKILL.md\n@@ -1,3 +1,3 @@\n-old line\n+new line\n context" };
      case "fleet_plan": {
        await delay(500);
        // Mock plan: like the real one, deploy stamps tell outdated copies from edited ones.
        type C = { name: string; location: string; tree_sha: string; deployed?: string | null };
        const fleetMachine = fx.setup.fleet?.machine;
        const repoInv = fx.inventories.find((i: { machine: string }) => i.machine === fleetMachine);
        const actions: unknown[] = [];
        const edited: Record<string, unknown>[] = [];
        const stamps: unknown[] = [];
        const install = (skill: string, machine: string, c: C) => ({ kind: "install", skill, machine, location: c.location, expected: c.tree_sha, reason: "repo" });
        for (const repo of (repoInv?.skills ?? []).filter((s: C) => s.location === "fleet") as (C & { frontmatter: { machines: string[] | null } | null })[]) {
          if (a.only && repo.name !== a.only) continue;
          const all: [string, C][] = fx.inventories.flatMap((inv: { machine: string; skills: C[] }) =>
            inv.skills.filter((c) => c.name === repo.name && c.location !== "fleet").map((c) => [inv.machine, c] as [string, C]),
          );
          for (const [machine, c] of all) {
            if (c.tree_sha === repo.tree_sha) {
              if (c.deployed !== c.tree_sha) stamps.push({ skill: c.name, machine, location: c.location, tree: c.tree_sha });
            } else if (c.deployed === c.tree_sha) actions.push(install(c.name, machine, c));
            else
              edited.push({
                skill: c.name, machine, location: c.location, tree: c.tree_sha, deployed: c.deployed ?? null,
                repo_tree: repo.tree_sha, repo_changed: !!c.deployed && c.deployed !== repo.tree_sha,
                targets: repo.frontmatter?.machines ?? null,
                adopt: all
                  .filter(([m, o]) => !(m === machine && o.location === c.location) && o.tree_sha !== c.tree_sha && o.deployed === o.tree_sha)
                  .map(([m, o]) => install(c.name, m, o)),
              });
          }
        }
        // The repo's instructions file (agents/AGENTS.md), deployed like one more skill.
        type F = { location: string; sha: string; deployed?: string | null };
        const repoFile = (repoInv?.instructions ?? []).find((f: F) => f.location === "fleet-agents") as F | undefined;
        if (repoFile && (!a.only || a.only === "AGENTS.md")) {
          const targets = new Set((fx.setup.harnesses as { instructions_install: string | null }[]).map((h) => h.instructions_install));
          const files: [string, F][] = fx.inventories.flatMap((inv: { machine: string; instructions?: F[] }) =>
            (inv.instructions ?? []).filter((f) => targets.has(f.location)).map((f) => [inv.machine, f] as [string, F]),
          );
          const fileInstall = (machine: string, f: F) => ({ kind: "install", item: "instructions", skill: "AGENTS.md", machine, location: f.location, expected: f.sha, reason: "repo" });
          for (const [machine, f] of files) {
            if (f.sha === repoFile.sha) {
              if (f.deployed !== f.sha) stamps.push({ item: "instructions", skill: "AGENTS.md", machine, location: f.location, tree: f.sha });
            } else if (f.deployed === f.sha) actions.push(fileInstall(machine, f));
            else
              edited.push({
                item: "instructions", skill: "AGENTS.md", machine, location: f.location, tree: f.sha, deployed: f.deployed ?? null,
                repo_tree: repoFile.sha, repo_changed: !!f.deployed && f.deployed !== repoFile.sha, targets: null,
                adopt: files.filter(([m, o]) => !(m === machine && o.location === f.location) && o.sha !== f.sha && o.deployed === o.sha).map(([m, o]) => fileInstall(m, o)),
              });
          }
        }
        return { actions, edited, stamps, warnings: [], scanned: fx.inventories.map((i: { machine: string }) => i.machine) };
      }
      case "fleet_add_instructions":
      case "fleet_add":
        await delay(400);
        return { status: "ok", sha: "", backup: null };
      case "fleet_apply":
        await delay(600);
        return (args as { actions: unknown[] }).actions.map((action) => ({ action, ok: true, message: "ok" }));
      case "fleet_log": {
        await delay(200);
        const now = Math.floor(Date.now() / 1000);
        const c = (i: number, subject: string, files: string[], pushed: boolean) => ({
          id: `${i}`.padStart(40, "c"), short: `c${i}`.padEnd(7, "0"), time: now - i * 5400, author: "you", subject, pushed, files,
        });
        const skills = (fx.inventories[0]?.skills ?? []).map((x: { name: string }) => x.name);
        const [a1, a2, a3] = [skills[0] ?? "demo", skills[1] ?? "other", skills[2] ?? "third"];
        const commits = [
          c(1, `Edit ${a1}`, [`skills/${a1}/SKILL.md`], false),
          c(2, `Deploy ${a2} to every machine`, [`skills/${a2}/SKILL.md`], false),
          c(3, "Edit AGENTS.md", ["agents/AGENTS.md"], true),
          c(4, `Install ${a3} from owner/repo`, [`skills/${a3}/SKILL.md`, `skills/${a3}/references/notes.md`], true),
          c(5, "Initial import", ["agents/AGENTS.md"], true),
        ];
        const machines: Record<string, string> = {};
        fx.setup.machines.forEach((m: { id: string }, i: number) => (machines[m.id] = commits[Math.min(2 + i, 4)].id));
        return { commits, upstream: "origin/main", upstream_head: commits[2].id, machines };
      }
      case "fleet_show":
        await delay(200);
        return [{ path: "skills/demo/SKILL.md", before: "---\nname: demo\n---\nOld rule.\n", after: "---\nname: demo\n---\nNew rule.\nAnother line.\n", binary: false }];
      case "fleet_incoming": {
        await delay(300);
        const now = Math.floor(Date.now() / 1000);
        const behind = fx.fleet_status?.behind ?? 0;
        const commits = Array.from({ length: behind }, (_, i) => ({
          id: `${i}`.padStart(40, "e"), short: `e${i}`.padEnd(7, "0"), time: now - i * 3600, author: "teammate",
          subject: i === 0 ? "Edit AGENTS.md" : `Edit skill ${i}`, pushed: true, files: ["agents/AGENTS.md"],
        }));
        return {
          upstream: "origin/main",
          commits,
          files: behind ? [{ path: "agents/AGENTS.md", before: "# Agents\nBe brief.\n", after: "# Agents\nBe brief.\nPrefer e2e tests.\n", binary: false }] : [],
          conflicts: behind && (fx.fleet_status?.ahead ?? 0) ? ["agents/AGENTS.md"] : [],
          unpushed: fx.fleet_status?.ahead ?? 0,
        };
      }
      case "fleet_revert":
      case "fleet_commit":
      case "fleet_push":
      case "fleet_pull":
        await delay(400);
        return { ok: true, message: "Committed abc1234 (mock)" };
      case "update_check":
        await delay(400);
        return { version: "0.1.0", commit: "b318d292d3aa", latest: { tag: "v0.2.0", name: "v0.2.0", prerelease: false, url: "https://github.com/VictorHendricus/harness-manager/releases/tag/v0.2.0" }, error: null };
      case "update_install":
        await delay(2500);
        return { ok: true, log: "==> Installed (mock)" };
      case "update_relaunch":
      case "open_url":
        return null;
      case "registry_search":
        await delay(500);
        return [
          { source: "vercel-labs/agent-skills", skill: "vercel-react-best-practices", installs: "964.4K", url: "https://skills.sh/vercel-labs/agent-skills/vercel-react-best-practices" },
          { source: "vercel-labs/agent-skills", skill: "web-design-guidelines", installs: "410.2K", url: null },
          { source: "anthropics/skills", skill: "frontend-design", installs: "201.7K", url: null },
        ];
      case "registry_fetch": {
        await delay(900);
        const source = (args as { source: string }).source;
        const md = (name: string, d: string) =>
          `---\nname: ${name}\ndescription: ${d}\n---\n\n# ${name}\n\n${d}\n\n## Rules\n\n- Prefer server components.\n- Avoid waterfalls: start fetches in parallel.\n`;
        const mk = (name: string, d: string, files: number) => ({ name, description: d, tree: `tree-${name}`, files, content: md(name, d), lints: [] });
        return {
          id: "20261206000000-1",
          source,
          skills: [
            mk("deploy-to-vercel", "Deploy the current project to Vercel.", 1),
            mk("frontend-design", "Distinctive, intentional visual design.", 3),
            mk("vercel-react-best-practices", "React and Next.js performance rules from Vercel engineering.", 75),
            mk("web-design-guidelines", "Review UI code against web interface guidelines.", 2),
          ],
        };
      }
      case "registry_outdated": {
        await delay(1200);
        // Mock: the first tracked repo skill has an update, a skill named "*broken*" fails, the rest are current.
        type Fm = { source: string | null; machines: string[] | null } | null;
        const repoInv = fx.inventories.find((i: { machine: string }) => i.machine === fx.setup.fleet?.machine);
        const tracked = (repoInv?.skills ?? []).filter(
          (s: { location: string; frontmatter: Fm }) => s.location === "fleet" && s.frontmatter?.source,
        ) as { name: string; tree_sha: string; content: string; frontmatter: Fm }[];
        return tracked.map((s, i) => {
          const status = i === 0 ? "update" : "current";
          const content = i === 0 ? s.content.replace(/\n## /, "\nA new rule added upstream.\n\n## ") + "\n## Changelog\n\n- New upstream section.\n" : s.content;
          return {
            name: s.name,
            source: s.frontmatter!.source,
            status,
            repo_tree: s.tree_sha,
            targets: s.frontmatter!.machines ?? [],
            staging: "20261207000000-1",
            upstream: { name: s.name, description: null, tree: `up-${s.name}`, files: 1, content, lints: [] },
            message: null,
          };
        });
      }
      case "registry_attach":
        await delay(400);
        return { matches: (args as { name: string }).name.length % 2 === 0 };
      case "stack_default_path":
        return `~/Downloads/${String(a.name).trim().replace(/[^\w-]+/g, "-") || "skills"}.skillstack`;
      case "stack_export": {
        await delay(500);
        if (String(a.path).includes("exists")) throw `${a.path} already exists; pick another name`;
        return { path: String(a.path).replace(/^~/, "/home/mock"), bytes: 48213 };
      }
      case "stack_read": {
        await delay(200);
        const st = JSON.parse(a.content) as { format: string; name: string; note?: string; skills: { name: string; files: { path: string; data: string }[] }[] };
        if (st.format !== "harness-manager/skill-stack") throw "not a skill stack file";
        return {
          name: st.name,
          note: st.note ?? "",
          skills: st.skills.map((k) => {
            const md = new TextDecoder().decode(Uint8Array.from(atob(k.files.find((f) => f.path === "SKILL.md")?.data ?? ""), (c) => c.charCodeAt(0)));
            // Same tree as an installed copy of that name, unless the file says otherwise.
            const have = inventories.flatMap((i) => i.skills).find((x) => x.name === k.name);
            return {
              name: k.name,
              description: /^description:\s*(.*)$/m.exec(md)?.[1] ?? null,
              tree: md.includes("CHANGED") || !have ? `mock-${k.name}` : have.tree_sha,
              files: k.files.map((f) => f.path),
              bytes: k.files.reduce((n, f) => n + f.data.length * 0.75, 0),
              content: md,
              lints: [],
            };
          }),
        };
      }
      case "stack_install": {
        await delay(600);
        const items = (args as { items: { skill: string; machine: string; location: string }[] }).items;
        return items.map((i) => {
          const inv = inventories.find((x) => x.machine === i.machine);
          const template = inventories.flatMap((x) => x.skills)[0];
          if (inv) {
            inv.skills = inv.skills.filter((s) => !(s.name === i.skill && s.location === i.location));
            inv.skills.push({ ...structuredClone(template), name: i.skill, location: i.location, tree_sha: `mock-${i.skill}` });
          }
          return { ...i, ok: true, message: "installed" };
        });
      }
      case "stack_reveal":
        return null;
      case "registry_import":
        await delay(700);
        return (args as { items: { name: string }[] }).items.map((i) => ({ name: i.name, ok: true, message: "added" }));
      default:
        await delay(300);
        return { status: "ok", sha: "mock", backup: "~/.local/state/harness-manager/backups/mock" };
    }
  });
}

/**
 * Fixtures from older builds have no deploy stamps: give differing copies a mix of
 * states (outdated / edited / edited while the repo also changed) to exercise the UI.
 */
function markDeployed(fx: { setup: { fleet?: { machine: string } | null }; inventories: { machine: string; skills: { name: string; location: string; tree_sha: string; deployed?: string | null }[] }[] }) {
  const repoInv = fx.inventories.find((i) => i.machine === fx.setup.fleet?.machine);
  const repoTree = new Map((repoInv?.skills ?? []).filter((s) => s.location === "fleet").map((s) => [s.name, s.tree_sha]));
  let n = 0;
  for (const inv of fx.inventories)
    for (const c of inv.skills) {
      if (c.location === "fleet" || c.deployed !== undefined) continue;
      const repo = repoTree.get(c.name);
      if (!repo || c.tree_sha === repo) c.deployed = c.tree_sha;
      else c.deployed = [repo, c.tree_sha, "0".repeat(64)][n++ % 3];
    }
}
