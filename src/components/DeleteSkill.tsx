import { useState } from "react";
import { type CopyRef, type Setup, api } from "../api";
import { FLEET, type SkillRow, copyKey, locationLabel, machineLabel } from "../model";
import { Modal } from "./Fleet";

interface Outcome {
  copy: CopyRef;
  ok: boolean;
  message: string;
}

/** Choose which copies of a skill to delete. Each folder is backed up on its machine first. */
export function DeleteSkillDialog(props: {
  setup: Setup;
  row: SkillRow;
  /** The copy open in the drawer: ticked to begin with. */
  current: CopyRef;
  /** Called once the deletes are done. `deleted` are the copies that went; `allOk` is false if any failed. */
  onDeleted: (deleted: CopyRef[], allOk: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const { setup, row, current } = props;
  const [picked, setPicked] = useState<Set<string>>(new Set([copyKey(current.machine, current.copy.location)]));
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<Outcome[] | null>(null);

  const keyOf = (c: CopyRef) => copyKey(c.machine, c.copy.location);
  const chosen = row.copies.filter((c) => picked.has(keyOf(c)));
  const allPicked = chosen.length === row.copies.length;
  const repoCopy =row.copies.find((c) => c.copy.location === FLEET);
  const repoKept = !!repoCopy && !picked.has(keyOf(repoCopy)) && chosen.length > 0;

  function toggle(c: CopyRef) {
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(keyOf(c))) next.delete(keyOf(c));
      else next.add(keyOf(c));
      return next;
    });
  }

  async function run() {
    setBusy(true);
    const results = await Promise.all(
      chosen.map(async (c): Promise<Outcome> => {
        try {
          const r = await api.removeSkill(c.machine, c.copy.location, c.copy.name, c.copy.tree_sha);
          return r.status === "ok"
            ? { copy: c, ok: true, message: r.backup ? `backed up to ${r.backup}` : "deleted" }
            : { copy: c, ok: false, message: "changed since the last scan, so it was skipped. Rescan and try again." };
        } catch (e) {
          return { copy: c, ok: false, message: String(e) };
        }
      }),
    );
    const allOk = results.every((r) => r.ok);
    await props.onDeleted(results.filter((r) => r.ok).map((r) => r.copy), allOk);
    if (allOk) props.onClose();
    else setOutcomes(results);
    setBusy(false);
  }

  const where = (c: CopyRef) => (
    <>
      <b>{machineLabel(setup, c.machine)}</b> <span className="mono muted">{locationLabel(setup, c.copy.location)}</span>
    </>
  );

  return (
    <Modal
      width={560}
      title={<>Delete “{row.name}”</>}
      onClose={props.onClose}
      footer={
        outcomes ? (
          <>
            <div className="sp" />
            <button className="primary" onClick={props.onClose}>
              Close
            </button>
          </>
        ) : (
          <>
            <span className="muted small">
              {chosen.length} cop{chosen.length === 1 ? "y" : "ies"} selected
            </span>
            {row.copies.length > 1 && (
              <button
                className="link small"
                disabled={busy}
                onClick={() => setPicked(allPicked ? new Set() : new Set(row.copies.map(keyOf)))}
              >
                {allPicked ? "Deselect all" : "Select all"}
              </button>
            )}
            <div className="sp" />
            <button onClick={props.onClose}>Cancel</button>
            <button className="danger" disabled={busy || chosen.length === 0} onClick={run}>
              {busy ? "Deleting…" : `Delete ${chosen.length} cop${chosen.length === 1 ? "y" : "ies"}`}
            </button>
          </>
        )
      }
    >
      {outcomes ? (
        <>
          <p className="muted small">Some copies could not be deleted:</p>
          <div className="pick-grid">
            {outcomes.map((o) => (
              <div key={keyOf(o.copy)} className="pick-row">
                <span className={`s ${o.ok ? "ok" : "stray"}`}>{o.ok ? "✓" : "!"}</span>
                <div className="min0">
                  {where(o.copy)}
                  <div className={`small ${o.ok ? "muted" : "status err"}`}>{o.message}</div>
                </div>
              </div>
            ))}
          </div>
        </>
      ) : (
        <>
          <p className="muted small">
            Choose which copies to delete. Each folder is backed up to <code>~/.local/state/harness-manager/backups/</code> on its
            machine first.
          </p>
          <div className="pick-grid">
            {row.copies.map((c) => (
              <div key={keyOf(c)} className="pick-row">
                <label className="check grow">
                  <input type="checkbox" checked={picked.has(keyOf(c))} disabled={busy} onChange={() => toggle(c)} />
                  <span className="min0 ellipsis">{where(c)}</span>
                </label>
                {c === current && <span className="tag">this copy</span>}
                {c.copy.location === FLEET && <span className="tag warn">repo copy</span>}
                {c.copy.managed_by && <span className="tag" title="Managed by another tool, which may put it back">{c.copy.managed_by}</span>}
                {c.copy.real_dir && <span className="tag" title={`Symlink to ${c.copy.real_dir}: only the link is removed; the target is backed up`}>symlink</span>}
              </div>
            ))}
          </div>
          {repoKept && (
            <div className="notice warn flush">
              The repo copy is not selected, so the next Deploy will install this skill again. Tick it to delete the skill everywhere
              (the repo removal is a local commit).
            </div>
          )}
          <div className="muted small">Copies that changed on the machine since the last scan are skipped, with a message.</div>
        </>
      )}
    </Modal>
  );
}
