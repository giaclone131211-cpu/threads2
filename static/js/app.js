(() => {
  'use strict';

  const tabs = [...document.querySelectorAll('[data-tab]')];
  const panels = {
    search: document.getElementById('panel-search'),
    pick: document.getElementById('panel-pick'),
  };
  const toast = document.getElementById('toast');
  const inlineStatus = document.getElementById('inline-status');
  const progressPanel = document.getElementById('job-progress');
  const resultsPanel = document.getElementById('results');
  let toastTimer = null;
  let activeJobId = null;
  let latestJobId = null;
  let latestResult = null;
  let latestJobKind = null;
  let pollAbort = false;
  let cardJob = null;      // { id, sourceJobId, data } của lượt dựng thẻ hiện tại
  let cardBuilding = null; // Promise đang dựng thẻ, để xuất video chờ đúng một lượt
  let currentTTSJobId = null;
  let ttsVoiceCatalog = [];
  let ttsPresetVoiceCatalog = [];
  let localVoiceProfiles = [];
  let preferredSavedVoice = '';
  let settingsSaveTimer = null;
  let clearSavedApiKey = false;
  let currentTTSInputText = '';
  let currentSpokenText = '';
  let currentAlignment = null;
  let currentAlignmentId = null;
  let karaokeBackgroundUrl = null;
  let narrationSegments = []; // Mỗi ảnh thẻ có một TTS job, WAV và alignment riêng.
  let karaokeFileScenes = []; // Các cặp ảnh + audio do người dùng tự chọn, không cần kịch bản.
  let karaokeFileSceneSequence = 0;
  let karaokeFileExporting = false;
  let segmentedPreviewBlob = null;
  let segmentedPreviewUrl = null;
  let segmentedPreviewFilename = '';
  let segmentedPreviewExpectedDuration = 0;
  let liveEditorPreview = {
    ready: false, loading: false, signature: '', images: [], mediaImages: [], audioBuffers: [], timeline: [],
    totalDuration: 0, currentTime: 0, playing: false, audioContext: null, sources: [],
    startAt: 0, raf: 0,
  };

  function showToast(message, duration = 5000) {
    toast.textContent = message;
    toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { toast.hidden = true; }, duration);
  }

  function setInline(message, kind = 'info') {
    inlineStatus.textContent = message;
    inlineStatus.dataset.kind = kind;
    inlineStatus.hidden = !message;
  }

  function selectTab(name, focus = false) {
    tabs.forEach((tab) => {
      const selected = tab.dataset.tab === name;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focus) tab.focus();
    });
    Object.entries(panels).forEach(([key, panel]) => { panel.hidden = key !== name; });
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => selectTab(tab.dataset.tab));
    tab.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      let next = index;
      if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
      if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
      if (event.key === 'Home') next = 0;
      if (event.key === 'End') next = tabs.length - 1;
      selectTab(tabs[next].dataset.tab, true);
    });
  });

  function setButtonBusy(button, busy, label) {
    if (busy) {
      button.dataset.originalHtml = button.innerHTML;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.textContent = label || 'Đang xử lý…';
    } else {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      if (button.dataset.originalHtml) button.innerHTML = button.dataset.originalHtml;
      delete button.dataset.originalHtml;
    }
  }

  function showProgress(progress = {}) {
    progressPanel.hidden = false;
    const total = Number(progress.total || 0);
    const completed = Number(progress.completed || 0);
    const percent = Number.isFinite(Number(progress.percent))
      ? Math.max(0, Math.min(100, Math.round(Number(progress.percent))))
      : (total > 0 ? Math.min(100, Math.round(completed / total * 100)) : 8);
    const title = progress.phase === 'ranking' ? 'Đang xếp hạng bình luận theo lượt tim'
      : progress.phase === 'done' ? 'Đã hoàn tất thu thập'
        : progress.phase === 'pagination' ? 'Đang tải thêm bình luận'
          : progress.phase === 'failed' ? 'Tác vụ thất bại'
            : progress.phase === 'searching' ? 'Đang tìm dữ liệu công khai' : 'Đang thu thập dữ liệu';
    document.getElementById('progress-title').textContent = title;
    document.getElementById('progress-count').textContent = total ? `${completed}/${total} link · ${percent}%` : `${percent}%`;
    document.getElementById('progress-bar').style.width = `${percent}%`;
    document.getElementById('progress-detail').textContent = progress.message || 'Đang xử lý…';
  }

  function renderTaskProgress(target, payload = {}, fallback = 'Đang xử lý…') {
    if (!target) return;
    const percentValue = Number(payload.progress_percent);
    const hasPercent = Number.isFinite(percentValue);
    const percent = hasPercent ? Math.max(0, Math.min(100, Math.round(percentValue)))
      : (payload.status === 'completed' ? 100 : 0);
    const message = payload.message || fallback;
    target.replaceChildren();
    const line = document.createElement('span');
    line.className = 'task-progress-line';
    const detail = document.createElement('span');
    detail.textContent = message;
    const count = document.createElement('strong');
    count.textContent = payload.progress_indeterminate ? 'Đang chạy' : (hasPercent ? `${percent}%` : (payload.status === 'completed' ? '100%' : '…'));
    line.append(detail, count);
    const track = document.createElement('span');
    track.className = 'task-progress-track';
    const bar = document.createElement('span');
    bar.style.width = `${percent}%`;
    if (payload.progress_indeterminate && payload.status !== 'completed' && payload.status !== 'failed') {
      bar.classList.add('is-indeterminate');
    }
    if (payload.status === 'failed') bar.classList.add('is-failed');
    track.appendChild(bar);
    target.append(line, track);
  }

  function hideProgress() {
    progressPanel.hidden = true;
    document.getElementById('progress-bar').style.width = '0%';
  }

  function addText(parent, tag, text, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = text == null ? '' : String(text);
    parent.appendChild(node);
    return node;
  }

  function safeExternalLink(url, label = 'Mở bài trên Threads') {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || !['threads.com', 'www.threads.com', 'threads.net', 'www.threads.net'].includes(parsed.hostname)) {
        return null;
      }
      const a = document.createElement('a');
      a.href = parsed.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = label;
      return a;
    } catch { return null; }
  }

  function formatCount(value) {
    return new Intl.NumberFormat('vi-VN').format(Number(value || 0));
  }

  function renderPickResult(result) {
    latestResult = result;
    latestJobKind = 'pick';
    resetCardStudio(Boolean(result.best));
    resultsPanel.hidden = false;
    document.getElementById('results-heading').textContent = result.best ? 'Bài viết được xếp hạng' : 'Không có bài nào đọc được';
    document.getElementById('result-count').textContent = `${result.read_posts}/${result.requested_links} bài đọc được`;
    document.getElementById('result-summary').textContent = result.best
      ? `Bài dẫn đầu @${result.best.post.username}: ${formatCount(result.best.score)} điểm (lượt thích + 3 × số trả lời). Bài gốc ghi nhận ${formatCount(result.best.post.replies)} trả lời; đã lấy ${result.returned_comments_best}/${result.requested_comments} bình luận trực tiếp.`
      : 'Không có bài nào có thể phân tích. Xem mã lỗi từng link bên dưới.';
    const ranking = document.getElementById('result-ranking');
    ranking.replaceChildren();

    (result.ranking || []).forEach((item, index) => {
      const post = item.post || {};
      const card = document.createElement('article');
      card.className = `result-card${index === 0 ? ' is-best' : ''}`;
      const top = document.createElement('div');
      top.className = 'result-card-top';
      const title = document.createElement('h3');
      title.textContent = `${index + 1}. @${post.username || 'unknown'}`;
      top.appendChild(title);
      addText(top, 'span', `${formatCount(item.score)} điểm`, 'score-pill');
      card.appendChild(top);
      addText(card, 'p', post.text || '(Bài không có văn bản hoặc văn bản không được cung cấp.)', 'result-post-text');
      const meta = document.createElement('div');
      meta.className = 'result-meta';
      addText(meta, 'span', `♥ ${formatCount(post.likes)}`);
      addText(meta, 'span', `↩ ${formatCount(post.replies)} trả lời tổng`);
      addText(meta, 'span', `Đọc được ${item.returned_comments || 0} bình luận trực tiếp`);
      if (post.comments_access_limited === true) {
        addText(meta, 'span', 'Threads yêu cầu đăng nhập để xem thêm bình luận; ứng dụng chỉ hiển thị phần công khai đã tải được.');
      } else if (post.comments_has_next_page === true && (item.returned_comments || 0) < (result.requested_comments || 0)) {
        addText(meta, 'span', 'Threads còn trang bình luận tiếp theo nhưng phiên hiện tại chưa tải thêm được; số hiển thị là số thực lấy được.');
      }
      card.appendChild(meta);
      const url = safeExternalLink(post.url);
      if (url) {
        const linkWrap = document.createElement('div');
        linkWrap.className = 'result-link';
        linkWrap.appendChild(url);
        card.appendChild(linkWrap);
      }
      const comments = Array.isArray(item.comments) ? item.comments : [];
      if (comments.length) {
        const details = document.createElement('details');
        details.className = 'comments-details';
        const summary = document.createElement('summary');
        summary.textContent = `Xem ${comments.length} bình luận trực tiếp đã lấy`;
        details.appendChild(summary);
        const list = document.createElement('div');
        list.className = 'comment-list';
        comments.forEach((comment, commentIndex) => {
          const row = document.createElement('div');
          row.className = 'comment-row';
          addText(row, 'strong', `${commentIndex + 1}. @${comment.username || 'unknown'} · ${formatCount(comment.likes)} tim`);
          addText(row, 'p', comment.text || '(Không có nội dung văn bản)');
          list.appendChild(row);
        });
        details.appendChild(list);
        card.appendChild(details);
      }
      ranking.appendChild(card);
    });

    const failures = document.getElementById('result-failures');
    failures.replaceChildren();
    if ((result.failed || []).length) {
      failures.hidden = false;
      addText(failures, 'h3', `Link không đọc được (${result.failed.length})`);
      result.failed.forEach((failure) => {
        const row = document.createElement('div');
        row.className = 'failure-row';
        addText(row, 'strong', failure.code || 'ERROR');
        addText(row, 'span', failure.message || 'Không rõ nguyên nhân');
        const a = safeExternalLink(failure.url, failure.url);
        if (a) row.appendChild(a);
        failures.appendChild(row);
      });
    } else {
      failures.hidden = true;
    }
    document.getElementById('result-disclaimer').textContent = result.note || '';
  }

  function renderSearchResult(result) {
    latestResult = result;
    latestJobKind = 'search';
    resetCardStudio(false);
    resultsPanel.hidden = false;
    document.getElementById('results-heading').textContent = 'Kết quả tìm kiếm chủ đề';
    document.getElementById('result-count').textContent = `${result.found || 0} bài`;
    document.getElementById('result-summary').textContent = result.found
      ? `Đã tìm thấy ${result.found} kết quả công khai.` : 'Không có kết quả phù hợp.';
    const ranking = document.getElementById('result-ranking');
    ranking.replaceChildren();
    (result.hits || []).forEach((hit, index) => {
      const card = document.createElement('article');
      card.className = `result-card${index === 0 ? ' is-best' : ''}`;
      addText(card, 'h3', `${index + 1}. @${hit.username || 'unknown'}`);
      addText(card, 'p', hit.excerpt || '', 'result-post-text');
      addText(card, 'div', `♥ ${formatCount(hit.likes)} · ↩ ${formatCount(hit.replies)}`, 'result-meta');
      const a = safeExternalLink(hit.url);
      if (a) card.appendChild(a);
      ranking.appendChild(card);
    });
    const failures = document.getElementById('result-failures');
    failures.hidden = true;
    document.getElementById('result-disclaimer').textContent = 'Tìm kiếm chỉ hiển thị nội dung công khai mà Threads cho phép truy cập khi không đăng nhập.';
  }

  async function pollJob(jobId) {
    pollAbort = false;
    while (!pollAbort) {
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, { cache: 'no-store' });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error?.message || 'Không đọc được trạng thái tác vụ.');
      showProgress(payload.progress || {});
      if (payload.status === 'completed') return payload.result;
      if (payload.status === 'failed') {
        const error = new Error(payload.error?.message || 'Tác vụ thất bại.');
        error.code = payload.error?.code || 'ERROR';
        throw error;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 1000));
    }
    throw new Error('Đã dừng theo dõi tác vụ. Tác vụ trên máy chủ có thể vẫn đang chạy.');
  }

  async function startJob(endpoint, payload, button, kind) {
    resultsPanel.hidden = true;
    latestResult = null;
    latestJobId = null;
    latestJobKind = null;
    setInline('', 'info');
    setButtonBusy(button, true, 'Đang gửi…');
    showProgress({ phase: 'queued', message: 'Đang gửi yêu cầu tới backend…' });
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data.error?.message || 'Backend từ chối yêu cầu.');
        error.code = data.error?.code || 'BAD_REQUEST';
        throw error;
      }
      activeJobId = data.job_id;
      latestJobId = data.job_id;
      const result = await pollJob(activeJobId);
      hideProgress();
      if (kind === 'pick' && !result.read_posts) {
        setInline('Đã chạy xong nhưng không đọc được link nào. Xem mã lỗi từng link bên dưới.', 'error');
      } else {
        setInline(kind === 'pick' ? 'Đã hoàn tất quá trình cào và xếp hạng.' : 'Đã hoàn tất tìm kiếm.', 'success');
      }
      if (kind === 'pick') renderPickResult(result); else renderSearchResult(result);
      resultsPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (error) {
      hideProgress();
      if (kind === 'search' && error.code === 'LOGIN_WALL') {
        // Threads blocks anonymous topic search: send the user to the link-based flow.
        const guide = 'Threads không cho tìm theo chủ đề khi chưa đăng nhập. '
          + 'Hãy chọn bài trên Threads, copy link rồi dán vào ô bên dưới (mỗi dòng một link).';
        selectTab('pick');
        setInline(`[LOGIN_WALL] ${guide}`, 'error');
        showToast(guide, 9000);
        const linkBox = document.getElementById('post-links');
        if (linkBox) linkBox.focus();
      } else {
        setInline(`${error.code ? `[${error.code}] ` : ''}${error.message}`, 'error');
        showToast(error.message, 7000);
      }
    } finally {
      activeJobId = null;
      setButtonBusy(button, false);
    }
  }

  document.getElementById('pick-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const raw = document.getElementById('post-links').value;
    const links = raw.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
    const uniqueLinks = [...new Set(links)];
    if (!uniqueLinks.length) {
      setInline('Hãy dán ít nhất một link Threads.', 'error');
      return;
    }
    if (uniqueLinks.length > 20) {
      setInline(`Bạn nhập ${uniqueLinks.length} link. Mỗi lượt chỉ hỗ trợ tối đa 20 link.`, 'error');
      return;
    }
    const maxComments = Number(document.getElementById('pick-comments').value);
    if (!Number.isInteger(maxComments) || maxComments < 3 || maxComments > 50) {
      setInline('Số bình luận phải từ 3 đến 50.', 'error');
      return;
    }
    startJob('/api/jobs/pick', { links: uniqueLinks, max_comments: maxComments, sort: document.getElementById('pick-comment-sort').value, min_likes: Math.max(0, Number(document.getElementById('pick-min-likes').value) || 0), delay: 2 },
      event.currentTarget.querySelector('button[type="submit"]'), 'pick');
  });

  document.getElementById('search-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const keyword = document.getElementById('topic').value.trim();
    if (!keyword) {
      setInline('Hãy nhập chủ đề cần tìm.', 'error');
      return;
    }
    startJob('/api/jobs/search', { keyword, min_interactions: 0,
      best_first: document.getElementById('best-first').checked },
      event.currentTarget.querySelector('button[type="submit"]'), 'search');
  });

  function getBestPick() {
    return latestJobKind === 'pick' && latestResult?.best ? latestResult.best : null;
  }

  function composeBestText() {
    const best = getBestPick();
    if (!best) return '';
    const post = best.post || {};
    // Narration = content only: no author names, no like/reply counts, no labels.
    const clean = (value) => String(value || '').replace(/[ \t]+/g, ' ').trim();
    const segments = [clean(post.text), ...(best.comments || []).map((comment) => clean(comment.text))]
      .filter(Boolean);
    const kept = [];
    let total = 0;
    for (const segment of segments) {
      const add = segment.length + (kept.length ? 2 : 0);
      if (total + add > 3000) break;  // drop whole comments instead of cutting mid-sentence
      kept.push(segment);
      total += add;
    }
    if (!kept.length && segments.length) return segments[0].slice(0, 3000);
    return kept.join('\n\n');
  }

  function setTTSStatus(state, detail) {
    const pill = document.getElementById('tts-engine-pill');
    const labels = { not_started: 'CHƯA NẠP ENGINE', loading: 'ĐANG KẾT NỐI', ready: 'VIE NEU SẴN SÀNG', ready_cloud: 'VIE NEU CLOUD V4', needs_key: 'THIẾU API KEY', error: 'LỖI KẾT NỐI' };
    pill.dataset.state = state || 'not_started';
    pill.textContent = labels[state] || String(state || 'UNKNOWN').toUpperCase();
    if (detail) document.getElementById('tts-engine-detail').textContent = detail;
  }

  function populateTTSVoices(voices, defaultVoice) {
    const select = document.getElementById('tts-voice');
    if (!select) return;
    const previous = select.value;
    const search = String(document.getElementById('tts-voice-search')?.value || '').trim().toLocaleLowerCase('vi');
    if (Array.isArray(voices)) {
      // Keep preset voices separate from clone profiles so changing provider does
      // not accidentally send a local clone ID to the Cloud API.
      ttsPresetVoiceCatalog = voices.filter((voice) => !voice?.is_clone && !String(voice?.id || '').startsWith('clone:')).slice();
    }
    const cloneVoices = localVoiceProfiles.map((profile) => ({
      id: `clone:${profile.id}`,
      name: profile.name,
      label: `${profile.name} · Giọng nhân bản · Local`,
      description: `Hồ sơ clone cục bộ · mẫu ${Number(profile.duration_seconds || 0).toFixed(1)} giây`,
      is_clone: true,
      gender: '',
      region: '',
    }));
    const ids = new Set();
    ttsVoiceCatalog = [...ttsPresetVoiceCatalog, ...cloneVoices].filter((voice) => {
      if (!voice.id || ids.has(voice.id)) return false;
      ids.add(voice.id);
      return true;
    });
    const filtered = ttsVoiceCatalog.filter((voice) => {
      const haystack = [voice.label, voice.name, voice.description, voice.region, voice.gender].join(' ').toLocaleLowerCase('vi');
      return !search || haystack.includes(search);
    });
    select.replaceChildren();
    const addGroup = (label, items) => {
      if (!items.length) return;
      const group = document.createElement('optgroup');
      group.label = label;
      items.forEach((voice) => {
        const option = document.createElement('option');
        option.value = voice.id;
        const details = [voice.gender === 'male' ? 'Nam' : voice.gender === 'female' ? 'Nữ' : '',
          voice.region === 'south' ? 'Miền Nam' : voice.region === 'north' ? 'Miền Bắc' : voice.region === 'central' ? 'Miền Trung' : '']
          .filter(Boolean).join(' · ');
        option.textContent = voice.is_clone
          ? `${voice.name || voice.label} · Giọng clone (Local)`
          : (details ? `${voice.label || voice.name} · ${details}` : (voice.label || voice.name || voice.id));
        option.title = voice.description || '';
        group.appendChild(option);
      });
      select.appendChild(group);
    };
    addGroup('VieNeu · Giọng dựng sẵn', filtered.filter((voice) => !voice.is_clone));
    addGroup('Giọng nhân bản · Chạy trên máy', filtered.filter((voice) => voice.is_clone));
    const chosen = [...select.options].find((option) => option.value === preferredSavedVoice)
      || [...select.options].find((option) => option.value === previous)
      || [...select.options].find((option) => option.value === defaultVoice)
      || select.options[0];
    if (chosen) select.value = chosen.value;
    select.disabled = !filtered.length;
    const help = document.querySelector('.tts-voice-control .tts-help');
    const cloneCount = cloneVoices.length;
    if (help && search) help.textContent = `Đang hiển thị ${filtered.length}/${ttsVoiceCatalog.length} giọng phù hợp.`;
    else if (help) help.textContent = `${ttsPresetVoiceCatalog.length} giọng dựng sẵn · ${cloneCount} giọng clone Local. Chọn giọng clone sẽ tự chuyển sang engine cục bộ.`;
  }

  function renderLocalVoiceProfiles(profiles) {
    localVoiceProfiles = Array.isArray(profiles) ? profiles.slice() : [];
    const list = document.getElementById('local-voice-list');
    if (!list) return;
    list.replaceChildren();
    if (!localVoiceProfiles.length) {
      const empty = document.createElement('p');
      empty.className = 'settings-empty-note';
      empty.textContent = 'Chưa có hồ sơ giọng nhân bản. Thêm một mẫu để dùng trong danh sách giọng Local.';
      list.appendChild(empty);
      return;
    }
    localVoiceProfiles.forEach((profile) => {
      const row = document.createElement('div');
      row.className = 'local-voice-row';
      const meta = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = profile.name || 'Giọng nhân bản';
      const detail = document.createElement('small');
      const sourceDuration = Number(profile.source_duration_seconds || profile.duration_seconds || 0);
      const startAt = Number(profile.reference_start_seconds || 0);
      const denoiseLabel = profile.denoise === false ? 'mẫu sạch · giữ nguyên âm sắc' : 'đã khử nhiễu';
      detail.textContent = `Tham chiếu ${Number(profile.duration_seconds || 0).toFixed(1)}s từ ${sourceDuration.toFixed(1)}s · đoạn ${startAt.toFixed(1)}s · ${denoiseLabel}`;
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'none';
      audio.src = `/api/tts/local-voices/${encodeURIComponent(profile.id)}/audio`;
      meta.append(name, detail, audio);
      const actions = document.createElement('div');
      actions.className = 'local-voice-row-actions';
      const useButton = document.createElement('button');
      useButton.className = 'secondary-button';
      useButton.type = 'button';
      useButton.textContent = 'Dùng giọng này';
      useButton.addEventListener('click', async () => {
        const voiceId = `clone:${profile.id}`;
        document.getElementById('tts-provider').value = 'local';
        document.getElementById('settings-tts-provider').value = 'local';
        preferredSavedVoice = voiceId;
        document.getElementById('settings-tts-voice').value = voiceId;
        populateTTSVoices(ttsPresetVoiceCatalog, voiceId);
        document.getElementById('tts-voice').value = voiceId;
        await persistApplicationSettings().catch(() => {});
        showSettingsSaveStatus(`Đã chọn ${profile.name} làm giọng Local mặc định.`);
        showToast(`Đã chọn giọng nhân bản: ${profile.name}. Nếu engine chưa nạp, ứng dụng sẽ yêu cầu nạp engine Local.`, 5000);
        const localStatus = await refreshTTSStatus().catch(() => null);
        if (localStatus && localStatus.state !== 'ready') initializeTTS();
      });
      const removeButton = document.createElement('button');
      removeButton.className = 'secondary-button';
      removeButton.type = 'button';
      removeButton.textContent = 'Xóa';
      removeButton.addEventListener('click', () => removeLocalVoiceProfile(profile.id, profile.name, removeButton));
      actions.append(useButton, removeButton);
      row.append(meta, actions);
      list.appendChild(row);
    });
  }

  async function refreshLocalVoiceProfiles() {
    const response = await fetch('/api/tts/local-voices', { cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error?.message || 'Không tải được hồ sơ giọng Local.');
    renderLocalVoiceProfiles(data.voices || []);
    populateTTSVoices(ttsPresetVoiceCatalog, preferredSavedVoice || document.getElementById('tts-voice')?.value || '');
    return data.voices || [];
  }

  async function removeLocalVoiceProfile(profileId, profileName, button) {
    if (!window.confirm(`Xóa hồ sơ giọng “${profileName}”? File mẫu được lưu trên máy này sẽ bị xóa.`)) return;
    setButtonBusy(button, true, 'Đang xóa…');
    try {
      const response = await fetch(`/api/tts/local-voices/${encodeURIComponent(profileId)}`, { method: 'DELETE' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Không xóa được hồ sơ giọng.');
      if (preferredSavedVoice === `clone:${profileId}`) {
        preferredSavedVoice = '';
        document.getElementById('settings-tts-voice').value = '';
      }
      await refreshLocalVoiceProfiles();
      if (document.getElementById('tts-provider').value === 'local') {
        await refreshTTSStatus().catch(() => {});
      }
      await persistApplicationSettings().catch(() => {});
      document.getElementById('local-voice-status').textContent = data.message || 'Đã xóa hồ sơ giọng.';
    } catch (error) {
      document.getElementById('local-voice-status').textContent = error.message;
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function addLocalVoiceProfile() {
    const button = document.getElementById('local-voice-add');
    const status = document.getElementById('local-voice-status');
    const name = document.getElementById('local-voice-name').value.trim();
    const file = document.getElementById('local-voice-file').files?.[0];
    if (!name) { status.textContent = 'Hãy nhập tên hồ sơ giọng.'; return; }
    if (!file) { status.textContent = 'Hãy chọn file mẫu giọng WAV, FLAC, OGG, MP3 hoặc M4A.'; return; }
    const form = new FormData();
    form.append('name', name);
    form.append('audio', file, file.name);
    form.append('denoise', document.getElementById('local-voice-clean')?.checked ? 'false' : 'true');
    setButtonBusy(button, true, 'Đang lưu mẫu…');
    status.textContent = 'Đang phân tích độ liên tục tiếng nói và chọn đoạn tham chiếu tốt nhất…';
    try {
      const response = await fetch('/api/tts/local-voices', { method: 'POST', body: form });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(`${data.error?.message || 'Không thêm được mẫu giọng.'} (HTTP ${response.status})`);
      const profile = data.voice;
      await refreshLocalVoiceProfiles();
      document.getElementById('tts-provider').value = 'local';
      document.getElementById('settings-tts-provider').value = 'local';
      preferredSavedVoice = `clone:${profile.id}`;
      document.getElementById('settings-tts-voice').value = preferredSavedVoice;
      populateTTSVoices(ttsPresetVoiceCatalog, preferredSavedVoice);
      document.getElementById('tts-voice').value = preferredSavedVoice;
      document.getElementById('local-voice-name').value = '';
      document.getElementById('local-voice-file').value = '';
      document.getElementById('local-voice-clean').checked = true;
      await persistApplicationSettings().catch(() => {});
      status.textContent = `${data.message || 'Đã lưu mẫu giọng.'} Giọng clone đã có trong danh sách chọn giọng.`;
      refreshTTSStatus().catch(() => {});
      showToast(`Đã thêm giọng Local: ${profile.name}`, 4500);
    } catch (error) {
      status.textContent = error.message;
      showToast(error.message, 8000);
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function refreshCloudTTSStatus() {
    const [statusResponse, voicesResponse] = await Promise.all([
      fetch('/api/tts/cloud/status', { cache: 'no-store' }),
      fetch('/api/tts/cloud/voices', { cache: 'no-store' }),
    ]);
    const status = await statusResponse.json().catch(() => ({}));
    const voiceData = await voicesResponse.json().catch(() => ({}));
    if (!statusResponse.ok) throw new Error(status.error?.message || 'Không đọc được trạng thái VieNeu Cloud.');
    if (!voicesResponse.ok) throw new Error(voiceData.error?.message || 'Không tải được danh sách giọng VieNeu Cloud.');
    await refreshLocalVoiceProfiles().catch(() => {});
    populateTTSVoices(voiceData.voices || [], preferredSavedVoice || voiceData.default_voice || 'Adam Tốp Tốp');
    document.getElementById('tts-engine-title').textContent = 'VieNeu Cloud V4 · tổng hợp trực tuyến';
    document.getElementById('tts-init').disabled = false;
    document.getElementById('tts-init').textContent = 'Tải danh sách giọng V4';
    if (status.configured) {
      const testKeyWarning = status.key_kind === 'test'
        ? ' Đang dùng key thử nghiệm: tối đa 100 từ mỗi yêu cầu; key vẫn áp dụng cùng cơ chế tính phí. Nên thay bằng key live mới trước khi tạo hàng loạt.'
        : '';
      setTTSStatus('ready_cloud', `Cloud V4 đã kết nối · không cần tải model về máy. WAV được tạo trực tiếp từ VieNeu API.${testKeyWarning}`);
      document.getElementById('tts-progress').textContent = status.key_kind === 'test'
        ? 'Cloud V4 sẵn sàng. Key thử nghiệm giới hạn 100 từ/yêu cầu.'
        : 'Cloud V4 sẵn sàng. Chọn giọng và tạo WAV theo từng phân cảnh.';
    } else {
      setTTSStatus('needs_key', 'Danh sách giọng đã tải. Để tạo WAV Cloud, thêm VIENEU_API_KEY vào file .env cạnh app.py rồi khởi động lại ứng dụng.');
      document.getElementById('tts-progress').textContent = 'Cloud chưa có API key. Engine cục bộ cũ vẫn được giữ lại; việc tạo giọng Cloud cần VIENEU_API_KEY trong .env.';
    }
    return status;
  }

  async function refreshTTSStatus() {
    const provider = document.getElementById('tts-provider')?.value || 'cloud';
    if (provider === 'cloud') return refreshCloudTTSStatus();
    const response = await fetch('/api/tts/status', { cache: 'no-store' });
    const status = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(status.error?.message || 'Không đọc được trạng thái VieNeu-TTS.');
    document.getElementById('tts-engine-title').textContent = 'VieNeu-TTS v3 Turbo · engine cục bộ';
    document.getElementById('tts-init').disabled = false;
    document.getElementById('tts-init').textContent = 'Nạp engine cục bộ & tải giọng';
    if (!status.available) {
      setTTSStatus('error', 'SDK vieneu chưa có trong môi trường hiện tại. Không tự cài lại thư viện.');
      document.getElementById('tts-init').disabled = true;
      return status;
    }
    if (status.state === 'ready') {
      const concurrency = Number(status.max_concurrent_requests || 1);
      const concurrencyText = status.device === 'cuda'
        ? `GPU cho phép tối đa ${concurrency} yêu cầu đồng thời`
        : 'CPU xử lý một yêu cầu tại một thời điểm';
      const cloneCount = Number((status.cloned_voices || []).length);
      setTTSStatus('ready', `VieNeu-TTS đã nạp · ${status.device || 'tự nhận diện'} / ${status.backend || 'SDK'} · ${concurrencyText}. ${cloneCount} hồ sơ nhân bản đã sẵn sàng. WAV 48 kHz, không dùng API key.`);
      populateTTSVoices(status.voices, preferredSavedVoice || status.default_voice || 'Hải Đăng');
      renderLocalVoiceProfiles(status.cloned_voices || localVoiceProfiles);
    } else if (status.state === 'loading') {
      populateTTSVoices(ttsPresetVoiceCatalog, preferredSavedVoice || '');
      setTTSStatus('loading', 'VieNeu đang tự chọn GPU NVIDIA/CUDA nếu có bộ CUDA tương thích; nếu không sẽ dùng ONNX CPU.');
    } else if (status.state === 'error') {
      populateTTSVoices(ttsPresetVoiceCatalog, preferredSavedVoice || '');
      setTTSStatus('error', status.error || 'Không thể khởi tạo VieNeu-TTS.');
    } else {
      populateTTSVoices(ttsPresetVoiceCatalog, preferredSavedVoice || '');
      setTTSStatus('not_started', 'SDK đã sẵn sàng. Nhấn “Nạp engine” hoặc tạo giọng đọc để tải model lần đầu.');
    }
    return status;
  }

  async function initializeTTS() {
    const button = document.getElementById('tts-init');
    const provider = document.getElementById('tts-provider')?.value || 'cloud';
    if (provider === 'cloud') {
      setButtonBusy(button, true, 'Đang tải giọng V4…');
      const progressCloud = document.getElementById('tts-progress');
      progressCloud.hidden = false;
      progressCloud.textContent = 'Đang lấy danh sách giọng từ VieNeu Cloud V4…';
      try {
        const status = await refreshCloudTTSStatus();
        progressCloud.textContent = status.configured
          ? `Cloud V4 sẵn sàng · ${ttsVoiceCatalog.length.toLocaleString('vi-VN')} giọng đã tải.`
          : `Đã tải ${ttsVoiceCatalog.length.toLocaleString('vi-VN')} giọng. Cần cấu hình key mới trong .env để tạo âm thanh Cloud.`;
        if (status.configured) showToast(`VieNeu Cloud V4 sẵn sàng · ${ttsVoiceCatalog.length} giọng.`, 5000);
      } catch (error) {
        setTTSStatus('error', error.message);
        progressCloud.textContent = error.message;
        showToast(error.message, 8000);
      } finally {
        setButtonBusy(button, false);
      }
      return;
    }
    setButtonBusy(button, true, 'Đang nạp VieNeu…');
    const progress = document.getElementById('tts-progress');
    progress.hidden = false;
    progress.textContent = 'Đang khởi tạo VieNeu-TTS v3 Turbo. Lần đầu sẽ tải model và codec từ Internet.';
    setTTSStatus('loading', 'Đang khởi tạo VieNeu. SDK sẽ tự dùng CUDA nếu môi trường đã cài đúng, nếu không dùng CPU.');
    try {
      const response = await fetch('/api/tts/initialize', { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Không thể khởi tạo VieNeu-TTS.');
      const started = Date.now();
      while (Date.now() - started < 30 * 60 * 1000) {
        await new Promise((resolve) => window.setTimeout(resolve, 1800));
        const status = await refreshTTSStatus();
        if (status.state === 'ready') {
          progress.textContent = `Đã nạp VieNeu-TTS. Tìm thấy ${status.voices.length} giọng dựng sẵn.`;
          showToast(`VieNeu-TTS sẵn sàng với ${status.voices.length} giọng.`, 5000);
          return;
        }
        if (status.state === 'error') throw new Error(status.error || 'VieNeu-TTS khởi tạo thất bại.');
      }
      throw new Error('Khởi tạo quá lâu. Kiểm tra mạng và thử lại; model có thể vẫn đang tải.');
    } catch (error) {
      setTTSStatus('error', error.message);
      renderTaskProgress(progress, { status: 'failed', progress_percent: 100, message: error.message });
      showToast(error.message, 8000);
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function pollTTSJob(jobId, statusTarget = document.getElementById('tts-progress')) {
    const started = Date.now();
    let pollDelay = 1400;
    let lastState = '';
    while (Date.now() - started < 30 * 60 * 1000) {
      const response = await fetch(`/api/tts/jobs/${encodeURIComponent(jobId)}`, { cache: 'no-store' });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error?.message || 'Không đọc được trạng thái tạo giọng.');
      if (statusTarget) {
        statusTarget.hidden = false;
        renderTaskProgress(statusTarget, payload, 'Đang tạo giọng đọc…');
      }
      if (payload.status === 'completed') return payload;
      if (payload.status === 'failed') {
        const error = new Error(payload.error?.message || payload.message || 'VieNeu-TTS tạo giọng thất bại.');
        error.code = payload.error?.code || 'VIENEU_TTS_FAILED';
        throw error;
      }
      // Local TTS may queue several per-card jobs on CPU. Poll less often while
      // the job is queued/unchanged to avoid dozens of identical requests.
      const stateKey = `${payload.status || 'unknown'}:${payload.progress_percent ?? ''}:${payload.message || ''}`;
      if (stateKey !== lastState) {
        pollDelay = payload.status === 'queued' ? 1800 : 1400;
        lastState = stateKey;
      } else {
        pollDelay = Math.min(4000, Math.round(pollDelay * 1.35));
      }
      await new Promise((resolve) => window.setTimeout(resolve, pollDelay));
    }
    throw new Error('Tác vụ sinh âm thanh vượt quá 30 phút. Kiểm tra tình trạng CPU/model.');
  }

  function setKaraokeState(state, message) {
    // Status chip is separate from the TTS task bar so state changes do not erase its progress.
    const chip = document.getElementById('karaoke-state');
    if (chip) {
      chip.dataset.state = state || 'empty';
      chip.textContent = ({ ready: 'SẴN SÀNG', loading: 'ĐANG CĂN TỪ', error: 'CẦN KIỂM TRA', empty: 'CHỜ WAV' })[state] || 'TRẠNG THÁI';
      if (message) chip.title = message;
    }
  }

  function renderKaraokePreview() {
    const target = document.getElementById('karaoke-preview-text');
    if (!target) return;
    if (!currentAlignment?.words?.length) {
      target.textContent = currentSpokenText || 'Chỉnh sửa kịch bản, tạo giọng đọc rồi phát thử để xem từng từ được tô sáng.';
      return;
    }
    target.replaceChildren();
    currentAlignment.words.forEach((word, index) => {
      const span = document.createElement('span');
      span.className = 'karaoke-word';
      span.dataset.wordIndex = String(index);
      span.textContent = word.text;
      if (!word.matched) span.dataset.estimated = 'true';
      target.appendChild(span);
      if (index < currentAlignment.words.length - 1) target.appendChild(document.createTextNode(' '));
    });
    updateKaraokePreview();
  }

  function updateKaraokePreview() {
    if (!currentAlignment?.words?.length) return;
    const audio = document.getElementById('tts-audio');
    const now = Number(audio?.currentTime || 0);
    let active = currentAlignment.words.findIndex((word) => now >= word.start && now <= word.end);
    if (active < 0) {
      active = currentAlignment.words.findIndex((word) => word.start > now);
      if (active < 0 && now >= (currentAlignment.duration_seconds || 0)) active = currentAlignment.words.length - 1;
    }
    document.querySelectorAll('#karaoke-preview-text .karaoke-word').forEach((node) => {
      const index = Number(node.dataset.wordIndex);
      node.classList.toggle('is-active', index === active);
      node.classList.toggle('is-spoken', active >= 0 && index < active);
    });
  }

  async function pollAlignment(alignmentId, statusTarget = document.getElementById('tts-progress')) {
    const started = Date.now();
    while (Date.now() - started < 45 * 60 * 1000) {
      const response = await fetch(`/api/tts/alignments/${encodeURIComponent(alignmentId)}`, { cache: 'no-store' });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error?.message || 'Không đọc được tiến độ căn Karaoke.');
      const phaseText = payload.message || 'Đang căn lời đọc theo từng từ…';
      if (statusTarget) {
        statusTarget.hidden = false;
        renderTaskProgress(statusTarget, payload, phaseText);
      }
      if (payload.status === 'completed') return payload;
      if (payload.status === 'failed') throw new Error(payload.error?.message || phaseText);
      await new Promise((resolve) => window.setTimeout(resolve, 1000));
    }
    throw new Error('Căn thời gian Karaoke vượt quá 45 phút. Kiểm tra model Whisper và bộ nhớ máy.');
  }

  async function createWordAlignment(jobId, spokenText, statusTarget = document.getElementById('tts-progress')) {
    if (!jobId || !spokenText) throw new Error('Thiếu WAV hoặc văn bản thực tế được đọc.');
    const response = await fetch(`/api/tts/jobs/${encodeURIComponent(jobId)}/alignment`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: spokenText }),
    });
    const created = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(created.error?.message || 'Không khởi tạo được căn thời gian Karaoke.');
    const completed = await pollAlignment(created.alignment_id, statusTarget);
    return completed.result;
  }

  async function startWordAlignment(jobId, spokenText) {
    if (!jobId || !spokenText) throw new Error('Thiếu WAV hoặc văn bản thực tế được đọc.');
    currentAlignment = null;
    currentAlignmentId = null;
    setKaraokeState('loading', 'Đang gửi WAV cho bộ căn thời gian tiếng Việt…');
    currentAlignment = await createWordAlignment(jobId, spokenText);
    renderKaraokePreview();
    const ratio = Math.round((currentAlignment.alignment_ratio || 0) * 100);
    const warning = currentAlignment.warning ? ` · ${currentAlignment.warning}` : '';
    setKaraokeState('ready', `Đã căn ${currentAlignment.matched_words}/${currentAlignment.total_words} từ (${ratio}% khớp trực tiếp).${warning}`);
    return currentAlignment;
  }

  function showSpokenText(spoken, warning) {
    const box = document.getElementById('tts-spoken');
    const body = document.getElementById('tts-spoken-text');
    const warn = document.getElementById('tts-spoken-warning');
    if (!box || !body || !warn) return;
    body.textContent = spoken || '';
    box.hidden = !spoken;
    warn.textContent = warning || '';
    warn.hidden = !warning;
  }

  async function synthesizeText(text, button) {
    const cleanText = String(text || '').trim();
    if (!cleanText) {
      showToast('Hãy nhập nội dung cần đọc.');
      return;
    }
    if (cleanText.length > 3000) {
      showToast('Nội dung vượt quá 3.000 ký tự. Hãy chia thành các phân cảnh ngắn hơn.', 7000);
      return;
    }
    const voice = document.getElementById('tts-voice').value || 'Hải Đăng';
    const progress = document.getElementById('tts-progress');
    const audio = document.getElementById('tts-audio');
    const download = document.getElementById('tts-download');
    if (button) setButtonBusy(button, true, 'Đang gửi yêu cầu…');
    progress.hidden = false;
    renderTaskProgress(progress, { progress_percent: 0, message: 'Đang gửi văn bản tới VieNeu-TTS…' });
    download.hidden = true;
    currentTTSJobId = null;
    currentTTSInputText = '';
    currentSpokenText = '';
    currentAlignment = null;
    currentAlignmentId = null;
    setKaraokeState('empty', 'Đang tạo WAV. Sau đó sẽ căn từ theo âm thanh.');
    audio.pause();
    audio.removeAttribute('src');
    audio.hidden = true;
    audio.load();
    try {
      const response = await fetch('/api/tts/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: cleanText, voice, provider: document.getElementById('tts-provider')?.value || 'cloud' }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Backend không nhận yêu cầu tạo giọng.');
      showSpokenText(data.spoken_text, data.normalize_warning);
      const job = await pollTTSJob(data.job_id);
      currentTTSJobId = data.job_id;
      currentTTSInputText = cleanText;
      currentSpokenText = data.spoken_text || cleanText;
      const audioUrl = `/api/tts/jobs/${encodeURIComponent(data.job_id)}/audio`;
      audio.src = audioUrl;
      audio.hidden = false;
      download.href = `${audioUrl}?download=1`;
      download.hidden = false;
      await refreshTTSStatus();
      try { await audio.play(); } catch { showToast('Đã tạo WAV. Nhấn nút Phát trên trình nghe để nghe thử.', 6000); }
      renderTaskProgress(progress, { status: 'completed', progress_percent: 100,
        message: `Hoàn tất · ${voice} · ${(job.audio_bytes / 1024).toFixed(0)} KB · WAV 48 kHz` });
      showToast('VieNeu-TTS đã tạo xong âm thanh.', 4000);
      renderKaraokePreview();
      if (false) {
        try {
          await startWordAlignment(currentTTSJobId, currentSpokenText);
        } catch (alignmentError) {
          setKaraokeState('error', `Đã có WAV nhưng chưa căn được từng từ: ${alignmentError.message}`);
          showToast(alignmentError.message, 10000);
        }
      } else {
        setKaraokeState('ready', 'Đã có WAV. Nhấn “Tạo video Karaoke” để căn từ khi xuất.');
      }
    } catch (error) {
      renderTaskProgress(progress, { status: 'failed', progress_percent: 100, message: error.message });
      showToast(error.message, 8000);
    } finally {
      if (button) setButtonBusy(button, false);
    }
  }

  function fillWithBestStory() {
    const text = composeBestText();
    if (!text) {
      showToast('Cào ít nhất một bài Threads thành công trước.');
      return;
    }
    document.getElementById('tts-text').value = text;
    document.getElementById('tts-char-count').textContent = `${text.length.toLocaleString('vi-VN')}/3.000 ký tự`;
    document.getElementById('voice-studio').scrollIntoView({ behavior: 'smooth', block: 'start' });
    showToast('Đã đưa phần chữ của bài và các bình luận vào trình soạn giọng đọc (không gồm tên, số tim).');
  }

  function speakBest() {
    const text = composeBestText();
    if (!text) {
      showToast('Hãy cào ít nhất một link thành công trước khi tạo giọng đọc.');
      return;
    }
    const editor = document.getElementById('tts-text');
    editor.value = text;
    document.getElementById('tts-char-count').textContent = `${text.length.toLocaleString('vi-VN')}/3.000 ký tự`;
    document.getElementById('voice-studio').scrollIntoView({ behavior: 'smooth', block: 'start' });
    synthesizeText(text, document.getElementById('listen-result'));
  }

  // ---------- Thẻ bài ----------
  function resetCardStudio(visible) {
    invalidateSegmentPreview('Kết quả thu thập đã thay đổi. Hãy dựng lại thẻ và tạo bản xem trước mới.');
    cardJob = null;
    cardBuilding = null;
    narrationSegments = [];
    const studio = document.getElementById('card-studio');
    if (!studio) return;
    studio.hidden = !visible;
    document.getElementById('cards-grid').replaceChildren();
    const segmentStudio = document.getElementById('segment-studio');
    if (segmentStudio) segmentStudio.hidden = true;
    const segmentList = document.getElementById('segment-list');
    if (segmentList) segmentList.replaceChildren();
    setCardsStatus('');
    const progress = document.getElementById('cards-progress');
    if (progress) progress.hidden = true;
  }

  function setCardsStatus(message, kind = 'info') {
    const node = document.getElementById('cards-status');
    if (!node) return;
    node.textContent = message || '';
    node.hidden = !message;
    node.style.color = kind === 'error' ? 'var(--danger)' : '';
  }

  function updateCardsProgress(progress = {}) {
    const panel = document.getElementById('cards-progress');
    if (!panel) return;
    panel.hidden = false;
    const percent = Math.max(0, Math.min(100, Math.round(Number(progress.percent) || 0)));
    document.getElementById('cards-progress-title').textContent = ({
      queued: 'Đang chờ dựng thẻ', fetching_images: 'Đang tải ảnh nguồn',
      preparing_cards: 'Đang chuẩn bị dữ liệu thẻ', rendering: 'Đang kết xuất ảnh thẻ',
      saving: 'Đang lưu ảnh PNG', done: 'Đã dựng xong thẻ', failed: 'Dựng thẻ thất bại',
    })[progress.phase] || 'Đang dựng thẻ';
    const count = progress.total ? `${progress.completed || 0}/${progress.total} · ${percent}%` : `${percent}%`;
    document.getElementById('cards-progress-count').textContent = progress.indeterminate ? 'Đang xử lý' : count;
    document.getElementById('cards-progress-bar').style.width = `${percent}%`;
    document.getElementById('cards-progress-bar').classList.toggle('is-indeterminate', Boolean(progress.indeterminate));
    document.getElementById('cards-progress-bar').classList.toggle('is-failed', progress.phase === 'failed');
    document.getElementById('cards-progress-detail').textContent = progress.message || 'Đang xử lý thẻ…';
  }

  function updateSegmentExportProgress(percent, message, options = {}) {
    const panel = document.getElementById('segments-export-progress');
    if (!panel) return;
    panel.hidden = false;
    const value = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    document.getElementById('segments-export-progress-message').textContent = message || 'Đang chuẩn bị video…';
    document.getElementById('segments-export-progress-count').textContent = options.indeterminate ? 'Đang xử lý' : `${value}%`;
    const bar = document.getElementById('segments-export-progress-bar');
    bar.style.width = `${value}%`;
    bar.classList.toggle('is-indeterminate', Boolean(options.indeterminate));
    bar.classList.toggle('is-failed', Boolean(options.failed));
  }

  function renderCardsGrid(data) {
    const grid = document.getElementById('cards-grid');
    grid.replaceChildren();
    (data.cards || []).forEach((card) => {
      const tile = document.createElement('figure');
      tile.className = 'card-tile';
      tile.style.margin = '0';
      if (card.status === 'ready' && card.url) {
        const img = document.createElement('img');
        img.src = card.url;
        img.alt = card.kind === 'post' ? 'Thẻ bài gốc' : `Thẻ bình luận ${card.index}`;
        img.loading = 'lazy';
        tile.appendChild(img);
      } else {
        const empty = document.createElement('div');
        empty.className = 'card-tile-empty';
        empty.dataset.state = card.status;
        empty.textContent = card.status === 'failed'
          ? (card.error || 'Không dựng được thẻ này.')
          : 'Đang dựng thẻ…';
        tile.appendChild(empty);
      }
      const foot = document.createElement('div');
      foot.className = 'card-tile-foot';
      const label = document.createElement('label');
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.checked = Boolean(card.blur);
      toggle.dataset.cardBlur = String(card.index);
      toggle.addEventListener('change', () => toggleCardBlur(card.index, toggle));
      label.append(toggle, document.createTextNode(' Làm mờ tên và avatar'));
      foot.appendChild(label);
      if (card.status === 'ready' && card.url) {
        const download = document.createElement('a');
        download.href = `${card.url}${card.url.includes('?') ? '&' : '?'}download=1`;
        download.textContent = 'Tải PNG';
        foot.appendChild(download);
      }
      tile.appendChild(foot);
      grid.appendChild(tile);
    });
  }

  async function pollCards(cardJobId) {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      const response = await fetch(`/api/cards/${encodeURIComponent(cardJobId)}`, { cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Không đọc được tiến độ dựng thẻ.');
      if (cardJob && cardJob.id === cardJobId) { cardJob.data = data; renderCardsGrid(data); }
      updateCardsProgress(data.progress || {});
      if (data.status === 'completed' || data.status === 'failed') return data;
      setCardsStatus(`Đang dựng thẻ ${data.completed}/${data.total}…`);
      await new Promise((resolve) => window.setTimeout(resolve, 600));
    }
    throw new Error('Dựng thẻ quá 5 phút. Kiểm tra Chromium của Playwright.');
  }

  async function buildCards() {
    if (cardBuilding) return cardBuilding;
    invalidateSegmentPreview('Đang dựng lại thẻ. Bản xem trước cũ đã được hủy.');
    if (!latestJobId || !getBestPick()) throw new Error('Hãy cào ít nhất một link thành công trước khi dựng thẻ.');
    const button = document.getElementById('cards-build');
    const blur = document.getElementById('cards-blur-default').checked;
    const readImageText = document.getElementById('cards-read-image-text')?.checked !== false;
    const sourceJobId = latestJobId;
    narrationSegments = [];
    document.getElementById('segment-studio').hidden = true;
    document.getElementById('segment-list').replaceChildren();
    setButtonBusy(button, true, 'Đang dựng thẻ…');
    setCardsStatus('Đang gửi yêu cầu dựng thẻ…');
    updateCardsProgress({ phase: 'queued', percent: 0, message: 'Đang gửi yêu cầu dựng các thẻ bài.' });
    cardBuilding = (async () => {
      try {
        const response = await fetch(`/api/jobs/${encodeURIComponent(sourceJobId)}/cards`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pick: 0, comments: 5, blur, read_image_text: readImageText }),
        });
        const created = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(created.error?.message || 'Backend từ chối yêu cầu dựng thẻ.');
        cardJob = { id: created.card_job_id, sourceJobId, data: created };
        renderCardsGrid(created);
        const data = await pollCards(created.card_job_id);
        if (data.status === 'failed') {
          throw new Error(data.error?.message || 'Không dựng được thẻ bài.');
        }
        initializeNarrationSegments(data);
        const ocrReady = (data.cards || []).filter((card) => String(card.ocr_text || '').trim()).length;
        const ocrUnavailable = (data.cards || []).some((card) => card.ocr_status === 'unavailable');
        const ocrFailed = (data.cards || []).some((card) => card.ocr_status === 'failed');
        const ocrSummary = !readImageText ? 'Đã tắt nhận diện chữ trong ảnh.'
          : ocrReady ? `Đã nhận diện chữ trong ảnh ở ${ocrReady}/${data.total} thẻ.`
            : ocrUnavailable ? 'OCR chưa sẵn sàng; kiểm tra RapidOCR/ONNX Runtime và kết nối mạng để tải model lần đầu.'
              : ocrFailed ? 'Có ảnh không tải được hoặc nhận diện thất bại; nội dung gốc vẫn được giữ nguyên.'
                : 'Không phát hiện chữ đủ rõ trong ảnh đính kèm.';
        setCardsStatus(`Đã dựng ${data.total} thẻ. ${ocrSummary} Bạn có thể sửa nội dung đọc trong từng ô lời thoại.`);
        return data;
      } catch (error) {
        setCardsStatus(error.message, 'error');
        throw error;
      } finally {
        setButtonBusy(button, false);
        cardBuilding = null;
      }
    })();
    return cardBuilding;
  }

  // Gắn handler ngay cạnh luồng dựng thẻ để nút không bị bỏ qua nếu phần khởi tạo
  // của một tính năng khác gặp lỗi ở cuối file.
  const cardsBuildButton = document.getElementById('cards-build');
  if (cardsBuildButton) {
    cardsBuildButton.addEventListener('click', () => {
      buildCards().catch((error) => {
        console.error('[ThreadsDesk] Dựng thẻ bài thất bại:', error);
        showToast(error.message || 'Không dựng được thẻ bài.', 7000);
      });
    });
  }

  async function toggleCardBlur(index, checkbox) {
    if (!cardJob) return;
    const wanted = checkbox.checked;
    checkbox.disabled = true;
    try {
      const response = await fetch(`/api/cards/${encodeURIComponent(cardJob.id)}/${index}/blur`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ blur: wanted }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Không đổi được chế độ mờ.');
      const finished = await pollCards(cardJob.id);
      finished.cards?.forEach((card) => {
        const segment = narrationSegments.find((item) => item.index === card.index);
        if (!segment || !card.url) return;
        segment.cardUrl = card.url;
        const thumb = segment.ui?.card.querySelector('.segment-card-thumb');
        if (thumb) thumb.src = card.url;
      });
      invalidateSegmentPreview(`Thẻ ${index + 1} vừa thay đổi. Hãy xem trước lại video.`);
      setCardsStatus(finished.status === 'failed'
        ? (finished.error?.message || 'Không dựng lại được thẻ.')
        : `Đã cập nhật thẻ ${index + 1}. Kiểm tra lại rồi xem trước video.`,
      finished.status === 'failed' ? 'error' : 'info');
    } catch (error) {
      checkbox.checked = !wanted;
      setCardsStatus(error.message, 'error');
    } finally {
      checkbox.disabled = false;
    }
  }

  // Trả về danh sách ảnh thẻ sẵn sàng, hoặc ném lỗi có lý do để video quay về slide chữ.
  async function loadCardImages() {
    if (cardBuilding) await cardBuilding.catch(() => {});
    let data = cardJob && cardJob.sourceJobId === latestJobId ? cardJob.data : null;
    if (!data || data.status === 'failed') data = await buildCards();
    if (data.status !== 'completed') data = await pollCards(cardJob.id);
    if (data.status !== 'completed' || data.cards.some((card) => card.status !== 'ready')) {
      throw new Error(data.error?.message || 'Còn thẻ chưa dựng xong.');
    }
    return Promise.all(data.cards.map((card) => new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Không tải được ảnh thẻ bài từ backend.'));
      img.src = card.url;
    })));
  }

  function normalizeOcrCompare(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLocaleLowerCase('vi-VN').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
  }

  function combineCaptionAndImageText(caption, imageText) {
    const base = String(caption || '').trim();
    const baseNorm = normalizeOcrCompare(base);
    const seen = new Set();
    const extra = String(imageText || '').split(/\r?\n/).map((line) => line.trim()).filter((line) => {
      const key = normalizeOcrCompare(line);
      if (key.length < 2 || seen.has(key) || (baseNorm && (baseNorm.includes(key) || (baseNorm.length >= 24 && key.includes(baseNorm))))) return false;
      seen.add(key);
      return true;
    });
    return [base, extra.join('\n')].filter(Boolean).join(base && extra.length ? '\n\n' : '');
  }

  function initializeNarrationSegments(cardData) {
    resetLiveEditorPreview();
    invalidateSegmentPreview('Đã tạo danh sách phân cảnh mới. Hãy tạo WAV rồi nạp timeline xem trước.');
    const best = getBestPick();
    if (!best || !Array.isArray(cardData?.cards)) return;
    const post = best.post || {};
    const postText = String(post.text || '');
    const commentSources = (best.comments || [])
      .filter((comment) => String(comment.text || '').trim() || (comment.image_urls || []).length || comment.image_url)
      .slice(0, 5);
    let commentCursor = 0;
    narrationSegments = cardData.cards.map((card, index) => {
      const sourceComment = card.kind === 'post' ? null : (commentSources[commentCursor++] || null);
      const sourceText = card.kind === 'post' ? postText : String(sourceComment?.text || '');
      const imageText = String(card.ocr_text || '').trim();
      const combinedText = combineCaptionAndImageText(sourceText, imageText);
      return {
        index: card.index ?? index,
        kind: card.kind || 'comment',
        author: card.kind === 'post' ? String(post.username || '') : String(sourceComment?.username || ''),
        baseText: sourceText,
        imageText,
        ocrStatus: card.ocr_status || 'disabled',
        text: combinedText,
        inputText: '',
        spokenText: '',
        jobId: null,
        audioUrl: null,
        alignment: null,
        status: 'draft',
        error: null,
        pending: false,
        cardUrl: card.url,
        mediaUrls: Array.isArray(card.media_urls) ? card.media_urls.slice(0, 10) : [],
        mediaDurations: [],
        ui: null,
      };
    });
    renderNarrationSegments();
  }

  function segmentLabel(segment) {
    return segment.kind === 'post' ? 'BÀI VIẾT GỐC' : `BÌNH LUẬN ${segment.index + 1}`;
  }

  function getIncompleteNarrationSegments(segments = narrationSegments) {
    return segments.filter((segment) => (
      !segment.jobId || !segment.audioUrl || segment.pending
      || ['draft', 'queued', 'running', 'failed', 'stale'].includes(segment.status)
    ));
  }

  function describeIncompleteNarrationSegments(segments) {
    return segments.map((segment) => {
      const reason = segment.pending ? 'đang tạo WAV'
        : segment.status === 'failed' ? 'tạo WAV thất bại'
          : segment.status === 'stale' ? 'lời thoại đã thay đổi, WAV cũ không còn khớp'
            : 'chưa có WAV';
      return `${segmentLabel(segment)} (${reason})`;
    }).join(', ');
  }

  function createCanvasFrameCapture(canvas, frameRate) {
    let stream = null;
    let track = null;
    let manual = false;
    try {
      stream = canvas.captureStream(0);
      track = stream.getVideoTracks()[0] || null;
      manual = Boolean(track && typeof track.requestFrame === 'function');
    } catch {
      stream = null;
    }
    if (!manual) {
      (stream?.getTracks?.() || []).forEach((item) => item.stop());
      stream = canvas.captureStream(frameRate);
      track = stream.getVideoTracks()[0] || null;
    }
    return { stream, track, manual, requestedFrames: 0 };
  }

  function captureCanvasFrame(capture) {
    if (capture?.manual) capture.track.requestFrame();
    if (capture) capture.requestedFrames += 1;
  }

  function readVideoBlobMetadata(blob, expectedDuration = 0) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const video = document.createElement('video');
      let finished = false;
      let timer = null;
      const cleanup = () => {
        if (finished) return;
        finished = true;
        if (timer) window.clearTimeout(timer);
        video.removeEventListener('loadedmetadata', onMetadata);
        video.removeEventListener('durationchange', onMetadata);
        video.removeEventListener('error', onError);
        video.removeAttribute('src');
        video.load();
        URL.revokeObjectURL(url);
      };
      const fail = (message) => {
        cleanup();
        reject(new Error(message));
      };
      const onMetadata = () => {
        const width = Number(video.videoWidth) || 0;
        const height = Number(video.videoHeight) || 0;
        const measuredDuration = Number(video.duration);
        const seekableEnd = video.seekable?.length
          ? Number(video.seekable.end(video.seekable.length - 1)) : 0;
        const bufferedEnd = video.buffered?.length
          ? Number(video.buffered.end(video.buffered.length - 1)) : 0;
        const expected = Number(expectedDuration);
        const durationCandidates = [measuredDuration, seekableEnd, bufferedEnd];
        const measured = durationCandidates.find((value) => Number.isFinite(value) && value > 0);
        // MediaRecorder WebM often reports duration=Infinity or NaN because the
        // live muxer does not write a duration/seek index. In that case use the
        // exact timeline clock that controlled recorder.stop(), but only after
        // the browser has successfully loaded metadata and reported real dimensions.
        const duration = measured || (Number.isFinite(expected) && expected > 0 ? expected : 0);
        if (!width || !height) return;
        if (!Number.isFinite(duration) || duration <= 0) {
          fail('Trình duyệt không cung cấp thời lượng video và không có mốc timeline hợp lệ để đối chiếu.');
          return;
        }
        const durationSource = measured ? 'container' : 'timeline-clock';
        cleanup();
        resolve({ duration, width, height, measuredDuration, durationSource });
      };
      const onError = () => fail('Không đọc được metadata video sau khi kết xuất.');
      video.preload = 'metadata';
      video.addEventListener('loadedmetadata', onMetadata);
      video.addEventListener('durationchange', onMetadata);
      video.addEventListener('error', onError, { once: true });
      timer = window.setTimeout(() => {
        if (video.videoWidth > 0 && video.videoHeight > 0) onMetadata();
        else fail('Hết thời gian đọc metadata video sau khi kết xuất.');
      }, 15000);
      video.src = url;
      video.load();
    });
  }

  function readVideoEditorOptions() {
    const value = (id, fallback) => {
      const node = document.getElementById(id);
      const parsed = Number(node?.value);
      return Number.isFinite(parsed) ? parsed : fallback;
    };
    return {
      cardScale: Math.max(50, Math.min(120, value('video-card-scale', 100))),
      cardX: Math.max(-240, Math.min(240, value('video-card-x', 0))),
      cardY: Math.max(-300, Math.min(300, value('video-card-y', 0))),
      cardRadius: Math.max(0, Math.min(64, value('video-card-radius', 16))),
      captionSize: Math.max(28, Math.min(76, value('video-caption-size', 54))),
      captionY: Math.max(80, Math.min(460, value('video-caption-y', 220))),
      captionOpacity: Math.max(0, Math.min(100, value('video-caption-opacity', 78))),
      showSceneLabel: Boolean(document.getElementById('video-show-scene-label')?.checked),
      brandText: String(document.getElementById('video-brand-text')?.value || '').trim(),
      sceneLabelTemplate: String(document.getElementById('video-scene-label-template')?.value || '{type} {current}/{total}').trim(),
      frameRate: Number(document.getElementById('video-frame-rate')?.value || 30),
      quality: String(document.getElementById('video-quality')?.value || 'high'),
    };
  }

  function invalidateSegmentPreview(message = 'Thiết lập hoặc phân cảnh đã thay đổi. Hãy tạo lại bản xem trước trước khi xuất.') {
    if (segmentedPreviewUrl) URL.revokeObjectURL(segmentedPreviewUrl);
    segmentedPreviewUrl = null;
    segmentedPreviewBlob = null;
    segmentedPreviewFilename = '';
    segmentedPreviewExpectedDuration = 0;
    const video = document.getElementById('segments-preview-video');
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.hidden = true;
    }
    const download = document.getElementById('segments-download');
    if (download) download.disabled = true;
    const status = document.getElementById('segments-preview-status');
    if (status && message) status.textContent = message;
    if (liveEditorPreview.ready) renderLiveEditorFrame();
  }

  function updateVideoEditorLabels() {
    const labels = [
      ['video-card-scale', 'video-card-scale-value', value => `${value}%`],
      ['video-card-x', 'video-card-x-value', value => `${value} px`],
      ['video-card-y', 'video-card-y-value', value => `${value} px`],
      ['video-card-radius', 'video-card-radius-value', value => `${value} px`],
      ['video-image-duration', 'video-image-duration-value', value => `${Number(value).toFixed(1)} giây`],
    ];
    labels.forEach(([inputId, outputId, format]) => {
      const input = document.getElementById(inputId);
      const output = document.getElementById(outputId);
      if (input && output) output.textContent = format(input.value);
    });
  }

  function editorTimeLabel(value) {
    const time = Math.max(0, Number(value) || 0);
    const minutes = Math.floor(time / 60);
    const seconds = (time % 60).toFixed(1).padStart(4, '0');
    return `${String(minutes).padStart(2, '0')}:${seconds}`;
  }

  function editorTimelineZoom() {
    return Math.max(50, Math.min(200, Number(document.getElementById('editor-timeline-zoom')?.value) || 100)) / 100;
  }

  function editorTimelineClipWidth(entry) {
    return Math.max(86, entry.displayDuration * 34 * editorTimelineZoom());
  }

  function drawEditorWaveform(buffer, canvas) {
    const ctx = canvas.getContext('2d');
    if (!ctx || !buffer) return;
    const samples = buffer.getChannelData(0);
    const width = canvas.width;
    const height = canvas.height;
    const center = height / 2;
    const stride = Math.max(1, Math.floor(samples.length / width));
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#9bd8f2';
    for (let x = 0; x < width; x += 1) {
      const start = x * stride;
      let peak = 0;
      for (let i = start; i < Math.min(samples.length, start + stride); i += 1) {
        peak = Math.max(peak, Math.abs(samples[i]));
      }
      const bar = Math.max(2, peak * (height - 4));
      ctx.fillRect(x, center - bar / 2, 1, bar);
    }
  }

  function editorPreviewSignature(segments) {
    // Thời lượng ảnh là một phần của cache key: thay đổi slider phải làm mới đúng timeline,
    // không được dùng lại bản preview cũ chỉ vì URL ảnh/WAV không đổi.
    const fallbackDuration = selectedImageDuration();
    return `${fallbackDuration}::${segments.map((segment) => {
      const mediaCount = Array.isArray(segment.mediaUrls) ? segment.mediaUrls.length : 0;
      const durations = mediaDurationList(segment, mediaCount).map((value) => Number(value).toFixed(1)).join(',');
      return `${segment.jobId}|${segment.audioUrl}|${segment.cardUrl}|${(segment.mediaUrls || []).join(',')}|${durations}`;
    }).join('::')}`;
  }

  function loadEditorImage(url, label) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error(`Không tải được ${label}.`));
      image.src = url;
    });
  }

  // Một bài/bình luận là một cụm duy nhất. Ảnh đính kèm chạy lần lượt trong cụm;
  // tổng thời lượng không ngắn hơn WAV hoặc ước lượng thời gian đọc/xem nội dung.
  function selectedImageDuration() {
    return Math.max(1, Math.min(20, Number(document.getElementById('video-image-duration')?.value) || 4));
  }

  function mediaDurationList(segment, mediaCount) {
    const fallback = selectedImageDuration();
    return Array.from({ length: mediaCount }, (_, index) => {
      const value = Number(segment?.mediaDurations?.[index]);
      return Math.max(1, Math.min(20, Number.isFinite(value) && value > 0 ? value : fallback));
    });
  }

  function estimateGroupedSceneDuration(audioDuration, segment, mediaCount) {
    const durations = mediaDurationList(segment, Math.max(0, Number(mediaCount) || 0));
    return Math.max(audioDuration, durations.reduce((sum, value) => sum + value, 0));
  }

  function groupedMediaIndex(entry, mediaCount, time) {
    if (!mediaCount || mediaCount <= 1) return 0;
    const local = Math.max(0, time - entry.start);
    let cursor = 0;
    for (let index = 0; index < mediaCount; index += 1) {
      cursor += entry.mediaDurations?.[index] || entry.imageDuration || selectedImageDuration();
      if (local < cursor) return index;
    }
    // Khi hết thời gian của các ảnh nhưng WAV chưa đọc xong, giữ ảnh cuối tới hết WAV.
    return mediaCount - 1;
  }

  function rebuildLiveTimelineFromImageDurations() {
    if (!liveEditorPreview.ready || !liveEditorPreview.audioBuffers?.length) return false;
    if (liveEditorPreview.playing) stopLiveEditorPlayback({ keepPosition: true });

    const oldTimeline = liveEditorPreview.timeline || [];
    const oldTime = Math.max(0, Number(liveEditorPreview.currentTime) || 0);
    let activeIndex = oldTimeline.findIndex((entry, index) =>
      oldTime < entry.end + (index < oldTimeline.length - 1 ? 0.12 : 0));
    if (activeIndex < 0) activeIndex = Math.max(0, oldTimeline.length - 1);
    const oldEntry = oldTimeline[activeIndex];
    const localTime = oldEntry ? Math.max(0, oldTime - oldEntry.start) : 0;

    let cursor = 0;
    const timeline = liveEditorPreview.audioBuffers.map((buffer, index) => {
      const mediaCount = liveEditorPreview.mediaImages[index]?.length || 0;
      const segment = liveEditorPreview.segments[index];
      const mediaDurations = mediaDurationList(segment, mediaCount);
      const displayDuration = estimateGroupedSceneDuration(buffer.duration, segment, mediaCount);
      const entry = {
        start: cursor,
        audioDuration: buffer.duration,
        displayDuration,
        imageDuration: selectedImageDuration(),
        mediaDurations,
        end: cursor + displayDuration,
      };
      cursor = entry.end + (index < liveEditorPreview.audioBuffers.length - 1 ? 0.12 : 0);
      return entry;
    });
    if (!timeline.length || !(cursor > 0)) return false;

    liveEditorPreview.timeline = timeline;
    liveEditorPreview.totalDuration = cursor;
    const nextEntry = timeline[Math.min(activeIndex, timeline.length - 1)];
    liveEditorPreview.currentTime = Math.min(
      cursor,
      nextEntry.start + Math.min(localTime, Math.max(0, nextEntry.displayDuration - 0.001)),
    );
    liveEditorPreview.signature = editorPreviewSignature(liveEditorPreview.segments);

    const duration = document.getElementById('editor-duration-label');
    if (duration) duration.textContent = editorTimeLabel(cursor);
    const state = document.getElementById('editor-preview-state');
    if (state) state.textContent = 'TIMELINE ĐÃ CẬP NHẬT';
    const hint = document.getElementById('editor-preview-hint');
    if (hint) hint.textContent = 'Thời gian từng ảnh đã áp dụng ngay. Mỗi ảnh chạy đủ số giây đã đặt; ảnh cuối được giữ nếu WAV còn đọc, và cảnh kế tiếp chỉ bắt đầu khi cả WAV lẫn chuỗi ảnh đã hoàn tất.';
    renderLiveTimelineTracks();
    renderLiveEditorFrame();
    updateSegmentExportButton();
    return true;
  }

  function renderImageTimingControls(segments, mediaImages) {
    const root = document.getElementById('editor-image-timing');
    if (!root) return;
    root.replaceChildren();
    const heading = document.createElement('div');
    heading.className = 'editor-track-label';
    heading.textContent = 'THỜI GIAN RIÊNG TỪNG ẢNH TRONG THẺ';
    root.appendChild(heading);
    let count = 0;
    segments.forEach((segment, segmentIndex) => {
      const images = mediaImages[segmentIndex] || [];
      if (!images.length) return;
      const group = document.createElement('div');
      group.className = 'editor-image-timing-group';
      const title = document.createElement('strong');
      title.textContent = segmentLabel(segment);
      group.appendChild(title);
      segment.mediaDurations = mediaDurationList(segment, images.length);
      images.forEach((image, imageIndex) => {
        const row = document.createElement('label');
        row.className = 'editor-image-timing-row';
        const name = document.createElement('span');
        name.textContent = `Ảnh ${imageIndex + 1}`;
        const slider = document.createElement('input');
        slider.type = 'range'; slider.min = '1'; slider.max = '20'; slider.step = '0.5';
        slider.value = String(segment.mediaDurations[imageIndex]);
        const value = document.createElement('output');
        value.textContent = `${Number(slider.value).toFixed(1)} giây`;
        slider.addEventListener('input', () => {
          segment.mediaDurations[imageIndex] = Number(slider.value);
          value.textContent = `${Number(slider.value).toFixed(1)} giây`;
          const updated = rebuildLiveTimelineFromImageDurations();
          invalidateSegmentPreview(updated
            ? 'Thời gian ảnh đã được áp dụng ngay trên timeline. Hãy kết xuất lại MP4 để cập nhật file cuối.'
            : 'Thời gian ảnh đã thay đổi. Nạp timeline để áp dụng thiết lập mới.');
        });
        row.append(name, slider, value); group.appendChild(row); count += 1;
      });
      root.appendChild(group);
    });
    if (!count) root.hidden = true; else root.hidden = false;
  }

  function drawLiveEditorPlaceholder(message = 'NẠP ẢNH VÀ WAV ĐỂ XEM TRƯỚC') {
    const canvas = document.getElementById('editor-preview-canvas');
    const ctx = canvas?.getContext('2d');
    if (!ctx) return;
    const gradient = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
    gradient.addColorStop(0, '#142d32');
    gradient.addColorStop(0.55, '#101a23');
    gradient.addColorStop(1, '#211d35');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#d9ff77';
    ctx.font = '700 17px Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('THREADS DESK · LIVE PREVIEW', canvas.width / 2, canvas.height / 2 - 18);
    ctx.fillStyle = '#e7eef2';
    ctx.font = '600 13px Arial, sans-serif';
    ctx.fillText(message, canvas.width / 2, canvas.height / 2 + 18, canvas.width - 36);
    ctx.textAlign = 'start';
  }

  function stopLiveEditorPlayback({ keepPosition = true } = {}) {
    if (liveEditorPreview.playing && keepPosition && liveEditorPreview.audioContext) {
      liveEditorPreview.currentTime = Math.max(0, Math.min(
        liveEditorPreview.totalDuration,
        liveEditorPreview.currentTime + liveEditorPreview.audioContext.currentTime - liveEditorPreview.startAt,
      ));
    }
    liveEditorPreview.playing = false;
    if (liveEditorPreview.raf) cancelAnimationFrame(liveEditorPreview.raf);
    liveEditorPreview.raf = 0;
    liveEditorPreview.sources.forEach((source) => {
      try { source.stop(); } catch { /* nguồn đã kết thúc */ }
      try { source.disconnect(); } catch { /* nguồn đã ngắt */ }
    });
    liveEditorPreview.sources = [];
    const background = document.getElementById('karaoke-bg-video');
    if (background) background.pause();
    const play = document.getElementById('editor-play');
    if (play) play.textContent = '▶ Phát xem trước';
  }

  function resetLiveEditorPreview() {
    stopLiveEditorPlayback({ keepPosition: false });
    const context = liveEditorPreview.audioContext;
    liveEditorPreview = {
      ready: false, loading: false, signature: '', images: [], mediaImages: [], audioBuffers: [], timeline: [],
      totalDuration: 0, currentTime: 0, playing: false, audioContext: null, sources: [],
      startAt: 0, raf: 0,
    };
    if (context && context.state !== 'closed') context.close().catch(() => {});
    const load = document.getElementById('editor-load-preview');
    const play = document.getElementById('editor-play');
    const stop = document.getElementById('editor-stop');
    const scrub = document.getElementById('editor-timeline-scrub');
    const state = document.getElementById('editor-preview-state');
    const videoTrack = document.getElementById('editor-video-track');
    const audioTrack = document.getElementById('editor-audio-track');
    if (play) play.disabled = true;
    if (stop) stop.disabled = true;
    if (scrub) { scrub.disabled = true; scrub.value = '0'; }
    if (state) state.textContent = 'CHƯA NẠP TIMELINE';
    if (videoTrack) videoTrack.innerHTML = '<span class="editor-track-empty">Nạp dữ liệu để tạo timeline</span>';
    if (audioTrack) audioTrack.innerHTML = '<span class="editor-track-empty">WAV sẽ hiển thị theo từng phân cảnh</span>';
    const timecode = document.getElementById('editor-timecode');
    const duration = document.getElementById('editor-duration-label');
    const active = document.getElementById('editor-active-scene');
    const mediaStrip = document.getElementById('editor-media-thumbnails');
    if (mediaStrip) { mediaStrip.hidden = true; mediaStrip.replaceChildren(); delete mediaStrip.dataset.signature; }
    if (timecode) timecode.textContent = '00:00.0 / 00:00.0';
    if (duration) duration.textContent = '--:--';
    if (active) active.textContent = 'CHƯA CHỌN CẢNH';
    drawLiveEditorPlaceholder();
  }

  function renderLiveTimelineTracks() {
    const videoTrack = document.getElementById('editor-video-track');
    const audioTrack = document.getElementById('editor-audio-track');
    if (!videoTrack || !audioTrack) return;
    videoTrack.replaceChildren();
    audioTrack.replaceChildren();
    const trackWidth = liveEditorPreview.timeline.reduce(
      (sum, entry) => sum + editorTimelineClipWidth(entry) + 4, 8,
    );
    videoTrack.style.width = `${trackWidth}px`;
    audioTrack.style.width = `${trackWidth}px`;
    liveEditorPreview.timeline.forEach((entry, index) => {
      const segment = liveEditorPreview.segments[index];
      const clip = document.createElement('button');
      clip.type = 'button';
      clip.className = 'editor-timeline-clip';
      clip.draggable = true;
      clip.dataset.sceneIndex = String(index);
      clip.style.flex = `0 0 ${editorTimelineClipWidth(entry)}px`;
      const thumbnail = document.createElement('img');
      thumbnail.className = 'editor-clip-thumbnail';
      thumbnail.src = liveEditorPreview.images[index].src;
      thumbnail.alt = '';
      const label = document.createElement('span');
      label.className = 'editor-clip-label';
      label.textContent = `CẢNH ${index + 1}`;
      const duration = document.createElement('small');
      const mediaCount = liveEditorPreview.mediaImages[index]?.length || 0;
      duration.textContent = `${entry.displayDuration.toFixed(1)}s`;
      clip.append(thumbnail, label, duration);
      clip.title = `${segmentLabel(segment)} · ${mediaCount ? `${mediaCount} ảnh lần lượt` : '1 thẻ'} · ${entry.displayDuration.toFixed(1)} giây hiển thị · ${entry.audioDuration.toFixed(1)} giây giọng đọc`;
      clip.addEventListener('click', () => seekLiveEditor(entry.start));
      clip.addEventListener('dragstart', (event) => {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', String(index));
        clip.classList.add('is-dragging');
      });
      clip.addEventListener('dragend', () => clip.classList.remove('is-dragging'));
      clip.addEventListener('dragover', (event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
      });
      clip.addEventListener('drop', (event) => {
        event.preventDefault();
        const from = Number(event.dataTransfer.getData('text/plain'));
        if (Number.isInteger(from) && from !== index) reorderLiveEditorScene(from, index);
      });
      videoTrack.appendChild(clip);

      const audio = document.createElement('button');
      audio.type = 'button';
      audio.className = 'editor-timeline-clip editor-timeline-audio-clip';
      audio.style.flex = `0 0 ${editorTimelineClipWidth(entry)}px`;
      const waveform = document.createElement('canvas');
      waveform.className = 'editor-waveform';
      waveform.width = 160;
      waveform.height = 28;
      drawEditorWaveform(liveEditorPreview.audioBuffers[index], waveform);
      const audioLabel = document.createElement('span');
      audioLabel.textContent = `♫ GIỌNG ${index + 1} · ${entry.audioDuration.toFixed(1)}s`;
      audio.append(waveform, audioLabel);
      audio.title = `Giọng đọc ${segmentLabel(segment)} · ${entry.audioDuration.toFixed(1)} giây; ảnh giữ ${entry.displayDuration.toFixed(1)} giây`;
      audio.addEventListener('click', () => seekLiveEditor(entry.start));
      audioTrack.appendChild(audio);
    });
    const zoomValue = document.getElementById('editor-timeline-zoom-value');
    if (zoomValue) zoomValue.textContent = `${Math.round(editorTimelineZoom() * 100)}%`;
  }

  function reorderLiveEditorScene(from, to) {
    const dragged = liveEditorPreview.segments?.[from];
    const target = liveEditorPreview.segments?.[to];
    const sourceIndex = narrationSegments.indexOf(dragged);
    const targetIndex = narrationSegments.indexOf(target);
    if (!dragged || !target || sourceIndex < 0 || targetIndex < 0) return;
    if (narrationSegments.some((segment) => segment.pending)) {
      showToast('Hãy đợi các tác vụ tạo giọng hoàn tất trước khi sắp xếp timeline.');
      return;
    }
    const [moved] = narrationSegments.splice(sourceIndex, 1);
    narrationSegments.splice(targetIndex, 0, moved);
    narrationSegments.forEach((segment, index) => { segment.index = index; });
    resetLiveEditorPreview();
    invalidateSegmentPreview('Thứ tự phân cảnh đã thay đổi. Đang nạp lại timeline theo thứ tự mới.');
    renderNarrationSegments();
    showToast(`Đã chuyển phân cảnh ${from + 1} đến vị trí ${to + 1}. Ảnh và WAV luôn đi cùng nhau.`, 4500);
    loadLiveEditorPreview().catch((error) => showToast(error.message || 'Không nạp lại được timeline.', 7000));
  }

  function renderEditorMediaStrip(segmentIndex, time, activeMediaIndex) {
    const root = document.getElementById('editor-media-thumbnails');
    if (!root) return;
    const images = liveEditorPreview.mediaImages[segmentIndex] || [];
    if (images.length <= 1) {
      root.hidden = true;
      root.replaceChildren();
      delete root.dataset.signature;
      return;
    }
    root.hidden = false;
    const signature = `${segmentIndex}|${images.map((image) => image.currentSrc || image.src).join('|')}`;
    if (root.dataset.signature !== signature) {
      root.replaceChildren();
      root.dataset.signature = signature;
      images.forEach((image, imageIndex) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'editor-media-thumb';
        button.dataset.mediaIndex = String(imageIndex);
        button.setAttribute('aria-label', `Xem ảnh ${imageIndex + 1} trong ${images.length}`);
        button.title = `Ảnh ${imageIndex + 1}/${images.length} · Bấm để xem ảnh này`;
        const thumb = document.createElement('img');
        thumb.src = image.currentSrc || image.src;
        thumb.alt = `Ảnh ${imageIndex + 1}`;
        thumb.loading = 'eager';
        const label = document.createElement('span');
        label.textContent = `Ảnh ${imageIndex + 1}/${images.length}`;
        button.append(thumb, label);
        button.addEventListener('click', () => {
          const currentEntry = liveEditorPreview.timeline[segmentIndex];
          if (!currentEntry) return;
          const durations = currentEntry.mediaDurations || [];
          const offset = durations.slice(0, imageIndex).reduce((sum, value) => sum + (Number(value) || selectedImageDuration()), 0);
          const target = Math.min(currentEntry.end - 0.001, currentEntry.start + offset + 0.01);
          seekLiveEditor(Math.max(currentEntry.start, target));
        });
        root.appendChild(button);
      });
    }
    [...root.children].forEach((button, index) => {
      const active = index === activeMediaIndex;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }

  function renderLiveEditorFrame(now = performance.now()) {
    if (!liveEditorPreview.ready) return drawLiveEditorPlaceholder();
    const canvas = document.getElementById('editor-preview-canvas');
    const ctx = canvas?.getContext('2d');
    if (!ctx) return;
    const time = Math.max(0, Math.min(liveEditorPreview.totalDuration, liveEditorPreview.currentTime));
    let activeIndex = liveEditorPreview.timeline.findIndex((entry, index) =>
      time < entry.end + (index < liveEditorPreview.timeline.length - 1 ? 0.12 : 0));
    if (activeIndex < 0) activeIndex = liveEditorPreview.timeline.length - 1;
    const entry = liveEditorPreview.timeline[activeIndex];
    const segment = liveEditorPreview.segments[activeIndex];
    const localTime = Math.max(0, time - entry.start);
    const mediaImages = liveEditorPreview.mediaImages[activeIndex] || [];
    const mediaIndex = groupedMediaIndex(entry, mediaImages.length, time);
    renderEditorMediaStrip(activeIndex, time, mediaIndex);
    const image = mediaImages[mediaIndex] || liveEditorPreview.images[activeIndex];
    const audioLocalTime = Math.max(0, Math.min(entry.audioDuration, localTime));
    const activeWord = localTime < entry.audioDuration
      ? karaokeActiveWord(segment.alignment?.words || [], audioLocalTime) : -1;
    ctx.save();
    ctx.scale(canvas.width / 1080, canvas.height / 1920);
    drawSegmentKaraokeFrame(
      ctx, document.getElementById('karaoke-bg-video'), image, segment, activeIndex,
      liveEditorPreview.segments.length, -1, audioLocalTime, entry.audioDuration,
      time, liveEditorPreview.totalDuration, document.getElementById('karaoke-title').value.trim(),
      now, readVideoEditorOptions(),
    );
    ctx.restore();

    const scrub = document.getElementById('editor-timeline-scrub');
    if (scrub && !scrub.matches(':active')) {
      scrub.value = String(liveEditorPreview.totalDuration > 0
        ? Math.round(time / liveEditorPreview.totalDuration * 1000) : 0);
    }
    const timecode = document.getElementById('editor-timecode');
    if (timecode) timecode.textContent = `${editorTimeLabel(time)} / ${editorTimeLabel(liveEditorPreview.totalDuration)}`;
    const active = document.getElementById('editor-active-scene');
    if (active) {
      const mediaCount = liveEditorPreview.mediaImages[activeIndex]?.length || 0;
      const mediaIndex = mediaCount ? groupedMediaIndex(entry, mediaCount, time) + 1 : 1;
      active.textContent = `CỤM ${activeIndex + 1}/${liveEditorPreview.segments.length}${mediaCount ? ` · ẢNH ${mediaIndex}/${mediaCount}` : ''}`;
    }
    document.querySelectorAll('.editor-timeline-clip').forEach((clip, index) => {
      const clipIndex = index % liveEditorPreview.timeline.length;
      clip.classList.toggle('is-current', clipIndex === activeIndex);
    });
    const totalWidth = liveEditorPreview.timeline.reduce(
      (sum, item) => sum + editorTimelineClipWidth(item) + 4, 8,
    );
    const playhead = `${Math.min(totalWidth, time / Math.max(liveEditorPreview.totalDuration, 0.001) * totalWidth)}px`;
    document.getElementById('editor-video-track')?.style.setProperty('--editor-playhead', playhead);
    document.getElementById('editor-audio-track')?.style.setProperty('--editor-playhead', playhead);
  }

  function seekLiveEditor(seconds) {
    stopLiveEditorPlayback({ keepPosition: true });
    liveEditorPreview.currentTime = Math.max(0, Math.min(liveEditorPreview.totalDuration, Number(seconds) || 0));
    renderLiveEditorFrame();
  }

  async function loadLiveEditorPreview() {
    if (liveEditorPreview.loading) return;
    if (!narrationSegments.length) {
      showToast('Chưa có thẻ nào để nạp timeline.');
      return;
    }
    const incomplete = getIncompleteNarrationSegments();
    if (incomplete.length) {
      const detail = describeIncompleteNarrationSegments(incomplete);
      const hint = document.getElementById('editor-preview-hint');
      if (hint) hint.textContent = `Chưa nạp timeline để tránh mất thẻ: ${detail}. Hãy tạo lại WAV cho tất cả phân cảnh.`;
      showToast(`Chưa thể xem trước: còn ${incomplete.length}/${narrationSegments.length} phân cảnh chưa có WAV hợp lệ.`, 9000);
      return;
    }
    const segments = narrationSegments.slice();
    const signature = editorPreviewSignature(segments);
    if (liveEditorPreview.ready && liveEditorPreview.signature === signature) {
      renderLiveEditorFrame();
      return;
    }
    resetLiveEditorPreview();
    updateSegmentExportButton();
    liveEditorPreview.loading = true;
    const button = document.getElementById('editor-load-preview');
    const state = document.getElementById('editor-preview-state');
    const hint = document.getElementById('editor-preview-hint');
    setButtonBusy(button, true, 'Đang nạp media…');
    if (state) state.textContent = 'ĐANG NẠP MEDIA';
    if (hint) hint.textContent = `Đang đọc ${segments.length} ảnh và WAV. File chỉ được tải một lần cho phiên xem trước này.`;
    let context = null;
    try {
      if (false) {
        for (const segment of segments) {
          if (segment.alignment?.words?.length || !segment.spokenText || !segment.jobId) continue;
          try {
            if (segment.ui?.status) segment.ui.status.textContent = `Ảnh ${segment.index + 1}: đang nhận diện từ cho timeline…`;
            segment.alignment = await createWordAlignment(segment.jobId, segment.spokenText, segment.ui?.status);
            segment.status = 'ready';
            renderSegmentWordPreview(segment);
            updateSegmentCardUi(segment);
          } catch (error) {
            segment.alignment = { words: [], warning: error.message };
          }
        }
      }
      const images = await Promise.all(segments.map((segment, index) =>
        loadEditorImage(segment.cardUrl, `thẻ của phân cảnh ${index + 1} trong timeline`)));
      const mediaImages = await Promise.all(segments.map(async (segment) => {
        const urls = Array.isArray(segment.mediaUrls) ? segment.mediaUrls.slice(0, 10) : [];
        if (!urls.length) return [];
        return Promise.all(urls.map((url, mediaIndex) =>
          loadEditorImage(url, `ảnh ${mediaIndex + 1} của ${segmentLabel(segment)}`)));
      }));
      renderImageTimingControls(segments, mediaImages);
      context = new (window.AudioContext || window.webkitAudioContext)();
      await context.resume();
      const buffers = await Promise.all(segments.map(async (segment, index) => {
        const response = await fetch(segment.audioUrl, { cache: 'no-store' });
        if (!response.ok) throw new Error(`Không tải được WAV của ảnh ${index + 1}.`);
        return context.decodeAudioData((await response.arrayBuffer()).slice(0));
      }));
      const timeline = [];
      let cursor = 0;
      buffers.forEach((buffer, index) => {
        const mediaCount = mediaImages[index]?.length || 0;
        const displayDuration = estimateGroupedSceneDuration(buffer.duration, segments[index], mediaCount);
        const entry = { start: cursor, audioDuration: buffer.duration, displayDuration, imageDuration: selectedImageDuration(), mediaDurations: mediaDurationList(segments[index], mediaCount), end: cursor + displayDuration };
        timeline.push(entry);
        cursor = entry.end + (index < buffers.length - 1 ? 0.12 : 0);
      });
      if (!(cursor > 0)) throw new Error('Không tìm thấy thời lượng âm thanh hợp lệ trong các WAV.');
      liveEditorPreview = {
        ready: true, loading: false, signature, images, mediaImages, audioBuffers: buffers, timeline,
        totalDuration: cursor, currentTime: 0, playing: false, audioContext: context, sources: [],
        startAt: 0, raf: 0, segments,
      };
      const play = document.getElementById('editor-play');
      const stop = document.getElementById('editor-stop');
      const scrub = document.getElementById('editor-timeline-scrub');
      if (play) play.disabled = false;
      if (stop) stop.disabled = false;
      if (scrub) scrub.disabled = false;
      if (state) state.textContent = 'TIMELINE SẴN SÀNG';
      const duration = document.getElementById('editor-duration-label');
      if (duration) duration.textContent = editorTimeLabel(cursor);
      renderLiveTimelineTracks();
      renderLiveEditorFrame();
      updateSegmentExportButton();
      const groupedImages = mediaImages.reduce((sum, group) => sum + group.length, 0);
      if (hint) hint.textContent = `${segments.length} cụm bài viết/bình luận đã sẵn sàng · ${groupedImages} ảnh đính kèm sẽ lần lượt hiển thị trong cụm tương ứng. WAV giữ nguyên một lần cho mỗi cụm; thời lượng tự tăng theo số ảnh và lượng chữ.`;
      showToast(`Đã nạp ${segments.length} cụm nội dung; ảnh đính kèm sẽ chạy lần lượt trong từng cụm.`, 5000);
    } catch (error) {
      if (context && context.state !== 'closed') await context.close().catch(() => {});
      liveEditorPreview.loading = false;
      if (state) state.textContent = 'LỖI NẠP TIMELINE';
      if (hint) hint.textContent = error.message || 'Không thể nạp dữ liệu xem trước.';
      showToast(error.message || 'Không thể nạp dữ liệu xem trước.', 8000);
    } finally {
      setButtonBusy(button, false);
      if (!liveEditorPreview.ready) liveEditorPreview.loading = false;
    }
  }

  async function playLiveEditorPreview() {
    if (!liveEditorPreview.ready || !liveEditorPreview.audioContext) {
      showToast('Hãy nạp ảnh và WAV trước khi phát timeline.');
      return;
    }
    if (liveEditorPreview.playing) {
      stopLiveEditorPlayback({ keepPosition: true });
      renderLiveEditorFrame();
      return;
    }
    if (liveEditorPreview.currentTime >= liveEditorPreview.totalDuration) liveEditorPreview.currentTime = 0;
    const context = liveEditorPreview.audioContext;
    await context.resume();
    liveEditorPreview.sources = [];
    liveEditorPreview.startAt = context.currentTime + 0.08 - liveEditorPreview.currentTime;
    liveEditorPreview.audioBuffers.forEach((buffer, index) => {
      const entry = liveEditorPreview.timeline[index];
      if (entry.start + entry.audioDuration <= liveEditorPreview.currentTime) return;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      const offset = Math.max(0, liveEditorPreview.currentTime - entry.start);
      const when = Math.max(context.currentTime + 0.01, liveEditorPreview.startAt + entry.start);
      source.start(when, offset);
      liveEditorPreview.sources.push(source);
    });
    const background = document.getElementById('karaoke-bg-video');
    if (background?.src) {
      try { await background.play(); } catch { /* nền vẫn render được frame hiện tại */ }
    }
    liveEditorPreview.playing = true;
    const play = document.getElementById('editor-play');
    if (play) play.textContent = 'Ⅱ Tạm dừng';
    const tick = () => {
      if (!liveEditorPreview.playing) return;
      liveEditorPreview.currentTime = Math.min(
        liveEditorPreview.totalDuration, context.currentTime - liveEditorPreview.startAt,
      );
      renderLiveEditorFrame();
      if (liveEditorPreview.currentTime >= liveEditorPreview.totalDuration) {
        stopLiveEditorPlayback({ keepPosition: false });
        liveEditorPreview.currentTime = liveEditorPreview.totalDuration;
        renderLiveEditorFrame();
        return;
      }
      liveEditorPreview.raf = requestAnimationFrame(tick);
    };
    tick();
  }

  function updateSegmentExportButton() {
    const button = document.getElementById('segments-export');
    if (!button) return;
    const incomplete = getIncompleteNarrationSegments();
    const readyCount = narrationSegments.length - incomplete.length;
    const allReady = narrationSegments.length > 0 && incomplete.length === 0;
    button.disabled = !allReady || !liveEditorPreview.ready;
    const download = document.getElementById('segments-download');
    if (download) download.disabled = !segmentedPreviewBlob || !allReady;
    const loadPreview = document.getElementById('editor-load-preview');
    if (loadPreview) loadPreview.disabled = !allReady || liveEditorPreview.loading;
    const ready = document.getElementById('video-editor-ready');
    if (ready) ready.textContent = allReady ? `${readyCount} phân cảnh đầy đủ WAV` : `${readyCount}/${narrationSegments.length} WAV · còn thiếu`;
    const count = document.getElementById('segment-count');
    if (count) count.textContent = `${readyCount}/${narrationSegments.length} phân đoạn có WAV`;
    const note = document.getElementById('segments-global-status');
    if (note && !note.dataset.busy) {
      if (incomplete.length) {
        note.textContent = `Chưa thể dựng video để tránh mất thẻ. Cần hoàn tất ${incomplete.length} WAV: ${describeIncompleteNarrationSegments(incomplete)}.`;
      } else if (allReady) {
        note.textContent = `Đã đủ ${readyCount}/${narrationSegments.length} phân cảnh. Hãy nạp timeline xem trước toàn bộ, sau đó mới kết xuất và tải MP4.`;
      } else {
        note.textContent = 'Hãy dựng thẻ bài trước khi tạo giọng đọc.';
      }
    }
  }

  function updateSegmentCardUi(segment) {
    const ui = segment.ui;
    if (!ui) return;
    ui.status.dataset.state = segment.status === 'ready' ? 'ready'
      : segment.status === 'failed' ? 'error' : segment.status;
    const labels = {
      draft: 'Chưa tạo giọng. Mỗi ảnh sẽ nhận một tác vụ TTS riêng.',
      queued: 'Đang gửi tác vụ VieNeu-TTS…',
      running: 'Đang tạo WAV cho ảnh này…',
      aligning: 'Đã có WAV. Đang căn thời gian từng từ…',
      audio_ready: 'Đã có WAV riêng. Sẽ căn Karaoke khi xuất video.',
      ready: `Đã tạo WAV và căn ${segment.alignment?.matched_words || 0}/${segment.alignment?.total_words || 0} từ.`,
      stale: 'Lời thoại đã sửa sau khi có WAV. Hãy tạo lại WAV để thẻ không dùng giọng đọc cũ.',
      failed: segment.error || 'Tạo giọng cho ảnh này thất bại.',
    };
    ui.status.textContent = labels[segment.status] || segment.status;
    ui.generate.disabled = Boolean(segment.pending);
    ui.generate.textContent = segment.jobId && segment.status !== 'stale' ? '↻ Tạo lại WAV riêng' : '♫ Tạo giọng cho ảnh này';
    ui.audio.hidden = !segment.audioUrl;
    if (segment.audioUrl && ui.audio.src !== new URL(segment.audioUrl, window.location.href).href) {
      ui.audio.preload = 'none';
      ui.audio.src = segment.audioUrl;
    }
    ui.download.hidden = !segment.audioUrl;
    if (segment.audioUrl) ui.download.href = `${segment.audioUrl}?download=1`;
    updateSegmentWordPreview(segment);
    updateSegmentExportButton();
  }

  function renderSegmentWordPreview(segment) {
    const ui = segment.ui;
    if (!ui) return;
    ui.preview.replaceChildren();
    if (!segment.alignment?.words?.length) {
      ui.preview.textContent = 'Bản xem trước Karaoke sẽ xuất hiện sau khi căn từ.';
      return;
    }
    segment.alignment.words.forEach((word, index) => {
      const span = document.createElement('span');
      span.className = 'karaoke-word';
      span.dataset.wordIndex = String(index);
      span.textContent = word.text;
      if (!word.matched) span.dataset.estimated = 'true';
      ui.preview.appendChild(span);
      if (index < segment.alignment.words.length - 1) ui.preview.appendChild(document.createTextNode(' '));
    });
    updateSegmentWordPreview(segment);
  }

  function updateSegmentWordPreview(segment) {
    const ui = segment.ui;
    if (!ui || !segment.alignment?.words?.length) return;
    const now = Number(ui.audio.currentTime || 0);
    const active = karaokeActiveWord(segment.alignment.words, now);
    ui.preview.querySelectorAll('.karaoke-word').forEach((node) => {
      const index = Number(node.dataset.wordIndex);
      node.classList.toggle('is-active', index === active);
      node.classList.toggle('is-spoken', index < active);
    });
  }

  function renderNarrationSegments() {
    const studio = document.getElementById('segment-studio');
    const list = document.getElementById('segment-list');
    if (!studio || !list) return;
    list.replaceChildren();
    if (!narrationSegments.length) {
      studio.hidden = true;
      updateSegmentExportButton();
      return;
    }
    studio.hidden = false;
    narrationSegments.forEach((segment) => {
      const card = document.createElement('article');
      card.className = 'segment-card';
      card.dataset.segmentCard = String(segment.index);

      const head = document.createElement('div');
      head.className = 'segment-card-head';
      const title = document.createElement('strong');
      title.textContent = `ẢNH ${segment.index + 1} · ${segmentLabel(segment)}`;
      const sub = document.createElement('span');
      sub.textContent = segment.imageText ? 'Đã thêm chữ nhận diện trong ảnh' : '1 ảnh = 1 WAV';
      if (segment.ocrStatus === 'unavailable') sub.title = 'OCR chưa sẵn sàng; cài rapidocr và tải model để đọc chữ trong ảnh.';
      head.append(title, sub);
      card.appendChild(head);

      if (segment.cardUrl) {
        const thumb = document.createElement('img');
        thumb.className = 'segment-card-thumb';
        thumb.src = segment.cardUrl;
        thumb.alt = `Ảnh phân đoạn ${segment.index + 1}`;
        thumb.loading = 'lazy';
        card.appendChild(thumb);
      }

      const label = document.createElement('label');
      label.className = 'segment-script-label';
      label.textContent = 'LỜI THOẠI RIÊNG CHO ẢNH NÀY';
      const editor = document.createElement('textarea');
      editor.className = 'segment-script';
      editor.maxLength = 3000;
      editor.value = segment.text;
      editor.placeholder = 'Nhập lời đọc cho riêng ảnh này…';
      label.htmlFor = `segment-script-${segment.index}`;
      editor.id = `segment-script-${segment.index}`;
      editor.addEventListener('input', () => {
        invalidateSegmentPreview('Lời thoại phân cảnh đã thay đổi. Hãy tạo WAV mới hoặc xem trước lại video.');
        segment.text = editor.value;
        if (segment.jobId && segment.inputText !== segment.text.trim()) {
          segment.status = 'stale';
          segment.alignment = null;
          renderSegmentWordPreview(segment);
        } else if (!segment.jobId) {
          segment.status = 'draft';
          renderSegmentWordPreview(segment);
        }
        updateSegmentCardUi(segment);
      });
      card.append(label, editor);

      const actions = document.createElement('div');
      actions.className = 'segment-actions';
      const generate = document.createElement('button');
      generate.type = 'button';
      generate.className = 'secondary-button segment-generate';
      generate.addEventListener('click', () => generateSegmentSpeech(segment));
      const download = document.createElement('a');
      download.className = 'segment-download';
      download.textContent = 'Tải WAV của ảnh này';
      download.hidden = true;
      actions.append(generate, download);
      const status = document.createElement('p');
      status.className = 'segment-status';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      actions.appendChild(status);
      card.appendChild(actions);

      const audio = document.createElement('audio');
      audio.className = 'segment-audio';
      audio.controls = true;
      // Do not let six hidden/visible audio players each fetch WAV metadata;
      // the timeline loader fetches and decodes each WAV once on demand.
      audio.preload = 'none';
      audio.hidden = true;
      audio.addEventListener('timeupdate', () => updateSegmentWordPreview(segment));
      audio.addEventListener('seeked', () => updateSegmentWordPreview(segment));
      card.appendChild(audio);

      const preview = document.createElement('p');
      preview.className = 'segment-karaoke-preview';
      preview.textContent = 'Bản xem trước Karaoke sẽ xuất hiện sau khi căn từ.';
      card.appendChild(preview);

      segment.ui = { card, editor, generate, download, status, audio, preview };
      list.appendChild(card);
      updateSegmentCardUi(segment);
    });
    updateSegmentExportButton();
  }

  async function submitSegmentSpeech(segment) {
    if (!segment || segment.pending) return false;
    resetLiveEditorPreview();
    invalidateSegmentPreview('Đang tạo lại WAV cho phân cảnh. Bản xem trước cũ đã được hủy.');
    const cleanText = String(segment.text || '').trim();
    if (!cleanText) {
      segment.status = 'failed';
      segment.error = 'Ảnh này chưa có lời thoại. Hãy nhập nội dung rồi tạo giọng.';
      updateSegmentCardUi(segment);
      return false;
    }
    if (cleanText.length > 3000) {
      segment.status = 'failed';
      segment.error = 'Lời thoại của mỗi ảnh tối đa 3.000 ký tự.';
      updateSegmentCardUi(segment);
      return false;
    }

    segment.pending = true;
    segment.status = 'queued';
    segment.error = null;
    segment.alignment = null;
    segment.jobId = null;
    segment.audioUrl = null;
    updateSegmentCardUi(segment);
    const voice = document.getElementById('tts-voice').value || 'Hải Đăng';
    try {
      const response = await fetch('/api/tts/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: cleanText, voice, provider: document.getElementById('tts-provider')?.value || 'cloud' }),
      });
      const created = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(created.error?.message || 'Backend không nhận tác vụ TTS của ảnh này.');
      segment.jobId = created.job_id;
      segment.inputText = cleanText;
      segment.spokenText = created.spoken_text || cleanText;
      segment.normalizeWarning = created.normalize_warning || null;
      segment.status = 'running';
      updateSegmentCardUi(segment);
      segment.ui.status.textContent = `Đã tạo job TTS riêng: ${segment.jobId}. Đang tổng hợp WAV…`;
      return true;
    } catch (error) {
      segment.pending = false;
      segment.status = 'failed';
      segment.error = error.message || 'Không gửi được tác vụ TTS cho ảnh này.';
      updateSegmentCardUi(segment);
      return false;
    }
  }

  async function completeSegmentSpeech(segment) {
    try {
      const job = await pollTTSJob(segment.jobId, segment.ui.status);
      segment.audioUrl = `/api/tts/jobs/${encodeURIComponent(segment.jobId)}/audio`;
      segment.status = 'audio_ready';
      if (false) {
        segment.status = 'aligning';
        updateSegmentCardUi(segment);
        segment.alignment = await createWordAlignment(segment.jobId, segment.spokenText, segment.ui.status);
        segment.status = 'ready';
        renderSegmentWordPreview(segment);
      }
      segment.error = null;
      updateSegmentCardUi(segment);
      segment.ui.status.textContent = `Đã tạo WAV riêng (${(job.audio_bytes / 1024).toFixed(0)} KB). ${segment.normalizeWarning || ''} ${segment.alignment?.warning || ''}`.trim();
      return true;
    } catch (error) {
      segment.status = segment.audioUrl ? 'audio_ready' : 'failed';
      segment.error = error.message || 'Không tạo được giọng cho ảnh này.';
      updateSegmentCardUi(segment);
      segment.ui.status.textContent = segment.audioUrl
        ? `Đã có WAV nhưng bước căn thời gian lỗi: ${segment.error}`
        : segment.error;
      return false;
    } finally {
      segment.pending = false;
      updateSegmentCardUi(segment);
    }
  }

  async function generateSegmentSpeech(segment) {
    const submitted = await submitSegmentSpeech(segment);
    if (!submitted) return false;
    return completeSegmentSpeech(segment);
  }

  async function generateAllSegmentSpeech() {
    const button = document.getElementById('segments-generate-all');
    if (!narrationSegments.length) {
      showToast('Hãy dựng thẻ ảnh trước khi tạo giọng theo từng ảnh.');
      return;
    }
    if (narrationSegments.some((segment) => segment.pending)) {
      showToast('Đang có ảnh tạo giọng. Hãy đợi các tác vụ hiện tại hoàn tất trước khi gửi lô mới.');
      return;
    }
    button.disabled = true;
    const status = document.getElementById('segments-global-status');
    try {
      const batchPanel = document.getElementById('segments-batch-progress');
      const batchMessage = document.getElementById('segments-batch-message');
      const batchCount = document.getElementById('segments-batch-count');
      const batchBar = document.getElementById('segments-batch-bar');
      const updateBatch = (completedCount, totalCount, message) => {
        const percent = totalCount ? Math.round(completedCount / totalCount * 100) : 0;
        batchPanel.hidden = false;
        batchMessage.textContent = message;
        batchCount.textContent = `${percent}%`;
        batchBar.style.width = `${percent}%`;
      };
      status.textContent = `Đang gửi ${narrationSegments.length} tác vụ TTS độc lập…`;
      updateBatch(0, narrationSegments.length, 'Đang gửi tác vụ tạo giọng cho từng ảnh…');
      // Tạo một backend job cho mỗi ảnh. CUDA có thể xử lý đồng thời theo max_streams;
      // ONNX CPU vẫn được worker tự giới hạn ở một lượt để tránh quá tải.
      let submittedCount = 0;
      const submitted = await Promise.all(narrationSegments.map(async (segment) => {
        const result = await submitSegmentSpeech(segment);
        submittedCount += 1;
        updateBatch(submittedCount, narrationSegments.length, `Đã gửi ${submittedCount}/${narrationSegments.length} tác vụ tạo giọng.`);
        return result;
      }));
      const activeSegments = narrationSegments.filter((segment, index) => submitted[index] && segment.jobId);
      status.textContent = `Đã gửi ${activeSegments.length}/${narrationSegments.length} job riêng. Đang theo dõi kết quả…`;
      let finishedCount = 0;
      const completed = await Promise.all(activeSegments.map(async (segment) => {
        const result = await completeSegmentSpeech(segment);
        finishedCount += 1;
        updateBatch(finishedCount, activeSegments.length, `Đã hoàn tất ${finishedCount}/${activeSegments.length} WAV riêng.`);
        return result;
      }));
      const success = completed.filter(Boolean).length;
      const failed = narrationSegments.length - success;
      updateBatch(activeSegments.length, activeSegments.length, `Kết thúc: ${success} WAV thành công, ${failed} ảnh cần kiểm tra.`);
      status.textContent = `Hoàn tất ${success}/${narrationSegments.length} tác vụ riêng.${failed ? ` Có ${failed} ảnh chưa sẵn sàng, hãy kiểm tra trạng thái từng ảnh.` : ' Có thể xuất video theo phân đoạn.'}`;
      showToast(`Đã xử lý ${success} tác vụ giọng đọc riêng${failed ? `, ${failed} ảnh cần kiểm tra` : ''}.`, 7000);
    } finally {
      button.disabled = false;
      updateSegmentExportButton();
    }
  }

  // Small Canvas helpers shared by the single-script and per-image Karaoke exporters.
  function roundRect(ctx, x, y, width, height, radius = 16) {
    const r = Math.max(0, Math.min(Number(radius) || 0, width / 2, height / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + width - r, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + r);
    ctx.lineTo(x + width, y + height - r);
    ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
    ctx.lineTo(x + r, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function wrapText(ctx, value, maxWidth, maxLines = 3) {
    const words = String(value || '').trim().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const lines = [];
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(candidate).width > maxWidth) {
        lines.push(line);
        line = word;
        if (lines.length >= maxLines) break;
      } else {
        line = candidate;
      }
    }
    if (line && lines.length < maxLines) lines.push(line);
    if (lines.length === maxLines) {
      const consumed = lines.join(' ').split(/\s+/).length;
      if (consumed < words.length) {
        let last = lines[lines.length - 1];
        while (last && ctx.measureText(`${last}…`).width > maxWidth) {
          last = last.slice(0, last.lastIndexOf(' '));
        }
        lines[lines.length - 1] = `${last || lines[lines.length - 1].slice(0, 24)}…`;
      }
    }
    return lines;
  }

  function drawKaraokeBackground(ctx, bgVideo, width, height, now) {
    if (bgVideo && bgVideo.readyState >= 2 && bgVideo.videoWidth > 0 && bgVideo.videoHeight > 0) {
      const scale = Math.max(width / bgVideo.videoWidth, height / bgVideo.videoHeight);
      const drawW = bgVideo.videoWidth * scale;
      const drawH = bgVideo.videoHeight * scale;
      ctx.drawImage(bgVideo, (width - drawW) / 2, (height - drawH) / 2, drawW, drawH);
      ctx.fillStyle = 'rgba(5, 12, 20, .50)';
      ctx.fillRect(0, 0, width, height);
      return;
    }
    const phase = (Number(now) || 0) / 5000;
    const gradient = ctx.createLinearGradient(
      width * (0.15 + 0.12 * Math.sin(phase)), 0,
      width * (0.85 + 0.10 * Math.cos(phase * 0.8)), height,
    );
    gradient.addColorStop(0, '#102b31');
    gradient.addColorStop(0.52, '#12202d');
    gradient.addColorStop(1, '#241d38');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);
    const glow = ctx.createRadialGradient(
      width * (0.25 + 0.08 * Math.sin(phase)), height * 0.28, 20,
      width * (0.25 + 0.08 * Math.sin(phase)), height * 0.28, width * 0.78,
    );
    glow.addColorStop(0, 'rgba(170, 255, 102, .19)');
    glow.addColorStop(1, 'rgba(170, 255, 102, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, height);
  }

  function karaokeActiveWord(words, now) {
    if (!Array.isArray(words) || !words.length) return -1;
    const time = Math.max(0, Number(now) || 0);
    const active = words.findIndex((word) => time >= Number(word.start || 0) && time <= Number(word.end || 0));
    if (active >= 0) return active;
    const next = words.findIndex((word) => Number(word.start || 0) > time);
    if (next >= 0) return next;
    return words.length - 1;
  }

  function drawKaraokeCaption(ctx, words, activeWord, width, height, editorOptions = {}) {
    if (!Array.isArray(words) || !words.length) return;
    const maxWidth = width - 144;
    let fontSize = Number(editorOptions.captionSize) || 54;
    let lineHeight = Math.round(fontSize * 1.4);
    let lines = [];
    const makeLines = () => {
      ctx.font = `800 ${fontSize}px Arial, sans-serif`;
      const output = [];
      let current = [];
      let currentWidth = 0;
      words.forEach((word, index) => {
        const label = String(word.text || '');
        const itemWidth = ctx.measureText(label).width;
        const spaceWidth = current.length ? ctx.measureText(' ').width : 0;
        if (current.length && currentWidth + spaceWidth + itemWidth > maxWidth) {
          output.push(current);
          current = [];
          currentWidth = 0;
        }
        current.push({ label, index, width: itemWidth });
        currentWidth += (current.length > 1 ? spaceWidth : 0) + itemWidth;
      });
      if (current.length) output.push(current);
      return output;
    };
    lines = makeLines();
    if (lines.length > 4) {
      fontSize = 42;
      lineHeight = 60;
      lines = makeLines();
    }
    lines = lines.slice(-5);
    const blockHeight = lines.length * lineHeight + 58;
    const bottomOffset = Number(editorOptions.captionY) || 220;
    const boxY = height - blockHeight - bottomOffset;
    const panelOpacity = Math.max(0, Math.min(100, Number(editorOptions.captionOpacity ?? 78))) / 100;
    ctx.save();
    ctx.fillStyle = `rgba(3, 9, 15, ${panelOpacity.toFixed(2)})`;
    roundRect(ctx, 48, boxY, width - 96, blockHeight, 28);
    ctx.fill();
    lines.forEach((line, lineIndex) => {
      const lineWidth = line.reduce((sum, item) => sum + item.width, 0)
        + Math.max(0, line.length - 1) * ctx.measureText(' ').width;
      let x = (width - lineWidth) / 2;
      const y = boxY + 48 + lineIndex * lineHeight;
      line.forEach((item) => {
        if (item.index === activeWord) ctx.fillStyle = '#d9ff77';
        else if (item.index < activeWord) ctx.fillStyle = '#ffffff';
        else ctx.fillStyle = 'rgba(235, 243, 248, .72)';
        ctx.shadowColor = item.index === activeWord ? 'rgba(217,255,119,.35)' : 'transparent';
        ctx.shadowBlur = item.index === activeWord ? 14 : 0;
        ctx.fillText(item.label, x, y);
        x += item.width + ctx.measureText(' ').width;
      });
    });
    ctx.restore();
  }

  function waitForMediaMetadata(video, timeoutMs = 15000) {
    if (video.readyState >= 1 && video.videoWidth > 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer = null;
      const cleanup = () => {
        if (timer) window.clearTimeout(timer);
        video.removeEventListener('loadedmetadata', onReady);
        video.removeEventListener('error', onError);
      };
      const onReady = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error('Không đọc được metadata của video nền.')); };
      video.addEventListener('loadedmetadata', onReady, { once: true });
      video.addEventListener('error', onError, { once: true });
      timer = window.setTimeout(() => {
        cleanup();
        reject(new Error('Hết thời gian chờ video nền. Hãy thử MP4 H.264 hoặc bỏ chọn video nền.'));
      }, timeoutMs);
    });
  }

  function drawSegmentKaraokeFrame(ctx, bgVideo, image, segment, segmentIndex, totalSegments,
                                   activeWord, localTime, segmentDuration, totalElapsed, totalDuration,
                                   title, now, editorOptions = {}) {
    const width = 1080;
    const height = 1920;
    drawKaraokeBackground(ctx, bgVideo, width, height, now);
    if (editorOptions.brandText) {
      ctx.fillStyle = '#d9ff77';
      ctx.font = '800 29px Arial, sans-serif';
      ctx.fillText(editorOptions.brandText, 72, 91, 936);
    }
    let sceneLabel = '';
    if (editorOptions.showSceneLabel !== false) {
      const typeLabel = segment.kind === 'post' ? 'Bài viết gốc' : (segment.kind === 'comment' ? 'Bình luận' : (segment.displayLabel || 'Phân cảnh'));
      const template = editorOptions.sceneLabelTemplate || '{type} {current}/{total}';
      sceneLabel = template
        .replace(/\{type\}/gi, typeLabel)
        .replace(/\{current\}/gi, String(segmentIndex + 1))
        .replace(/\{total\}/gi, String(totalSegments))
        .replace(/\{author\}/gi, String(segment.author || ''));
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 27px Arial, sans-serif';
      ctx.fillText(sceneLabel, 72, editorOptions.brandText ? 140 : 91, 936);
    }
    if (title) {
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 40px Arial, sans-serif';
      wrapText(ctx, title, 900, 2).forEach((line, index) => ctx.fillText(line, 72, 160 + index * 49));
    }
    const editorScale = Math.max(50, Math.min(120, Number(editorOptions.cardScale) || 100)) / 100;
    const maxW = 930 * editorScale;
    const maxH = 1080 * editorScale;
    const scale = Math.min(maxW / image.naturalWidth, maxH / image.naturalHeight);
    const drawW = image.naturalWidth * scale;
    const drawH = image.naturalHeight * scale;
    const x = (width - drawW) / 2 + (Number(editorOptions.cardX) || 0);
    const y = 215 + (1080 - drawH) / 2 + (Number(editorOptions.cardY) || 0);
    // Draw the source card directly: no white mat, outline, drop shadow, or extra frame.
    // Keep only a clean crop radius when configured by the user.
    const cardRadius = Math.max(0, Math.min(64, Number(editorOptions.cardRadius) || 0));
    ctx.save();
    if (cardRadius > 0) {
      roundRect(ctx, x, y, drawW, drawH, cardRadius);
      ctx.clip();
    }
    ctx.drawImage(image, x, y, drawW, drawH);
    ctx.restore();

    // Subtitle/Karaoke caption overlay has been removed by user request.

    // Playback progress and scene time remain in the editor timeline UI,
    // not burned into the exported video frame.
  }

  function refreshKaraokeFileControls(message = '') {
    const valid = karaokeFileScenes.filter((scene) => scene.imageFile && scene.audioFile);
    const incomplete = karaokeFileScenes.length - valid.length;
    const count = document.getElementById('karaoke-file-count');
    const button = document.getElementById('karaoke-export-files');
    const status = document.getElementById('karaoke-files-status');
    if (count) count.textContent = `${valid.length}/${karaokeFileScenes.length} cặp hợp lệ`;
    if (button) button.disabled = !valid.length || karaokeFileExporting;
    const addButton = document.getElementById('karaoke-add-scene');
    if (addButton) addButton.disabled = karaokeFileExporting;
    document.querySelectorAll('#karaoke-file-scenes input[type="file"], #karaoke-file-scenes .karaoke-remove-scene').forEach((control) => {
      control.disabled = karaokeFileExporting;
    });
    if (status && message) status.textContent = message;
    else if (status && !karaokeFileExporting) {
      status.textContent = valid.length
        ? `Đã có ${valid.length} cặp ảnh/giọng đọc sẵn sàng.${incomplete ? ` ${incomplete} hàng còn thiếu file và sẽ được bỏ qua.` : ''}`
        : 'Chọn ít nhất một cặp ảnh và file giọng đọc để bật xuất video.';
    }
  }

  function addKaraokeFileScene() {
    const list = document.getElementById('karaoke-file-scenes');
    if (!list) return;
    const scene = {
      id: ++karaokeFileSceneSequence,
      imageFile: null,
      audioFile: null,
      imageUrl: null,
      audioUrl: null,
      element: null,
      imagePreview: null,
      audioPreview: null,
    };
    const card = document.createElement('article');
    card.className = 'karaoke-file-scene';
    const head = document.createElement('div');
    head.className = 'karaoke-file-scene-head';
    const title = document.createElement('strong');
    title.textContent = `PHÂN CẢNH ${scene.id}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'text-button karaoke-remove-scene';
    remove.textContent = 'Xóa phân cảnh';
    remove.setAttribute('aria-label', `Xóa phân cảnh ${scene.id}`);
    head.append(title, remove);

    const fields = document.createElement('div');
    fields.className = 'karaoke-file-fields';
    const imageWrap = document.createElement('label');
    imageWrap.className = 'karaoke-file-field';
    const imageLabel = document.createElement('span');
    imageLabel.className = 'field-label';
    imageLabel.textContent = 'ẢNH HIỂN THỊ';
    const imageInput = document.createElement('input');
    imageInput.type = 'file';
    imageInput.accept = 'image/png,image/jpeg,image/webp,image/avif,.png,.jpg,.jpeg,.webp,.avif';
    imageInput.setAttribute('aria-label', `Chọn ảnh cho phân cảnh ${scene.id}`);
    const imageName = document.createElement('small');
    imageName.className = 'karaoke-file-name';
    imageName.textContent = 'Chưa chọn ảnh';
    const imagePreview = document.createElement('img');
    imagePreview.className = 'karaoke-file-image-preview';
    imagePreview.alt = `Xem trước ảnh phân cảnh ${scene.id}`;
    imagePreview.hidden = true;
    imageWrap.append(imageLabel, imageInput, imageName, imagePreview);

    const audioWrap = document.createElement('label');
    audioWrap.className = 'karaoke-file-field';
    const audioLabel = document.createElement('span');
    audioLabel.className = 'field-label';
    audioLabel.textContent = 'FILE GIỌNG ĐỌC';
    const audioInput = document.createElement('input');
    audioInput.type = 'file';
    audioInput.accept = 'audio/wav,audio/mpeg,audio/mp4,audio/aac,audio/ogg,audio/flac,audio/webm,.wav,.mp3,.m4a,.aac,.ogg,.flac,.webm';
    audioInput.setAttribute('aria-label', `Chọn file giọng đọc cho phân cảnh ${scene.id}`);
    const audioName = document.createElement('small');
    audioName.className = 'karaoke-file-name';
    audioName.textContent = 'Chưa chọn file giọng đọc';
    const audioPreview = document.createElement('audio');
    audioPreview.className = 'karaoke-file-audio-preview';
    audioPreview.controls = true;
    audioPreview.preload = 'metadata';
    audioPreview.hidden = true;
    audioWrap.append(audioLabel, audioInput, audioName, audioPreview);
    fields.append(imageWrap, audioWrap);
    card.append(head, fields);
    scene.element = card;
    scene.imagePreview = imagePreview;
    scene.audioPreview = audioPreview;

    imageInput.addEventListener('change', () => {
      scene.imageFile = imageInput.files?.[0] || null;
      if (scene.imageUrl) URL.revokeObjectURL(scene.imageUrl);
      scene.imageUrl = scene.imageFile ? URL.createObjectURL(scene.imageFile) : null;
      imageName.textContent = scene.imageFile
        ? `${scene.imageFile.name} · ${(scene.imageFile.size / (1024 * 1024)).toFixed(1)} MB`
        : 'Chưa chọn ảnh';
      imagePreview.hidden = !scene.imageUrl;
      if (scene.imageUrl) imagePreview.src = scene.imageUrl;
      else imagePreview.removeAttribute('src');
      refreshKaraokeFileControls();
    });
    audioInput.addEventListener('change', () => {
      scene.audioFile = audioInput.files?.[0] || null;
      if (scene.audioUrl) URL.revokeObjectURL(scene.audioUrl);
      scene.audioUrl = scene.audioFile ? URL.createObjectURL(scene.audioFile) : null;
      audioName.textContent = scene.audioFile
        ? `${scene.audioFile.name} · ${(scene.audioFile.size / (1024 * 1024)).toFixed(1)} MB`
        : 'Chưa chọn file giọng đọc';
      audioPreview.hidden = !scene.audioUrl;
      if (scene.audioUrl) audioPreview.src = scene.audioUrl;
      else audioPreview.removeAttribute('src');
      refreshKaraokeFileControls();
    });
    remove.addEventListener('click', () => {
      if (scene.imageUrl) URL.revokeObjectURL(scene.imageUrl);
      if (scene.audioUrl) URL.revokeObjectURL(scene.audioUrl);
      karaokeFileScenes = karaokeFileScenes.filter((item) => item !== scene);
      card.remove();
      if (!karaokeFileScenes.length) addKaraokeFileScene();
      refreshKaraokeFileControls();
    });
    karaokeFileScenes.push(scene);
    list.appendChild(card);
    refreshKaraokeFileControls();
  }

  async function createUploadedWordAlignment(audioFile, statusTarget) {
    const form = new FormData();
    form.append('audio', audioFile, audioFile.name);
    const response = await fetch('/api/tts/alignment-uploads', { method: 'POST', body: form });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error?.message || 'Không gửi được file giọng đọc tới Whisper.');
    return pollAlignment(payload.alignment_id, statusTarget);
  }

  function loadImageFromFile(file, label) {
    const url = URL.createObjectURL(file);
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve({ image, url });
      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error(`Không mở được ảnh ${label}. Hãy dùng PNG, JPG hoặc WEBP.`));
      };
      image.src = url;
    });
  }

  async function exportKaraokeFromFiles() {
    const button = document.getElementById('karaoke-export-files');
    const status = document.getElementById('karaoke-files-status');
    const candidates = karaokeFileScenes.filter((scene) => scene.imageFile && scene.audioFile).map((scene) => ({ imageFile: scene.imageFile, audioFile: scene.audioFile }));
    const skippedCount = karaokeFileScenes.length - candidates.length;
    if (!candidates.length) {
      refreshKaraokeFileControls('Cần ít nhất một cặp gồm ảnh và file giọng đọc.');
      return;
    }
    if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream || !(window.AudioContext || window.webkitAudioContext)) {
      refreshKaraokeFileControls('Hãy dùng Chrome hoặc Edge mới nhất để xuất video MP4 có âm thanh.');
      return;
    }

    karaokeFileExporting = true;
    refreshKaraokeFileControls(`Đang chuẩn bị ${candidates.length} phân cảnh…`);
    const oldButtonText = button.textContent;
    button.disabled = true;
    button.textContent = 'Đang chuẩn bị…';
    const bgVideo = document.getElementById('karaoke-bg-video');
    const bgWasPlaying = !bgVideo.paused;
    const title = document.getElementById('karaoke-title').value.trim();
    const editorOptions = readVideoEditorOptions();
    const shouldTranscribe = false;
    let audioContext = null;
    let destination = null;
    let canvasStream = null;
    let combinedStream = null;
    let recorder = null;
    let animationFrame = 0;
    const sources = [];
    const loadedImages = [];
    const warnings = [];
    let finalStatusMessage = '';
    try {
      audioContext = new (window.AudioContext || window.webkitAudioContext)();
      await audioContext.resume();
      const scenes = [];
      for (let index = 0; index < candidates.length; index += 1) {
        const input = candidates[index];
        status.textContent = `Đang đọc ảnh và âm thanh ${index + 1}/${candidates.length}…`;
        const imageResult = await loadImageFromFile(input.imageFile, input.imageFile.name);
        loadedImages.push(imageResult.url);
        const audioBytes = await input.audioFile.arrayBuffer();
        let audioBuffer;
        try {
          audioBuffer = await audioContext.decodeAudioData(audioBytes.slice(0));
        } catch {
          throw new Error(`Không giải mã được file giọng đọc “${input.audioFile.name}”. Hãy đổi sang WAV hoặc MP3 chuẩn.`);
        }
        if (!audioBuffer.duration || !Number.isFinite(audioBuffer.duration)) {
          throw new Error(`File giọng đọc “${input.audioFile.name}” không có thời lượng hợp lệ.`);
        }
        let alignment = { words: [], warning: null };
        if (shouldTranscribe) {
          status.textContent = `Whisper đang nhận diện lời nói ${index + 1}/${candidates.length}: ${input.audioFile.name}`;
          try {
            const result = await createUploadedWordAlignment(input.audioFile, status);
            alignment = result.result || alignment;
            if (alignment.warning) warnings.push(`Phân cảnh ${index + 1}: ${alignment.warning}`);
          } catch (error) {
            warnings.push(`Phân cảnh ${index + 1}: không nhận diện được chữ Karaoke (${error.message}).`);
          }
        }
        scenes.push({
          image: imageResult.image,
          audioBuffer,
          alignment,
          displayLabel: `PHÂN CẢNH ${index + 1}`,
          audioFileName: input.audioFile.name,
        });
      }

      const fileInput = document.getElementById('karaoke-bg');
      if (fileInput.files?.[0]) {
        if (!karaokeBackgroundUrl) karaokeBackgroundUrl = URL.createObjectURL(fileInput.files[0]);
        if (bgVideo.src !== karaokeBackgroundUrl) {
          bgVideo.src = karaokeBackgroundUrl;
          bgVideo.load();
        }
        try {
          await waitForMediaMetadata(bgVideo);
          await bgVideo.play();
        } catch {
          warnings.push('Không phát được video nền đã chọn; đã chuyển sang nền mặc định.');
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = 1080;
      canvas.height = 1920;
      const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
      if (!ctx) throw new Error('Không khởi tạo được canvas kết xuất video.');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      const outputFrameRate = [30, 60].includes(Number(editorOptions.frameRate)) ? Number(editorOptions.frameRate) : 30;
      canvasStream = canvas.captureStream(outputFrameRate);
      destination = audioContext.createMediaStreamDestination();
      combinedStream = new MediaStream([
        ...canvasStream.getVideoTracks(),
        ...destination.stream.getAudioTracks(),
      ]);
      const mime = [
        'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm',
      ].find((type) => MediaRecorder.isTypeSupported(type));
      if (!mime) throw new Error('Chrome/Edge hiện tại không có bộ mã hóa WebM phù hợp.');

      const timeline = [];
      let cursor = 0;
      const interSceneHold = 0.12;
      scenes.forEach((scene, index) => {
        const entry = { start: cursor, audioDuration: scene.audioBuffer.duration, end: cursor + scene.audioBuffer.duration };
        timeline.push(entry);
        const source = audioContext.createBufferSource();
        source.buffer = scene.audioBuffer;
        source.connect(destination);
        sources.push(source);
        cursor = entry.end + (index < scenes.length - 1 ? interSceneHold : 0);
      });
      const totalDuration = cursor;
      if (!(totalDuration > 0)) throw new Error('Các file giọng đọc không có thời lượng hợp lệ.');
      const chunks = [];
      recorder = new MediaRecorder(combinedStream, {
        mimeType: mime,
        videoBitsPerSecond: outputFrameRate >= 60
          ? (editorOptions.quality === 'high' ? 14000000 : 10000000)
          : (editorOptions.quality === 'high' ? 9000000 : 6500000),
        audioBitsPerSecond: 192000,
      });
      recorder.ondataavailable = (event) => { if (event.data?.size) chunks.push(event.data); };
      const stopped = new Promise((resolve, reject) => {
        recorder.onstop = resolve;
        recorder.onerror = () => reject(new Error('Lỗi khi ghép các file giọng đọc và ảnh thành video.'));
      });
      recorder.start(1000);
      if (recorder.state !== 'recording') {
        throw new Error('MediaRecorder chưa bắt đầu ghi. Đã dừng để tránh MP4 lệch tiếng.');
      }
      const startAt = audioContext.currentTime;
      sources.forEach((source, index) => source.start(startAt + timeline[index].start));
      button.textContent = 'Đang kết xuất video…';
      status.textContent = `Đang kết xuất ${scenes.length} ảnh và ${scenes.length} file giọng đọc…`;

      let lastFrameAt = -Infinity;
      const frameIntervalMs = 1000 / outputFrameRate;
      const drawFrame = (now) => {
        const elapsed = Math.max(0, audioContext.currentTime - startAt);
        if (now - lastFrameAt < frameIntervalMs - 1) {
          if (elapsed < totalDuration) animationFrame = requestAnimationFrame(drawFrame);
          return;
        }
        lastFrameAt = now;
        let activeIndex = timeline.findIndex((entry) => elapsed < entry.end + interSceneHold);
        if (activeIndex < 0) activeIndex = timeline.length - 1;
        const entry = timeline[activeIndex];
        const scene = scenes[activeIndex];
        const localTime = Math.max(0, Math.min(entry.audioDuration, elapsed - entry.start));
        const activeWord = karaokeActiveWord(scene.alignment?.words || [], localTime);
        drawSegmentKaraokeFrame(
          ctx, bgVideo, scene.image, scene, activeIndex, scenes.length,
          -1, localTime, entry.audioDuration, elapsed, totalDuration, title, now, editorOptions,
        );
        const percent = Math.min(100, Math.floor((elapsed / totalDuration) * 100));
        if (status) status.textContent = `Đang kết xuất video: ${percent}% · ${localTime.toFixed(1)}s / ${entry.audioDuration.toFixed(1)}s ở phân cảnh ${activeIndex + 1}/${scenes.length}.`;
        if (elapsed < totalDuration + 0.2) animationFrame = requestAnimationFrame(drawFrame);
      };
      drawFrame(performance.now());
      await new Promise((resolve) => {
        const checkFinished = () => {
          if (audioContext.currentTime >= startAt + totalDuration) {
            if (animationFrame) cancelAnimationFrame(animationFrame);
            if (recorder && recorder.state !== 'inactive') recorder.stop();
            resolve();
            return;
          }
          window.setTimeout(checkFinished, 10);
        };
        checkFinished();
      });
      await stopped;
      const blob = new Blob(chunks, { type: mime });
      if (!blob.size) throw new Error('Video xuất ra rỗng. Hãy thử lại bằng Chrome/Edge mới nhất.');
      status.textContent = 'Đang chuyển video sang MP4 H.264/AAC…';
      const mp4 = await convertWebMToMp4(blob, 'karaoke-tu-chon', outputFrameRate, totalDuration);
      downloadBlob(mp4, `karaoke-tu-chon-${Date.now()}.mp4`);
      const recognized = scenes.filter((scene) => scene.alignment?.words?.length).length;
      const summary = `Hoàn tất: ${scenes.length} ảnh + ${scenes.length} file giọng đọc · ${totalDuration.toFixed(1)} giây · ${(blob.size / (1024 * 1024)).toFixed(1)} MB. Có chữ Karaoke ở ${recognized}/${scenes.length} phân cảnh.${skippedCount ? ` Đã bỏ qua ${skippedCount} hàng thiếu ảnh hoặc âm thanh.` : ''}`;
      finalStatusMessage = warnings.length ? `${summary} ${warnings.join(' ')}` : summary;
      status.textContent = finalStatusMessage;
      showToast(summary, 10000);
    } catch (error) {
      finalStatusMessage = error.message || 'Không thể xuất video Karaoke từ file đã chọn.';
      status.textContent = finalStatusMessage;
      showToast(finalStatusMessage, 10000);
    } finally {
      if (animationFrame) cancelAnimationFrame(animationFrame);
      if (recorder && recorder.state !== 'inactive') {
        try { recorder.stop(); } catch { /* recorder already stopped */ }
      }
      sources.forEach((source) => { try { source.disconnect(); } catch { /* source already disconnected */ } });
      if (!bgWasPlaying) { try { bgVideo.pause(); } catch { /* video unavailable */ } }
      [...(canvasStream?.getTracks() || []), ...(combinedStream?.getTracks() || [])].forEach((track) => track.stop());
      if (audioContext && audioContext.state !== 'closed') {
        try { await audioContext.close(); } catch { /* context already closed */ }
      }
      loadedImages.forEach((url) => URL.revokeObjectURL(url));
      karaokeFileExporting = false;
      button.textContent = oldButtonText;
      refreshKaraokeFileControls();
      if (finalStatusMessage) status.textContent = finalStatusMessage;
    }
  }

  async function exportSegmentedVideo() {
    const button = document.getElementById('segments-export');
    const globalStatus = document.getElementById('segments-global-status');
    if (!narrationSegments.length) {
      showToast('Chưa có thẻ bài để dựng video.');
      return;
    }
    const incomplete = getIncompleteNarrationSegments();
    if (incomplete.length) {
      const detail = describeIncompleteNarrationSegments(incomplete);
      globalStatus.textContent = `Đã dừng xuất để không làm mất thẻ. Cần hoàn tất ${incomplete.length} WAV: ${detail}.`;
      showToast(`Không xuất video thiếu thẻ: còn ${incomplete.length}/${narrationSegments.length} WAV chưa sẵn sàng.`, 10000);
      updateSegmentExportButton();
      return;
    }
    const exportSegments = narrationSegments.slice();
    if (!liveEditorPreview.ready || liveEditorPreview.signature !== editorPreviewSignature(exportSegments)) {
      showToast('Timeline xem trước không còn khớp với danh sách thẻ hiện tại. Hãy nạp lại timeline trước khi kết xuất.', 9000);
      updateSegmentExportButton();
      return;
    }
    if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream || !(window.AudioContext || window.webkitAudioContext)) {
      showToast('Hãy dùng Chrome hoặc Edge mới nhất để xuất video ghép nhiều WAV.');
      return;
    }

    button.disabled = true;
    button.textContent = 'Đang dựng bản xem trước…';
    const downloadButton = document.getElementById('segments-download');
    if (downloadButton) downloadButton.disabled = true;
    globalStatus.dataset.busy = 'true';
    invalidateSegmentPreview('Đang dựng bản xem trước mới. Bản cũ đã bị khóa để tránh tải nhầm video trước đó.');
    const previewStatus = document.getElementById('segments-preview-status');
    if (previewStatus) previewStatus.textContent = 'Đang dựng bản xem trước video. Chưa có file nào được tải xuống.';
    updateSegmentExportProgress(0, 'Đang chuẩn bị dữ liệu, ảnh và các file WAV…');
    const editorOptions = readVideoEditorOptions();
    globalStatus.textContent = `Đang chuẩn bị đầy đủ ${exportSegments.length}/${narrationSegments.length} phân cảnh…`;
    const bgVideo = document.getElementById('karaoke-bg-video');
    const fileInput = document.getElementById('karaoke-bg');
    const title = document.getElementById('karaoke-title').value.trim();
    let audioContext = null;
    let destination = null;
    let canvasStream = null;
    let combinedStream = null;
    let recorder = null;
    let animationFrame = 0;
    const sources = [];
    try {
      // Reuse the exact media already loaded and decoded for the visible timeline.
      // The previous exporter downloaded every card/attachment and decoded every WAV
      // a second time, making export look frozen at the preparation stage.
      const prepared = liveEditorPreview;
      if (!prepared.ready || prepared.signature !== editorPreviewSignature(exportSegments)
          || prepared.images.length !== exportSegments.length
          || prepared.mediaImages.length !== exportSegments.length
          || prepared.audioBuffers.length !== exportSegments.length
          || prepared.timeline.length !== exportSegments.length
          || !prepared.audioBuffers.every((buffer) => buffer && Number.isFinite(buffer.duration) && buffer.duration > 0)) {
        throw new Error('Timeline chưa có dữ liệu ảnh/WAV dùng lại được. Hãy nạp ảnh và WAV một lần rồi kết xuất lại.');
      }
      stopLiveEditorPlayback({ keepPosition: true });
      const images = prepared.images;
      const mediaImages = prepared.mediaImages;
      const audioBuffers = prepared.audioBuffers;
      const timeline = prepared.timeline;
      const totalDuration = prepared.totalDuration;
      const interSegmentHold = 0.12;
      const attachmentTotal = mediaImages.reduce((sum, group) => sum + group.length, 0);
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      audioContext = new AudioContextCtor({ latencyHint: 'playback' });
      await audioContext.resume();
      if (audioContext.state !== 'running') {
        throw new Error('AudioContext chưa chạy. Hãy bấm lại nút dựng video sau khi bật âm thanh trên trình duyệt.');
      }
      updateSegmentExportProgress(18,
        `Đã dùng lại ${images.length} thẻ, ${attachmentTotal} ảnh đính kèm và ${audioBuffers.length} WAV đã nạp sẵn.`,
      );
      globalStatus.textContent = `Đã dùng lại dữ liệu timeline: ${images.length} thẻ · ${attachmentTotal} ảnh · ${audioBuffers.length} WAV. Không tải hoặc giải mã lại.`;

      if (fileInput.files?.[0]) {
        if (!karaokeBackgroundUrl) karaokeBackgroundUrl = URL.createObjectURL(fileInput.files[0]);
        if (bgVideo.src !== karaokeBackgroundUrl) {
          bgVideo.src = karaokeBackgroundUrl;
          bgVideo.load();
        }
        try {
          await waitForMediaMetadata(bgVideo);
          await bgVideo.play();
        } catch {
          showToast('Không phát được video nền đã chọn; video sẽ dùng nền chuyển động mặc định.', 6000);
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = 1080;
      canvas.height = 1920;
      const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
      if (!ctx) throw new Error('Không khởi tạo được canvas kết xuất video.');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      const outputFrameRate = [30, 60].includes(Number(editorOptions.frameRate)) ? Number(editorOptions.frameRate) : 30;
      if (document.visibilityState !== 'visible') {
        throw new Error('Hãy giữ tab ThreadsCity đang hiển thị trong lúc kết xuất. Chưa tạo file để tránh mất khung hình.');
      }
      const canvasCapture = createCanvasFrameCapture(canvas, outputFrameRate);
      canvasStream = canvasCapture.stream;
      destination = audioContext.createMediaStreamDestination();
      combinedStream = new MediaStream([
        ...canvasStream.getVideoTracks(),
        ...destination.stream.getAudioTracks(),
      ]);
      const mime = [
        'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm',
      ].find((type) => MediaRecorder.isTypeSupported(type));
      if (!mime) throw new Error('Chrome/Edge hiện tại không có bộ mã hóa WebM phù hợp.');

      // Keep one source of truth for scene boundaries: the exact live-preview timeline.
      audioBuffers.forEach((buffer) => {
        const source = audioContext.createBufferSource();
        source.buffer = buffer;
        source.connect(destination);
        sources.push(source);
      });
      if (!(totalDuration > 0)) throw new Error('Các file WAV không có thời lượng hợp lệ.');

      const chunks = [];
      recorder = new MediaRecorder(combinedStream, {
        mimeType: mime,
        videoBitsPerSecond: outputFrameRate >= 60
          ? (editorOptions.quality === 'high' ? 14000000 : 10000000)
          : (editorOptions.quality === 'high' ? 9000000 : 6500000),
        audioBitsPerSecond: 192000,
      });
      recorder.ondataavailable = (event) => { if (event.data?.size) chunks.push(event.data); };
      const stopped = new Promise((resolve, reject) => {
        recorder.onstop = resolve;
        recorder.onerror = () => reject(new Error('Lỗi khi ghép các WAV và ảnh thành video.'));
      });
      // Do not wait for MediaRecorder's asynchronous "start" event: Cốc Cốc/Chromium
      // can delay that event even while state is already "recording". The old 8 s
      // fallback started the WAVs only after eight seconds of silent recording,
      // which produced the exact A/V offset seen in exported MP4 files.
      updateSegmentExportProgress(19, 'Đang khởi động bộ ghi hình và âm thanh…');
      recorder.start(1000);
      if (recorder.state !== 'recording') {
        throw new Error('MediaRecorder chưa chuyển sang trạng thái ghi. Đã dừng để không tạo video lệch tiếng.');
      }
      if (audioContext.state !== 'running') {
        await audioContext.resume();
        if (audioContext.state !== 'running') throw new Error('Đồng hồ âm thanh bị tạm dừng, đã dừng dựng để tránh video mất tiếng.');
      }
      updateSegmentExportProgress(21, 'Bộ ghi đã sẵn sàng. Đang dựng từng khung hình…');
      // Use the same AudioContext instant immediately after recorder.start().
      // Do not wait for the delayed/asynchronous onstart event: the old 8 s
      // fallback caused an exactly 8 s silent lead-in in the captured audio.
      const startAt = audioContext.currentTime;
      sources.forEach((source, index) => source.start(startAt + timeline[index].start));

      let lastFrameAt = -Infinity;
      let renderedFrameCount = 0;
      let visibilityHandler = null;
      const frameIntervalMs = 1000 / outputFrameRate;
      const drawFrame = (now) => {
        if (document.visibilityState !== 'visible') return;
        const elapsed = Math.max(0, audioContext.currentTime - startAt);
        if (now - lastFrameAt < frameIntervalMs - 1) {
          if (elapsed < totalDuration) animationFrame = requestAnimationFrame(drawFrame);
          return;
        }
        lastFrameAt = now;
        let activeIndex = timeline.findIndex((entry) => elapsed < entry.end + interSegmentHold);
        if (activeIndex < 0) activeIndex = timeline.length - 1;
        const entry = timeline[activeIndex];
        const segment = exportSegments[activeIndex];
        const localTime = Math.max(0, elapsed - entry.start);
        const mediaGroup = mediaImages[activeIndex] || [];
        const mediaIndex = groupedMediaIndex(entry, mediaGroup.length, elapsed);
        const frameImage = mediaGroup[mediaIndex] || images[activeIndex];
        const audioLocalTime = Math.max(0, Math.min(entry.audioDuration, localTime));
        drawSegmentKaraokeFrame(
          ctx, bgVideo, frameImage, segment, activeIndex, exportSegments.length,
          -1, audioLocalTime, entry.audioDuration, elapsed, totalDuration, title, now, editorOptions,
        );
        captureCanvasFrame(canvasCapture);
        renderedFrameCount += 1;
        if (elapsed < totalDuration) animationFrame = requestAnimationFrame(drawFrame);
      };
      drawFrame(performance.now());
      globalStatus.textContent = `Đang dựng ${exportSegments.length} cụm bài viết/bình luận, lần lượt ${attachmentTotal} ảnh đính kèm và ${audioBuffers.length} WAV…`;
      let lastProgressUpdate = 0;

      await new Promise((resolve, reject) => {
        let settled = false;
        let lastClockValue = audioContext.currentTime;
        let lastClockAdvanceAt = performance.now();
        const cleanupVisibility = () => {
          if (visibilityHandler) document.removeEventListener('visibilitychange', visibilityHandler);
          visibilityHandler = null;
        };
        const failForHiddenTab = () => {
          if (settled || document.visibilityState === 'visible') return;
          settled = true;
          cleanupVisibility();
          if (animationFrame) cancelAnimationFrame(animationFrame);
          if (recorder && recorder.state !== 'inactive') recorder.stop();
          reject(new Error('Đã dừng kết xuất vì tab ThreadsCity bị ẩn. Hãy giữ tab ở phía trước và tạo lại bản xem trước; không có MP4 thiếu khung hình nào được tải.'));
        };
        visibilityHandler = failForHiddenTab;
        document.addEventListener('visibilitychange', visibilityHandler);
        const checkFinished = () => {
          if (settled) return;
          if (document.visibilityState !== 'visible') { failForHiddenTab(); return; }
          if (audioContext.state !== 'running') {
            settled = true;
            cleanupVisibility();
            if (animationFrame) cancelAnimationFrame(animationFrame);
            if (recorder && recorder.state !== 'inactive') recorder.stop();
            reject(new Error(`Đồng hồ âm thanh chuyển sang trạng thái ${audioContext.state}. Đã dừng để tránh MP4 bị đứng hình hoặc mất tiếng.`));
            return;
          }
          const clockNow = audioContext.currentTime;
          if (clockNow > lastClockValue + 0.002) {
            lastClockValue = clockNow;
            lastClockAdvanceAt = performance.now();
          } else if (performance.now() - lastClockAdvanceAt > 3500) {
            settled = true;
            cleanupVisibility();
            if (animationFrame) cancelAnimationFrame(animationFrame);
            if (recorder && recorder.state !== 'inactive') recorder.stop();
            reject(new Error('Đồng hồ âm thanh không tăng trong 3,5 giây. Đã dừng trước khi tạo video lỗi; hãy đóng tab âm thanh khác và thử lại.'));
            return;
          }
          const elapsed = Math.max(0, clockNow - startAt);
          if (Date.now() - lastProgressUpdate > 120) {
            lastProgressUpdate = Date.now();
            const percent = Math.min(92, 18 + (elapsed / totalDuration) * 74);
            updateSegmentExportProgress(percent, `Đang kết xuất hình và tiếng: ${Math.floor(elapsed / totalDuration * 100)}% · ${elapsed.toFixed(1)}/${totalDuration.toFixed(1)} giây.`);
          }
          if (audioContext.currentTime >= startAt + totalDuration) {
            settled = true;
            cleanupVisibility();
            if (animationFrame) cancelAnimationFrame(animationFrame);
            recorder.stop();
            resolve();
            return;
          }
          window.setTimeout(checkFinished, 10);
        };
        checkFinished();
      });
      await stopped;
      const expectedFrames = Math.floor(totalDuration * outputFrameRate);
      const minimumFrames = Math.max(2, Math.floor(expectedFrames * 0.80));
      if (renderedFrameCount < minimumFrames) {
        throw new Error(`Bản dựng chưa đủ khung hình (${renderedFrameCount}/${expectedFrames}). Không cho phép xuất MP4 để tránh mất thẻ hoặc đứng hình; hãy đóng các tab nặng và dựng lại.`);
      }
      const blob = new Blob(chunks, { type: mime });
      if (!blob.size) throw new Error('Video xuất ra rỗng. Thử lại bằng Chrome/Edge.');
      const previewMeta = await readVideoBlobMetadata(blob, totalDuration);
      const previewTolerance = Math.max(0.12, 2 / outputFrameRate);
      if (previewMeta.width !== 1080 || previewMeta.height !== 1920
          || !Number.isFinite(previewMeta.duration)
          || Math.abs(previewMeta.duration - totalDuration) > previewTolerance) {
        throw new Error(`Bản xem trước không khớp timeline (${previewMeta.width}×${previewMeta.height}, ${previewMeta.duration.toFixed(2)} giây; cần 1080×1920, ${totalDuration.toFixed(2)} giây). Đã hủy để tránh xuất video lệch tiếng/hình.`);
      }
      if (segmentedPreviewUrl) URL.revokeObjectURL(segmentedPreviewUrl);
      segmentedPreviewBlob = blob;
      // The MP4 is trimmed to the measured preview duration, not a separately
      // recomputed estimate. Thus both downloads use exactly this preview's A/V endpoint.
      segmentedPreviewExpectedDuration = previewMeta.duration;
      segmentedPreviewFilename = `threads-karaoke-theo-anh-${Date.now()}.webm`;
      segmentedPreviewUrl = URL.createObjectURL(blob);
      const previewVideo = document.getElementById('segments-preview-video');
      previewVideo.src = segmentedPreviewUrl;
      previewVideo.hidden = false;
      previewVideo.load();
      const summary = `Bản xem trước sẵn sàng: đủ ${exportSegments.length}/${narrationSegments.length} thẻ, ${attachmentTotal} ảnh đính kèm, ${audioBuffers.length} WAV, ${renderedFrameCount} khung hình dựng, ${outputFrameRate} FPS, tổng ${totalDuration.toFixed(1)} giây. Hãy phát thử bên dưới; MP4 sẽ được tạo từ đúng bản xem trước này.`;
      globalStatus.textContent = summary;
      updateSegmentExportProgress(100, `Đã dựng xong bản xem trước ${(blob.size / (1024 * 1024)).toFixed(1)} MB.`);
      if (previewStatus) previewStatus.textContent = `Đã tạo bản xem trước ${(blob.size / (1024 * 1024)).toFixed(1)} MB. Xem lại video rồi chọn Xuất video đã xem trước.`;
      if (downloadButton) downloadButton.disabled = false;
      showToast('Đã tạo xong bản xem trước video. Bạn có thể xem trước trước khi tải.', 9000);
    } catch (error) {
      globalStatus.textContent = error.message || 'Không thể xuất video theo phân đoạn.';
      updateSegmentExportProgress(100, error.message || 'Không thể xuất video.', { failed: true });
      showToast(error.message || 'Không thể xuất video theo phân đoạn.', 10000);
    } finally {
      if (visibilityHandler) document.removeEventListener('visibilitychange', visibilityHandler);
      if (animationFrame) cancelAnimationFrame(animationFrame);
      if (recorder && recorder.state !== 'inactive') {
        try { recorder.stop(); } catch { /* recorder already stopped */ }
      }
      sources.forEach((source) => { try { source.disconnect(); } catch { /* already disconnected */ } });
      try { bgVideo.pause(); } catch { /* no selected background */ }
      [...(canvasStream?.getTracks() || []), ...(combinedStream?.getTracks() || [])].forEach((track) => track.stop());
      if (audioContext && audioContext !== liveEditorPreview.audioContext && audioContext.state !== 'closed') {
        try { await audioContext.close(); } catch { /* audio context already closed */ }
      }
      button.textContent = '◉ Tạo lại bản xem trước';
      delete globalStatus.dataset.busy;
      updateSegmentExportButton();
    }
  }

  async function convertWebMToMp4(webmBlob, filenameBase = 'threads-video', frameRate = 30, targetDuration = 0) {
    const fps = [24, 30, 60].includes(Number(frameRate)) ? Number(frameRate) : 30;
    const form = new FormData();
    form.append('file', webmBlob, `${filenameBase}.webm`);
    form.append('fps', String(fps));
    if (Number.isFinite(Number(targetDuration)) && Number(targetDuration) > 0) {
      form.append('duration', Number(targetDuration).toFixed(6));
    }
    const response = await fetch('/api/video/convert-mp4', { method: 'POST', body: form });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error?.message || 'Không chuyển đổi được video sang MP4. Hãy kiểm tra FFmpeg.');
    }
    const frameCount = Number(response.headers.get('X-Video-Frame-Count'));
    const duration = Number(response.headers.get('X-Video-Duration'));
    const verifiedFps = Number(response.headers.get('X-Video-FPS')) || fps;
    const sourceAvOffset = Number(response.headers.get('X-Video-AV-Offset-Source'));
    const outputAvOffset = Number(response.headers.get('X-Video-AV-Offset-Output'));
    const syncTolerance = Math.max(0.045, 1.5 / verifiedFps);
    if (Number.isFinite(sourceAvOffset) && Number.isFinite(outputAvOffset)
        && Math.abs(outputAvOffset - sourceAvOffset) > syncTolerance) {
      throw new Error(`FFmpeg làm thay đổi điểm bắt đầu tiếng so với hình ${(Math.abs(outputAvOffset - sourceAvOffset) * 1000).toFixed(0)} ms. Đã hủy tải MP4 để tránh lệch tiếng.`);
    }
    if (Number.isFinite(frameCount) && Number.isFinite(duration) && duration > 0
        && frameCount < Math.floor(duration * verifiedFps * 0.9)) {
      throw new Error(`MP4 bị thiếu khung hình (${frameCount}/${Math.floor(duration * verifiedFps)}). Đã hủy tải file.`);
    }
    if (Number.isFinite(Number(targetDuration)) && Number(targetDuration) > 0
        && Number.isFinite(duration) && duration > 0
        && Math.abs(duration - Number(targetDuration)) > Math.max(0.12, 2 / verifiedFps)) {
      throw new Error(`FFmpeg xác nhận MP4 dài ${duration.toFixed(2)} giây, lệch timeline ${(Number(targetDuration)).toFixed(2)} giây. Đã hủy tải file.`);
    }
    const blob = await response.blob();
    if (!blob.size) throw new Error('MP4 xuất ra rỗng.');
    return blob;
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url; anchor.download = filename;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function downloadSegmentedPreview() {
    if (!segmentedPreviewBlob || !segmentedPreviewUrl) {
      showToast('Hãy tạo và xem trước video trước khi xuất.');
      return;
    }
    const button = document.getElementById('segments-download');
    try {
      if (button) { button.disabled = true; button.textContent = 'Đang chuyển MP4…'; }
      updateSegmentExportProgress(92, 'Đang mã hóa MP4 H.264/AAC…', { indeterminate: true });
      const frameRate = readVideoEditorOptions().frameRate;
      const mp4 = await convertWebMToMp4(segmentedPreviewBlob, 'threads-karaoke', frameRate, segmentedPreviewExpectedDuration);
      const mp4Meta = await readVideoBlobMetadata(mp4, segmentedPreviewExpectedDuration);
      const durationTolerance = Math.max(0.10, 1.5 / frameRate);
      if (mp4Meta.width !== 1080 || mp4Meta.height !== 1920
          || !segmentedPreviewExpectedDuration
          || Math.abs(mp4Meta.duration - segmentedPreviewExpectedDuration) > durationTolerance) {
        throw new Error(`MP4 không khớp timeline xem trước (MP4 ${mp4Meta.width}×${mp4Meta.height}, ${mp4Meta.duration.toFixed(2)} giây; cần 1080×1920, ${segmentedPreviewExpectedDuration.toFixed(2)} giây). Đã hủy tải để tránh video bị cắt.`);
      }
      downloadBlob(mp4, `threads-karaoke-${Date.now()}.mp4`);
      const status = document.getElementById('segments-preview-status');
      if (status) status.textContent = `Đã xuất MP4 H.264/AAC (${(mp4.size / 1048576).toFixed(1)} MB).`;
      updateSegmentExportProgress(100, `Đã hoàn tất MP4 H.264/AAC (${(mp4.size / 1048576).toFixed(1)} MB).`);
      showToast('Đã xuất video MP4 sẵn sàng đăng TikTok.');
    } catch (error) {
      updateSegmentExportProgress(100, error.message || 'Chuyển MP4 thất bại.', { failed: true });
      showToast(error.message, 9000);
    }
    finally { if (button) { button.disabled = false; button.textContent = '↓ Tải video MP4'; } }
  }

  async function exportVideo() {
    const best = getBestPick();
    if (!best) {
      showToast('Hãy cào ít nhất một link thành công trước khi xuất video.');
      return;
    }
    if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
      showToast('Trình duyệt hiện tại không hỗ trợ xuất MP4. Hãy dùng Chrome hoặc Edge mới nhất.');
      return;
    }
    const post = best.post;
    const comments = (best.comments || []).slice(0, 5);
    let cardImages = null;
    let cardFailure = '';
    try {
      showToast('Đang chuẩn bị thẻ bài cho video…', 2500);
      cardImages = await loadCardImages();
    } catch (error) {
      // Không im lặng: nói rõ lý do rồi dùng slide chữ cũ.
      cardFailure = error.message;
      showToast(`Không dựng được thẻ bài (${error.message}). Video sẽ dùng slide chữ.`, 9000);
    }
    const slides = cardImages
      ? cardImages.map((img) => ({ img }))
      : [{ text: post.text || `Bài viết của @${post.username}`, username: post.username, isPost: true },
        ...comments.map((comment) => ({ text: comment.text, username: comment.username, isPost: false }))]
        .filter((item) => item.text && item.text.trim());
    if (!slides.length) {
      showToast('Bài viết không có nội dung văn bản để tạo video.');
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = 1080;
    canvas.height = 1920;
    const ctx = canvas.getContext('2d');
    const stream = canvas.captureStream(24);
    const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
      .find((type) => MediaRecorder.isTypeSupported(type));
    if (!mime) {
      showToast('Trình duyệt không có bộ mã hóa WebM được hỗ trợ.');
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    const chunks = [];
    const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 4200000 });
    recorder.ondataavailable = (event) => { if (event.data && event.data.size) chunks.push(event.data); };
    const stopped = new Promise((resolve, reject) => {
      recorder.onstop = resolve;
      recorder.onerror = () => reject(new Error('Lỗi bộ mã hóa video của trình duyệt.'));
    });
    recorder.start(250);
    try {
      for (let i = 0; i < slides.length; i += 1) {
        const slide = slides[i];
        if (slide.img) drawCardSlide(ctx, slide.img, i, slides.length);
        else drawVideoSlide(ctx, slide.text, i, slides.length, slide.username, slide.isPost);
        showToast(`Đang kết xuất video: ${i + 1}/${slides.length}`, 1200);
        await new Promise((resolve) => window.setTimeout(resolve, 2400));
      }
      recorder.stop();
      await stopped;
      const blob = new Blob(chunks, { type: mime });
      const mp4 = await convertWebMToMp4(blob, 'threads-post');
      downloadBlob(mp4, `threads-${(post.username || 'post').replace(/[^a-z0-9_-]/gi, '_')}-${Date.now()}.mp4`);
      showToast(cardImages
        ? 'Đã xuất video MP4 gồm thẻ bài gốc và tối đa 5 thẻ bình luận, chưa có thuyết minh.'
        : `Đã xuất video MP4 dạng slide chữ vì không dựng được thẻ bài: ${cardFailure}`, 12000);
    } catch (error) {
      try { recorder.stop(); } catch { /* recorder may already have stopped */ }
      showToast(error.message || 'Không thể xuất video.', 7000);
    } finally {
      stream.getTracks().forEach((track) => track.stop());
    }
  }

  function abbreviationStatus(message, isError = false) {
    const node = document.getElementById('abbrev-status');
    node.textContent = message;
    node.style.color = isError ? '#ffaaa2' : '';
  }

  function addAbbreviationRule(rule = { pattern: '', read: '', enabled: true }) {
    const list = document.getElementById('abbrev-rules');
    const row = document.createElement('div');
    row.className = 'abbrev-rule-row';

    const toggleWrap = document.createElement('label');
    toggleWrap.className = 'abbrev-rule-toggle';
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.className = 'abbrev-enabled';
    toggle.checked = rule.enabled !== false;
    toggle.setAttribute('aria-label', 'Bật quy tắc này');
    toggleWrap.appendChild(toggle);

    const pattern = document.createElement('input');
    pattern.type = 'text';
    pattern.className = 'abbrev-pattern';
    pattern.maxLength = 160;
    pattern.value = String(rule.pattern || '');
    pattern.placeholder = 'ko|k0|hok';
    pattern.setAttribute('aria-label', 'Mẫu viết tắt');
    if (rule.note) pattern.title = rule.note;

    const replacement = document.createElement('input');
    replacement.type = 'text';
    replacement.className = 'abbrev-read';
    replacement.maxLength = 200;
    replacement.value = String(rule.read || '');
    replacement.placeholder = 'không';
    replacement.setAttribute('aria-label', 'Đọc thành');

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'abbrev-rule-remove';
    remove.textContent = 'Xóa';
    remove.setAttribute('aria-label', 'Xóa quy tắc này');
    remove.addEventListener('click', () => {
      row.remove();
      filterAbbreviationRules();
    });

    row.append(toggleWrap, pattern, replacement, remove);
    list.appendChild(row);
    filterAbbreviationRules();
  }

  function updateAbbreviationCounters() {
    const rows = [...document.querySelectorAll('#abbrev-rules .abbrev-rule-row')];
    const enabled = rows.filter((row) => row.querySelector('.abbrev-enabled')?.checked).length;
    const visible = rows.filter((row) => !row.hidden).length;
    const summary = document.getElementById('abbrev-summary-count');
    const visibleNode = document.getElementById('abbrev-visible-count');
    if (summary) summary.textContent = `${rows.length} quy tắc · ${enabled} đang bật`;
    if (visibleNode) visibleNode.textContent = `${visible}/${rows.length} hiển thị`;
  }

  function filterAbbreviationRules() {
    const query = String(document.getElementById('abbrev-search')?.value || '').trim().toLocaleLowerCase('vi');
    document.querySelectorAll('#abbrev-rules .abbrev-rule-row').forEach((row) => {
      const haystack = `${row.querySelector('.abbrev-pattern')?.value || ''} ${row.querySelector('.abbrev-read')?.value || ''}`.toLocaleLowerCase('vi');
      row.hidden = Boolean(query) && !haystack.includes(query);
    });
    updateAbbreviationCounters();
  }

  function collectAbbreviationRules() {
    return [...document.querySelectorAll('#abbrev-rules .abbrev-rule-row')].map((row) => ({
      pattern: row.querySelector('.abbrev-pattern').value.trim(),
      read: row.querySelector('.abbrev-read').value.trim(),
      enabled: row.querySelector('.abbrev-enabled').checked,
    }));
  }

  function renderAbbreviationRules(rules) {
    const list = document.getElementById('abbrev-rules');
    list.replaceChildren();
    (Array.isArray(rules) ? rules : []).forEach((rule) => addAbbreviationRule(rule));
    filterAbbreviationRules();
  }

  async function setAllAbbreviationRulesEnabled(enabled) {
    const rows = [...document.querySelectorAll('#abbrev-rules .abbrev-rule-row')];
    rows.forEach((row) => {
      const checkbox = row.querySelector('.abbrev-enabled');
      if (checkbox) checkbox.checked = Boolean(enabled);
    });
    updateAbbreviationCounters();
    const action = enabled ? 'Bật tất cả' : 'Tắt tất cả';
    abbreviationStatus(`${action} ${rows.length} quy tắc và đang lưu cấu hình…`);
    await saveAbbreviationRules();
  }

  async function loadAbbreviationRules() {
    abbreviationStatus('Đang tải từ điển viết tắt…');
    try {
      const response = await fetch('/api/tts/abbreviations', { cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Không tải được cấu hình viết tắt.');
      renderAbbreviationRules(data.rules || []);
      abbreviationStatus(data.warning || `Đã tải ${data.rules?.length || 0} quy tắc. Chưa lưu thay đổi nào.`);
      if (data.warning) showToast(data.warning, 7000);
    } catch (error) {
      abbreviationStatus(error.message, true);
    }
  }

  async function saveAbbreviationRules() {
    const button = document.getElementById('abbrev-save');
    const rules = collectAbbreviationRules();
    setButtonBusy(button, true, 'Đang lưu…');
    abbreviationStatus('Đang kiểm tra và lưu quy tắc…');
    try {
      const response = await fetch('/api/tts/abbreviations', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rules }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Không thể lưu cấu hình viết tắt.');
      renderAbbreviationRules(data.rules || rules);
      abbreviationStatus(data.message || 'Đã lưu cấu hình. Các lần tạo giọng tiếp theo sẽ dùng bộ quy tắc mới.');
      document.getElementById('abbrev-preview-result').hidden = true;
      showToast('Đã lưu cấu hình chuẩn hóa chữ viết tắt.', 4500);
    } catch (error) {
      abbreviationStatus(error.message, true);
      showToast(error.message, 8000);
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function resetAbbreviationRules() {
    const button = document.getElementById('abbrev-reset');
    setButtonBusy(button, true, 'Đang khôi phục…');
    try {
      const response = await fetch('/api/tts/abbreviations/reset', { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Không thể khôi phục mặc định.');
      renderAbbreviationRules(data.rules || []);
      document.getElementById('abbrev-preview-result').hidden = true;
      abbreviationStatus(data.message || 'Đã khôi phục bộ quy tắc mặc định.');
      showToast('Đã khôi phục bộ viết tắt mặc định.', 4500);
    } catch (error) {
      abbreviationStatus(error.message, true);
      showToast(error.message, 8000);
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function previewAbbreviationRules() {
    const text = document.getElementById('abbrev-sample-text').value.trim();
    if (!text) {
      showToast('Hãy nhập một đoạn văn bản mẫu để kiểm tra cách đọc.');
      document.getElementById('abbrev-sample-text').focus();
      return;
    }
    const button = document.getElementById('abbrev-preview');
    setButtonBusy(button, true, 'Đang xem trước…');
    try {
      const response = await fetch('/api/tts/abbreviations/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, rules: collectAbbreviationRules() }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Không thể xem trước chuẩn hóa.');
      document.getElementById('abbrev-preview-text').textContent = data.normalized_text || '';
      const warning = document.getElementById('abbrev-preview-warning');
      warning.textContent = data.warning || '';
      warning.hidden = !data.warning;
      document.getElementById('abbrev-preview-result').hidden = false;
      abbreviationStatus('Đây là kết quả xem trước theo các quy tắc đang hiển thị; bấm “Lưu cấu hình” để áp dụng lâu dài.');
    } catch (error) {
      abbreviationStatus(error.message, true);
      showToast(error.message, 8000);
    } finally {
      setButtonBusy(button, false);
    }
  }

  document.getElementById('abbrev-import-button').addEventListener('click', () => {
    const input = document.getElementById('abbrev-import-file');
    if (input) { input.value = ''; input.click(); }
  });
  document.getElementById('abbrev-import-file').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const button = document.getElementById('abbrev-import-button');
    setButtonBusy(button, true, 'Đang nạp…');
    try {
      if (file.size > 1024 * 1024) throw new Error('File JSON vượt quá giới hạn 1 MB.');
      const form = new FormData(); form.append('file', file, file.name);
      const response = await fetch('/api/abbreviations/import', { method: 'POST', body: form });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Không thể nạp file cấu hình.');
      renderAbbreviationRules(data.rules || []);
      document.getElementById('abbrev-preview-result').hidden = true;
      abbreviationStatus(data.message || `Đã nạp ${data.saved || 0} quy tắc và lưu vào ứng dụng.`);
      showToast(data.message || 'Đã nạp cấu hình chuẩn hóa.', 6000);
    } catch (error) {
      abbreviationStatus(error.message, true); showToast(error.message, 8000);
    } finally { setButtonBusy(button, false); event.target.value = ''; }
  });

  document.getElementById('abbrev-add').addEventListener('click', () => {
    addAbbreviationRule();
    document.querySelector('#abbrev-rules .abbrev-rule-row:last-child .abbrev-pattern')?.focus();
  });
  document.getElementById('abbrev-save').addEventListener('click', saveAbbreviationRules);
  document.getElementById('abbrev-enable-all').addEventListener('click', () => setAllAbbreviationRulesEnabled(true));
  document.getElementById('abbrev-disable-all').addEventListener('click', () => setAllAbbreviationRulesEnabled(false));
  document.getElementById('abbrev-reset').addEventListener('click', resetAbbreviationRules);
  document.getElementById('abbrev-preview').addEventListener('click', previewAbbreviationRules);
  document.getElementById('abbrev-search').addEventListener('input', filterAbbreviationRules);
  document.getElementById('abbrev-rules').addEventListener('input', updateAbbreviationCounters);
  document.getElementById('abbrev-rules').addEventListener('change', updateAbbreviationCounters);
  loadAbbreviationRules();

  document.getElementById('tts-provider').addEventListener('change', () => {
    document.getElementById('tts-voice-search').value = '';
    document.getElementById('tts-voice').disabled = true;
    refreshTTSStatus().catch((error) => setTTSStatus('error', error.message));
  });
  document.getElementById('tts-voice-search').addEventListener('input', () => {
    const provider = document.getElementById('tts-provider').value;
    const fallback = provider === 'cloud' ? 'Adam Tốp Tốp' : 'Hải Đăng';
    populateTTSVoices(ttsPresetVoiceCatalog, preferredSavedVoice || fallback);
  });
  document.getElementById('listen-result').addEventListener('click', speakBest);
  document.getElementById('tts-init').addEventListener('click', initializeTTS);
  document.getElementById('tts-generate').addEventListener('click', () => {
    synthesizeText(document.getElementById('tts-text').value, document.getElementById('tts-generate'));
  });
  document.getElementById('tts-fill-best').addEventListener('click', fillWithBestStory);
  document.getElementById('tts-text').addEventListener('input', (event) => {
    document.getElementById('tts-char-count').textContent = `${event.currentTarget.value.length.toLocaleString('vi-VN')}/3.000 ký tự`;
    if (currentTTSJobId && event.currentTarget.value.trim() !== currentTTSInputText) {
      currentAlignment = null;
      setKaraokeState('stale', 'Kịch bản đã đổi sau lần tạo WAV. Tạo lại giọng đọc để tránh lệch nội dung.');
    } else if (currentTTSJobId && currentTTSInputText) {
      setKaraokeState(currentAlignment ? 'ready' : 'ready', 'Kịch bản trùng với WAV hiện tại. Có thể căn Karaoke và xuất video.');
    }
  });
  document.getElementById('tts-audio').addEventListener('timeupdate', updateKaraokePreview);
  document.getElementById('tts-audio').addEventListener('seeked', updateKaraokePreview);
  document.getElementById('karaoke-add-scene').addEventListener('click', addKaraokeFileScene);
  document.getElementById('karaoke-export-files').addEventListener('click', exportKaraokeFromFiles);
  addKaraokeFileScene();
  document.getElementById('karaoke-bg').addEventListener('change', (event) => {
    if (karaokeBackgroundUrl) URL.revokeObjectURL(karaokeBackgroundUrl);
    invalidateSegmentPreview('Video nền đã thay đổi. Hãy tạo lại bản xem trước.');
    const file = event.currentTarget.files?.[0];
    karaokeBackgroundUrl = file ? URL.createObjectURL(file) : null;
    document.getElementById('karaoke-bg-name').textContent = file
      ? `${file.name} · ${(file.size / (1024 * 1024)).toFixed(1)} MB · xử lý cục bộ trên trình duyệt`
      : 'Chưa chọn video — sẽ dùng nền chuyển động mặc định.';
    const video = document.getElementById('karaoke-bg-video');
    video.pause();
    video.removeAttribute('src');
    if (karaokeBackgroundUrl) { video.src = karaokeBackgroundUrl; video.load(); }
    video.addEventListener('loadeddata', () => renderLiveEditorFrame(), { once: true });
    renderLiveEditorFrame();
  });
  document.getElementById('video-result').addEventListener('click', exportVideo);
  document.getElementById('segments-generate-all').addEventListener('click', generateAllSegmentSpeech);
  document.getElementById('segments-export').addEventListener('click', exportSegmentedVideo);
  document.getElementById('segments-download').addEventListener('click', downloadSegmentedPreview);
  document.getElementById('editor-load-preview').addEventListener('click', loadLiveEditorPreview);
  document.getElementById('editor-play').addEventListener('click', () => {
    playLiveEditorPreview().catch((error) => showToast(error.message || 'Không thể phát timeline.', 7000));
  });
  document.getElementById('editor-stop').addEventListener('click', () => seekLiveEditor(0));
  document.getElementById('editor-timeline-scrub').addEventListener('input', (event) => {
    if (!liveEditorPreview.ready) return;
    stopLiveEditorPlayback({ keepPosition: true });
    liveEditorPreview.currentTime = Number(event.currentTarget.value) / 1000 * liveEditorPreview.totalDuration;
    renderLiveEditorFrame();
  });
  document.getElementById('editor-timeline-zoom').addEventListener('input', () => {
    const value = document.getElementById('editor-timeline-zoom').value;
    document.getElementById('editor-timeline-zoom-value').textContent = `${value}%`;
    if (liveEditorPreview.ready) {
      renderLiveTimelineTracks();
      renderLiveEditorFrame();
    }
  });
  document.getElementById('editor-timeline-fit').addEventListener('click', () => {
    const zoom = document.getElementById('editor-timeline-zoom');
    zoom.value = '100';
    zoom.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const editorCanvas = document.getElementById('editor-preview-canvas');
  let editorCanvasDrag = null;
  editorCanvas.addEventListener('pointerdown', (event) => {
    if (!liveEditorPreview.ready || event.button !== 0) return;
    editorCanvasDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      cardX: Number(document.getElementById('video-card-x').value),
      cardY: Number(document.getElementById('video-card-y').value),
    };
    editorCanvas.setPointerCapture(event.pointerId);
    editorCanvas.classList.add('is-dragging-card');
    const status = document.getElementById('editor-preview-hint');
    if (status) status.textContent = 'Đang kéo thẻ trực tiếp trên màn hình dựng. Thay đổi được áp dụng ngay.';
  });
  editorCanvas.addEventListener('pointermove', (event) => {
    if (!editorCanvasDrag || editorCanvasDrag.pointerId !== event.pointerId) return;
    const rect = editorCanvas.getBoundingClientRect();
    const scaleX = 1080 / Math.max(1, rect.width);
    const scaleY = 1920 / Math.max(1, rect.height);
    const x = Math.max(-240, Math.min(240, editorCanvasDrag.cardX + (event.clientX - editorCanvasDrag.startX) * scaleX));
    const y = Math.max(-300, Math.min(300, editorCanvasDrag.cardY + (event.clientY - editorCanvasDrag.startY) * scaleY));
    document.getElementById('video-card-x').value = String(Math.round(x / 4) * 4);
    document.getElementById('video-card-y').value = String(Math.round(y / 5) * 5);
    updateVideoEditorLabels();
    invalidateSegmentPreview('Vị trí thẻ đang được chỉnh trực tiếp. Bản dựng MP4 cũ đã được vô hiệu hóa.');
    renderLiveEditorFrame();
  });
  const finishEditorCanvasDrag = () => {
    editorCanvasDrag = null;
    editorCanvas.classList.remove('is-dragging-card');
  };
  editorCanvas.addEventListener('pointerup', finishEditorCanvasDrag);
  editorCanvas.addEventListener('pointercancel', finishEditorCanvasDrag);
  editorCanvas.addEventListener('wheel', (event) => {
    if (!liveEditorPreview.ready) return;
    event.preventDefault();
    const scale = document.getElementById('video-card-scale');
    scale.value = String(Math.max(50, Math.min(120, Number(scale.value) + (event.deltaY < 0 ? 2 : -2))));
    updateVideoEditorLabels();
    invalidateSegmentPreview('Kích thước thẻ đã được chỉnh trực tiếp. Bản dựng MP4 cũ đã được vô hiệu hóa.');
    renderLiveEditorFrame();
  }, { passive: false });
  editorCanvas.addEventListener('dblclick', () => {
    if (!liveEditorPreview.ready) return;
    document.getElementById('video-card-x').value = '0';
    document.getElementById('video-card-y').value = '0';
    updateVideoEditorLabels();
    invalidateSegmentPreview('Đã đặt lại vị trí thẻ về chính giữa.');
    renderLiveEditorFrame();
  });
  ['video-brand-text', 'video-scene-label-template', 'video-frame-rate', 'video-quality'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', () => {
      invalidateSegmentPreview('Chữ hiển thị hoặc chất lượng kết xuất đã thay đổi. Màn hình dựng cập nhật trực tiếp.');
      renderLiveEditorFrame();
    });
    document.getElementById(id)?.addEventListener('change', () => {
      invalidateSegmentPreview('Chữ hiển thị hoặc chất lượng kết xuất đã thay đổi. Màn hình dựng cập nhật trực tiếp.');
      renderLiveEditorFrame();
    });
  });
  document.getElementById('karaoke-title').addEventListener('input', () => {
    invalidateSegmentPreview('Tiêu đề video đã thay đổi. Bản dựng trực tiếp đã cập nhật; hãy kết xuất lại khi hài lòng.');
    renderLiveEditorFrame();
  });
  document.querySelectorAll('#video-advanced-settings input').forEach((control) => {
    control.addEventListener('input', () => {
      updateVideoEditorLabels();
      invalidateSegmentPreview('Thiết lập video đã thay đổi. Màn hình dựng trực tiếp đã cập nhật.');
      renderLiveEditorFrame();
    });
    control.addEventListener('change', () => {
      updateVideoEditorLabels();
      invalidateSegmentPreview('Thiết lập video đã thay đổi. Màn hình dựng trực tiếp đã cập nhật.');
      renderLiveEditorFrame();
    });
  });
  updateVideoEditorLabels();
  drawLiveEditorPlaceholder();
  document.querySelectorAll('[data-export]').forEach((button) => {
    button.addEventListener('click', () => {
      if (!latestJobId || !latestResult) {
        showToast('Chưa có kết quả hoàn chỉnh để tải.');
        return;
      }
      window.location.href = `/api/jobs/${encodeURIComponent(latestJobId)}/export?format=${encodeURIComponent(button.dataset.export)}`;
    });
  });

  document.querySelectorAll('[data-action]').forEach((button) => {
    button.addEventListener('click', () => {
      const action = button.dataset.action;
      if (action === 'scrape') {
        selectTab('pick');
        document.getElementById('post-links').focus();
        document.getElementById('post-links').scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else if (action === 'listen') speakBest();
      else if (action === 'video') exportVideo();
    });
  });

  document.querySelectorAll('[data-scroll]').forEach((link) => {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      document.getElementById(link.dataset.scroll)?.scrollIntoView({ behavior: 'smooth' });
    });
  });

  const persistentSettingIds = {
    video_title: 'karaoke-title',
    video_brand_text: 'video-brand-text',
    video_scene_label_template: 'video-scene-label-template',
    video_frame_rate: 'video-frame-rate',
    video_quality: 'video-quality',
    video_card_scale: 'video-card-scale',
    video_card_x: 'video-card-x',
    video_card_y: 'video-card-y',
    video_card_radius: 'video-card-radius',
    video_image_duration: 'video-image-duration',
    video_show_scene_label: 'video-show-scene-label',
    cards_blur_default: 'cards-blur-default',
    editor_timeline_zoom: 'editor-timeline-zoom',
    tts_prosody_preset: 'settings-tts-prosody',
  };

  function readPersistentSettings() {
    const settings = {
      tts_provider: document.getElementById('tts-provider')?.value || 'cloud',
      tts_voice: preferredSavedVoice || document.getElementById('tts-voice')?.value || '',
    };
    Object.entries(persistentSettingIds).forEach(([key, id]) => {
      const node = document.getElementById(id);
      if (!node) return;
      settings[key] = node.type === 'checkbox' ? node.checked
        : (node.type === 'range' || node.type === 'number' || node.tagName === 'SELECT' && ['video_frame_rate', 'editor_timeline_zoom'].includes(key))
          ? Number(node.value) : node.value;
    });
    return settings;
  }

  function showSettingsSaveStatus(message, isError = false) {
    const node = document.getElementById('settings-save-status');
    if (node) {
      node.textContent = message;
      node.dataset.state = isError ? 'error' : 'success';
    }
  }

  async function persistApplicationSettings({ includeKey = false, openStatus = false } = {}) {
    const button = document.getElementById('settings-save');
    if (openStatus) setButtonBusy(button, true, 'Đang lưu…');
    const payload = { settings: readPersistentSettings() };
    const apiKey = document.getElementById('settings-api-key')?.value.trim() || '';
    if (includeKey && apiKey) payload.api_keys = apiKey;
    if (includeKey && clearSavedApiKey) payload.clear_api_keys = true;
    try {
      const response = await fetch('/api/settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Không thể lưu cài đặt.');
      if (includeKey) {
        document.getElementById('settings-api-key').value = '';
        clearSavedApiKey = false;
        const state = document.getElementById('settings-api-key-state');
        state.textContent = data.api_key_configured
          ? `Đã lưu ${data.api_key_count || 1} key trên máy này · key đầu ${data.api_key_masked}` : 'Chưa có API key được lưu.';
      }
      showSettingsSaveStatus('Đã lưu cấu hình. Lần mở sau sẽ tự khôi phục các lựa chọn này.');
      if (openStatus) showToast('Đã lưu cấu hình ứng dụng.', 3500);
      return data;
    } catch (error) {
      showSettingsSaveStatus(error.message, true);
      if (openStatus) showToast(error.message, 7000);
      throw error;
    } finally {
      if (openStatus) setButtonBusy(button, false);
    }
  }

  async function loadPersistentApplicationSettings() {
    try {
      const response = await fetch('/api/settings', { cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Không tải được cài đặt.');
      const settings = data.settings || {};
      preferredSavedVoice = String(settings.tts_voice || '');
      const provider = document.getElementById('tts-provider');
      if (provider && ['cloud', 'local'].includes(settings.tts_provider)) provider.value = settings.tts_provider;
      Object.entries(persistentSettingIds).forEach(([key, id]) => {
        const node = document.getElementById(id);
        if (!node || settings[key] === undefined || settings[key] === null) return;
        if (node.type === 'checkbox') node.checked = Boolean(settings[key]);
        else node.value = String(settings[key]);
      });
      document.getElementById('settings-tts-provider').value = settings.tts_provider || 'cloud';
      document.getElementById('settings-tts-voice').value = settings.tts_voice || '';
      document.getElementById('settings-video-title').value = settings.video_title || '';
      document.getElementById('settings-video-brand').value = settings.video_brand_text || 'THREADS DESK';
      document.getElementById('settings-video-scene-template').value = settings.video_scene_label_template || '{type} {current}/{total}';
      document.getElementById('settings-video-fps').value = String(settings.video_frame_rate || 30);
      document.getElementById('settings-video-quality').value = settings.video_quality || 'balanced';
      document.getElementById('settings-editor-zoom').value = String(settings.editor_timeline_zoom || 100);
      const keyState = document.getElementById('settings-api-key-state');
      keyState.textContent = data.api_key_configured
        ? `Đã có ${data.api_key_count || 1} API key · key đầu ${data.api_key_masked}. Để trống nếu không muốn thay đổi.`
        : 'Chưa có API key. Nhập key VieNeu mới để dùng Cloud V4.';
      updateVideoEditorLabels();
      refreshLocalVoiceProfiles().catch(() => {});
      return settings;
    } catch (error) {
      showSettingsSaveStatus(error.message, true);
      return {};
    }
  }

  async function testVieNeuConnection() {
    const button = document.getElementById('settings-test-vieneu');
    const status = document.getElementById('settings-test-status');
    setButtonBusy(button, true, 'Đang kiểm tra…');
    status.textContent = 'Đang kết nối VieNeu và lấy danh sách giọng…';
    try {
      // Save entered key first, so the test uses the exact locally stored credential.
      await persistApplicationSettings({ includeKey: true });
      const response = await fetch('/api/settings/test-vieneu', { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Kiểm tra VieNeu thất bại.');
      status.textContent = data.adam_available
        ? `${data.message} Đã tìm thấy ${data.adam_voice}.`
        : `${data.message} Chưa tìm thấy Adam Tốp Tốp trong catalogue tài khoản.`;
      await refreshCloudTTSStatus();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      setButtonBusy(button, false);
    }
  }

  function openApplicationSettings() {
    const current = readPersistentSettings();
    document.getElementById('settings-tts-provider').value = current.tts_provider;
    document.getElementById('settings-tts-voice').value = current.tts_voice;
    document.getElementById('settings-video-title').value = current.video_title;
    document.getElementById('settings-video-brand').value = current.video_brand_text;
    document.getElementById('settings-video-scene-template').value = current.video_scene_label_template;
    document.getElementById('settings-video-fps').value = String(current.video_frame_rate);
    document.getElementById('settings-video-quality').value = current.video_quality;
    document.getElementById('settings-editor-zoom').value = String(current.editor_timeline_zoom);
    refreshLocalVoiceProfiles().catch((error) => {
      document.getElementById('local-voice-status').textContent = error.message;
    });
    const dialog = document.getElementById('app-settings-dialog');
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }

  document.getElementById('app-settings-open').addEventListener('click', openApplicationSettings);
  document.getElementById('local-voice-add').addEventListener('click', addLocalVoiceProfile);
  document.getElementById('settings-api-key').addEventListener('input', () => {
    if (document.getElementById('settings-api-key').value.trim()) clearSavedApiKey = false;
  });
  document.getElementById('settings-key-toggle').addEventListener('click', () => {
    const input = document.getElementById('settings-api-key');
    input.dataset.revealed = input.dataset.revealed === '1' ? '0' : '1';
    input.style.webkitTextSecurity = input.dataset.revealed === '1' ? 'none' : 'disc';
    document.getElementById('settings-key-toggle').textContent = input.dataset.revealed === '1' ? 'Ẩn key' : 'Hiện key';
  });
  document.getElementById('settings-key-clear').addEventListener('click', () => {
    clearSavedApiKey = true;
    document.getElementById('settings-api-key').value = '';
    document.getElementById('settings-api-key-state').textContent = 'Key sẽ bị xóa khi bấm Lưu tất cả cài đặt.';
    showSettingsSaveStatus('Đang chờ bạn xác nhận lưu để xóa API key.');
  });
  document.getElementById('settings-save').addEventListener('click', () => {
    persistApplicationSettings({ includeKey: true, openStatus: true }).catch(() => {});
  });
  document.getElementById('settings-test-vieneu').addEventListener('click', testVieNeuConnection);
  document.getElementById('settings-tts-provider').addEventListener('change', (event) => {
    document.getElementById('tts-provider').value = event.target.value;
    persistApplicationSettings().catch(() => {});
    refreshTTSStatus().catch((error) => setTTSStatus('error', error.message));
  });
  document.getElementById('settings-tts-voice').addEventListener('change', async (event) => {
    preferredSavedVoice = event.target.value.trim();
    const select = document.getElementById('tts-voice');
    if ([...select.options].some((option) => option.value === preferredSavedVoice)) select.value = preferredSavedVoice;
    if (preferredSavedVoice.startsWith('clone:')) {
      document.getElementById('tts-provider').value = 'local';
      document.getElementById('settings-tts-provider').value = 'local';
      await persistApplicationSettings().catch(() => {});
      const status = await refreshTTSStatus().catch(() => null);
      if (status && status.state !== 'ready') initializeTTS();
      return;
    }
    await persistApplicationSettings().catch(() => {});
  });
  document.getElementById('settings-video-title').addEventListener('change', (event) => {
    const titleInput = document.getElementById('karaoke-title');
    titleInput.value = event.target.value;
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    persistApplicationSettings().catch(() => {});
  });
  document.getElementById('settings-video-brand').addEventListener('change', (event) => {
    document.getElementById('video-brand-text').value = event.target.value;
    document.getElementById('video-brand-text').dispatchEvent(new Event('input', { bubbles: true }));
    persistApplicationSettings().catch(() => {});
  });
  document.getElementById('settings-video-scene-template').addEventListener('change', (event) => {
    document.getElementById('video-scene-label-template').value = event.target.value;
    document.getElementById('video-scene-label-template').dispatchEvent(new Event('input', { bubbles: true }));
    persistApplicationSettings().catch(() => {});
  });
  document.getElementById('settings-video-fps').addEventListener('change', (event) => {
    const fpsInput = document.getElementById('video-frame-rate');
    fpsInput.value = event.target.value;
    fpsInput.dispatchEvent(new Event('change', { bubbles: true }));
    persistApplicationSettings().catch(() => {});
  });
  document.getElementById('settings-video-quality').addEventListener('change', (event) => {
    const qualityInput = document.getElementById('video-quality');
    qualityInput.value = event.target.value;
    qualityInput.dispatchEvent(new Event('change', { bubbles: true }));
    persistApplicationSettings().catch(() => {});
  });
  document.getElementById('settings-editor-zoom').addEventListener('change', (event) => {
    const zoomInput = document.getElementById('editor-timeline-zoom');
    zoomInput.value = event.target.value;
    zoomInput.dispatchEvent(new Event('input', { bubbles: true }));
    persistApplicationSettings().catch(() => {});
  });

  // Persist the live editor, blur and alignment preferences automatically after edits.
  const persistedControlIds = Object.values(persistentSettingIds);
  persistedControlIds.forEach((id) => {
    const node = document.getElementById(id);
    if (!node) return;
    node.addEventListener('change', () => {
      if (id === 'video-brand-text') document.getElementById('settings-video-brand').value = node.value;
      if (id === 'video-scene-label-template') document.getElementById('settings-video-scene-template').value = node.value;
      if (id === 'video-frame-rate') document.getElementById('settings-video-fps').value = node.value;
      if (id === 'video-quality') document.getElementById('settings-video-quality').value = node.value;
      if (settingsSaveTimer) window.clearTimeout(settingsSaveTimer);
      settingsSaveTimer = window.setTimeout(() => persistApplicationSettings().catch(() => {}), 350);
    });
  });
  document.getElementById('tts-provider').addEventListener('change', () => {
    document.getElementById('settings-tts-provider').value = document.getElementById('tts-provider').value;
    persistApplicationSettings().catch(() => {});
  });
  document.getElementById('tts-voice').addEventListener('change', async () => {
    preferredSavedVoice = document.getElementById('tts-voice').value;
    document.getElementById('settings-tts-voice').value = preferredSavedVoice;
    if (preferredSavedVoice.startsWith('clone:')) {
      document.getElementById('tts-provider').value = 'local';
      document.getElementById('settings-tts-provider').value = 'local';
      await persistApplicationSettings().catch(() => {});
      showToast('Đã chuyển sang VieNeu Local để sử dụng giọng clone.', 3500);
      const localStatus = await refreshTTSStatus().catch(() => null);
      if (localStatus && localStatus.state !== 'ready') initializeTTS();
      return;
    }
    await persistApplicationSettings().catch(() => {});
  });

  loadPersistentApplicationSettings().then(async (settings) => {
    preferredSavedVoice = String(settings.tts_voice || '');
    await refreshLocalVoiceProfiles().catch((error) => {
      const status = document.getElementById('local-voice-status');
      if (status) status.textContent = error.message;
    });
    await refreshTTSStatus();
    if (settings.tts_voice) {
      const select = document.getElementById('tts-voice');
      if ([...select.options].some((option) => option.value === preferredSavedVoice)) select.value = preferredSavedVoice;
      if (preferredSavedVoice.startsWith('clone:') && document.getElementById('tts-provider').value !== 'local') {
        document.getElementById('tts-provider').value = 'local';
        document.getElementById('settings-tts-provider').value = 'local';
        await refreshTTSStatus();
      }
    }
  }).catch((error) => setTTSStatus('error', error.message));

  fetch('/api/status', { cache: 'no-store' })
    .then((response) => response.json())
    .then((status) => {
      const node = document.getElementById('backend-status');
      node.textContent = status.ui_scraping_enabled ? 'Backend M2 hoạt động' : 'Backend chưa sẵn sàng';
      node.dataset.state = status.ui_scraping_enabled ? 'online' : 'offline';
    })
    .catch(() => {
      const node = document.getElementById('backend-status');
      node.textContent = 'Không kết nối backend';
      node.dataset.state = 'offline';
    });

  // Keep the supported main workflow selected when the page first opens.
  selectTab('pick');
})();
