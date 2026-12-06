import { useEffect, useState } from "react";
import { type UpdateInfo, api } from "../api";

type Phase = "idle" | "checking" | "installing" | "installed" | "failed";

/** Sidebar footer: version, a quiet update check at startup, and in-place update + restart. */
export function UpdateBox() {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [phase, setPhase] = useState<Phase>("checking");
  const [dismissed, setDismissed] = useState(false);
  const [log, setLog] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);

  async function check() {
    setPhase("checking");
    try {
      setInfo(await api.updateCheck());
    } catch {
      setInfo(null);
    }
    setPhase("idle");
  }

  useEffect(() => {
    void check();
  }, []);

  async function install() {
    setPhase("installing");
    setShowLog(false);
    try {
      const r = await api.updateInstall(info!.latest!.tag);
      setLog(r.log);
      setPhase(r.ok ? "installed" : "failed");
    } catch (e) {
      setLog(String(e));
      setPhase("failed");
    }
  }

  const open = (url: string) => void api.openUrl(url).catch(() => {});
  const short = info?.commit.slice(0, 7);
  const latest = info?.latest ?? null;
  const available = !!latest;

  return (
    <>
      {phase === "installing" && (
        <div className="update-card busy">
          <span className="spinner" /> Rebuilding… a few minutes. You can keep working.
        </div>
      )}
      {phase === "installed" && (
        <div className="update-card done">
          <span>Installed. Restart to use it.</span>
          <div className="update-actions">
            <button className="primary" onClick={() => void api.updateRelaunch()}>
              Restart now
            </button>
            {log && (
              <button className="link" onClick={() => setShowLog(!showLog)}>
                log
              </button>
            )}
          </div>
          {showLog && <pre className="update-log">{log}</pre>}
        </div>
      )}
      {phase === "failed" && (
        <div className="update-card failed">
          <span>Update failed.</span>
          <div className="update-actions">
            <button onClick={install}>Retry</button>
            <button className="link" onClick={() => setShowLog(!showLog)}>
              log
            </button>
          </div>
          {showLog && <pre className="update-log">{log}</pre>}
        </div>
      )}
      {phase === "idle" && available && !dismissed && (
        <div className="update-card">
          <span>
            <b>{latest.prerelease ? "Pre-release available" : "Update available"}</b>{" "}
            <button className="link" onClick={() => open(latest.url)} title={`${latest.name}: release notes`}>
              more
            </button>
          </span>
          <div className="update-actions">
            <button className="primary" onClick={install}>
              Update
            </button>
            <button onClick={() => setDismissed(true)}>Later</button>
          </div>
        </div>
      )}
      <div className="update-foot" title={info?.error ?? (latest ? `${latest.tag} available` : "")}>
        {info ? (
          <>
            v{info.version}
            {short && (
              <>
                {" · "}
                <span className="mono">{short}</span>
              </>
            )}
          </>
        ) : (
          "Harness Manager"
        )}
        {available && dismissed && (
          <button className="link" onClick={() => setDismissed(false)}>
            update available
          </button>
        )}
        <div className="sp" />
        <button
          className="icon"
          title={info?.error ? `Update check failed: ${info.error}` : "Check for updates"}
          aria-label="Check for updates"
          disabled={phase !== "idle"}
          onClick={check}
        >
          {phase === "checking" ? <span className="spinner" /> : "↻"}
        </button>
      </div>
    </>
  );
}
