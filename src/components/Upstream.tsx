import { useEffect, useMemo, useState } from "react";
import { type Outdated, type RegistryCandidate, type RegistryFetched, type UpstreamStatus, api } from "../api";
import { DiffView } from "./Code";
import { type FleetCtx, Modal } from "./Fleet";
import { Markdown } from "./Markdown";
import { sourceRepo } from "./Registry";

const STATUS_TEXT: Record<UpstreamStatus, string> = {
  current: "up to date",
  update: "update available",
  missing: "gone from source",
  error: "check failed",
};

const stripFrontmatter = (s: string) => s.replace(/^---\n[\s\S]*?\n---\n?/, "");

/** Repo SKILL.md next to the upstream one, or the upstream one rendered. */
function UpstreamPreview(props: { repo: string | undefined; upstream: RegistryCandidate; showDiff: boolean }) {
  const { repo, upstream } = props;
  if (props.showDiff && repo !== undefined) {
    return (
      <div className="up-diff">
        <div className="diff-labels small muted">
          <span>Repo</span>
          <span>Upstream</span>
        </div>
        <DiffView left={repo} right={upstream.content} />
      </div>
    );
  }
  return (
    <div className="reg-preview">
      {upstream.description && <p className="muted small">{upstream.description}</p>}
      {upstream.lints.map((l) => (
        <div key={l} className="notice warn flush small">
          {l}
        </div>
      ))}
      <Markdown source={stripFrontmatter(upstream.content)} />
    </div>
  );
}

function ViewToggle(props: { diff: boolean; onChange: (diff: boolean) => void }) {
  return (
    <div className="segmented">
      <button className={`seg${props.diff ? " active" : ""}`} onClick={() => props.onChange(true)}>
        Changes
      </button>
      <button className={`seg${props.diff ? "" : " active"}`} onClick={() => props.onChange(false)}>
        Upstream SKILL.md
      </button>
    </div>
  );
}

/* ---------------- check every tracked skill ---------------- */

export function UpdatesDialog(props: { ctx: FleetCtx; onClose: () => void }) {
  const { ctx } = props;
  const [results, setResults] = useState<Outdated[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<string | null>(null);
  const [diff, setDiff] = useState(true);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function check() {
    setBusy("check");
    setErr(null);
    setResults(null);
    try {
      const r = await api.registryOutdated();
      setResults(r);
      const updates = r.filter((o) => o.status === "update");
      setPicked(new Set(updates.map((o) => o.name)));
      setPreview((updates[0] ?? r[0])?.name ?? null);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(null);
    }
  }

  useEffect(() => {
    void check();
  }, []);

  const chosen = useMemo(() => results?.filter((o) => picked.has(o.name) && o.status === "update") ?? [], [results, picked]);
  const updates = results?.filter((o) => o.status === "update").length ?? 0;
  const unchecked = results?.filter((o) => o.status === "error" || o.status === "missing").length ?? 0;
  const sources = new Set(results?.map((o) => sourceRepo(o.source))).size;
  const defaultMessage = chosen.length ? `Update ${chosen.length <= 3 ? chosen.map((o) => o.name).join(", ") : `${chosen.length} skills`} from upstream` : "";
  const msg = message || defaultMessage;
  const shown = results?.find((o) => o.name === preview) ?? null;

  async function apply(commit: boolean) {
    setBusy(commit ? "commit" : "add");
    setErr(null);
    // Skills written to the repo so far: never offered again, even if a later step fails.
    const done = new Set<string>();
    const settle = () => setResults((rs) => rs?.map((o) => (done.has(o.name) ? { ...o, status: "current" as const } : o)) ?? null);
    const applied = () => (done.size ? `. Updated ${[...done].join(", ")}; commit it with Commit….` : "");
    try {
      const failed: string[] = [];
      for (const o of chosen) {
        const res = await api.registryImport({
          id: o.staging!,
          source: o.source,
          items: [{ name: o.name, expected_tree: o.repo_tree }],
          targets: o.targets,
        });
        for (const r of res) {
          if (r.ok) done.add(r.name);
          else failed.push(`${r.name}: ${r.message}`);
        }
      }
      await ctx.rescan(ctx.setup.fleet!.machine);
      await ctx.refresh();
      if (failed.length) {
        settle();
        setErr(`${failed.join("; ")}${applied()}`);
        return;
      }
      if (!commit) {
        props.onClose();
        return;
      }
      const c = await api.fleetCommit(msg, !!ctx.status?.upstream);
      await ctx.refresh();
      if (!c.ok) {
        setErr(`Updated in the repo, but the commit failed: ${c.message}`);
        return;
      }
      ctx.open({ kind: "deploy", only: chosen.length === 1 ? chosen[0].name : null });
    } catch (e) {
      settle();
      setErr(`${String(e)}${applied()}`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Modal
      wide
      title="Check tracked skills for updates"
      onClose={props.onClose}
      footer={
        <>
          {err && (
            <span className="status err small ellipsis" title={err}>
              {err}
            </span>
          )}
          <div className="sp" />
          {results && updates > 0 && (
            <>
              <button disabled={busy !== null || !chosen.length} onClick={() => apply(false)}>
                {busy === "add" ? "Updating…" : "Update in repo only"}
              </button>
              <button className="primary" disabled={busy !== null || !chosen.length || !msg.trim()} onClick={() => apply(true)}>
                {busy === "commit" ? "Working…" : "Commit & deploy…"}
              </button>
            </>
          )}
          {results && updates === 0 && (
            <button className="primary" onClick={props.onClose}>
              Close
            </button>
          )}
        </>
      }
    >
      {busy === "check" && (
        <p className="muted small">
          Fetching the source of every tracked skill into a staging folder on {ctx.setup.fleet?.machine}… nothing is installed yet.
        </p>
      )}
      {results && results.length === 0 && (
        <p className="muted">
          No skill in the repo records where it came from. Skills installed with <b>Install skills…</b> are tracked automatically; for
          others, open the skill and use <b>Track upstream…</b>.
        </p>
      )}
      {results && results.length > 0 && (
        <>
          <div className="reg-head">
            <span className="muted small">
              {results.length} tracked skill{results.length === 1 ? "" : "s"} from {sources} source{sources === 1 ? "" : "s"} ·{" "}
              <b>
                {updates
                  ? `${updates} update${updates === 1 ? "" : "s"} available`
                  : unchecked
                    ? "no updates found"
                    : "everything is up to date"}
              </b>
              {unchecked > 0 && <span className="reg-st error"> · {unchecked} could not be checked</span>}
            </span>
            <div className="sp" />
            <button className="link" disabled={busy !== null} onClick={() => void check()}>
              Check again
            </button>
          </div>
          <div className="reg-split">
            <div className="reg-list">
              {results.map((o) => (
                <div key={o.name} className={`reg-item${preview === o.name ? " on" : ""}`} onClick={() => setPreview(o.name)}>
                  <input
                    type="checkbox"
                    checked={picked.has(o.name) && o.status === "update"}
                    disabled={o.status !== "update"}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => {
                      const next = new Set(picked);
                      if (e.target.checked) next.add(o.name);
                      else next.delete(o.name);
                      setPicked(next);
                    }}
                  />
                  <div className="grow">
                    <div className="mono ellipsis">{o.name}</div>
                    <div className={`small reg-st ${o.status}`}>
                      {STATUS_TEXT[o.status]} · {sourceRepo(o.source)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
            <div className="up-pane">
              {!shown ? (
                <span className="muted small pad">Select a skill.</span>
              ) : !shown.upstream ? (
                <div className="reg-preview">
                  <div className="notice err flush small">{shown.message ?? "The source could not be checked."}</div>
                </div>
              ) : (
                <>
                  <div className="up-pane-head">
                    <span className="mono small ellipsis" title={shown.source}>
                      {shown.source}
                    </span>
                    <div className="sp" />
                    {shown.status === "update" && <ViewToggle diff={diff} onChange={setDiff} />}
                  </div>
                  <UpstreamPreview
                    key={shown.name}
                    repo={ctx.repo[shown.name]?.copy.content}
                    upstream={shown.upstream}
                    showDiff={diff && shown.status === "update"}
                  />
                </>
              )}
            </div>
          </div>
          {updates > 0 && (
            <>
              <p className="muted small">
                Updating replaces the repo copy with the upstream folder (the old one is backed up) and keeps the machines it installs on.
              </p>
              <div className="field-label">Commit message</div>
              <input className="text-input" value={msg} onChange={(e) => setMessage(e.target.value)} />
            </>
          )}
        </>
      )}
    </Modal>
  );
}

/* ---------------- record the source of an existing skill ---------------- */

export function TrackDialog(props: { ctx: FleetCtx; name: string; onClose: () => void }) {
  const { ctx, name } = props;
  const repo = ctx.repo[name];
  const [source, setSource] = useState("");
  const [fetched, setFetched] = useState<RegistryFetched | null>(null);
  const [matches, setMatches] = useState<boolean | null>(null);
  const [diff, setDiff] = useState(true);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const candidate = fetched?.skills.find((c) => c.name === name) ?? null;
  const msg = message || (fetched ? `Track ${name} from ${sourceRepo(fetched.source)}` : "");

  async function fetchSource() {
    const s = source.trim();
    if (!s) return;
    setBusy("fetch");
    setErr(null);
    setFetched(null);
    setMatches(null);
    try {
      const f = await api.registryFetch(s);
      setFetched(f);
      if (!f.skills.some((c) => c.name === name)) {
        const names = f.skills.map((c) => c.name);
        setErr(`${f.source} has no skill named ${name}. It has: ${names.slice(0, 8).join(", ")}${names.length > 8 ? "…" : ""}`);
        return;
      }
      const r = await api.registryAttach({ name, source: f.source, id: f.id, write: false });
      setMatches(r.matches);
      setDiff(!r.matches);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(null);
    }
  }

  async function track(commit: boolean) {
    if (!fetched) return;
    setBusy(commit ? "commit" : "save");
    setErr(null);
    try {
      await api.registryAttach({ name, source: fetched.source, id: fetched.id, write: true });
      await ctx.rescan(ctx.setup.fleet!.machine);
      await ctx.refresh();
      if (!commit) {
        props.onClose();
        return;
      }
      const c = await api.fleetCommit(msg, !!ctx.status?.upstream);
      await ctx.refresh();
      if (!c.ok) {
        setErr(`Recorded in the repo, but the commit failed: ${c.message}`);
        return;
      }
      ctx.open({ kind: "deploy", only: name });
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(null);
    }
  }

  const ready = candidate !== null && matches !== null;
  return (
    <Modal
      wide
      title={
        <>
          Track upstream for <span className="mono">{name}</span>
        </>
      }
      onClose={props.onClose}
      footer={
        <>
          {err && (
            <span className="status err small ellipsis" title={err}>
              {err}
            </span>
          )}
          <div className="sp" />
          {ready && (
            <>
              <button disabled={busy !== null} onClick={() => track(false)}>
                {busy === "save" ? "Saving…" : "Save to repo only"}
              </button>
              <button className="primary" disabled={busy !== null || !msg.trim()} onClick={() => track(true)}>
                {busy === "commit" ? "Working…" : "Commit & deploy…"}
              </button>
            </>
          )}
        </>
      }
    >
      <p className="muted small">
        Records where this skill comes from in <code>metadata.source</code>, so <b>Check for updates…</b> can compare it with new versions.
        The skill's files stay as they are.
      </p>
      <form
        className="reg-search"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void fetchSource();
        }}
      >
        <input
          className="text-input"
          autoFocus
          placeholder="owner/repo, owner/repo@skill or a GitHub URL"
          value={source}
          onChange={(e) => setSource(e.target.value)}
        />
        <button type="submit" className="primary" disabled={!source.trim() || busy !== null}>
          {busy === "fetch" ? "Fetching…" : "Fetch"}
        </button>
      </form>
      {busy === "fetch" && <p className="muted small">Downloading into a staging folder on {ctx.setup.fleet?.machine}… nothing is installed yet.</p>}
      {ready && (
        <>
          {matches ? (
            <div className="notice ok flush small">
              <b className="mono">{name}</b> is identical to the upstream copy in {fetched!.source}. It will show as up to date.
            </div>
          ) : (
            <div className="notice warn flush small">
              The repo copy differs from the upstream copy in {fetched!.source}. After tracking, <b>Check for updates…</b> offers the
              upstream version; until you take it, the repo keeps its own.
            </div>
          )}
          <div className="up-split">
            <div className="up-pane-head">
              <span className="mono small">{fetched!.source}</span>
              <div className="sp" />
              {!matches && <ViewToggle diff={diff} onChange={setDiff} />}
            </div>
            <UpstreamPreview repo={repo?.copy.content} upstream={candidate!} showDiff={diff && !matches} />
          </div>
          <div className="field-label">Commit message</div>
          <input className="text-input" value={msg} onChange={(e) => setMessage(e.target.value)} />
        </>
      )}
    </Modal>
  );
}
