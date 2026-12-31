/**
 * Digital Vote UI Helpers
 * Safe DOM/escaping utilities and shared formatting helpers.
 */
(function (global) {
  "use strict";

  function escHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      }[ch];
    });
  }

  function setTextSafe(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value == null ? "" : String(value);
  }

  function formatDateTimeSafe(val) {
    if (!val || val === "TBD") return val || "TBD";
    const d = new Date(val);
    if (isNaN(d.getTime())) return String(val);
    return (
      d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) +
      ", " +
      d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    );
  }

  function getStatusBadgeSafe(status) {
    const map = {
      active: "badge-success",
      upcoming: "badge-info",
      closed: "badge-neutral",
      published: "badge-purple",
    };
    const label = {
      active: "Active",
      upcoming: "Upcoming",
      closed: "Closed",
      published: "Published",
    };
    const s = String(status || "upcoming");
    return `<span class="badge ${map[s] || "badge-neutral"} badge-dot${
      s === "active" ? " badge-pulse" : ""
    }">${escHtml(label[s] || s)}</span>`;
  }

  function initialsAvatarDataUrl(name) {
    const words = String(name || "C")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const initials = ((words[0]?.[0] || "C") + (words[1]?.[0] || "")).toUpperCase();
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect width="96" height="96" rx="48" fill="#0F7A55"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="#FFFFFF" font-family="Inter, sans-serif" font-size="34" font-weight="700">${escHtml(
      initials,
    )}</text></svg>`;
    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
  }

  function resolveCandidatePhotoUrl(candidate) {
    const path = candidate?.photo_path || candidate?.photoData || "";
    if (!path) return initialsAvatarDataUrl(candidate?.display_name || candidate?.name);
    if (/^https?:\/\//i.test(path) || /^data:image\//i.test(path)) return path;
    const sb = global.dvSupabase;
    if (sb) {
      const { data } = sb.storage.from("candidate-photos").getPublicUrl(path);
      if (data?.publicUrl) return data.publicUrl;
    }
    return initialsAvatarDataUrl(candidate?.display_name || candidate?.name);
  }

  function showToastSafe(msg, type, opts) {
    if (type !== "error" && !opts?.force && global.state?.notifPrefs?.inApp === false) return;
    const icons = { success: "check-circle", error: "alert-circle", info: "info" };
    const container = document.getElementById("toastContainer");
    if (!container) return;
    const toast = document.createElement("div");
    toast.className = `toast toast-${icons[type] ? type : "info"}`;
    const iconEl = document.createElement("i");
    iconEl.setAttribute("data-lucide", icons[type] || "info");
    iconEl.className = "toast-icon";
    const span = document.createElement("span");
    span.textContent = String(msg == null ? "" : msg);
    toast.appendChild(iconEl);
    toast.appendChild(span);
    container.appendChild(toast);
    global.lucide?.createIcons({ nodes: [toast] });
    setTimeout(() => {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 4200);
  }

  let iconRaf = 0;
  function refreshIcons(rootEl) {
    if (!global.lucide || typeof global.lucide.createIcons !== "function") return;
    if (rootEl && rootEl instanceof Element) {
      if (rootEl.querySelector("i[data-lucide]")) {
        global.lucide.createIcons({ nodes: [rootEl] });
      }
      return;
    }
    if (iconRaf) return;
    iconRaf = global.requestAnimationFrame(() => {
      iconRaf = 0;
      if (document.querySelector("i[data-lucide]")) {
        global.lucide.createIcons();
      }
    });
  }

  function debounce(fn, waitMs) {
    let timer = 0;
    return function debounced(...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), waitMs || 150);
    };
  }

  global.esc = escHtml;
  global.setText = setTextSafe;
  global.formatDateTime = formatDateTimeSafe;
  global.getStatusBadge = getStatusBadgeSafe;
  global.showToast = showToastSafe;

  global.dvUi = {
    esc: escHtml,
    setText: setTextSafe,
    formatDateTime: formatDateTimeSafe,
    getStatusBadge: getStatusBadgeSafe,
    initialsAvatarDataUrl,
    resolveCandidatePhotoUrl,
    showToast: showToastSafe,
    refreshIcons,
    debounce,
  };
})(window);
