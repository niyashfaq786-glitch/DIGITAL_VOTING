/**
 * Digital Vote Public & Authenticated Aggregate Results Module
 * Reads ONLY published aggregate results via dvApi (never individual ballots).
 */
(function (global) {
  "use strict";

  async function renderPublishedResultsInto(container) {
    if (!container) return;
    const esc = global.dvUi.esc;
    container.innerHTML = '<div class="glass-solid" style="padding:2.5rem;text-align:center"><p class="text-muted">Loading published results...</p></div>';

    try {
      const publishedBundles = await global.dvApi.fetchPublishedElectionsWithResults();
      if (!publishedBundles.length) {
        container.innerHTML = `<div class="glass-solid" style="padding:3rem 2rem;text-align:center">
          <div style="width:64px;height:64px;border-radius:50%;background:var(--warning-bg);color:var(--warning);display:flex;align-items:center;justify-content:center;margin:0 auto 1.25rem">
            <i data-lucide="clock" style="width:28px;height:28px"></i>
          </div>
          <h3 style="margin-bottom:0.5rem">Results Not Yet Published</h3>
          <p class="text-muted" style="max-width:440px;margin:0 auto">The Election Administration has not published official results yet. Aggregate outcomes appear here only after authorised publication.</p>
        </div>`;
        setTimeout(() => global.lucide?.createIcons(), 50);
        return;
      }

      const html = publishedBundles
        .map(({ election, rows }) => {
          const byPos = new Map();
          for (const r of rows) {
            if (!byPos.has(r.position_title)) byPos.set(r.position_title, []);
            byPos.get(r.position_title).push(r);
          }

          const totalVotesAcross = [...byPos.values()].reduce((acc, arr) => {
            return acc + Number(arr[0]?.total_position_votes || 0);
          }, 0);

          let positionsHtml = "";
          byPos.forEach((cands, posTitle) => {
            const sorted = [...cands].sort((a, b) => Number(b.vote_count) - Number(a.vote_count));
            const topVotes = Number(sorted[0]?.vote_count || 0);

            positionsHtml += `<div class="result-position"><h3>${esc(posTitle)}</h3>`;
            sorted.forEach((c, idx) => {
              const votes = Number(c.vote_count || 0);
              const totalPos = Number(c.total_position_votes || 0);
              const pct = totalPos > 0 ? Math.round((votes / totalPos) * 1000) / 10 : 0;
              const isWinner = idx === 0 && topVotes > 0;
              const rc = idx === 0 ? "winner-1" : idx === 1 ? "winner-2" : idx === 2 ? "winner-3" : "";
              const photoUrl = global.dvUi.resolveCandidatePhotoUrl(c);

              positionsHtml += `<div class="result-candidate ${rc}">
                ${isWinner ? '<div class="winner-badge"><i data-lucide="trophy" style="width:12px;height:12px"></i> WINNER</div>' : ""}
                <div class="rc-rank">${idx + 1}</div>
                <img src="${esc(photoUrl)}" alt="${esc(c.display_name)}" class="rc-photo">
                <div class="rc-info">
                  <div class="rc-name">${esc(c.display_name)}</div>
                  <div class="rc-dept">${esc(c.department)}${c.academic_year ? " · " + esc(c.academic_year) : ""}</div>
                  <div class="rc-bar"><div class="rc-bar-fill" style="width:0%" data-width="${pct}%"></div></div>
                </div>
                <div>
                  <div class="rc-votes">${votes.toLocaleString()}</div>
                  <div class="rc-pct">${pct}%</div>
                </div>
              </div>`;
            });
            positionsHtml += "</div>";
          });

          return `<div style="margin-bottom:3rem">
            <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:0.75rem;margin-bottom:1.25rem">
              <div>
                <h2 style="font-size:1.375rem">${esc(election.title)}</h2>
                <p class="text-sm text-muted">Published ${esc(global.formatDateTime(election.results_published_at))}</p>
              </div>
              <span class="badge badge-purple">Official Published Results</span>
            </div>
            <div class="results-summary">
              <div class="glass ed-stat"><div class="ed-num">${byPos.size}</div><div class="ed-label">Positions</div></div>
              <div class="glass ed-stat"><div class="ed-num">${rows.length}</div><div class="ed-label">Candidates</div></div>
              <div class="glass ed-stat"><div class="ed-num">${totalVotesAcross.toLocaleString()}</div><div class="ed-label">Position Ballots Tallied</div></div>
            </div>
            <p style="font-size:0.875rem;color:var(--text-muted);margin-bottom:1.5rem"><i data-lucide="info" style="width:14px;height:14px;display:inline;vertical-align:-2px"></i> Official aggregate tallies computed from anonymous ballots.</p>
            ${positionsHtml || '<div class="glass-solid" style="padding:1.5rem;text-align:center"><p class="text-muted">No candidate tallies recorded.</p></div>'}
          </div>`;
        })
        .join("");

      container.innerHTML = html;
      setTimeout(() => {
        global.lucide?.createIcons();
        document.querySelectorAll(".rc-bar-fill").forEach((bar) => {
          setTimeout(() => {
            bar.style.width = bar.dataset.width || "0%";
          }, 150);
        });
      }, 50);
    } catch (err) {
      container.innerHTML = `<div class="glass-solid" style="padding:2rem;text-align:center"><p class="text-muted">${esc(
        err?.message || "Could not load published results.",
      )}</p></div>`;
    }
  }

  global.renderPublicResults = async function renderPublicResults() {
    await renderPublishedResultsInto(document.getElementById("publicResultsContent"));
  };

  global.renderResultsPage = async function renderResultsPage() {
    await renderPublishedResultsInto(document.getElementById("resultsContent"));
  };
})(window);
