/**
 * The one diff view: two versions of one or more files side by side. Matrix cells,
 * deploy rows, instruction copies, the skill panel, History and Pull all use it.
 */
import { type ReactNode, useEffect, useState } from "react";
import { type SkillFile, api } from "../api";
import { FLEET, FLEET_AGENTS, inventoryOf, locationLabel, machineLabel } from "../model";
import { DiffView } from "./Code";
import { type FleetCtx, Modal } from "./Fleet";

/** One file's two versions; null = the file is absent on that side. */
export interface DiffFile {
  path: string;
  left: string | null;
  right: string | null;
  binary?: boolean;
}

export interface DiffSpec {
  title: ReactNode;
  leftLabel: ReactNode;
  rightLabel: ReactNode;
  /** What the difference means, e.g. what Deploy will do about it. */
  note?: ReactNode;
  load: () => Promise<DiffFile[]>;
  /** Buttons beside Close. `close` closes the diff. */
  actions?: (close: () => void) => ReactNode;
}

/** Changed files first, in path order; identical files are dropped. */
function changed(files: DiffFile[]) {
  return files.filter((f) => f.binary || f.left !== f.right).sort((a, b) => a.path.localeCompare(b.path));
}

export function DiffPane(props: { files: DiffFile[]; leftLabel: ReactNode; rightLabel: ReactNode }) {
  const files = changed(props.files);
  const [open, setOpen] = useState(files[0]?.path ?? null);
  const f = files.find((x) => x.path === open) ?? files[0];
  if (!f) return <p className="muted pad">Identical.</p>;
  const side = (text: string | null, label: ReactNode) => (
    <span className="ellipsis">
      {label}
      {text === null && <span className="muted"> · (none)</span>}
    </span>
  );
  return (
    <div className={files.length > 1 ? "diff-pane multi" : "diff-pane"}>
      {files.length > 1 && (
        <ul className="file-list">
          {files.map((x) => (
            <li key={x.path}>
              <button className={x === f ? "file active" : "file"} onClick={() => setOpen(x.path)} title={x.path}>
                <span className={`chg c-${x.left === null ? "A" : x.right === null ? "D" : "M"}`}>
                  {x.left === null ? "A" : x.right === null ? "D" : "M"}
                </span>
                <span className="mono ellipsis">{x.path}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="fill">
        <div className="diff-labels small muted">
          {side(f.left, props.leftLabel)}
          {side(f.right, props.rightLabel)}
        </div>
        {files.length === 1 && <div className="diff-path mono small muted">{f.path}</div>}
        {f.binary ? (
          <p className="muted pad">Binary or large file; not shown.</p>
        ) : (
          <DiffView key={f.path} left={f.left ?? ""} right={f.right ?? ""} />
        )}
      </div>
    </div>
  );
}

export function DiffModal(props: { spec: DiffSpec; onClose: () => void }) {
  const { spec } = props;
  const [files, setFiles] = useState<DiffFile[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    spec.load().then(setFiles, (e) => setErr(String(e)));
  }, [spec]);
  return (
    <Modal
      wide
      width={1100}
      title={spec.title}
      onClose={props.onClose}
      footer={
        <>
          <div className="sp" />
          {spec.actions?.(props.onClose)}
          <button className="primary" onClick={props.onClose}>
            Close
          </button>
        </>
      }
    >
      {spec.note && <div className="notice flush diff-note">{spec.note}</div>}
      {err && <div className="notice err flush">{err}</div>}
      {!files && !err && <p className="muted">Loading…</p>}
      {files && (
        <div className="diff-box">
          <DiffPane files={files} leftLabel={spec.leftLabel} rightLabel={spec.rightLabel} />
        </div>
      )}
    </Modal>
  );
}

/** Pair the files of two skill folders by path. */
function pairFiles(left: SkillFile[], right: SkillFile[]): DiffFile[] {
  const paths = new Set([...left.map((f) => f.path), ...right.map((f) => f.path)]);
  return [...paths].map((path) => {
    const a = left.find((f) => f.path === path);
    const b = right.find((f) => f.path === path);
    const binary = (!!a && a.content == null) || (!!b && b.content == null);
    return { path, left: a ? (a.content ?? "") : null, right: b ? (b.content ?? "") : null, binary };
  });
}

/** A machine's copy of a repo item: a skill folder or the instructions file. */
export interface CopyAt {
  item: "skill" | "instructions";
  /** Skill name, or AGENTS.md. */
  skill: string;
  machine: string;
  location: string;
}

/** What Deploy does about a copy, in words, from its matrix state. */
const MEANING: Record<string, string> = {
  outdated: "An older repo version. Deploy updates it to the repo version.",
  edited: "Edited on the machine since the last deploy. Deploy overwrites it with the repo version (the old one is backed up first), unless you take it into the repo.",
  stray: "The skill does not target this machine any more. Deploy removes this copy (backed up first).",
  missing: "Not installed there yet. Deploy installs it.",
  ok: "Matches the repo.",
};

/** Repo version (left) against a machine's copy (right), with "Take into repo" for edited copies. */
export function openCopyDiff(ctx: FleetCtx, c: CopyAt, state: string) {
  const { setup } = ctx;
  const fleetMachine = setup.fleet!.machine;
  const where = `${machineLabel(setup, c.machine)} · ${locationLabel(setup, c.location)}`;
  const load = async (): Promise<DiffFile[]> => {
    if (c.item === "instructions") {
      const repo = inventoryOf(ctx.scans[fleetMachine])?.instructions.find((i) => i.location === FLEET_AGENTS);
      const copy = inventoryOf(ctx.scans[c.machine])?.instructions.find((i) => i.location === c.location);
      return [{ path: "AGENTS.md", left: repo?.content ?? null, right: copy?.content ?? null }];
    }
    const [repo, copy] = await Promise.all([
      ctx.repo[c.skill] ? api.skillFiles(fleetMachine, FLEET, c.skill) : Promise.resolve([]),
      state === "missing" ? Promise.resolve([]) : api.skillFiles(c.machine, c.location, c.skill),
    ]);
    // A copy that is going away is compared with nothing: that is what Deploy leaves.
    return pairFiles(state === "stray" ? [] : repo, copy);
  };
  ctx.diff({
    title: (
      <>
        <span className="mono">{c.skill}</span>: repo vs {where}
      </>
    ),
    leftLabel: <>Repo{ctx.status ? <> · commit <span className="mono">{ctx.status.head}</span></> : null}</>,
    rightLabel: where,
    note: MEANING[state],
    load,
    actions:
      state === "edited"
        ? (close) => <TakeIntoRepo ctx={ctx} copy={c} onDone={close} />
        : undefined,
  });
}

/** Make a machine's copy the repo version: a local commit; Deploy then spreads it. */
export function TakeIntoRepo(props: { ctx: FleetCtx; copy: CopyAt; onDone?: () => void; small?: boolean }) {
  const { ctx, copy: c } = props;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function take() {
    setBusy(true);
    setErr(null);
    try {
      const fleetMachine = ctx.setup.fleet!.machine;
      const r =
        c.item === "instructions"
          ? await api.fleetAddInstructions({
              srcMachine: c.machine,
              srcLocation: c.location,
              expected: inventoryOf(ctx.scans[fleetMachine])?.instructions.find((i) => i.location === FLEET_AGENTS)?.sha ?? null,
            })
          : await api.fleetAdd({
              srcMachine: c.machine,
              srcLocation: c.location,
              skill: c.skill,
              // Keep the machines the repo version targets.
              targets: ctx.repo[c.skill]?.copy.frontmatter?.machines ?? [],
              expectedTree: ctx.repo[c.skill]?.copy.tree_sha ?? null,
            });
      if (r.status === "conflict") {
        setErr("The repo copy changed since the last scan. Rescan and try again.");
        return;
      }
      await Promise.all([ctx.rescan(fleetMachine), ctx.refresh()]);
      props.onDone?.();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {err && <span className="status err small ellipsis" title={err}>{err}</span>}
      <button
        className={props.small ? "small-btn" : undefined}
        disabled={busy}
        onClick={take}
        title={`Make ${machineLabel(ctx.setup, c.machine)}'s copy the repo version (a local commit). Deploy then sends it to the other machines.`}
      >
        {busy ? "Taking…" : "Take into repo instead"}
      </button>
    </>
  );
}
