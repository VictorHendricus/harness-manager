import { useState } from "react";
import { type InstructionFile, type Setup, api, relTime } from "../api";
import { type ScanState, harnessNames, inventoryOf, machineLabel } from "../model";
import { CodeEditor, DiffView } from "./Code";
import { Markdown } from "./Markdown";

interface Ref {
  machine: string;
  file: InstructionFile;
}
const refKey = (r: { machine: string; file: { location: string } }) => `${r.machine}\u0000${r.file.location}`;

export function InstructionsView(props: {
  setup: Setup;
  scans: Record<string, ScanState>;
  onRescan: (m: string) => Promise<void>;
}) {
  const { setup, scans } = props;
  const all: Ref[] = setup.machines.flatMap((m) =>
    (inventoryOf(scans[m.id])?.instructions ?? []).map((file) => ({ machine: m.id, file })),
  );
  const [selKey, setSelKey] = useState<string | null>(null);
  const sel = all.find((r) => refKey(r) === selKey) ?? all[0];

  return (
    <div className="split">
      <nav className="list">
        {setup.machines.map((m) => {
          const files = all.filter((r) => r.machine === m.id);
          const inv = inventoryOf(scans[m.id]);
          return (
            <section key={m.id}>
              <div className="section-label">{m.label}</div>
              {files.length === 0 && (
                <p className="muted small list-empty">{inv ? "No global instruction files" : "Not scanned"}</p>
              )}
              {files.map((r) => {
                const loc = setup.locations.find((l) => l.id === r.file.location)!;
                return (
                  <button
                    key={refKey(r)}
                    className={sel && refKey(sel) === refKey(r) ? "list-item active" : "list-item"}
                    onClick={() => setSelKey(refKey(r))}
                  >
                    <div className="mono">{loc.label}</div>
                    <div className="muted small">
                      ~{Math.round(r.file.size / 4).toLocaleString()} tokens · {harnessNames(setup, loc)}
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
        <InstructionDetail key={refKey(sel) + sel.file.sha} cur={sel} all={all} {...props} />
      ) : (
        <div className="empty">No instruction files found.</div>
      )}
    </div>
  );
}

function InstructionDetail(props: {
  setup: Setup;
  cur: Ref;
  all: Ref[];
  onRescan: (m: string) => Promise<void>;
}) {
  const { setup, cur, all } = props;
  const [tab, setTab] = useState<"preview" | "edit" | "compare">("preview");
  const [draft, setDraft] = useState(cur.file.content);
  const [rev, setRev] = useState(0);
  const [status, setStatus] = useState<{ kind: "ok" | "err" | "busy"; text: string } | null>(null);
  const others = all.filter((r) => r !== cur);
  const [otherKey, setOtherKey] = useState(others[0] ? refKey(others[0]) : "");
  const other = others.find((o) => refKey(o) === otherKey);
  const loc = setup.locations.find((l) => l.id === cur.file.location)!;
  const dirty = draft !== cur.file.content;

  async function save() {
    setStatus({ kind: "busy", text: "Saving…" });
    try {
      const r = await api.writeInstructions(cur.machine, cur.file.location, draft, cur.file.sha);
      if (r.status === "conflict") {
        setStatus({ kind: "err", text: "File changed on the machine since the last scan. Rescan, then redo your edit." });
        return;
      }
      setStatus({ kind: "ok", text: `Saved. Backup: ${r.backup ?? "none"}` });
      await props.onRescan(cur.machine);
    } catch (e) {
      setStatus({ kind: "err", text: String(e) });
    }
  }

  return (
    <section className="doc">
      <div className="drawer-head">
        <div className="min0">
          <h2>{loc.label}</h2>
          <div className="muted small" style={{ marginTop: 4 }}>
            {machineLabel(setup, cur.machine)} · read by {harnessNames(setup, loc)} · {(cur.file.size / 1024).toFixed(1)} KB · ~
            {Math.round(cur.file.size / 4).toLocaleString()} tokens · changed {relTime(cur.file.mtime)}
          </div>
        </div>
      </div>
      {cur.file.lints.length > 0 && (
        <ul className="notice err lints">
          {cur.file.lints.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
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
              <button
                disabled={!dirty}
                onClick={() => {
                  setDraft(cur.file.content);
                  setRev((r) => r + 1);
                }}
              >
                Revert
              </button>
              {status && <span className={`status ${status.kind}`}>{status.text}</span>}
            </div>
            <CodeEditor key={rev} initial={draft} onChange={setDraft} />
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
