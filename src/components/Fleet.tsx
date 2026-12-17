import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { type ActionResult, type CopyRef, type EditedCopy, type FleetAction, type FleetPlan, type FleetStatus, type Setup, api } from "../api";
import { type DiffSpec, openCopyDiff } from "./Diff";
import { PullDialog } from "./History";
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
  /** Show the diff view on top of everything else. */
  diff: (spec: DiffSpec) => void;
  /** Repo copies by skill name (from the fleet machine's latest scan). */
  repo: Record<string, CopyRef>;
  scans: Record<string, ScanState>;
  /** Copies on machines that differ from the repo, and how many of them were edited there. */
  pending: { count: number; edited: number };
}

export type FleetDialog =
  | { kind: "commit"; message?: string; deployOnly?: string | null }
  | { kind: "deploy"; only: string | null }
  | { kind: "pull" }
  | { kind: "add"; from: CopyRef; row: SkillRow }
  | { kind: "registry"; source?: string; only?: string }
  | { kind: "updates" }
  | { kind: "track"; name: string }
  | { kind: "stack" };

/**
 * The bar above every view: where the repo stands against GitHub (Pull, Push), changes
 * made to the repo outside this app, and what Deploy would change on the machines.
 */
export function StatusBar({ ctx }: { ctx: FleetCtx }) {
  const { setup, status } = ctx;
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  if (!setup.fleet) return null;

  async function run(label: string, fn: () => Promise<{ ok: boolean; message: string }>) {
    setBusy(label);
    setMsg(null);
    try {
      const r = await fn();
      if (r.message || !r.ok) setMsg({ ok: r.ok, text: r.message || "Failed" });
      await ctx.refresh();
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy(null);
    }
  }

  const outside = status?.changes.length ?? 0;
  const { count, edited } = ctx.pending;
  const repoPath = status?.path ?? `~/${setup.fleet.repo_rel}`;
  return (
    <div className="status-bar">
      <span className="mono repo-path" title={`The fleet repo. Every change made here is a local commit in ${repoPath}.`}>
        {repoPath}
      </span>
      {status && !status.error && (
        <>
          {!status.upstream ? (
            <span className="pill" title="The repo has no upstream branch, so there is nothing to push or pull.">no GitHub remote</span>
          ) : (
            <>
              {status.behind > 0 && (
                <>
                  <span className="pill warn" title={`${status.upstream} has commits this repo does not. Pull brings them in; machines change only on Deploy.`}>
                    <b>{status.behind}</b> to pull
                  </span>
                  <button className="small-btn" disabled={busy !== null} onClick={() => ctx.open({ kind: "pull" })} title="Shows each incoming commit and its diff. Nothing changes until you confirm.">
                    Pull…
                  </button>
                </>
              )}
              {status.ahead > 0 && (
                <>
                  <span className="pill" title={`Local commits not on ${status.upstream} yet. Deploy works without pushing.`}>
                    <b>{status.ahead}</b> to push
                  </span>
                  <button className="small-btn" disabled={busy !== null || status.behind > 0} onClick={() => run("push", api.fleetPush)}
                    title={status.behind > 0 ? "Pull first: the remote has commits this repo lacks" : `Send local commits to ${status.upstream}. Changes nothing on the machines.`}>
                    {busy === "push" ? "Pushing…" : "Push"}
                  </button>
                </>
              )}
              {status.ahead === 0 && status.behind === 0 && (
                <span className="pill ok" title={`Same commits as ${status.upstream}`}>GitHub up to date</span>
              )}
            </>
          )}
          {outside > 0 && (
            <button
              className="pill warn pill-btn"
              onClick={() => ctx.open({ kind: "commit" })}
              title={status.changes.map((c) => `${c.code} ${c.path}`).join("\n")}
            >
              {outside} uncommitted change{outside === 1 ? "" : "s"} made outside hm · Review &amp; commit…
            </button>
          )}
        </>
      )}
      {!status && !ctx.statusError && <span className="muted small">Loading…</span>}
      {(status?.error || ctx.statusError) && <span className="status err small ellipsis">{status?.error ?? ctx.statusError}</span>}
      {status?.fetch_error && (
        <span className="status err small ellipsis" title={status.fetch_error}>
          fetch failed
        </span>
      )}
      <button className="icon" title="Fetch from GitHub and refresh" aria-label="Fetch and refresh" disabled={busy !== null} onClick={() => run("fetch", async () => (await ctx.refresh(true), { ok: true, message: "" }))}>
        ↻
      </button>
      <div className="sp" />
      {msg && <span className={`status ${msg.ok ? "ok" : "err"} small ellipsis bar-msg`} title={msg.text}>{msg.text}</span>}
      {count > 0 ? (
        <span className="pill warn" title="Copies on machines that differ from the repo. Deploy lists them all.">
          <b>{count}</b> to deploy{edited > 0 && <> ({edited} edited on machine)</>}
        </span>
      ) : (
        <span className="pill ok" title="Every copy on every machine matches the repo">machines in sync</span>
      )}
      <button className="primary" disabled={busy !== null} onClick={() => ctx.open({ kind: "deploy", only: null })}
        title="Opens the plan: every install, update and removal, per machine. Nothing changes until you confirm.">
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
  if (dialog.kind === "pull") return <PullDialog ctx={ctx} onClose={onClose} />;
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
      title={<>Commit changes made outside hm to <span className="mono">{st?.path}</span></>}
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
      <p className="muted small">
        These files in the repo changed outside harness-manager (in an editor, by a script, or by git), so nothing committed them.
        Changes made in hm are committed as you make them.
      </p>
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

/** What to do with a copy edited on its machine. Overwrite is the default: the old copy is backed up first. */
type Choice = "overwrite" | "adopt" | "keep";
const CHOICES: [Choice, string, (m: string) => string][] = [
  ["overwrite", "Overwrite", (m) => `Replace ${m}'s copy with the repo version. The edited copy is backed up first.`],
  ["adopt", "Take into repo", (m) => `Commit ${m}'s copy as the new repo version, then send it to the other machines in this deploy.`],
  ["keep", "Keep", (m) => `Leave ${m}'s copy alone. It stays edited and shows up again next time.`],
];
type CopyAt = { skill: string; machine: string; location: string };
const keyOf = (x: CopyAt & { kind?: string }) => `${x.kind ?? ""}\u0000${x.machine}\u0000${x.location}\u0000${x.skill}`;
const overwriteOf = (e: EditedCopy): FleetAction => ({
  kind: "install",
  item: e.item,
  skill: e.skill,
  machine: e.machine,
  location: e.location,
  expected: e.tree,
  reason: "overwrite",
});

/** The matrix state a planned action fixes, for the diff view's note. */
const stateOf = (a: FleetAction) => (a.kind === "remove" ? "stray" : a.reason === "overwrite" ? "edited" : a.expected ? "outdated" : "missing");

function DeployDialog(props: { ctx: FleetCtx; only: string | null; onClose: () => void }) {
  const { ctx, only } = props;
  const { setup } = ctx;
  const [plan, setPlan] = useState<FleetPlan | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<ActionResult[] | null>(null);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [skipped, setSkipped] = useState<Set<string>>(new Set());

  useEffect(() => {
    api
      .fleetPlan(only)
      .then((p) => {
        setPlan(p);
        // Copies that already match the repo just get their deploy record; nothing else to apply.
        if (p.actions.length === 0 && p.edited.length === 0 && p.stamps.length > 0) api.fleetApply([], p.stamps).catch(() => {});
      })
      .catch((e) => setErr(String(e)));
  }, [only]);

  const edited = plan?.edited ?? [];
  const choiceOf = (e: EditedCopy): Choice => choices[keyOf(e)] ?? "overwrite";
  const choose = (e: EditedCopy, c: Choice) =>
    setChoices((prev) => {
      const next = { ...prev, [keyOf(e)]: c };
      // One version per skill can become the repo version.
      if (c === "adopt") for (const o of edited) if (o !== e && o.skill === e.skill && (next[keyOf(o)] ?? "overwrite") === "adopt") next[keyOf(o)] = "overwrite";
      return next;
    });
  const adopting = edited.filter((e) => choiceOf(e) === "adopt");
  const adoptedSkills = new Set(adopting.map((e) => e.skill));

  // The plan as it will run: a skill taken from a machine deploys that version instead.
  type Row = { action: FleetAction; why: string; edit?: EditedCopy; from?: string };
  const why = (a: FleetAction) => (a.kind === "remove" ? "not targeted" : a.expected ? "repo changed" : "new");
  const rows: Row[] = results
    ? results.map((r) => ({ action: r.action, why: why(r.action) }))
    : [
        ...(plan?.actions ?? []).filter((a) => !adoptedSkills.has(a.skill)).map((a) => ({ action: a, why: why(a) })),
        ...adopting.flatMap((e) =>
          e.adopt.map((a) => ({ action: a, why: a.kind === "remove" ? "not targeted" : "", from: machineLabel(setup, e.machine) })),
        ),
        ...edited.map((e) => ({ action: overwriteOf(e), why: "", edit: e })),
      ];
  const byMachine = new Map<string, Row[]>();
  for (const r of rows) {
    if (!byMachine.has(r.action.machine)) byMachine.set(r.action.machine, []);
    byMachine.get(r.action.machine)!.push(r);
  }
  const runs = (r: Row) => (r.edit ? choiceOf(r.edit) === "overwrite" : !skipped.has(keyOf(r.action)));
  const toRun = rows.filter(runs);
  const removes = toRun.filter((r) => r.action.kind === "remove").length;
  const failed = results?.filter((r) => !r.ok).length ?? 0;
  const outside = ctx.status?.changes.length ?? 0;

  async function apply() {
    if (!plan) return;
    setBusy("Applying…");
    setErr(null);
    try {
      let actions = toRun.map((r) => r.action);
      let stamps = plan.stamps;
      // Machines left out of nothing: afterwards they hold the repo's current commit.
      const partial = new Set(rows.filter((r) => !runs(r) && !(r.edit && choiceOf(r.edit) === "adopt")).map((r) => r.action.machine));
      // Only machines this plan saw: one that failed to scan is not up to date.
      let complete = only ? [] : plan.scanned.filter((m) => !partial.has(m));
      if (adopting.length) {
        for (const e of adopting) {
          setBusy(`Taking ${e.skill} from ${machineLabel(setup, e.machine)}…`);
          const r =
            e.item === "instructions"
              ? await api.fleetAddInstructions({ srcMachine: e.machine, srcLocation: e.location, expected: e.repo_tree })
              : await api.fleetAdd({ srcMachine: e.machine, srcLocation: e.location, skill: e.skill, targets: e.targets ?? [], expectedTree: e.repo_tree });
          if (r.status === "conflict") throw new Error(`The repo copy of ${e.skill} changed since the plan was made. Close and deploy again.`);
        }
        await Promise.all([ctx.refresh(), ctx.rescan(setup.fleet!.machine)]);
        setBusy("Planning…");
        const next = await api.fleetPlan(only);
        // Skipped rows stay skipped; overwrites keep the tree the user approved, so a copy
        // edited again meanwhile conflicts instead of being lost.
        // A taken copy can still differ from the commit (the repo keeps its own targets in
        // SKILL.md); its content was approved, so bring it in line too.
        // Expect the tree that was taken, so an edit made since then conflicts.
        const taken = new Map(adopting.map((e) => [keyOf(e), e.tree]));
        actions = [
          ...next.actions.filter((a) => !skipped.has(keyOf(a))),
          ...edited.filter((e) => choiceOf(e) === "overwrite").map(overwriteOf),
          ...next.edited.filter((e) => taken.has(keyOf(e))).map((e) => ({ ...overwriteOf(e), expected: taken.get(keyOf(e))! })),
        ];
        stamps = next.stamps;
        complete = complete.filter((m) => next.scanned.includes(m));
      }
      setBusy("Applying…");
      const r = await api.fleetApply(actions, stamps, complete);
      setResults(r);
      const machines = new Set([...r.map((x) => x.action.machine), ...stamps.map((x) => x.machine)]);
      await Promise.all([...machines].map((m) => ctx.rescan(m)));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  const diffOf = (a: FleetAction) =>
    openCopyDiff(ctx, { item: a.kind === "install" && a.item === "instructions" ? "instructions" : "skill", skill: a.skill, machine: a.machine, location: a.location }, stateOf(a));
  const canApply = toRun.length > 0 || adopting.length > 0;
  return (
    <Modal
      wide
      title={only ? <>Deploy <span className="mono">{only}</span></> : "Deploy to machines"}
      onClose={props.onClose}
      closeDisabled={busy !== null}
      footer={
        results ? (
          <>
            <span className={`status ${failed ? "err" : "ok"}`}>
              {failed ? `${failed} of ${results.length} failed` : results.length ? `All ${results.length} changes applied` : "Done"}
            </span>
            <div className="sp" />
            <button className="primary" onClick={props.onClose}>
              Close
            </button>
          </>
        ) : (
          <>
            {err ? <span className="status err small ellipsis" title={err}>{err}</span> : <span className="muted small">Replaced files are backed up first.</span>}
            <div className="sp" />
            <button onClick={props.onClose} disabled={busy !== null}>Cancel</button>
            <button className={removes ? "danger" : "primary"} disabled={busy !== null || !canApply} onClick={apply}>
              {busy ??
                (adopting.length
                  ? `Take ${adopting.length} into repo & deploy ${toRun.length} change${toRun.length === 1 ? "" : "s"}`
                  : `Deploy ${toRun.length} change${toRun.length === 1 ? "" : "s"}`)}
            </button>
          </>
        )
      }
    >
      {!plan && !err && <p className="muted">Scanning every machine to build the plan…</p>}
      {plan && !results && rows.length > 0 && (
        <div className="notice flush callout">
          This is what Deploy will do, from the repo's latest commit
          {ctx.status?.head ? <> (<span className="mono">{ctx.status.head}</span>)</> : null}
          {(ctx.status?.ahead ?? 0) > 0 ? "; pushing to GitHub first is not required" : ""}. Untick a row to skip it. A copy edited on a
          machine is overwritten (backed up first) unless you pick Take into repo or Keep.
          {removes > 0 && <> {removes} cop{removes === 1 ? "y is" : "ies are"} on machines the skill does not target and will be removed.</>}
        </div>
      )}
      {outside > 0 && !results && (
        <div className="notice warn flush">
          The repo has {outside} uncommitted change{outside === 1 ? "" : "s"} made outside hm. Deploy copies the folder as it is on disk,
          including those.
        </div>
      )}
      {plan?.warnings.map((w) => (
        <div key={w} className="notice warn flush">
          {w}
        </div>
      ))}
      {plan && rows.length === 0 && !results && <p className="muted">Every machine already matches the repo. Nothing to do.</p>}
      {[...byMachine.entries()].map(([m, list]) => (
        <section key={m} className={`plan-machine ${machineSlot(setup, m)}`}>
          <div className="plan-machine-head">
            {machineLabel(setup, m)} <span className="muted small">{list.length} change{list.length === 1 ? "" : "s"}</span>
          </div>
          {list.map((row, i) => {
            const { action: a } = row;
            const res = results?.find((r) => r.action === a);
            const loc = setup.locations.find((l) => l.id === a.location);
            const where = (
              <span className="mono muted ellipsis" title={loc ? `Read by ${harnessNames(setup, loc)}` : undefined}>
                {locationLabel(setup, a.location)}
              </span>
            );
            if (row.edit && !results) {
              const e = row.edit;
              const c = choiceOf(e);
              const takenElsewhere = adopting.some((o) => o !== e && o.skill === e.skill);
              return (
                <div key={`${keyOf(a)}:${i}`} className="plan-row edited-plan-row">
                  <span className="verb v-edited">edited</span>
                  <span className="plan-skill">
                    {a.skill}{" "}
                    <button className="link small" onClick={() => diffOf(a)}>
                      diff
                    </button>
                    <div className="muted small">
                      {e.deployed === null
                        ? "no deploy record: edited here, or copied before hm recorded deploys"
                        : e.repo_changed
                          ? "edited here and in the repo since the last deploy"
                          : `changed on ${machineLabel(setup, m)} since the last deploy`}
                    </div>
                  </span>
                  {where}
                  <div className="segmented choice" role="radiogroup" aria-label={`${a.skill} on ${machineLabel(setup, m)}`}>
                    {CHOICES.map(([k, label, hint]) => (
                      <button
                        key={k}
                        role="radio"
                        aria-checked={c === k}
                        className={`seg${c === k ? ` active c-${k}` : ""}`}
                        disabled={k === "adopt" && takenElsewhere}
                        title={k === "adopt" && takenElsewhere ? "Another machine's copy is being taken into the repo" : hint(machineLabel(setup, m))}
                        onClick={() => choose(e, k)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              );
            }
            const verb = a.kind === "remove" ? "remove" : a.reason === "overwrite" ? "overwrite" : a.expected ? "update" : "install";
            const on = runs(row);
            return (
              <div key={`${keyOf(a)}:${i}`} className={`plan-row${on || results ? "" : " off"}`}>
                <span className="verb-cell">
                  {!results && (
                    <input
                      type="checkbox"
                      checked={on}
                      aria-label={`Deploy ${a.skill} to ${machineLabel(setup, m)}`}
                      title="Untick to skip this one for now. It stays pending."
                      onChange={() =>
                        setSkipped((prev) => {
                          const next = new Set(prev);
                          if (!next.delete(keyOf(a))) next.add(keyOf(a));
                          return next;
                        })
                      }
                    />
                  )}
                  <span className={`verb v-${verb}`}>{verb}</span>
                </span>
                <span className="plan-skill">
                  {a.skill}
                  {row.from && <span className="muted small"> with {row.from}'s version</span>}
                  {!row.from && verb !== "install" && (
                    <>
                      {" "}
                      <button className="link small" onClick={() => diffOf(a)}>
                        diff
                      </button>
                    </>
                  )}
                </span>
                {where}
                {res ? (
                  <span className={`status small ${res.ok ? "ok" : "err"}`} title={res.message}>{res.ok ? "done" : res.message}</span>
                ) : (
                  <span className="plan-why">{row.why}</span>
                )}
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
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const differing = row.copies.filter((c) => c.copy.location !== FLEET && c.copy.tree_sha !== from.copy.tree_sha);
  const empty = targets !== null && targets.length === 0;

  async function run(deploy: boolean) {
    setBusy(deploy ? "deploy" : "add");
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
      await Promise.all([ctx.rescan(setup.fleet!.machine), ctx.refresh()]);
      if (deploy) ctx.open({ kind: "deploy", only: row.name });
      else props.onClose();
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
            {busy === "add" ? "Adding…" : "Add to repo"}
          </button>
          <button className="primary" disabled={busy !== null || empty} onClick={() => run(true)}>
            {busy === "deploy" ? "Working…" : "Add & deploy…"}
          </button>
        </>
      }
    >
      <p className="muted small">
        Copies the folder from{" "}
        <b>
          {machineLabel(setup, from.machine)} · {locationLabel(setup, from.copy.location)}
        </b>{" "}
        into <span className="mono">{ctx.status?.skills_path ?? "the repo"}</span> as a local commit, with the machines it installs on
        in its frontmatter (<code>metadata.machines</code>). Machines get it when you deploy.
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
    </Modal>
  );
}
