import { useEffect, useState } from "react";
import { type InstructionFile, type Location, type Setup, api, relTime } from "../api";
import { FLEET_AGENTS, type ScanState, copyKey, harnessInstalled, harnessNames, inventoryOf, machineLabel } from "../model";
import { CodeEditor, DiffView } from "./Code";
import { type FleetCtx, Modal } from "./Fleet";
import { Markdown } from "./Markdown";
import { openCopyDiff } from "./Diff";
import { type CreatedInstruction, NewInstructionsDialog } from "./NewInstructions";
import { SyncInstructionsDialog, type Target, syncTargets } from "./SyncInstructions";

interface Ref {
  machine: string;
  file: InstructionFile;
}
const refKey = (r: Ref) => copyKey(r.machine, r.file.location);
/** Who uses a file: its harnesses, or "fleet repo" for the repo's own copy. */
const readers = (setup: Setup, loc: Location) => (loc.consumers.length ? harnessNames(setup, loc) : "fleet repo");

type Mode = "all" | "source";
const MODE_KEY = "hm.instructions.mode";

/** The saved choice, if any. Storage can be missing or blocked, so every access is guarded. */
function savedMode(): Mode | null {
  try {
    const v = localStorage.getItem(MODE_KEY);
    return v === "all" || v === "source" ? v : null;
  } catch {
    return null;
  }
}

/** How a deployed copy relates to the repo file. */
type CopyStatus = "synced" | "behind" | "edited" | "missing";

/**
 * Same rules as the fleet deploy: a copy that still equals what was last deployed is just behind the
 * repo; anything else that differs (or has no deploy record) was edited and is never overwritten silently.
 */
function copyStatus(t: Target, repoSha: string): CopyStatus {
  if (!t.existing) return "missing";
  if (t.existing.sha === repoSha) return "synced";
  return t.existing.deployed === t.existing.sha ? "behind" : "edited";
}

const STATUS_TEXT: Record<CopyStatus, [string, string]> = {
  synced: ["in sync", "tag ok"],
  behind: ["behind repo", "tag err"],
  edited: ["edited, overwritten on Deploy", "tag warn"],
  missing: ["not deployed", "tag"],
};

/** Only the places the fleet deploy writes to: the install file of each harness installed on the machine. */
function isDeployTarget(setup: Setup, scans: Record<string, ScanState>, t: Target): boolean {
  const inv = inventoryOf(scans[t.machine]);
  return (
    !!inv && setup.harnesses.some((h) => h.instructions_install === t.location.id && harnessInstalled(inv, h))
  );
}

export interface DeployedCopy {
  target: Target;
  status: CopyStatus;
}

/** Deploy targets of the repo's AGENTS.md and how each relates to it; empty without one. */
export function instructionCopies(setup: Setup, scans: Record<string, ScanState>): DeployedCopy[] {
  if (!setup.fleet) return [];
  const source = inventoryOf(scans[setup.fleet.machine])?.instructions.find((f) => f.location === FLEET_AGENTS);
  if (!source) return [];
  return syncTargets(setup, scans, setup.fleet.machine, source)
    .filter((t) => isDeployTarget(setup, scans, t))
    .map((target) => ({ target, status: copyStatus(target, source.sha) }));
}

export function InstructionsView(props: {
  setup: Setup;
  scans: Record<string, ScanState>;
  fleet: FleetCtx;
  onRescan: (m: string) => Promise<void>;
}) {
  const { setup, scans } = props;
  const all: Ref[] = setup.machines.flatMap((m) =>
    (inventoryOf(scans[m.id])?.instructions ?? []).map((file) => ({ machine: m.id, file })),
  );
  const hasFleet = !!setup.fleet;
  // One setting for the whole page. With no fleet repo there is no source, so it is always "all".
  const [savedChoice, setSavedChoice] = useState<Mode | null>(savedMode);
  const sourceRef = hasFleet
    ? all.find((r) => r.machine === setup.fleet!.machine && r.file.location === FLEET_AGENTS)
    : undefined;
  // With a source in the repo, it is the only file edited here; Deploy spreads it.
  const mode: Mode = hasFleet ? (sourceRef ? "source" : (savedChoice ?? "source")) : "all";
  const pickMode = (m: Mode) => {
    setSavedChoice(m);
    try {
      localStorage.setItem(MODE_KEY, m);
    } catch {
      /* not remembered, still applied */
    }
  };
  const source = sourceRef;
  const sourceScanned = hasFleet && !!inventoryOf(scans[setup.fleet!.machine]);
  const copies: DeployedCopy[] = instructionCopies(setup, scans);
  const visible = mode === "source" ? (source ? [source] : []) : all;

  const [query, setQuery] = useState("");
  const [selKey, setSelKey] = useState<string | null>(null);
  const sel = visible.find((r) => refKey(r) === selKey) ?? visible[0];
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedInstruction[]>([]);
  const [openInEdit, setOpenInEdit] = useState<CreatedInstruction | null>(null);
  const justCreated = !!sel && openInEdit?.key === refKey(sel) && openInEdit.sha === sel.file.sha;
  // Keyed rather than held as a Ref, so dialogs follow rescans of the source.
  const [syncKey, setSyncKey] = useState<string | null>(null);
  const syncing = all.find((r) => refKey(r) === syncKey);
  const [deleteKey, setDeleteKey] = useState<string | null>(null);
  const deleting = all.find((r) => refKey(r) === deleteKey);

  return (
    <div className="split">
      <nav className="list">
        <h1>Instructions</h1>
        {!source && (
        <div className="segmented mode-toggle" role="radiogroup" aria-label="Which instruction files to show">
          <button role="radio" aria-checked={mode === "all"} className={mode === "all" ? "seg active" : "seg"}
            onClick={() => pickMode("all")}>
            All files · {all.length}
          </button>
          <button role="radio" aria-checked={mode === "source"} className={mode === "source" ? "seg active" : "seg"}
            disabled={!hasFleet}
            title={hasFleet ? "Only the fleet repo's AGENTS.md, with the state of every deployed copy" : "Needs a fleet repo in the config"}
            onClick={() => pickMode("source")}>
            Source of truth
          </button>
        </div>
        )}
        <input type="search" className="search" aria-label="Find an instruction file" placeholder="Find a file or machine"
          value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="instruction-list-actions">
          <button className="instruction-new" aria-haspopup="dialog" onClick={(event) => {
            event.currentTarget.focus();
            setCreating(true);
          }}>
            <span aria-hidden="true">+</span> New file…
          </button>
        </div>
        {mode === "source" && (
          <section>
            <div className="section-label">Fleet repo</div>
            {source ? (
              <>
                {visible.map((r) => (
                  <button key={refKey(r)} className="list-item active">
                    <div className="mono">
                      agents/AGENTS.md<span className="tag ok">source</span>
                    </div>
                    <div className="muted small">
                      ~{Math.round(r.file.size / 4).toLocaleString()} tokens · on {machineLabel(setup, r.machine)}
                      {r.file.lints.length > 0 && <span className="tag err">{r.file.lints.length}</span>}
                    </div>
                  </button>
                ))}
                <p className="muted small list-empty">
                  {all.length - 1} other file{all.length - 1 === 1 ? "" : "s"} hidden. Their state is shown beside the file.
                </p>
              </>
            ) : (
              <p className="muted small list-empty">{sourceScanned ? "No AGENTS.md in the fleet repo yet" : "Not scanned"}</p>
            )}
          </section>
        )}
        {mode === "all" && setup.machines.map((m) => {
          const files = all.filter((r) => {
            const location = setup.locations.find((l) => l.id === r.file.location);
            return r.machine === m.id && [m.label, location?.label, location && harnessNames(setup, location)]
              .join(" ").toLowerCase().includes(query.trim().toLowerCase());
          });
          const inv = inventoryOf(scans[m.id]);
          return (
            <section key={m.id}>
              <div className="section-label">{m.label}</div>
              {files.length === 0 && (
                <p className="muted small list-empty">{query ? "No matches" : inv ? "No global instruction files" : "Not scanned"}</p>
              )}
              {files.map((r) => {
                const loc = setup.locations.find((l) => l.id === r.file.location)!;
                return (
                  <button
                    key={refKey(r)}
                    className={sel && refKey(sel) === refKey(r) ? "list-item active" : "list-item"}
                    onClick={() => {
                      setSelKey(refKey(r));
                      setOpenInEdit(null);
                    }}
                  >
                    <div className="mono">
                      {loc.label}
                      {created.some((f) => f.key === refKey(r) && f.sha === r.file.sha) && <span className="tag">new</span>}
                    </div>
                    <div className="muted small">
                      ~{Math.round(r.file.size / 4).toLocaleString()} tokens · {readers(setup, loc)}
                      {r.file.lints.length > 0 && <span className="tag err">{r.file.lints.length}</span>}
                    </div>
                  </button>
                );
              })}
            </section>
          );
        })}
      </nav>
      {sel ? (
        <InstructionDetail
          key={refKey(sel) + sel.file.sha}
          cur={sel}
          all={all}
          copies={mode === "source" && sel === source ? copies : null}
          createdCount={justCreated ? created.length : 0}
          onSync={() => setSyncKey(refKey(sel))}
          onDelete={() => setDeleteKey(refKey(sel))}
          {...props}
        />
      ) : (
        <div className="empty">
          {mode === "source" ? (
            <SourceEmpty setup={setup} all={all} scanned={sourceScanned} onRescan={props.onRescan} onShowAll={() => pickMode("all")} />
          ) : (
            "No instruction files found."
          )}
        </div>
      )}
      {creating && (
        <NewInstructionsDialog
          setup={setup}
          scans={scans}
          initialMachine={sel?.machine}
          onRescan={props.onRescan}
          onClose={(files) => {
            setCreating(false);
            if (!files.length) return;
            setCreated(files);
            setSelKey(files[0].key);
            setOpenInEdit(files[0]);
          }}
        />
      )}
      {syncing && (
        <SyncInstructionsDialog
          setup={setup}
          scans={scans}
          machine={syncing.machine}
          source={syncing.file}
          onRescan={props.onRescan}
          onClose={() => setSyncKey(null)}
        />
      )}
      {deleting && (
        <DeleteInstructionDialog
          setup={setup}
          machine={deleting.machine}
          source={deleting.file}
          onRescan={props.onRescan}
          onClose={() => setDeleteKey(null)}
        />
      )}
    </div>
  );
}

function InstructionDetail(props: {
  setup: Setup;
  cur: Ref;
  all: Ref[];
  /** Deployed copies of the source file; set only while viewing the source in "Source of truth" mode. */
  copies: DeployedCopy[] | null;
  fleet: FleetCtx;
  createdCount: number;
  onRescan: (m: string) => Promise<void>;
  /** Open the sync dialog for this file (its saved version). */
  onSync: () => void;
  /** Open the delete confirmation dialog for this file. */
  onDelete: () => void;
}) {
  const { setup, cur, all, copies } = props;
  const [tab, setTab] = useState<"preview" | "edit" | "compare">(props.createdCount ? "edit" : "preview");
  const [draft, setDraft] = useState(cur.file.content);
  const [rev, setRev] = useState(0);
  const [status, setStatus] = useState<{ kind: "ok" | "err" | "busy"; text: string } | null>(null);
  const others = all.filter((r) => r !== cur);
  const [otherKey, setOtherKey] = useState(others[0] ? refKey(others[0]) : "");
  const other = others.find((o) => refKey(o) === otherKey);
  const loc = setup.locations.find((l) => l.id === cur.file.location)!;
  const dirty = draft !== cur.file.content;

  // A rescan can mount the first file before the creation dialog closes.
  useEffect(() => {
    if (props.createdCount) setTab("edit");
  }, [props.createdCount]);

  /** Returns true once the edit is saved and the machine rescanned. */
  async function save() {
    setStatus({ kind: "busy", text: "Saving…" });
    try {
      const r = await api.writeInstructions(cur.machine, cur.file.location, draft, cur.file.sha);
      if (r.status === "conflict") {
        setStatus({ kind: "err", text: "File changed on the machine since the last scan. Rescan, then redo your edit." });
        return false;
      }
      setStatus({
        kind: "ok",
        text: cur.file.location === FLEET_AGENTS ? "Saved and committed. Deploy to send it to the machines." : `Saved. Backup: ${r.backup ?? "none"}`,
      });
      await props.onRescan(cur.machine);
      return true;
    } catch (e) {
      setStatus({ kind: "err", text: String(e) });
      return false;
    }
  }

  return (
    <section className="doc">
      <div className="drawer-head">
        <div className="min0">
          <h2>{loc.label}</h2>
          <div className="muted small" style={{ marginTop: 4 }}>
            {machineLabel(setup, cur.machine)} · {loc.consumers.length ? `read by ${harnessNames(setup, loc)}` : "fleet repo, deployed to every machine"} · {(cur.file.size / 1024).toFixed(1)} KB · ~
            {Math.round(cur.file.size / 4).toLocaleString()} tokens · changed {relTime(cur.file.mtime)}
          </div>
        </div>
        <div className="drawer-actions" style={{ gap: 6 }}>
          {!setup.fleet && (
          <button
            style={{ flex: "none", whiteSpace: "nowrap" }}
            onClick={props.onSync}
            title={dirty ? "Syncs the saved version; your unsaved edit is not included" : "Copy this file to other machines"}
          >
            ⇄ Sync to…
          </button>
          )}
          <button
            className="icon danger-icon"
            onClick={props.onDelete}
            title="Delete this instruction file…"
            aria-label="Delete instruction file"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M2.5 4h11M6.5 4V2.5h3V4M4 4l.6 9h6.8L12 4M6.8 6.5v4M9.2 6.5v4" />
            </svg>
          </button>
        </div>
      </div>
      {cur.file.lints.length > 0 && (
        <ul className="notice err lints">
          {cur.file.lints.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      )}
      {copies && (
        <DeployedCopies
          setup={setup}
          copies={copies}
          ctx={props.fleet}
        />
      )}
      <div className="tabs">
        {(["preview", "edit", "compare"] as const).map((t) => (
          <button key={t} className={tab === t ? "tab active" : "tab"} onClick={() => setTab(t)}>
            {t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
      <div className="tab-body">
        {tab === "preview" && (
          <div className="pad-doc">
            <Markdown source={cur.file.content} />
          </div>
        )}
        {tab === "edit" && (
          <div className="fill">
            <div className="toolbar">
              <button className="primary" disabled={!dirty || status?.kind === "busy"} onClick={save}>
                Save
              </button>
              {!setup.fleet && (
                <button
                  disabled={!dirty || status?.kind === "busy"}
                  onClick={async () => {
                    if (await save()) props.onSync();
                  }}
                >
                  Save &amp; sync…
                </button>
              )}
              <button
                disabled={!dirty}
                onClick={() => {
                  setDraft(cur.file.content);
                  setRev((r) => r + 1);
                }}
              >
                Revert
              </button>
              {status ? <span className={`status ${status.kind}`}>{status.text}</span> : props.createdCount > 0 && (
                <span className="status ok" role="status">
                  {props.createdCount === 1 ? "File created." : `Created ${props.createdCount} files. Pick the other new files in the list to edit them.`}
                </span>
              )}
            </div>
            <CodeEditor key={rev} initial={draft} onChange={setDraft} autoFocus={props.createdCount > 0} />
          </div>
        )}
        {tab === "compare" &&
          (others.length === 0 ? (
            <p className="muted pad">No other instruction files to compare with.</p>
          ) : (
            <div className="fill">
              <div className="toolbar">
                <span className="muted">Compare with</span>
                <select value={otherKey} onChange={(e) => setOtherKey(e.target.value)}>
                  {others.map((o) => (
                    <option key={refKey(o)} value={refKey(o)}>
                      {machineLabel(setup, o.machine)} · {setup.locations.find((l) => l.id === o.file.location)?.label}
                    </option>
                  ))}
                </select>
              </div>
              {other &&
                (other.file.sha === cur.file.sha ? (
                  <p className="muted pad">Identical.</p>
                ) : (
                  <DiffView left={cur.file.content} right={other.file.content} />
                ))}
            </div>
          ))}
      </div>
    </section>
  );
}

function DeleteInstructionDialog(props: {
  setup: Setup;
  machine: string;
  source: InstructionFile;
  onRescan: (m: string) => Promise<void>;
  onClose: () => void;
}) {
  const { setup, machine, source } = props;
  const loc = setup.locations.find((l) => l.id === source.location)!;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.removeInstructions(machine, source.location, source.sha);
      if (r.status === "conflict") {
        setError("File changed on the machine since the last scan. Rescan and try again.");
        setBusy(false);
        return;
      }
      await props.onRescan(machine);
      props.onClose();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }

  return (
    <Modal
      width={480}
      title={<>Delete {loc.label}?</>}
      onClose={props.onClose}
      footer={
        <>
          <div className="sp" />
          <button disabled={busy} onClick={props.onClose}>
            Cancel
          </button>
          <button className="danger" disabled={busy} onClick={run}>
            {busy ? "Deleting…" : "Delete file"}
          </button>
        </>
      }
    >
      <p className="muted small">
        Delete <code className="mono">{loc.label}</code> on <b>{machineLabel(setup, machine)}</b> ({loc.consumers.length ? `read by ${harnessNames(setup, loc)}` : "the fleet repo copy"}). The file is backed up to <code>~/.local/state/harness-manager/backups/</code> on{" "}
        {machineLabel(setup, machine)} first.
      </p>
      {error && <div className="notice err flush">{error}</div>}
    </Modal>
  );
}

/** Where Deploy sends the repo's AGENTS.md; each row opens the repo-vs-copy diff. */
function DeployedCopies(props: { setup: Setup; copies: DeployedCopy[]; ctx: FleetCtx }) {
  const { setup, copies } = props;
  const count = (s: CopyStatus) => copies.filter((c) => c.status === s).length;
  const toDeploy = count("behind") + count("missing");
  const edited = count("edited");
  const summary =
    copies.length === 0
      ? "No other machine has a place for this file."
      : toDeploy + edited === 0
        ? `All ${copies.length} copies match the repo.`
        : [
            toDeploy ? `${toDeploy} to deploy` : "",
            edited ? `${edited} edited on the machine, overwritten on Deploy unless you take it into the repo` : "",
          ]
            .filter(Boolean)
            .join(" · ");
  return (
    <div className="deployed">
      <div className="deployed-head">
        <span className="section-label">Deployed copies</span>
        <span className={toDeploy + edited ? "small" : "muted small"}>{summary}</span>
      </div>
      {copies.map(({ target, status }) => {
        const [text, cls] = STATUS_TEXT[status];
        return (
          <button
            key={target.key}
            className="deployed-row clickable"
            title="Show the repo version against this copy"
            onClick={() =>
              openCopyDiff(
                props.ctx,
                { item: "instructions", skill: "AGENTS.md", machine: target.machine, location: target.location.id },
                status === "behind" ? "outdated" : status === "synced" ? "ok" : status,
              )
            }
          >
            <span>{machineLabel(setup, target.machine)}</span>
            <span className="mono muted ellipsis">{target.location.label}</span>
            <span className={cls}>{text}</span>
            <span className="link">{status === "synced" ? "" : "Diff"}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Source of truth mode while the repo has no AGENTS.md: offer to promote an existing file. */
function SourceEmpty(props: {
  setup: Setup;
  all: Ref[];
  scanned: boolean;
  onRescan: (m: string) => Promise<void>;
  onShowAll: () => void;
}) {
  const { setup, all } = props;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!props.scanned) return <>The fleet machine has not been scanned yet.</>;
  async function adopt(r: Ref) {
    setBusy(refKey(r));
    setError(null);
    try {
      const out = await api.fleetAddInstructions({ srcMachine: r.machine, srcLocation: r.file.location, expected: null });
      if (out.status === "conflict") setError("The repo gained an AGENTS.md meanwhile. Rescan and look again.");
      await props.onRescan(setup.fleet!.machine);
    } catch (e) {
      setError(String(e));
    }
    setBusy(null);
  }
  return (
    <div className="source-empty">
      <p>The fleet repo has no AGENTS.md yet. Make one of these the source of truth:</p>
      {all.map((r) => (
        <div key={refKey(r)} className="deployed-row">
          <span>{machineLabel(setup, r.machine)}</span>
          <span className="mono muted ellipsis">{setup.locations.find((l) => l.id === r.file.location)?.label}</span>
          <span />
          <button disabled={busy !== null} onClick={() => adopt(r)}>
            {busy === refKey(r) ? "Copying…" : "Use this"}
          </button>
        </div>
      ))}
      {error && <div className="notice err flush">{error}</div>}
      <button className="link" onClick={props.onShowAll}>
        Show all files instead
      </button>
    </div>
  );
}
