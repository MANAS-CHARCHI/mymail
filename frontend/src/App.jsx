import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, getStoredToken, setStoredToken } from "./api.js";
import {
  ArrowLeftIcon,
  CloseIcon,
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

function parseSender(raw) {
  const value = String(raw || "").trim();
  const match = value.match(/^(.*?)\s*<([^>]+)>$/);
  if (match) {
    const name = match[1].replace(/^["']|["']$/g, "").trim();
    const email = match[2].trim();
    return { name: name || email, email };
  }
  return { name: value || "Unknown", email: value };
}

function splitAddressList(raw) {
  const result = [];
  let current = "";
  let inQuotes = false;
  for (const ch of String(raw || "")) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === "," && !inQuotes) {
      if (current.trim()) result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) result.push(current.trim());
  return result;
}

function pickReplyFrom(refEmail, defaultFrom, domain) {
  if (refEmail.direction === "inbound" && domain) {
    const domainSuffix = `@${domain.toLowerCase().trim()}`;
    const candidates = splitAddressList(refEmail.to_addr);
    const match = candidates.find((c) => parseSender(c).email.toLowerCase().endsWith(domainSuffix));
    if (match) return parseSender(match).email;
  }
  return defaultFrom;
}

function normalizeSubjectPrefix(subject, mode) {
  const clean = String(subject || "").trim() || "(No Subject)";
  if (mode === "forward") {
    return /^(fwd?|fw):\s*/i.test(clean) ? clean : `Fwd: ${clean}`;
  }
  return /^re:\s*/i.test(clean) ? clean : `Re: ${clean}`;
}

function mergeReferences(referencesHeader, messageId) {
  const parts = `${referencesHeader || ""} ${messageId || ""}`.trim().split(/\s+/).filter(Boolean);
  return [...new Set(parts)].join(" ");
}

function extractPlainText(email) {
  if (email.body_text && email.body_text.trim()) {
    return email.body_text.trim();
  }
  if (email.body_html) {
    try {
      const doc = new DOMParser().parseFromString(email.body_html, "text/html");
      return (doc.body?.textContent || "").replace(/\n{3,}/g, "\n\n").trim();
    } catch {
      return "";
    }
  }
  return "";
}

function quoteLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function escapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getInitial(label) {
  const clean = String(label || "").replace(/^To:\s*/i, "").replace(/["'<]/g, "").trim();
  return (clean[0] || "?").toUpperCase();
}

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
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
    font-size: 14px;
    line-height: 1.65;
    color: #09090b;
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
  const [composeQuote, setComposeQuote] = useState(null);
  const [showQuotedInCompose, setShowQuotedInCompose] = useState(false);
  const [sending, setSending] = useState(false);

  const [toast, setToast] = useState(null);
  const searchInputRef = useRef(null);
  const composeTextareaRef = useRef(null);
  const composeToRef = useRef(null);

  const [isPwaInstalled, setIsPwaInstalled] = useState(() => {
    if (typeof window === "undefined") return false;
    return (
      window.matchMedia?.("(display-mode: standalone)")?.matches ||
      window.navigator?.standalone === true
    );
  });
  const [installPromptEvent, setInstallPromptEvent] = useState(() =>
    typeof window !== "undefined" ? window.__deferredPwaPrompt || null : null
  );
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
      setIsPwaInstalled(Boolean(media?.matches || window.navigator?.standalone === true));
    };
    const syncPrompt = () => {
      if (window.__deferredPwaPrompt) {
        setInstallPromptEvent(window.__deferredPwaPrompt);
      }
    };
    const onBeforeInstallPrompt = (e) => {
      e.preventDefault();
      window.__deferredPwaPrompt = e;
      setInstallPromptEvent(e);
    };
    const onAppInstalled = () => {
      setIsPwaInstalled(true);
      window.__deferredPwaPrompt = null;
      setInstallPromptEvent(null);
      setToast({ message: "mymail installed", isError: false });
    };

    checkStandalone();
    syncPrompt();
    media?.addEventListener?.("change", checkStandalone);
    window.addEventListener("pwa-prompt-ready", syncPrompt);
    window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    window.addEventListener("appinstalled", onAppInstalled);
    return () => {
      media?.removeEventListener?.("change", checkStandalone);
      window.removeEventListener("pwa-prompt-ready", syncPrompt);
      window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
      window.removeEventListener("appinstalled", onAppInstalled);
    };
  }, []);

  const canDirectInstall = !isPwaInstalled && Boolean(installPromptEvent);

  const handleInstallApp = async () => {
    const promptEvt = installPromptEvent || window.__deferredPwaPrompt;
    if (!promptEvt) return;
    await promptEvt.prompt();
    const choice = await promptEvt.userChoice.catch(() => null);
    window.__deferredPwaPrompt = null;
    setInstallPromptEvent(null);
    if (choice?.outcome === "accepted") {
      setIsPwaInstalled(true);
    }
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
      const domain = health?.domain || "manascharchi.com";
      const defaultFrom = setupInfo?.default_from || `m@${domain}`;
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
        setComposeQuote(null);
        setShowQuotedInCompose(false);
        setShowCcBcc(false);
        setTimeout(() => composeToRef.current?.focus(), 40);
      } else if (mode === "reply" || mode === "reply_all") {
        const replyFrom = pickReplyFrom(refEmail, defaultFrom, domain);
        const primaryTo =
          refEmail.direction === "inbound"
            ? refEmail.reply_to || refEmail.from_addr
            : refEmail.to_addr;

        let ccList = "";
        if (mode === "reply_all") {
          const excludeEmails = new Set([
            parseSender(replyFrom).email.toLowerCase(),
            ...splitAddressList(primaryTo).map((a) => parseSender(a).email.toLowerCase()),
          ]);
          const seen = new Set();
          const merged = [];
          for (const candidate of [
            ...splitAddressList(refEmail.to_addr),
            ...splitAddressList(refEmail.cc_addr),
          ]) {
            const addr = parseSender(candidate).email.toLowerCase();
            if (!addr || excludeEmails.has(addr) || seen.has(addr)) continue;
            seen.add(addr);
            merged.push(candidate);
          }
          ccList = merged.join(", ");
        }

        const plainOriginal = extractPlainText(refEmail);
        const headerLine = `On ${formatFullDate(refEmail.created_at)}, ${refEmail.from_addr} wrote:`;

        setComposeData({
          from_email: replyFrom,
          to: primaryTo,
          cc: ccList,
          bcc: "",
          subject: normalizeSubjectPrefix(refEmail.subject, "reply"),
          text: "",
          in_reply_to: refEmail.message_id || "",
          references: mergeReferences(refEmail.references_header, refEmail.message_id),
        });
        setComposeQuote({
          mode: "reply",
          headerLine,
          plainText: plainOriginal,
          htmlBody: refEmail.body_html || "",
        });
        setShowQuotedInCompose(false);
        setShowCcBcc(Boolean(ccList));
        setTimeout(() => composeTextareaRef.current?.focus(), 40);
      } else if (mode === "forward") {
        const replyFrom = pickReplyFrom(refEmail, defaultFrom, domain);
        const plainOriginal = extractPlainText(refEmail);
        const headerLine = [
          "---------- Forwarded message ---------",
          `From: ${refEmail.from_addr}`,
          `Date: ${formatFullDate(refEmail.created_at)}`,
          `Subject: ${refEmail.subject}`,
          `To: ${refEmail.to_addr}`,
          refEmail.cc_addr ? `Cc: ${refEmail.cc_addr}` : "",
        ]
          .filter(Boolean)
          .join("\n");

        setComposeData({
          from_email: replyFrom,
          to: "",
          cc: "",
          bcc: "",
          subject: normalizeSubjectPrefix(refEmail.subject, "forward"),
          text: "",
          in_reply_to: "",
          references: "",
        });
        setComposeQuote({
          mode: "forward",
          headerLine,
          plainText: plainOriginal,
          htmlBody: refEmail.body_html || "",
        });
        setShowQuotedInCompose(true);
        setShowCcBcc(false);
        setTimeout(() => composeToRef.current?.focus(), 40);
      }
      setComposeFiles([]);
      setMobileDrawerOpen(false);
      setComposeOpen(true);
    },
    [setupInfo, health]
  );

  // Desktop keyboard shortcuts
  useEffect(() => {
    if (authNeeded) return;
    const onKeyDown = (e) => {
      const tag = e.target?.tagName;
      const inInput = tag === "INPUT" || tag === "TEXTAREA" || e.target?.isContentEditable;
      if (e.key === "Escape") {
        if (composeOpen) setComposeOpen(false);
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

  const handleToggleRead = async (email, e) => {
    if (e) e.stopPropagation();
    try {
      const updated = await api.updateEmail(email.id, { is_read: !email.is_read });
      if (selectedEmail?.id === email.id) {
        setSelectedEmail(updated);
      }
      await loadEmails();
    } catch (err) {
      showToast(err.message, true);
    }
  };

  const handleMoveOrDelete = async (email, action, e) => {
    if (e) e.stopPropagation();
    try {
      if (action === "restore") {
        await api.updateEmail(email.id, { folder: "restore" });
        showToast("Restored");
      } else if (action === "delete_forever") {
        await api.deleteEmail(email.id, true);
        showToast("Deleted permanently");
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

      let finalText = composeData.text;
      let finalHtml = "";

      if (composeQuote) {
        const separator = finalText.trim() ? "\n\n" : "";
        if (composeQuote.mode === "reply") {
          const quotedText = quoteLines(composeQuote.plainText || "(No message body)");
          finalText = `${finalText.trimEnd()}${separator}${composeQuote.headerLine}\n${quotedText}`;

          const replyHtml = escapeHtml(composeData.text).replace(/\r?\n/g, "<br>");
          const innerQuotedHtml =
            composeQuote.htmlBody ||
            escapeHtml(composeQuote.plainText || "").replace(/\r?\n/g, "<br>");
          finalHtml = `<div dir="ltr">${replyHtml}</div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">${escapeHtml(composeQuote.headerLine)}<br></div><blockquote class="gmail_quote" style="margin:0 0 0 .8ex;border-left:1px #ccc solid;padding-left:1ex">${innerQuotedHtml}</blockquote></div>`;
        } else {
          finalText = `${finalText.trimEnd()}${separator}${composeQuote.headerLine}\n\n${composeQuote.plainText}`;

          const introHtml = escapeHtml(composeData.text).replace(/\r?\n/g, "<br>");
          const fwdHeaderHtml = escapeHtml(composeQuote.headerLine).replace(/\r?\n/g, "<br>");
          const innerFwdHtml =
            composeQuote.htmlBody ||
            escapeHtml(composeQuote.plainText || "").replace(/\r?\n/g, "<br>");
          finalHtml = `<div dir="ltr">${introHtml}</div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">${fwdHeaderHtml}<br><br></div>${innerFwdHtml}</div>`;
        }
      }

      const sent = await api.sendEmail({
        ...composeData,
        text: finalText,
        html: finalHtml,
        attachments,
      });
      setComposeOpen(false);
      setComposeQuote(null);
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
        <img className="brand-logo" src="/icons/logo.png" alt="mymail" />
        <div>
          <div className="brand-title">mymail</div>
          <div className="brand-domain">{health?.domain || "manascharchi.com"}</div>
        </div>
      </div>

      <button className="btn-primary btn-block" onClick={() => openCompose("new")}>
        <EditIcon size={14} />
        <span>Compose</span>
      </button>

      <nav className="nav-section">
        <div className="nav-label">Folders</div>
        <button
          className={`nav-item ${folder === "inbox" ? "active" : ""}`}
          onClick={() => handleFolderChange("inbox")}
        >
          <span className="nav-item-left">
            <span className="nav-icon">
              <InboxIcon size={15} />
            </span>
            <span>Inbox</span>
          </span>
          <span className={`badge ${counts.inbox_unread > 0 ? "badge-unread" : ""}`}>
            {counts.inbox_unread > 0 ? counts.inbox_unread : counts.inbox}
          </span>
        </button>
        <button
          className={`nav-item ${folder === "outbox" ? "active" : ""}`}
          onClick={() => handleFolderChange("outbox")}
        >
          <span className="nav-item-left">
            <span className="nav-icon">
              <SendIcon size={15} />
            </span>
            <span>Outbox</span>
          </span>
          <span className="badge">{counts.outbox}</span>
        </button>
        <button
          className={`nav-item ${folder === "trash" ? "active" : ""}`}
          onClick={() => handleFolderChange("trash")}
        >
          <span className="nav-item-left">
            <span className="nav-icon">
              <TrashIcon size={15} />
            </span>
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
        {canDirectInstall && (
          <button className="btn-install-quiet" onClick={handleInstallApp}>
            <img className="pwa-mini-logo" src="/icons/logo.png" alt="" />
            <span>Download PWA</span>
          </button>
        )}
        {setupInfo?.allow_simulate_inbound && (
          <button className="btn-subtle" onClick={handleSimulateInbound}>
            Simulate Test Email
          </button>
        )}
        {health?.auth_required && (
          <button
            className="btn-ghost"
            style={{ justifyContent: "flex-start" }}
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
          <span>
            <kbd>/</kbd> search
          </span>
          <span>
            <kbd>c</kbd> compose
          </span>
          <span>
            <kbd>j</kbd>/<kbd>k</kbd> move
          </span>
        </div>
      </div>
    </>
  );

  if (authNeeded) {
    return (
      <div className="auth-screen">
        <form className="auth-card" onSubmit={handleLogin}>
          <div className="auth-brand">
            <img className="auth-brand-icon" src="/icons/logo.png" alt="mymail" />
            <div>
              <h1>mymail</h1>
              <div className="auth-domain">{health?.domain || "manascharchi.com"}</div>
            </div>
          </div>
          <p className="auth-sub">Enter your password to continue.</p>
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
          <button type="submit" className="btn-primary btn-block">
            Sign in
          </button>
          {canDirectInstall && (
            <button
              type="button"
              className="btn-install-quiet"
              style={{ marginTop: 10 }}
              onClick={handleInstallApp}
            >
              <img className="pwa-mini-logo" src="/icons/logo.png" alt="" />
              <span>Download mymail PWA</span>
            </button>
          )}
        </form>
      </div>
    );
  }

  const parsedSender = selectedEmail ? parseSender(selectedEmail.from_addr) : null;

  return (
    <div className="app-shell">
      {/* Mobile Header */}
      <header className={`mobile-topbar ${selectedId ? "hidden-mobile" : ""}`}>
        <div className="mobile-topbar-left">
          <button
            className="btn-icon"
            onClick={() => setMobileDrawerOpen(true)}
            aria-label="Open menu"
          >
            <MenuIcon size={18} />
          </button>
          <div className="mobile-brand-wrap">
            <img className="mobile-brand-logo" src="/icons/logo.png" alt="" />
            <span className="mobile-brand-title">mymail</span>
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, flexShrink: 0, alignItems: "center" }}>
          {canDirectInstall && (
            <button className="btn-subtle" onClick={handleInstallApp}>
              <img className="pwa-mini-logo" src="/icons/logo.png" alt="" />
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
        {canDirectInstall && !installDismissed && (
          <div className="pwa-banner">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
              <img className="pwa-mini-logo" src="/icons/logo.png" alt="" />
              <span>
                <strong>mymail</strong> works offline-ready as an app.
              </span>
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <button className="pwa-banner-link" onClick={handleInstallApp}>
                Download
              </button>
              <button className="btn-icon" onClick={dismissInstallBanner} title="Dismiss">
                <CloseIcon size={13} />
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
                placeholder={`Search ${folder}`}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
            <button
              className={`btn-icon ${loadingList ? "spin" : ""}`}
              onClick={loadEmails}
              title="Refresh"
              aria-label="Refresh"
            >
              <RefreshIcon size={15} />
            </button>
          </div>

          <div className="list-subbar">
            <div className="segmented" role="tablist" aria-label="Filter messages">
              {[
                ["all", "All"],
                ["unread", "Unread"],
                ["starred", "Starred"],
              ].map(([key, label]) => (
                <button
                  key={key}
                  role="tab"
                  aria-selected={filterMode === key}
                  className={`seg-btn ${filterMode === key ? "active" : ""}`}
                  onClick={() => setFilterMode(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
              {folder === "trash" && emails.length > 0 && (
                <button className="btn-ghost btn-danger-text" onClick={handleEmptyTrash}>
                  Empty
                </button>
              )}
              <button
                className="btn-ghost mobile-only"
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
                style={{ display: "flex", alignItems: "center", gap: 7, cursor: "pointer" }}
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
                <span className="mobile-only" style={{ fontSize: 12 }}>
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
                        className="btn-ghost btn-danger-text"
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
          {loadingList && emails.length === 0 ? (
            Array.from({ length: 5 }).map((_, idx) => (
              <div key={idx} className="skeleton-row">
                <div className="skeleton-box" style={{ width: 30, height: 30, borderRadius: "50%" }} />
                <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
                  <div className="skeleton-box" style={{ width: "48%", height: 12 }} />
                  <div className="skeleton-box" style={{ width: "78%", height: 12 }} />
                  <div className="skeleton-box" style={{ width: "92%", height: 10 }} />
                </div>
              </div>
            ))
          ) : emails.length === 0 ? (
            <div className="empty-state">
              <div className="empty-icon">
                <MailIcon size={19} />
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
              const peerRaw =
                email.direction === "outbound" ? `To: ${email.to_addr}` : email.from_addr;
              const peerDisplay =
                email.direction === "outbound" ? peerRaw : parseSender(email.from_addr).name;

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
                        <div className="monogram">{getInitial(peerDisplay)}</div>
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
                  </div>

                  <div className="email-row-main">
                    <div className="email-row-top">
                      <span className="email-sender">
                        {!email.is_read && <span className="unread-dot" />}
                        {peerDisplay}
                      </span>
                      <span className="email-time">{formatDate(email.created_at)}</span>
                      <div className="row-hover-actions" onClick={(e) => e.stopPropagation()}>
                        <button
                          className={`btn-icon ${email.is_starred ? "is-active" : ""}`}
                          onClick={(e) => handleToggleStar(email, e)}
                          title={email.is_starred ? "Unstar" : "Star"}
                        >
                          <StarIcon size={13} filled={email.is_starred} />
                        </button>
                        {folder !== "trash" && (
                          <button
                            className="btn-icon is-danger"
                            onClick={(e) => handleMoveOrDelete(email, "trash", e)}
                            title="Move to Trash"
                          >
                            <TrashIcon size={13} />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="email-subject">{email.subject}</div>
                    <div className="email-snippet-row">
                      <span className="email-snippet">{email.snippet || "(No preview)"}</span>
                      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        {email.is_starred && (
                          <span style={{ color: "var(--accent)", display: "inline-flex" }}>
                            <StarIcon size={11} filled />
                          </span>
                        )}
                        {email.attachment_count > 0 && (
                          <span className="mini-tag" title="Has attachments">
                            <PaperclipIcon size={10} />
                            <span>{email.attachment_count}</span>
                          </span>
                        )}
                        {email.delivery_status === "dry_run" && (
                          <span className="mini-tag dry">Dry-Run</span>
                        )}
                      </div>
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
            <div className="empty-icon">
              <MailIcon size={19} />
            </div>
            <h3>{loadingDetail ? "Loading message..." : "Select a message"}</h3>
            <p>Choose a message from the list to read, reply, or forward.</p>
          </div>
        ) : (
          <>
            <div className="reader-toolbar">
              <div className="reader-toolbar-group">
                <button
                  className="btn-ghost mobile-back-btn"
                  onClick={() => {
                    setSelectedId(null);
                    setSelectedEmail(null);
                  }}
                >
                  <ArrowLeftIcon size={15} />
                  <span>{folder}</span>
                </button>
                <button
                  className="btn-subtle desktop-only"
                  onClick={() => openCompose("reply", selectedEmail)}
                >
                  <ReplyIcon size={14} />
                  <span>Reply</span>
                </button>
                <button
                  className="btn-ghost desktop-only"
                  onClick={() => openCompose("reply_all", selectedEmail)}
                >
                  Reply All
                </button>
                <button
                  className="btn-ghost desktop-only"
                  onClick={() => openCompose("forward", selectedEmail)}
                >
                  <ForwardIcon size={14} />
                  <span>Forward</span>
                </button>
              </div>

              <div className="reader-toolbar-group">
                {selectedEmail.body_html && (
                  <div className="segmented" style={{ marginRight: 4 }}>
                    <button
                      className={`seg-btn ${viewMode === "html" ? "active" : ""}`}
                      onClick={() => setViewMode("html")}
                    >
                      HTML
                    </button>
                    <button
                      className={`seg-btn ${viewMode === "text" ? "active" : ""}`}
                      onClick={() => setViewMode("text")}
                    >
                      Text
                    </button>
                  </div>
                )}

                <button
                  className="btn-ghost"
                  onClick={() => handleToggleRead(selectedEmail)}
                  title={selectedEmail.is_read ? "Mark unread" : "Mark read"}
                >
                  {selectedEmail.is_read ? "Unread" : "Read"}
                </button>

                <span className="toolbar-sep" />

                <button
                  className={`btn-icon ${selectedEmail.is_starred ? "is-active" : ""}`}
                  onClick={() => handleToggleStar(selectedEmail)}
                  title={selectedEmail.is_starred ? "Unstar" : "Star"}
                  aria-label={selectedEmail.is_starred ? "Unstar" : "Star"}
                >
                  <StarIcon size={15} filled={selectedEmail.is_starred} />
                </button>

                {selectedEmail.folder === "trash" ? (
                  <>
                    <button
                      className="btn-icon"
                      onClick={() => handleMoveOrDelete(selectedEmail, "restore")}
                      title="Restore"
                      aria-label="Restore"
                    >
                      <RotateCcwIcon size={15} />
                    </button>
                    <button
                      className="btn-icon is-danger"
                      onClick={() => handleMoveOrDelete(selectedEmail, "delete_forever")}
                      title="Delete permanently"
                      aria-label="Delete permanently"
                    >
                      <TrashIcon size={15} />
                    </button>
                  </>
                ) : (
                  <button
                    className="btn-icon is-danger"
                    onClick={() => handleMoveOrDelete(selectedEmail, "trash")}
                    title="Move to Trash"
                    aria-label="Move to Trash"
                  >
                    <TrashIcon size={15} />
                  </button>
                )}
              </div>
            </div>

            <div className="reader-header">
              <h1 className="reader-subject">{selectedEmail.subject}</h1>
              <div className="reader-sender-bar">
                <div className="reader-sender-left">
                  <div className="reader-avatar">{getInitial(parsedSender?.name)}</div>
                  <div>
                    <div className="reader-from-line">
                      <span className="reader-from-name">{parsedSender?.name}</span>
                      {parsedSender?.email && parsedSender.email !== parsedSender.name && (
                        <button
                          type="button"
                          className="copy-addr-btn"
                          onClick={() => copyAddress(parsedSender.email)}
                          title="Copy address"
                        >
                          &lt;{parsedSender.email}&gt;
                        </button>
                      )}
                    </div>
                    <div className="reader-to-line">
                      To {selectedEmail.to_addr}
                      {selectedEmail.cc_addr ? ` · Cc ${selectedEmail.cc_addr}` : ""}
                      {selectedEmail.reply_to && selectedEmail.reply_to !== selectedEmail.from_addr
                        ? ` · Reply-To ${selectedEmail.reply_to}`
                        : ""}
                    </div>
                  </div>
                </div>
                <div className="reader-date">
                  <span>{formatFullDate(selectedEmail.created_at)}</span>
                  {selectedEmail.delivery_status === "dry_run" && (
                    <span className="mini-tag dry">Dry-Run</span>
                  )}
                  {selectedEmail.delivery_status === "sent" && (
                    <span className="mini-tag sent">Sent</span>
                  )}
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
                    <PaperclipIcon size={12} />
                    <span>{att.filename}</span>
                    <span style={{ color: "var(--text-faint)" }}>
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
                className="btn-primary"
                onClick={() => openCompose("reply", selectedEmail)}
              >
                <ReplyIcon size={14} />
                <span>Reply</span>
              </button>
              <button
                className="btn-subtle"
                onClick={() => openCompose("reply_all", selectedEmail)}
              >
                <span>Reply All</span>
              </button>
              <button
                className="btn-subtle"
                onClick={() => openCompose("forward", selectedEmail)}
              >
                <ForwardIcon size={14} />
                <span>Forward</span>
              </button>
            </div>
          </>
        )}
      </main>

      {/* Borderless Inline Compose Sheet */}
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
                  className="btn-icon"
                  onClick={() => setComposeOpen(false)}
                  aria-label="Close"
                >
                  <CloseIcon size={16} />
                </button>
                <h2>
                  {composeQuote?.mode === "reply"
                    ? "Reply"
                    : composeQuote?.mode === "forward"
                    ? "Forward"
                    : "New message"}
                </h2>
              </div>
              <button type="submit" className="modal-top-send" disabled={sending}>
                {sending ? "Sending..." : "Send"}
              </button>
            </div>

            <div className="compose-sheet-body">
              {health?.dry_run && (
                <div className="notice warning" style={{ margin: "10px 16px 0" }}>
                  <strong>Dry-Run:</strong> No outbound key configured. Message will save to Outbox.
                </div>
              )}

              <div className="compose-row">
                <span className="compose-row-label">From</span>
                <input
                  className="compose-row-input"
                  type="text"
                  value={composeData.from_email}
                  onChange={(e) =>
                    setComposeData((d) => ({ ...d, from_email: e.target.value }))
                  }
                  placeholder={`m@${health?.domain || "manascharchi.com"}`}
                  required
                />
              </div>

              <div className="compose-row">
                <span className="compose-row-label">To</span>
                <input
                  ref={composeToRef}
                  className="compose-row-input"
                  type="text"
                  value={composeData.to}
                  onChange={(e) => setComposeData((d) => ({ ...d, to: e.target.value }))}
                  placeholder="recipient@example.com"
                  required
                />
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ fontSize: 12 }}
                  onClick={() => setShowCcBcc((v) => !v)}
                >
                  {showCcBcc ? "Hide Cc" : "Cc/Bcc"}
                </button>
              </div>

              {showCcBcc && (
                <>
                  <div className="compose-row">
                    <span className="compose-row-label">Cc</span>
                    <input
                      className="compose-row-input"
                      type="text"
                      value={composeData.cc}
                      onChange={(e) => setComposeData((d) => ({ ...d, cc: e.target.value }))}
                      placeholder="cc@example.com"
                    />
                  </div>
                  <div className="compose-row">
                    <span className="compose-row-label">Bcc</span>
                    <input
                      className="compose-row-input"
                      type="text"
                      value={composeData.bcc}
                      onChange={(e) => setComposeData((d) => ({ ...d, bcc: e.target.value }))}
                      placeholder="bcc@example.com"
                    />
                  </div>
                </>
              )}

              <div className="compose-row">
                <span className="compose-row-label">Subject</span>
                <input
                  className="compose-row-input"
                  type="text"
                  value={composeData.subject}
                  onChange={(e) =>
                    setComposeData((d) => ({ ...d, subject: e.target.value }))
                  }
                  placeholder="Subject"
                />
              </div>

              <textarea
                ref={composeTextareaRef}
                className="compose-textarea"
                value={composeData.text}
                onChange={(e) => setComposeData((d) => ({ ...d, text: e.target.value }))}
                placeholder={composeQuote?.mode === "reply" ? "Write your reply..." : "Write a message..."}
              />

              {composeQuote && (
                <div className="compose-quote-wrap">
                  <div className="compose-quote-bar">
                    <button
                      type="button"
                      className="compose-quote-toggle"
                      onClick={() => setShowQuotedInCompose((v) => !v)}
                    >
                      <span>{showQuotedInCompose ? "Hide quoted text" : "⋯ Show quoted text"}</span>
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      style={{ fontSize: 11.5 }}
                      onClick={() => setComposeQuote(null)}
                    >
                      Remove quote
                    </button>
                  </div>
                  {showQuotedInCompose && (
                    <pre className="compose-quote-preview">
                      {`${composeQuote.headerLine}\n\n${composeQuote.plainText || "(Empty message)"}`}
                    </pre>
                  )}
                </div>
              )}

              <div className="compose-attachments-row">
                <label className="file-trigger">
                  <PaperclipIcon size={12} />
                  <span>Attach files</span>
                  <input
                    type="file"
                    multiple
                    hidden
                    onChange={(e) => setComposeFiles(Array.from(e.target.files || []))}
                  />
                </label>
                {composeFiles.length > 0 && (
                  <span>
                    {composeFiles.map((f) => `${f.name} (${formatBytes(f.size)})`).join(", ")}
                  </span>
                )}
              </div>
            </div>

            <div className="modal-footer desktop-only">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setComposeOpen(false)}
              >
                Discard
              </button>
              <button type="submit" className="btn-primary" disabled={sending}>
                <SendIcon size={13} />
                <span>{sending ? "Sending..." : health?.dry_run ? "Save to Outbox" : "Send"}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {toast && <div className={`toast ${toast.isError ? "error" : ""}`}>{toast.message}</div>}
    </div>
  );
}
