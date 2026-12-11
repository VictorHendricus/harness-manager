import { useEffect, useMemo, useState } from "react";
import { type CopyRef, type Setup, type SkillFile, api, relTime } from "../api";
import {
  FLEET,
  type ScanState,
  type SkillRow,
  copyKey,
  harnessNames,
  isEdited,
  locationLabel,
  machineLabel,
  skillDirs,
  skillRows,
  targetsText,
  variantLetter,
} from "../model";
import { DeleteSkillDialog } from "./DeleteSkill";
import { type FleetCtx, TargetPicker } from "./Fleet";
import { CodeEditor, DiffView } from "./Code";
import { Markdown } from "./Markdown";
import type { SkillSelection } from "./SkillsMatrix";

type Tab = "preview" | "edit" | "compare" | "files" | "copy";
const TABS: [Tab, string][] = [
  ["preview", "Preview"],
  ["edit", "Edit"],
  ["compare", "Compare"],
  ["files", "Files"],
  ["copy", "Copy to…"],
];

const refKey = (r: CopyRef) => copyKey(r.machine, r.copy.location);

function VariantChip({ v }: { v: number }) {
  return <span className={`mark-letter v${Math.min(v, 4)}`}>{variantLetter(v)}</span>;
}

export function SkillDetail(props: {
  setup: Setup;
  scans: Record<string, ScanState>;
  sel: SkillSelection;
  onSelect: (s: SkillSelection) => void;
  onRescan: (machine: string) => Promise<void>;
  onClose: () => void;
  fleet: FleetCtx;
}) {
  const { setup, scans, sel } = props;
  const row = useMemo(() => skillRows(setup, scans).find((r) => r.name === sel.name), [setup, scans, sel.name]);
  const [deleting, setDeleting] = useState(false);
  const current = row?.copies.find((c) => c.machine === sel.machine && c.copy.location === sel.location);

  const [tab, setTab] = useState<Tab>(() =>
    row?.repo && current && current.copy.tree_sha !== row.repo.copy.tree_sha ? "compare" : "preview");
  const [expanded, setExpanded] = useState(false);

  if (!row || !current) {
    return (
      <aside className="drawer">
        <div className="drawer-head">
          <h2>{sel.name}</h2>
          <button className="icon" onClick={props.onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <p className="muted pad">This copy no longer exists. Pick another from the table.</p>
      </aside>
    );
  }
  const { copy } = current;
  const loc = setup.locations.find((l) => l.id === copy.location);
  const others = row.copies.filter((c) => c !== current);

  return (
    <aside className={expanded ? "drawer expanded" : "drawer"}>
      <div className="drawer-head">
        <div className="min0">
          <h2>{copy.name}</h2>
          {copy.frontmatter?.description && <p className="description">{copy.frontmatter.description}</p>}
        </div>
        <div className="drawer-actions">
          <button onClick={() => setExpanded(!expanded)}>{expanded ? "Show matrix" : "Expand"}</button>
          <button className="icon danger-icon" onClick={() => setDeleting(true)} title="Delete this skill…" aria-label="Delete skill">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M2.5 4h11M6.5 4V2.5h3V4M4 4l.6 9h6.8L12 4M6.8 6.5v4M9.2 6.5v4" />
            </svg>
          </button>
          <button className="icon" onClick={props.onClose} aria-label="Close">
            ✕
          </button>
        </div>
      </div>
      {deleting && (
        <DeleteSkillDialog
          setup={setup}
          row={row}
          current={current}
          onClose={() => setDeleting(false)}
          onDeleted={async (deleted, allOk) => {
            await Promise.all([...new Set(deleted.map((c) => c.machine))].map(props.onRescan));
            const repoGone = deleted.some((c) => c.copy.location === FLEET);
            if (repoGone) await props.fleet.refresh();
            if (deleted.length === row.copies.length) props.onClose();
            if (repoGone && allOk) {
              props.fleet.open({ kind: "commit", message: `Remove ${row.name}` });
            }
          }}
        />
      )}

      <div className="copies">
        <div className="section-label">
          Copies <span className="muted">({row.copies.length})</span>
        </div>
        <div className="copy-list">
          {row.copies.map((c) => {
            const active = c === current;
            return (
              <button
                key={refKey(c)}
                className={active ? "copy-item active" : "copy-item"}
                onClick={() => props.onSelect({ name: row.name, machine: c.machine, location: c.copy.location })}
                title={c.copy.dir}
              >
                {row.repo ? (
                  c.copy.location === FLEET ? (
                    <span className="s repo" title="The repo copy">R</span>
                  ) : c.copy.tree_sha === row.repo.copy.tree_sha ? (
                    <span className="s ok" title="Matches the repo">✓</span>
                  ) : isEdited(c) ? (
                    <span className="s edited" title="Edited on this machine: differs from the repo">≠</span>
                  ) : (
                    <span className="s outdated" title="An older repo version: Deploy updates it">↻</span>
                  )
                ) : (
                  <VariantChip v={row.variants.get(c.copy.tree_sha) ?? 0} />
                )}
                <span className="copy-machine">{machineLabel(setup, c.machine)}</span>
                <span className="mono muted">{locationLabel(setup, c.copy.location)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="meta muted small">
        {machineLabel(setup, sel.machine)} · <span className="mono">{locationLabel(setup, copy.location)}</span> ·{" "}
        {loc ? <>read by {harnessNames(setup, loc)}</> : "fleet repo, not read by any harness"}
        {" · "}
        {copy.file_count} files · SKILL.md changed {relTime(copy.mtime)}
        {copy.real_dir && <> · symlink → <span className="mono">{copy.real_dir}</span></>}
      </div>

      <FleetPanel key={refKey(current) + copy.tree_sha} row={row} cur={current} ctx={props.fleet} onCompare={() => setTab("compare")} />

      {copy.managed_by && (
        <div className="notice warn">
          Managed by <b>{copy.managed_by}</b>. Your edits may be overwritten the next time it updates.
        </div>
      )}
      {copy.lints.length > 0 && (
        <ul className="notice err lints">
          {copy.lints.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      )}

      <div className="tabs">
        {TABS.map(([t, label]) => (
          <button key={t} className={tab === t ? "tab active" : "tab"} onClick={() => setTab(t)}>
            {label}
          </button>
        ))}
      </div>
      <div className="tab-body">
        {tab === "preview" && (
          <div className="pad-doc">
            <Markdown source={copy.content} />
          </div>
        )}
        {tab === "edit" && <EditTab key={refKey(current) + copy.md_sha} cur={current} onRescan={props.onRescan} />}
        {tab === "compare" && <CompareTab key={refKey(current)} cur={current} others={others} setup={setup} variants={row.variants} />}
        {tab === "files" && <FilesTab key={refKey(current) + copy.tree_sha} cur={current} />}
        {tab === "copy" && (
          <CopyTab setup={setup} scans={scans} cur={current} copies={row.copies} variants={row.variants} onRescan={props.onRescan} />
        )}
      </div>
    </aside>
  );
}

function EditTab({ cur, onRescan }: { cur: CopyRef; onRescan: (m: string) => Promise<void> }) {
  const [draft, setDraft] = useState(cur.copy.content);
  const [rev, setRev] = useState(0);
  const [status, setStatus] = useState<{ kind: "ok" | "err" | "busy"; text: string } | null>(null);
  const dirty = draft !== cur.copy.content;

  async function save() {
    setStatus({ kind: "busy", text: "Saving…" });
    try {
      const r = await api.writeSkillMd(cur.machine, cur.copy.location, cur.copy.name, draft, cur.copy.md_sha);
      if (r.status === "conflict") {
        setStatus({ kind: "err", text: "SKILL.md changed on the machine since the last scan. Rescan, then redo your edit." });
        return;
      }
      setStatus({ kind: "ok", text: `Saved. Old version backed up to ${r.backup ?? "(none)"}` });
      await onRescan(cur.machine);
    } catch (e) {
      setStatus({ kind: "err", text: String(e) });
    }
  }

  return (
    <div className="fill">
      <div className="toolbar">
        <button className="primary" disabled={!dirty || status?.kind === "busy"} onClick={save}>
          Save SKILL.md
        </button>
        <button
          disabled={!dirty}
          onClick={() => {
            setDraft(cur.copy.content);
            setRev((r) => r + 1);
          }}
        >
          Revert
        </button>
        {status && <span className={`status ${status.kind}`}>{status.text}</span>}
      </div>
      <CodeEditor key={rev} initial={draft} onChange={setDraft} />
    </div>
  );
}

function CompareTab(props: { cur: CopyRef; others: CopyRef[]; setup: Setup; variants: Map<string, number> }) {
  const { cur, others, setup, variants } = props;
  const repo = others.find((o) => o.copy.location === FLEET);
  const firstDiff =
    (repo && repo.copy.tree_sha !== cur.copy.tree_sha ? repo : undefined) ??
    others.find((o) => o.copy.tree_sha !== cur.copy.tree_sha) ??
    others[0];
  const [otherKey, setOtherKey] = useState(firstDiff ? refKey(firstDiff) : "");
  const other = others.find((o) => refKey(o) === otherKey);
  if (others.length === 0) return <p className="muted pad">This is the only copy.</p>;

  return (
    <div className="fill">
      <div className="toolbar">
        <span className="muted">Compare with</span>
        <select value={otherKey} onChange={(e) => setOtherKey(e.target.value)}>
          {others.map((o) => (
            <option key={refKey(o)} value={refKey(o)}>
              {variantLetter(variants.get(o.copy.tree_sha) ?? 0)} · {machineLabel(setup, o.machine)} ·{" "}
              {locationLabel(setup, o.copy.location)}
            </option>
          ))}
        </select>
      </div>
      {other &&
        (other.copy.tree_sha === cur.copy.tree_sha ? (
          <p className="muted pad">Identical: every file matches.</p>
        ) : other.copy.md_sha === cur.copy.md_sha ? (
          <p className="muted pad">SKILL.md is identical, but other files in the folder differ. Check the Files tab on each copy.</p>
        ) : (
          <>
            <div className="diff-labels small muted">
              <span>This copy</span>
              <span>
                {machineLabel(setup, other.machine)} · {locationLabel(setup, other.copy.location)}
              </span>
            </div>
            <DiffView left={cur.copy.content} right={other.copy.content} />
          </>
        ))}
    </div>
  );
}

function FilesTab({ cur }: { cur: CopyRef }) {
  const [files, setFiles] = useState<SkillFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    api
      .skillFiles(cur.machine, cur.copy.location, cur.copy.name)
      .then((f) => {
        setFiles(f);
        setOpen(f[0]?.path ?? null);
      })
      .catch((e) => setError(String(e)));
  }, [cur.machine, cur.copy.location, cur.copy.name]);

  if (error) return <div className="notice err">{error}</div>;
  if (!files) return <p className="muted pad">Loading…</p>;
  const f = files.find((x) => x.path === open);
  return (
    <div className="files">
      <ul className="file-list">
        {files.map((x) => (
          <li key={x.path}>
            <button className={open === x.path ? "file active" : "file"} onClick={() => setOpen(x.path)}>
              <span className="mono ellipsis">{x.path}</span>
              <span className="muted small">{(x.size / 1024).toFixed(1)} KB</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="fill">
        {f &&
          (f.content == null ? (
            <p className="muted pad">Binary or large file; not shown.</p>
          ) : (
            <CodeEditor key={f.path} initial={f.content} readOnly />
          ))}
      </div>
    </div>
  );
}

function CopyTab(props: {
  setup: Setup;
  scans: Record<string, ScanState>;
  cur: CopyRef;
  copies: CopyRef[];
  variants: Map<string, number>;
  onRescan: (m: string) => Promise<void>;
}) {
  const { setup, scans, cur, copies, variants } = props;
  const [armed, setArmed] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Record<string, { ok: boolean; text: string }>>({});
  const targets = skillDirs(setup, scans).filter((t) => !(t.machine === cur.machine && t.location.id === cur.copy.location));

  async function run(machine: string, location: string, existing: CopyRef | undefined) {
    const key = copyKey(machine, location);
    setBusy(key);
    setArmed(null);
    try {
      const r = await api.syncSkill({
        srcMachine: cur.machine,
        srcLocation: cur.copy.location,
        skill: cur.copy.name,
        dstMachine: machine,
        dstLocation: location,
        expectedTree: existing?.copy.tree_sha ?? null,
      });
      setMsgs((m) => ({
        ...m,
        [key]:
          r.status === "ok"
            ? { ok: true, text: r.backup ? `Done. Old version backed up to ${r.backup}` : "Done." }
            : { ok: false, text: "The target changed since the last scan. Rescan and try again." },
      }));
      if (r.status === "ok") await props.onRescan(machine);
    } catch (e) {
      setMsgs((m) => ({ ...m, [key]: { ok: false, text: String(e) } }));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="pad-doc">
      <p className="muted small">
        Copies the whole folder ({cur.copy.file_count} files) from{" "}
        <b>
          {machineLabel(setup, cur.machine)} · {locationLabel(setup, cur.copy.location)}
        </b>
        . The previous version on the target is backed up to <code>~/.local/state/harness-manager/backups/</code>.
      </p>
      <div className="targets">
        {targets.map((t) => {
          const key = copyKey(t.machine, t.location.id);
          const existing = copies.find((c) => c.machine === t.machine && c.copy.location === t.location.id);
          const state = !existing ? "missing" : existing.copy.tree_sha === cur.copy.tree_sha ? "identical" : "differs";
          return (
            <div key={key} className="target">
              <div className="target-what">
                {existing ? <VariantChip v={variants.get(existing.copy.tree_sha) ?? 0} /> : <span className="mark-none">–</span>}
                <span className="copy-machine">{machineLabel(setup, t.machine)}</span>
                <span className="mono muted ellipsis">{t.location.label}</span>
                {existing?.copy.managed_by && <span className="tag">{existing.copy.managed_by}</span>}
              </div>
              <div className="target-action">
                {state === "identical" ? (
                  <span className="muted small">Up to date</span>
                ) : busy === key ? (
                  <span className="muted small">Copying…</span>
                ) : armed === key ? (
                  <>
                    <button className="ghost" onClick={() => setArmed(null)}>
                      Cancel
                    </button>
                    <button className="danger" onClick={() => run(t.machine, t.location.id, existing)}>
                      {state === "missing" ? "Confirm add" : "Confirm overwrite"}
                    </button>
                  </>
                ) : (
                  <button onClick={() => setArmed(key)} disabled={busy !== null}>
                    {state === "missing" ? "Add" : "Overwrite"}
                  </button>
                )}
              </div>
              {msgs[key] && <div className={`status small target-msg ${msgs[key].ok ? "ok" : "err"}`}>{msgs[key].text}</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function FleetPanel(props: { row: SkillRow; cur: CopyRef; ctx: FleetCtx; onCompare: () => void }) {
  const { row, cur, ctx } = props;
  const { setup } = ctx;
  const [editing, setEditing] = useState<string[] | null | undefined>(undefined);
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  if (!setup.fleet) return null;
  const fleetMachine = setup.fleet.machine;

  async function step(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy(null);
    }
  }

  if (!row.repo) {
    return (
      <div className="fleet-panel">
        <span className="s local" />
        <span>Not in the fleet repo, so it is not synced between machines.</span>
        <div className="sp" />
        <button className="primary" onClick={() => ctx.open({ kind: "add", from: cur, row })}>
          Add to fleet…
        </button>
      </div>
    );
  }

  const repo = row.repo;
  const isRepo = cur.copy.location === FLEET && cur.machine === fleetMachine;
  const same = cur.copy.tree_sha === repo.copy.tree_sha;

  // Copy, commit and deploy in one confirmed step (the deploy dialog, preset to adopt this copy).
  const useEverywhere = () => ctx.open({ kind: "deploy", only: row.name, adopt: { machine: cur.machine, location: cur.copy.location } });

  const resetToRepo = () =>
    step("reset", async () => {
      setArmed(false);
      const r = await api.syncSkill({
        srcMachine: fleetMachine,
        srcLocation: FLEET,
        skill: row.name,
        dstMachine: cur.machine,
        dstLocation: cur.copy.location,
        expectedTree: cur.copy.tree_sha,
      });
      if (r.status === "conflict") {
        setMsg({ ok: false, text: "This copy changed since the last scan. Rescan and try again." });
        return;
      }
      setMsg({ ok: true, text: r.backup ? `Reset. Old version backed up to ${r.backup}` : "Reset." });
      await ctx.rescan(cur.machine);
    });

  const saveTargets = (t: string[] | null) =>
    step("targets", async () => {
      const r = await api.fleetSetTargets(row.name, t ?? []);
      if (r.status === "conflict") {
        setMsg({ ok: false, text: "The repo copy changed since the last scan. Rescan and try again." });
        return;
      }
      setEditing(undefined);
      await ctx.rescan(fleetMachine);
      await ctx.refresh();
      ctx.open({ kind: "commit", message: `Retarget ${row.name}: ${targetsText(setup, t)}`, deployOnly: row.name });
    });

  return (
    <div className={`fleet-panel${!same ? " warn" : ""}`}>
      <div className="fp-line">
        <span className="muted">Installs on</span>
        {editing === undefined ? (
          <>
            <b>{targetsText(setup, row.targets)}</b>
            <button className="link" onClick={() => setEditing(row.targets)}>
              Change
            </button>
          </>
        ) : (
          <>
            <TargetPicker setup={setup} value={editing} onChange={setEditing} />
            <button onClick={() => setEditing(undefined)}>Cancel</button>
            <button
              className="primary"
              disabled={busy !== null || (editing !== null && editing.length === 0)}
              onClick={() => saveTargets(editing)}
            >
              {busy === "targets" ? "Saving…" : "Save to repo…"}
            </button>
          </>
        )}
        <div className="sp" />
        <button onClick={() => ctx.open({ kind: "deploy", only: row.name })}>Deploy…</button>
      </div>
      <div className="fp-line">
        {isRepo ? (
          <span>
            <span className="s repo">R</span> This is the repo copy in <span className="mono">{ctx.status?.skills_path ?? "the repo"}</span>.
            Edits here take effect on machines after you commit and deploy.
          </span>
        ) : same ? (
          <span>
            <span className="s ok">✓</span> Matches the repo.
          </span>
        ) : !isEdited(cur) ? (
          <>
            <span>
              <span className="s outdated">↻</span> An older repo version: Deploy updates it.
            </span>
            <button className="link" onClick={props.onCompare}>
              Compare
            </button>
          </>
        ) : (
          <>
            <span>
              <span className="s edited">≠</span> Edited on {machineLabel(setup, cur.machine)}: differs from the repo.
            </span>
            <button className="link" onClick={props.onCompare}>
              Compare
            </button>
            <div className="sp" />
            <button className="primary" disabled={busy !== null} onClick={useEverywhere} title="Make this copy the repo version, commit it, and deploy it to every machine">
              Use this version everywhere…
            </button>
            {armed ? (
              <>
                <button className="ghost" onClick={() => setArmed(false)}>
                  Cancel
                </button>
                <button className="danger" disabled={busy !== null} onClick={resetToRepo}>
                  Confirm reset
                </button>
              </>
            ) : (
              <button disabled={busy !== null} onClick={() => setArmed(true)} title="Overwrite this copy with the repo version (backed up first)">
                {busy === "reset" ? "Resetting…" : "Reset to repo"}
              </button>
            )}
          </>
        )}
      </div>
      {repo.copy.frontmatter?.source && (
        <div className="fp-line">
          <span className="muted">From</span>
          <span className="mono">{repo.copy.frontmatter.source}</span>
          <span className="muted small">via skills.sh</span>
          <div className="sp" />
          <button
            onClick={() => ctx.open({ kind: "registry", source: repo.copy.frontmatter!.source!, only: row.name })}
            title="Fetch the source again and compare it with the version installed in the repo"
          >
            Check for updates…
          </button>
        </div>
      )}
      {!repo.copy.frontmatter?.source && (
        <div className="fp-line">
          <span className="muted">Source</span>
          <span className="muted small">not recorded, so updates are not checked</span>
          <div className="sp" />
          <button onClick={() => ctx.open({ kind: "track", name: row.name })} title="Record the GitHub repo this skill comes from, to check it for updates">
            Track upstream…
          </button>
        </div>
      )}
      {msg && <div className={`status small ${msg.ok ? "ok" : "err"}`}>{msg.text}</div>}
    </div>
  );
}
