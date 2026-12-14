import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, getStoredToken, setStoredToken } from "./api.js";
import {
  ArrowLeftIcon,
  CloseIcon,
  DownloadIcon,
  EditIcon,
  ForwardIcon,
  InboxIcon,
  LockIcon,
  MailIcon,
  MenuIcon,
  PaperclipIcon,
  RefreshIcon,
  ReplyIcon,
  RotateCcwIcon,
  SearchIcon,
  SendIcon,
  StarIcon,
  TrashIcon,
} from "./icons.jsx";

// Warm YC-aligned editorial avatar palette
const AVATAR_PALETTE = [
  { bg: "#ffedd5", fg: "#c2410c" }, // yc orange
  { bg: "#fef3c7", fg: "#92400e" }, // warm amber
  { bg: "#f5f5f4", fg: "#44403c" }, // warm stone
  { bg: "#fee2e2", fg: "#b91c1c" }, // terracotta red
  { bg: "#ecfccb", fg: "#3f6212" }, // olive sage
  { bg: "#fef9c3", fg: "#854d0e" }, // ochre
  { bg: "#fff3eb", fg: "#ea580c" }, // tangerine
  { bg: "#e7e5e4", fg: "#292524" }, // espresso
];

function formatDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function formatFullDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getInitial(label) {
  const clean = String(label || "").replace(/^To:\s*/i, "").replace(/["'<]/g, "").trim();
  return (clean[0] || "?").toUpperCase();
}

function getAvatarColors(label) {
  const text = String(label || "m");
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error("Failed reading file"));
    reader.readAsDataURL(file);
  });
}

function wrapEmailHtml(rawHtml) {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    max-width: 100%;
    overflow-x: auto;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 14px;
    line-height: 1.65;
    color: #18181b;
    word-break: break-word;
  }
  img, video, table { max-width: 100% !important; height: auto !important; }
  pre { white-space: pre-wrap; }
  a { color: #ff6600; }
</style>
</head>
<body>${rawHtml}</body>
</html>`;
}

export default function App() {
  const [health, setHealth] = useState(null);
  const [setupInfo, setSetupInfo] = useState(null);
  const [authNeeded, setAuthNeeded] = useState(false);
  const [passwordInput, setPasswordInput] = useState("");
  const [authError, setAuthError] = useState("");

  const [folder, setFolder] = useState("inbox");
  const [filterMode, setFilterMode] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");

  const [emails, setEmails] = useState([]);
  const [counts, setCounts] = useState({ inbox: 0, inbox_unread: 0, outbox: 0, trash: 0 });
  const [loadingList, setLoadingList] = useState(false);

  const [selectedId, setSelectedId] = useState(null);
  const [selectedEmail, setSelectedEmail] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [viewMode, setViewMode] = useState("html");
  const [checkedIds, setCheckedIds] = useState([]);
  const [mobileSelectMode, setMobileSelectMode] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

  const [composeOpen, setComposeOpen] = useState(false);
  const [composeData, setComposeData] = useState({
    from_email: "",
    to: "",
    cc: "",
    bcc: "",
    subject: "",
    text: "",
    in_reply_to: "",
    references: "",
  });
  const [showCcBcc, setShowCcBcc] = useState(false);
  const [composeFiles, setComposeFiles] = useState([]);
  const [sending, setSending] = useState(false);

  const [toast, setToast] = useState(null);
  const searchInputRef = useRef(null);

  const [isPwaInstalled, setIsPwaInstalled] = useState(() => {
    if (typeof window === "undefined") return false;
    return (
      window.matchMedia?.("(display-mode: standalone)")?.matches ||
      window.navigator?.standalone === true
    );
  });
  const [installPromptEvent, setInstallPromptEvent] = useState(null);
  const [installHelpOpen, setInstallHelpOpen] = useState(false);
  const [installDismissed, setInstallDismissed] = useState(() => {
    try {
      return sessionStorage.getItem("pwa_banner_dismissed") === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    const media = window.matchMedia?.("(display-mode: standalone)");
    const checkStandalone = () => {
      const standalone = Boolean(media?.matches || window.navigator?.standalone === true);
      setIsPwaInstalled(standalone);
    };
    const onBeforeInstallPrompt = (e) => {
      e.preventDefault();
      setInstallPromptEvent(e);
    };
    const onAppInstalled = () => {
      setIsPwaInstalled(true);
      setInstallPromptEvent(null);
      setInstallHelpOpen(false);
      setToast({ message: "mymail installed", isError: false });
    };

    checkStandalone();
    media?.addEventListener?.("change", checkStandalone);
    window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    window.addEventListener("appinstalled", onAppInstalled);
    return () => {
      media?.removeEventListener?.("change", checkStandalone);
      window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
      window.removeEventListener("appinstalled", onAppInstalled);
    };
  }, []);

  const handleInstallApp = async () => {
    if (installPromptEvent) {
      installPromptEvent.prompt();
      const choice = await installPromptEvent.userChoice.catch(() => null);
      if (choice?.outcome === "accepted") {
        setInstallPromptEvent(null);
      }
      return;
    }
    setInstallHelpOpen(true);
  };

  const dismissInstallBanner = () => {
    setInstallDismissed(true);
    try {
      sessionStorage.setItem("pwa_banner_dismissed", "1");
    } catch {
      // ignore storage errors
    }
  };

  const showToast = useCallback((message, isError = false) => {
    setToast({ message, isError });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3000);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(searchQuery), 220);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const loadEmails = useCallback(async () => {
    setLoadingList(true);
    try {
      const res = await api.listEmails({
        folder,
        q: debouncedQuery,
        filterMode,
      });
      setEmails(res.items);
      setCounts(res.counts);
      setCheckedIds((prev) => prev.filter((id) => res.items.some((m) => m.id === id)));
    } catch (err) {
      if (err.status === 401) {
        setAuthNeeded(true);
      } else {
        showToast(err.message, true);
      }
    } finally {
      setLoadingList(false);
    }
  }, [folder, debouncedQuery, filterMode, showToast]);

  const bootstrap = useCallback(async () => {
    try {
      const h = await api.health();
      setHealth(h);
      if (h.auth_required && !getStoredToken()) {
        setAuthNeeded(true);
        return;
      }
      const setup = await api.getSetup();
      setSetupInfo(setup);
      setAuthNeeded(false);
    } catch (err) {
      if (err.status === 401) {
        setAuthNeeded(true);
      } else {
        showToast(err.message, true);
      }
    }
  }, [showToast]);

  useEffect(() => {
    bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    if (!authNeeded && health) {
      loadEmails();
    }
  }, [authNeeded, health, loadEmails]);

  const openEmail = useCallback(
    async (id) => {
      setSelectedId(id);
      setLoadingDetail(true);
      try {
        const detail = await api.getEmail(id, true);
        setSelectedEmail(detail);
        setViewMode(detail.body_html ? "html" : "text");
        setEmails((prev) =>
          prev.map((item) => (item.id === id ? { ...item, is_read: true } : item))
        );
        const summary = await api.listEmails({ folder, q: debouncedQuery, filterMode });
        setCounts(summary.counts);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        setLoadingDetail(false);
      }
    },
    [folder, debouncedQuery, filterMode, showToast]
  );

  const openCompose = useCallback(
    (mode = "new", refEmail = null) => {
      const defaultFrom = setupInfo?.default_from || `m@${health?.domain || "manascharchi.com"}`;
      if (mode === "new" || !refEmail) {
        setComposeData({
          from_email: defaultFrom,
          to: "",
          cc: "",
          bcc: "",
          subject: "",
          text: "",
          in_reply_to: "",
          references: "",
        });
        setShowCcBcc(false);
      } else if (mode === "reply" || mode === "reply_all") {
        const subj = refEmail.subject.startsWith("Re:") ? refEmail.subject : `Re: ${refEmail.subject}`;
        const quoted = `\n\n--- On ${formatFullDate(refEmail.created_at)}, ${refEmail.from_addr} wrote:\n${refEmail.body_text || "(HTML content)"}`;
        const ccList = mode === "reply_all" ? refEmail.cc_addr : "";
        setComposeData({
          from_email: defaultFrom,
          to: refEmail.direction === "inbound" ? refEmail.from_addr : refEmail.to_addr,
          cc: ccList,
          bcc: "",
          subject: subj,
          text: quoted,
          in_reply_to: refEmail.message_id || "",
          references: [refEmail.references_header, refEmail.message_id].filter(Boolean).join(" "),
        });
        setShowCcBcc(Boolean(ccList));
      } else if (mode === "forward") {
        const subj = refEmail.subject.startsWith("Fwd:") ? refEmail.subject : `Fwd: ${refEmail.subject}`;
        const fwdBody = `\n\n---------- Forwarded message ---------\nFrom: ${refEmail.from_addr}\nDate: ${formatFullDate(refEmail.created_at)}\nSubject: ${refEmail.subject}\nTo: ${refEmail.to_addr}\n\n${refEmail.body_text || "(HTML content)"}`;
        setComposeData({
          from_email: defaultFrom,
          to: "",
          cc: "",
          bcc: "",
          subject: subj,
          text: fwdBody,
          in_reply_to: "",
          references: "",
        });
        setShowCcBcc(false);
      }
      setComposeFiles([]);
      setMobileDrawerOpen(false);
      setComposeOpen(true);
    },
    [setupInfo, health]
  );

  // Desktop keyboard shortcuts (c: compose, /: search, r: reply, j/k: next/prev, Esc: close)
  useEffect(() => {
    if (authNeeded) return;
    const onKeyDown = (e) => {
      const tag = e.target?.tagName;
      const inInput = tag === "INPUT" || tag === "TEXTAREA" || e.target?.isContentEditable;
      if (e.key === "Escape") {
        if (composeOpen) setComposeOpen(false);
        else if (installHelpOpen) setInstallHelpOpen(false);
        else if (mobileDrawerOpen) setMobileDrawerOpen(false);
        else if (selectedId) {
          setSelectedId(null);
          setSelectedEmail(null);
        }
        return;
      }
      if (inInput || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === "c") {
        e.preventDefault();
        openCompose("new");
      } else if (e.key === "r" && selectedEmail) {
        e.preventDefault();
        openCompose("reply", selectedEmail);
      } else if ((e.key === "j" || e.key === "k") && emails.length > 0) {
        e.preventDefault();
        const idx = emails.findIndex((m) => m.id === selectedId);
        const nextIdx =
          e.key === "j"
            ? Math.min(emails.length - 1, idx + 1)
            : Math.max(0, idx <= 0 ? 0 : idx - 1);
        openEmail(emails[nextIdx].id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    authNeeded,
    composeOpen,
    installHelpOpen,
    mobileDrawerOpen,
    selectedId,
    selectedEmail,
    emails,
    openCompose,
    openEmail,
  ]);

  const handleLogin = async (e) => {
    e.preventDefault();
    setAuthError("");
    try {
      const res = await api.login(passwordInput);
      setStoredToken(res.token);
      setPasswordInput("");
      await bootstrap();
    } catch (err) {
      setAuthError(err.message || "Invalid password");
    }
  };

  const handleFolderChange = (nextFolder) => {
    setFolder(nextFolder);
    setSelectedId(null);
    setSelectedEmail(null);
    setCheckedIds([]);
    setMobileSelectMode(false);
    setMobileDrawerOpen(false);
  };

  const handleToggleStar = async (email, e) => {
    if (e) e.stopPropagation();
    try {
      const updated = await api.updateEmail(email.id, { is_starred: !email.is_starred });
      setEmails((prev) =>
        prev.map((item) => (item.id === email.id ? { ...item, is_starred: updated.is_starred } : item))
      );
      if (selectedEmail?.id === email.id) {
        setSelectedEmail(updated);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  };

  const handleToggleRead = async (email) => {
    try {
      const updated = await api.updateEmail(email.id, { is_read: !email.is_read });
      setSelectedEmail(updated);
      await loadEmails();
    } catch (err) {
      showToast(err.message, true);
    }
  };

  const handleMoveOrDelete = async (email, action) => {
    try {
      if (action === "restore") {
        await api.updateEmail(email.id, { folder: "restore" });
        showToast("Restored to folder");
      } else if (action === "delete_forever") {
        await api.deleteEmail(email.id, true);
        showToast("Permanently deleted");
      } else {
        await api.deleteEmail(email.id, false);
        showToast("Moved to Trash");
      }
      if (selectedId === email.id) {
        setSelectedId(null);
        setSelectedEmail(null);
      }
      await loadEmails();
    } catch (err) {
      showToast(err.message, true);
    }
  };

  const handleBulkAction = async (action) => {
    if (checkedIds.length === 0) return;
    try {
      await api.bulkEmails(checkedIds, action);
      if (
        selectedId &&
        checkedIds.includes(selectedId) &&
        ["trash", "restore", "delete_forever"].includes(action)
      ) {
        setSelectedId(null);
        setSelectedEmail(null);
      }
      setCheckedIds([]);
      setMobileSelectMode(false);
      await loadEmails();
      showToast("Updated selected messages");
    } catch (err) {
      showToast(err.message, true);
    }
  };

  const handleEmptyTrash = async () => {
    if (folder !== "trash" || emails.length === 0) return;
    try {
      await api.bulkEmails(
        emails.map((m) => m.id),
        "delete_forever"
      );
      setSelectedId(null);
      setSelectedEmail(null);
      setCheckedIds([]);
      await loadEmails();
      showToast("Trash emptied");
    } catch (err) {
      showToast(err.message, true);
    }
  };

  const handleSend = async (e) => {
    e.preventDefault();
    setSending(true);
    try {
      const attachments = await Promise.all(
        composeFiles.map(async (file) => ({
          filename: file.name,
          content_type: file.type || "application/octet-stream",
          content_base64: await fileToBase64(file),
        }))
      );

      const sent = await api.sendEmail({
        ...composeData,
        attachments,
      });
      setComposeOpen(false);
      setComposeFiles([]);
      showToast(sent.delivery_status === "dry_run" ? "Saved to Outbox" : "Message sent");
      if (folder === "outbox") {
        await loadEmails();
        setSelectedId(sent.id);
        setSelectedEmail(sent);
      } else {
        await loadEmails();
      }
    } catch (err) {
      showToast(err.message, true);
    } finally {
      setSending(false);
    }
  };

  const handleSimulateInbound = async () => {
    try {
      const created = await api.simulateInbound({
        from_addr: "Alice <alice@example.com>",
        to_addr: setupInfo?.default_from || "m@manascharchi.com",
        subject: `Test message (${new Date().toLocaleTimeString()})`,
        body_text:
          "Hi Manas,\n\nThis is a sample message in mymail.\n\nBest,\nAlice",
      });
      showToast("Sample message added to Inbox");
      setFolder("inbox");
      setMobileDrawerOpen(false);
      await loadEmails();
      setSelectedId(created.id);
      setSelectedEmail(created);
    } catch (err) {
      showToast(err.message, true);
    }
  };

  const copyAddress = (addr) => {
    navigator.clipboard?.writeText(addr);
    showToast(`Copied ${addr}`);
  };

  const allChecked = useMemo(
    () => emails.length > 0 && checkedIds.length === emails.length,
    [emails, checkedIds]
  );

  const toggleAllChecked = () => {
    if (allChecked) {
      setCheckedIds([]);
    } else {
      setCheckedIds(emails.map((m) => m.id));
    }
  };

  const renderSidebarContent = () => (
    <>
      <div className="brand-box">
        <img className="brand-logo" src="/icons/icon.svg" alt="mymail" />
        <div>
          <div className="brand-title">mymail</div>
          <div className="brand-domain">{health?.domain || "manascharchi.com"}</div>
        </div>
      </div>

      <button className="compose-btn" onClick={() => openCompose("new")}>
        <EditIcon size={15} />
        <span>Compose</span>
      </button>

      <nav className="nav-section">
        <div className="nav-label">Mailbox</div>
        <button
          className={`nav-item ${folder === "inbox" ? "active" : ""}`}
          onClick={() => handleFolderChange("inbox")}
        >
          <span className="nav-item-left">
            <InboxIcon size={15} />
            <span>Inbox</span>
          </span>
          <span className="badge">
            {counts.inbox_unread > 0 ? counts.inbox_unread : counts.inbox}
          </span>
        </button>
        <button
          className={`nav-item ${folder === "outbox" ? "active" : ""}`}
          onClick={() => handleFolderChange("outbox")}
        >
          <span className="nav-item-left">
            <SendIcon size={15} />
            <span>Outbox</span>
          </span>
          <span className="badge">{counts.outbox}</span>
        </button>
        <button
          className={`nav-item ${folder === "trash" ? "active" : ""}`}
          onClick={() => handleFolderChange("trash")}
        >
          <span className="nav-item-left">
            <TrashIcon size={15} />
            <span>Trash</span>
          </span>
          <span className="badge">{counts.trash}</span>
        </button>
      </nav>

      <nav className="nav-section">
        <div className="nav-label">Filter</div>
        {[
          ["all", "All messages"],
          ["unread", "Unread"],
          ["starred", "Starred"],
        ].map(([key, label]) => (
          <button
            key={key}
            className={`nav-item ${filterMode === key ? "active" : ""}`}
            onClick={() => {
              setFilterMode(key);
              setMobileDrawerOpen(false);
            }}
          >
            <span className="nav-item-left">{label}</span>
          </button>
        ))}
      </nav>

      <div className="sidebar-footer">
        {!isPwaInstalled && (
          <button className="btn-install" onClick={handleInstallApp}>
            <DownloadIcon size={14} />
            <span>Download PWA</span>
          </button>
        )}
        {setupInfo?.allow_simulate_inbound && (
          <button className="btn-secondary" onClick={handleSimulateInbound}>
            Simulate Test Email
          </button>
        )}
        {health?.auth_required && (
          <button
            className="btn-ghost"
            onClick={() => {
              setStoredToken("");
              setMobileDrawerOpen(false);
              setAuthNeeded(true);
            }}
          >
            <LockIcon size={14} />
            <span>Lock</span>
          </button>
        )}
        <div className="kbd-hint desktop-only">
          Shortcuts: <span className="code-inline">/</span> search ·{" "}
          <span className="code-inline">c</span> compose · <span className="code-inline">j/k</span>{" "}
          move
        </div>
      </div>
    </>
  );

  if (authNeeded) {
    return (
      <div className="auth-screen">
        <form className="auth-card" onSubmit={handleLogin}>
          <div className="auth-brand">
            <img className="auth-brand-icon" src="/icons/icon.svg" alt="mymail" />
            <div>
              <h1>mymail</h1>
              <div className="auth-domain">{health?.domain || "manascharchi.com"}</div>
            </div>
          </div>
          <p className="auth-sub">Sign in with your dashboard password to continue.</p>
          <div className="field" style={{ marginBottom: 14 }}>
            <label>Password</label>
            <input
              type="password"
              value={passwordInput}
              onChange={(e) => setPasswordInput(e.target.value)}
              placeholder="Password"
              autoFocus
              required
            />
          </div>
          {authError && (
            <div className="notice warning" style={{ marginBottom: 12 }}>
              {authError}
            </div>
          )}
          <button type="submit" className="compose-btn">
            Sign In
          </button>
          {!isPwaInstalled && (
            <button
              type="button"
              className="btn-secondary"
              style={{ width: "100%", marginTop: 10 }}
              onClick={handleInstallApp}
            >
              <DownloadIcon size={14} />
              <span>Download mymail App</span>
            </button>
          )}
        </form>
      </div>
    );
  }

  return (
    <div className="app-shell">
      {/* Mobile Header */}
      <header className={`mobile-topbar ${selectedId ? "hidden-mobile" : ""}`}>
        <div className="mobile-topbar-left">
          <button
            className="mobile-menu-btn"
            onClick={() => setMobileDrawerOpen(true)}
            aria-label="Open menu"
          >
            <MenuIcon size={18} />
          </button>
          <div className="mobile-brand-wrap">
            <img className="mobile-brand-logo" src="/icons/icon.svg" alt="" />
            <span className="mobile-brand-title">mymail</span>
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, flexShrink: 0, alignItems: "center" }}>
          {!isPwaInstalled && (
            <button className="btn-secondary btn-accent-soft" onClick={handleInstallApp}>
              <DownloadIcon size={13} />
              <span>Download</span>
            </button>
          )}
          <button className="mobile-compose-btn" onClick={() => openCompose("new")}>
            <EditIcon size={14} />
            <span>New</span>
          </button>
        </div>
      </header>

      {/* Mobile Slide-Over Drawer */}
      {mobileDrawerOpen && (
        <div className="drawer-backdrop" onClick={() => setMobileDrawerOpen(false)}>
          <aside className="mobile-drawer" onClick={(e) => e.stopPropagation()}>
            {renderSidebarContent()}
          </aside>
        </div>
      )}

      {/* Desktop Sidebar */}
      <aside className="sidebar">{renderSidebarContent()}</aside>

      {/* Email List Pane */}
      <section className={`list-pane ${selectedId ? "hidden-mobile" : ""}`}>
        {!isPwaInstalled && !installDismissed && (
          <div className="pwa-banner">
            <span>
              Install <strong>mymail</strong> as an app on this device.
            </span>
            <div className="pwa-banner-actions">
              <button className="btn-install-solid" onClick={handleInstallApp}>
                Download
              </button>
              <button className="btn-ghost" onClick={dismissInstallBanner} title="Dismiss">
                <CloseIcon size={14} />
              </button>
            </div>
          </div>
        )}

        <div className="list-header">
          <div className="search-row">
            <div className="search-input-wrap">
              <SearchIcon size={14} className="search-icon" />
              <input
                ref={searchInputRef}
                className="search-input"
                type="search"
                placeholder={`Search ${folder}...`}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
            <button
              className={`btn-secondary btn-icon ${loadingList ? "spin" : ""}`}
              onClick={loadEmails}
              title="Refresh"
              aria-label="Refresh"
            >
              <RefreshIcon size={15} />
            </button>
          </div>

          <div className="filter-chips">
            <div className="chip-group">
              {[
                ["all", "All"],
                ["unread", "Unread"],
                ["starred", "Starred"],
              ].map(([key, label]) => (
                <button
                  key={key}
                  className={`filter-chip ${filterMode === key ? "active" : ""}`}
                  onClick={() => setFilterMode(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              {folder === "trash" && emails.length > 0 && (
                <button className="btn-secondary btn-danger" onClick={handleEmptyTrash}>
                  Empty Trash
                </button>
              )}
              <button
                className="btn-secondary mobile-select-btn"
                onClick={() => {
                  setMobileSelectMode((v) => {
                    if (v) setCheckedIds([]);
                    return !v;
                  });
                }}
              >
                {mobileSelectMode ? "Done" : "Select"}
              </button>
            </div>
          </div>

          {(checkedIds.length > 0 || mobileSelectMode || emails.length > 0) && (
            <div className="bulk-bar">
              <label
                className={mobileSelectMode ? "" : "desktop-only"}
                style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}
              >
                <input
                  className="row-checkbox"
                  type="checkbox"
                  checked={allChecked}
                  onChange={toggleAllChecked}
                />
                <span>
                  {checkedIds.length > 0
                    ? `${checkedIds.length} selected`
                    : `${emails.length} messages`}
                </span>
              </label>

              {!mobileSelectMode && checkedIds.length === 0 && (
                <span className="mobile-select-btn" style={{ fontSize: 12 }}>
                  {emails.length} messages
                </span>
              )}

              {checkedIds.length > 0 && (
                <div className="bulk-actions">
                  <button className="btn-ghost" onClick={() => handleBulkAction("mark_read")}>
                    Read
                  </button>
                  <button className="btn-ghost" onClick={() => handleBulkAction("mark_unread")}>
                    Unread
                  </button>
                  {folder === "trash" ? (
                    <>
                      <button className="btn-ghost" onClick={() => handleBulkAction("restore")}>
                        Restore
                      </button>
                      <button
                        className="btn-ghost"
                        style={{ color: "var(--danger)" }}
                        onClick={() => handleBulkAction("delete_forever")}
                      >
                        Delete
                      </button>
                    </>
                  ) : (
                    <button className="btn-ghost" onClick={() => handleBulkAction("trash")}>
                      Trash
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="email-list">
          {emails.length === 0 ? (
            <div className="empty-state">
              <div className="empty-badge">
                <MailIcon size={22} />
              </div>
              <h3>No messages in {folder}</h3>
              <p>
                {folder === "inbox"
                  ? "New messages sent to manascharchi.com will appear here."
                  : folder === "outbox"
                  ? "Messages you send from mymail appear here."
                  : "Deleted messages remain here until permanently removed."}
              </p>
            </div>
          ) : (
            emails.map((email) => {
              const isSelected = selectedId === email.id;
              const isChecked = checkedIds.includes(email.id);
              const peerLabel =
                email.direction === "outbound" ? `To: ${email.to_addr}` : email.from_addr;
              const avatarColors = getAvatarColors(peerLabel);

              return (
                <div
                  key={email.id}
                  className={`email-row ${!email.is_read ? "unread" : ""} ${
                    isSelected ? "selected" : ""
                  }`}
                  onClick={() => {
                    if (mobileSelectMode) {
                      setCheckedIds((prev) =>
                        isChecked ? prev.filter((id) => id !== email.id) : [...prev, email.id]
                      );
                      return;
                    }
                    openEmail(email.id);
                  }}
                >
                  <div className="email-row-left" onClick={(e) => e.stopPropagation()}>
                    {mobileSelectMode ? (
                      <input
                        className="row-checkbox"
                        type="checkbox"
                        checked={isChecked}
                        onChange={(e) => {
                          setCheckedIds((prev) =>
                            e.target.checked
                              ? [...prev, email.id]
                              : prev.filter((id) => id !== email.id)
                          );
                        }}
                      />
                    ) : (
                      <>
                        <div
                          className="avatar-circle"
                          style={{ background: avatarColors.bg, color: avatarColors.fg }}
                        >
                          {getInitial(peerLabel)}
                        </div>
                        <input
                          className="row-checkbox desktop-only"
                          type="checkbox"
                          checked={isChecked}
                          onChange={(e) => {
                            setCheckedIds((prev) =>
                              e.target.checked
                                ? [...prev, email.id]
                                : prev.filter((id) => id !== email.id)
                            );
                          }}
                        />
                      </>
                    )}
                    <button
                      className={`star-btn ${email.is_starred ? "starred" : ""}`}
                      onClick={(e) => handleToggleStar(email, e)}
                      title={email.is_starred ? "Unstar" : "Star"}
                      aria-label={email.is_starred ? "Unstar" : "Star"}
                    >
                      <StarIcon size={14} filled={email.is_starred} />
                    </button>
                  </div>

                  <div className="email-row-main">
                    <div className="email-row-top">
                      <span className="email-sender">
                        {!email.is_read && <span className="unread-dot" />}
                        {peerLabel}
                      </span>
                      <span className="email-time">{formatDate(email.created_at)}</span>
                    </div>
                    <div className="email-subject">{email.subject}</div>
                    <div className="email-snippet-row">
                      <span className="email-snippet">{email.snippet || "(Empty body)"}</span>
                      {email.attachment_count > 0 && (
                        <span className="mini-tag" title="Has attachments">
                          <PaperclipIcon size={11} />
                          <span>{email.attachment_count}</span>
                        </span>
                      )}
                      {email.delivery_status === "dry_run" && (
                        <span className="mini-tag dry">Dry-Run</span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Mobile Bottom Tab Navigation */}
      <nav className={`mobile-bottom-nav ${selectedId ? "hidden-mobile" : ""}`}>
        <button
          className={`mobile-nav-tab ${folder === "inbox" ? "active" : ""}`}
          onClick={() => handleFolderChange("inbox")}
        >
          <span className="mobile-nav-tab-icon">
            <InboxIcon size={18} />
            {counts.inbox_unread > 0 && (
              <span className="mobile-nav-badge">{counts.inbox_unread}</span>
            )}
          </span>
          <span>Inbox</span>
        </button>
        <button
          className={`mobile-nav-tab ${folder === "outbox" ? "active" : ""}`}
          onClick={() => handleFolderChange("outbox")}
        >
          <span className="mobile-nav-tab-icon">
            <SendIcon size={18} />
          </span>
          <span>Outbox</span>
        </button>
        <button
          className={`mobile-nav-tab ${folder === "trash" ? "active" : ""}`}
          onClick={() => handleFolderChange("trash")}
        >
          <span className="mobile-nav-tab-icon">
            <TrashIcon size={18} />
          </span>
          <span>Trash</span>
        </button>
      </nav>

      {/* Reading Pane */}
      <main className={`reader-pane ${!selectedId ? "hidden-mobile" : ""}`}>
        {!selectedEmail ? (
          <div className="empty-state">
            <div className="empty-badge">
              <MailIcon size={22} />
            </div>
            <h3>{loadingDetail ? "Loading message..." : "Select a message"}</h3>
            <p>Choose a message from the list to read, reply, or forward.</p>
          </div>
        ) : (
          <>
            <div className="reader-toolbar">
              <div className="reader-toolbar-group">
                <button
                  className="btn-secondary mobile-back-btn"
                  onClick={() => {
                    setSelectedId(null);
                    setSelectedEmail(null);
                  }}
                >
                  <ArrowLeftIcon size={15} />
                  <span>Back</span>
                </button>
                <button
                  className="btn-secondary btn-accent-soft desktop-only"
                  onClick={() => openCompose("reply", selectedEmail)}
                >
                  <ReplyIcon size={14} />
                  <span>Reply</span>
                </button>
                <button
                  className="btn-secondary desktop-only"
                  onClick={() => openCompose("reply_all", selectedEmail)}
                >
                  <span>Reply All</span>
                </button>
                <button
                  className="btn-secondary desktop-only"
                  onClick={() => openCompose("forward", selectedEmail)}
                >
                  <ForwardIcon size={14} />
                  <span>Forward</span>
                </button>
              </div>

              <div className="reader-toolbar-group">
                {selectedEmail.body_html && (
                  <button
                    className="btn-secondary"
                    onClick={() => setViewMode((v) => (v === "html" ? "text" : "html"))}
                  >
                    {viewMode === "html" ? "Text" : "HTML"}
                  </button>
                )}

                <button
                  className="btn-secondary"
                  onClick={() => handleToggleRead(selectedEmail)}
                  title={selectedEmail.is_read ? "Mark unread" : "Mark read"}
                >
                  {selectedEmail.is_read ? "Unread" : "Read"}
                </button>

                <button
                  className="btn-secondary btn-icon"
                  onClick={() => handleToggleStar(selectedEmail)}
                  title={selectedEmail.is_starred ? "Unstar" : "Star"}
                  aria-label={selectedEmail.is_starred ? "Unstar" : "Star"}
                >
                  <StarIcon size={14} filled={selectedEmail.is_starred} />
                </button>

                {selectedEmail.folder === "trash" ? (
                  <>
                    <button
                      className="btn-secondary btn-icon"
                      onClick={() => handleMoveOrDelete(selectedEmail, "restore")}
                      title="Restore"
                      aria-label="Restore"
                    >
                      <RotateCcwIcon size={14} />
                    </button>
                    <button
                      className="btn-secondary btn-danger btn-icon"
                      onClick={() => handleMoveOrDelete(selectedEmail, "delete_forever")}
                      title="Delete permanently"
                      aria-label="Delete permanently"
                    >
                      <TrashIcon size={14} />
                    </button>
                  </>
                ) : (
                  <button
                    className="btn-secondary btn-danger btn-icon"
                    onClick={() => handleMoveOrDelete(selectedEmail, "trash")}
                    title="Move to Trash"
                    aria-label="Move to Trash"
                  >
                    <TrashIcon size={14} />
                  </button>
                )}
              </div>
            </div>

            <div className="reader-header">
              <h1 className="reader-subject">{selectedEmail.subject}</h1>
              <div className="reader-meta-row">
                {(() => {
                  const senderColors = getAvatarColors(selectedEmail.from_addr);
                  return (
                    <div
                      className="avatar-circle"
                      style={{ background: senderColors.bg, color: senderColors.fg }}
                    >
                      {getInitial(selectedEmail.from_addr)}
                    </div>
                  );
                })()}
                <div className="reader-meta">
                  <div>
                    <strong>From:</strong>{" "}
                    <button
                      type="button"
                      className="copy-addr-btn"
                      onClick={() => copyAddress(selectedEmail.from_addr)}
                      title="Click to copy address"
                    >
                      {selectedEmail.from_addr}
                    </button>
                  </div>
                  <div>
                    <strong>To:</strong> {selectedEmail.to_addr}
                  </div>
                  {selectedEmail.cc_addr && (
                    <div>
                      <strong>Cc:</strong> {selectedEmail.cc_addr}
                    </div>
                  )}
                  <div>
                    <strong>Date:</strong> {formatFullDate(selectedEmail.created_at)}{" "}
                    {selectedEmail.delivery_status === "dry_run" && (
                      <span className="mini-tag dry" style={{ marginLeft: 6 }}>
                        Dry-Run
                      </span>
                    )}
                    {selectedEmail.delivery_status === "sent" && (
                      <span className="mini-tag sent" style={{ marginLeft: 6 }}>
                        Sent
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {selectedEmail.attachments?.length > 0 && (
              <div className="attachments-bar">
                {selectedEmail.attachments.map((att) => (
                  <button
                    key={att.id}
                    className="attachment-chip"
                    onClick={() =>
                      api
                        .downloadAttachment(att.id, att.filename)
                        .catch((err) => showToast(err.message, true))
                    }
                  >
                    <PaperclipIcon size={13} />
                    <span>{att.filename}</span>
                    <span style={{ color: "var(--text-muted)" }}>
                      ({formatBytes(att.size_bytes)})
                    </span>
                  </button>
                ))}
              </div>
            )}

            <div className="reader-body-wrap">
              <div className="reader-card">
                {viewMode === "html" && selectedEmail.body_html ? (
                  <iframe
                    className="html-frame"
                    title="Email Content"
                    sandbox="allow-popups allow-popups-to-escape-sandbox"
                    srcDoc={wrapEmailHtml(selectedEmail.body_html)}
                  />
                ) : (
                  <pre className="plain-body">
                    {selectedEmail.body_text || "(No plain-text content)"}
                  </pre>
                )}
              </div>
            </div>

            {/* Sticky Mobile Reply Bar */}
            <div className="mobile-reply-bar">
              <button
                className="btn-secondary mobile-reply-primary"
                onClick={() => openCompose("reply", selectedEmail)}
              >
                <ReplyIcon size={14} />
                <span>Reply</span>
              </button>
              <button
                className="btn-secondary"
                onClick={() => openCompose("reply_all", selectedEmail)}
              >
                <span>Reply All</span>
              </button>
              <button
                className="btn-secondary"
                onClick={() => openCompose("forward", selectedEmail)}
              >
                <ForwardIcon size={14} />
                <span>Forward</span>
              </button>
            </div>
          </>
        )}
      </main>

      {/* Compose Modal */}
      {composeOpen && (
        <div className="modal-backdrop" onClick={() => setComposeOpen(false)}>
          <form
            className="modal-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleSend}
          >
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setComposeOpen(false)}
                  aria-label="Close"
                >
                  <CloseIcon size={16} />
                </button>
                <h2>New Message</h2>
              </div>
              <button type="submit" className="modal-top-send" disabled={sending}>
                {sending ? "Sending..." : "Send"}
              </button>
            </div>

            <div className="modal-body">
              {health?.dry_run && (
                <div className="notice warning">
                  <strong>Dry-Run Mode:</strong> No outbound provider key is configured. Messages
                  will be saved to Outbox without sending externally.
                </div>
              )}

              <div className="field">
                <label>From (@{health?.domain || "manascharchi.com"})</label>
                <input
                  type="text"
                  value={composeData.from_email}
                  onChange={(e) =>
                    setComposeData((d) => ({ ...d, from_email: e.target.value }))
                  }
                  placeholder={`m@${health?.domain || "manascharchi.com"}`}
                  required
                />
              </div>

              <div className="field">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <label>To</label>
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ padding: "2px 6px", fontSize: 11.5 }}
                    onClick={() => setShowCcBcc((v) => !v)}
                  >
                    {showCcBcc ? "Hide Cc/Bcc" : "Add Cc/Bcc"}
                  </button>
                </div>
                <input
                  type="text"
                  value={composeData.to}
                  onChange={(e) => setComposeData((d) => ({ ...d, to: e.target.value }))}
                  placeholder="recipient@example.com"
                  required
                />
              </div>

              {showCcBcc && (
                <div className="cc-grid">
                  <div className="field">
                    <label>Cc</label>
                    <input
                      type="text"
                      value={composeData.cc}
                      onChange={(e) => setComposeData((d) => ({ ...d, cc: e.target.value }))}
                      placeholder="cc@example.com"
                    />
                  </div>
                  <div className="field">
                    <label>Bcc</label>
                    <input
                      type="text"
                      value={composeData.bcc}
                      onChange={(e) => setComposeData((d) => ({ ...d, bcc: e.target.value }))}
                      placeholder="bcc@example.com"
                    />
                  </div>
                </div>
              )}

              <div className="field">
                <label>Subject</label>
                <input
                  type="text"
                  value={composeData.subject}
                  onChange={(e) =>
                    setComposeData((d) => ({ ...d, subject: e.target.value }))
                  }
                  placeholder="Subject"
                />
              </div>

              <div className="field">
                <label>Message</label>
                <textarea
                  value={composeData.text}
                  onChange={(e) => setComposeData((d) => ({ ...d, text: e.target.value }))}
                  placeholder="Write your message..."
                />
              </div>

              <div className="field">
                <label>Attachments</label>
                <input
                  type="file"
                  multiple
                  onChange={(e) => setComposeFiles(Array.from(e.target.files || []))}
                />
                {composeFiles.length > 0 && (
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    {composeFiles.map((f) => `${f.name} (${formatBytes(f.size)})`).join(", ")}
                  </div>
                )}
              </div>
            </div>

            <div className="modal-footer desktop-only">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setComposeOpen(false)}
              >
                Cancel
              </button>
              <button type="submit" className="compose-btn" style={{ width: "auto" }} disabled={sending}>
                {sending ? "Sending..." : health?.dry_run ? "Save to Outbox" : "Send"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Download / Install PWA Instructions Modal */}
      {installHelpOpen && (
        <div className="modal-backdrop" onClick={() => setInstallHelpOpen(false)}>
          <div className="modal-card" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Install mymail</h2>
              <button
                className="btn-ghost"
                onClick={() => setInstallHelpOpen(false)}
                aria-label="Close"
              >
                <CloseIcon size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div className="notice info">
                Install <strong>mymail</strong> as a standalone app on your device:
              </div>
              <div style={{ fontSize: 13.5, lineHeight: 1.6, color: "var(--text-secondary)" }}>
                <p style={{ margin: "0 0 8px" }}>
                  <strong>Android (Chrome):</strong> Open menu <strong>⋮ → Install app</strong>.
                </p>
                <p style={{ margin: "0 0 8px" }}>
                  <strong>iPhone / iPad (Safari):</strong> Tap <strong>Share</strong>, then{" "}
                  <strong>Add to Home Screen</strong>.
                </p>
                <p style={{ margin: 0 }}>
                  <strong>Desktop (Chrome / Edge):</strong> Click the{" "}
                  <span className="code-inline">Install</span> icon in the address bar.
                </p>
              </div>
            </div>
            <div className="modal-footer">
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Updates automatically in the background
              </span>
              <button className="btn-secondary" onClick={() => setInstallHelpOpen(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className={`toast ${toast.isError ? "error" : ""}`}>{toast.message}</div>}
    </div>
  );
}
