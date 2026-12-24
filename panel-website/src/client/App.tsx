import { useEffect, useState, type FormEvent } from "react";
import Management from "./Management.js";

type User = { id: string; username: string; displayName: string };
type AuthState = { authenticated: boolean; isAdmin: boolean; role?: "owner" | "super_admin" | "admin" | null; user?: User };
type Section = "overview" | "activity" | "customers" | "servers" | "team" | "manager";

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "include",
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message ?? data.error ?? `Request failed (${response.status})`);
    (error as Error & { status?: number }).status = response.status;
    throw error;
  }
  return data as T;
}

function BrandMark() {
  return <div className="brand-mark" aria-hidden="true"><svg viewBox="0 0 28 28" fill="none"><path d="M14 2.5 23 6v6.3c0 6.1-3.7 10.4-9 13.2-5.3-2.8-9-7.1-9-13.2V6l9-3.5Z" fill="currentColor"/><path d="m9.7 13.7 2.8 2.8 5.8-6" stroke="#0d1727" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg></div>;
}

export default function App() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [loading, setLoading] = useState(true);
  const [section, setSection] = useState<Section>("overview");
  const [loginMode, setLoginMode] = useState<"code" | "legacy">("code");
  const [accessCode, setAccessCode] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginMessage, setLoginMessage] = useState("");

  useEffect(() => {
    let active = true;
    api<AuthState>("/api/auth/me")
      .then((state) => { if (active) setAuth(state); })
      .catch(() => { if (active) setAuth({ authenticated: false, isAdmin: false }); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  async function logout() {
    await api("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    window.location.reload();
  }

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoginBusy(true);
    setLoginMessage("");
    try {
      const credentials = loginMode === "code" ? { accessCode: accessCode.trim() } : { username, password };
      await api("/api/auth/login", { method: "POST", body: JSON.stringify(credentials) });
      window.location.reload();
    } catch (cause) {
      setLoginMessage(cause instanceof Error ? cause.message : "Sign-in failed. Check the username and password.");
    } finally {
      setLoginBusy(false);
    }
  }

  if (loading) return <div className="loading-screen"><span className="loader" />Checking administrator access…</div>;

  if (!auth?.authenticated) {
    return (
      <main className="auth-screen">
        <section className="auth-card">
          <BrandMark />
          <div className="eyebrow">NEXUS PANEL</div>
          <h1>Manage customers.<br /><span>Assign protected server access.</span></h1>
          <p>{loginMode === "code" ? "Enter the one-time NEXUS access code issued by the Owner." : "Super Admin and Owner accounts sign in with their username and password."}</p>
          {loginMessage && <div className="alert alert-error" role="alert">{loginMessage}</div>}
          <form className="panel-login-form" onSubmit={(event) => void login(event)}>
            {loginMode === "code" ? <label>Admin access code<input required autoComplete="one-time-code" autoCapitalize="characters" autoCorrect="off" spellCheck={false} value={accessCode} onChange={(event) => setAccessCode(event.target.value.toUpperCase())} placeholder="NEXUS-…" /></label> : <>
              <label>Username<input required autoComplete="username" autoCapitalize="none" value={username} onChange={(event) => setUsername(event.target.value)} placeholder="Enter username" /></label>
              <label>Password<input required type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Enter password" /></label>
            </>}
            <button className="primary-button login-button" type="submit" disabled={loginBusy}>{loginBusy ? "Signing in…" : "Sign in"}</button>
          </form>
          <button className="auth-mode-switch" type="button" onClick={() => { setLoginMode(loginMode === "code" ? "legacy" : "code"); setLoginMessage(""); }}>{loginMode === "code" ? "Super Admin or Owner? Sign in with username and password" : "Admin? Sign in with an access code"}</button>
          <div className="auth-footnote"><span className="lock-dot" />New Admin access codes are created and managed by the Owner.</div>
        </section>
      </main>
    );
  }

  if (!auth.isAdmin) {
    return (
      <main className="auth-screen">
        <section className="auth-card denied-card">
          <BrandMark />
          <div className="eyebrow">ACCOUNT VERIFIED</div>
          <h1>Administrator access<br /><span>has not been granted.</span></h1>
          <p>This account does not have access to the Nexus Lite control panel. Ask the Owner to create an Admin login.</p>
          <button className="secondary-button login-button" onClick={() => void logout()}>Sign out</button>
        </section>
      </main>
    );
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-lockup"><BrandMark /><div><strong>Nexus Lite</strong><span>VPN CONTROL</span></div></div>
        <div className="nav-caption">WORKSPACE</div>
        <button className={`nav-item ${section === "overview" ? "active" : ""}`} onClick={() => setSection("overview")} title="Overview" aria-current={section === "overview" ? "page" : undefined}><span className="nav-glyph">◉</span><span className="nav-label">Overview</span></button>
        <button className={`nav-item ${section === "activity" ? "active" : ""}`} onClick={() => setSection("activity")} title="Activity" aria-current={section === "activity" ? "page" : undefined}><span className="nav-glyph">⌁</span><span className="nav-label">Activity</span></button>
        <button className={`nav-item ${section === "customers" ? "active" : ""}`} onClick={() => setSection("customers")} title="Customers" aria-current={section === "customers" ? "page" : undefined}><span className="nav-glyph">♙</span><span className="nav-label">Customers</span></button>
        <button className={`nav-item ${section === "servers" ? "active" : ""}`} onClick={() => setSection("servers")} title="Servers" aria-current={section === "servers" ? "page" : undefined}><span className="nav-glyph">◈</span><span className="nav-label">Servers</span></button>
        {auth.role === "owner" && <button className={`nav-item manager-nav-item ${section === "manager" ? "active" : ""}`} onClick={() => setSection("manager")} title="Manager limits" aria-current={section === "manager" ? "page" : undefined}><span className="nav-glyph">⌁</span><span className="nav-label">MANAGER</span></button>}
        {(auth.role === "owner" || auth.role === "super_admin") && <button className={`nav-item ${section === "team" ? "active" : ""}`} onClick={() => setSection("team")} title="Admin accounts" aria-current={section === "team" ? "page" : undefined}><span className="nav-glyph">♧</span><span className="nav-label">Admin accounts</span></button>}
        <div className="sidebar-bottom">
          <div className="secure-card"><div className="secure-icon">◈</div><strong>{auth.role === "owner" ? "Owner controls active" : auth.role === "super_admin" ? "Super Admin controls active" : "Admin controls active"}</strong><span>Server and customer rules are enforced by the API.</span></div>
          <div className="admin-profile"><div className="avatar">{(auth.user?.displayName || "A").slice(0, 1).toUpperCase()}</div><div className="profile-copy"><strong>{auth.user?.displayName ?? "Administrator"}</strong><span>{auth.user?.username ?? "Account"} · {auth.role === "owner" ? "Owner" : auth.role === "super_admin" ? "Super Admin" : "Admin"}</span></div><button className="more-button" onClick={() => void logout()} title="Sign out" aria-label="Sign out">⋯</button></div>
        </div>
      </aside>

      <nav className={`mobile-nav ${auth.role === "owner" ? "owner" : auth.role === "super_admin" ? "super-admin" : ""}`} aria-label="Main navigation">
        <button className={`mobile-nav-item ${section === "overview" ? "active" : ""}`} onClick={() => setSection("overview")} aria-current={section === "overview" ? "page" : undefined}><span className="nav-glyph">◉</span><span>Overview</span></button>
        <button className={`mobile-nav-item ${section === "activity" ? "active" : ""}`} onClick={() => setSection("activity")} aria-current={section === "activity" ? "page" : undefined}><span className="nav-glyph">⌁</span><span>Activity</span></button>
        <button className={`mobile-nav-item ${section === "customers" ? "active" : ""}`} onClick={() => setSection("customers")} aria-current={section === "customers" ? "page" : undefined}><span className="nav-glyph">♙</span><span>Customers</span></button>
        <button className={`mobile-nav-item ${section === "servers" ? "active" : ""}`} onClick={() => setSection("servers")} aria-current={section === "servers" ? "page" : undefined}><span className="nav-glyph">◈</span><span>Servers</span></button>
        {auth.role === "owner" && <button className={`mobile-nav-item ${section === "manager" ? "active" : ""}`} onClick={() => setSection("manager")} aria-current={section === "manager" ? "page" : undefined}><span className="nav-glyph">⌁</span><span>Manager</span></button>}
        {(auth.role === "owner" || auth.role === "super_admin") && <button className={`mobile-nav-item ${section === "team" ? "active" : ""}`} onClick={() => setSection("team")} aria-current={section === "team" ? "page" : undefined}><span className="nav-glyph">♧</span><span>Accounts</span></button>}
      </nav>

      <main className="main-content">
        <header className="topbar"><div className="breadcrumb"><span>{auth.role === "owner" ? "Owner panel" : auth.role === "super_admin" ? "Super Admin panel" : "Admin panel"}</span><b>/</b><strong>{section === "overview" ? "Overview" : section === "activity" ? "Activity" : section === "customers" ? "Customers" : section === "servers" ? "Servers" : section === "manager" ? "MANAGER" : "Admin accounts"}</strong></div><div className="topbar-right"><span className="environment-pill"><i />CONTROL PLANE</span><button type="button" className="topbar-logout" onClick={() => void logout()}>Sign out</button></div></header>
        <Management role={auth.role ?? "admin"} section={section} onNavigate={setSection} />
        <footer className="page-footer"><span>Nexus Lite Control</span><span>Admin actions are recorded. Gateway provisioning is a separate integration.</span></footer>
      </main>
    </div>
  );
}
