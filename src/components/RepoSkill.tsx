import { useState } from "react";
import { type CopyRef, api, relTime } from "../api";
import { type CellState, type SkillRow, columns, copyKey, fleetCell, locationLabel, machineSlot, machineState, targetsMachine } from "../model";
import { openCopyDiff, TakeIntoRepo } from "./Diff";
import type { FleetCtx } from "./Fleet";

/** One glyph per machine state, as in the matrix. */
const GLYPH: Partial<Record<CellState, [string, string]>> = {
  ok: ["✓", "Matches the repo"],
  outdated: ["↻", "An older repo version: Deploy updates it"],
  edited: ["≠", "Edited there: Deploy overwrites it"],
  missing: ["+", "Not installed yet: Deploy installs it"],
  stray: ["−", "No longer a target: Deploy removes it"],
};

/**
 * Where a repo skill is installed, as toggleable machine chips (a local commit each), its
 * source, and banners for copies edited on a machine.
 */
export function RepoSkillHeader(props: { row: SkillRow; ctx: FleetCtx }) {
  const { row, ctx } = props;
  const { setup, scans } = ctx;
  const repo = row.repo!;
  const cols = columns(setup, scans);
  const fleetMachine = setup.fleet!.machine;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const all = setup.machines.map((m) => m.id);
  const chosen = new Set(setup.machines.filter((m) => targetsMachine(row.targets, m)).map((m) => m.id));

  async function toggle(id: string) {
    const next = new Set(chosen);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    if (next.size === 0) {
      setMsg({ ok: false, text: "A skill needs at least one machine. To remove it everywhere, delete it." });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const t = next.size === all.length ? [] : all.filter((m) => next.has(m));
      const r = await api.fleetSetTargets(row.name, t);
      if (r.status === "conflict") {
        setMsg({ ok: false, text: "The repo copy changed since the last scan. Rescan and try again." });
        return;
      }
      await Promise.all([ctx.rescan(fleetMachine), ctx.refresh()]);
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy(false);
    }
  }

  // Copies edited on their machine: Deploy overwrites them unless taken into the repo.
  const edited: CopyRef[] = [];
  for (const col of cols) {
    const cell = fleetCell(setup, row, col);
    if (cell.state !== "edited") continue;
    for (const c of cell.copies) {
      if (c.copy.tree_sha !== repo.copy.tree_sha && !edited.some((e) => copyKey(e.machine, e.copy.location) === copyKey(c.machine, c.copy.location)))
        edited.push(c);
    }
  }
  const source = repo.copy.frontmatter?.source;

  return (
    <div className="repo-skill">
      <div className="fp-line">
        <span className="muted">Installed on</span>
        <div className="chips">
          {setup.machines.map((m) => {
            const on = chosen.has(m.id);
            const st = machineState(setup, row, m.id, cols);
            const g = GLYPH[st];
            return (
              <button
                key={m.id}
                className={`chip ${machineSlot(setup, m.id)}${on ? " on" : ""}`}
                disabled={busy}
                aria-pressed={on}
                onClick={() => void toggle(m.id)}
                title={`${on ? "Stop installing on" : "Install on"} ${m.label} (a local commit). ${g ? g[1] + "." : ""}`}
              >
                <span className="chip-check">{on ? "✓" : ""}</span>
                {m.label}
                {g && st !== "ok" && <span className={`s ${st}`}>{g[0]}</span>}
              </button>
            );
          })}
        </div>
      </div>
      <div className="fp-line">
        <span className="muted">Source</span>
        {source ? (
          <>
            <span className="mono ellipsis">{source}</span>
            <div className="sp" />
            <button
              className="small-btn"
              onClick={() => ctx.open({ kind: "registry", source, only: row.name })}
              title="Fetch the source again and compare it with the repo version"
            >
              Check for updates
            </button>
          </>
        ) : (
          <>
            <span className="muted small">not recorded</span>
            <div className="sp" />
            <button className="small-btn" onClick={() => ctx.open({ kind: "track", name: row.name })} title="Record where this skill comes from, to check it for updates">
              Track upstream…
            </button>
          </>
        )}
      </div>
      {edited.map((c) => {
        const at = { item: "skill" as const, skill: row.name, machine: c.machine, location: c.copy.location };
        return (
          <div key={copyKey(c.machine, c.copy.location)} className="notice warn edited-banner">
            <span className="s edited">≠</span>
            <span className="min0">
              Edited on <b>{setup.machines.find((m) => m.id === c.machine)?.label ?? c.machine}</b>{" "}
              <span className="mono muted small">{locationLabel(setup, c.copy.location)}</span> {relTime(c.copy.mtime)}. Deploy overwrites it
              (backed up first).
            </span>
            <div className="sp" />
            <button className="small-btn" onClick={() => openCopyDiff(ctx, at, "edited")}>
              View diff
            </button>
            <TakeIntoRepo ctx={ctx} copy={at} small />
          </div>
        );
      })}
      {msg && <div className={`status small ${msg.ok ? "ok" : "err"}`}>{msg.text}</div>}
    </div>
  );
}
