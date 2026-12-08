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
    const percent = total > 0 ? Math.min(100, Math.round(completed / total * 100)) : 8;
    document.getElementById('progress-title').textContent = progress.phase === 'ranking'
      ? 'Đang xếp hạng bài viết' : progress.phase === 'done' ? 'Đã hoàn tất' : 'Đang thu thập dữ liệu';
    document.getElementById('progress-count').textContent = total ? `${completed}/${total}` : 'Đang chờ';
    document.getElementById('progress-bar').style.width = `${percent}%`;
    document.getElementById('progress-detail').textContent = progress.message || 'Đang xử lý…';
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
      if (post.comments_has_next_page === true) addText(meta, 'span', 'Threads báo còn trang kế tiếp (chưa tải trang sau)');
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
    if (![3, 5, 7, 9].includes(maxComments)) {
      setInline('Số bình luận phải là 3, 5, 7 hoặc 9.', 'error');
      return;
    }
    startJob('/api/jobs/pick', { links: uniqueLinks, max_comments: maxComments, sort: 'likes', delay: 2 },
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
    const labels = { not_started: 'CHƯA NẠP MODEL', loading: 'ĐANG NẠP MODEL', ready: 'VIE NEU CPU SẴN SÀNG', error: 'LỖI KHỞI TẠO' };
    pill.dataset.state = state || 'not_started';
    pill.textContent = labels[state] || String(state || 'UNKNOWN').toUpperCase();
    if (detail) document.getElementById('tts-engine-detail').textContent = detail;
  }

  function populateTTSVoices(voices, defaultVoice) {
    const select = document.getElementById('tts-voice');
    const previous = select.value;
    select.replaceChildren();
    (voices || []).forEach((voice) => {
      const option = document.createElement('option');
      option.value = voice.id;
      option.textContent = voice.label;
      select.appendChild(option);
    });
    if (!select.options.length && defaultVoice) {
      const option = document.createElement('option');
      option.value = defaultVoice;
      option.textContent = `${defaultVoice} · mặc định`;
      select.appendChild(option);
    }
    const chosen = [...select.options].find((option) => option.value === previous)
      || [...select.options].find((option) => option.value === defaultVoice)
      || select.options[0];
    if (chosen) select.value = chosen.value;
    select.disabled = !(voices || []).length;
  }

  async function refreshTTSStatus() {
    const response = await fetch('/api/tts/status', { cache: 'no-store' });
    const status = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(status.error?.message || 'Không đọc được trạng thái VieNeu-TTS.');
    if (!status.available) {
      setTTSStatus('error', 'Chưa cài SDK vieneu. Chạy bộ cài dự án để thêm VieNeu-TTS CPU.');
      document.getElementById('tts-init').disabled = true;
      return status;
    }
    if (status.state === 'ready') {
      setTTSStatus('ready', 'VieNeu-TTS v3 Turbo đã nạp qua ONNX Runtime CPU. Âm thanh xuất WAV 48 kHz.');
      populateTTSVoices(status.voices, status.default_voice || 'Hải Đăng');
    } else if (status.state === 'loading') {
      setTTSStatus('loading', 'Đang tải model ONNX và codec hoặc khởi tạo engine. Lần đầu có thể mất thời gian.');
    } else if (status.state === 'error') {
      setTTSStatus('error', status.error || 'Không thể khởi tạo VieNeu-TTS.');
    } else {
      setTTSStatus('not_started', 'SDK đã sẵn sàng. Nhấn “Nạp engine” hoặc tạo giọng đọc để tải model lần đầu.');
    }
    return status;
  }

  async function initializeTTS() {
    const button = document.getElementById('tts-init');
    setButtonBusy(button, true, 'Đang nạp VieNeu CPU…');
    const progress = document.getElementById('tts-progress');
    progress.hidden = false;
    progress.textContent = 'Đang khởi tạo VieNeu-TTS v3 Turbo. Lần đầu sẽ tải model và codec từ Internet.';
    setTTSStatus('loading', 'Đang khởi tạo engine ONNX CPU. Không cần NVIDIA/CUDA.');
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
      progress.textContent = error.message;
      showToast(error.message, 8000);
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function pollTTSJob(jobId) {
    const progress = document.getElementById('tts-progress');
    const started = Date.now();
    while (Date.now() - started < 30 * 60 * 1000) {
      const response = await fetch(`/api/tts/jobs/${encodeURIComponent(jobId)}`, { cache: 'no-store' });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error?.message || 'Không đọc được trạng thái tạo giọng.');
      progress.hidden = false;
      progress.textContent = payload.message || 'Đang tạo giọng đọc…';
      if (payload.status === 'completed') return payload;
      if (payload.status === 'failed') {
        const error = new Error(payload.error?.message || payload.message || 'VieNeu-TTS tạo giọng thất bại.');
        error.code = payload.error?.code || 'VIENEU_TTS_FAILED';
        throw error;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 1200));
    }
    throw new Error('Tác vụ sinh âm thanh vượt quá 30 phút. Kiểm tra tình trạng CPU/model.');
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
    progress.textContent = 'Đang gửi văn bản tới VieNeu-TTS CPU…';
    download.hidden = true;
    audio.pause();
    audio.removeAttribute('src');
    audio.hidden = true;
    audio.load();
    try {
      const response = await fetch('/api/tts/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: cleanText, voice }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Backend không nhận yêu cầu tạo giọng.');
      const job = await pollTTSJob(data.job_id);
      const audioUrl = `/api/tts/jobs/${encodeURIComponent(data.job_id)}/audio`;
      audio.src = audioUrl;
      audio.hidden = false;
      download.href = `${audioUrl}?download=1`;
      download.hidden = false;
      await refreshTTSStatus();
      try { await audio.play(); } catch { showToast('Đã tạo WAV. Nhấn nút Phát trên trình nghe để nghe thử.', 6000); }
      progress.textContent = `Hoàn tất · ${voice} · ${(job.audio_bytes / 1024).toFixed(0)} KB · WAV 48 kHz`;
      showToast('VieNeu-TTS đã tạo xong âm thanh.', 4000);
    } catch (error) {
      progress.textContent = error.message;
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

  function wrapText(ctx, text, maxWidth, maxLines) {
    const words = String(text || '').split(/\s+/);
    const lines = [];
    let line = '';
    for (const word of words) {
      const test = line ? `${line} ${word}` : word;
      if (ctx.measureText(test).width > maxWidth && line) {
        lines.push(line);
        line = word;
        if (lines.length >= maxLines) break;
      } else line = test;
    }
    if (lines.length < maxLines && line) lines.push(line);
    if (words.length && lines.length === maxLines) {
      const last = lines[maxLines - 1];
      if (last && !last.endsWith('…')) lines[maxLines - 1] = `${last.replace(/[.,;:!?]?$/, '')}…`;
    }
    return lines;
  }

  function drawVideoSlide(ctx, record, index, total, username, isPost) {
    const width = 1080;
    const height = 1920;
    ctx.fillStyle = '#0b1117';
    ctx.fillRect(0, 0, width, height);
    const gradient = ctx.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, 'rgba(180, 230, 92, 0.12)');
    gradient.addColorStop(1, 'rgba(23, 49, 63, 0.05)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#b6e66d';
    ctx.fillRect(84, 110, 84, 10);
    ctx.font = '700 38px Arial';
    ctx.fillStyle = '#b6e66d';
    ctx.fillText('THREADS DESK', 84, 205);
    ctx.font = '600 32px Arial';
    ctx.fillStyle = '#91a4b6';
    ctx.fillText(isPost ? `BÀI VIẾT · @${username}` : `BÌNH LUẬN · @${username}`, 84, 292);
    ctx.fillStyle = '#15232d';
    ctx.strokeStyle = '#29414d';
    ctx.lineWidth = 3;
    roundRect(ctx, 66, 390, 948, 1120, 34);
    ctx.fill();
    ctx.stroke();
    ctx.font = '500 56px Arial';
    ctx.fillStyle = '#f3f7fa';
    const lines = wrapText(ctx, record, 820, 14);
    let y = 520;
    lines.forEach((line) => { ctx.fillText(line, 130, y); y += 76; });
    ctx.font = '500 28px Arial';
    ctx.fillStyle = '#9fb0bd';
    ctx.fillText(`${index + 1} / ${total}`, 84, 1745);
    ctx.fillText('NỘI DUNG CÔNG KHAI · KHÔNG ĐĂNG NHẬP', 84, 1810);
    ctx.fillStyle = '#b6e66d';
    ctx.fillRect(84, 1850, 912 * ((index + 1) / total), 7);
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  async function exportVideo() {
    const best = getBestPick();
    if (!best) {
      showToast('Hãy cào ít nhất một link thành công trước khi xuất video.');
      return;
    }
    if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
      showToast('Trình duyệt hiện tại không hỗ trợ xuất WebM. Hãy dùng Chrome hoặc Edge mới nhất.');
      return;
    }
    const post = best.post;
    const comments = (best.comments || []).slice(0, 5);
    const slides = [{ text: post.text || `Bài viết của @${post.username}`, username: post.username, isPost: true },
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
        drawVideoSlide(ctx, slide.text, i, slides.length, slide.username, slide.isPost);
        showToast(`Đang kết xuất video: ${i + 1}/${slides.length}`, 1200);
        await new Promise((resolve) => window.setTimeout(resolve, 2400));
      }
      recorder.stop();
      await stopped;
      const blob = new Blob(chunks, { type: mime });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `threads-${(post.username || 'post').replace(/[^a-z0-9_-]/gi, '_')}-${Date.now()}.webm`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30000);
      showToast('Đã xuất video WebM. Video hiện gồm chữ bài viết và tối đa 5 bình luận, chưa có thuyết minh.', 7000);
    } catch (error) {
      try { recorder.stop(); } catch { /* recorder may already have stopped */ }
      showToast(error.message || 'Không thể xuất video.', 7000);
    } finally {
      stream.getTracks().forEach((track) => track.stop());
    }
  }

  document.getElementById('listen-result').addEventListener('click', speakBest);
  document.getElementById('tts-init').addEventListener('click', initializeTTS);
  document.getElementById('tts-generate').addEventListener('click', () => {
    synthesizeText(document.getElementById('tts-text').value, document.getElementById('tts-generate'));
  });
  document.getElementById('tts-fill-best').addEventListener('click', fillWithBestStory);
  document.getElementById('tts-text').addEventListener('input', (event) => {
    document.getElementById('tts-char-count').textContent = `${event.currentTarget.value.length.toLocaleString('vi-VN')}/3.000 ký tự`;
  });
  document.getElementById('video-result').addEventListener('click', exportVideo);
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

  refreshTTSStatus().catch((error) => setTTSStatus('error', error.message));

  // Keep the supported main workflow selected when the page first opens.
  selectTab('pick');
})();
