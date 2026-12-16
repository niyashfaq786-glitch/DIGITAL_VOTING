// =====================================================================
// Digital Vote - UI & Security Helpers (Escaping, Toasts, Formatting)
// =====================================================================
(function () {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => document.querySelectorAll(s);

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getStatusBadge(status) {
    const map = {
      active: 'badge-success',
      upcoming: 'badge-info',
      closed: 'badge-neutral',
      published: 'badge-purple'
    };
    const labels = {
      active: 'Active',
      upcoming: 'Upcoming',
      closed: 'Closed',
      published: 'Published'
    };
    const safeStatus = esc(labels[status] || status);
    const pulse = status === 'active' ? ' badge-pulse' : '';
    return `<span class="badge ${map[status] || 'badge-neutral'} badge-dot${pulse}">${safeStatus}</span>`;
  }

  function formatDateTime(val) {
    if (!val || val === 'TBD') return val || 'TBD';
    const d = new Date(val);
    if (isNaN(d.getTime())) return String(val);
    return (
      d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) +
      ', ' +
      d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    );
  }

  function timeGreeting() {
    const h = new Date().getHours();
    return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  }

  function showToast(msg, type) {
    const icons = { success: 'check-circle', error: 'alert-circle', info: 'info' };
    const container = $('#toastContainer');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = `toast toast-${type || 'info'}`;

    const icon = document.createElement('i');
    icon.setAttribute('data-lucide', icons[type] || 'info');
    icon.className = 'toast-icon';

    const span = document.createElement('span');
    span.textContent = String(msg ?? '');

    toast.appendChild(icon);
    toast.appendChild(span);
    container.appendChild(toast);

    if (window.lucide) {
      window.lucide.createIcons({ nodes: [toast] });
    }
    setTimeout(() => {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 4200);
  }

  function friendlyError(err, fallback) {
    const raw = String((err && err.message) || err || '');
    const lower = raw.toLowerCase();
    if (!raw) return fallback || 'Something went wrong. Please try again.';
    if (lower.includes('invalid login credentials')) return 'Incorrect ID/email or password.';
    if (lower.includes('email not confirmed')) return 'Account email is not confirmed. Contact your administrator.';
    if (lower.includes('too many requests') || lower.includes('rate limit')) {
      return 'Too many attempts. Please wait a moment and try again.';
    }
    if (lower.includes('network') || lower.includes('failed to fetch')) {
      return 'Network error. Please check your internet connection and Supabase configuration.';
    }
    if (
      lower.includes('already voted') ||
      lower.includes('not eligible') ||
      lower.includes('not currently open') ||
      lower.includes('inactive') ||
      lower.includes('administrator') ||
      lower.includes('cancelled') ||
      lower.includes('not configured')
    ) {
      return raw;
    }
    return fallback || 'Unable to complete the request. Please try again.';
  }

  function setButtonLoading(btn, isLoading, loadingLabel) {
    if (!btn) return;
    if (isLoading) {
      btn.dataset.origHtml = btn.innerHTML;
      btn.disabled = true;
      btn.textContent = loadingLabel || 'Please wait...';
    } else {
      btn.disabled = false;
      if (btn.dataset.origHtml !== undefined) {
        btn.innerHTML = btn.dataset.origHtml;
        delete btn.dataset.origHtml;
        if (window.lucide) window.lucide.createIcons({ nodes: [btn] });
      }
    }
  }

  window.$ = $;
  window.$$ = $$;
  window.esc = esc;
  window.getStatusBadge = getStatusBadge;
  window.formatDateTime = formatDateTime;
  window.timeGreeting = timeGreeting;
  window.showToast = showToast;
  window.friendlyError = friendlyError;
  window.setButtonLoading = setButtonLoading;
})();
