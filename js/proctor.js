/**
 * Digital Vote Complete Voting Proctoring Module
 * Supports:
 * - Camera & microphone permission verification + live state tracking
 * - Separate video & audio recording consent + AES-256-GCM encrypted segment upload with SHA-256
 * - AI face detection, face absence, multiple-face, gaze advisory, background noise advisory
 * - Browser tab-switch, focus-loss, fullscreen-exit, online/offline device status
 * - Live heartbeat sync, student warning notifications, and automatic suspension pending admin review
 * - Strict zero ballot inspection
 */
(function (global) {
  "use strict";

  const BASE_MSG =
    "Proctoring active during voting. Signals never store or expose your ballot choices.";

  let activePolicy = null;
  let activeMediaStream = null;
  let mediaRecorder = null;
  let segmentIndex = 0;
  let recordingSegmentStartedAt = 0;

  let detectorTimer = null;
  let noiseTimer = null;
  let heartbeatTimer = null;
  let audioCtx = null;

  let eventInFlight = false;
  let awaitingPermissionPrompt = false;
  let fullscreenArmed = false;

  // Detection state
  let faceDetectorInstance = null;
  let detectorCanvas = null;
  let detectorCtx = null;
  let multiFaceStreak = 0;
  let darkFrameStreak = 0;
  let gazeAwayStreak = 0;
  let faceMissingSince = 0;
  let faceMediumWarned = false;
  let faceSeenOnce = false;
  let loudNoiseStreak = 0;

  // Consent state tracked per session
  const deviceTelemetry = {
    cameraState: "NOT_REQUESTED",
    micState: "NOT_REQUESTED",
    aiModelStatus: "IDLE",
    recordingStatus: "DISABLED",
    deviceStatus: navigator.onLine ? "ONLINE" : "OFFLINE",
    videoRecConsent: false,
    audioRecConsent: false,
  };

  function isVotingActivePage() {
    const page = global.state?.currentPage;
    return (
      (page === "voting" || page === "vote-review") &&
      !!global.state?.voting?.sessionId &&
      !global.state?.voting?.submitted &&
      global.state?.voting?.sessionStatus === "active"
    );
  }

  async function computeSha256Hex(blob) {
    if (!global.crypto?.subtle) return "";
    const buf = await blob.arrayBuffer();
    const digest = await global.crypto.subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  function pickRecorderMimeType(includeVideo) {
    if (typeof global.MediaRecorder === "undefined") return "";
    const candidates = includeVideo
      ? ["video/webm;codecs=vp8,opus", "video/webm", "video/mp4"]
      : ["video/webm;codecs=opus", "video/webm", "audio/webm"];
    for (const m of candidates) {
      if (global.MediaRecorder.isTypeSupported(m)) return m;
    }
    return "";
  }

  function stopRecorder() {
    if (mediaRecorder) {
      try {
        if (mediaRecorder.state !== "inactive") {
          mediaRecorder.stop();
        }
      } catch {}
      mediaRecorder = null;
    }
    if (deviceTelemetry.recordingStatus === "RECORDING") {
      deviceTelemetry.recordingStatus = "STOPPED";
    }
  }

  function stopDetectors() {
    stopRecorder();
    if (detectorTimer) {
      clearInterval(detectorTimer);
      detectorTimer = null;
    }
    if (noiseTimer) {
      clearInterval(noiseTimer);
      noiseTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (audioCtx) {
      try {
        audioCtx.close();
      } catch {}
      audioCtx = null;
    }
    multiFaceStreak = 0;
    darkFrameStreak = 0;
    gazeAwayStreak = 0;
    faceMissingSince = 0;
    faceMediumWarned = false;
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
  }

  function updateTelemetryChips() {
    const camEl = document.getElementById("procChipCam");
    const micEl = document.getElementById("procChipMic");
    const recEl = document.getElementById("procChipRec");
    const aiEl = document.getElementById("procChipAi");
    const devEl = document.getElementById("procChipDev");

    if (camEl) camEl.textContent = `Cam: ${deviceTelemetry.cameraState}`;
    if (micEl) micEl.textContent = `Mic: ${deviceTelemetry.micState}`;
    if (recEl) recEl.textContent = `Rec: ${deviceTelemetry.recordingStatus}`;
    if (aiEl) aiEl.textContent = `AI: ${deviceTelemetry.aiModelStatus}`;
    if (devEl) devEl.textContent = `Net: ${deviceTelemetry.deviceStatus}`;
  }

  function renderSuspendedScreen(reason, statusLabel) {
    const esc = global.dvUi?.esc || ((s) => String(s || ""));
    const content = document.getElementById("votingContent");
    const isAccessRevoked = statusLabel === "ACCESS_SUSPENDED" || statusLabel === "revoked";
    if (content) {
      content.innerHTML = `<div class="glass-solid" style="padding:2.5rem 2rem;text-align:center;border:2px solid var(--danger)">
        <div style="width:64px;height:64px;border-radius:50%;background:var(--danger-bg);color:var(--danger);display:flex;align-items:center;justify-content:center;margin:0 auto 1rem">
          <i data-lucide="shield-alert" style="width:32px;height:32px"></i>
        </div>
        <h2 style="color:var(--danger);margin-bottom:0.5rem">${isAccessRevoked ? "Voting Access Suspended" : "Session Suspended Pending Admin Review"}</h2>
        <p style="max-width:540px;margin:0 auto 0.75rem;color:var(--text-secondary)">Reason: <strong>${esc(reason || "Suspicious proctoring activity detected.")}</strong></p>
        <p class="text-sm text-muted" style="max-width:540px;margin:0 auto 1.5rem">Status: <code>${esc(statusLabel || "SUSPENDED_PENDING_REVIEW")}</code>. An administrator has been notified to review this session (${isAccessRevoked ? "access restricted" : "Approve & Resume, Keep Suspended, or Authorize Revote"}). Any previously accepted ballot is never altered.</p>
        <button type="button" class="btn btn-primary" onclick="navigateTo('dashboard')">Return to Dashboard</button>
      </div>`;
      global.dvUi?.refreshIcons?.(content);
    }
    const prevBtn = document.getElementById("votingPrevBtn");
    const nextBtn = document.getElementById("votingNextBtn");
    if (prevBtn) prevBtn.style.visibility = "hidden";
    if (nextBtn) nextBtn.disabled = true;
  }

  function syncConsentPanelVisibility() {
    const consentWrap = document.getElementById("proctorConsentWrap");
    const videoRecWrap = document.getElementById("proctorVideoRecConsentWrap");
    const audioRecWrap = document.getElementById("proctorAudioRecConsentWrap");
    const statusBadge = document.getElementById("proctorStatusBadge");
    const nextBtn = document.getElementById("votingNextBtn");

    const status = global.state?.voting?.sessionStatus || "active";
    const mode = global.state?.voting?.sessionMode || "AWAITING_CONSENT";
    const proctorOff = activePolicy && activePolicy.proctoring_enabled === false;
    const isSuspended = ["ACCESS_SUSPENDED", "SUSPENDED_PENDING_REVIEW", "suspended", "revoked"].includes(status);

    if (videoRecWrap) videoRecWrap.classList.toggle("hidden", !activePolicy?.video_recording_enabled);
    if (audioRecWrap) audioRecWrap.classList.toggle("hidden", !activePolicy?.audio_recording_enabled);

    if (isSuspended) {
      if (consentWrap) consentWrap.classList.add("hidden");
      if (statusBadge) {
        statusBadge.className = "badge badge-danger";
        statusBadge.textContent = status === "ACCESS_SUSPENDED" ? "Access Suspended" : "Suspended Pending Review";
      }
      if (nextBtn) nextBtn.disabled = true;
      updateTelemetryChips();
      return;
    }

    const needCam = !proctorOff && activePolicy?.camera_required !== false;
    const needMic = !proctorOff && activePolicy?.microphone_required !== false;
    const needVidRec = !proctorOff && activePolicy?.video_recording_enabled === true;
    const needAudRec = !proctorOff && activePolicy?.audio_recording_enabled === true;

    const missingCam = needCam && deviceTelemetry.cameraState !== "GRANTED";
    const missingMic = needMic && deviceTelemetry.micState !== "GRANTED";
    const missingVidConsent = needVidRec && !deviceTelemetry.videoRecConsent;
    const missingAudConsent = needAudRec && !deviceTelemetry.audioRecConsent;
    const needsConsent = missingCam || missingMic || missingVidConsent || missingAudConsent || (mode === "AWAITING_CONSENT" && (needCam || needMic));

    if (consentWrap) consentWrap.classList.toggle("hidden", !needsConsent);
    if (statusBadge) {
      statusBadge.className = needsConsent ? "badge badge-warning" : "badge badge-success";
      statusBadge.textContent = proctorOff
        ? "Proctoring Off"
        : needsConsent
        ? "Consent Required"
        : deviceTelemetry.recordingStatus === "RECORDING"
        ? "Live Proctored · Recording"
        : "Live Proctored";
    }
    if (nextBtn) nextBtn.disabled = Boolean(needsConsent);
    updateTelemetryChips();
  }

  function applySessionStatusUi(status, eventLabel) {
    const msgEl = document.getElementById("proctorMsg");
    const nextBtn = document.getElementById("votingNextBtn");

    if (["ACCESS_SUSPENDED", "SUSPENDED_PENDING_REVIEW", "suspended", "revoked"].includes(status)) {
      const reasonText = eventLabel || "Suspicious proctoring threshold reached";
      if (msgEl) msgEl.textContent = `${status}: ${reasonText}`;
      renderSuspendedScreen(reasonText, status);
      syncConsentPanelVisibility();
      return;
    }

    if (eventLabel && msgEl) {
      msgEl.textContent = `Warning (${global.state?.voting?.warningCount || 1}): ${eventLabel}.`;
    } else if (msgEl) {
      msgEl.textContent =
        activePolicy && activePolicy.proctoring_enabled === false
          ? "Proctoring is disabled for this election."
          : BASE_MSG;
    }
    if (nextBtn) nextBtn.disabled = false;
    syncConsentPanelVisibility();
  }

  /**
   * Analyzes video frame using YCbCr skin segmentation for face presence, multiple-face clusters,
   * occlusion, and left/right horizontal gaze offset advisory.
   */
  function analyzeFrameVision(videoEl) {
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) {
      return { obstructed: false, count: 1, gazeOffCenter: false };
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
      return { obstructed: true, count: 0, gazeOffCenter: false };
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

    clusters.sort((a, b) => b.area - a.area);
    if (clusters.length >= 2) {
      const [c1, c2] = clusters;
      if (Math.abs(c1.cx - c2.cx) > w * 0.16 && c2.area >= c1.area * 0.25) {
        return { obstructed: false, count: 2, gazeOffCenter: false };
      }
    }

    const primary = clusters[0];
    const gazeOffCenter = primary ? Math.abs(primary.cx - w / 2) > w * 0.34 : false;
    return { obstructed: false, count: clusters.length > 0 ? 1 : 0, gazeOffCenter };
  }

  function startEncryptedRecording(stream) {
    stopRecorder();
    const wantVideo = activePolicy?.video_recording_enabled === true && deviceTelemetry.videoRecConsent;
    const wantAudio = activePolicy?.audio_recording_enabled === true && deviceTelemetry.audioRecConsent;
    if (!wantVideo && !wantAudio) {
      deviceTelemetry.recordingStatus = "DISABLED";
      updateTelemetryChips();
      return;
    }

    const mime = pickRecorderMimeType(wantVideo);
    if (typeof global.MediaRecorder === "undefined" || !stream) {
      deviceTelemetry.recordingStatus = "ERROR";
      updateTelemetryChips();
      return;
    }

    const tracks = [];
    if (wantVideo) stream.getVideoTracks().forEach((t) => tracks.push(t));
    if (wantAudio) stream.getAudioTracks().forEach((t) => tracks.push(t));
    if (!tracks.length) return;

    const recStream = new MediaStream(tracks);
    try {
      mediaRecorder = mime
        ? new global.MediaRecorder(recStream, { mimeType: mime, videoBitsPerSecond: 250000 })
        : new global.MediaRecorder(recStream);
    } catch {
      deviceTelemetry.recordingStatus = "ERROR";
      updateTelemetryChips();
      return;
    }

    segmentIndex = 0;
    recordingSegmentStartedAt = Date.now();
    deviceTelemetry.recordingStatus = "RECORDING";
    updateTelemetryChips();

    mediaRecorder.ondataavailable = async (ev) => {
      if (!ev.data || ev.data.size === 0 || !global.state?.voting?.sessionId) return;
      const idx = segmentIndex++;
      const durationMs = Math.max(500, Date.now() - recordingSegmentStartedAt);
      recordingSegmentStartedAt = Date.now();
      try {
        const sha = await computeSha256Hex(ev.data);
        await global.dvApi.uploadProctoringRecordingSegment({
          sessionId: global.state.voting.sessionId,
          segmentIndex: idx,
          blob: ev.data,
          durationMs,
          sha256Checksum: sha,
          includesAudio: wantAudio,
        });
      } catch {
        // Segment upload failures are non-fatal to ballot UI but update status badge
        deviceTelemetry.recordingStatus = "ERROR";
        updateTelemetryChips();
      }
    };

    mediaRecorder.start(15000);
  }

  function startHeartbeatLoop() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(async () => {
      if (!isVotingActivePage()) return;
      const sessionId = global.state?.voting?.sessionId;
      if (!sessionId) return;
      deviceTelemetry.deviceStatus = navigator.onLine ? "ONLINE" : "OFFLINE";
      updateTelemetryChips();
      try {
        const res = await global.dvApi.proctoringHeartbeat(sessionId, {
          camera_state: deviceTelemetry.cameraState,
          mic_state: deviceTelemetry.micState,
          ai_model_status: deviceTelemetry.aiModelStatus,
          recording_status: deviceTelemetry.recordingStatus,
          device_status: deviceTelemetry.deviceStatus,
        });
        if (res?.status && ["SUSPENDED_PENDING_REVIEW", "ACCESS_SUSPENDED", "suspended", "revoked", "expired"].includes(res.status)) {
          global.state.voting.sessionStatus = res.status;
          stopMediaTracks();
          applySessionStatusUi(res.status, res.suspension_reason || "Session status updated by administrator.");
        }
      } catch {
        // Transient network issues keep heartbeat resilient
      }
    }, 18000);
  }

  function startCameraAndAudioDetectors(stream) {
    stopDetectors();
    if (!stream || (activePolicy && activePolicy.proctoring_enabled === false)) return;

    const videoEl = document.getElementById("proctorCamPreview");
    if (videoEl && stream.getVideoTracks().length) {
      videoEl.srcObject = stream;
      videoEl.style.display = "block";
      videoEl.play?.().catch(() => {});
    }

    stream.getTracks().forEach((track) => {
      track.onended = () => {
        if (isVotingActivePage() && activeMediaStream) {
          if (track.kind === "video") deviceTelemetry.cameraState = "UNAVAILABLE";
          if (track.kind === "audio") deviceTelemetry.micState = "UNAVAILABLE";
          updateTelemetryChips();
          global.proctorSignal("Camera or microphone disconnected during voting", 4, { track: track.kind });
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
    deviceTelemetry.aiModelStatus = "READY";
    updateTelemetryChips();

    if (stream.getVideoTracks().length) {
      detectorTimer = setInterval(async () => {
        if (!isVotingActivePage() || !activeMediaStream || eventInFlight) return;
        if (!videoEl || videoEl.readyState < 2) return;

        let obstructed = false;
        let faceCount = null;
        let gazeOffCenter = false;

        if (faceDetectorInstance && (!activePolicy || activePolicy.multiple_face_detection_enabled !== false)) {
          try {
            const faces = await faceDetectorInstance.detect(videoEl);
            faceCount = Array.isArray(faces) ? faces.length : 0;
            if (faceCount === 1 && faces[0]?.boundingBox && videoEl.videoWidth) {
              const cx = (faces[0].boundingBox.x + faces[0].boundingBox.width / 2) / videoEl.videoWidth;
              gazeOffCenter = cx < 0.16 || cx > 0.84;
            }
          } catch {
            faceDetectorInstance = null;
          }
        }

        const vision = analyzeFrameVision(videoEl);
        if (faceCount === null) {
          obstructed = vision.obstructed;
          faceCount = vision.count;
          gazeOffCenter = vision.gazeOffCenter;
        } else if (faceCount === 0) {
          obstructed = vision.obstructed;
        }

        if (obstructed) {
          darkFrameStreak++;
          if (darkFrameStreak >= 3) {
            await global.proctorSignal("Camera obstructed or covered during voting", 4, { obstructed: true });
            return;
          }
        } else {
          darkFrameStreak = 0;
        }

        if (faceCount >= 2 && (!activePolicy || activePolicy.multiple_face_detection_enabled !== false)) {
          multiFaceStreak++;
          if (multiFaceStreak >= 2) {
            multiFaceStreak = 0;
            await global.proctorSignal("Multiple faces detected in camera view", 4, { face_count: faceCount });
            return;
          }
        } else {
          multiFaceStreak = 0;
        }

        if (faceCount >= 1) {
          faceSeenOnce = true;
          faceMissingSince = 0;
          faceMediumWarned = false;

          if (gazeOffCenter && activePolicy?.gaze_advisory_enabled) {
            gazeAwayStreak++;
            if (gazeAwayStreak >= 4) {
              gazeAwayStreak = 0;
              await global.proctorSignal("Gaze / head turned away from screen (advisory)", 1, { advisory: "gaze" });
            }
          } else {
            gazeAwayStreak = 0;
          }
        } else if (!obstructed && faceSeenOnce && (!activePolicy || activePolicy.ai_face_monitoring_enabled !== false)) {
          if (!faceMissingSince) faceMissingSince = Date.now();
          const elapsedSec = (Date.now() - faceMissingSince) / 1000;
          const medSec = Number(activePolicy?.face_absence_medium_seconds || 10);
          const highSec = Number(activePolicy?.face_absence_high_seconds || 25);
          if (elapsedSec >= highSec) {
            faceMissingSince = Date.now();
            await global.proctorSignal("Voter face absent from camera view", 4, { absent_seconds: Math.round(elapsedSec) });
          } else if (elapsedSec >= medSec && !faceMediumWarned) {
            faceMediumWarned = true;
            await global.proctorSignal("Face temporarily not detected (advisory)", 2, { absent_seconds: Math.round(elapsedSec) });
          }
        }
      }, 900);
    }

    if (stream.getAudioTracks().length && (!activePolicy || activePolicy.background_noise_monitoring_enabled !== false)) {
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
            if (!isVotingActivePage() || !activeMediaStream || eventInFlight) return;
            analyser.getFloatTimeDomainData(samples);
            let sum = 0;
            for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
            const rms = Math.sqrt(sum / samples.length);
            if (rms > 0.24) {
              loudNoiseStreak++;
              if (loudNoiseStreak >= 5) {
                loudNoiseStreak = 0;
                global.proctorSignal("Background noise / speaking detected (advisory)", 2, { rms: Number(rms.toFixed(3)) });
              }
            } else {
              loudNoiseStreak = Math.max(0, loudNoiseStreak - 1);
            }
          }, 550);
        } catch {
          audioCtx = null;
        }
      }
    }

    startEncryptedRecording(stream);
    startHeartbeatLoop();
  }

  async function requestAllProctoringAccess() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Camera & microphone access requires HTTPS in a modern browser.");
    }
    const wantVideo = activePolicy?.camera_required !== false || activePolicy?.video_recording_enabled === true;
    const wantAudio = activePolicy?.microphone_required !== false || activePolicy?.audio_recording_enabled === true;
    awaitingPermissionPrompt = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: wantVideo ? { facingMode: "user", width: { ideal: 320 }, height: { ideal: 240 } } : false,
        audio: wantAudio,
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

  global.toggleProctoringRecordingConsent = function toggleProctoringRecordingConsent(kind, checked) {
    if (kind === "video") deviceTelemetry.videoRecConsent = Boolean(checked);
    if (kind === "audio") deviceTelemetry.audioRecConsent = Boolean(checked);
    const sessionId = global.state?.voting?.sessionId;
    if (sessionId) {
      global.dvApi
        .updateProctoringSessionConsent(sessionId, {
          recording_consent_granted: deviceTelemetry.videoRecConsent,
          audio_recording_consent_granted: deviceTelemetry.audioRecConsent,
        })
        .catch(() => {});
    }
    syncConsentPanelVisibility();
  };

  global.enableAndStartAutoProctoring = async function enableAndStartAutoProctoring() {
    const sessionId = global.state?.voting?.sessionId;
    if (!sessionId) return false;

    const vidCb = document.getElementById("proctorVideoRecConsentCb");
    const audCb = document.getElementById("proctorAudioRecConsentCb");
    if (vidCb && activePolicy?.video_recording_enabled) deviceTelemetry.videoRecConsent = Boolean(vidCb.checked);
    if (audCb && activePolicy?.audio_recording_enabled) deviceTelemetry.audioRecConsent = Boolean(audCb.checked);

    if (activePolicy?.video_recording_enabled && !deviceTelemetry.videoRecConsent) {
      global.showToast?.("Check Video Recording consent to continue.", "error");
      syncConsentPanelVisibility();
      return false;
    }
    if (activePolicy?.audio_recording_enabled && !deviceTelemetry.audioRecConsent) {
      global.showToast?.("Check Audio Recording consent to continue.", "error");
      syncConsentPanelVisibility();
      return false;
    }

    try {
      stopMediaTracks();
      const stream = await requestAllProctoringAccess();
      activeMediaStream = stream;
      deviceTelemetry.cameraState = stream.getVideoTracks().length ? "GRANTED" : "NOT_REQUESTED";
      deviceTelemetry.micState = stream.getAudioTracks().length ? "GRANTED" : "NOT_REQUESTED";

      await global.dvApi.updateProctoringSessionConsent(sessionId, {
        session_mode: "CAMERA_MIC_ADVISORY",
        camera_consent_granted: stream.getVideoTracks().length > 0,
        mic_consent_granted: stream.getAudioTracks().length > 0,
        recording_consent_granted: deviceTelemetry.videoRecConsent,
        audio_recording_consent_granted: deviceTelemetry.audioRecConsent,
        camera_state: deviceTelemetry.cameraState,
        mic_state: deviceTelemetry.micState,
        ai_model_status: "READY",
        recording_status:
          (activePolicy?.video_recording_enabled && deviceTelemetry.videoRecConsent) ||
          (activePolicy?.audio_recording_enabled && deviceTelemetry.audioRecConsent)
            ? "RECORDING"
            : "DISABLED",
        device_status: navigator.onLine ? "ONLINE" : "OFFLINE",
      });
      if (global.state?.voting) global.state.voting.sessionMode = "CAMERA_MIC_ADVISORY";
      startCameraAndAudioDetectors(stream);
      applySessionStatusUi(global.state?.voting?.sessionStatus || "active", null);
      return true;
    } catch (err) {
      deviceTelemetry.cameraState = "DENIED";
      deviceTelemetry.micState = "DENIED";
      global.dvApi
        .updateProctoringSessionConsent(sessionId, {
          camera_state: "DENIED",
          mic_state: "DENIED",
        })
        .catch(() => {});
      global.showToast?.(err?.message || "Camera and microphone permissions are required.", "error");
      syncConsentPanelVisibility();
      return false;
    }
  };

  global.acceptProctoringConsent = global.enableAndStartAutoProctoring;

  global.initVotingProctoring = async function initVotingProctoring(sessionPayload, preGrantedStream) {
    stopMediaTracks();
    eventInFlight = false;
    activePolicy = sessionPayload?.policy || { proctoring_enabled: true, camera_required: true, microphone_required: true };
    deviceTelemetry.cameraState = "NOT_REQUESTED";
    deviceTelemetry.micState = "NOT_REQUESTED";
    deviceTelemetry.aiModelStatus = activePolicy.proctoring_enabled === false ? "DISABLED" : "LOADING";
    deviceTelemetry.recordingStatus = "DISABLED";
    deviceTelemetry.deviceStatus = navigator.onLine ? "ONLINE" : "OFFLINE";
    deviceTelemetry.videoRecConsent = Boolean(sessionPayload?.recording_consent_granted);
    deviceTelemetry.audioRecConsent = Boolean(sessionPayload?.audio_recording_consent_granted);

    const vidCb = document.getElementById("proctorVideoRecConsentCb");
    const audCb = document.getElementById("proctorAudioRecConsentCb");
    if (vidCb) vidCb.checked = deviceTelemetry.videoRecConsent;
    if (audCb) audCb.checked = deviceTelemetry.audioRecConsent;

    const status = global.state?.voting?.sessionStatus || "active";
    if (["ACCESS_SUSPENDED", "SUSPENDED_PENDING_REVIEW", "suspended", "revoked"].includes(status)) {
      applySessionStatusUi(status, "Suspended pending administrator review");
      return;
    }

    if (activePolicy.proctoring_enabled === false) {
      applySessionStatusUi("active", null);
      startHeartbeatLoop();
      return;
    }

    if (preGrantedStream) {
      activeMediaStream = preGrantedStream;
      deviceTelemetry.cameraState = preGrantedStream.getVideoTracks().length ? "GRANTED" : "NOT_REQUESTED";
      deviceTelemetry.micState = preGrantedStream.getAudioTracks().length ? "GRANTED" : "NOT_REQUESTED";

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
            }, 650);
          });
      }

      if (global.state?.voting) global.state.voting.sessionMode = "CAMERA_MIC_ADVISORY";
      await global.dvApi
        .updateProctoringSessionConsent(sessionPayload.session_id, {
          session_mode: "CAMERA_MIC_ADVISORY",
          camera_consent_granted: preGrantedStream.getVideoTracks().length > 0,
          mic_consent_granted: preGrantedStream.getAudioTracks().length > 0,
          camera_state: deviceTelemetry.cameraState,
          mic_state: deviceTelemetry.micState,
          ai_model_status: "READY",
          device_status: deviceTelemetry.deviceStatus,
        })
        .catch(() => {});

      startCameraAndAudioDetectors(preGrantedStream);
      applySessionStatusUi("active", null);
      return;
    }

    // If camera/mic not required, start browser monitoring & heartbeat immediately
    if (activePolicy.camera_required === false && activePolicy.microphone_required === false) {
      deviceTelemetry.aiModelStatus = "DISABLED";
      startHeartbeatLoop();
      applySessionStatusUi("active", null);
      return;
    }

    await global.enableAndStartAutoProctoring();
  };

  global.resetProctor = function resetProctor() {
    if (!isVotingActivePage() && global.state?.currentPage !== "voting" && global.state?.currentPage !== "vote-review") {
      stopMediaTracks();
      activePolicy = null;
      eventInFlight = false;
    }
    const status = global.state?.voting?.sessionStatus || "active";
    applySessionStatusUi(status, null);
  };

  global.stopProctoringMedia = stopMediaTracks;

  global.proctorSignal = async function proctorSignal(eventType, severity, metadata) {
    if (!isVotingActivePage() || eventInFlight) return;
    if (activePolicy && activePolicy.proctoring_enabled === false) return;
    eventInFlight = true;

    const sessionId = global.state.voting.sessionId;
    const reason = String(eventType || "Proctoring signal");
    const sev = Number(severity || 2);

    try {
      const res = await global.dvApi.logProctoringEvent(sessionId, reason, sev, metadata || {});
      const newStatus = res?.status || "active";
      global.state.voting.sessionStatus = newStatus;
      global.state.voting.warningCount = Number(res?.warning_count || 1);

      if (res?.suspended || newStatus === "SUSPENDED_PENDING_REVIEW" || newStatus === "ACCESS_SUSPENDED") {
        global.state.voting.selections = {};
        stopMediaTracks();
        applySessionStatusUi(newStatus, reason);
        global.showToast?.(`Session suspended pending admin review: ${reason}`, "error");
      } else {
        applySessionStatusUi(newStatus, reason);
        global.showToast?.(
          `Proctoring warning (${global.state.voting.warningCount}/${res?.suspend_threshold || 1}): ${reason}`,
          "info",
        );
      }
    } catch {
      // Fall back safely on transient network error for high-severity violation
      if (sev >= 4) {
        global.state.voting.sessionStatus = "SUSPENDED_PENDING_REVIEW";
        global.state.voting.selections = {};
        stopMediaTracks();
        applySessionStatusUi("SUSPENDED_PENDING_REVIEW", reason);
      }
    } finally {
      eventInFlight = false;
    }
  };

  global.proctorPermanentCancel = global.proctorSignal;

  document.addEventListener("visibilitychange", () => {
    if (document.hidden && !awaitingPermissionPrompt && isVotingActivePage()) {
      if (!activePolicy || activePolicy.browser_monitoring_enabled !== false) {
        global.proctorSignal("Tab switched during voting", 3, { source: "visibilitychange" });
      }
    }
  });
  window.addEventListener("blur", () => {
    if (!awaitingPermissionPrompt && isVotingActivePage()) {
      if (!activePolicy || activePolicy.browser_monitoring_enabled !== false) {
        global.proctorSignal("Window focus lost during voting", 3, { source: "blur" });
      }
    }
  });
  window.addEventListener("offline", () => {
    deviceTelemetry.deviceStatus = "OFFLINE";
    updateTelemetryChips();
    if (isVotingActivePage()) {
      global.proctorSignal("Network connection lost during voting", 2, { source: "offline" });
    }
  });
  window.addEventListener("online", () => {
    deviceTelemetry.deviceStatus = "ONLINE";
    updateTelemetryChips();
  });
  document.addEventListener("fullscreenchange", () => {
    if (fullscreenArmed && !document.fullscreenElement && !awaitingPermissionPrompt && isVotingActivePage()) {
      if (!activePolicy || activePolicy.fullscreen_monitoring_enabled !== false) {
        global.proctorSignal("Exited fullscreen mode during voting", 3, { source: "fullscreenchange" });
      }
    }
  });
})(window);
