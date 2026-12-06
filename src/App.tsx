import { useCallback, useEffect, useMemo, useState } from "react";
import { type FleetStatus, type Setup, api } from "./api";
import { type ScanState, inventoryOf, skillRows } from "./model";
import { UpdateBox } from "./components/UpdateBox";
import { type FleetCtx, type FleetDialog, FleetBar, FleetDialogHost } from "./components/Fleet";
import { InstructionsView } from "./components/InstructionsView";
import { SkillDetail } from "./components/SkillDetail";
import { type SkillSelection, SkillsMatrix } from "./components/SkillsMatrix";

type View = "skills" | "instructions";

export default function App() {
  const [setup, setSetup] = useState<Setup | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [scans, setScans] = useState<Record<string, ScanState>>({});
  const [view, setView] = useState<View>("skills");
  const [selected, setSelected] = useState<SkillSelection | null>(null);
  const [fleetStatus, setFleetStatus] = useState<FleetStatus | null>(null);
  const [fleetError, setFleetError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<FleetDialog | null>(null);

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
      },
    [setup, scans, fleetStatus, fleetError, refreshFleet, rescan],
  );

  useEffect(() => {
    if (!selected || dialog) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target as HTMLElement).closest(".cm-editor")) setSelected(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, dialog]);

  if (setupError) return <div className="fatal">Could not load configuration: {setupError}</div>;
  if (!setup || !fleet) return <div className="fatal muted">Loading…</div>;

  const rows = skillRows(setup, scans);
  const instrCount = setup.machines.reduce((n, m) => n + (inventoryOf(scans[m.id])?.instructions.length ?? 0), 0);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="logo">HM</span>
          <span>Harness Manager</span>
        </div>
        <nav className="nav-list">
          <button className={view === "skills" ? "nav active" : "nav"} onClick={() => setView("skills")}>
            Skills <span className="count">{rows.length}</span>
          </button>
          <button className={view === "instructions" ? "nav active" : "nav"} onClick={() => setView("instructions")}>
            Instructions <span className="count">{instrCount}</span>
          </button>
        </nav>
        <div className="section-label">Machines</div>
        {setup.machines.map((m) => {
          const s = scans[m.id];
          const inv = inventoryOf(s);
          const found = inv ? setup.harnesses.filter((h) => h.binaries.some((b) => inv.binaries[b])) : [];
          return (
            <div key={m.id} className="machine">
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
        <UpdateBox />
      </aside>
      <main className="main">
        {view === "skills" ? (
          <div className="skills-view">
            <FleetBar ctx={fleet} />
            <SkillsMatrix setup={setup} scans={scans} selected={selected} onSelect={setSelected} fleet={fleet} />
            {selected && <div className="scrim" onClick={() => setSelected(null)} />}
            {selected && (
              <SkillDetail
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
          <InstructionsView setup={setup} scans={scans} onRescan={rescan} />
        )}
      </main>
      <FleetDialogHost ctx={fleet} dialog={dialog} onClose={() => setDialog(null)} />
    </div>
  );
}
