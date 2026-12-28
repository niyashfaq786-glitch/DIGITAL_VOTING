/**
 * Digital Vote Voting-Only Proctoring Module
 * Active ONLY from secure voting entry until accepted submission, cancellation, or expiry.
 * Camera/mic remain OFF unless an election policy explicitly enables them and the student consents.
 * Ballot choices are NEVER inspected or stored in proctoring records.
 */
(function (global) {
  "use strict";

  const BASE_MSG =
    "Secure voting mode: tab switches, focus loss, and disconnections are noted during voting only. Your ballot choices are never logged.";

  let lastSignalAt = 0;
  let activePolicy = null;
  let activeMediaStream = null;

  function isVotingActivePage() {
    const page = global.state?.currentPage;
    return (
      (page === "voting" || page === "vote-review") &&
      !!global.state?.voting?.sessionId &&
      !global.state?.voting?.submitted
    );
  }

  function stopMediaTracks() {
    if (activeMediaStream) {
      activeMediaStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {}
      });
      activeMediaStream = null;
    }
    const vid = document.getElementById("proctorCamPreview");
    if (vid) {
      vid.srcObject = null;
      vid.style.display = "none";
    }
  }

  function updateConsentUi() {
    const consentWrap = document.getElementById("proctorConsentWrap");
    const statusBadge = document.getElementById("proctorStatusBadge");
    const nextBtn = document.getElementById("votingNextBtn");
    const mode = global.state?.voting?.sessionMode || "BROWSER_ONLY";
    const proctorOff = activePolicy && activePolicy.proctoring_enabled === false;
    const needsConsent =
      !proctorOff &&
      activePolicy?.camera_required &&
      mode === "AWAITING_CONSENT";

    if (consentWrap) consentWrap.classList.toggle("hidden", !needsConsent);
    if (statusBadge) {
      statusBadge.textContent = proctorOff
        ? "Proctoring Off"
        : mode === "CAMERA_MIC_ADVISORY" || mode === "PROCTORED_FULL"
        ? "Camera Proctored"
        : mode === "ACCESSIBLE_FALLBACK"
        ? "Accessible Fallback"
        : needsConsent
        ? "Consent Needed"
        : "Browser Proctoring";
    }
    if (needsConsent && nextBtn) {
      nextBtn.disabled = true;
    }
  }

  function applySessionStatusUi(status, eventLabel) {
    const msgEl = document.getElementById("proctorMsg");
    const btnEl = document.getElementById("proctorBtn");
    const nextBtn = document.getElementById("votingNextBtn");

    if (status === "suspended" || status === "SUSPENDED_PENDING_REVIEW" || status === "ACCESS_SUSPENDED") {
      if (msgEl) {
        msgEl.textContent =
          "Voting session suspended for administrator review due to repeated integrity signals. Contact the election officer to appeal; any already accepted ballot is never affected.";
      }
      if (btnEl) btnEl.classList.add("hidden");
      if (nextBtn) nextBtn.disabled = true;
      updateConsentUi();
      return;
    }

    if (status === "paused") {
      if (msgEl) {
        msgEl.textContent = `Voting paused (${eventLabel || "integrity signal"}). Click Revalidate to continue.`;
      }
      if (btnEl) btnEl.classList.remove("hidden");
      if (nextBtn) nextBtn.disabled = true;
      updateConsentUi();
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
    updateConsentUi();
  }

  global.initVotingProctoring = function initVotingProctoring(sessionPayload) {
    stopMediaTracks();
    lastSignalAt = 0;
    activePolicy = sessionPayload?.policy || null;
    applySessionStatusUi(global.state?.voting?.sessionStatus || "active", null);
  };

  global.resetProctor = function resetProctor() {
    lastSignalAt = 0;
    if (!isVotingActivePage()) {
      stopMediaTracks();
      activePolicy = null;
    }
    const status = global.state?.voting?.sessionStatus || "active";
    applySessionStatusUi(status, null);
  };

  global.stopProctoringMedia = stopMediaTracks;

  global.acceptProctoringConsent = async function acceptProctoringConsent() {
    const sessionId = global.state?.voting?.sessionId;
    if (!sessionId) return;
    const needAudio = Boolean(activePolicy?.microphone_required);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: needAudio });
      activeMediaStream = stream;
      const vid = document.getElementById("proctorCamPreview");
      if (vid) {
        vid.srcObject = stream;
        vid.style.display = "block";
      }
      await global.dvApi.updateProctoringSessionConsent(sessionId, {
        session_mode: "CAMERA_MIC_ADVISORY",
        camera_consent_granted: true,
        mic_consent_granted: needAudio,
        camera_state: "GRANTED",
        mic_state: needAudio ? "GRANTED" : "NOT_REQUESTED",
        ai_model_status: "READY",
      });
      if (global.state?.voting) global.state.voting.sessionMode = "CAMERA_MIC_ADVISORY";
      applySessionStatusUi(global.state?.voting?.sessionStatus || "active", null);
      global.showToast?.("Proctoring camera verified. You may vote now.", "success");
    } catch (err) {
      global.showToast?.(
        err?.message || "Camera access declined or unavailable. You may use Accessible Fallback below.",
        "error",
      );
    }
  };

  global.chooseAccessibleFallback = async function chooseAccessibleFallback() {
    const sessionId = global.state?.voting?.sessionId;
    if (!sessionId) return;
    stopMediaTracks();
    try {
      await global.dvApi.updateProctoringSessionConsent(sessionId, {
        session_mode: "ACCESSIBLE_FALLBACK",
        camera_consent_granted: false,
        mic_consent_granted: false,
        camera_state: "NOT_REQUESTED",
        mic_state: "NOT_REQUESTED",
        ai_model_status: "DISABLED",
      });
      if (global.state?.voting) global.state.voting.sessionMode = "ACCESSIBLE_FALLBACK";
      applySessionStatusUi(global.state?.voting?.sessionStatus || "active", null);
      global.showToast?.("Accessible fallback mode enabled for this voting session.", "info");
    } catch (err) {
      global.showToast?.(err?.message || "Could not enable accessible fallback mode.", "error");
    }
  };

  global.proctorSignal = async function proctorSignal(eventType, severity) {
    if (!isVotingActivePage()) return;
    if (activePolicy && activePolicy.proctoring_enabled === false) return;
    const now = Date.now();
    if (now - lastSignalAt < 1500) return;
    lastSignalAt = now;

    const sessionId = global.state.voting.sessionId;
    try {
      const res = await global.dvApi.logProctoringEvent(sessionId, eventType, severity || 1);
      global.state.voting.sessionStatus = res?.status || "active";
      applySessionStatusUi(global.state.voting.sessionStatus, eventType);
    } catch {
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
    if (document.hidden && (!activePolicy || activePolicy.browser_monitoring_enabled !== false)) {
      global.proctorSignal("Tab switched", 1);
    }
  });
  window.addEventListener("blur", () => {
    if (isVotingActivePage() && (!activePolicy || activePolicy.browser_monitoring_enabled !== false)) {
      global.proctorSignal("Window focus lost", 1);
    }
  });
  window.addEventListener("offline", () => {
    global.proctorSignal("Connection lost", 1);
  });
  document.addEventListener("fullscreenchange", () => {
    if (isVotingActivePage() && activePolicy?.fullscreen_monitoring_enabled && !document.fullscreenElement) {
      global.proctorSignal("Fullscreen exited", 2);
    }
  });
})(window);
