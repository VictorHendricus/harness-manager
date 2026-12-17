import type { CopyRef, HarnessInfo, Inventory, Location, Machine, Setup } from "./api";

export type ScanState =
  | { status: "loading"; prev?: Inventory }
  | { status: "ok"; inv: Inventory }
  | { status: "error"; error: string; prev?: Inventory };

export function inventoryOf(s: ScanState | undefined): Inventory | undefined {
  if (!s) return undefined;
  return s.status === "ok" ? s.inv : s.prev;
}

export const FLEET = "fleet";
/** The fleet repo's global instructions file (agents/AGENTS.md); exists on the fleet machine only. */
export const FLEET_AGENTS = "fleet-agents";

export const copyKey = (machine: string, location: string) => `${machine}\u0000${location}`;

/** A matrix column: one harness on one machine. */
export interface Column {
  machine: string;
  harness: HarnessInfo;
  /** Skills locations this harness reads on this machine, native first. */
  locations: Location[];
}

/** What one harness on one machine sees for a skill. */
export interface Cell {
  /** Copies visible to the harness, in precedence order (native first). */
  copies: CopyRef[];
  /** Variant index of the first copy (0 = most common version). */
  variant: number;
  /** The harness sees several copies that differ from each other. */
  conflict: boolean;
}

export interface SkillRow {
  name: string;
  copies: CopyRef[];
  /** tree_sha -> variant index (0 = most common). */
  variants: Map<string, number>;
  drifted: boolean;
  lintCount: number;
  managedBy: string | null;
  description: string | null;
  /** The copy in the fleet repo, if the skill is tracked there. */
  repo: CopyRef | null;
  /** Machines the repo copy targets; null = every machine. */
  targets: string[] | null;
}

/** Installed = a binary (or macOS app bundle) was found. Mirrors `scan::installed`. */
export function harnessInstalled(inv: Inventory, h: HarnessInfo) {
  return h.binaries.some((b) => inv.binaries[b]);
}

export function columns(setup: Setup, scans: Record<string, ScanState>): Column[] {
  const cols: Column[] = [];
  for (const m of setup.machines) {
    const inv = inventoryOf(scans[m.id]);
    if (!inv) continue;
    for (const h of setup.harnesses) {
      if (!harnessInstalled(inv, h)) continue;
      const locs = setup.locations
        .filter((l) => l.kind === "skills_dir" && inv.locations[l.id])
        .map((l) => ({ l, c: l.consumers.find((c) => c.harness === h.id) }))
        .filter((x) => x.c)
        .sort((a, b) => (a.c!.role === "native" ? 0 : 1) - (b.c!.role === "native" ? 0 : 1))
        .map((x) => x.l);
      cols.push({ machine: m.id, harness: h, locations: locs });
    }
  }
  return cols;
}

/** Skills directories that exist, per machine (targets for copying). */
export function skillDirs(setup: Setup, scans: Record<string, ScanState>) {
  const out: { machine: string; location: Location }[] = [];
  for (const m of setup.machines) {
    const inv = inventoryOf(scans[m.id]);
    if (!inv) continue;
    for (const l of setup.locations) if (l.kind === "skills_dir" && inv.locations[l.id]) out.push({ machine: m.id, location: l });
  }
  return out;
}

export function skillRows(setup: Setup, scans: Record<string, ScanState>): SkillRow[] {
  const rows = new Map<string, SkillRow>();
  for (const m of setup.machines) {
    const inv = inventoryOf(scans[m.id]);
    if (!inv) continue;
    for (const copy of inv.skills) {
      let row = rows.get(copy.name);
      if (!row) {
        row = {
          name: copy.name,
          copies: [],
          variants: new Map(),
          drifted: false,
          lintCount: 0,
          managedBy: null,
          description: null,
          repo: null,
          targets: null,
        };
        rows.set(copy.name, row);
      }
      row.copies.push({ machine: m.id, copy });
      if (copy.location === FLEET && setup.fleet?.machine === m.id) {
        row.repo = { machine: m.id, copy };
        const t = copy.frontmatter?.machines;
        row.targets = t && t.length > 0 ? t : null;
      }
      row.lintCount += copy.lints.length;
      row.managedBy ??= copy.managed_by;
      row.description ??= copy.frontmatter?.description ?? null;
    }
  }
  for (const row of rows.values()) {
    const counts = new Map<string, number>();
    for (const { copy } of row.copies) counts.set(copy.tree_sha, (counts.get(copy.tree_sha) ?? 0) + 1);
    [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .forEach(([sha], i) => row.variants.set(sha, i));
    row.drifted = counts.size > 1;
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function cellFor(row: SkillRow, col: Column): Cell | null {
  const copies = col.locations.flatMap((l) =>
    row.copies.filter((c) => c.machine === col.machine && c.copy.location === l.id),
  );
  if (copies.length === 0) return null;
  const shas = new Set(copies.map((c) => c.copy.tree_sha));
  return { copies, variant: row.variants.get(copies[0].copy.tree_sha) ?? 0, conflict: shas.size > 1 };
}

export const variantLetter = (i: number) => String.fromCharCode(65 + i);

export function harnessNames(setup: Setup, loc: Location) {
  return loc.consumers
    .map((c) => {
      const h = setup.harnesses.find((x) => x.id === c.harness);
      return (h?.name ?? c.harness) + (c.role === "compat" ? " (compat)" : "");
    })
    .join(", ");
}

export function machineLabel(setup: Setup, id: string) {
  return setup.machines.find((m) => m.id === id)?.label ?? id;
}

export function locationLabel(setup: Setup, id: string) {
  if (id === FLEET && setup.fleet) return `~/${setup.fleet.skills_rel}`;
  return setup.locations.find((l) => l.id === id)?.label ?? id;
}

/** Mirrors `fleet::targets_machine`: matches id or label, case-insensitive. */
export function targetsMachine(targets: string[] | null, m: Machine) {
  if (!targets) return true;
  const id = m.id.toLowerCase();
  const label = m.label.toLowerCase();
  return targets.some((t) => {
    const x = t.trim().toLowerCase();
    return x === id || x === label;
  });
}

/**
 * State of one matrix cell relative to the fleet repo.
 * ok: matches the repo · outdated: an older repo version, deploy updates it ·
 * edited: changed on the machine since it was deployed (or never deployed), deploy
 * leaves it alone · missing: will be installed on deploy ·
 * stray: present on a machine the skill does not target (removed on deploy) ·
 * na: not targeted, absent · local: untracked skill present · empty: untracked, absent.
 */
export type CellState = "ok" | "outdated" | "edited" | "missing" | "stray" | "na" | "local" | "empty";

export interface FleetCell {
  state: CellState;
  copies: CopyRef[];
}

export function fleetCell(setup: Setup, row: SkillRow, col: Column): FleetCell {
  const copies = col.locations.flatMap((l) =>
    row.copies.filter((c) => c.machine === col.machine && c.copy.location === l.id),
  );
  if (!row.repo) return { state: copies.length ? "local" : "empty", copies };
  const m = setup.machines.find((x) => x.id === col.machine);
  const targeted = !m || targetsMachine(row.targets, m);
  if (!targeted) return { state: copies.length ? "stray" : "na", copies };
  if (copies.length === 0) return { state: "missing", copies };
  const sha = row.repo.copy.tree_sha;
  const differing = copies.filter((c) => c.copy.tree_sha !== sha);
  if (differing.length === 0) return { state: "ok", copies };
  return { state: differing.some(isEdited) ? "edited" : "outdated", copies };
}

/** A copy changed on its machine since it was deployed (or with no deploy record). */
export function isEdited(c: CopyRef) {
  return c.copy.deployed !== c.copy.tree_sha;
}

export type RowStatus = "ok" | "warn" | "local";

export interface RowSummary {
  status: RowStatus;
  cells: FleetCell[];
  /** Human summary of what needs attention, e.g. "edited on vps · missing on laptop Codex". */
  issues: string[];
}

export function rowSummary(setup: Setup, row: SkillRow, cols: Column[]): RowSummary {
  const cells = cols.map((c) => fleetCell(setup, row, c));
  if (!row.repo) return { status: "local", cells, issues: [] };
  const by: Record<"edited" | "outdated" | "missing" | "stray", string[]> = { edited: [], outdated: [], missing: [], stray: [] };
  cells.forEach((cell, i) => {
    if (cell.state !== "edited" && cell.state !== "outdated" && cell.state !== "missing" && cell.state !== "stray") return;
    const col = cols[i];
    by[cell.state].push(`${machineLabel(setup, col.machine)} ${SHORT_HARNESS[col.harness.id] ?? col.harness.name}`);
  });
  const issues: string[] = [];
  if (by.edited.length) issues.push(`edited on ${compactByMachine(by.edited)}`);
  if (by.outdated.length) issues.push(`outdated on ${compactByMachine(by.outdated)}`);
  if (by.missing.length) issues.push(`missing on ${compactByMachine(by.missing)}`);
  if (by.stray.length) issues.push(`not targeted but installed on ${compactByMachine(by.stray)}`);
  return { status: issues.length ? "warn" : "ok", cells, issues };
}

/** "laptop Claude, laptop Codex, server Codex" -> "laptop (Claude, Codex), server Codex" */
function compactByMachine(items: string[]) {
  const groups = new Map<string, string[]>();
  for (const it of items) {
    const i = it.lastIndexOf(" ");
    const m = it.slice(0, i);
    if (!groups.has(m)) groups.set(m, []);
    groups.get(m)!.push(it.slice(i + 1));
  }
  return [...groups.entries()].map(([m, hs]) => (hs.length === 1 ? `${m} ${hs[0]}` : `${m} (${hs.join(", ")})`)).join(", ");
}

export const SHORT_HARNESS: Record<string, string> = { "claude-code": "Claude", codex: "Codex", opencode: "OpenCode", antigravity: "Antigravity" };

/** Stable colour slot per machine (CSS classes .mc0 … .mc4). */
export function machineSlot(setup: Setup, id: string) {
  const i = setup.machines.findIndex((m) => m.id === id);
  return `mc${(i < 0 ? 0 : i) % 5}`;
}

export function targetsText(setup: Setup, targets: string[] | null) {
  if (!targets) return "all machines";
  const labels = targets.map((t) => setup.machines.find((m) => m.id === t.toLowerCase() || m.label.toLowerCase() === t.toLowerCase())?.label ?? t);
  return labels.length === 1 ? `${labels[0]} only` : labels.join(", ");
}

/**
 * Copies Deploy would change, counted once per copy (two harnesses reading one folder
 * share it), and how many of them were edited on their machine.
 */
export function pendingSkills(setup: Setup, scans: Record<string, ScanState>) {
  const cols = columns(setup, scans);
  const seen = new Set<string>();
  let edited = 0;
  for (const row of skillRows(setup, scans)) {
    if (!row.repo) continue;
    cols.forEach((col) => {
      const cell = fleetCell(setup, row, col);
      if (cell.state === "missing") {
        seen.add(`${row.name}\u0000${col.machine}\u0000+`);
        return;
      }
      if (cell.state !== "outdated" && cell.state !== "edited" && cell.state !== "stray") return;
      for (const c of cell.copies) {
        if (cell.state !== "stray" && c.copy.tree_sha === row.repo!.copy.tree_sha) continue;
        const k = `${row.name}\u0000${c.machine}\u0000${c.copy.location}`;
        if (seen.has(k)) continue;
        seen.add(k);
        if (cell.state !== "stray" && isEdited(c)) edited++;
      }
    });
  }
  return { count: seen.size, edited };
}

/** A machine's aggregate state for a repo skill: the worst of its copies. */
export function machineState(setup: Setup, row: SkillRow, machine: string, cols: Column[]): CellState {
  const order: CellState[] = ["edited", "stray", "outdated", "missing", "ok", "na"];
  const states = cols.filter((c) => c.machine === machine).map((c) => fleetCell(setup, row, c).state);
  return order.find((s) => states.includes(s)) ?? "na";
}
