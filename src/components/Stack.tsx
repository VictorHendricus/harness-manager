import { useEffect, useMemo, useState } from "react";
import { type Setup, type StackPreview, api } from "../api";
import { type ScanState, type SkillRow, skillRows } from "../model";
import { FolderPicker, Outcomes, type Outcome, SkillList, plural, settle, sourceOf, useAddPlan, useBatch } from "./BulkSkills";
import { type FleetCtx, Modal } from "./Fleet";

/** Matches the backend's limit on the file (64 MB of skills, base64, plus the JSON). */
const MAX_FILE = Math.floor((64 << 20) / 3) * 4 + (8 << 20);

const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** Save the selected skills, files and all, into one `.skillstack` file to send to someone. */
export function ShareStackDialog(props: { setup: Setup; rows: SkillRow[]; onClose: () => void }) {
  const { setup, rows } = props;
  const [name, setName] = useState(rows.length === 1 ? rows[0].name : "My skills");
  const [note, setNote] = useState("");
  const [path, setPath] = useState("");
  const [pathEdited, setPathEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ path: string; bytes: number } | null>(null);

  useEffect(() => {
    if (pathEdited) return;
    let live = true;
    void api.stackDefaultPath(name).then((p) => live && setPath(p));
    return () => {
      live = false;
    };
  }, [name, pathEdited]);

  async function save() {
    setBusy(true);
    setErr(null);
    try {
      const items = rows.map((r) => {
        const src = sourceOf(r);
        return { machine: src.machine, location: src.copy.location, skill: r.name };
      });
      setSaved(await api.stackExport({ name: name.trim(), note: note.trim(), items, path: path.trim() }));
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      width={620}
      title={<>Share {plural(rows.length, "skill")} as a stack</>}
      onClose={() => !busy && props.onClose()}
      footer={
        saved ? (
          <>
            <button onClick={() => void api.stackReveal(saved.path).catch((e) => setErr(String(e)))}>Show in folder</button>
            {err && <span className="status err small ellipsis" title={err}>{err}</span>}
            <div className="sp" />
            <button className="primary" onClick={props.onClose}>
              Done
            </button>
          </>
        ) : (
          <>
            {err && <span className="status err small ellipsis" title={err}>{err}</span>}
            <div className="sp" />
            <button disabled={busy} onClick={props.onClose}>
              Cancel
            </button>
            <button className="primary" disabled={busy || !name.trim() || !path.trim()} onClick={save}>
              {busy ? "Saving…" : "Save stack"}
            </button>
          </>
        )
      }
    >
      {saved ? (
        <>
          <p>
            Saved <b>{plural(rows.length, "skill")}</b> ({size(saved.bytes)}) to
          </p>
          <div className="mono stack-path">{saved.path}</div>
          <p className="muted small">
            Send the file any way you like. The other person opens it with <b>Install stack…</b> in Harness Manager, reviews the skills
            and picks where to install them.
          </p>
        </>
      ) : (
        <>
          <SkillList setup={setup} rows={rows} sources />
          <div className="field-label">Name</div>
          <input className="text-input" autoFocus value={name} onChange={(e) => setName(e.target.value)} disabled={busy} />
          <div className="field-label">Note for the recipient (optional)</div>
          <textarea
            className="text-area short"
            rows={3}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            disabled={busy}
            placeholder="What these skills are for, how to use them…"
          />
          <div className="field-label">Save to</div>
          <input
            className="text-input mono"
            value={path}
            onChange={(e) => {
              setPath(e.target.value);
              setPathEdited(true);
            }}
            disabled={busy}
            spellCheck={false}
          />
          <div className="notice warn flush small">
            The file holds every file in these skill folders (except dotfiles). Check them for keys, tokens or private notes before you
            send it.
          </div>
        </>
      )}
    </Modal>
  );
}

/** Open a `.skillstack` file, review its skills, and install them into folders on any machine. */
export function InstallStackDialog(props: { setup: Setup; scans: Record<string, ScanState>; fleet: FleetCtx; onClose: () => void }) {
  const { setup, scans } = props;
  const [file, setFile] = useState<{ content: string; stack: StackPreview } | null>(null);
  const [reading, setReading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [shown, setShown] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [overwrite, setOverwrite] = useState(false);
  const { setProgress, outcomes, finish, close, busy } = useBatch(props.onClose);

  const rows = useMemo(() => new Map(skillRows(setup, scans).map((r) => [r.name, r])), [setup, scans]);
  const skills = file?.stack.skills ?? [];
  const wants = useMemo(
    () => skills.filter((s) => chosen.has(s.name)).map((s) => ({ name: s.name, tree: s.tree, copies: rows.get(s.name)?.copies ?? [] })),
    [skills, chosen, rows],
  );
  const { groups, plan, spread } = useAddPlan(setup, scans, wants, picked, overwrite);

  async function open(f: File) {
    setReading(true);
    setErr(null);
    try {
      if (f.size > MAX_FILE) throw `it is ${size(f.size)}; a stack holds at most 64 MB of skills`;
      const content = await f.text();
      const stack = await api.stackRead(content);
      setFile({ content, stack });
      setChosen(new Set(stack.skills.map((s) => s.name)));
      setShown(stack.skills[0]?.name ?? null);
    } catch (e) {
      setErr(`${f.name}: ${String(e)}`);
    } finally {
      setReading(false);
    }
  }

  async function install() {
    if (!file) return;
    setProgress("");
    let written: Outcome[];
    try {
      written = await api.stackInstall(
        file.content,
        plan.map((p) => ({ skill: p.skill, machine: p.machine, location: p.location, expected_tree: p.existing?.copy.tree_sha ?? null })),
      );
    } catch (e) {
      written = plan.map((p) => ({ skill: p.skill, machine: p.machine, location: p.location, ok: false, message: String(e) }));
    }
    const results = spread(written);
    const names = wants.map((w) => w.name).join(", ");
    finish(results, await settle(props.fleet, results, `Add ${names} from stack "${file.stack.name}"`));
  }

  const preview = skills.find((s) => s.name === shown) ?? null;
  const statusOf = (name: string, tree: string) => {
    const copies = rows.get(name)?.copies ?? [];
    if (!copies.length) return { cls: "new", text: "new" };
    return copies.some((c) => c.copy.tree_sha === tree)
      ? { cls: "", text: `installed in ${plural(copies.length, "folder")}` }
      : { cls: "update", text: "a different version is installed" };
  };

  return (
    <Modal
      wide
      title={file ? <>Install stack “{file.stack.name}”</> : "Install a skill stack"}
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
            {err && <span className="status err small ellipsis" title={err}>{err}</span>}
            {file && !err && (
              <span className="muted small">{plan.length ? `Will write ${plural(plan.length, "skill folder")}` : "Tick the folders to install into"}</span>
            )}
            <div className="sp" />
            <button disabled={busy} onClick={close}>
              Cancel
            </button>
            {file && (
              <button className="primary" disabled={busy || plan.length === 0} onClick={install}>
                {busy ? "Installing…" : "Install"}
              </button>
            )}
          </>
        )
      }
    >
      {outcomes ? (
        <Outcomes setup={setup} outcomes={outcomes} />
      ) : !file ? (
        <>
          <p className="muted small">
            A <span className="mono">.skillstack</span> file holds one or more skills, saved with <b>Share…</b> from the skill list. Pick
            the file someone sent you; nothing is installed until you review it and choose where it goes.
          </p>
          <label className="stack-drop">
            <input
              type="file"
              accept=".skillstack,.json,application/json"
              disabled={reading}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void open(f);
              }}
            />
            <span>{reading ? "Reading…" : "Choose a .skillstack file…"}</span>
          </label>
        </>
      ) : (
        <>
          {file.stack.note && <div className="stack-note">{file.stack.note}</div>}
          <div className="notice warn flush small">
            Skills are instructions your agents follow, and may include scripts they run. Read them before installing a stack from
            someone you do not trust.
          </div>
          <div className="reg-split stack-split">
            <div className="reg-list">
              {skills.map((s) => {
                const st = statusOf(s.name, s.tree);
                return (
                  <div key={s.name} className={`reg-item${shown === s.name ? " on" : ""}`} onClick={() => setShown(s.name)}>
                    <input
                      type="checkbox"
                      checked={chosen.has(s.name)}
                      disabled={busy}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => {
                        const next = new Set(chosen);
                        if (e.target.checked) next.add(s.name);
                        else next.delete(s.name);
                        setChosen(next);
                      }}
                    />
                    <div className="grow min0">
                      <div className="mono ellipsis">
                        {s.name}
                        {s.lints.length > 0 && <span className="tag err">{s.lints.length}</span>}
                      </div>
                      <div className={`small reg-st ${st.cls}`}>
                        {st.text} · {plural(s.files.length, "file")}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="reg-preview">
              {preview && (
                <>
                  {preview.description && <p className="muted small">{preview.description}</p>}
                  {preview.lints.map((l) => (
                    <div key={l} className="notice warn flush small">
                      {l}
                    </div>
                  ))}
                  <details className="stack-files">
                    <summary className="muted small">
                      {plural(preview.files.length, "file")}, {size(preview.bytes)}
                    </summary>
                    <ul className="mono small">
                      {preview.files.map((f) => (
                        <li key={f}>{f}</li>
                      ))}
                    </ul>
                  </details>
                  {/* Plain text: the file is untrusted, and this is exactly what agents will read. */}
                  <pre className="stack-md">{preview.content}</pre>
                </>
              )}
            </div>
          </div>
          <div className="field-label">Install into</div>
          {wants.length === 0 ? (
            <div className="notice flush muted">Tick at least one skill.</div>
          ) : groups.length === 0 ? (
            <div className="notice flush muted">No machine has been scanned yet, or none has a harness installed.</div>
          ) : (
            <FolderPicker setup={setup} groups={groups} picked={picked} onChange={setPicked} busy={busy} />
          )}
          <label className="check small">
            <input type="checkbox" checked={overwrite} disabled={busy} onChange={(e) => setOverwrite(e.target.checked)} />
            Overwrite copies that differ (they are backed up first)
          </label>
        </>
      )}
    </Modal>
  );
}
