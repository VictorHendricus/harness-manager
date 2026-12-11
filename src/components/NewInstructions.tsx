import { useId, useRef, useState } from "react";
import { type Location, type Setup, api } from "../api";
import { type ScanState, copyKey, harnessInstalled, inventoryOf, machineLabel, machineSlot } from "../model";
import { Modal } from "./Fleet";

type Destination = { key: string; machine: string; location: Location; readers: string };
export type CreatedInstruction = { key: string; sha: string };

function destinationsFor(setup: Setup, scans: Record<string, ScanState>) {
  return setup.machines.flatMap((m) => {
    const inv = inventoryOf(scans[m.id]);
    if (!inv) return [];
    const installed = setup.harnesses.filter((h) => harnessInstalled(inv, h));
    return setup.locations.flatMap((location): Destination[] => {
      if (location.kind !== "instructions" || inv.instructions.some((f) => f.location === location.id)) return [];
      if (inv.locations[location.id]) return [];
      const readers = installed.filter((h) => location.consumers.some((c) => c.harness === h.id));
      if (!readers.length) return [];
      return [{ key: copyKey(m.id, location.id), machine: m.id, location, readers: readers.map((h) => h.name).join(", ") }];
    });
  });
}

export function NewInstructionsDialog({ setup, scans, initialMachine, onRescan, onClose }: {
  setup: Setup;
  scans: Record<string, ScanState>;
  initialMachine?: string;
  onRescan: (machine: string) => Promise<void>;
  onClose: (created: CreatedInstruction[]) => void;
}) {
  const [unavailable, setUnavailable] = useState<Set<string>>(new Set());
  const eligible = destinationsFor(setup, scans).filter((d) => !unavailable.has(d.key));
  const initial = eligible.find((d) => d.machine === initialMachine) ?? eligible[0];
  const [machine, setMachine] = useState(initial?.machine ?? setup.machines.find((m) => inventoryOf(scans[m.id]))?.id);
  const [picked, setPicked] = useState(() => new Set(initial ? [initial.key] : []));
  const [created, setCreated] = useState<CreatedInstruction[]>([]);
  const [errors, setErrors] = useState<Array<{ key: string; message: string }>>([]);
  const [busy, setBusy] = useState(false);
  const selectAll = useRef<HTMLButtonElement>(null);
  const deselectAll = useRef<HTMLButtonElement>(null);
  const machineGroup = useId();
  const visible = eligible.filter((d) => d.machine === machine);
  const chosen = eligible.filter((d) => picked.has(d.key));
  const chosenMachines = new Set(chosen.map((d) => d.machine));
  const visibleCount = visible.filter((d) => picked.has(d.key)).length;
  const first = chosen[0];
  const name = machine ? machineLabel(setup, machine) : "";

  function select(destinations: Destination[], checked: boolean) {
    setPicked((previous) => {
      const next = new Set(previous);
      for (const { key } of destinations) {
        if (checked) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  }

  async function create() {
    if (busy || !chosen.length) return;
    setBusy(true);
    setErrors([]);
    const results = await Promise.all(chosen.map(async (d) => {
      try {
        const result = await api.writeInstructions(d.machine, d.location.id, "", null);
        return result.status === "ok"
          ? { d, sha: result.sha }
          : { d, error: "This path already exists.", occupied: true };
      } catch (error) {
        return { d, error: String(error) };
      }
    }));
    const successes = results.flatMap(({ d, sha }) => sha === undefined ? [] : [{ key: d.key, sha }]);
    const failures = results.flatMap(({ d, error }) => error === undefined ? [] : [{
      key: d.key,
      message: `${machineLabel(setup, d.machine)} · ${d.location.label} — ${error}`,
    }]);
    const done = [...created, ...successes];
    setCreated(done);
    setUnavailable(new Set([...unavailable, ...results.filter((r) => r.sha !== undefined || r.occupied).map((r) => r.d.key)]));
    setPicked(new Set(results.filter((r) => r.error !== undefined && !r.occupied).map((r) => r.d.key)));
    await Promise.allSettled([...chosenMachines].map(onRescan));
    setBusy(false);
    if (failures.length) setErrors(failures);
    else onClose(done);
  }

  function close() {
    if (!busy) onClose(created);
  }

  return (
    <Modal title="New instruction file" width={540} onClose={close} closeDisabled={busy}
      footer={
        <>
          <div className="muted small instruction-create-note" aria-live="polite">
            {busy ? "Creating files and refreshing machines…" : first ? (
              <>Creates {chosen.length === 1 ? "an empty file" : `${chosen.length} empty files`} and opens
                {" "}{created.length ? "the first file created in this batch" : (
                  <><code>{first.location.label}</code> on {machineLabel(setup, first.machine)}</>
                )} in Edit.</>
            ) : "Select at least one location."}
          </div>
          <div className="sp" />
          <button className="ghost" disabled={busy} onClick={close}>{errors.length ? "Close" : "Cancel"}</button>
          <button className="primary" disabled={busy || !first} onClick={create}>
            {busy ? "Creating…" : chosen.length > 1 ? `Create ${chosen.length} & edit` : "Create & edit"}
          </button>
        </>
      }
    >
      <div className="instruction-create-summary">
        <span className="small" role="status">
          <b>{chosen.length}</b> of {eligible.length} missing locations selected
          {chosenMachines.size > 0 && ` · ${chosenMachines.size} ${chosenMachines.size === 1 ? "machine" : "machines"}`}
        </span>
        <button ref={selectAll} className="small" disabled={busy || chosen.length === eligible.length}
          aria-label={`Select all ${eligible.length} missing locations across all machines`}
          onClick={() => {
            setPicked(new Set(eligible.map((d) => d.key)));
            requestAnimationFrame(() => deselectAll.current?.focus());
          }}
        >Select all {eligible.length}</button>
        <button ref={deselectAll} className="small" disabled={busy || !chosen.length}
          aria-label="Deselect all locations across all machines"
          onClick={() => {
            setPicked(new Set());
            requestAnimationFrame(() => selectAll.current?.focus());
          }}
        >Deselect all</button>
      </div>
      <fieldset className="instruction-create-field" disabled={busy}>
        <legend className="field-label">Machine</legend>
        <div className="target-picker">
          {setup.machines.map((m) => {
            const count = eligible.filter((d) => d.machine === m.id).length;
            const selected = chosen.filter((d) => d.machine === m.id).length;
            const scanned = !!inventoryOf(scans[m.id]);
            return (
              <label className={`check machine-check ${machineSlot(setup, m.id)}${scanned ? "" : " dim"}`} key={m.id}>
                <input type="radio" name={machineGroup} checked={m.id === machine} disabled={!scanned} onChange={() => setMachine(m.id)} />
                {m.label}
                <span className="small">{!scanned ? "Not scanned" : selected ? `${selected} of ${count} selected` : `${count} available`}</span>
              </label>
            );
          })}
        </div>
      </fieldset>
      <fieldset className="instruction-create-field" disabled={busy}>
        <legend className="field-label">Locations</legend>
        {!visible.length ? (
          <p className="muted small">{machine ? `No missing locations for installed harnesses on ${name}.` : "Scan a machine to find available locations."}</p>
        ) : (
          <div className={`sync-group ${machineSlot(setup, machine ?? "")}`}>
            {visible.length > 1 && (
              <label className="check sync-group-head instruction-create-target">
                <input type="checkbox" checked={visibleCount === visible.length}
                  ref={(input) => { if (input) input.indeterminate = visibleCount > 0 && visibleCount < visible.length; }}
                  onChange={(e) => select(visible, e.target.checked)}
                />
                All on {name}
                <span className="muted small">{visibleCount} of {visible.length} selected</span>
              </label>
            )}
            {visible.map((d) => (
              <label key={d.key} className="check instruction-create-target">
                <input type="checkbox" checked={picked.has(d.key)} onChange={(e) => select([d], e.target.checked)} />
                <code>{d.location.label}</code>
                <span className="muted small">read by {d.readers}</span>
              </label>
            ))}
          </div>
        )}
        {chosen.length > visibleCount && <p className="muted small">{chosen.length - visibleCount} selected on other machines.</p>}
      </fieldset>
      {errors.length > 0 && (
        <div className="notice err flush" role="alert">
          {created.length ? `Created ${created.length}. Some files could not be created.` : "Could not create the selected files."}
          <ul>{errors.map(({ key, message }) => <li key={key}>{message}</li>)}</ul>
        </div>
      )}
    </Modal>
  );
}
