import { type ReactNode, useMemo, useState } from "react";
import { type CopyRef, type Setup, api } from "../api";
import { FLEET, type ScanState, type SkillRow, copyKey, harnessNames, locationLabel, machineLabel, machineSlot, skillDirs, targetsMachine } from "../model";
import { type FleetCtx, Modal } from "./Fleet";
import { optionsFor } from "./NewSkill";

/** The copy a bulk action copies from: the repo copy, else the most common version. */
export function sourceOf(row: SkillRow): CopyRef {
  return row.repo ?? row.copies.find((c) => row.variants.get(c.copy.tree_sha) === 0) ?? row.copies[0];
}

/**
 * Run `fn` over `items`: machines in parallel, one write at a time per machine, in order.
 * Two folders can hold the same physical skill (symlinks), so writes on one machine never race.
 */
export async function perMachine<T extends { machine: string }, R>(items: T[], fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  const queues = new Map<string, number[]>();
  items.forEach((t, i) => queues.set(t.machine, [...(queues.get(t.machine) ?? []), i]));
  await Promise.all(
    [...queues.values()].map(async (idx) => {
      for (const i of idx) out[i] = await fn(items[i]);
    }),
  );
  return out;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export interface Folder {
  machine: string;
  location: string;
  label: string;
  /** Who reads it, e.g. "Claude Code, Codex". */
  by?: string;
  /** What ticking it does, right-aligned. */
  detail: ReactNode;
  /** Nothing to do here. */
  disabled?: boolean;
  tag?: ReactNode;
}

/** Folders grouped by machine; the machine name ticks every folder on that machine. */
export function FolderPicker(props: {
  setup: Setup;
  groups: { machine: string; folders: Folder[] }[];
  picked: Set<string>;
  onChange: (next: Set<string>) => void;
  busy?: boolean;
}) {
  const { setup, groups, picked } = props;
  const set = (keys: string[], on: boolean) => {
    const next = new Set(picked);
    keys.forEach((k) => (on ? next.add(k) : next.delete(k)));
    props.onChange(next);
  };
  return (
    <div className="folder-picker">
      {groups.map((g) => {
        const keys = g.folders.filter((f) => !f.disabled).map((f) => copyKey(f.machine, f.location));
        const on = keys.filter((k) => picked.has(k)).length;
        return (
          <div key={g.machine} className={`sync-group ${machineSlot(setup, g.machine)}`}>
            <label className="sync-group-head check">
              <input
                type="checkbox"
                checked={keys.length > 0 && on === keys.length}
                ref={(el) => {
                  if (el) el.indeterminate = on > 0 && on < keys.length;
                }}
                disabled={props.busy || keys.length === 0}
                onChange={() => set(keys, on < keys.length)}
              />
              {machineLabel(setup, g.machine)}
            </label>
            {g.folders.map((f) => {
              const k = copyKey(f.machine, f.location);
              return (
                <label key={k} className={`folder-row check${f.disabled ? " dim" : ""}`}>
                  <input
                    type="checkbox"
                    checked={picked.has(k) && !f.disabled}
                    disabled={props.busy || f.disabled}
                    onChange={() => set([k], !picked.has(k))}
                  />
                  <span className="min0 ellipsis">
                    <span className="mono">{f.label}</span>
                    {f.by && <span className="muted small"> · {f.by}</span>}
                  </span>
                  {f.tag}
                  <span className="folder-detail small">{f.detail}</span>
                </label>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

/** One chip per selected skill; with `sources`, also where its files come from. */
export function SkillList({ setup, rows, sources }: { setup: Setup; rows: SkillRow[]; sources?: boolean }) {
  return (
    <div className="bulk-skills">
      {rows.map((r) => {
        const src = sourceOf(r);
        return (
          <div key={r.name} className="bulk-skill" title={r.description ?? ""}>
            <b className="ellipsis">{r.name}</b>
            {sources && <span className="muted small ellipsis">
              {src.copy.location === FLEET ? "repo copy" : `${machineLabel(setup, src.machine)} · ${locationLabel(setup, src.copy.location)}`}
              {!r.repo && r.variants.size > 1 && ` · most common of ${r.variants.size} versions`}
            </span>}
          </div>
        );
      })}
    </div>
  );
}

export interface Outcome {
  skill: string;
  machine: string;
  location: string;
  ok: boolean;
  message: string;
}

export function Outcomes({ setup, outcomes }: { setup: Setup; outcomes: Outcome[] }) {
  const bad = outcomes.filter((o) => !o.ok);
  return (
    <>
      <p className="muted small">
        {plural(outcomes.length - bad.length, "copy", "copies")} done; {bad.length} failed:
      </p>
      <div className="pick-grid">
        {bad.map((o) => (
          <div key={`${o.skill}\u0000${copyKey(o.machine, o.location)}`} className="pick-row">
            <span className="s stray">!</span>
            <div className="min0">
              <b>{o.skill}</b> <span className="muted">on</span> <b>{machineLabel(setup, o.machine)}</b>{" "}
              <span className="mono muted">{locationLabel(setup, o.location)}</span>
              <div className="small status err">{o.message}</div>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

/** After a bulk write: rescan what changed and offer a commit when the repo changed. */
export async function settle(fleet: FleetCtx, done: Outcome[], commitMessage: string) {
  const ok = done.filter((o) => o.ok);
  await Promise.all([...new Set(ok.map((o) => o.machine))].map(fleet.rescan));
  if (ok.some((o) => o.location === FLEET)) {
    await fleet.refresh();
    return () => fleet.open({ kind: "commit", message: commitMessage });
  }
  return null;
}

/** Folders a harness reads, plus any other skills folder that exists (as Copy to… offers). */
function foldersFor(setup: Setup, scans: Record<string, ScanState>) {
  const groups = optionsFor(setup, scans);
  for (const { machine, location } of skillDirs(setup, scans)) {
    let g = groups.find((x) => x.machine === machine);
    if (!g) groups.push((g = { machine, opts: [] }));
    if (!g.opts.some((o) => o.location === location.id))
      g.opts.push({ machine, location: location.id, label: location.label, by: harnessNames(setup, location) });
  }
  const order = setup.machines.map((m) => m.id);
  return groups.sort((a, b) => order.indexOf(a.machine) - order.indexOf(b.machine));
}

/** Progress and results of one batch. Closing waits for the batch, then offers the commit. */
export function useBatch(onClose: () => void) {
  const [progress, setProgress] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<Outcome[] | null>(null);
  const [commit, setCommit] = useState<(() => void) | null>(null);
  const busy = progress !== null;
  const close = () => {
    if (busy) return;
    onClose();
    commit?.();
  };
  const finish = (results: Outcome[], then: (() => void) | null) => {
    setProgress(null);
    if (results.every((r) => r.ok)) {
      onClose();
      then?.();
    } else {
      setCommit(() => then);
      setOutcomes(results);
    }
  };
  return { progress, setProgress, outcomes, finish, close, busy };
}

type AddState = "add" | "same" | "differs";

/** A skill to put into folders: its name, the tree it would write, and where it already is. */
export interface Want {
  name: string;
  tree: string;
  copies: CopyRef[];
}

export interface Planned {
  skill: string;
  machine: string;
  location: string;
  /** The tree it writes. */
  tree: string;
  /** The copy this replaces, if any. */
  existing?: CopyRef;
}

/**
 * Which folders each skill would be added to, overwrite or leave alone, and the writes
 * for the ticked folders. Two folders can hold the same physical skill (a symlink): it
 * is written once, and `spread` reports that result for both. Different content for one
 * folder is not merged: the later write then fails its conflict check.
 */
export function useAddPlan(setup: Setup, scans: Record<string, ScanState>, wants: Want[], picked: Set<string>, overwrite: boolean) {
  const folders = useMemo(
    () =>
      foldersFor(setup, scans).map((g) => ({
        machine: g.machine,
        folders: g.opts.map((o) => {
          const states = wants.map((w) => {
            const existing = w.copies.find((c) => c.machine === o.machine && c.copy.location === o.location);
            const state: AddState = !existing ? "add" : existing.copy.tree_sha === w.tree ? "same" : "differs";
            return { skill: w.name, tree: w.tree, existing, state };
          });
          return { ...o, states };
        }),
      })),
    [setup, scans, wants],
  );

  const count = (states: { state: AddState }[], s: AddState) => states.filter((x) => x.state === s).length;
  const groups = folders.map((g) => ({
    machine: g.machine,
    folders: g.folders.map((f): Folder => {
      const add = count(f.states, "add");
      const differs = count(f.states, "differs");
      const have = f.states.length - add - differs;
      const work = add + (overwrite ? differs : 0);
      const parts = [
        add > 0 && <span key="a" className="sync-state missing">adds {add}</span>,
        differs > 0 && (
          <span key="d" className="sync-state differs">
            {differs} differ{differs === 1 ? "s" : ""}
            {overwrite ? ", overwritten" : ", kept"}
          </span>
        ),
        have > 0 && <span key="h" className="sync-state identical">{have} up to date</span>,
      ].filter(Boolean);
      return {
        machine: f.machine,
        location: f.location,
        label: f.label,
        by: f.by,
        disabled: work === 0,
        tag: f.location === FLEET ? <span className="tag">fleet repo</span> : undefined,
        detail: parts.length ? parts.reduce<ReactNode[]>((acc, p, i) => (i ? [...acc, " · ", p] : [p]), []) : null,
      };
    }),
  }));

  const all: Planned[] = folders.flatMap((g) =>
    g.folders
      .filter((f) => picked.has(copyKey(f.machine, f.location)))
      .flatMap((f) =>
        f.states
          .filter((s) => s.state === "add" || (overwrite && s.state === "differs"))
          .map((s) => ({ machine: f.machine, location: f.location, tree: s.tree, existing: s.existing, skill: s.skill })),
      ),
  );
  const physical = (p: Planned) =>
    p.existing ? [p.machine, p.existing.copy.real_dir ?? p.existing.copy.dir, p.skill, p.tree].join("\u0000") : null;
  const firstOf = new Map<string, Planned>();
  for (const p of all) {
    const k = physical(p);
    if (k && !firstOf.has(k)) firstOf.set(k, p);
  }
  const lead = (p: Planned) => firstOf.get(physical(p) ?? "") ?? p;
  const plan = all.filter((p) => lead(p) === p);
  const spread = (written: Outcome[]): Outcome[] =>
    all.map((p) => {
      const r = written[plan.indexOf(lead(p))];
      return lead(p) === p ? r : { ...r, skill: p.skill, location: p.location, message: r.ok ? "same folder, done" : r.message };
    });
  return { groups, plan, spread };
}

/** Copy several skills into folders on any machine. */
export function BulkAddDialog(props: { setup: Setup; scans: Record<string, ScanState>; rows: SkillRow[]; fleet: FleetCtx; onClose: () => void }) {
  const { setup, scans, rows } = props;
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [overwrite, setOverwrite] = useState(false);
  const { progress, setProgress, outcomes, finish, close, busy } = useBatch(props.onClose);
  const sources = useMemo(() => new Map(rows.map((r) => [r.name, sourceOf(r)])), [rows]);
  const wants = useMemo(() => rows.map((r) => ({ name: r.name, tree: sources.get(r.name)!.copy.tree_sha, copies: r.copies })), [rows, sources]);
  const { groups, plan, spread } = useAddPlan(setup, scans, wants, picked, overwrite);

  async function run() {
    let done = 0;
    setProgress(`0/${plan.length}`);
    const written = await perMachine(plan, async (p): Promise<Outcome> => {
      const base = { skill: p.skill, machine: p.machine, location: p.location };
      try {
        const src = sources.get(p.skill)!;
        const r = await api.syncSkill({
          srcMachine: src.machine,
          srcLocation: src.copy.location,
          skill: p.skill,
          dstMachine: p.machine,
          dstLocation: p.location,
          expectedTree: p.existing?.copy.tree_sha ?? null,
        });
        return r.status === "ok"
          ? { ...base, ok: true, message: "done" }
          : { ...base, ok: false, message: "changed since the last scan, so it was skipped. Rescan and try again." };
      } catch (e) {
        return { ...base, ok: false, message: String(e) };
      } finally {
        setProgress(`${++done}/${plan.length}`);
      }
    });
    const results = spread(written);
    const commit = await settle(props.fleet, results, `Add ${rows.map((r) => r.name).join(", ")}`);
    finish(results, commit);
  }
  return (
    <Modal
      width={680}
      title={<>Add {plural(rows.length, "skill")} to…</>}
      onClose={close}
      footer={
        outcomes ? (
          <>
            <div className="sp" />
            <button className="primary" onClick={close}>
              Close
            </button>
          </>
        ) : (
          <>
            <span className="muted small">{plan.length ? `Will copy ${plural(plan.length, "skill folder")}` : "Tick the folders to add them to"}</span>
            <div className="sp" />
            <button disabled={busy} onClick={close}>
              Cancel
            </button>
            <button className="primary" disabled={busy || plan.length === 0} onClick={run}>
              {busy ? `Copying ${progress}…` : `Copy ${plural(plan.length, "folder")}`}
            </button>
          </>
        )
      }
    >
      {outcomes ? (
        <Outcomes setup={setup} outcomes={outcomes} />
      ) : (
        <>
          <SkillList setup={setup} rows={rows} sources />
          <p className="muted small">
            Copies each skill's whole folder from the copy shown above. Copies that are already there are left alone unless you
            choose to overwrite them; overwritten folders are backed up first.
          </p>
          {groups.length === 0 ? (
            <div className="notice flush muted">No machine has been scanned yet, or none has a harness installed.</div>
          ) : (
            <FolderPicker setup={setup} groups={groups} picked={picked} onChange={setPicked} busy={busy} />
          )}
          <label className="check small">
            <input type="checkbox" checked={overwrite} disabled={busy} onChange={(e) => setOverwrite(e.target.checked)} />
            Overwrite copies that differ
          </label>
        </>
      )}
    </Modal>
  );
}

/** Delete several skills from chosen folders. */
export function BulkRemoveDialog(props: { setup: Setup; rows: SkillRow[]; fleet: FleetCtx; onClose: () => void }) {
  const { setup, rows } = props;
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const { progress, setProgress, outcomes, finish, close, busy } = useBatch(props.onClose);

  // Every folder that holds at least one of the selected skills, in setup order.
  const byFolder = useMemo(() => {
    const m = new Map<string, CopyRef[]>();
    for (const r of rows)
      for (const c of r.copies) {
        const k = copyKey(c.machine, c.copy.location);
        if (!m.has(k)) m.set(k, []);
        m.get(k)!.push(c);
      }
    return m;
  }, [rows]);
  const order = [...setup.locations.map((l) => l.id), FLEET];
  const groups = setup.machines
    .map((mach) => ({
      machine: mach.id,
      folders: order
        .filter((loc) => byFolder.has(copyKey(mach.id, loc)))
        .map((loc): Folder => {
          const copies = byFolder.get(copyKey(mach.id, loc))!;
          return {
            machine: mach.id,
            location: loc,
            label: locationLabel(setup, loc),
            tag: loc === FLEET ? <span className="tag warn">fleet repo</span> : undefined,
            detail: (
              <span className="sync-state differs" title={copies.map((c) => c.copy.name).join("\n")}>
                {copies.length === rows.length ? `all ${rows.length}` : `${copies.length} of ${rows.length}`}
              </span>
            ),
          };
        }),
    }))
    .filter((g) => g.folders.length > 0);

  const chosen = [...picked].flatMap((k) => byFolder.get(k) ?? []);
  // Tracked skills removed from a machine but kept in the repo come back on the next Deploy.
  const targeted = (c: CopyRef, r: SkillRow) => {
    const m = setup.machines.find((x) => x.id === c.machine);
    return !m || targetsMachine(r.targets, m);
  };
  const repoKept = new Set(
    chosen
      .filter((c) => c.copy.location !== FLEET)
      .map((c) => ({ c, r: rows.find((r) => r.name === c.copy.name)! }))
      .filter(({ c, r }) => targeted(c, r))
      .map(({ r }) => r)
      .filter((r) => r.repo && !picked.has(copyKey(r.repo.machine, FLEET)))
      .map((r) => r.name),
  );

  async function run() {
    let done = 0;
    setProgress(`0/${chosen.length}`);
    // Symlinked copies first: removing a link backs up its target, which must still exist.
    const ordered = [...chosen].sort((a, b) => Number(!a.copy.real_dir) - Number(!b.copy.real_dir));
    const results = await perMachine(ordered, async (c): Promise<Outcome> => {
      const base = { skill: c.copy.name, machine: c.machine, location: c.copy.location };
      try {
        const r = await api.removeSkill(c.machine, c.copy.location, c.copy.name, c.copy.tree_sha);
        return r.status === "ok"
          ? { ...base, ok: true, message: "deleted" }
          : { ...base, ok: false, message: "changed since the last scan, so it was skipped. Rescan and try again." };
      } catch (e) {
        return { ...base, ok: false, message: String(e) };
      } finally {
        setProgress(`${++done}/${chosen.length}`);
      }
    });
    const gone = [...new Set(results.filter((r) => r.ok && r.location === FLEET).map((r) => r.skill))];
    const commit = await settle(props.fleet, results, `Remove ${gone.join(", ")}`);
    finish(results, commit);
  }
  return (
    <Modal
      width={680}
      title={<>Remove {plural(rows.length, "skill")} from…</>}
      onClose={close}
      footer={
        outcomes ? (
          <>
            <div className="sp" />
            <button className="primary" onClick={close}>
              Close
            </button>
          </>
        ) : (
          <>
            <span className="muted small">{chosen.length ? `Will delete ${plural(chosen.length, "copy", "copies")}` : "Tick the folders to remove them from"}</span>
            <div className="sp" />
            <button disabled={busy} onClick={close}>
              Cancel
            </button>
            <button className="danger" disabled={busy || chosen.length === 0} onClick={run}>
              {busy ? `Deleting ${progress}…` : `Delete ${plural(chosen.length, "copy", "copies")}`}
            </button>
          </>
        )
      }
    >
      {outcomes ? (
        <Outcomes setup={setup} outcomes={outcomes} />
      ) : (
        <>
          <SkillList setup={setup} rows={rows} />
          <p className="muted small">
            Deletes the selected skills from each folder you tick. Each folder is backed up to{" "}
            <code>~/.local/state/harness-manager/backups/</code> on its machine first.
          </p>
          {groups.length === 0 ? (
            <div className="notice flush muted">None of these skills is installed anywhere.</div>
          ) : (
            <FolderPicker setup={setup} groups={groups} picked={picked} onChange={setPicked} busy={busy} />
          )}
          {repoKept.size > 0 && (
            <div className="notice warn flush">
              {[...repoKept].join(", ")} {repoKept.size === 1 ? "is" : "are"} in the fleet repo, so the next Deploy installs{" "}
              {repoKept.size === 1 ? "it" : "them"} again. Tick the fleet repo folder to remove {repoKept.size === 1 ? "it" : "them"} for
              good, then commit.
            </div>
          )}
          <div className="muted small">Copies that changed on the machine since the last scan are skipped, with a message.</div>
        </>
      )}
    </Modal>
  );
}
