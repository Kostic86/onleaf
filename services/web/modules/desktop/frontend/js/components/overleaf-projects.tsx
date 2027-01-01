import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import OLButton from "@/shared/components/ol/ol-button";
import MaterialIcon from "@/shared/components/material-icon";
import { getBridge, OverleafProject, OverleafStatus } from "../bridge";
import { useStrings } from "../strings";

/** Start page: the user's Overleaf server and its projects. */
export default function OverleafProjects() {
  const bridge = getBridge();
  const t = useStrings();
  const [status, setStatus] = useState<OverleafStatus | null>(null);
  const [projects, setProjects] = useState<OverleafProject[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [address, setAddress] = useState("");
  const [filter, setFilter] = useState("");

  // The language arrives a moment later; that is no reason to load again.
  const latestT = useRef(t);
  useEffect(() => {
    latestT.current = t;
  }, [t]);

  const load = useCallback(async () => {
    if (!bridge) return;
    const { value } = await bridge.overleafStatus();
    setStatus(value ?? null);
    setProjects(null);
    if (!value?.signedIn) return;
    setBusy(latestT.current("loading-projects"));
    const answer = await bridge.overleafProjects();
    setBusy("");
    setError(answer.error ?? "");
    if (answer.value) setProjects(answer.value);
  }, [bridge]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!bridge || !status) return null;
  const server = status.server;

  const connect = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(t("connecting", { host: address.trim() }));
    const answer = await bridge.overleafSetServer(address);
    setBusy("");
    setError(answer.error ?? "");
    if (!answer.error) {
      setAddress("");
      await load();
    }
  };

  const forget = async () => {
    await bridge.overleafForgetServer();
    setError("");
    await load();
  };

  const signIn = async () => {
    setBusy(t("connecting", { host: server.host }));
    const answer = await bridge.overleafSignIn();
    setBusy("");
    // Also after an error: the sign-in may have worked and only the offline
    // part failed.
    await load();
    if (answer.error) setError(answer.error);
  };

  const signOut = async () => {
    await bridge.overleafSignOut();
    setError("");
    await load();
  };

  const open = async (project: OverleafProject) => {
    setBusy(t("opening-project", { name: project.name }));
    const answer = await bridge.overleafOpen(project.id);
    setBusy("");
    setError(answer.error ?? "");
  };

  const shown = (projects ?? []).filter((project) =>
    project.name.toLowerCase().includes(filter.trim().toLowerCase()),
  );

  // "Changed {date}" if the text carries the placeholder, "Changed" + date if
  // it does not: the strings file belongs to the main process, not to here.
  const changedAt = (lastUpdated: string) => {
    const locale = status.language === "de" ? "de-DE" : "en-GB";
    const date = new Date(lastUpdated).toLocaleString(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    const text = t("changed-at", { date });
    return text.includes(date) ? text : `${text} ${date}`;
  };

  const notes = (
    <>
      <p className="desktop-overleaf-note" role="status">
        {busy}
      </p>
      {error && (
        <p
          className="desktop-overleaf-note desktop-overleaf-error"
          role="alert"
        >
          {error}
        </p>
      )}
    </>
  );

  if (!server) {
    return (
      <section>
        <h2 className="desktop-welcome-section-title">{t("server-label")}</h2>
        <form className="desktop-overleaf-sign-in" onSubmit={connect}>
          <div className="desktop-overleaf-row">
            <input
              id="overleaf-address"
              className="form-control"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder={t("server-placeholder")}
              aria-label={t("server-label")}
              value={address}
              onChange={(event) => setAddress(event.target.value)}
            />
            <OLButton
              type="submit"
              variant="primary"
              disabled={busy !== "" || address.trim() === ""}
            >
              {t("server-connect")}
            </OLButton>
          </div>
        </form>
        {notes}
      </section>
    );
  }

  return (
    <section>
      <div className="desktop-overleaf-header">
        <h2 className="desktop-welcome-section-title">
          Overleaf ({server.host})
        </h2>
        <span className="desktop-overleaf-actions">
          {status.signedIn && (
            <>
              <OLButton
                variant="ghost"
                size="sm"
                disabled={busy !== ""}
                onClick={load}
              >
                {t("refresh")}
              </OLButton>
              <OLButton variant="ghost" size="sm" onClick={signOut}>
                {t("sign-out")}
              </OLButton>
            </>
          )}
          <OLButton variant="ghost" size="sm" onClick={forget}>
            {t("server-change")}
          </OLButton>
        </span>
      </div>

      {server.sync === "missing" && (
        <p className="desktop-overleaf-note">
          {t("sync-missing", { host: server.host })}
        </p>
      )}

      {!status.signedIn ? (
        <div className="desktop-overleaf-row">
          <OLButton variant="primary" disabled={busy !== ""} onClick={signIn}>
            {t("sign-in")}
          </OLButton>
        </div>
      ) : (
        <>
          {projects && projects.length > 8 && (
            <input
              className="form-control desktop-overleaf-filter"
              type="search"
              aria-label={t("filter-projects")}
              placeholder={t("filter-projects")}
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          )}
          {shown.length > 0 && (
            <ul className="desktop-recent-list desktop-overleaf-list">
              {shown.map((project) => (
                <li key={project.id} className="desktop-recent-item">
                  <button
                    className="desktop-recent-open"
                    disabled={busy !== ""}
                    onClick={() => open(project)}
                  >
                    <MaterialIcon type="cloud" />
                    <span className="desktop-recent-text">
                      <span className="desktop-recent-name">
                        {project.name}
                      </span>
                      {project.lastUpdated && (
                        <span className="desktop-recent-path">
                          {changedAt(project.lastUpdated)}
                        </span>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {projects?.length === 0 && (
            <p className="desktop-overleaf-note">{t("no-projects")}</p>
          )}
        </>
      )}
      {notes}
    </section>
  );
}
