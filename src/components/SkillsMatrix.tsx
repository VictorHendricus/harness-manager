import { useEffect, useMemo, useRef, useState } from "react";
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
import { BulkAddDialog, BulkRemoveDialog } from "./BulkSkills";
import { ShareStackDialog } from "./Stack";
import type { FleetCtx } from "./Fleet";
import { openCopyDiff } from "./Diff";

export interface SkillSelection {
  name: string;
  machine: string;
  location: string;
}

type Filter = "all" | "attention" | "local";
type Bulk = "add" | "remove" | "share";

const MARK: Record<CellState, string> = { ok: "✓", outdated: "↻", edited: "≠", missing: "+", stray: "−", na: "", local: "", empty: "" };
const CELL_TITLE: Record<CellState, string> = {
  ok: "Matches the repo",
  outdated: "An older repo version: Deploy updates it. Click to see the diff",
  edited: "Edited on this machine: Deploy overwrites it (backed up first). Click to see the diff",
  missing: "Missing: Deploy installs it",
  stray: "Installed, but the skill does not target this machine: Deploy removes it. Click to see it",
  na: "Not for this machine",
  local: "Installed, not tracked in the repo",
  empty: "",
};

/** Matrix states whose click shows the repo-vs-machine diff rather than opening the skill. */
const DIFF_STATES = new Set<CellState>(["outdated", "edited", "stray", "missing"]);

/** "＋ Add skill": write a new one, install from skills.sh, or install a .skillstack file. */
function AddMenu(props: { fleet: FleetCtx; onNew: () => void }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [open]);
  const pick = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  return (
    <div className="menu-wrap">
      <button
        className="primary"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(!open);
        }}
      >
        ＋ Add skill ▾
      </button>
      {open && (
        <div className="menu" role="menu" onClick={(e) => e.stopPropagation()}>
          <button role="menuitem" onClick={pick(props.onNew)}>
            <b>New skill</b>
            <span className="muted small">Write one from scratch</span>
          </button>
          {props.fleet.setup.fleet && (
            <button role="menuitem" onClick={pick(() => props.fleet.open({ kind: "registry" }))}>
              <b>From skills.sh</b>
              <span className="muted small">Search the registry or paste a GitHub source</span>
            </button>
          )}
          <button role="menuitem" onClick={pick(() => props.fleet.open({ kind: "stack" }))}>
            <b>From a .skillstack file</b>
            <span className="muted small">Install a shared set of skills</span>
          </button>
        </div>
      )}
    </div>
  );
}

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
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [bulk, setBulk] = useState<Bulk | null>(null);
  const lastClicked = useRef<string | null>(null);

  const search = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    function focusSearch(e: KeyboardEvent) {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || document.querySelector(".modal")) return;
      if ((e.target as HTMLElement).closest("input,textarea,select,[contenteditable]")) return;
      e.preventDefault();
      search.current?.focus();
    }
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);
  useEffect(() => {
    scroll.current?.querySelector(".skill-row.selected")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [props.selected]);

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
  const tracked = Object.values(props.fleet.repo).some((r) => r.copy.frontmatter?.source);
  /** Rows in the order they are drawn, for shift-click ranges and "select all". */
  const visible = [...(hasFleet ? fleetRows : []), ...localRows].map((r) => r.row.name);
  // Selected skills that still exist (a bulk delete can remove a skill entirely).
  const picked = all.filter((r) => checked.has(r.row.name)).map((r) => r.row);
  const hiddenPicked = picked.filter((r) => !visible.includes(r.name)).length;
  const visibleOn = visible.filter((n) => checked.has(n)).length;

  function toggle(name: string, shift: boolean) {
    const next = new Set(checked);
    const on = !next.has(name);
    const from = lastClicked.current ? visible.indexOf(lastClicked.current) : -1;
    const to = visible.indexOf(name);
    const range = shift && from >= 0 && to >= 0 ? visible.slice(Math.min(from, to), Math.max(from, to) + 1) : [name];
    range.forEach((n) => (on ? next.add(n) : next.delete(n)));
    lastClicked.current = name;
    setChecked(next);
  }
  function toggleVisible() {
    const next = new Set(checked);
    const on = visibleOn < visible.length;
    visible.forEach((n) => (on ? next.add(n) : next.delete(n)));
    setChecked(next);
  }
  const rowProps = { cols, firstOfMachine: (i: number) => firstOfMachine(i), checked, onCheck: toggle };

  const machineGroups: { machine: string; span: number }[] = [];
  for (const c of cols) {
    const last = machineGroups[machineGroups.length - 1];
    if (last?.machine === c.machine) last.span++;
    else machineGroups.push({ machine: c.machine, span: 1 });
  }
  const firstOfMachine = (i: number) => i === 0 || cols[i - 1].machine !== cols[i].machine;
  const span = cols.length + 1;

  return (
    <div className={`matrix-wrap${picked.length ? " has-bulk" : ""}`}>
      <header className="view-heading">
        <h1>Skills</h1>
        {hasFleet && (
          <button
            disabled={!tracked}
            onClick={() => props.fleet.open({ kind: "updates" })}
            title={tracked ? "Check every skill with a recorded source for a newer version" : "No skill records its source yet"}
          >
            Updates
          </button>
        )}
        <AddMenu fleet={props.fleet} onNew={props.onNew} />
      </header>
      <div className="toolbar">
        <input ref={search} type="search" aria-label="Find a skill" className="search" placeholder="Find a skill   /" value={query} onChange={(e) => setQuery(e.target.value)} />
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
      </div>
      <div className="legend">
        <span>
          <span className="s ok">✓</span> matches repo
        </span>
        <span>
          <span className="s outdated">↻</span> older version, deploy updates
        </span>
        <span>
          <span className="s edited">≠</span> edited on machine, deploy overwrites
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
      <div ref={scroll} className="matrix-scroll">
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
              <th className="name-col">
                <label className="check head-check" title="Select every skill shown">
                  <input
                    type="checkbox"
                    aria-label="Select every skill shown"
                    checked={visible.length > 0 && visibleOn === visible.length}
                    ref={(el) => {
                      if (el) el.indeterminate = visibleOn > 0 && visibleOn < visible.length;
                    }}
                    disabled={visible.length === 0}
                    onChange={toggleVisible}
                  />
                  Skill
                </label>
              </th>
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
                <Row key={r.row.name} {...r} {...rowProps} {...props} />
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
                <Row key={r.row.name} {...r} {...rowProps} {...props} />
              ))}
            </tbody>
          )}
        </table>
        {shown.length === 0 && (
          <div className="empty">{filter === "attention" && !query ? "Everything matches the repo." : "No skills match."}</div>
        )}
      </div>
      {picked.length > 0 && (
        <div className="bulk-bar" role="toolbar" aria-label="Selected skills">
          <span className="bulk-count">
            <b>{picked.length}</b> selected
            {hiddenPicked > 0 && <span className="muted small"> ({hiddenPicked} hidden by the filter)</span>}
          </span>
          <button className="primary" onClick={() => setBulk("add")} title="Copy the selected skills to folders on any machine">
            Add to…
          </button>
          <button onClick={() => setBulk("remove")} title="Delete the selected skills from chosen folders">
            Remove from…
          </button>
          <button onClick={() => setBulk("share")} title="Save the selected skills into one file to send to someone">
            Share…
          </button>
          <button className="ghost" onClick={() => setChecked(new Set())}>
            Clear
          </button>
        </div>
      )}
      {bulk === "add" && <BulkAddDialog setup={setup} scans={scans} rows={picked} fleet={props.fleet} onClose={() => setBulk(null)} />}
      {bulk === "share" && <ShareStackDialog setup={setup} rows={picked} onClose={() => setBulk(null)} />}
      {bulk === "remove" && <BulkRemoveDialog setup={setup} rows={picked} fleet={props.fleet} onClose={() => setBulk(null)} />}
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
  checked: Set<string>;
  onCheck: (name: string, shift: boolean) => void;
}) {
  const { row, sum, cols, selected, setup } = props;
  const isSel = selected?.name === row.name;
  const isChecked = props.checked.has(row.name);
  const machines = [...new Set(row.copies.filter((c) => c.copy.location !== FLEET).map((c) => c.machine))];
  const changed = row.repo && row.copies.find((c) => c.copy.tree_sha !== row.repo!.copy.tree_sha);
  const home = changed ?? row.repo ?? row.copies.find((c) => c.copy.location !== FLEET) ?? row.copies[0];
  const single = row.targets?.length === 1 ? setup.machines.find((m) => m.id === row.targets![0].toLowerCase() || m.label.toLowerCase() === row.targets![0].toLowerCase()) : undefined;

  return (
    <tr className={`skill-row r-${sum.status}${isSel ? " selected" : ""}${isChecked ? " checked" : ""}`}>
      <th className="name-col">
        <input
          type="checkbox"
          className="row-check"
          aria-label={`Select ${row.name}`}
          checked={isChecked}
          onChange={() => {}}
          onClick={(e) => props.onCheck(row.name, e.shiftKey)}
        />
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
              onClick={() => {
                if (setup.fleet && DIFF_STATES.has(cell.state)) {
                  const x = (row.repo && cell.copies.find((y) => y.copy.tree_sha !== row.repo!.copy.tree_sha)) || cell.copies[0];
                  const at = x ? { machine: x.machine, location: x.copy.location } : { machine: c.machine, location: c.locations[0]?.id ?? "" };
                  openCopyDiff(props.fleet, { item: "skill", skill: row.name, ...at }, cell.state);
                } else props.onSelect({ name: row.name, machine: target.machine, location: target.copy.location });
              }}
            >
              <span className={`s ${cell.state}`}>{MARK[cell.state]}</span>
            </button>
          </td>
        );
      })}
    </tr>
  );
}
