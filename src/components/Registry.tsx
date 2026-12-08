import { useEffect, useMemo, useState } from "react";
import { type RegistryCandidate, type RegistryFetched, type RegistryHit, api } from "../api";
import { type FleetCtx, Modal, TargetPicker } from "./Fleet";
import { Markdown } from "./Markdown";

/** `owner/repo`, whatever form the source was given in (URL, `@skill` suffix, `.git`). */
export function sourceRepo(s: string): string {
  return s
    .trim()
    .replace(/^https?:\/\/github\.com\//, "")
    .replace(/\.git$/, "")
    .replace(/\/$/, "")
    .split("@")[0]
    .toLowerCase();
}

type Status = "new" | "current" | "update" | "replace";
const STATUS_TEXT: Record<Status, string> = {
  new: "new",
  current: "installed, up to date",
  update: "update available",
  replace: "replaces repo copy",
};

function statusOf(ctx: FleetCtx, source: string, c: RegistryCandidate): Status {
  const repo = ctx.repo[c.name];
  if (!repo) return "new";
  const fm = repo.copy.frontmatter;
  if (!fm?.source || sourceRepo(fm.source) !== sourceRepo(source)) return "replace";
  return fm.source_tree === c.tree ? "current" : "update";
}

const looksLikeSource = (q: string) => /^[\w.-]+\/[\w.-]+/.test(q.trim()) || /^https?:\/\//.test(q.trim());

const stripFrontmatter = (s: string) => s.replace(/^---\n[\s\S]*?\n---\n?/, "");

export function RegistryDialog(props: { ctx: FleetCtx; source?: string; only?: string; onClose: () => void }) {
  const { ctx } = props;
  const [query, setQuery] = useState(props.source ?? "");
  const [hits, setHits] = useState<RegistryHit[] | null>(null);
  // The query that produced `hits`, restored when going back from a review.
  const [searched, setSearched] = useState("");
  const [fetched, setFetched] = useState<RegistryFetched | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<string | null>(null);
  const [targets, setTargets] = useState<string[] | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function search() {
    setBusy("search");
    setErr(null);
    try {
      const res = await api.registrySearch(query);
      setHits(res);
      setSearched(query);
      clearReview();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(null);
    }
  }

  function clearReview() {
    setFetched(null);
    setPicked(new Set());
    setPreview(null);
    setTargets(null);
    setMessage("");
  }

  function backToResults() {
    clearReview();
    setErr(null);
    setQuery(searched);
  }

  async function fetchSource(source: string, only?: string) {
    setBusy("fetch");
    setErr(null);
    setFetched(null);
    try {
      const f = await api.registryFetch(source);
      setFetched(f);
      const want = only
        ? f.skills.filter((c) => c.name === only)
        : f.skills.length === 1
          ? f.skills
          : f.skills.filter((c) => statusOf(ctx, f.source, c) === "update");
      setPicked(new Set(want.map((c) => c.name)));
      // Updating one skill keeps its current targets.
      const existing = want.length === 1 ? ctx.repo[want[0].name]?.copy.frontmatter?.machines : null;
      if (existing?.length) setTargets(existing);
      setPreview(want[0]?.name ?? f.skills[0]?.name ?? null);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(null);
    }
  }

  useEffect(() => {
    if (props.source) void fetchSource(props.source, props.only);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const chosen = useMemo(() => fetched?.skills.filter((c) => picked.has(c.name)) ?? [], [fetched, picked]);
  const defaultMessage = fetched
    ? `${chosen.some((c) => ctx.repo[c.name]) ? "Update" : "Install"} ${chosen.length === 1 ? chosen[0].name : `${chosen.length} skills`} from ${sourceRepo(fetched.source)}`
    : "";
  const msg = message || defaultMessage;
  const empty = targets !== null && targets.length === 0;

  async function install(commit: boolean) {
    if (!fetched) return;
    setBusy(commit ? "commit" : "add");
    setErr(null);
    try {
      const res = await api.registryImport({
        id: fetched.id,
        source: fetched.source,
        items: chosen.map((c) => ({ name: c.name, expected_tree: ctx.repo[c.name]?.copy.tree_sha ?? null })),
        targets: targets ?? [],
      });
      await ctx.rescan(ctx.setup.fleet!.machine);
      await ctx.refresh();
      const failed = res.filter((r) => !r.ok);
      if (failed.length) {
        setErr(failed.map((r) => `${r.name}: ${r.message}`).join("; "));
        return;
      }
      if (!commit) {
        props.onClose();
        return;
      }
      const c = await api.fleetCommit(msg, !!ctx.status?.upstream);
      await ctx.refresh();
      if (!c.ok) {
        setErr(`Added to the repo, but the commit failed: ${c.message}`);
        return;
      }
      ctx.open({ kind: "deploy", only: chosen.length === 1 ? chosen[0].name : null });
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(null);
    }
  }

  const shown = fetched?.skills.find((c) => c.name === preview) ?? null;
  const isSource = looksLikeSource(query);

  return (
    <Modal
      wide
      title="Install skills"
      onClose={props.onClose}
      footer={
        <>
          {err && (
            <span className="status err small ellipsis" title={err}>
              {err}
            </span>
          )}
          <div className="sp" />
          {fetched && (
            <>
              <button disabled={busy !== null || !chosen.length || empty} onClick={() => install(false)}>
                {busy === "add" ? "Adding…" : "Add to repo only"}
              </button>
              <button className="primary" disabled={busy !== null || !chosen.length || empty || !msg.trim()} onClick={() => install(true)}>
                {busy === "commit" ? "Working…" : "Commit & deploy…"}
              </button>
            </>
          )}
        </>
      }
    >
      <form
        className="reg-search"
        onSubmit={(e) => {
          e.preventDefault();
          if (!query.trim() || busy) return;
          if (isSource) void fetchSource(query.trim());
          else void search();
        }}
      >
        <input
          className="text-input"
          autoFocus
          placeholder="Search skills.sh, or enter owner/repo"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="submit" className={isSource ? "primary" : undefined} disabled={!query.trim() || busy !== null}>
          {busy === "search" ? "Searching…" : busy === "fetch" ? "Fetching…" : isSource ? "Fetch" : "Search"}
        </button>
      </form>

      {busy === "fetch" && <p className="muted small">Downloading into a staging folder on {ctx.setup.fleet?.machine}… nothing is installed yet.</p>}

      {!fetched && busy !== "fetch" && hits && (
        <div className="reg-hits">
          {hits.length === 0 && <div className="muted small">No skills found.</div>}
          {hits.map((h) => {
            const inRepo = ctx.repo[h.skill];
            return (
              <div key={`${h.source}@${h.skill}`} className="reg-hit">
                <div className="grow">
                  <b className="mono">{h.skill}</b> <span className="muted small">{h.source}</span>
                  {inRepo && <span className="tag">in repo</span>}
                </div>
                <span className="muted small num">{h.installs}</span>
                {h.url && (
                  <button className="link small" onClick={() => void api.openUrl(h.url!).catch(() => {})}>
                    skills.sh
                  </button>
                )}
                <button
                  onClick={() => {
                    setQuery(h.source);
                    void fetchSource(h.source, h.skill);
                  }}
                  disabled={busy !== null}
                >
                  Review…
                </button>
              </div>
            );
          })}
        </div>
      )}

      {!fetched && !hits && busy === null && (
        <p className="muted small">
          Uses the <span className="mono">skills</span> CLI from skills.sh on {ctx.setup.fleet?.machine}. Fetching downloads the source into a
          staging folder for review. Chosen skills are copied into <span className="mono">{ctx.status?.skills_path ?? "the repo"}</span> with
          their source recorded in <code>metadata.source</code>, then deployed like any other fleet skill.{" "}
          <button className="link" onClick={() => ctx.open({ kind: "stack" })}>
            Install from a .skillstack file instead…
          </button>
        </p>
      )}

      {fetched && (
        <>
          <div className="reg-head">
            {hits && (
              <button className="link small" disabled={busy !== null} onClick={backToResults}>
                ← Back to results
              </button>
            )}
            <span className="muted small">
              <b className="mono">{fetched.source}</b> · {fetched.skills.length} skill{fetched.skills.length === 1 ? "" : "s"}
            </span>
            <div className="sp" />
            {fetched.skills.length > 1 && (
              <>
                <button className="link" onClick={() => setPicked(new Set(fetched.skills.filter((c) => statusOf(ctx, fetched.source, c) !== "current").map((c) => c.name)))}>
                  Select all
                </button>
                <button className="link" onClick={() => setPicked(new Set())}>
                  None
                </button>
              </>
            )}
          </div>
          <div className="reg-split">
            <div className="reg-list">
              {fetched.skills.map((c) => {
                const st = statusOf(ctx, fetched.source, c);
                return (
                  <div key={c.name} className={`reg-item${preview === c.name ? " on" : ""}`} onClick={() => setPreview(c.name)}>
                    <input
                      type="checkbox"
                      checked={picked.has(c.name)}
                      disabled={st === "current"}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => {
                        const next = new Set(picked);
                        if (e.target.checked) next.add(c.name);
                        else next.delete(c.name);
                        setPicked(next);
                      }}
                    />
                    <div className="grow">
                      <div className="mono ellipsis">
                        {c.name}
                        {c.lints.length > 0 && <span className="tag err">{c.lints.length}</span>}
                      </div>
                      <div className={`small reg-st ${st}`}>
                        {STATUS_TEXT[st]} · {c.files} file{c.files === 1 ? "" : "s"}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="reg-preview">
              {shown ? (
                <>
                  {shown.description && <p className="muted small">{shown.description}</p>}
                  {shown.lints.map((l) => (
                    <div key={l} className="notice warn flush small">
                      {l}
                    </div>
                  ))}
                  {statusOf(ctx, fetched.source, shown) === "replace" && (
                    <div className="notice warn flush small">
                      The repo already has a <span className="mono">{shown.name}</span>
                      {ctx.repo[shown.name]?.copy.frontmatter?.source ? ` from ${ctx.repo[shown.name].copy.frontmatter!.source}` : " that did not come from this source"}.
                      Installing replaces it (a backup is kept).
                    </div>
                  )}
                  <Markdown source={stripFrontmatter(shown.content)} />
                </>
              ) : (
                <span className="muted small">Select a skill to preview its SKILL.md.</span>
              )}
            </div>
          </div>
          <div className="field-label">Install on</div>
          <TargetPicker setup={ctx.setup} value={targets} onChange={setTargets} />
          <div className="field-label">Commit message</div>
          <input className="text-input" value={msg} onChange={(e) => setMessage(e.target.value)} />
        </>
      )}
    </Modal>
  );
}
