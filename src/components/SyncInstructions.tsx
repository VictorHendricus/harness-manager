import { useMemo, useState } from "react";
import { type InstructionFile, type Location, type Setup, api } from "../api";
import { lineDiff } from "../lineDiff";
import { FLEET_AGENTS, type ScanState, copyKey, harnessInstalled, inventoryOf, machineLabel, machineSlot } from "../model";
import { Modal } from "./Fleet";

/** One instruction location on one machine that the source can be written to. */
export interface Target {
  key: string;
  machine: string;
  location: Location;
  /** The file as last scanned; null = it does not exist yet and will be created. */
  existing: InstructionFile | null;
  state: "identical" | "differs" | "missing";
}

type Outcome = { ok: boolean; text: string };

/**
 * Every instruction location the source can be synced to: existing files on any machine, and
 * missing files in locations read by a harness installed on that machine.
 */
export function syncTargets(setup: Setup, scans: Record<string, ScanState>, machine: string, source: InstructionFile): Target[] {
  const out: Target[] = [];
  for (const m of setup.machines) {
    const inv = inventoryOf(scans[m.id]);
    if (!inv) continue;
    for (const l of setup.locations) {
      if (l.kind !== "instructions") continue;
      if (m.id === machine && l.id === source.location) continue;
      const existing = inv.instructions.find((f) => f.location === l.id) ?? null;
      if (!existing) {
        // The repo's file can be created on the fleet machine only; the others need a harness reading it.
        const read = l.id === FLEET_AGENTS
          ? m.id === setup.fleet?.machine
          : l.consumers.some((c) => {
              const h = setup.harnesses.find((x) => x.id === c.harness);
              return h && harnessInstalled(inv, h);
            });
        if (!read) continue;
      }
      const state = !existing ? "missing" : existing.sha === source.sha ? "identical" : "differs";
      out.push({ key: copyKey(m.id, l.id), machine: m.id, location: l, existing, state });
    }
  }
  return out;
}

/** Overwrite other instruction files (on any machine) with this one. */
export function SyncInstructionsDialog(props: {
  setup: Setup;
  scans: Record<string, ScanState>;
  machine: string;
  source: InstructionFile;
  onRescan: (m: string) => Promise<void>;
  onClose: () => void;
}) {
  const { setup, scans, machine, source } = props;
  const targets = syncTargets(setup, scans, machine, source);
  const srcLabel = setup.locations.find((l) => l.id === source.location)?.label ?? source.location;
  const unscanned = setup.machines.filter((m) => !inventoryOf(scans[m.id]));

  const samePath = (t: Target) => t.location.id === source.location && t.state !== "identical";
  const [picked, setPicked] = useState<Set<string>>(() => new Set(targets.filter(samePath).map((t) => t.key)));
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome> | null>(null);

  const chosen = targets.filter((t) => picked.has(t.key) && t.state !== "identical");
  const chosenMachines = new Set(chosen.map((t) => t.machine)).size;

  const toggle = (set: Set<string>, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };

  async function run() {
    setBusy(true);
    const results: Record<string, Outcome> = {};
    await Promise.all(
      chosen.map(async (t) => {
        try {
          const r = await api.writeInstructions(t.machine, t.location.id, source.content, t.existing?.sha ?? null);
          results[t.key] =
            r.status === "ok"
              ? { ok: true, text: t.existing ? (r.backup ? `Synced. Backup: ${r.backup}` : "Synced.") : "Created." }
              : { ok: false, text: "Changed on the machine since the last scan, so it was skipped. Rescan and try again." };
        } catch (e) {
          results[t.key] = { ok: false, text: String(e) };
        }
      }),
    );
    setOutcomes(results);
    const changed = [...new Set(chosen.filter((t) => results[t.key]?.ok).map((t) => t.machine))];
    await Promise.all(changed.map((m) => props.onRescan(m).catch(() => {})));
    setBusy(false);
  }

  const done = outcomes !== null;
  const okCount = outcomes ? Object.values(outcomes).filter((o) => o.ok).length : 0;
  const failCount = outcomes ? Object.values(outcomes).length - okCount : 0;

  return (
    <Modal
      width={620}
      title={
        <>
          Sync <span className="mono">{srcLabel}</span> from {machineLabel(setup, machine)}
        </>
      }
      onClose={props.onClose}
      footer={
        done ? (
          <>
            <span className={`small status ${failCount ? "err" : "ok"}`}>
              {busy ? "Rescanning…" : failCount ? `${okCount} synced, ${failCount} failed` : `${okCount} synced`}
            </span>
            <div className="sp" />
            <button className="primary" onClick={props.onClose}>
              Close
            </button>
          </>
        ) : (
          <>
            <span className="muted small">
              {chosen.length === 0
                ? "Nothing selected"
                : `${chosen.length} file${chosen.length === 1 ? "" : "s"} on ${chosenMachines} machine${chosenMachines === 1 ? "" : "s"}`}
            </span>
            <div className="sp" />
            <button className="ghost" onClick={props.onClose}>
              Cancel
            </button>
            <button className="primary" disabled={busy || chosen.length === 0} onClick={run}>
              {busy ? "Syncing…" : `Sync ${chosen.length} file${chosen.length === 1 ? "" : "s"}`}
            </button>
          </>
        )
      }
    >
      <p className="muted small">
        Overwrites the selected files with this one. Each old version is backed up to{" "}
        <code>~/.local/state/harness-manager/backups/</code> on its machine; a file that changed since the last scan is skipped.
      </p>
      {targets.length === 0 ? (
        <p className="muted">No other instruction files or locations to sync to.</p>
      ) : (
        <>
          {!done && (
            <div className="sync-quick">
              <span className="muted small">Select</span>
              <button className="chip" disabled={busy} onClick={() => setPicked(new Set(targets.filter(samePath).map((t) => t.key)))}>
                Same path
              </button>
              <button
                className="chip"
                disabled={busy}
                onClick={() => setPicked(new Set(targets.filter((t) => t.state !== "identical").map((t) => t.key)))}
              >
                Everything that differs
              </button>
              <button className="chip" disabled={busy} onClick={() => setPicked(new Set())}>
                None
              </button>
            </div>
          )}
          {setup.machines.map((m) => {
            const rows = targets.filter((t) => t.machine === m.id);
            if (rows.length === 0) return null;
            return (
              <div key={m.id} className={`sync-group ${machineSlot(setup, m.id)}`}>
                <div className="sync-group-head">{m.label}</div>
                {rows.map((t) => (
                  <SyncRow
                    key={t.key}
                    target={t}
                    source={source}
                    checked={picked.has(t.key) && t.state !== "identical"}
                    disabled={busy || done || t.state === "identical"}
                    onToggle={() => setPicked((p) => toggle(p, t.key))}
                    expanded={open.has(t.key)}
                    onExpand={() => setOpen((o) => toggle(o, t.key))}
                    outcome={outcomes?.[t.key]}
                  />
                ))}
              </div>
            );
          })}
        </>
      )}
      {unscanned.length > 0 && (
        <div className="muted small">Not scanned, so not listed: {unscanned.map((m) => m.label).join(", ")}.</div>
      )}
    </Modal>
  );
}

function SyncRow(props: {
  target: Target;
  source: InstructionFile;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
  expanded: boolean;
  onExpand: () => void;
  outcome: Outcome | undefined;
}) {
  const { target: t, source, outcome } = props;
  const diff = useMemo(
    () => (t.state === "differs" && t.existing ? lineDiff(t.existing.content, source.content) : null),
    [t.state, t.existing, source.content],
  );
  return (
    <div className={t.state === "identical" ? "sync-row dim" : "sync-row"}>
      <label className="check grow">
        <input type="checkbox" checked={props.checked} disabled={props.disabled} onChange={props.onToggle} />
        <span className="mono ellipsis">{t.location.label}</span>
      </label>
      <span className={`sync-state ${t.state}`}>
        {t.state === "identical" && "identical"}
        {t.state === "missing" && "missing · will be created"}
        {t.state === "differs" && (
          <>
            differs{" "}
            {diff && (
              <span className="sync-counts">
                <span className="a">+{diff.added}</span> <span className="d">−{diff.removed}</span>
              </span>
            )}
          </>
        )}
      </span>
      {diff ? (
        <button className="link-btn" onClick={props.onExpand}>
          {props.expanded ? "hide" : "diff"}
        </button>
      ) : (
        <span />
      )}
      {props.expanded && diff && (
        <pre className="diff-text sync-diff">
          {diff.hunks.flatMap((h, i) => [
            <div key={`${i}h`} className="h">
              {h.header}
            </div>,
            ...h.lines.map((l, k) => (
              <div key={`${i}.${k}`} className={l.op === "+" ? "a" : l.op === "-" ? "d" : undefined}>
                {l.op}
                {l.text}
              </div>
            )),
          ])}
        </pre>
      )}
      {outcome && <div className={`small status sync-msg ${outcome.ok ? "ok" : "err"}`}>{outcome.text}</div>}
    </div>
  );
}
