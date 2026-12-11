import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { type ActionResult, type CopyRef, type FleetAction, type FleetPlan, type FleetStatus, type Setup, api } from "../api";
import { RegistryDialog } from "./Registry";
import { InstallStackDialog } from "./Stack";
import { TrackDialog, UpdatesDialog } from "./Upstream";
import { FLEET, type ScanState, type SkillRow, harnessNames, locationLabel, machineLabel, machineSlot } from "../model";

/** Fleet state and actions shared by the bar, the matrix and the drawer. */
export interface FleetCtx {
  setup: Setup;
  status: FleetStatus | null;
  statusError: string | null;
  refresh: (fetch?: boolean) => Promise<void>;
  rescan: (machine: string) => Promise<void>;
  open: (d: FleetDialog) => void;
  /** Repo copies by skill name (from the fleet machine's latest scan). */
  repo: Record<string, CopyRef>;
  scans: Record<string, ScanState>;
}

export type FleetDialog =
  | { kind: "commit"; message?: string; deployOnly?: string | null }
  | { kind: "deploy"; only: string | null }
  | { kind: "add"; from: CopyRef; row: SkillRow }
  | { kind: "registry"; source?: string; only?: string }
  | { kind: "updates" }
  | { kind: "track"; name: string }
  | { kind: "stack" };

export function FleetBar({ ctx }: { ctx: FleetCtx }) {
  const { setup, status } = ctx;
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  if (!setup.fleet) return null;

  async function git(label: string, run: () => Promise<{ ok: boolean; message: string }>) {
    setBusy(label);
    setMsg(null);
    try {
      const r = await run();
      setMsg({ ok: r.ok, text: r.message || (r.ok ? "Done" : "Failed") });
      await ctx.refresh();
      if (label === "pull") await ctx.rescan(setup.fleet!.machine);
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy(null);
    }
  }

  const changes = status?.changes.length ?? 0;
  const tracked = Object.values(ctx.repo).filter((r) => r.copy.frontmatter?.source).length;
  return (
    <div className="fleet-bar">
      <div className="repo">
        <span className="muted">Fleet repo</span>
        <b className="mono">{status?.path ?? `~/${setup.fleet.repo_rel}`}</b>
        {status && !status.error && (
          <>
            <span className="pill" title={status.head_subject}>
              {status.branch} · {status.head}
            </span>
            {changes > 0 ? (
              <span className="pill warn" title={status.changes.map((c) => `${c.code} ${c.path}`).join("\n")}>
                {changes} uncommitted
              </span>
            ) : (
              <span className="pill ok">clean</span>
            )}
            {status.behind > 0 && <span className="pill warn">{status.behind} behind</span>}
            {status.ahead > 0 && <span className="pill">{status.ahead} ahead</span>}
            {status.upstream && status.ahead === 0 && status.behind === 0 && (
              <span className="pill ok" title={`Compared with ${status.upstream}`}>
                up to date
              </span>
            )}
            {status.other_changes > 0 && (
              <span className="muted small" title="Changes outside the skills folder are never committed here">
                +{status.other_changes} outside skills/
              </span>
            )}
          </>
        )}
        {!status && !ctx.statusError && <span className="muted small">Loading…</span>}
        {(status?.error || ctx.statusError) && <span className="status err">{status?.error ?? ctx.statusError}</span>}
        {status?.fetch_error && (
          <span className="status err small ellipsis" title={status.fetch_error}>
            fetch failed
          </span>
        )}
      </div>
      <div className="sp" />
      {msg && <span className={`status ${msg.ok ? "ok" : "err"} small ellipsis bar-msg`} title={msg.text}>{msg.text}</span>}
      <button className="icon" title="Fetch and refresh" aria-label="Fetch and refresh" disabled={busy !== null} onClick={() => git("fetch", async () => (await ctx.refresh(true), { ok: true, message: "" }))}>
        ↻
      </button>
      {status && status.behind > 0 && (
        <button disabled={busy !== null} onClick={() => git("pull", api.fleetPull)}>
          {busy === "pull" ? "Pulling…" : "Pull"}
        </button>
      )}
      {status && status.ahead > 0 && (
        <button disabled={busy !== null} onClick={() => git("push", api.fleetPush)}>
          {busy === "push" ? "Pushing…" : "Push"}
        </button>
      )}
      <button disabled={busy !== null || !!status?.error} onClick={() => ctx.open({ kind: "registry" })} title="Search skills.sh and install skills into the repo">
        Install skills…
      </button>
      <button
        disabled={busy !== null || !!status?.error || tracked === 0}
        onClick={() => ctx.open({ kind: "updates" })}
        title={tracked ? `Check the sources of ${tracked} tracked skill${tracked === 1 ? "" : "s"} for new versions` : "No repo skill records where it came from. Use Track upstream… in a skill's details."}
      >
        Check for updates…
      </button>
      <button disabled={!changes || busy !== null} onClick={() => ctx.open({ kind: "commit" })}>
        Commit…
      </button>
      <button className="primary" disabled={busy !== null} onClick={() => ctx.open({ kind: "deploy", only: null })}>
        Deploy…
      </button>
    </div>
  );
}

export function Modal(props: {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  closeDisabled?: boolean;
  wide?: boolean;
  /** Width in px, capped at the window. */
  width?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // What had focus before the dialog opened, read on the first render (before a
  // field inside it autofocuses), to hand focus back on close.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  // Only the topmost dialog (last in the page) answers Escape and holds focus.
  const isTop = () => {
    const all = document.querySelectorAll(".modal");
    return all[all.length - 1] === box.current;
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isTop()) {
        e.stopPropagation();
        if (!props.closeDisabled) props.onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [props.onClose, props.closeDisabled]);
  // Keep keyboard focus inside the dialog, so nothing behind it can be used
  // while it is open (a batch still running could otherwise be unmounted).
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    if (isTop() && !el.contains(document.activeElement)) el.focus();
    const onFocus = (e: FocusEvent) => {
      if (isTop() && !el.contains(e.target as Node)) el.focus();
    };
    document.addEventListener("focusin", onFocus);
    return () => {
      document.removeEventListener("focusin", onFocus);
      // Once closed, hand focus back, unless the next dialog has already taken it.
      const now = document.activeElement;
      if (!el.isConnected && opener?.isConnected && (!now || now === document.body)) opener.focus();
    };
  }, []);
  return (
    <div className="modal-scrim" onMouseDown={(e) => !props.closeDisabled && e.target === e.currentTarget && props.onClose()}>
      <div
        className={props.wide ? "modal wide" : "modal"}
        style={props.width ? { width: `min(${props.width}px, 100%)` } : undefined}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={box}
        tabIndex={-1}
      >
        <div className="modal-head">
          <h3 id={titleId}>{props.title}</h3>
          <button className="icon" disabled={props.closeDisabled} onClick={props.onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.footer && <div className="modal-foot">{props.footer}</div>}
      </div>
    </div>
  );
}

export function FleetDialogHost({ ctx, dialog, onClose }: { ctx: FleetCtx; dialog: FleetDialog | null; onClose: () => void }) {
  if (!dialog) return null;
  if (dialog.kind === "commit") return <CommitDialog key="commit" ctx={ctx} {...dialog} onClose={onClose} />;
  if (dialog.kind === "deploy") return <DeployDialog key={`deploy-${dialog.only}`} ctx={ctx} only={dialog.only} onClose={onClose} />;
  if (dialog.kind === "stack") return <InstallStackDialog setup={ctx.setup} scans={ctx.scans} fleet={ctx} onClose={onClose} />;
  if (dialog.kind === "registry") return <RegistryDialog ctx={ctx} source={dialog.source} only={dialog.only} onClose={onClose} />;
  if (dialog.kind === "updates") return <UpdatesDialog ctx={ctx} onClose={onClose} />;
  if (dialog.kind === "track") return <TrackDialog key={dialog.name} ctx={ctx} name={dialog.name} onClose={onClose} />;
  return <AddDialog ctx={ctx} from={dialog.from} row={dialog.row} onClose={onClose} />;
}

/* ---------------- commit ---------------- */

function CommitDialog(props: { ctx: FleetCtx; message?: string; deployOnly?: string | null; onClose: () => void }) {
  const { ctx } = props;
  const st = ctx.status;
  const [diff, setDiff] = useState<string | null>(null);
  const [message, setMessage] = useState(props.message ?? defaultMessage(st));
  const [push, setPush] = useState(!!st?.upstream);
  const [deploy, setDeploy] = useState(props.deployOnly !== undefined);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api
      .fleetDiff()
      .then((r) => (r.ok ? setDiff(r.message) : setErr(r.message)))
      .catch((e) => setErr(String(e)));
  }, []);

  async function commit() {
    setBusy(true);
    setErr(null);
    try {
      const r = await api.fleetCommit(message, push);
      await ctx.refresh();
      if (!r.ok) {
        setErr(r.message);
        return;
      }
      if (deploy) ctx.open({ kind: "deploy", only: props.deployOnly ?? null });
      else props.onClose();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  }

  const changes = st?.changes ?? [];
  return (
    <Modal
      wide
      title={<>Commit to <span className="mono">{st?.path}</span></>}
      onClose={props.onClose}
      footer={
        <>
          <label className="check">
            <input type="checkbox" checked={push} disabled={!st?.upstream} onChange={(e) => setPush(e.target.checked)} />
            Push to {st?.upstream ?? "upstream (none set)"}
          </label>
          <label className="check">
            <input type="checkbox" checked={deploy} onChange={(e) => setDeploy(e.target.checked)} />
            Deploy {props.deployOnly ? props.deployOnly : "to machines"} next
          </label>
          <div className="sp" />
          {err && <span className="status err small ellipsis" title={err}>{err}</span>}
          <button onClick={props.onClose}>Cancel</button>
          <button className="primary" disabled={busy || !message.trim() || changes.length === 0} onClick={commit}>
            {busy ? "Committing…" : push ? "Commit & push" : "Commit"}
          </button>
        </>
      }
    >
      <input className="text-input" value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Commit message" autoFocus />
      <div className="change-list">
        {changes.length === 0 && <span className="muted">Nothing to commit under skills/.</span>}
        {changes.map((c) => (
          <div key={c.path} className="change">
            <span className={`chg c-${c.code.trim()[0] ?? "M"}`}>{c.code.trim() === "??" ? "A" : c.code.trim()}</span>
            <span className="mono ellipsis">{c.path}</span>
          </div>
        ))}
        {(st?.other_changes ?? 0) > 0 && (
          <div className="muted small">{st!.other_changes} change(s) outside skills/ stay uncommitted.</div>
        )}
      </div>
      {diff === null && !err ? <p className="muted">Loading diff…</p> : diff !== null && <DiffText text={diff} />}
    </Modal>
  );
}

/** Skill name from a status path like "skills/<name>/SKILL.md" (renames: "a -> b"). */
const skillOfPath = (p: string) => p.split(" -> ").pop()!.split("/")[1] ?? "";

function defaultMessage(st: FleetStatus | null) {
  if (!st) return "";
  const names = [...new Set(st.changes.map((c) => skillOfPath(c.path)))].filter(Boolean);
  return names.length ? `Update ${names.slice(0, 4).join(", ")}${names.length > 4 ? "…" : ""}` : "";
}

export function DiffText({ text }: { text: string }) {
  const lines = text.split("\n");
  return (
    <pre className="diff-text">
      {lines.map((l, i) => {
        const cls = l.startsWith("diff --git")
          ? "f"
          : l.startsWith("@@")
            ? "h"
            : l.startsWith("+++") || l.startsWith("---") || l.startsWith("index ") || l.startsWith("new file") || l.startsWith("deleted file")
              ? "m"
              : l.startsWith("+")
                ? "a"
                : l.startsWith("-")
                  ? "d"
                  : "";
        return (
          <div key={i} className={cls}>
            {l || " "}
          </div>
        );
      })}
    </pre>
  );
}

/* ---------------- deploy ---------------- */

function DeployDialog(props: { ctx: FleetCtx; only: string | null; onClose: () => void }) {
  const { ctx, only } = props;
  const { setup } = ctx;
  const [plan, setPlan] = useState<FleetPlan | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<ActionResult[] | null>(null);

  useEffect(() => {
    api
      .fleetPlan(only)
      .then(setPlan)
      .catch((e) => setErr(String(e)));
  }, [only]);

  async function apply() {
    if (!plan) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api.fleetApply(plan.actions);
      setResults(r);
      const machines = [...new Set(plan.actions.map((a) => a.machine))];
      await Promise.all(machines.map((m) => ctx.rescan(m)));
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  }

  const actions = plan?.actions ?? [];
  const byMachine = new Map<string, FleetAction[]>();
  for (const a of actions) {
    if (!byMachine.has(a.machine)) byMachine.set(a.machine, []);
    byMachine.get(a.machine)!.push(a);
  }
  const removes = actions.filter((a) => a.kind === "remove").length;
  const uncommitted = ctx.status?.changes.length ?? 0;
  const failed = results?.filter((r) => !r.ok).length ?? 0;

  return (
    <Modal
      wide
      title={only ? <>Deploy <span className="mono">{only}</span></> : "Deploy the repo to machines"}
      onClose={props.onClose}
      footer={
        results ? (
          <>
            <span className={`status ${failed ? "err" : "ok"}`}>
              {failed ? `${failed} of ${results.length} failed` : `All ${results.length} changes applied`}
            </span>
            <div className="sp" />
            <button className="primary" onClick={props.onClose}>
              Close
            </button>
          </>
        ) : (
          <>
            {err && <span className="status err small ellipsis" title={err}>{err}</span>}
            <div className="sp" />
            <button onClick={props.onClose}>Cancel</button>
            <button className={removes ? "danger" : "primary"} disabled={busy || actions.length === 0} onClick={apply}>
              {busy ? "Applying…" : `Apply ${actions.length} change${actions.length === 1 ? "" : "s"}`}
            </button>
          </>
        )
      }
    >
      {!plan && !err && <p className="muted">Scanning every machine to build the plan…</p>}
      {uncommitted > 0 && !results && (
        <div className="notice warn flush">
          The repo has {uncommitted} uncommitted change{uncommitted === 1 ? "" : "s"}. Deploy copies the folder as it is on
          disk, including those.
        </div>
      )}
      {plan?.warnings.map((w) => (
        <div key={w} className="notice warn flush">
          {w}
        </div>
      ))}
      {plan && actions.length === 0 && <p className="muted">Every machine already matches the repo. Nothing to do.</p>}
      {plan && actions.length > 0 && (
        <p className="muted small">
          Writes back up the previous version to <code>~/.local/state/harness-manager/backups/</code>.
          {removes > 0 && <> {removes} cop{removes === 1 ? "y is" : "ies are"} on machines the skill does not target and will be removed.</>}
        </p>
      )}
      {[...byMachine.entries()].map(([m, list]) => (
        <section key={m} className={`plan-machine ${machineSlot(setup, m)}`}>
          <div className="plan-machine-head">{machineLabel(setup, m)}</div>
          {list.map((a) => {
            const key = `${a.kind}:${a.skill}:${a.location}`;
            const res = results?.find((r) => r.action.machine === m && r.action.skill === a.skill && r.action.location === a.location && r.action.kind === a.kind);
            const loc = setup.locations.find((l) => l.id === a.location);
            const verb = a.kind === "remove" ? "remove" : a.expected ? "update" : "install";
            return (
              <div key={key} className="plan-row">
                <span className={`verb v-${verb}`}>{verb}</span>
                <span className="plan-skill">{a.skill}</span>
                <span className="mono muted ellipsis" title={loc ? `Read by ${harnessNames(setup, loc)}` : undefined}>
                  {locationLabel(setup, a.location)}
                </span>
                {res && <span className={`status small ${res.ok ? "ok" : "err"}`} title={res.message}>{res.ok ? "done" : res.message}</span>}
              </div>
            );
          })}
        </section>
      ))}
    </Modal>
  );
}

/* ---------------- add to fleet ---------------- */

/** null = every machine. */
export function TargetPicker(props: { setup: Setup; value: string[] | null; onChange: (v: string[] | null) => void }) {
  const { setup, value } = props;
  return (
    <div className="target-picker">
      <label className="check">
        <input type="radio" checked={value === null} onChange={() => props.onChange(null)} />
        All machines
      </label>
      <label className="check">
        <input type="radio" checked={value !== null} onChange={() => props.onChange(value ?? [])} />
        Only
      </label>
      {setup.machines.map((m) => {
        const on = value?.some((t) => t.toLowerCase() === m.id.toLowerCase() || t.toLowerCase() === m.label.toLowerCase()) ?? false;
        return (
          <label key={m.id} className={`check machine-check ${machineSlot(setup, m.id)}${value === null ? " dim" : ""}`}>
            <input
              type="checkbox"
              checked={value === null || on}
              disabled={value === null}
              onChange={(e) => {
                const rest = (value ?? []).filter((t) => t.toLowerCase() !== m.id.toLowerCase() && t.toLowerCase() !== m.label.toLowerCase());
                props.onChange(e.target.checked ? [...rest, m.id] : rest);
              }}
            />
            {m.label}
          </label>
        );
      })}
    </div>
  );
}

function AddDialog(props: { ctx: FleetCtx; from: CopyRef; row: SkillRow; onClose: () => void }) {
  const { ctx, from, row } = props;
  const { setup } = ctx;
  const fm = from.copy.frontmatter?.machines;
  const [targets, setTargets] = useState<string[] | null>(fm && fm.length ? fm : null);
  const [message, setMessage] = useState(`Add ${row.name}`);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const differing = row.copies.filter((c) => c.copy.location !== FLEET && c.copy.tree_sha !== from.copy.tree_sha);
  const empty = targets !== null && targets.length === 0;

  async function run(commit: boolean) {
    setBusy(commit ? "commit" : "add");
    setErr(null);
    try {
      const r = await api.fleetAdd({
        srcMachine: from.machine,
        srcLocation: from.copy.location,
        skill: row.name,
        targets: targets ?? [],
        expectedTree: row.repo?.copy.tree_sha ?? null,
      });
      if (r.status === "conflict") {
        setErr("The repo copy changed since the last scan. Rescan and try again.");
        return;
      }
      await ctx.rescan(setup.fleet!.machine);
      await ctx.refresh();
      if (!commit) {
        props.onClose();
        return;
      }
      const c = await api.fleetCommit(message, !!ctx.status?.upstream);
      await ctx.refresh();
      if (!c.ok) {
        setErr(`Added to the repo, but the commit failed: ${c.message}`);
        return;
      }
      ctx.open({ kind: "deploy", only: row.name });
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Modal
      title={<>Add <span className="mono">{row.name}</span> to the fleet</>}
      onClose={props.onClose}
      footer={
        <>
          {err && <span className="status err small ellipsis" title={err}>{err}</span>}
          <div className="sp" />
          <button disabled={busy !== null || empty} onClick={() => run(false)}>
            {busy === "add" ? "Adding…" : "Add to repo only"}
          </button>
          <button className="primary" disabled={busy !== null || empty || !message.trim()} onClick={() => run(true)}>
            {busy === "commit" ? "Working…" : "Commit & deploy…"}
          </button>
        </>
      }
    >
      <p className="muted small">
        Copies the folder from{" "}
        <b>
          {machineLabel(setup, from.machine)} · {locationLabel(setup, from.copy.location)}
        </b>{" "}
        into <span className="mono">{ctx.status?.skills_path ?? "the repo"}</span> and writes the targets into its frontmatter as{" "}
        <code>metadata.machines</code>.
      </p>
      {differing.length > 0 && (
        <div className="notice warn flush">
          {differing.length} other cop{differing.length === 1 ? "y differs" : "ies differ"} from this one (
          {differing.map((c) => machineLabel(setup, c.machine)).join(", ")}). This copy becomes the repo version, and deploying
          overwrites the others.
        </div>
      )}
      <div className="field-label">Install on</div>
      <TargetPicker setup={setup} value={targets} onChange={setTargets} />
      <div className="field-label">Commit message</div>
      <input className="text-input" value={message} onChange={(e) => setMessage(e.target.value)} />
      <p className="muted small">Commit & deploy commits, pushes if there is an upstream, then shows the deploy plan for you to confirm.</p>
    </Modal>
  );
}
