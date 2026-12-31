/**
 * Digital Vote Auto-Enabled Proctoring Module
 * Auto-enables Camera, Microphone, Multiple-Face/Presence Detection, Noise & Browser Proctoring.
 * Any proctoring violation permanently cancels the voter's session for that election and reports directly to Admin.
 * Ballot choices are NEVER inspected or stored in proctoring records.
 */
(function (global) {
  "use strict";

  const BASE_MSG =
    "Auto proctoring active (camera, mic, multi-face, focus, fullscreen). Any violation permanently cancels your voting and reports to the administrator.";

  let activePolicy = null;
  let activeMediaStream = null;
  let detectorTimer = null;
  let noiseTimer = null;
  let audioCtx = null;
  let cancellingInProgress = false;
  let awaitingPermissionPrompt = false;
  let fullscreenArmed = false;

  // Detection counters
  let faceDetectorInstance = null;
  let detectorCanvas = null;
  let detectorCtx = null;
  let multiFaceStreak = 0;
  let darkFrameStreak = 0;
  let faceMissingSince = 0;
  let faceSeenOnce = false;
  let loudNoiseStreak = 0;

  function isVotingActivePage() {
    const page = global.state?.currentPage;
    return (
      (page === "voting" || page === "vote-review") &&
      !!global.state?.voting?.sessionId &&
      !global.state?.voting?.submitted &&
      global.state?.voting?.sessionStatus === "active"
    );
  }

  function stopDetectors() {
    if (detectorTimer) {
      clearInterval(detectorTimer);
      detectorTimer = null;
    }
    if (noiseTimer) {
      clearInterval(noiseTimer);
      noiseTimer = null;
    }
    if (audioCtx) {
      try {
        audioCtx.close();
      } catch {}
      audioCtx = null;
    }
    multiFaceStreak = 0;
    darkFrameStreak = 0;
    faceMissingSince = 0;
    faceSeenOnce = false;
    loudNoiseStreak = 0;
  }

  function stopMediaTracks() {
    stopDetectors();
    fullscreenArmed = false;
    const stream = activeMediaStream;
    activeMediaStream = null;
    if (stream) {
      stream.getTracks().forEach((t) => {
        try {
          t.onended = null;
          t.stop();
        } catch {}
      });
    }
    const vid = document.getElementById("proctorCamPreview");
    if (vid) {
      vid.srcObject = null;
      vid.style.display = "none";
    }
    if (document.fullscreenElement && typeof document.exitFullscreen === "function") {
      document.exitFullscreen().catch(() => {});
    }
  }

  function renderCancelledScreen(reason) {
    const esc = global.dvUi?.esc || ((s) => String(s || ""));
    const content = document.getElementById("votingContent");
    if (content) {
      content.innerHTML = `<div class="glass-solid" style="padding:2.5rem 2rem;text-align:center;border:2px solid var(--danger)">
        <div style="width:64px;height:64px;border-radius:50%;background:var(--danger-bg);color:var(--danger);display:flex;align-items:center;justify-content:center;margin:0 auto 1rem">
          <i data-lucide="shield-alert" style="width:32px;height:32px"></i>
        </div>
        <h2 style="color:var(--danger);margin-bottom:0.5rem">Voting Permanently Cancelled</h2>
        <p style="max-width:520px;margin:0 auto 1rem;color:var(--text-secondary)">${esc(reason || "A proctoring violation was detected during your voting session.")}</p>
        <p class="text-sm text-muted" style="max-width:520px;margin:0 auto 1.5rem">Your voting access for this election has been permanently cancelled and this incident has been reported to the election administrator.</p>
        <button type="button" class="btn btn-primary" onclick="navigateTo('dashboard')">Return to Dashboard</button>
      </div>`;
      global.dvUi?.refreshIcons?.(content);
    }
    const prevBtn = document.getElementById("votingPrevBtn");
    const nextBtn = document.getElementById("votingNextBtn");
    if (prevBtn) prevBtn.style.visibility = "hidden";
    if (nextBtn) nextBtn.disabled = true;
  }

  function updateConsentUi() {
    const consentWrap = document.getElementById("proctorConsentWrap");
    const statusBadge = document.getElementById("proctorStatusBadge");
    const nextBtn = document.getElementById("votingNextBtn");
    const status = global.state?.voting?.sessionStatus || "active";
    const mode = global.state?.voting?.sessionMode || "AWAITING_CONSENT";
    const proctorOff = activePolicy && activePolicy.proctoring_enabled === false;
    const isCancelled = ["ACCESS_SUSPENDED", "SUSPENDED_PENDING_REVIEW", "suspended", "revoked"].includes(status);

    if (isCancelled) {
      if (consentWrap) consentWrap.classList.add("hidden");
      if (statusBadge) {
        statusBadge.className = "badge badge-danger";
        statusBadge.textContent = "Cancelled & Reported";
      }
      if (nextBtn) nextBtn.disabled = true;
      return;
    }

    const needsConsent =
      !proctorOff &&
      (activePolicy?.camera_required !== false || activePolicy?.microphone_required !== false) &&
      mode !== "CAMERA_MIC_ADVISORY";

    if (consentWrap) consentWrap.classList.toggle("hidden", !needsConsent);
    if (statusBadge) {
      statusBadge.className = needsConsent ? "badge badge-warning" : "badge badge-success";
      statusBadge.textContent = proctorOff
        ? "Proctoring Off"
        : needsConsent
        ? "Camera & Mic Required"
        : "Auto Proctored";
    }
    if (needsConsent && nextBtn) {
      nextBtn.disabled = true;
    } else if (!needsConsent && nextBtn && status === "active") {
      nextBtn.disabled = false;
    }
  }

  function applySessionStatusUi(status, eventLabel) {
    const msgEl = document.getElementById("proctorMsg");
    const btnEl = document.getElementById("proctorBtn");
    const nextBtn = document.getElementById("votingNextBtn");

    if (btnEl) btnEl.classList.add("hidden");

    if (["ACCESS_SUSPENDED", "SUSPENDED_PENDING_REVIEW", "suspended", "revoked"].includes(status)) {
      const reasonText = eventLabel || "Proctoring integrity violation detected";
      if (msgEl) {
        msgEl.textContent = `Voting permanently cancelled (${reasonText}). Reported to administrator.`;
      }
      renderCancelledScreen(reasonText);
      updateConsentUi();
      return;
    }

    if (msgEl) {
      msgEl.textContent =
        activePolicy && activePolicy.proctoring_enabled === false
          ? "Proctoring is disabled by election policy."
          : BASE_MSG;
    }
    if (nextBtn) nextBtn.disabled = false;
    updateConsentUi();
  }

  /**
   * Lightweight offscreen YCbCr multi-cluster skin detector fallback
   * for browsers where window.FaceDetector is unavailable.
   */
  function estimateFacesBySkinClusters(videoEl) {
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) {
      return { obstructed: false, count: 1 };
    }
    if (!detectorCanvas) {
      detectorCanvas = document.createElement("canvas");
      detectorCanvas.width = 80;
      detectorCanvas.height = 60;
      detectorCtx = detectorCanvas.getContext("2d", { willReadFrequently: true });
    }
    const w = 80;
    const h = 60;
    detectorCtx.drawImage(videoEl, 0, 0, w, h);
    const data = detectorCtx.getImageData(0, 0, w, h).data;

    let sumY = 0;
    let sumSqY = 0;
    const skin = new Uint8Array(w * h);
    const upperH = Math.floor(h * 0.85);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        sumY += luma;
        sumSqY += luma * luma;
        if (y < upperH) {
          const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
          const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
          if (luma > 45 && cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173) {
            skin[y * w + x] = 1;
          }
        }
      }
    }

    const n = w * h;
    const mean = sumY / n;
    const variance = sumSqY / n - mean * mean;
    if (mean < 8 && variance < 6) {
      return { obstructed: true, count: 0 };
    }

    const visited = new Uint8Array(n);
    const clusters = [];
    const q = new Int32Array(n);

    for (let idx = 0; idx < upperH * w; idx++) {
      if (!skin[idx] || visited[idx]) continue;
      let head = 0;
      let tail = 0;
      q[tail++] = idx;
      visited[idx] = 1;
      let minX = w;
      let maxX = 0;
      let area = 0;

      while (head < tail) {
        const cur = q[head++];
        const cx = cur % w;
        const cy = (cur / w) | 0;
        area++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;

        const nbs = [cur - 1, cur + 1, cur - w, cur + w];
        for (let k = 0; k < 4; k++) {
          const nb = nbs[k];
          if (nb < 0 || nb >= upperH * w || visited[nb] || !skin[nb]) continue;
          if (k === 0 && cx === 0) continue;
          if (k === 1 && cx === w - 1) continue;
          visited[nb] = 1;
          q[tail++] = nb;
        }
      }

      if (area >= Math.round(n * 0.025) && maxX - minX >= 4) {
        clusters.push({ minX, maxX, cx: (minX + maxX) / 2, area });
      }
    }

    if (clusters.length >= 2) {
      clusters.sort((a, b) => b.area - a.area);
      const topTwo = clusters.slice(0, 2);
      if (Math.abs(topTwo[0].cx - topTwo[1].cx) > w * 0.16 && topTwo[1].area >= topTwo[0].area * 0.25) {
        return { obstructed: false, count: 2 };
      }
    }

    return { obstructed: false, count: clusters.length > 0 ? 1 : 0 };
  }

  function startCameraAndAudioDetectors(stream) {
    stopDetectors();
    if (!stream || (activePolicy && activePolicy.proctoring_enabled === false)) return;

    const videoEl = document.getElementById("proctorCamPreview");
    if (videoEl) {
      videoEl.srcObject = stream;
      videoEl.style.display = "block";
      videoEl.play?.().catch(() => {});
    }

    stream.getTracks().forEach((track) => {
      track.onended = () => {
        if (isVotingActivePage() && activeMediaStream) {
          global.proctorPermanentCancel("Camera or microphone disconnected during voting", 4);
        }
      };
    });

    if (typeof global.FaceDetector === "function" && !faceDetectorInstance) {
      try {
        faceDetectorInstance = new global.FaceDetector({ fastMode: true, maxDetectedFaces: 5 });
      } catch {
        faceDetectorInstance = null;
      }
    }

    detectorTimer = setInterval(async () => {
      if (!isVotingActivePage() || !activeMediaStream || cancellingInProgress) return;
      if (!videoEl || videoEl.readyState < 2) return;

      let obstructed = false;
      let faceCount = null;

      if (faceDetectorInstance && (!activePolicy || activePolicy.multiple_face_detection_enabled !== false)) {
        try {
          const faces = await faceDetectorInstance.detect(videoEl);
          faceCount = Array.isArray(faces) ? faces.length : 0;
        } catch {
          faceDetectorInstance = null;
        }
      }

      if (faceCount === null) {
        const res = estimateFacesBySkinClusters(videoEl);
        obstructed = res.obstructed;
        faceCount = res.count;
      } else if (faceCount === 0) {
        const res = estimateFacesBySkinClusters(videoEl);
        obstructed = res.obstructed;
      }

      if (obstructed) {
        darkFrameStreak++;
        if (darkFrameStreak >= 3) {
          await global.proctorPermanentCancel("Camera obstructed or covered during voting", 4);
          return;
        }
      } else {
        darkFrameStreak = 0;
      }

      if (faceCount >= 2 && (!activePolicy || activePolicy.multiple_face_detection_enabled !== false)) {
        multiFaceStreak++;
        if (multiFaceStreak >= 2) {
          await global.proctorPermanentCancel("Multiple faces detected in camera view", 4);
          return;
        }
      } else {
        multiFaceStreak = 0;
      }

      if (faceCount >= 1) {
        faceSeenOnce = true;
        faceMissingSince = 0;
      } else if (!obstructed && faceSeenOnce && (!activePolicy || activePolicy.ai_face_monitoring_enabled !== false)) {
        if (!faceMissingSince) faceMissingSince = Date.now();
        const absenceMs = (Number(activePolicy?.face_absence_high_seconds || 8)) * 1000;
        if (Date.now() - faceMissingSince >= absenceMs) {
          await global.proctorPermanentCancel("Voter face absent from camera view", 4);
        }
      }
    }, 850);

    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length && (!activePolicy || activePolicy.background_noise_monitoring_enabled !== false)) {
      const AudioContextCtor = global.AudioContext || global.webkitAudioContext;
      if (AudioContextCtor) {
        try {
          audioCtx = new AudioContextCtor();
          const source = audioCtx.createMediaStreamSource(stream);
          const analyser = audioCtx.createAnalyser();
          analyser.fftSize = 512;
          source.connect(analyser);
          const samples = new Float32Array(analyser.fftSize);
          audioCtx.resume?.().catch(() => {});

          noiseTimer = setInterval(() => {
            if (!isVotingActivePage() || !activeMediaStream || cancellingInProgress) return;
            analyser.getFloatTimeDomainData(samples);
            let sum = 0;
            for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
            const rms = Math.sqrt(sum / samples.length);
            if (rms > 0.24) {
              loudNoiseStreak++;
              if (loudNoiseStreak >= 5) {
                global.proctorPermanentCancel("Loud background voice or noise detected during voting", 3);
              }
            } else {
              loudNoiseStreak = Math.max(0, loudNoiseStreak - 1);
            }
          }, 500);
        } catch {
          audioCtx = null;
        }
      }
    }
  }

  async function requestAllProctoringAccess() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Camera & microphone access requires HTTPS in a modern browser.");
    }
    awaitingPermissionPrompt = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 320 }, height: { ideal: 240 } },
        audio: true,
      });
      if (
        (!activePolicy || activePolicy.fullscreen_monitoring_enabled !== false) &&
        !document.fullscreenElement &&
        typeof document.documentElement.requestFullscreen === "function"
      ) {
        await document.documentElement.requestFullscreen().catch(() => {});
        if (document.fullscreenElement) {
          setTimeout(() => {
            if (isVotingActivePage() && document.fullscreenElement) fullscreenArmed = true;
          }, 900);
        }
      }
      return stream;
    } finally {
      setTimeout(() => {
        awaitingPermissionPrompt = false;
      }, 650);
    }
  }

  global.enableAndStartAutoProctoring = async function enableAndStartAutoProctoring() {
    const sessionId = global.state?.voting?.sessionId;
    if (!sessionId) return false;
    try {
      stopMediaTracks();
      const stream = await requestAllProctoringAccess();
      activeMediaStream = stream;
      startCameraAndAudioDetectors(stream);

      await global.dvApi.updateProctoringSessionConsent(sessionId, {
        session_mode: "CAMERA_MIC_ADVISORY",
        camera_consent_granted: true,
        mic_consent_granted: stream.getAudioTracks().length > 0,
        camera_state: "GRANTED",
        mic_state: stream.getAudioTracks().length > 0 ? "GRANTED" : "NOT_REQUESTED",
        ai_model_status: "READY",
      });
      if (global.state?.voting) global.state.voting.sessionMode = "CAMERA_MIC_ADVISORY";
      applySessionStatusUi(global.state?.voting?.sessionStatus || "active", null);
      return true;
    } catch (err) {
      global.showToast?.(
        err?.message || "Camera and microphone permissions are required to vote.",
        "error",
      );
      updateConsentUi();
      return false;
    }
  };

  global.acceptProctoringConsent = global.enableAndStartAutoProctoring;

  global.initVotingProctoring = async function initVotingProctoring(sessionPayload, preGrantedStream) {
    stopMediaTracks();
    cancellingInProgress = false;
    activePolicy = sessionPayload?.policy || { proctoring_enabled: true, camera_required: true, microphone_required: true };

    const status = global.state?.voting?.sessionStatus || "active";
    if (["ACCESS_SUSPENDED", "SUSPENDED_PENDING_REVIEW", "suspended", "revoked"].includes(status)) {
      applySessionStatusUi(status, "Prior proctoring violation");
      return;
    }

    if (activePolicy.proctoring_enabled === false) {
      applySessionStatusUi("active", null);
      return;
    }

    if (preGrantedStream) {
      activeMediaStream = preGrantedStream;
      startCameraAndAudioDetectors(preGrantedStream);
      if (
        activePolicy.fullscreen_monitoring_enabled !== false &&
        !document.fullscreenElement &&
        typeof document.documentElement.requestFullscreen === "function"
      ) {
        awaitingPermissionPrompt = true;
        document.documentElement
          .requestFullscreen()
          .then(() => {
            if (document.fullscreenElement) {
              setTimeout(() => {
                if (isVotingActivePage() && document.fullscreenElement) fullscreenArmed = true;
              }, 900);
            }
          })
          .catch(() => {})
          .finally(() => {
            setTimeout(() => {
              awaitingPermissionPrompt = false;
            }, 400);
          });
      }
      if (global.state?.voting) global.state.voting.sessionMode = "CAMERA_MIC_ADVISORY";
      global.dvApi
        .updateProctoringSessionConsent(sessionPayload.session_id, {
          session_mode: "CAMERA_MIC_ADVISORY",
          camera_consent_granted: true,
          mic_consent_granted: preGrantedStream.getAudioTracks().length > 0,
          camera_state: "GRANTED",
          mic_state: preGrantedStream.getAudioTracks().length > 0 ? "GRANTED" : "NOT_REQUESTED",
          ai_model_status: "READY",
        })
        .catch(() => {});
      applySessionStatusUi("active", null);
      return;
    }

    await global.enableAndStartAutoProctoring();
  };

  global.resetProctor = function resetProctor() {
    if (!isVotingActivePage() && global.state?.currentPage !== "voting" && global.state?.currentPage !== "vote-review") {
      stopMediaTracks();
      activePolicy = null;
      cancellingInProgress = false;
    }
    const status = global.state?.voting?.sessionStatus || "active";
    applySessionStatusUi(status, null);
  };

  global.stopProctoringMedia = stopMediaTracks;

  global.proctorPermanentCancel = async function proctorPermanentCancel(eventType, severity) {
    if (!isVotingActivePage() || cancellingInProgress) return;
    cancellingInProgress = true;

    const sessionId = global.state.voting.sessionId;
    const reason = String(eventType || "Proctoring violation detected");

    // Immediately lock client voting state & wipe in-memory ballot choices
    global.state.voting.sessionStatus = "ACCESS_SUSPENDED";
    global.state.voting.selections = {};
    stopMediaTracks();
    applySessionStatusUi("ACCESS_SUSPENDED", reason);

    try {
      await global.dvApi.logProctoringEvent(sessionId, reason, severity || 4);
      global.showToast?.(`Voting permanently cancelled (${reason}) and reported to admin.`, "error");
    } catch {
      global.showToast?.(`Voting permanently cancelled (${reason}).`, "error");
    } finally {
      cancellingInProgress = false;
    }
  };

  global.proctorSignal = global.proctorPermanentCancel;

  document.addEventListener("visibilitychange", () => {
    if (document.hidden && !awaitingPermissionPrompt && isVotingActivePage()) {
      if (!activePolicy || activePolicy.browser_monitoring_enabled !== false) {
        global.proctorPermanentCancel("Tab switched during voting", 4);
      }
    }
  });
  window.addEventListener("blur", () => {
    if (!awaitingPermissionPrompt && isVotingActivePage()) {
      if (!activePolicy || activePolicy.browser_monitoring_enabled !== false) {
        global.proctorPermanentCancel("Window focus lost during voting", 4);
      }
    }
  });
  window.addEventListener("offline", () => {
    if (isVotingActivePage()) {
      global.proctorPermanentCancel("Network connection lost during voting", 3);
    }
  });
  document.addEventListener("fullscreenchange", () => {
    if (fullscreenArmed && !document.fullscreenElement && !awaitingPermissionPrompt && isVotingActivePage()) {
      if (!activePolicy || activePolicy.fullscreen_monitoring_enabled !== false) {
        global.proctorPermanentCancel("Exited fullscreen mode during voting", 4);
      }
    }
  });
})(window);
