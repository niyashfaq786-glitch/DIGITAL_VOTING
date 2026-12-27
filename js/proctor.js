/**
 * Digital Vote Voting-Only Proctoring Module
 * Active ONLY from secure voting entry until accepted submission, cancellation, or expiry.
 * Webcam is strictly OFF by default; no audio/video recording or ballot choices are ever logged.
 */
(function (global) {
  "use strict";

  const BASE_MSG =
    "Secure voting mode: tab switches, focus loss, and disconnections are noted during voting only. The webcam is off and your choices are never logged.";

  let lastSignalAt = 0;

  function isVotingActivePage() {
    const page = global.state?.currentPage;
    return (
      (page === "voting" || page === "vote-review") &&
      !!global.state?.voting?.sessionId &&
      !global.state?.voting?.submitted
    );
  }

  function applySessionStatusUi(status, eventLabel) {
    const msgEl = document.getElementById("proctorMsg");
    const btnEl = document.getElementById("proctorBtn");
    const nextBtn = document.getElementById("votingNextBtn");

    if (status === "suspended") {
      if (msgEl) {
        msgEl.textContent =
          "Voting session suspended for administrator review due to repeated integrity signals. Contact the election officer to appeal; any already accepted ballot is never affected.";
      }
      if (btnEl) btnEl.classList.add("hidden");
      if (nextBtn) nextBtn.disabled = true;
      return;
    }

    if (status === "paused") {
      if (msgEl) {
        msgEl.textContent = `Voting paused (${eventLabel || "integrity signal"}). Click Revalidate to continue.`;
      }
      if (btnEl) btnEl.classList.remove("hidden");
      if (nextBtn) nextBtn.disabled = true;
      return;
    }

    if (eventLabel) {
      if (msgEl) {
        msgEl.textContent = `Warning: ${eventLabel}. Please stay on this voting screen until you submit.`;
      }
    } else if (msgEl) {
      msgEl.textContent = BASE_MSG;
    }
    if (btnEl) btnEl.classList.add("hidden");
    if (nextBtn) nextBtn.disabled = false;
  }

  global.resetProctor = function resetProctor() {
    lastSignalAt = 0;
    const status = global.state?.voting?.sessionStatus || "active";
    applySessionStatusUi(status, null);
  };

  global.proctorSignal = async function proctorSignal(eventType, severity) {
    if (!isVotingActivePage()) return;
    // Debounce simultaneous visibilitychange + blur within 1.5s
    const now = Date.now();
    if (now - lastSignalAt < 1500) return;
    lastSignalAt = now;

    const sessionId = global.state.voting.sessionId;
    try {
      const res = await global.dvApi.logProctoringEvent(sessionId, eventType, severity || 1);
      global.state.voting.sessionStatus = res?.status || "active";
      applySessionStatusUi(global.state.voting.sessionStatus, eventType);
    } catch {
      // Do not falsely invalidate voting on transient logging failures; keep conservative UI warning
      applySessionStatusUi("active", eventType);
    }
  };

  global.proctorRevalidate = async function proctorRevalidate() {
    const sessionId = global.state?.voting?.sessionId;
    if (!sessionId) return;
    try {
      const res = await global.dvApi.revalidateVotingSession(sessionId);
      global.state.voting.sessionStatus = res?.status || "active";
      applySessionStatusUi("active", null);
      global.showToast?.("Voting session revalidated.", "success");
    } catch (err) {
      global.showToast?.(err?.message || "Could not revalidate session.", "error");
    }
  };

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) global.proctorSignal("Tab switched", 1);
  });
  window.addEventListener("blur", () => {
    if (isVotingActivePage()) global.proctorSignal("Window focus lost", 1);
  });
  window.addEventListener("offline", () => {
    global.proctorSignal("Connection lost", 1);
  });
})(window);
