import { useEffect, useState } from "react";
import { type History, type Incoming, type LogEntry, type Prefer, api, relTime } from "../api";
import { machineLabel, machineSlot } from "../model";
import { DiffPane } from "./Diff";
import { type FleetCtx, Modal } from "./Fleet";

/** Skill names (or AGENTS.md) a list of repo paths touches. */
function itemsOf(ctx: FleetCtx, paths: string[]) {
  const f = ctx.setup.fleet!;
  const names = new Set<string>();
  for (const p of paths) {
    if (p.startsWith(`${f.skills_sub}/`)) names.add(p.slice(f.skills_sub.length + 1).split("/")[0]);
    else if (p.startsWith(`${f.agents_sub}/`)) names.add("AGENTS.md");
  }
  return [...names];
}

/** Local commits, newest first, with where GitHub and each machine are. */
export function HistoryView({ ctx }: { ctx: FleetCtx }) {
  const { setup, status } = ctx;
  const [hist, setHist] = useState<History | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // Reload whenever the repo moves (a commit, pull, push or deploy elsewhere in the app).
  const head = `${status?.head}:${status?.ahead}:${status?.behind}`;
  useEffect(() => {
    api.fleetLog(200).then(
      (h) => {
        setHist(h);
        setErr(null);
      },
      (e) => setErr(String(e)),
    );
  }, [head, ctx.pending.count]);

  if (!setup.fleet) return <div className="empty">History needs a fleet repo in the config.</div>;

  function show(c: LogEntry) {
    ctx.diff({
      title: (
        <>
          <span className="mono muted">{c.short}</span> {c.subject}
        </>
      ),
      leftLabel: "Before",
      rightLabel: "After",
      note: (
        <>
          {c.author} · {relTime(c.time)} · {c.pushed ? "on GitHub" : "local, not pushed"}
        </>
      ),
      load: async () => (await api.fleetShow(c.id)).map((f) => ({ path: f.path, left: f.before, right: f.after, binary: f.binary })),
      actions: (close) => (
        <button
          onClick={() => {
            close();
            void revert(c);
          }}
          title="Add a new commit that undoes this one. Deploy then sends the result to the machines."
        >
          Revert
        </button>
      ),
    });
  }

  async function revert(c: LogEntry) {
    setBusy(c.id);
    setMsg(null);
    try {
      const r = await api.fleetRevert(c.id);
      setMsg({ ok: r.ok, text: r.ok ? `Reverted “${c.subject}”: ${r.message}. Deploy sends it to the machines.` : r.message });
      await Promise.all([ctx.refresh(), ctx.rescan(setup.fleet!.machine)]);
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy(null);
    }
  }

  const machinesAt = (id: string) => Object.entries(hist?.machines ?? {}).filter(([, c]) => c === id).map(([m]) => m);
  return (
    <div className="history-view">
      <header className="view-heading">
        <h1>History</h1>
        <span className="muted small">
          Every change made in hm is a local commit in <span className="mono">{status?.path ?? `~/${setup.fleet.repo_rel}`}</span>. Chips
          mark the commit GitHub and each machine are at.
        </span>
      </header>
      {msg && <div className={`notice flush-x ${msg.ok ? "ok" : "err"}`}>{msg.text}</div>}
      {err && <div className="notice err">{err}</div>}
      {!hist && !err && <p className="muted pad">Loading…</p>}
      <div className="commit-list">
        {(status?.behind ?? 0) > 0 && (
          <button className="commit incoming" onClick={() => ctx.open({ kind: "pull" })} title="On GitHub, not in the repo yet. Click to see what Pull brings in.">
            <span className="rail remote" />
            <span className="commit-main">
              <span>
                {status!.behind} commit{status!.behind === 1 ? "" : "s"} on GitHub, not pulled yet
              </span>
              <span className="muted small">Pull… shows each one and its diff</span>
            </span>
          </button>
        )}
        {hist?.commits.map((c) => {
          const items = itemsOf(ctx, c.files);
          const ms = machinesAt(c.id);
          return (
            <div key={c.id} className="commit">
              <span className={`rail ${c.pushed ? "pushed" : "local"}`} title={c.pushed ? "On GitHub" : "Local commit, not pushed yet"} />
              <button className="commit-main" onClick={() => show(c)} title="Show what this commit changed">
                <span className="commit-subject">{c.subject}</span>
                <span className="muted small">
                  {relTime(c.time)} · <span className="mono">{c.short}</span>
                  {c.author && <> · {c.author}</>}
                  {items.length > 0 && <> · {items.slice(0, 4).join(", ")}{items.length > 4 ? "…" : ""}</>}
                </span>
                {(c.id === hist.upstream_head || ms.length > 0) && (
                  <span className="commit-tags">
                    {c.id === hist.upstream_head && <span className="at-tag">GitHub</span>}
                    {ms.map((m) => (
                      <span key={m} className={`at-tag machine ${machineSlot(setup, m)}`} title={`${machineLabel(setup, m)} was last fully deployed from this commit`}>
                        {machineLabel(setup, m)}
                      </span>
                    ))}
                  </span>
                )}
              </button>
              <button className="ghost small-btn" disabled={busy !== null} onClick={() => void revert(c)} title="Add a new commit that undoes this one. Deploy then sends the result to the machines.">
                {busy === c.id ? "Reverting…" : "Revert"}
              </button>
            </div>
          );
        })}
        {hist && hist.commits.length === 0 && <p className="muted pad">No commits yet.</p>}
      </div>
    </div>
  );
}

/** What a Pull brings in, file by file, and what it means for the next deploy. */
export function PullDialog(props: { ctx: FleetCtx; onClose: () => void }) {
  const { ctx } = props;
  const [inc, setInc] = useState<Incoming | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [prefer, setPrefer] = useState<Prefer>("mine");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // Fetch first, so the preview shows what GitHub has now.
    ctx
      .refresh(true)
      .then(() => api.fleetIncoming())
      .then(setInc, (e) => setErr(String(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function pull() {
    if (!inc) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api.fleetPull(inc.conflicts.length ? prefer : null);
      await Promise.all([ctx.refresh(), ctx.rescan(ctx.setup.fleet!.machine)]);
      if (!r.ok) {
        setErr(r.message);
        return;
      }
      props.onClose();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  }

  const conflicts = new Set(inc?.conflicts ?? []);
  // Git merges both sides line by line; only lines changed on both sides follow the choice.
  const after = itemsOf(ctx, (inc?.files ?? []).map((f) => f.path));
  const clashing = itemsOf(ctx, [...conflicts]);
  const n = inc?.commits.length ?? 0;
  return (
    <Modal
      wide
      width={1100}
      title={<>Pull from {inc?.upstream ?? "GitHub"}</>}
      onClose={props.onClose}
      closeDisabled={busy}
      footer={
        <>
          {err && <span className="status err small ellipsis" title={err}>{err}</span>}
          <div className="sp" />
          <button onClick={props.onClose} disabled={busy}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !inc || n === 0} onClick={pull}>
            {busy ? "Pulling…" : `Pull ${n} commit${n === 1 ? "" : "s"}`}
          </button>
        </>
      }
    >
      {!inc && !err && <p className="muted">Comparing with GitHub…</p>}
      {inc && n === 0 && <p className="muted">Nothing to pull: the repo already has every commit on {inc.upstream ?? "GitHub"}.</p>}
      {inc && n > 0 && (
        <>
          <div className="pull-commits">
            {inc.commits.map((c) => (
              <div key={c.id} className="pull-commit">
                <span className="mono muted">{c.short}</span>
                <span className="ellipsis">{c.subject}</span>
                <span className="muted small">
                  {c.author} · {relTime(c.time)}
                </span>
              </div>
            ))}
          </div>
          {inc.conflicts.length > 0 && (
            <div className="notice warn flush">
              You also changed <b>{itemsOf(ctx, inc.conflicts).join(", ")}</b> in commit{inc.unpushed === 1 ? "" : "s"} you have not pushed.
              Where both sides changed the same lines, which version wins?{" "}
              <span className="segmented choice">
                <button className={prefer === "mine" ? "seg active" : "seg"} onClick={() => setPrefer("mine")}
                  title="Keep your local version. GitHub's commits still land in History.">
                  Mine
                </button>
                <button className={prefer === "remote" ? "seg active" : "seg"} onClick={() => setPrefer("remote")}
                  title="Use GitHub's version. Your local commit stays in History, so you can get it back.">
                  GitHub's
                </button>
              </span>
            </div>
          )}
          {inc.files.length > 0 ? (
            <div className="diff-box">
              <DiffPane files={inc.files.map((f) => ({ path: f.path, left: f.before, right: f.after, binary: f.binary }))} leftLabel="Yours now" rightLabel={inc.upstream ?? "GitHub"} />
            </div>
          ) : (
            <p className="muted small">These commits change nothing under the skills and agents folders.</p>
          )}
          <div className="notice flush callout">
            <b>After Pull</b>
            <ul>
              {after.length > 0 ? (
                <li>
                  Deploy will update <b>{after.join(", ")}</b> on the machines that use {after.length === 1 ? "it" : "them"}.
                </li>
              ) : (
                <li>Nothing new to deploy.</li>
              )}
              {clashing.length > 0 && (
                <li>
                  Where you and GitHub changed the same lines of <b>{clashing.join(", ")}</b>, {prefer === "mine" ? "your version" : "GitHub's version"} is kept;
                  other changes from both sides are merged.
                </li>
              )}
              {inc.unpushed > 0 && (
                <li>
                  Your {inc.unpushed} unpushed commit{inc.unpushed === 1 ? " goes" : "s go"} on top of these, still unpushed.
                </li>
              )}
              <li>Nothing changes on the machines until you deploy.</li>
            </ul>
          </div>
        </>
      )}
    </Modal>
  );
}
