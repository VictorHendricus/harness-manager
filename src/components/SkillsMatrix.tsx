import { useMemo, useState } from "react";
import type { Setup } from "../api";
import {
  type CellState,
  type Column,
  type RowSummary,
  type ScanState,
  type SkillRow,
  FLEET,
  SHORT_HARNESS,
  columns,
  locationLabel,
  machineLabel,
  machineSlot,
  rowSummary,
  skillRows,
  targetsText,
} from "../model";
import type { FleetCtx } from "./Fleet";

export interface SkillSelection {
  name: string;
  machine: string;
  location: string;
}

type Filter = "all" | "attention" | "local";

const MARK: Record<CellState, string> = { ok: "✓", edited: "≠", missing: "+", stray: "−", na: "", local: "", empty: "" };
const CELL_TITLE: Record<CellState, string> = {
  ok: "Matches the repo",
  edited: "Edited on this machine: differs from the repo",
  missing: "Missing: Deploy installs it",
  stray: "Installed, but the skill does not target this machine: Deploy removes it",
  na: "Not for this machine",
  local: "Installed, not tracked in the repo",
  empty: "",
};

export function SkillsMatrix(props: {
  setup: Setup;
  scans: Record<string, ScanState>;
  selected: SkillSelection | null;
  onSelect: (s: SkillSelection) => void;
  fleet: FleetCtx;
  onNew: () => void;
}) {
  const { setup, scans } = props;
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");

  const cols = useMemo(() => columns(setup, scans), [setup, scans]);
  const all = useMemo(
    () => skillRows(setup, scans).map((row) => ({ row, sum: rowSummary(setup, row, cols) })),
    [setup, scans, cols],
  );
  const counts = {
    all: all.length,
    attention: all.filter((r) => r.sum.status === "warn").length,
    local: all.filter((r) => r.sum.status === "local").length,
  };
  const shown = all.filter(
    ({ row, sum }) =>
      (!query || row.name.toLowerCase().includes(query.toLowerCase())) &&
      (filter === "all" || (filter === "attention" ? sum.status === "warn" : sum.status === "local")),
  );
  const fleetRows = shown.filter((r) => r.row.repo);
  const localRows = shown.filter((r) => !r.row.repo);
  const hasFleet = !!setup.fleet;

  const machineGroups: { machine: string; span: number }[] = [];
  for (const c of cols) {
    const last = machineGroups[machineGroups.length - 1];
    if (last?.machine === c.machine) last.span++;
    else machineGroups.push({ machine: c.machine, span: 1 });
  }
  const firstOfMachine = (i: number) => i === 0 || cols[i - 1].machine !== cols[i].machine;
  const span = cols.length + 1;

  return (
    <div className="matrix-wrap">
      <div className="toolbar">
        <input className="search" placeholder="Filter skills" value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="chips">
          {(
            [
              ["all", "All"],
              ["attention", "Needs attention"],
              ["local", "Local only"],
            ] as [Filter, string][]
          ).map(([f, label]) => (
            <button
              key={f}
              className={`chip${filter === f ? " on" : ""}${f === "attention" && counts.attention ? " warn" : ""}`}
              onClick={() => setFilter(f)}
            >
              {label} <span className="count">{counts[f]}</span>
            </button>
          ))}
        </div>
        <div className="sp" />
        <button className="primary" onClick={props.onNew} title="Write a new skill and choose where to install it">
          + New skill
        </button>
      </div>
      <div className="matrix-scroll">
        <table className="matrix">
          <colgroup>
            <col className="name-col" />
            {cols.map((c) => (
              <col key={c.machine + c.harness.id} className="h-col" />
            ))}
          </colgroup>
          <thead>
            <tr className="mach-row">
              <th className="name-col" />
              {machineGroups.map((g) => (
                <th key={g.machine} colSpan={g.span} className={`machine-head ${machineSlot(setup, g.machine)}`}>
                  {machineLabel(setup, g.machine)}
                </th>
              ))}
            </tr>
            <tr className="harness-row">
              <th className="name-col">Skill</th>
              {cols.map((c, i) => (
                <th
                  key={c.machine + c.harness.id}
                  className={`harness-head ${machineSlot(setup, c.machine)}${firstOfMachine(i) ? " first" : ""}`}
                  title={`${c.harness.name} on ${machineLabel(setup, c.machine)} reads:\n${c.locations.map((l) => l.label).join("\n") || "(no skills folders)"}`}
                >
                  {SHORT_HARNESS[c.harness.id] ?? c.harness.name}
                </th>
              ))}
            </tr>
          </thead>
          {hasFleet && fleetRows.length > 0 && (
            <tbody>
              <tr className="sec">
                <td colSpan={span}>
                  Fleet <span>from {props.fleet.status?.skills_path ?? `~/${setup.fleet!.skills_rel}`} · {fleetRows.length}</span>
                </td>
              </tr>
              {fleetRows.map((r) => (
                <Row key={r.row.name} {...r} cols={cols} firstOfMachine={firstOfMachine} {...props} />
              ))}
            </tbody>
          )}
          {localRows.length > 0 && (
            <tbody>
              {hasFleet && (
                <tr className="sec">
                  <td colSpan={span}>
                    Local only <span>installed but not in the repo · {localRows.length}</span>
                  </td>
                </tr>
              )}
              {localRows.map((r) => (
                <Row key={r.row.name} {...r} cols={cols} firstOfMachine={firstOfMachine} {...props} />
              ))}
            </tbody>
          )}
        </table>
        {shown.length === 0 && (
          <div className="empty">{filter === "attention" && !query ? "Everything matches the repo." : "No skills match."}</div>
        )}
        <div className="legend">
          <span>
            <span className="s ok">✓</span> matches repo
          </span>
          <span>
            <span className="s edited">≠</span> edited on machine
          </span>
          <span>
            <span className="s missing">+</span> missing, deploy installs
          </span>
          <span>
            <span className="s stray">−</span> not targeted, deploy removes
          </span>
          <span>
            <span className="na-swatch" /> not for this machine
          </span>
          <span>
            <span className="s local" /> installed, untracked
          </span>
        </div>
      </div>
    </div>
  );
}

function Row(props: {
  row: SkillRow;
  sum: RowSummary;
  cols: Column[];
  firstOfMachine: (i: number) => boolean;
  setup: Setup;
  selected: SkillSelection | null;
  onSelect: (s: SkillSelection) => void;
  fleet: FleetCtx;
}) {
  const { row, sum, cols, selected, setup } = props;
  const isSel = selected?.name === row.name;
  const machines = [...new Set(row.copies.filter((c) => c.copy.location !== FLEET).map((c) => c.machine))];
  const home = row.repo ?? row.copies.find((c) => c.copy.location !== FLEET) ?? row.copies[0];
  const single = row.targets?.length === 1 ? setup.machines.find((m) => m.id === row.targets![0].toLowerCase() || m.label.toLowerCase() === row.targets![0].toLowerCase()) : undefined;

  return (
    <tr className={`skill-row r-${sum.status}${isSel ? " selected" : ""}`}>
      <th className="name-col">
        <button
          className="skill-name"
          title={row.description ?? ""}
          onClick={() => props.onSelect({ name: row.name, machine: home.machine, location: home.copy.location })}
        >
          <span className="nm ellipsis">
            {row.name}
            {row.lintCount > 0 && <span className="tag err">{row.lintCount}</span>}
          </span>
          <span className="tg ellipsis">
            {row.repo ? (
              <>
                <span className={single ? `only ${machineSlot(setup, single.id)}` : undefined}>{targetsText(setup, row.targets)}</span>
                {sum.issues.length > 0 && <span className="issue"> · {sum.issues.join(" · ")}</span>}
              </>
            ) : (
              machines.map((m) => machineLabel(setup, m)).join(", ")
            )}
          </span>
        </button>
        {!row.repo && setup.fleet && (
          <button
            className="link add-link"
            onClick={() => {
              const from = row.copies.find((c) => c.copy.location !== FLEET)!;
              props.fleet.open({ kind: "add", from, row });
            }}
          >
            Add to fleet
          </button>
        )}
      </th>
      {cols.map((c, i) => {
        const cell = sum.cells[i];
        const slot = machineSlot(setup, c.machine);
        const cls = `cell ${slot} st-${cell.state}${props.firstOfMachine(i) ? " first" : ""}`;
        const target = cell.copies[0] ?? (cell.state === "missing" ? row.repo : null);
        if (!target) return <td key={c.machine + c.harness.id} className={cls} title={CELL_TITLE[cell.state] || undefined} />;
        const active = isSel && cell.copies.some((x) => x.machine === selected.machine && x.copy.location === selected.location);
        const where = cell.copies.map((x) => locationLabel(setup, x.copy.location)).join("\n");
        return (
          <td key={c.machine + c.harness.id} className={cls}>
            <button
              className={`cell-btn${active ? " active" : ""}`}
              title={`${CELL_TITLE[cell.state]}${where ? `\n${where}` : ""}`}
              onClick={() => props.onSelect({ name: row.name, machine: target.machine, location: target.copy.location })}
            >
              <span className={`s ${cell.state}`}>{MARK[cell.state]}</span>
            </button>
          </td>
        );
      })}
    </tr>
  );
}
