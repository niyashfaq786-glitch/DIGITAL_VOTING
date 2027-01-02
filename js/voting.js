/**
 * Digital Vote Secure Voting Module
 * Server-controlled sessions (start_voting), position step navigation, review,
 * explicit confirmation, atomic anonymous submission (submit_ballot), and idempotent retries.
 */
(function (global) {
  "use strict";

  function findActiveVotingElection() {
    const eid = global.state?.voting?.electionId;
    return (global.elections || []).find((e) => Number(e.id) === Number(eid)) || null;
  }

  function orderedPositionsForElection(election) {
    if (!election) return [];
    if (Array.isArray(election.positions) && election.positions.length) {
      return [...election.positions].sort((a, b) => Number(a.display_order || 0) - Number(b.display_order || 0));
    }
    return [];
  }

  global.handleElectionAction = function handleElectionAction(id) {
    if (!global.state?.isLoggedIn) {
      global.navigateTo("login");
      return;
    }
    if (global.state.votedElections?.has(Number(id))) {
      global.showToast?.("You have already voted in this election.", "error");
      return;
    }
    global.startVoting(id, 0);
  };

  global.startVotingForPosition = function startVotingForPosition(eid, posTitle) {
    if (!global.state?.isLoggedIn) {
      global.navigateTo("login");
      return;
    }
    if (global.state.votedElections?.has(Number(eid))) {
      global.showToast?.("You have already voted in this election.", "error");
      return;
    }
    const elec = (global.elections || []).find((el) => Number(el.id) === Number(eid));
    const positions = orderedPositionsForElection(elec);
    const stepIdx = Math.max(
      0,
      positions.findIndex((p) => p.title === posTitle),
    );
    global.startVoting(eid, stepIdx);
  };

  global.startVoting = async function startVoting(eid, step) {
    if (!global.state?.isLoggedIn) {
      global.navigateTo("login");
      return;
    }
    const election = (global.elections || []).find((el) => Number(el.id) === Number(eid));
    if (!election || election.status !== "active") {
      global.showToast?.("This election is not currently active for voting.", "error");
      return;
    }

    let preStream = null;
    try {
      // Request camera & microphone inside the click gesture while starting the session
      if (navigator.mediaDevices?.getUserMedia) {
        preStream = await navigator.mediaDevices
          .getUserMedia({ video: { facingMode: "user", width: { ideal: 320 }, height: { ideal: 240 } }, audio: true })
          .catch(() => null);
      }
      const sess = await global.dvApi.startVoting(Number(eid));
      if (preStream && sess?.policy?.proctoring_enabled === false) {
        preStream.getTracks().forEach((t) => {
          try { t.stop(); } catch {}
        });
        preStream = null;
      }
      global.state.voting = {
        electionId: Number(eid),
        sessionId: sess.session_id,
        sessionStatus: sess.status || "active",
        sessionMode: sess.session_mode || "AWAITING_CONSENT",
        warningCount: Number(sess.warning_count || 0),
        expiresAt: sess.expires_at,
        idempotencyKey: crypto.randomUUID(),
        selections: {},
        currentStep: Number(step || 0),
        submitted: false,
      };
      global.navigateTo("voting");
      await global.initVotingProctoring?.(sess, preStream);
    } catch (err) {
      if (preStream) {
        preStream.getTracks().forEach((t) => {
          try { t.stop(); } catch {}
        });
      }
      global.showToast?.(err?.message || "Unable to start secure voting session.", "error");
    }
  };

  global.renderVotingStep = function renderVotingStep() {
    const esc = global.dvUi.esc;
    const election = findActiveVotingElection();
    if (!election) return;

    const positions = orderedPositionsForElection(election);
    if (!positions.length) {
      const box = document.getElementById("votingContent");
      if (box) {
        box.innerHTML = '<div class="glass-solid" style="padding:2rem;text-align:center"><p class="text-muted">No positions configured for this election.</p></div>';
      }
      return;
    }

    if (global.state.voting.currentStep >= positions.length) {
      global.state.voting.currentStep = 0;
    }

    const currentPos = positions[global.state.voting.currentStep];
    const posCands = (election.candidatesList || []).filter((c) => Number(c.position_id) === Number(currentPos.id));
    const total = positions.length;
    const current = global.state.voting.currentStep + 1;

    global.dvUi.setText("votingTitle", election.title);

    const stepsEl = document.getElementById("votingSteps");
    if (stepsEl) {
      let sh = "";
      for (let i = 0; i < total; i++) {
        const p = positions[i];
        const cl = i < global.state.voting.currentStep ? "done" : i === global.state.voting.currentStep ? "active" : "";
        sh += `<div class="v-step ${cl}">${
          i < global.state.voting.currentStep ? '<i data-lucide="check" style="width:14px;height:14px"></i>' : i + 1
        } <span class="hidden-mobile">${esc(p.title)}</span></div>`;
        if (i < total - 1) {
          const lc = i < global.state.voting.currentStep ? "done" : i === global.state.voting.currentStep ? "active" : "";
          sh += `<div class="v-step-line ${lc}"></div>`;
        }
      }
      stepsEl.innerHTML = sh;
    }

    const selId = global.state.voting.selections[currentPos.id];
    const contentEl = document.getElementById("votingContent");
    if (contentEl) {
      contentEl.innerHTML = `<div class="v-position-header">
          <h2>${esc(currentPos.title)}</h2>
          <span class="v-instruction">Select one candidate</span>
        </div>
        <div class="v-progress">${current} of ${total} positions</div>
        <div class="candidates-list">
          ${
            posCands.length
              ? posCands
                  .map((c) => {
                    const selected = Number(selId) === Number(c.id);
                    const photoUrl = global.dvUi.resolveCandidatePhotoUrl(c);
                    return `<div class="candidate-vote-card ${selected ? "selected" : ""}" data-cand-id="${Number(c.id)}" onclick="selectCandidate(${Number(currentPos.id)},${Number(c.id)})" role="radio" aria-checked="${selected}" tabindex="0" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();selectCandidate(${Number(currentPos.id)},${Number(c.id)})}">
                      <div class="cvc-radio"></div>
                      <div class="cvc-content">
                        <img src="${esc(photoUrl)}" alt="${esc(c.display_name)}" class="cvc-photo">
                        <div class="cvc-info">
                          <h3>${esc(c.display_name)}</h3>
                          <div class="cvc-meta">${esc(c.department)}${c.academic_year ? " &bull; " + esc(c.academic_year) : ""}</div>
                          <div class="cvc-desc">${esc(c.manifesto || "")}</div>
                        </div>
                      </div>
                    </div>`;
                  })
                  .join("")
              : '<div class="glass-solid" style="padding:1.5rem;text-align:center"><p class="text-muted">No published candidates for this position.</p></div>'
          }
        </div>`;
    }

    global.dvUi.setText("votingProgress", `Position ${current} of ${total}`);
    const prevBtn = document.getElementById("votingPrevBtn");
    const nextBtn = document.getElementById("votingNextBtn");
    if (prevBtn) prevBtn.style.visibility = global.state.voting.currentStep === 0 ? "hidden" : "visible";
    if (nextBtn) {
      const isLast = global.state.voting.currentStep === total - 1;
      nextBtn.innerHTML = isLast
        ? 'Review Vote <i data-lucide="check-circle" style="width:16px;height:16px"></i>'
        : 'Continue <i data-lucide="arrow-right" style="width:16px;height:16px"></i>';
      if (global.state.voting.sessionStatus !== "active") {
        nextBtn.disabled = true;
      }
    }

    const pageEl = document.getElementById("page-voting");
    global.dvUi.refreshIcons(pageEl);
  };

  global.selectCandidate = function selectCandidate(positionId, candidateId) {
    if (global.state.voting.sessionStatus !== "active") {
      global.showToast?.("Voting is locked or cancelled due to proctoring.", "error");
      return;
    }
    global.state.voting.selections[positionId] = Number(candidateId);
    const cards = document.querySelectorAll("#votingContent .candidate-vote-card");
    if (cards.length) {
      cards.forEach((card) => {
        const isSel = Number(card.dataset.candId) === Number(candidateId);
        card.classList.toggle("selected", isSel);
        card.setAttribute("aria-checked", String(isSel));
      });
    } else {
      global.renderVotingStep();
    }
  };

  global.nextVotingStep = function nextVotingStep() {
    if (global.state.voting.sessionStatus !== "active") {
      global.showToast?.("Voting cannot continue: session was cancelled or proctoring access is missing.", "error");
      return;
    }
    const election = findActiveVotingElection();
    const positions = orderedPositionsForElection(election);
    if (!positions.length) return;

    const currentPos = positions[global.state.voting.currentStep];
    if (!global.state.voting.selections[currentPos.id]) {
      global.showToast?.("Please select a candidate before continuing.", "error");
      return;
    }

    if (global.state.voting.currentStep < positions.length - 1) {
      global.state.voting.currentStep++;
      global.renderVotingStep();
      window.scrollTo(0, 0);
    } else {
      global.navigateTo("vote-review");
    }
  };

  global.prevVotingStep = function prevVotingStep() {
    if (global.state.voting.currentStep > 0) {
      global.state.voting.currentStep--;
      global.renderVotingStep();
      window.scrollTo(0, 0);
    }
  };

  global.renderVoteReview = function renderVoteReview() {
    const esc = global.dvUi.esc;
    const election = findActiveVotingElection();
    const reviewEl = document.getElementById("reviewContent");
    if (!election || !reviewEl) return;

    const positions = orderedPositionsForElection(election);
    const cands = election.candidatesList || [];

    const items = positions
      .map((pos) => {
        const cid = global.state.voting.selections[pos.id];
        const c = cands.find((x) => Number(x.id) === Number(cid));
        if (!c) return "";
        return `<div class="review-item">
          <div class="ri-pos">${esc(pos.title)}</div>
          <div class="ri-candidate">
            <img src="${esc(global.dvUi.resolveCandidatePhotoUrl(c))}" alt="${esc(c.display_name)}" class="ri-photo">
            <div>
              <div class="ri-name">${esc(c.display_name)}</div>
              <div class="text-sm text-muted">${esc(c.department)}</div>
            </div>
          </div>
        </div>`;
      })
      .join("");

    reviewEl.innerHTML = `<h2>Review Your Vote</h2>
      <p class="review-sub">Please verify your selections before final submission.</p>
      ${items}
      <div class="review-warning"><i data-lucide="alert-triangle" style="width:20px;height:20px;flex-shrink:0"></i>Once your ballot is submitted and confirmed by the server, it cannot be changed or viewed again.</div>`;

    global.dvUi.refreshIcons(reviewEl);
  };

  global.submitVote = async function submitVote() {
    const v = global.state.voting;
    const election = findActiveVotingElection();
    if (!v?.sessionId || !election) {
      global.closeModal("modalVoteConfirm");
      global.showToast?.("No active voting session.", "error");
      return;
    }

    const positions = orderedPositionsForElection(election);
    const choices = positions.map((pos) => ({
      position_id: Number(pos.id),
      candidate_id: Number(v.selections[pos.id]),
    }));

    if (choices.some((c) => !c.candidate_id)) {
      global.closeModal("modalVoteConfirm");
      global.showToast?.("Select a candidate for every position.", "error");
      return;
    }

    const confirmBtn = document.querySelector("#modalVoteConfirm .btn-primary");
    if (confirmBtn) confirmBtn.disabled = true;

    try {
      const res = await global.dvApi.submitBallot({
        sessionId: v.sessionId,
        idempotencyKey: v.idempotencyKey,
        choices,
      });

      if (res?.status !== "accepted") {
        throw new Error("Ballot was not accepted by the database.");
      }

      // Immediately clear selections from client memory after DB acceptance (ballot secrecy)
      v.submitted = true;
      v.selections = {};
      global.state.votedElections.add(Number(election.id));
      global.stopProctoringMedia?.();

      global.closeModal("modalVoteConfirm");
      global.navigateTo("vote-success");
      global.showToast?.(`Ballot accepted for ${election.title}.`, "success");
    } catch (err) {
      global.closeModal("modalVoteConfirm");
      global.showToast?.(
        err?.message || "Submission failed or timed out. Retry safely — accepted ballots are never duplicated.",
        "error",
      );
    } finally {
      if (confirmBtn) confirmBtn.disabled = false;
    }
  };

  global.renderVoteSuccess = function renderVoteSuccess() {
    const esc = global.dvUi.esc;
    const election = findActiveVotingElection();
    const detailsEl = document.getElementById("successDetails");
    if (!detailsEl) return;
    const row = (a, b) => `<div class="sd-row"><span class="sd-label">${esc(a)}</span><span class="sd-value">${b}</span></div>`;

    detailsEl.innerHTML =
      row("Election", esc(election ? election.title : "—")) +
      row("Status", '<span class="badge badge-success">Ballot Accepted</span>') +
      row("Time", esc(new Date().toLocaleString("en-GB"))) +
      '<p class="text-sm text-muted" style="margin-top:0.75rem">Your ballot is anonymous. Only your participation is recorded; your choices are never stored with your identity and cannot be displayed again.</p>';
  };

  global.cancelActiveVoting = async function cancelActiveVoting() {
    const sid = global.state?.voting?.sessionId;
    global.stopProctoringMedia?.();
    if (sid && !global.state?.voting?.submitted) {
      await global.dvApi.cancelVoting(sid, "Student exited voting screen").catch(() => {});
    }
    global.state.voting = { electionId: null, sessionId: null, selections: {}, currentStep: 0, submitted: false };
    global.navigateTo("dashboard");
  };
})(window);
