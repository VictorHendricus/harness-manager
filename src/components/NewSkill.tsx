import { useMemo, useState } from "react";
import { type CreateResult, type Setup, api } from "../api";
import { FLEET, type ScanState, copyKey, harnessInstalled, inventoryOf, machineLabel, machineSlot, skillRows } from "../model";
import { Modal } from "./Fleet";

const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 1024;

const TEMPLATE = `# Skill title

What the agent should do, step by step:

1.
2.
`;

export interface Option {
  machine: string;
  location: string;
  label: string;
  /** Harnesses that read this folder. */
  by: string;
}

/** Folders a new skill can go in: those an installed harness reads, plus the fleet repo. */
export function optionsFor(setup: Setup, scans: Record<string, ScanState>): { machine: string; opts: Option[] }[] {
  const groups: { machine: string; opts: Option[] }[] = [];
  for (const m of setup.machines) {
    const inv = inventoryOf(scans[m.id]);
    if (!inv) continue;
    const installed = setup.harnesses.filter((h) => harnessInstalled(inv, h));
    const opts: Option[] = [];
    for (const l of setup.locations) {
      if (l.kind !== "skills_dir") continue;
      const readers = l.consumers.filter((c) => installed.some((h) => h.id === c.harness));
      if (readers.length === 0) continue;
      const names = readers.map((c) => installed.find((h) => h.id === c.harness)!.name);
      opts.push({ machine: m.id, location: l.id, label: l.label, by: names.join(", ") });
    }
    if (setup.fleet?.machine === m.id) {
      opts.push({ machine: m.id, location: FLEET, label: `~/${setup.fleet.skills_rel}`, by: "synced to machines on Deploy" });
    }
    if (opts.length) groups.push({ machine: m.id, opts });
  }
  return groups;
}

export function NewSkillDialog(props: {
  setup: Setup;
  scans: Record<string, ScanState>;
  /** Called with the copies that were created, once they are on disk. */
  onCreated: (name: string, created: CreateResult[]) => Promise<void>;
  onClose: () => void;
}) {
  const { setup, scans } = props;
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState(TEMPLATE);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<CreateResult[]>([]);

  const groups = useMemo(() => optionsFor(setup, scans), [setup, scans]);
  const existing = useMemo(() => {
    const row = skillRows(setup, scans).find((r) => r.name === name);
    return new Set((row?.copies ?? []).map((c) => copyKey(c.machine, c.copy.location)));
  }, [setup, scans, name]);

  const nameProblem =
    name === ""
      ? null
      : name.length > MAX_NAME
        ? `At most ${MAX_NAME} characters`
        : !NAME_RE.test(name)
          ? "Use lowercase letters, digits and single dashes"
          : null;
  const chosen = groups.flatMap((g) => g.opts).filter((o) => picked.has(copyKey(o.machine, o.location)) && !existing.has(copyKey(o.machine, o.location)));
  const descTooLong = description.length > MAX_DESCRIPTION;
  const ready = name !== "" && !nameProblem && description.trim() !== "" && !descTooLong && chosen.length > 0 && !busy;

  function toggle(o: Option) {
    const k = copyKey(o.machine, o.location);
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  }

  async function create() {
    setBusy(true);
    setError(null);
    setFailed([]);
    try {
      const results = await api.createSkill({
        name,
        description,
        body,
        targets: chosen.map((o) => ({ machine: o.machine, location: o.location })),
      });
      const created = results.filter((r) => r.ok);
      const bad = results.filter((r) => !r.ok);
      if (created.length > 0) await props.onCreated(name, created);
      if (bad.length === 0) props.onClose();
      else {
        setFailed(bad);
        // Do not retry what already worked.
        setPicked((p) => {
          const next = new Set(p);
          created.forEach((r) => next.delete(copyKey(r.machine, r.location)));
          return next;
        });
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const where = (r: CreateResult) =>
    `${machineLabel(setup, r.machine)} · ${r.location === FLEET ? `~/${setup.fleet?.skills_rel}` : (setup.locations.find((l) => l.id === r.location)?.label ?? r.location)}`;

  return (
    <Modal
      width={680}
      title="New skill"
      onClose={props.onClose}
      footer={
        <>
          <span className={`status small ${chosen.length ? "ok" : "busy"}`}>
            {chosen.length ? `Will create ${chosen.length} cop${chosen.length === 1 ? "y" : "ies"}` : "Pick where to install it"}
          </span>
          <div className="sp" />
          <button onClick={props.onClose}>{failed.length ? "Close" : "Cancel"}</button>
          <button className="primary" disabled={!ready} onClick={create}>
            {busy ? "Creating…" : "Create skill"}
          </button>
        </>
      }
    >
      <p className="muted small">
        Creates <code>&lt;name&gt;/SKILL.md</code> in each folder you tick. You can edit it afterwards like any other skill.
      </p>
      <div className="row2">
        <div>
          <div className="field-label">Name</div>
          <input
            className="text-input mono"
            value={name}
            onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, "-"))}
            placeholder="release-notes"
            spellCheck={false}
            autoFocus
          />
          <div className={`hint${nameProblem ? " bad" : ""}`}>{nameProblem ?? "lowercase, digits and dashes"}</div>
        </div>
        <div>
          <div className="field-label">Description</div>
          <input
            className="text-input"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Draft release notes from merged PRs since the last tag."
          />
          <div className={`hint${descTooLong ? " bad" : ""}`}>
            {descTooLong ? `${description.length} characters; the limit is ${MAX_DESCRIPTION}` : "When the agent should use it. Shown in the skill list."}
          </div>
        </div>
      </div>
      <div className="field-label">Instructions (SKILL.md body)</div>
      <textarea className="text-area mono" value={body} onChange={(e) => setBody(e.target.value)} spellCheck={false} rows={8} />
      <div className="field-label">Install on</div>
      {groups.length === 0 ? (
        <div className="notice flush muted">No machine has been scanned yet, or none has a harness installed.</div>
      ) : (
        <div className="pick-grid">
          {groups.map((g) => (
            <div key={g.machine} className="pick-row">
              <span className={`pick-machine ${machineSlot(setup, g.machine)}`}>{machineLabel(setup, g.machine)}</span>
              <div className="pick-opts">
                {g.opts.map((o) => {
                  const k = copyKey(o.machine, o.location);
                  const taken = existing.has(k);
                  return (
                    <label key={k} className="check" title={taken ? "A skill with this name is already there" : undefined}>
                      <input type="checkbox" checked={picked.has(k) && !taken} disabled={taken || busy} onChange={() => toggle(o)} />
                      <span className="mono">{o.label}</span>
                      <span className="muted small">{taken ? "already has it" : o.by}</span>
                      {o.location === FLEET && <span className="tag">fleet repo</span>}
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="muted small">Folders that do not exist yet are created. An existing skill is never overwritten.</div>
      {error && <div className="notice err flush">{error}</div>}
      {failed.length > 0 && (
        <ul className="notice err flush lints">
          {failed.map((r) => (
            <li key={copyKey(r.machine, r.location)}>
              {where(r)}: {r.message}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
