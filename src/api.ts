import { invoke } from "@tauri-apps/api/core";

export type LocationKind = "instructions" | "skills_dir";

export interface Location {
  id: string;
  home_rel: string;
  kind: LocationKind;
  label: string;
  consumers: { harness: string; role: "native" | "compat" }[];
}

export interface HarnessInfo {
  id: string;
  name: string;
  binaries: string[];
  skills_install: string | null;
  instructions_install: string | null;
}

export interface Machine {
  id: string;
  label: string;
  ssh: string | null;
}

export interface Setup {
  config_path: string;
  machines: Machine[];
  harnesses: HarnessInfo[];
  locations: Location[];
  fleet: FleetInfo | null;
}

export interface FleetInfo {
  machine: string;
  repo_rel: string;
  skills_sub: string;
  skills_rel: string;
  agents_sub: string;
  agents_file_rel: string;
}

export interface FleetStatus {
  machine: string;
  path: string;
  skills_path: string;
  agents_path: string;
  branch: string;
  head: string;
  head_subject: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  changes: { code: string; path: string }[];
  other_changes: number;
  fetch_error: string | null;
  error: string | null;
}

export interface GitResult {
  ok: boolean;
  message: string;
}

/** What a deploy item is. Instructions: the repo's global instructions file, named AGENTS.md. */
export type FleetItem = "skill" | "instructions";

export type FleetAction =
  | { kind: "install"; skill: string; machine: string; location: string; expected: string | null; reason?: "repo" | "overwrite"; item?: FleetItem }
  | { kind: "remove"; skill: string; machine: string; location: string; expected: string };

/** A copy edited on its machine since it was deployed: deploy leaves it alone. */
export interface EditedCopy {
  item: FleetItem;
  /** Skill name, or AGENTS.md for the instructions file. */
  skill: string;
  machine: string;
  location: string;
  tree: string;
  /** Repo version last deployed there; null = no deploy record. */
  deployed: string | null;
  /** Tree of the repo skill, or sha of the repo instructions file. */
  repo_tree: string;
  /** The repo also changed since this copy was deployed. */
  repo_changed: boolean;
  targets: string[] | null;
  /** What deploying would do for this skill if this copy became the repo version. */
  adopt: FleetAction[];
}

export interface FleetStamp {
  item?: FleetItem;
  skill: string;
  machine: string;
  location: string;
  tree: string;
}

export interface FleetPlan {
  actions: FleetAction[];
  edited: EditedCopy[];
  /** Copies that match the repo but do not record it yet; written on apply. */
  stamps: FleetStamp[];
  warnings: string[];
  /** Machines scanned for this plan; others are left out of it. */
  scanned: string[];
}

/** One commit in the fleet repo. */
export interface LogEntry {
  id: string;
  short: string;
  /** Unix seconds. */
  time: number;
  author: string;
  subject: string;
  /** Already on the upstream branch. */
  pushed: boolean;
  files: string[];
}

export interface History {
  commits: LogEntry[];
  upstream: string | null;
  upstream_head: string | null;
  /** Commit each machine was last fully deployed from. */
  machines: Record<string, string>;
}

/** Both versions of a changed file; null = absent on that side. */
export interface FileChange {
  path: string;
  before: string | null;
  after: string | null;
  binary: boolean;
}

export interface Incoming {
  upstream: string | null;
  commits: LogEntry[];
  files: FileChange[];
  /** Changed upstream and in local commits that are not pushed. */
  conflicts: string[];
  unpushed: number;
}

export type Prefer = "mine" | "remote";

export interface ActionResult {
  action: FleetAction;
  ok: boolean;
  message: string;
}

export interface Frontmatter {
  name: string | null;
  description: string | null;
  machines: string[] | null;
  /** Registry source this skill was installed from (`owner/repo[@skill]`). */
  source: string | null;
  /** Tree of the upstream copy at install time, to detect upstream updates. */
  source_tree: string | null;
  raw: string;
  error: string | null;
}

export interface InstructionFile {
  location: string;
  path: string;
  sha: string;
  mtime: number;
  size: number;
  /** Repo version last deployed here (instructions deployed by the fleet). */
  deployed?: string | null;
  content: string;
  lints: string[];
}

export interface SkillCopy {
  location: string;
  name: string;
  dir: string;
  real_dir: string | null;
  md_sha: string;
  tree_sha: string;
  mtime: number;
  file_count: number;
  /** Repo version last deployed into this folder (its deploy stamp), if any. */
  deployed?: string | null;
  content: string;
  frontmatter: Frontmatter | null;
  managed_by: string | null;
  lints: string[];
}

export interface Inventory {
  machine: string;
  hostname: string;
  home: string;
  scanned_ms: number;
  binaries: Record<string, string | null>;
  locations: Record<string, boolean>;
  instructions: InstructionFile[];
  skills: SkillCopy[];
}

export type WriteOutcome =
  | { status: "ok"; sha: string; backup: string | null }
  | { status: "conflict"; current: string };

export interface SkillFile {
  path: string;
  size: number;
  content: string | null;
}

/** A host from `~/.ssh/config`. */
export interface SshHost {
  alias: string;
  aliases: string[];
  /** Id of the machine that already uses this host. */
  added_as: string | null;
}

export interface Probe {
  hostname: string;
  /** Ids of the harnesses found on the host. */
  harnesses: string[];
}

export interface NewSkillTarget {
  machine: string;
  location: string;
}

export interface CreateResult extends NewSkillTarget {
  ok: boolean;
  message: string;
}

export const api = {
  setup: () => invoke<Setup>("get_setup"),
  listSshHosts: () => invoke<SshHost[]>("list_ssh_hosts"),
  probeHost: (dest: string) => invoke<Probe>("probe_host", { dest }),
  addMachine: (dest: string) => invoke<Machine>("add_machine", { dest }),
  createSkill: (args: { name: string; description: string; body: string; targets: NewSkillTarget[] }) =>
    invoke<CreateResult[]>("create_skill", args),
  scan: (machine: string) => invoke<Inventory>("scan_machine", { machine }),
  writeInstructions: (machine: string, location: string, content: string, expected: string | null) =>
    invoke<WriteOutcome>("write_instructions", { machine, location, content, expected }),
  removeInstructions: (machine: string, location: string, expected: string) =>
    invoke<WriteOutcome>("remove_instructions", { machine, location, expected }),
  writeSkillMd: (
    machine: string,
    location: string,
    skill: string,
    content: string,
    expected: string | null,
  ) => invoke<WriteOutcome>("write_skill_md", { machine, location, skill, content, expected }),
  syncSkill: (args: {
    srcMachine: string;
    srcLocation: string;
    skill: string;
    dstMachine: string;
    dstLocation: string;
    expectedTree: string | null;
  }) => invoke<WriteOutcome>("sync_skill", args),
  skillFiles: (machine: string, location: string, skill: string) =>
    invoke<SkillFile[]>("skill_files", { machine, location, skill }),
  fleetStatus: (fetch: boolean) => invoke<FleetStatus>("fleet_status", { fetch }),
  fleetCommit: (message: string, push: boolean) => invoke<GitResult>("fleet_commit", { message, push }),
  fleetDiff: () => invoke<GitResult>("fleet_diff"),
  removeSkill: (machine: string, location: string, skill: string, expectedTree: string) =>
    invoke<WriteOutcome>("remove_skill", { machine, location, skill, expectedTree }),
  fleetPush: () => invoke<GitResult>("fleet_push"),
  /** `prefer`: which side wins where both changed the same lines (null = stop instead). */
  fleetPull: (prefer: Prefer | null = null) => invoke<GitResult>("fleet_pull", { prefer }),
  fleetLog: (limit = 100) => invoke<History>("fleet_log", { limit }),
  fleetShow: (id: string) => invoke<FileChange[]>("fleet_show", { id }),
  fleetIncoming: () => invoke<Incoming>("fleet_incoming"),
  fleetRevert: (id: string) => invoke<GitResult>("fleet_revert", { id }),
  /** `targets`: null = keep the copied frontmatter, [] = every machine. */
  fleetAdd: (args: {
    srcMachine: string;
    srcLocation: string;
    skill: string;
    targets: string[] | null;
    expectedTree: string | null;
  }) => invoke<WriteOutcome>("fleet_add", args),
  /** Copy a machine's instructions file into the repo's agents/AGENTS.md. `expected`: sha of the repo file, null = none yet. */
  fleetAddInstructions: (args: { srcMachine: string; srcLocation: string; expected: string | null }) =>
    invoke<WriteOutcome>("fleet_add_instructions", args),
  fleetSetTargets: (skill: string, targets: string[]) => invoke<WriteOutcome>("fleet_set_targets", { skill, targets }),
  fleetPlan: (only: string | null) => invoke<FleetPlan>("fleet_plan", { only }),
  /** `complete`: machines whose whole plan is in `actions`; they are recorded as being at the repo's commit. */
  fleetApply: (actions: FleetAction[], stamps: FleetStamp[] = [], complete: string[] = []) =>
    invoke<ActionResult[]>("fleet_apply", { actions, stamps, complete }),
  updateCheck: () => invoke<UpdateInfo>("update_check"),
  updateInstall: (tag: string) => invoke<{ ok: boolean; log: string }>("update_install", { tag }),
  updateRelaunch: () => invoke<void>("update_relaunch"),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  registrySearch: (query: string) => invoke<RegistryHit[]>("registry_search", { query }),
  registryFetch: (source: string) => invoke<RegistryFetched>("registry_fetch", { source }),
  registryImport: (args: { id: string; source: string; items: { name: string; expected_tree: string | null }[]; targets: string[] }) =>
    invoke<RegistryImportResult[]>("registry_import", args),
  /** Fetch the source of every repo skill that records one, and compare. */
  registryOutdated: () => invoke<Outdated[]>("registry_outdated"),
  /** Record `source` on a repo skill (`write: false` only compares). `id`: staging folder from registryFetch. */
  registryAttach: (args: { name: string; source: string; id: string; write: boolean }) =>
    invoke<{ matches: boolean }>("registry_attach", args),
  stackDefaultPath: (name: string) => invoke<string>("stack_default_path", { name }),
  stackExport: (args: { name: string; note: string; items: { machine: string; location: string; skill: string }[]; path: string }) =>
    invoke<{ path: string; bytes: number }>("stack_export", args),
  stackRead: (content: string) => invoke<StackPreview>("stack_read", { content }),
  stackInstall: (content: string, items: StackInstallItem[]) => invoke<StackInstallResult[]>("stack_install", { content, items }),
  stackReveal: (path: string) => invoke<void>("stack_reveal", { path }),
};

export type UpstreamStatus = "current" | "update" | "missing" | "error";

export interface Outdated {
  name: string;
  source: string;
  status: UpstreamStatus;
  /** Tree of the repo copy (expected_tree for registryImport). */
  repo_tree: string;
  /** Targets to keep (empty = every machine). */
  targets: string[];
  staging: string | null;
  upstream: RegistryCandidate | null;
  message: string | null;
}

/** A `.skillstack` file, as read before installing. */
export interface StackPreview {
  name: string;
  note: string;
  skills: {
    name: string;
    description: string | null;
    /** Same hash a scan reports, so it compares with installed copies. */
    tree: string;
    files: string[];
    bytes: number;
    content: string;
    lints: string[];
  }[];
}

export interface StackInstallItem {
  skill: string;
  machine: string;
  location: string;
  /** Tree of the copy this replaces (`null` = must not exist yet). */
  expected_tree: string | null;
}

export interface StackInstallResult {
  skill: string;
  machine: string;
  location: string;
  ok: boolean;
  message: string;
}

export interface RegistryHit {
  source: string;
  skill: string;
  installs: string;
  url: string | null;
}

export interface RegistryCandidate {
  name: string;
  description: string | null;
  tree: string;
  files: number;
  content: string;
  lints: string[];
}

export interface RegistryFetched {
  id: string;
  source: string;
  skills: RegistryCandidate[];
}

export interface RegistryImportResult {
  name: string;
  ok: boolean;
  message: string;
}

/** A skill copy addressed by machine. */
export interface CopyRef {
  machine: string;
  copy: SkillCopy;
}

export function shortSha(s: string) {
  return s.slice(0, 8);
}

export function relTime(unixSecs: number) {
  if (!unixSecs) return "";
  const d = Date.now() / 1000 - unixSecs;
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  if (d < 86400 * 30) return `${Math.floor(d / 86400)}d ago`;
  return new Date(unixSecs * 1000).toISOString().slice(0, 10);
}

export interface UpdateInfo {
  version: string;
  commit: string;
  /** Newest release newer than this build. */
  latest: { tag: string; name: string; prerelease: boolean; url: string } | null;
  error: string | null;
}
