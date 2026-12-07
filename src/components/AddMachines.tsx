import { useCallback, useEffect, useState } from "react";
import { type Machine, type Probe, type Setup, type SshHost, api } from "../api";
import { type ScanState, inventoryOf } from "../model";
import { Modal } from "./Fleet";

type ProbeState = { status: "loading" } | { status: "ok"; probe: Probe } | { status: "error"; error: string };

interface Entry extends SshHost {
  /** Typed in by hand rather than found in ssh config. */
  manual?: boolean;
}

/**
 * Lists the hosts in ~/.ssh/config, connects to each one to see which harnesses it has,
 * and adds the ones the user picks to the config file.
 */
export function AddMachinesDialog(props: {
  setup: Setup;
  scans: Record<string, ScanState>;
  onAdded: (machine: Machine) => Promise<void>;
  onClose: () => void;
}) {
  const { setup, scans } = props;
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [probes, setProbes] = useState<Record<string, ProbeState>>({});
  const [added, setAdded] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [manual, setManual] = useState("");

  const probe = useCallback((dest: string) => {
    setProbes((p) => ({ ...p, [dest]: { status: "loading" } }));
    api
      .probeHost(dest)
      .then((probe) => setProbes((p) => ({ ...p, [dest]: { status: "ok", probe } })))
      .catch((e) => setProbes((p) => ({ ...p, [dest]: { status: "error", error: String(e) } })));
  }, []);

  const load = useCallback(
    (keep: Entry[] = []) => {
      setListError(null);
      api
        .listSshHosts()
        .then((hosts) => {
          const extra = keep.filter((m) => !hosts.some((h) => h.alias === m.alias));
          const all: Entry[] = [...hosts, ...extra];
          setEntries(all);
          setProbes({});
          all.filter((h) => !h.added_as).forEach((h) => probe(h.alias));
        })
        .catch((e) => setListError(String(e)));
    },
    [probe],
  );

  useEffect(() => load(), [load]);

  const addedAs = (e: Entry) => added[e.alias] ?? e.added_as;
  const state = (e: Entry): ProbeState => probes[e.alias] ?? { status: "loading" };

  async function add(e: Entry) {
    setAdding(e.alias);
    setRowErrors((r) => ({ ...r, [e.alias]: "" }));
    try {
      const machine = await api.addMachine(e.alias);
      setAdded((a) => ({ ...a, [e.alias]: machine.id }));
      await props.onAdded(machine);
    } catch (err) {
      setRowErrors((r) => ({ ...r, [e.alias]: String(err) }));
    } finally {
      setAdding(null);
    }
  }

  function check() {
    const dest = manual.trim();
    if (!dest) return;
    const known = entries?.find((h) => h.alias === dest);
    if (known) {
      if (!addedAs(known)) probe(dest);
    } else {
      setEntries((list) => [...(list ?? []), { alias: dest, aliases: [], added_as: null, manual: true }]);
      probe(dest);
    }
    setManual("");
  }

  const list = entries ?? [];
  const addedList = list.filter((e) => addedAs(e));
  const open = list.filter((e) => !addedAs(e));
  const available = open.filter((e) => state(e).status !== "error");
  const unreachable = open.filter((e) => state(e).status === "error");
  const checking = open.filter((e) => state(e).status === "loading").length;
  const ready = open.filter((e) => state(e).status === "ok").length;

  const summary = !entries
    ? "Reading ~/.ssh/config…"
    : checking > 0
      ? `Checking ${checking} host${checking === 1 ? "" : "s"}…`
      : `${list.length} host${list.length === 1 ? "" : "s"} · ${addedList.length} added · ${ready} can be added · ${unreachable.length} unreachable`;

  const row = (e: Entry) => {
    const st = state(e);
    const err = rowErrors[e.alias];
    return (
      <div key={e.alias} className={`cand${st.status === "error" ? " off" : ""}`}>
        <div className="cand-who">
          <div className="cand-name">
            <span className={st.status === "error" ? "muted" : ""}>{e.alias}</span>
            {st.status === "ok" && st.probe.hostname && st.probe.hostname !== e.alias && <span className="tag">{st.probe.hostname}</span>}
            {st.status === "error" && <span className="tag">unreachable</span>}
            {e.manual && <span className="tag">manual</span>}
            {st.status === "loading" && <span className="spinner" />}
          </div>
          <div className="cand-dest">ssh {e.alias}</div>
          {st.status === "loading" && (
            <div className="harnesses">
              <span className="skel" style={{ width: 70 }} />
              <span className="skel" style={{ width: 54 }} />
              <span className="skel" style={{ width: 80 }} />
            </div>
          )}
          {st.status === "ok" && (
            <div className="harnesses">
              {st.probe.harnesses.length === 0 && <span className="h none">no harnesses found</span>}
              {setup.harnesses.map((h) => (
                <span key={h.id} className={`h${st.probe.harnesses.includes(h.id) ? "" : " absent"}`}>
                  {h.name}
                </span>
              ))}
            </div>
          )}
          {st.status === "error" && <div className="status err small cand-err">{st.error}</div>}
          {err && <div className="status err small cand-err">{err}</div>}
        </div>
        {st.status === "error" ? (
          <button disabled={adding !== null} onClick={() => probe(e.alias)}>
            Retry
          </button>
        ) : (
          <button className="primary" disabled={st.status !== "ok" || adding !== null} onClick={() => void add(e)}>
            {adding === e.alias ? "Adding…" : "Add"}
          </button>
        )}
      </div>
    );
  };

  const addedRow = (e: Entry) => {
    const id = addedAs(e)!;
    const inv = inventoryOf(scans[id]);
    const names = inv ? setup.harnesses.filter((h) => h.binaries.some((b) => inv.binaries[b])).map((h) => h.name) : [];
    return (
      <div key={e.alias} className="cand">
        <div className="cand-who">
          <div className="cand-name">
            {e.alias}
            <span className="tag ok">added</span>
          </div>
          <div className="cand-dest">ssh {e.alias}</div>
        </div>
        <span className="muted small">{names.join(", ")}</span>
      </div>
    );
  };

  return (
    <Modal
      width={640}
      title="Add machines"
      onClose={props.onClose}
      footer={
        <>
          <span className="muted small">{summary}</span>
          <div className="sp" />
          <button disabled={!entries || checking > 0} onClick={() => load(list.filter((e) => e.manual))}>
            ↻ Check again
          </button>
          <button className="primary" onClick={props.onClose}>
            Done
          </button>
        </>
      }
    >
      <p className="muted small">
        Hosts from <code>~/.ssh/config</code>, checked over SSH. Only machines that answer without a password prompt can be added.
      </p>
      {listError && <div className="notice err flush">{listError}</div>}
      {entries && list.length === 0 && (
        <div className="notice flush muted">
          No named hosts in <code>~/.ssh/config</code>. Enter one below, as <code>user@host</code> or an alias, and it is checked the same way.
        </div>
      )}
      {available.length > 0 && (
        <>
          <div className="field-label">Available</div>
          {available.map(row)}
        </>
      )}
      {addedList.length > 0 && (
        <>
          <div className="field-label">Already added</div>
          {addedList.map(addedRow)}
        </>
      )}
      {unreachable.length > 0 && (
        <>
          <div className="field-label">Unreachable</div>
          {unreachable.map(row)}
        </>
      )}
      <div className="field-label">Other host</div>
      <form
        className="manual"
        onSubmit={(e) => {
          e.preventDefault();
          check();
        }}
      >
        <input
          className="text-input mono"
          placeholder="user@host or an ssh alias"
          value={manual}
          onChange={(e) => setManual(e.target.value)}
          spellCheck={false}
        />
        <button type="submit" disabled={!manual.trim()}>
          Check
        </button>
      </form>
    </Modal>
  );
}
