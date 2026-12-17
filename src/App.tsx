import { useCallback, useEffect, useMemo, useState } from "react";
import { type CreateResult, type FleetStatus, type Machine, type Setup, api } from "./api";
import { FLEET, type ScanState, inventoryOf, machineSlot, pendingSkills, skillRows } from "./model";
import { AddMachinesDialog } from "./components/AddMachines";
import { NewSkillDialog } from "./components/NewSkill";
import { UpdateBox } from "./components/UpdateBox";
import { type FleetCtx, type FleetDialog, FleetDialogHost, StatusBar } from "./components/Fleet";
import { type DiffSpec, DiffModal } from "./components/Diff";
import { HistoryView } from "./components/History";
import { InstructionsView, instructionCopies } from "./components/InstructionsView";
import { SkillDetail } from "./components/SkillDetail";
import { type SkillSelection, SkillsMatrix } from "./components/SkillsMatrix";

type View = "skills" | "instructions" | "history";

function Glyph({ path }: { path: string }) {
  return <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>;
}

function switchTheme() {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
  localStorage.setItem("theme", root.dataset.theme);
}

export default function App() {
  const [setup, setSetup] = useState<Setup | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [scans, setScans] = useState<Record<string, ScanState>>({});
  const [view, setView] = useState<View>("skills");
  const [selected, setSelected] = useState<SkillSelection | null>(null);
  const [fleetStatus, setFleetStatus] = useState<FleetStatus | null>(null);
  const [fleetError, setFleetError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<FleetDialog | null>(null);
  const [diff, setDiff] = useState<DiffSpec | null>(null);
  const [addingMachines, setAddingMachines] = useState(false);
  const [creatingSkill, setCreatingSkill] = useState(false);

  const refreshFleet = useCallback(async (fetch = false) => {
    try {
      setFleetStatus(await api.fleetStatus(fetch));
      setFleetError(null);
    } catch (e) {
      setFleetError(String(e));
    }
  }, []);

  const rescan = useCallback(async (machine: string) => {
    setScans((s) => ({ ...s, [machine]: { status: "loading", prev: inventoryOf(s[machine]) } }));
    try {
      const inv = await api.scan(machine);
      setScans((s) => ({ ...s, [machine]: { status: "ok", inv } }));
    } catch (e) {
      setScans((s) => ({ ...s, [machine]: { status: "error", error: String(e), prev: inventoryOf(s[machine]) } }));
    }
  }, []);

  /** Instruction writes may have touched the fleet repo's agents/ folder: refresh its git status too. */
  const rescanInstructions = useCallback(
    async (machine: string) => {
      await rescan(machine);
      if (setup?.fleet) void refreshFleet(false);
    },
    [rescan, refreshFleet, setup],
  );

  /** A machine was added to the config: pick it up and scan it. */
  const machineAdded = useCallback(
    async (m: Machine) => {
      setSetup(await api.setup());
      void rescan(m.id);
    },
    [rescan],
  );

  /** New skill copies are on disk: rescan where they landed and open the first one. */
  const skillCreated = useCallback(
    async (name: string, created: CreateResult[]) => {
      await Promise.all([...new Set(created.map((r) => r.machine))].map(rescan));
      if (created.some((r) => r.location === FLEET)) void refreshFleet(false);
      setView("skills");
      setSelected({ name, machine: created[0].machine, location: created[0].location });
    },
    [rescan, refreshFleet],
  );

  useEffect(() => {
    api
      .setup()
      .then((s) => {
        setSetup(s);
        s.machines.forEach((m) => void rescan(m.id));
        // Local status first (fast), then fetch to learn whether we are behind.
        if (s.fleet) void refreshFleet(false).then(() => refreshFleet(true));
      })
      .catch((e) => setSetupError(String(e)));
  }, [rescan, refreshFleet]);

  const pending = useMemo(() => {
    if (!setup?.fleet) return { count: 0, edited: 0 };
    const p = pendingSkills(setup, scans);
    const instr = instructionCopies(setup, scans).filter((c) => c.status !== "synced");
    return { count: p.count + instr.length, edited: p.edited + instr.filter((c) => c.status === "edited").length };
  }, [setup, scans]);

  const fleet: FleetCtx | null = useMemo(
    () =>
      setup && {
        setup,
        status: fleetStatus,
        statusError: fleetError,
        refresh: refreshFleet,
        rescan,
        open: setDialog,
        repo: Object.fromEntries(skillRows(setup, scans).flatMap((r) => (r.repo ? [[r.name, r.repo]] : []))),
        scans,
        diff: setDiff,
        pending,
      },
    [setup, scans, fleetStatus, fleetError, refreshFleet, rescan, pending],
  );

  useEffect(() => {
    if (view !== "skills" || !selected || dialog || diff || creatingSkill || addingMachines) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target as HTMLElement).closest(".cm-editor")) setSelected(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [view, selected, dialog, diff, creatingSkill, addingMachines]);

  if (setupError) return <div className="fatal">Could not load configuration: {setupError}</div>;
  if (!setup || !fleet) return <div className="fatal muted">Loading…</div>;

  const rows = skillRows(setup, scans);
  const instrCount = setup.machines.reduce((n, m) => n + (inventoryOf(scans[m.id])?.instructions.length ?? 0), 0);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="logo"><Glyph path="M5 4v16M19 4v16M5 12h14M12 12V6M12 6a2 2 0 1 1 0-4 2 2 0 1 1 0 4" /></span>
          <span>Harness Manager</span>
        </div>
        <nav className="nav-list">
          <button className={view === "skills" ? "nav active" : "nav"} onClick={() => setView("skills")}>
            <Glyph path="m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5" /> Skills <span className="count">{rows.length}</span>
          </button>
          <button className={view === "instructions" ? "nav active" : "nav"} onClick={() => setView("instructions")}>
            <Glyph path="M5 2h10l4 4v16H5zM9 10h6M9 14h6M9 18h4" /> Instructions <span className="count">{instrCount}</span>
          </button>
          {setup.fleet && (
            <button className={view === "history" ? "nav active" : "nav"} onClick={() => setView("history")}>
              <Glyph path="M12 7v5l3 2M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5" /> History
              {(fleetStatus?.ahead ?? 0) > 0 && (
                <span className="count" title="Local commits not pushed to GitHub">
                  {fleetStatus!.ahead}↑
                </span>
              )}
            </button>
          )}
        </nav>
        <div className="section-label side-head">
          Machines
          <button className="icon add-machine" title="Add machines…" aria-label="Add machines" onClick={() => setAddingMachines(true)}>
            +
          </button>
        </div>
        {setup.machines.map((m) => {
          const s = scans[m.id];
          const inv = inventoryOf(s);
          const found = inv ? setup.harnesses.filter((h) => h.binaries.some((b) => inv.binaries[b])) : [];
          return (
            <div key={m.id} className={`machine ${machineSlot(setup, m.id)}`}>
              <div className="machine-row">
                <span className={`dot ${s?.status ?? "loading"}`} title={s?.status} />
                <span className="machine-name">{m.label}</span>
                <button
                  className="icon"
                  title={`Rescan ${m.label}`}
                  aria-label={`Rescan ${m.label}`}
                  disabled={s?.status === "loading"}
                  onClick={() => void rescan(m.id)}
                >
                  ↻
                </button>
              </div>
              <div className="machine-meta muted small">
                {m.ssh ? `ssh ${m.ssh}` : "this machine"}
                {found.length > 0 && <> · {found.map((h) => h.name).join(", ")}</>}
              </div>
              {s?.status === "error" && <div className="machine-err small">{s.error}</div>}
            </div>
          );
        })}
        <button
          className="rescan-all"
          onClick={() => {
            setup.machines.forEach((m) => void rescan(m.id));
            if (setup.fleet) void refreshFleet(true);
          }}
        >
          Rescan all
        </button>
        <div className="sp" />
        <button className="nav" onClick={switchTheme}>
          <Glyph path="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z" /> Switch theme
        </button>
        {import.meta.env.VITE_DEV_BUILD ? <small className="muted pad">Development build</small> : <UpdateBox />}
      </aside>
      <main className="main">
        {setup.fleet && <StatusBar ctx={fleet} />}
        {view === "history" ? (
          <HistoryView ctx={fleet} />
        ) : view === "skills" ? (
          <div className="skills-view">
            <SkillsMatrix
              setup={setup}
              scans={scans}
              selected={selected}
              onSelect={setSelected}
              fleet={fleet}
              onNew={() => setCreatingSkill(true)}
            />
            {selected && (
              <SkillDetail
                key={JSON.stringify(selected)}
                setup={setup}
                scans={scans}
                sel={selected}
                onSelect={setSelected}
                onRescan={rescan}
                onClose={() => setSelected(null)}
                fleet={fleet}
              />
            )}
          </div>
        ) : (
          <InstructionsView setup={setup} scans={scans} fleet={fleet} onRescan={rescanInstructions} />
        )}
      </main>
      <FleetDialogHost ctx={fleet} dialog={dialog} onClose={() => setDialog(null)} />
      {diff && <DiffModal spec={diff} onClose={() => setDiff(null)} />}
      {addingMachines && (
        <AddMachinesDialog setup={setup} scans={scans} onAdded={machineAdded} onClose={() => setAddingMachines(false)} />
      )}
      {creatingSkill && (
        <NewSkillDialog setup={setup} scans={scans} onCreated={skillCreated} onClose={() => setCreatingSkill(false)} />
      )}
    </div>
  );
}
