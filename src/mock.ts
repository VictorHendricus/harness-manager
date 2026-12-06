/**
 * Browser mock mode (dev only): when the page is not running inside Tauri, answer IPC
 * calls from `public/fixture.json`, produced by `cargo run --bin hm -- dump`.
 * Writes are simulated. The fixture holds real file contents, so it is gitignored.
 */
import { mockIPC } from "@tauri-apps/api/mocks";

export async function installMockIfBrowser() {
  if ("__TAURI_INTERNALS__" in window) return;
  const res = await fetch("/fixture.json");
  if (!res.ok) throw new Error("No public/fixture.json: run `cargo run --bin hm -- dump > public/fixture.json`");
  const fx = await res.json();
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  mockIPC(async (cmd, args) => {
    const a = args as Record<string, string>;
    switch (cmd) {
      case "get_setup":
        return fx.setup;
      case "scan_machine": {
        await delay(300);
        const inv = fx.inventories.find((i: { machine: string }) => i.machine === a.machine);
        if (!inv) throw `ssh connection failed: ${a.machine} unreachable (mock)`;
        return inv;
      }
      case "skill_files":
        await delay(150);
        return [
          { path: "SKILL.md", size: 2048, content: "---\nname: mock\n---\nMock file listing.\n" },
          { path: "references/notes.md", size: 512, content: "# Notes\n" },
        ];
      case "fleet_status":
        await delay(a.fetch ? 600 : 100);
        return fx.fleet_status ?? { error: "no fleet in fixture" };
      case "fleet_diff":
        await delay(150);
        return { ok: true, message: "diff --git a/skills/demo/SKILL.md b/skills/demo/SKILL.md\n@@ -1,3 +1,3 @@\n-old line\n+new line\n context" };
      case "fleet_plan": {
        await delay(500);
        // Mock plan: compare each machine's copies with the repo copy by tree hash.
        const fleetMachine = fx.setup.fleet?.machine;
        const repoInv = fx.inventories.find((i: { machine: string }) => i.machine === fleetMachine);
        const actions: unknown[] = [];
        for (const repo of repoInv?.skills.filter((s: { location: string }) => s.location === "fleet") ?? []) {
          if (a.only && repo.name !== a.only) continue;
          for (const inv of fx.inventories) {
            for (const c of inv.skills) {
              if (c.name !== repo.name || c.location === "fleet" || c.tree_sha === repo.tree_sha) continue;
              actions.push({ kind: "install", skill: c.name, machine: inv.machine, location: c.location, expected: c.tree_sha });
            }
          }
        }
        return { actions, warnings: [] };
      }
      case "fleet_apply":
        await delay(600);
        return (args as { actions: unknown[] }).actions.map((action) => ({ action, ok: true, message: "ok" }));
      case "fleet_commit":
      case "fleet_push":
      case "fleet_pull":
        await delay(400);
        return { ok: true, message: "Committed abc1234 (mock)" };
      case "update_check":
        await delay(400);
        return { version: "0.1.0", commit: "b318d292d3aa", source_dir: "~/src/harness-manager", upstream: "origin/main", behind: 3, changes: [], url: "https://github.com/VictorHendricus/harness-manager/compare/b318d292d3aa...main", error: null };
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
      case "registry_import":
        await delay(700);
        return (args as { items: { name: string }[] }).items.map((i) => ({ name: i.name, ok: true, message: "added" }));
      default:
        await delay(300);
        return { status: "ok", sha: "mock", backup: "~/.local/state/harness-manager/backups/mock" };
    }
  });
}
