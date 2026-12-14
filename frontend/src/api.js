const TOKEN_KEY = "mailbox_auth_token";

export function getStoredToken() {
  return localStorage.getItem(TOKEN_KEY) || "";
}

export function setStoredToken(token) {
  if (token) {
    localStorage.setItem(TOKEN_KEY, token);
  } else {
    localStorage.removeItem(TOKEN_KEY);
  }
}

async function request(path, options = {}) {
  const token = getStoredToken();
  const headers = {
    ...(options.headers || {}),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (options.body && !(options.body instanceof FormData) && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(path, { ...options, headers });
  if (res.status === 401) {
    const err = new Error("Unauthorized");
    err.status = 401;
    throw err;
  }
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const data = await res.json();
      if (data.detail) {
        message = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail);
      }
    } catch {
      // ignore non-json errors
    }
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

export const api = {
  health: () => request("/api/health"),
  login: (password) =>
    request("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),
  getSetup: () => request("/api/config/setup"),
  listEmails: ({ folder, q = "", filterMode = "all", limit = 100, offset = 0 }) => {
    const params = new URLSearchParams({
      folder,
      q,
      filter_mode: filterMode,
      limit: String(limit),
      offset: String(offset),
    });
    return request(`/api/emails?${params.toString()}`);
  },
  getEmail: (id, markRead = true) =>
    request(`/api/emails/${id}?mark_read=${markRead ? "true" : "false"}`),
  updateEmail: (id, payload) =>
    request(`/api/emails/${id}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteEmail: (id, permanent = false) =>
    request(`/api/emails/${id}?permanent=${permanent ? "true" : "false"}`, {
      method: "DELETE",
    }),
  bulkEmails: (ids, action) =>
    request("/api/emails/bulk", {
      method: "POST",
      body: JSON.stringify({ ids, action }),
    }),
  sendEmail: (payload) =>
    request("/api/emails/send", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  simulateInbound: (payload) =>
    request("/api/emails/simulate-inbound", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  downloadAttachment: async (attachmentId, filename) => {
    const token = getStoredToken();
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const res = await fetch(`/api/attachments/${attachmentId}`, { headers });
    if (!res.ok) {
      throw new Error(`Failed to download attachment (${res.status})`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
};
