import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { type ActionResult, type CopyRef, type EditedCopy, type FleetAction, type FleetPlan, type FleetStatus, type Setup, api } from "../api";
import { RegistryDialog } from "./Registry";
import { InstallStackDialog } from "./Stack";
import { TrackDialog, UpdatesDialog } from "./Upstream";
import { FLEET, FLEET_AGENTS, type ScanState, type SkillRow, harnessNames, inventoryOf, locationLabel, machineLabel, machineSlot } from "../model";
import { lineDiff } from "../lineDiff";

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
  | { kind: "deploy"; only: string | null; adopt?: { machine: string; location: string } }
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
              <span className="muted small" title="Changes outside the skills and agents folders are never committed here">
                +{status.other_changes} outside {setup.fleet.skills_sub}/ and {setup.fleet.agents_sub}/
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
  if (dialog.kind === "deploy") return <DeployDialog key={`deploy-${dialog.only}`} ctx={ctx} only={dialog.only} adopt={dialog.adopt} onClose={onClose} />;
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
        {changes.length === 0 && <span className="muted">Nothing to commit under {ctx.setup.fleet?.skills_sub ?? "skills"}/ or {ctx.setup.fleet?.agents_sub ?? "agents"}/.</span>}
        {changes.map((c) => (
          <div key={c.path} className="change">
            <span className={`chg c-${c.code.trim()[0] ?? "M"}`}>{c.code.trim() === "??" ? "A" : c.code.trim()}</span>
            <span className="mono ellipsis">{c.path}</span>
          </div>
        ))}
        {(st?.other_changes ?? 0) > 0 && (
          <div className="muted small">
            {st!.other_changes} change(s) outside {ctx.setup.fleet?.skills_sub ?? "skills"}/ and {ctx.setup.fleet?.agents_sub ?? "agents"}/ stay uncommitted.
          </div>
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

/** What to do with a copy edited on its machine. Keep is the default: deploy never overwrites edits on its own. */
type Choice = "keep" | "adopt" | "overwrite";
type CopyAt = { skill: string; machine: string; location: string };
const keyOf = (x: CopyAt) => `${x.machine}\u0000${x.location}\u0000${x.skill}`;
const overwriteOf = (e: EditedCopy): FleetAction => ({
  kind: "install",
  item: e.item,
  skill: e.skill,
  machine: e.machine,
  location: e.location,
  expected: e.tree,
  reason: "overwrite",
});

function DeployDialog(props: { ctx: FleetCtx; only: string | null; adopt?: { machine: string; location: string }; onClose: () => void }) {
  const { ctx, only } = props;
  const { setup } = ctx;
  const [plan, setPlan] = useState<FleetPlan | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<ActionResult[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [diffs, setDiffs] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState<string | null>(null);
  const [push, setPush] = useState(!!ctx.status?.upstream);

  useEffect(() => {
    api
      .fleetPlan(only)
      .then((p) => {
        setPlan(p);
        const pre = props.adopt && p.edited.find((e) => e.machine === props.adopt!.machine && e.location === props.adopt!.location);
        if (pre && !(ctx.status?.changes.length ?? 0)) {
          setChoices({ [keyOf(pre)]: "adopt" });
          setDiffs(new Set([keyOf(pre)]));
        }
        // Copies that already match the repo just get their deploy record; nothing else to apply.
        if (p.actions.length === 0 && p.stamps.length > 0) api.fleetApply([], p.stamps).catch(() => {});
      })
      .catch((e) => setErr(String(e)));
  }, [only]);

  const edited = plan?.edited ?? [];
  const choiceOf = (e: EditedCopy): Choice => choices[keyOf(e)] ?? "keep";
  const choose = (e: EditedCopy, c: Choice) =>
    setChoices((prev) => {
      const next = { ...prev, [keyOf(e)]: c };
      // One version per skill can become the repo version.
      if (c === "adopt") for (const o of edited) if (o !== e && o.skill === e.skill && next[keyOf(o)] === "adopt") next[keyOf(o)] = "keep";
      return next;
    });
  const adopting = edited.filter((e) => choiceOf(e) === "adopt");
  const adoptedSkills = new Set(adopting.map((e) => e.skill));
  const uncommitted = ctx.status?.changes.length ?? 0;

  // The plan as it will run: adopted skills deploy the adopted version instead.
  type Row = { action: FleetAction; why: string };
  const why = (a: FleetAction) =>
    a.kind === "remove" ? "not targeted" : a.reason === "overwrite" ? "replaces the edit" : a.expected ? "repo changed" : "new";
  const rows: Row[] = results
    ? results.map((r) => ({ action: r.action, why: why(r.action) }))
    : [
        ...(plan?.actions ?? []).filter((a) => !adoptedSkills.has(a.skill)).map((a) => ({ action: a, why: why(a) })),
        ...adopting.flatMap((e) =>
          e.adopt.map((a) => ({ action: a, why: a.kind === "remove" ? "not targeted" : `from ${machineLabel(setup, e.machine)}` })),
        ),
        ...edited.filter((e) => choiceOf(e) === "overwrite").map((e) => ({ action: overwriteOf(e), why: "replaces the edit" })),
      ];
  const byMachine = new Map<string, Row[]>();
  for (const r of rows) {
    if (!byMachine.has(r.action.machine)) byMachine.set(r.action.machine, []);
    byMachine.get(r.action.machine)!.push(r);
  }
  const removes = rows.filter((r) => r.action.kind === "remove").length;
  const failed = results?.filter((r) => !r.ok).length ?? 0;
  const defaultMessage = adopting.length
    ? `Update ${adopting.map((e) => e.skill).join(", ")} from ${[...new Set(adopting.map((e) => machineLabel(setup, e.machine)))].join(", ")}`
    : "";
  const commitMessage = message ?? defaultMessage;

  async function apply() {
    if (!plan) return;
    setBusy("Applying…");
    setErr(null);
    try {
      let actions = rows.map((r) => r.action);
      let stamps = plan.stamps;
      if (adopting.length) {
        if (uncommitted) throw new Error("The repo has uncommitted changes. Commit or discard them before using a machine's version.");
        for (const e of adopting) {
          setBusy(`Copying ${e.skill}…`);
          const r =
            e.item === "instructions"
              ? await api.fleetAddInstructions({ srcMachine: e.machine, srcLocation: e.location, expected: e.repo_tree })
              : await api.fleetAdd({ srcMachine: e.machine, srcLocation: e.location, skill: e.skill, targets: e.targets ?? [], expectedTree: e.repo_tree });
          if (r.status === "conflict") throw new Error(`The repo copy of ${e.skill} changed since the plan was made. Close and deploy again.`);
        }
        setBusy("Committing…");
        const c = await api.fleetCommit(commitMessage, push);
        await ctx.refresh();
        // A failed push still committed: deploy, and say so.
        if (!c.ok && !c.message.startsWith("Committed")) throw new Error(`Copied into the repo, but the commit failed: ${c.message}`);
        if (!c.ok) setNote(c.message);
        await ctx.rescan(setup.fleet!.machine);
        setBusy("Planning…");
        const next = await api.fleetPlan(only);
        // Overwrites keep the tree the user approved, so a copy edited again meanwhile conflicts instead of being lost.
        actions = [...next.actions, ...edited.filter((e) => choiceOf(e) === "overwrite").map(overwriteOf)];
        stamps = next.stamps;
      }
      setBusy("Applying…");
      const r = await api.fleetApply(actions, stamps);
      setResults(r);
      const machines = new Set([...r.map((x) => x.action.machine), ...stamps.map((x) => x.machine)]);
      await Promise.all([...machines].map((m) => ctx.rescan(m)));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  const adoptTitle = props.adopt && only && (
    <>
      Use {machineLabel(setup, props.adopt.machine)}’s <span className="mono">{only}</span> everywhere
    </>
  );
  const unrecorded = edited.filter((e) => e.deployed === null);
  const canApply = rows.length > 0 || adopting.length > 0;
  return (
    <Modal
      wide
      title={adoptTitle || (only ? <>Deploy <span className="mono">{only}</span></> : "Deploy the repo to machines")}
      onClose={props.onClose}
      closeDisabled={busy !== null}
      footer={
        results ? (
          <>
            <span className={`status ${failed ? "err" : "ok"}`}>
              {failed ? `${failed} of ${results.length} failed` : results.length ? `All ${results.length} changes applied` : "Done"}
            </span>
            {note && <span className="status err small ellipsis" title={note}>{note}</span>}
            <div className="sp" />
            <button className="primary" onClick={props.onClose}>
              Close
            </button>
          </>
        ) : (
          <>
            {adopting.length > 0 && (
              <label className="check">
                <input type="checkbox" checked={push} disabled={!ctx.status?.upstream} onChange={(e) => setPush(e.target.checked)} />
                Push the commit
              </label>
            )}
            {err && <span className="status err small ellipsis" title={err}>{err}</span>}
            <div className="sp" />
            <button onClick={props.onClose} disabled={busy !== null}>Cancel</button>
            <button
              className={removes ? "danger" : "primary"}
              disabled={busy !== null || !canApply || (adopting.length > 0 && !commitMessage.trim())}
              onClick={apply}
            >
              {busy ??
                (adopting.length
                  ? `Commit ${adopting.length} skill${adopting.length === 1 ? "" : "s"} & apply ${rows.length} change${rows.length === 1 ? "" : "s"}`
                  : `Apply ${rows.length} change${rows.length === 1 ? "" : "s"}`)}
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
      {edited.length > 0 && !results && (
        <section className="edited-box">
          <div className="edited-head">
            <span className="s edited">≠</span>
            <span>
              <b>
                {edited.length} cop{edited.length === 1 ? "y was" : "ies were"} edited on a machine
              </b>{" "}
              <span className="muted">since the last deploy. {edited.length === 1 ? "It is" : "They are"} left alone unless you pick something else.</span>
            </span>
            {unrecorded.length > 1 && (
              <button className="link small" onClick={() => setChoices((prev) => ({ ...prev, ...Object.fromEntries(unrecorded.map((e) => [keyOf(e), "overwrite" as Choice])) }))}>
                Overwrite the {unrecorded.length} without a deploy record
              </button>
            )}
          </div>
          {edited.map((e) => (
            <EditedRow
              key={keyOf(e)}
              ctx={ctx}
              e={e}
              choice={choiceOf(e)}
              onChoose={(c) => choose(e, c)}
              adoptBlocked={uncommitted > 0 ? "Commit or discard the repo's uncommitted changes first" : null}
              showDiff={diffs.has(keyOf(e))}
              onToggleDiff={() =>
                setDiffs((prev) => {
                  const next = new Set(prev);
                  if (!next.delete(keyOf(e))) next.add(keyOf(e));
                  return next;
                })
              }
            />
          ))}
        </section>
      )}
      {adopting.length > 0 && !results && (
        <>
          <div className="field-label">Commit message</div>
          <input className="text-input" value={commitMessage} onChange={(e) => setMessage(e.target.value)} />
        </>
      )}
      {plan && rows.length === 0 && edited.length === 0 && !results && <p className="muted">Every machine already matches the repo. Nothing to do.</p>}
      {plan && rows.length > 0 && !results && (
        <p className="muted small">
          Writes back up the previous version to <code>~/.local/state/harness-manager/backups/</code>.
          {removes > 0 && <> {removes} cop{removes === 1 ? "y is" : "ies are"} on machines the skill does not target and will be removed.</>}
        </p>
      )}
      {[...byMachine.entries()].map(([m, list]) => (
        <section key={m} className={`plan-machine ${machineSlot(setup, m)}`}>
          <div className="plan-machine-head">{machineLabel(setup, m)}</div>
          {list.map(({ action: a, why }, i) => {
            const res = results?.[rows.findIndex((r) => r.action === a)];
            const loc = setup.locations.find((l) => l.id === a.location);
            const verb = a.kind === "remove" ? "remove" : a.expected ? "update" : "install";
            return (
              <div key={`${keyOf(a)}:${a.kind}:${i}`} className="plan-row">
                <span className={`verb v-${verb}`}>{verb}</span>
                <span className="plan-skill">{a.skill}</span>
                <span className="mono muted ellipsis" title={loc ? `Read by ${harnessNames(setup, loc)}` : undefined}>
                  {locationLabel(setup, a.location)}
                </span>
                {res ? (
                  <span className={`status small ${res.ok ? "ok" : "err"}`} title={res.message}>{res.ok ? "done" : res.message}</span>
                ) : (
                  <span className="plan-why">{why}</span>
                )}
              </div>
            );
          })}
        </section>
      ))}
    </Modal>
  );
}

function EditedRow(props: {
  ctx: FleetCtx;
  e: EditedCopy;
  choice: Choice;
  onChoose: (c: Choice) => void;
  adoptBlocked: string | null;
  showDiff: boolean;
  onToggleDiff: () => void;
}) {
  const { ctx, e, choice } = props;
  const { setup } = ctx;
  const isFile = e.item === "instructions";
  // What is compared: SKILL.md of a skill, or the instructions file itself.
  const repo: { content: string; sha: string } | undefined = isFile
    ? inventoryOf(ctx.scans[setup.fleet!.machine])?.instructions.find((i) => i.location === FLEET_AGENTS)
    : ctx.repo[e.skill] && { content: ctx.repo[e.skill].copy.content, sha: ctx.repo[e.skill].copy.md_sha };
  const copy: { content: string; sha: string } | undefined = isFile
    ? inventoryOf(ctx.scans[e.machine])?.instructions.find((i) => i.location === e.location)
    : (() => {
        const s = inventoryOf(ctx.scans[e.machine])?.skills.find((s) => s.name === e.skill && s.location === e.location);
        return s && { content: s.content, sha: s.md_sha };
      })();
  const diff = useMemo(() => (repo && copy ? lineDiff(repo.content, copy.content) : null), [repo?.content, copy?.content]);
  const sameMd = !isFile && repo && copy && repo.sha === copy.sha;
  const others = e.adopt.length;
  const opts: [Choice, string][] = [
    ["keep", "Keep"],
    ["adopt", "Use everywhere"],
    ["overwrite", "Overwrite"],
  ];
  return (
    <div className="edited-row">
      <div className="edited-who">
        <span className="plan-skill">{e.skill}</span>
        <span className={`edited-machine ${machineSlot(setup, e.machine)}`}>{machineLabel(setup, e.machine)}</span>
        <span className="mono muted ellipsis">{locationLabel(setup, e.location)}</span>
        {e.deployed === null ? (
          <span className="tag">no deploy record</span>
        ) : e.repo_changed ? (
          <span className="tag err">edited here and in repo</span>
        ) : (
          <span className="tag warn">edited on machine</span>
        )}
      </div>
      <div className="segmented choice" role="radiogroup" aria-label={`${e.skill} on ${machineLabel(setup, e.machine)}`}>
        {opts.map(([c, label]) => (
          <button
            key={c}
            role="radio"
            aria-checked={choice === c}
            className={`seg${choice === c ? ` active c-${c}` : ""}`}
            disabled={c === "adopt" && !!props.adoptBlocked}
            title={c === "adopt" ? (props.adoptBlocked ?? "Make this copy the repo version, commit it and deploy it to the other copies") : c === "overwrite" ? "Replace this copy with the repo version (backed up first)" : "Leave this copy as it is"}
            onClick={() => props.onChoose(c)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="edited-sub">
        {diff && (diff.added || diff.removed) ? (
          <>
            <button className="link" onClick={props.onToggleDiff}>
              {props.showDiff ? "Hide diff" : "Show diff"}
            </button>
            <span className="sync-counts">
              <span className="a">+{diff.added}</span> <span className="d">−{diff.removed}</span>
            </span>
            <span className="muted small">{isFile ? "file" : "SKILL.md"} vs repo</span>
          </>
        ) : sameMd ? (
          <span className="muted small">SKILL.md matches the repo; other files in the folder differ.</span>
        ) : null}
      </div>
      {props.showDiff && diff && (diff.added > 0 || diff.removed > 0) && (
        <pre className="diff-text edited-diff">
          {diff.hunks.flatMap((h, i) => [
            <div key={`${i}h`} className="h">
              {h.header}
            </div>,
            ...h.lines.map((l, k) => (
              <div key={`${i}.${k}`} className={l.op === "+" ? "a" : l.op === "-" ? "d" : undefined}>
                {l.op}
                {l.text}
              </div>
            )),
          ])}
        </pre>
      )}
      {choice === "adopt" && (
        <div className={`edited-hint ${e.repo_changed ? "warn" : "ok"}`}>
          {e.repo_changed
            ? "The repo copy also changed since this was deployed. Using this version drops those repo changes. "
            : ""}
          This version goes into the repo and is committed, then{" "}
          {others ? `deployed to the ${others === 1 ? "other copy" : `${others} other copies`} below.` : "kept as is: no other copy needs it."}
        </div>
      )}
      {choice === "overwrite" && <div className="edited-hint warn">The edit on {machineLabel(setup, e.machine)} is replaced by the repo version. The old {isFile ? "file" : "folder"} is backed up first.</div>}
      {choice === "keep" && e.repo_changed && (
        <div className="edited-hint warn">
          The repo copy also changed since it was deployed here, so either choice drops one side’s edits. Merge them by hand in Compare if you need both.
        </div>
      )}
      {choice === "keep" && e.deployed === null && (
        <div className="edited-hint muted">
          No deploy record: this may be an edit, or a copy from before harness-manager recorded what it deployed.
        </div>
      )}
    </div>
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
