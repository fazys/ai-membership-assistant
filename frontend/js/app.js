(() => {
  const STORAGE_KEY = 'membership_assistant_conversation_id';

  const chatMessages = document.getElementById('chatMessages');
  const chatForm = document.getElementById('chatForm');
  const messageInput = document.getElementById('messageInput');
  const sendBtn = document.getElementById('sendBtn');
  const micBtn = document.getElementById('micBtn');
  const speakBtn = document.getElementById('speakBtn');
  const stopBtn = document.getElementById('stopBtn');
  const endChatBtn = document.getElementById('endChatBtn');
  const openChatBtn = document.getElementById('openChatBtn');
  const chatModalEl = document.getElementById('chatModal');
  const alertArea = document.getElementById('alertArea');
  const statusBar = document.getElementById('statusBar');
  const statusText = document.getElementById('statusText');
  const recordingDot = document.getElementById('recordingDot');
  const audioPlayer = document.getElementById('audioPlayer');

  const chatModal = chatModalEl ? new bootstrap.Modal(chatModalEl) : null;

  let conversationId = sessionStorage.getItem(STORAGE_KEY);
  if (!conversationId) {
    conversationId = `conv_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    sessionStorage.setItem(STORAGE_KEY, conversationId);
  }

  let mediaRecorder = null;
  let recordedChunks = [];
  let speechRecognition = null;
  let isLoading = false;
  let currentObjectUrl = null;
  let lastLanguage = 'english';
  let bookingFormShown = false;
  let voiceCallActive = false;
  let voiceSilenceTimer = null;
  let voiceListenGeneration = 0;
  let audioPlayerUnlocked = false;
  let micSessionActive = false;
  let fatimaIntroduced = false;

  const SpeechRecognitionAPI = window.SpeechRecognition || window.webkitSpeechRecognition;

  const WELCOME_MESSAGE = 'Welcome to Vivium Clinics!';
  const FATIMA_GREETING = 'Hi, my name is Fatima. How can I help you?';
  const FATIMA_RETURN_GREETING = 'How can I help you?';
  /** Snappier end-of-utterance for Speak mode (was 700ms). */
  const VOICE_SILENCE_MS = 500;
  const voiceAudioCache = new Map();
  /** In-flight TTS blob fetches keyed by lang::text — shared across pipeline + playVoice. */
  const voiceFetchInflight = new Map();

  function createConversationId() {
    return `conv_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }

  /** Reset client session so the next message starts a brand-new chat. */
  function resetChatSession() {
    conversationId = createConversationId();
    sessionStorage.setItem(STORAGE_KEY, conversationId);

    lastLanguage = 'english';
    bookingFormShown = false;
    fatimaIntroduced = false;

    endVoiceCall({ silent: true });
    stopActiveCapture();
    micSessionActive = false;
    audioPlayerUnlocked = false;
    syncAudioPlayerVisibility();
    micBtn.classList.remove('d-none', 'btn-recording');
    stopBtn.classList.add('d-none');
    speakBtn?.classList.remove('d-none');

    chatMessages.replaceChildren();
    clearAlerts();
    showStatus('');
    messageInput.value = '';

    if (currentObjectUrl) {
      URL.revokeObjectURL(currentObjectUrl);
      currentObjectUrl = null;
    }
    audioPlayer.pause();
    audioPlayer.removeAttribute('src');
    audioPlayer.load();

    appendMessage('assistant', WELCOME_MESSAGE);
  }

  function isRtlLanguage(language) {
    return language === 'arabic' || language === 'arabizi' || language === 'mixed';
  }

  function looksArabic(text) {
    return /[\u0600-\u06FF]/.test(text || '');
  }

  function showStatus(text, { recording = false } = {}) {
    if (!text) {
      statusBar.classList.add('d-none');
      recordingDot.classList.add('d-none');
      return;
    }
    statusBar.classList.remove('d-none');
    statusText.textContent = text;
    recordingDot.classList.toggle('d-none', !recording);
  }

  function showAlert(message, type = 'warning') {
    const el = document.createElement('div');
    el.className = `alert alert-${type} alert-dismissible fade show py-2`;
    el.setAttribute('role', 'alert');

    const text = document.createElement('span');
    text.textContent = message;
    el.appendChild(text);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-close';
    btn.setAttribute('data-bs-dismiss', 'alert');
    btn.setAttribute('aria-label', 'Close');
    el.appendChild(btn);

    alertArea.appendChild(el);
  }

  function clearAlerts() {
    alertArea.replaceChildren();
  }

  function scrollChatToBottom() {
    const el = chatMessages;
    el.scrollTop = el.scrollHeight;
    // Layout can lag one frame (long replies / booking form); re-apply after paint.
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
  }

  function appendMessage(role, content, { language, meta, streaming = false } = {}) {
    const bubble = document.createElement('div');
    bubble.className = `msg msg-${role === 'user' ? 'user' : 'assistant'}`;
    if (streaming) bubble.classList.add('msg-streaming');

    const rtl = isRtlLanguage(language) || looksArabic(content);
    if (rtl) {
      bubble.classList.add('msg-rtl');
      bubble.setAttribute('dir', 'rtl');
    }

    const body = document.createElement('span');
    body.className = 'msg-body';
    body.textContent = content;
    bubble.appendChild(body);

    if (meta) {
      const metaEl = document.createElement('span');
      metaEl.className = 'msg-meta';
      metaEl.textContent = meta;
      bubble.appendChild(metaEl);
    }

    chatMessages.appendChild(bubble);
    scrollChatToBottom();
    return bubble;
  }

  function updateMessageBubble(bubble, content, { language } = {}) {
    if (!bubble) return;
    const body = bubble.querySelector('.msg-body') || bubble;
    body.textContent = content;
    const rtl = isRtlLanguage(language) || looksArabic(content);
    bubble.classList.toggle('msg-rtl', rtl);
    if (rtl) bubble.setAttribute('dir', 'rtl');
    else bubble.removeAttribute('dir');
    scrollChatToBottom();
  }

  /**
   * Pull complete sentences from a growing buffer for pipelined TTS.
   * Returns { sentences, rest }.
   */
  function pullCompleteSentences(buffer) {
    const text = String(buffer || '');
    const sentences = [];
    let start = 0;
    // End of sentence: . ! ? or Arabic ؟ ۔ followed by space/end, or newline
    const re = /[.!?؟۔](?:\s+|$)|[\n\r]+/g;
    let match;
    while ((match = re.exec(text)) !== null) {
      const end = match.index + match[0].length;
      const piece = text.slice(start, end).trim();
      if (piece) sentences.push(piece);
      start = end;
    }
    return { sentences, rest: text.slice(start) };
  }

  function appendBookingForm() {
    if (bookingFormShown) return;
    bookingFormShown = true;

    const wrap = document.createElement('div');
    wrap.className = 'booking-form-wrap align-self-start';
    wrap.innerHTML = `
      <div class="card booking-form-card shadow-sm border-0">
        <div class="card-header bg-primary text-white py-2 px-3">
          <div class="fw-semibold">Appointment request</div>
          <div class="small opacity-75">We’ll pass this to the Vivium team</div>
        </div>
        <div class="card-body p-3">
          <div class="alert alert-light border small py-2 mb-3" role="note">
            Share your details below. This is a <strong>request only</strong> — not a confirmation.
          </div>
          <form class="booking-form needs-validation" novalidate>
            <div class="row g-2">
              <div class="col-12">
                <div class="form-floating">
                  <input
                    type="text"
                    class="form-control"
                    id="bookingName"
                    name="name"
                    placeholder="Full name"
                    required
                    autocomplete="name"
                  />
                  <label for="bookingName">Name</label>
                  <div class="invalid-feedback">Please enter your name.</div>
                </div>
              </div>
              <div class="col-12 col-sm-6">
                <div class="form-floating">
                  <input
                    type="tel"
                    class="form-control"
                    id="bookingPhone"
                    name="phone"
                    placeholder="Phone"
                    required
                    autocomplete="tel"
                  />
                  <label for="bookingPhone">Phone</label>
                  <div class="invalid-feedback">Please enter your phone number.</div>
                </div>
              </div>
              <div class="col-12 col-sm-6">
                <div class="form-floating">
                  <input
                    type="email"
                    class="form-control"
                    id="bookingEmail"
                    name="email"
                    placeholder="Email"
                    required
                    autocomplete="email"
                  />
                  <label for="bookingEmail">Email</label>
                  <div class="invalid-feedback">Please enter a valid email.</div>
                </div>
              </div>
              <div class="col-12">
                <div class="form-floating">
                  <input
                    type="date"
                    class="form-control"
                    id="bookingDate"
                    name="appointmentDate"
                    placeholder="Appointment date"
                    required
                  />
                  <label for="bookingDate">Appointment date</label>
                  <div class="invalid-feedback">Please choose a date.</div>
                </div>
              </div>
            </div>
            <div class="d-grid gap-2 mt-3">
              <button type="submit" class="btn btn-primary">
                Submit request
              </button>
            </div>
          </form>
        </div>
      </div>
    `;

    const form = wrap.querySelector('.booking-form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (isLoading) return;

      if (!form.checkValidity()) {
        form.classList.add('was-validated');
        return;
      }

      const name = form.querySelector('#bookingName').value.trim();
      const phone = form.querySelector('#bookingPhone').value.trim();
      const email = form.querySelector('#bookingEmail').value.trim();
      const appointmentDate = form.querySelector('#bookingDate').value;

      clearAlerts();
      setLoading(true);
      const submitBtn = form.querySelector('button[type="submit"]');
      submitBtn.disabled = true;
      submitBtn.innerHTML =
        '<span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>Submitting…';

      try {
        const res = await fetch('/api/appointments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversationId,
            name,
            phone,
            email,
            appointmentDate,
            language: lastLanguage,
          }),
        });
        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
          showAlert(data.error || 'Could not submit your request. Please try again.', 'danger');
          submitBtn.disabled = false;
          submitBtn.textContent = 'Submit request';
          return;
        }

        Array.from(form.elements).forEach((el) => {
          el.disabled = true;
        });
        submitBtn.classList.remove('btn-primary');
        submitBtn.classList.add('btn-success');
        submitBtn.textContent = 'Request submitted';

        const confirmText =
          'Thank you. Your appointment request was received. Our team will contact you soon — this is not a confirmation.';
        appendMessage('assistant', confirmText, { language: lastLanguage });
        if (voiceCallActive) {
          await playVoice(confirmText, lastLanguage, { waitForEnd: true });
          endVoiceCall({ silent: true });
          showAlert('Voice conversation ended.', 'secondary');
        }
      } catch (err) {
        console.error(err);
        showAlert('Network error while submitting. Please retry.', 'danger');
        submitBtn.disabled = false;
        submitBtn.textContent = 'Submit request';
      } finally {
        setLoading(false);
      }
    });

    chatMessages.appendChild(wrap);
    scrollChatToBottom();
  }

  function setThinking(visible) {
    let el = document.getElementById('thinkingIndicator');
    if (visible) {
      if (!el) {
        el = document.createElement('div');
        el.id = 'thinkingIndicator';
        el.className = 'msg msg-assistant thinking-indicator';
        el.setAttribute('aria-label', 'Assistant is thinking');
        el.innerHTML =
          '<span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span>';
        chatMessages.appendChild(el);
      }
      scrollChatToBottom();
      return;
    }
    el?.remove();
  }

  function isCapturingAudio() {
    return (
      (mediaRecorder && mediaRecorder.state === 'recording') ||
      (speechRecognition && speechRecognition._active)
    );
  }

  function stopActiveCapture() {
    if (speechRecognition) {
      speechRecognition._stopping = true;
      speechRecognition._active = false;
      try {
        speechRecognition.stop();
      } catch {
        /* ignore */
      }
      speechRecognition = null;
    }
    if (mediaRecorder) {
      mediaRecorder.ondataavailable = null;
      mediaRecorder.onstop = null;
      if (mediaRecorder.state === 'recording') {
        try {
          mediaRecorder.stop();
        } catch {
          /* ignore */
        }
      }
      mediaRecorder = null;
    }
    recordedChunks = [];
  }

  function clearVoiceSilenceTimer() {
    if (voiceSilenceTimer) {
      clearTimeout(voiceSilenceTimer);
      voiceSilenceTimer = null;
    }
  }

  function syncAudioPlayerVisibility() {
    if (voiceCallActive || !audioPlayerUnlocked) {
      audioPlayer.classList.add('d-none');
      audioPlayer.removeAttribute('controls');
      return;
    }
    audioPlayer.classList.remove('d-none');
    audioPlayer.setAttribute('controls', '');
  }

  function unlockAudioPlayer() {
    audioPlayerUnlocked = true;
    syncAudioPlayerVisibility();
  }

  function beginMicSession() {
    micSessionActive = true;
    speakBtn?.classList.add('d-none');
  }

  function endMicSession() {
    micSessionActive = false;
    if (!voiceCallActive) {
      speakBtn?.classList.remove('d-none');
    }
  }

  function updateSpeakButton() {
    if (!speakBtn) return;
    if (voiceCallActive) {
      speakBtn.textContent = 'End speaking';
      speakBtn.classList.remove('btn-outline-success');
      speakBtn.classList.add('btn-success', 'btn-speak-active');
      speakBtn.title = 'End speaking with Fatima';
      speakBtn.classList.remove('d-none');
    } else {
      speakBtn.textContent = 'Speak to Fatima';
      speakBtn.classList.add('btn-outline-success');
      speakBtn.classList.remove('btn-success', 'btn-speak-active');
      speakBtn.title = 'Speak to Fatima';
      speakBtn.classList.toggle('d-none', micSessionActive);
    }
    syncAudioPlayerVisibility();
  }

  function setLoading(loading) {
    isLoading = loading;
    sendBtn.disabled = loading;
    messageInput.disabled = loading;
    micBtn.disabled = loading || isCapturingAudio() || voiceCallActive;
    if (speakBtn) {
      speakBtn.disabled = loading && !voiceCallActive;
    }
    setThinking(loading);
    if (loading) {
      if (!voiceCallActive) showStatus('');
    } else if (!isCapturingAudio() && !voiceCallActive) {
      showStatus('');
      messageInput.focus();
    }
  }

  function looksLikeClosingRemark(text) {
    const t = String(text || '').trim();
    if (!t) return false;

    // English wrap-ups / farewells
    if (
      /\b(anything else|any other (questions?|help)|further (help|questions?))\b/i.test(t) ||
      /\b(thank you for (your time|contacting|reaching out|chatting|speaking|calling))\b/i.test(t) ||
      /\b(thanks for (your time|contacting|reaching out|chatting|speaking))\b/i.test(t) ||
      /\b(have a (great|good|wonderful|nice|lovely) (day|evening|one|weekend))\b/i.test(t) ||
      /\b(take care|goodbye|good bye|bye for now)\b/i.test(t) ||
      /\b(we('ll| will) (be in touch|pass (this|your|these)|contact you))\b/i.test(t) ||
      /\b(feel free to (reach out|contact|email|call|return))\b/i.test(t) ||
      /\b(request (has been|was|is) (received|submitted|passed|sent))\b/i.test(t) ||
      /\b(passed (on )?to the (vivium )?team)\b/i.test(t) ||
      /\b(emergency (services|department|number))\b/i.test(t) ||
      /\b(glad (we|i) could help)\b/i.test(t)
    ) {
      return true;
    }

    // Arabic wrap-ups / farewells
    if (
      /هل (تحتاج|ت нуждаين|فيه|هناك).{0,20}(مساعدة|سؤال)/.test(t) ||
      /شكرا[ًا]? (ل|على )?(تواصلك|وقتك|تحدثك)/.test(t) ||
      /(مع السلامة|إلى اللقاء|يوم سعيد|بالتوفيق)/.test(t) ||
      /(سيتواصل|راح يتواصل|سنتواصل).{0,20}(فريق|فريقنا|vivium)/i.test(t) ||
      /(تم (إرسال|استلام|تمرير).{0,30}(طلب|التفاصيل))/.test(t) ||
      /(الطوارئ|الإسعاف)/.test(t)
    ) {
      return true;
    }

    return false;
  }

  async function sendMessage(text, { fromVoiceCall = false, fromMic = false } = {}) {
    const content = (text || '').trim();
    if (!content || isLoading) return;

    const shouldSpeakReply = Boolean(fromVoiceCall || voiceCallActive || fromMic);

    clearAlerts();
    appendMessage('user', content, { language: lastLanguage });
    messageInput.value = '';
    setLoading(true);
    if (shouldSpeakReply) {
      showStatus('Thinking…');
    }

    let shouldEndSpeak = false;
    let assistantBubble = null;

    // Sentence TTS pipeline — fetch audio as soon as each sentence completes
    const speakQueue = [];
    let speakChain = Promise.resolve();
    let sentenceBuf = '';
    let streamedText = '';
    let firstTokenSeen = false;

    const ensureBubble = () => {
      if (assistantBubble) return;
      setThinking(false);
      assistantBubble = appendMessage('assistant', '', {
        language: lastLanguage,
        streaming: true,
      });
    };

    const enqueueSpeak = (sentence) => {
      if (!shouldSpeakReply || !sentence) return;
      const fetchPromise = fetchVoiceBlob(sentence, lastLanguage);
      speakQueue.push(fetchPromise);
      speakChain = speakChain
        .then(async () => {
          try {
            const blob = await fetchPromise;
            if (!blob) return;
            if (voiceCallActive) showStatus('Speaking…');
            // Always wait — pipeline must play sentences in order without cutting off
            await playBlobAudio(blob, { waitForEnd: true });
          } catch (err) {
            console.error(err);
          }
        })
        .catch(() => {});
    };

    const onToken = (token) => {
      if (!firstTokenSeen) {
        firstTokenSeen = true;
        ensureBubble();
        if (shouldSpeakReply && voiceCallActive) showStatus('Speaking…');
      }
      streamedText += token;
      updateMessageBubble(assistantBubble, streamedText, { language: lastLanguage });

      if (shouldSpeakReply) {
        sentenceBuf += token;
        const { sentences, rest } = pullCompleteSentences(sentenceBuf);
        for (const s of sentences) enqueueSpeak(s);
        sentenceBuf = rest;
      }
    };

    try {
      const data = await streamChat(content, {
        voice: shouldSpeakReply,
        onToken,
      });

      lastLanguage = data.language || lastLanguage;
      setThinking(false);
      ensureBubble();
      assistantBubble.classList.remove('msg-streaming');
      updateMessageBubble(assistantBubble, data.reply || streamedText || '', {
        language: data.language,
      });

      if (data.showBookingForm) {
        appendBookingForm();
        shouldEndSpeak = true;
      }

      if (data.error) {
        showAlert('The assistant hit an error. Please try again.', 'danger');
      }

      if (looksLikeClosingRemark(data.reply)) {
        shouldEndSpeak = true;
      }

      if (shouldSpeakReply) {
        // Flush leftover text that never hit a sentence boundary
        const leftover =
          sentenceBuf.trim() || (!speakQueue.length ? String(data.reply || '').trim() : '');
        sentenceBuf = '';
        if (leftover) enqueueSpeak(leftover);

        // Clear loading as soon as text is ready — don't hold the UI on TTS
        setLoading(false);

        if (voiceCallActive || fromVoiceCall) {
          if (voiceCallActive) showStatus('Speaking…');
          await speakChain;
          if (voiceCallActive && shouldEndSpeak) {
            endVoiceCall({ silent: true });
            showAlert('Voice conversation ended.', 'secondary');
          }
        } else {
          // Mic: speak in background; next listen is not gated on playback
          speakChain.catch(() => {});
        }
      }

      scrollChatToBottom();
    } catch (err) {
      console.error(err);
      showAlert(err.message || 'Network error. Please check your connection and retry.', 'danger');
      setThinking(false);
      if (assistantBubble) {
        assistantBubble.classList.remove('msg-streaming');
        updateMessageBubble(
          assistantBubble,
          'Network error. Please try sending your message again.'
        );
      } else {
        appendMessage('assistant', 'Network error. Please try sending your message again.');
      }
    } finally {
      setLoading(false);
      if (!voiceCallActive && !isCapturingAudio()) {
        showStatus('');
      }
    }
  }

  /**
   * POST /api/chat/stream and consume SSE token/done/error events.
   */
  async function streamChat(message, { voice = false, onToken } = {}) {
    const res = await fetch('/api/chat/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        conversationId,
        message,
        voice: Boolean(voice),
      }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const err = new Error(data.error || 'Network error. Please retry your message.');
      err.data = data;
      throw err;
    }

    if (!res.body) {
      throw new Error('Streaming is not supported in this browser.');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let donePayload = null;
    let streamError = null;

    const dispatchEvent = (eventName, dataStr) => {
      let data = {};
      try {
        data = JSON.parse(dataStr);
      } catch {
        return;
      }
      if (eventName === 'token' && data.token) {
        onToken?.(data.token);
      } else if (eventName === 'done') {
        donePayload = data;
      } else if (eventName === 'error') {
        streamError = data.error || 'Something went wrong.';
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sep;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);

        let eventName = 'message';
        const dataLines = [];
        for (const line of raw.split('\n')) {
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (dataLines.length) {
          dispatchEvent(eventName, dataLines.join('\n'));
        }
      }
    }

    if (streamError) {
      throw new Error(streamError);
    }
    if (!donePayload) {
      throw new Error('Incomplete response from assistant.');
    }
    return donePayload;
  }

  function waitForAudioEnd() {
    return new Promise((resolve) => {
      if (audioPlayer.paused || audioPlayer.ended) {
        resolve();
        return;
      }
      const done = () => {
        audioPlayer.removeEventListener('ended', done);
        audioPlayer.removeEventListener('error', done);
        audioPlayer.removeEventListener('pause', done);
        resolve();
      };
      audioPlayer.addEventListener('ended', done);
      audioPlayer.addEventListener('error', done);
      // End chat / close modal pauses playback — unblock the Speak loop
      audioPlayer.addEventListener('pause', done);
    });
  }

  /** Stop TTS, mic capture, and Speak mode immediately. */
  function stopAllSpeech({ silent = true } = {}) {
    endVoiceCall({ silent });
    endMicSession();
    try {
      audioPlayer.pause();
      audioPlayer.currentTime = 0;
    } catch {
      /* ignore */
    }
    showStatus('');
  }

  async function fetchVoiceBlob(text, language) {
    const spoken = String(text || '').replace(/\s+/g, ' ').trim();
    if (!spoken) return null;

    const lang = language || lastLanguage;
    const cacheKey = `${lang}::${spoken}`;

    const cachedUrl = voiceAudioCache.get(cacheKey);
    if (cachedUrl) {
      try {
        const cachedRes = await fetch(cachedUrl);
        if (cachedRes.ok) return cachedRes.blob();
      } catch {
        voiceAudioCache.delete(cacheKey);
      }
    }

    if (voiceFetchInflight.has(cacheKey)) {
      return voiceFetchInflight.get(cacheKey);
    }

    const promise = (async () => {
      // One retry — free-tier Fish TTS can flake under load
      let lastError = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetch('/api/voice', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: spoken, language: lang }),
          });

          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            lastError = data.error || 'Voice playback unavailable. Your text reply is still shown.';
            continue;
          }

          const blob = await res.blob();
          const cacheable =
            spoken === FATIMA_GREETING ||
            spoken === FATIMA_RETURN_GREETING ||
            spoken.length < 120;
          if (cacheable) {
            const url = URL.createObjectURL(blob);
            voiceAudioCache.set(cacheKey, url);
          }
          return blob;
        } catch (err) {
          console.error(err);
          lastError = 'Voice playback failed. Your text reply is still shown.';
        }
      }
      if (lastError) {
        showAlert(lastError, 'secondary');
      }
      return null;
    })().finally(() => {
      voiceFetchInflight.delete(cacheKey);
    });

    voiceFetchInflight.set(cacheKey, promise);
    return promise;
  }

  async function playBlobAudio(blob, { waitForEnd = false } = {}) {
    if (!blob) return;

    const cachedUrls = new Set(voiceAudioCache.values());
    if (currentObjectUrl && !cachedUrls.has(currentObjectUrl)) {
      URL.revokeObjectURL(currentObjectUrl);
    }
    currentObjectUrl = URL.createObjectURL(blob);
    audioPlayer.src = currentObjectUrl;

    if (!waitForEnd) {
      await audioPlayer.play().catch(() => {});
      return;
    }

    try {
      await audioPlayer.play();
    } catch {
      return;
    }
    await waitForAudioEnd();
  }

  async function playVoice(text, language, { waitForEnd = false } = {}) {
    if (!text) return;

    const spoken = String(text).replace(/\s+/g, ' ').trim();
    const lang = language || lastLanguage;
    const cacheKey = `${lang}::${spoken}`;

    const cachedUrl = voiceAudioCache.get(cacheKey);
    if (cachedUrl) {
      audioPlayer.src = cachedUrl;
      currentObjectUrl = cachedUrl;
      if (!waitForEnd) {
        await audioPlayer.play().catch(() => {});
        return;
      }
      try {
        await audioPlayer.play();
      } catch {
        return;
      }
      await waitForAudioEnd();
      return;
    }

    const blob = await fetchVoiceBlob(spoken, lang);
    if (!blob) return;
    await playBlobAudio(blob, { waitForEnd });
  }

  /** Warm Fish TTS cache for Fatima greetings so Speak starts instantly. */
  function prefetchGreetings() {
    fetchVoiceBlob(FATIMA_GREETING, lastLanguage).catch(() => {});
    fetchVoiceBlob(FATIMA_RETURN_GREETING, lastLanguage).catch(() => {});
  }

  chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    sendMessage(messageInput.value);
  });

  messageInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (e.shiftKey) {
      // Allow default: insert a line break
      return;
    }
    e.preventDefault();
    if (!isLoading) {
      chatForm.requestSubmit();
    }
  });

  openChatBtn?.addEventListener('click', () => {
    chatModal?.show();
  });

  chatModalEl?.addEventListener('shown.bs.modal', () => {
    openChatBtn?.classList.add('d-none');
    messageInput.focus();
    prefetchGreetings();
  });

  chatModalEl?.addEventListener('hidden.bs.modal', () => {
    stopAllSpeech({ silent: true });
    openChatBtn?.classList.remove('d-none');
  });

  function pickMimeType() {
    const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
    for (const t of types) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(t)) return t;
    }
    return '';
  }

  function speechLangCode() {
    if (lastLanguage === 'arabic' || lastLanguage === 'arabizi') return 'ar-SA';
    return 'en-US';
  }

  async function finishTranscribedText(text) {
    const trimmed = (text || '').trim();
    if (!trimmed) {
      showAlert('No speech detected. Please try again or type your message.', 'warning');
      showStatus('');
      return;
    }
    messageInput.value = trimmed;
    showStatus('');
    await sendMessage(trimmed, { fromMic: true });
  }

  function endVoiceCall({ silent = false } = {}) {
    const wasActive = voiceCallActive;
    voiceCallActive = false;
    voiceListenGeneration += 1;
    clearVoiceSilenceTimer();
    stopActiveCapture();
    try {
      audioPlayer.pause();
    } catch {
      /* ignore */
    }
    micBtn.classList.remove('d-none', 'btn-recording');
    stopBtn.classList.add('d-none');
    micBtn.disabled = isLoading;
    updateSpeakButton();
    if (wasActive && !silent) {
      showStatus('');
      showAlert('Voice conversation ended.', 'secondary');
    }
  }

  /**
   * Listen until the user pauses (silence) or presses Stop.
   * Returns transcribed text, or null if cancelled / no speech.
   */
  function listenForVoiceTurn() {
    return new Promise((resolve) => {
      if (!voiceCallActive) {
        resolve(null);
        return;
      }
      if (!SpeechRecognitionAPI) {
        showAlert('Live voice with Fatima needs Chrome or Edge. Use Mic or type instead.', 'warning');
        endVoiceCall({ silent: true });
        resolve(null);
        return;
      }

      const generation = ++voiceListenGeneration;
      stopActiveCapture();
      clearVoiceSilenceTimer();

      const recognition = new SpeechRecognitionAPI();
      speechRecognition = recognition;
      recognition._active = true;
      recognition._stopping = false;
      recognition.lang = speechLangCode();
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      recognition.continuous = true;

      let finalText = '';
      let interimText = '';
      let settled = false;

      const settle = (text) => {
        if (settled) return;
        settled = true;
        clearVoiceSilenceTimer();
        recognition._stopping = true;
        recognition._active = false;
        try {
          recognition.stop();
        } catch {
          /* ignore */
        }
        if (speechRecognition === recognition) speechRecognition = null;
        micBtn.classList.remove('d-none', 'btn-recording');
        stopBtn.classList.add('d-none');
        resolve(text);
      };

      const scheduleSend = () => {
        clearVoiceSilenceTimer();
        const draft = (finalText || interimText).trim();
        if (!draft) return;
        voiceSilenceTimer = setTimeout(() => {
          if (!voiceCallActive || generation !== voiceListenGeneration) {
            settle(null);
            return;
          }
          settle(draft);
        }, VOICE_SILENCE_MS);
      };

      recognition.onresult = (event) => {
        if (!voiceCallActive || generation !== voiceListenGeneration) return;
        let interim = '';
        let finals = '';
        for (let i = 0; i < event.results.length; i++) {
          const piece = event.results[i]?.[0]?.transcript || '';
          if (event.results[i].isFinal) finals += piece;
          else interim += piece;
        }
        if (finals.trim()) finalText = finals.trim();
        interimText = interim.trim();
        const preview = (finalText || interimText).trim();
        if (preview) showStatus(`Listening… ${preview}`, { recording: true });
        scheduleSend();
      };

      recognition.onerror = (event) => {
        const err = event?.error || 'unknown';
        if (err === 'aborted' || err === 'no-speech') return;
        if (err === 'not-allowed' || err === 'service-not-allowed') {
          showAlert('Microphone access denied. Ending Fatima voice chat.', 'warning');
          endVoiceCall({ silent: true });
          settle(null);
          return;
        }
        if (err === 'network') {
          showAlert('Speech recognition network error. Check your connection.', 'warning');
          settle(null);
        }
      };

      recognition.onend = () => {
        if (settled) return;
        if (!voiceCallActive || generation !== voiceListenGeneration) {
          settle(null);
          return;
        }
        // Chrome ended early — restart while still in this listen turn
        if (recognition._active && !recognition._stopping) {
          try {
            recognition.start();
            return;
          } catch {
            /* fall through */
          }
        }
        const draft = (finalText || interimText).trim();
        settle(draft || null);
      };

      try {
        recognition.start();
      } catch (err) {
        console.error(err);
        showAlert('Could not start listening. Try Fatima again.', 'warning');
        settle(null);
        return;
      }

      micBtn.classList.add('d-none');
      stopBtn.classList.remove('d-none');
      showStatus('Listening… speak naturally', { recording: true });
    });
  }

  async function runVoiceCallLoop() {
    let emptyTurns = 0;
    while (voiceCallActive) {
      const heard = await listenForVoiceTurn();
      if (!voiceCallActive) break;
      if (!heard) {
        emptyTurns += 1;
        if (emptyTurns >= 3) {
          showAlert('No speech detected after a few tries. Ending Fatima voice chat.', 'warning');
          endVoiceCall({ silent: true });
          break;
        }
        showAlert('I did not catch that — try speaking again.', 'warning');
        continue;
      }
      emptyTurns = 0;
      await sendMessage(heard, { fromVoiceCall: true });
    }
  }

  async function startVoiceCall() {
    if (voiceCallActive || isLoading) return;

    if (!SpeechRecognitionAPI) {
      showAlert('Fatima voice chat needs Chrome or Edge. You can use Mic or type instead.', 'warning');
      return;
    }

    clearAlerts();
    stopActiveCapture();
    voiceCallActive = true;
    updateSpeakButton();
    micBtn.disabled = true;

    // First time: introduce Fatima. Later starts in the same chat: short reopen line only.
    const greeting = fatimaIntroduced ? FATIMA_RETURN_GREETING : FATIMA_GREETING;
    fatimaIntroduced = true;
    appendMessage('assistant', greeting, { language: lastLanguage });
    showStatus('Speaking…');
    await playVoice(greeting, lastLanguage, { waitForEnd: true });

    if (!voiceCallActive) return;
    await runVoiceCallLoop();
  }

  function toggleVoiceCall() {
    if (voiceCallActive) {
      endVoiceCall();
      return;
    }
    startVoiceCall().catch((err) => {
      console.error(err);
      endVoiceCall({ silent: true });
      showAlert('Could not start Fatima. Please try again.', 'warning');
    });
  }

  /** One-shot mic dictation (not the live Fatima voice loop). */
  function startBrowserSpeechRecognition() {
    const recognition = new SpeechRecognitionAPI();
    speechRecognition = recognition;
    recognition._active = true;
    recognition._stopping = false;
    recognition.lang = speechLangCode();
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    // Keep listening until the user presses Stop
    recognition.continuous = true;

    let finalText = '';
    let interimText = '';

    recognition.onresult = (event) => {
      let interim = '';
      let finals = '';
      for (let i = 0; i < event.results.length; i++) {
        const piece = event.results[i]?.[0]?.transcript || '';
        if (event.results[i].isFinal) {
          finals += piece;
        } else {
          interim += piece;
        }
      }
      if (finals.trim()) {
        finalText = finals.trim();
      }
      interimText = interim.trim();
      const preview = (finalText || interimText).trim();
      if (preview) {
        showStatus(`Listening… ${preview}`, { recording: true });
      }
    };

    recognition.onerror = (event) => {
      const err = event?.error || 'unknown';
      // Ignore benign errors while still listening; continuous mode can emit these.
      if (err === 'aborted' || err === 'no-speech') {
        return;
      }

      recognition._active = false;
      recognition._stopping = true;
      if (speechRecognition === recognition) speechRecognition = null;
      micBtn.classList.remove('btn-recording', 'd-none');
      stopBtn.classList.add('d-none');
      showStatus('');

      if (err === 'not-allowed' || err === 'service-not-allowed') {
        showAlert('Microphone access denied. Please type your message.', 'warning');
      } else if (err === 'network') {
        showAlert(
          'Speech recognition needs a network connection (Chrome). Check your connection or type your message.',
          'warning'
        );
      } else {
        showAlert('Could not use the microphone. Please try again or type your message.', 'warning');
      }
      endMicSession();
    };

    recognition.onend = async () => {
      // Chrome sometimes ends the session early — restart while user is still recording
      if (recognition._active && !recognition._stopping) {
        try {
          recognition.start();
          micBtn.classList.add('d-none');
          stopBtn.classList.remove('d-none');
          showStatus(
            finalText ? `Listening… ${finalText}` : 'Listening… speak, then press Stop',
            { recording: true }
          );
          return;
        } catch {
          recognition._active = false;
        }
      }

      recognition._active = false;
      if (speechRecognition === recognition) speechRecognition = null;
      micBtn.classList.remove('btn-recording', 'd-none');
      stopBtn.classList.add('d-none');

      // Include any leftover interim text if nothing was marked final yet
      const text = (finalText || interimText).trim();
      try {
        if (text) {
          await finishTranscribedText(text);
        } else if (recognition._stopping) {
          showAlert('No speech detected. Hold the mic a moment, speak, then press Stop.', 'warning');
          showStatus('');
        } else {
          showStatus('');
        }
      } finally {
        endMicSession();
      }
    };

    recognition.start();
    micBtn.classList.add('d-none');
    stopBtn.classList.remove('d-none');
    showStatus('Listening… speak, then press Stop', { recording: true });
  }

  async function startMediaRecorderTranscription() {
    if (!navigator.mediaDevices?.getUserMedia) {
      showAlert('Microphone is not supported in this browser. Please type your message.', 'warning');
      endMicSession();
      return;
    }

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recordedChunks = [];
    const mimeType = pickMimeType();
    mediaRecorder = mimeType
      ? new MediaRecorder(stream, { mimeType })
      : new MediaRecorder(stream);

    mediaRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        recordedChunks.push(event.data);
      }
    };

    mediaRecorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      micBtn.classList.remove('btn-recording', 'd-none');
      stopBtn.classList.add('d-none');
      showStatus('Transcribing…');

      const blob = new Blob(recordedChunks, {
        type: mediaRecorder.mimeType || 'audio/webm',
      });
      recordedChunks = [];
      mediaRecorder = null;

      try {
        if (!blob.size) {
          showAlert('No audio captured. Please try again or type your message.', 'warning');
          showStatus('');
          return;
        }

        const form = new FormData();
        form.append('audio', blob, 'recording.webm');
        if (lastLanguage) form.append('language', lastLanguage);
        const res = await fetch('/api/transcribe', { method: 'POST', body: form });
        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
          showAlert(data.error || 'Transcription failed. Please type your message.', 'warning');
          showStatus('');
          return;
        }

        await finishTranscribedText(data.text);
      } catch (err) {
        console.error(err);
        showAlert('Transcription failed. Please type your message instead.', 'warning');
        showStatus('');
      } finally {
        endMicSession();
      }
    };

    mediaRecorder.start();
    micBtn.classList.add('d-none');
    stopBtn.classList.remove('d-none');
    showStatus('Recording… speak, then press Stop', { recording: true });
  }

  async function startRecording() {
    clearAlerts();
    if (voiceCallActive) {
      showAlert('You are already speaking with Fatima. Press End speaking to finish.', 'secondary');
      return;
    }
    if (isCapturingAudio() || isLoading) return;

    unlockAudioPlayer();
    beginMicSession();

    // Prefer browser speech recognition — does not need Fish ASR credits
    if (SpeechRecognitionAPI) {
      try {
        startBrowserSpeechRecognition();
        return;
      } catch (err) {
        console.error(err);
        endMicSession();
        showAlert('Could not start speech recognition. Please type your message.', 'warning');
        return;
      }
    }

    // Safari / Firefox: record audio and send to Fish ASR
    try {
      await startMediaRecorderTranscription();
    } catch (err) {
      console.error(err);
      endMicSession();
      showAlert('Microphone access denied or unavailable. Please type your message.', 'warning');
    }
  }

  function stopRecording() {
    clearVoiceSilenceTimer();
    if (speechRecognition) {
      speechRecognition._stopping = true;
      speechRecognition._active = false;
      try {
        speechRecognition.stop();
      } catch {
        /* ignore */
      }
      return;
    }
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      mediaRecorder.stop();
    }
  }

  micBtn.addEventListener('click', startRecording);
  speakBtn?.addEventListener('click', toggleVoiceCall);
  stopBtn.addEventListener('click', stopRecording);

  endChatBtn.addEventListener('click', async () => {
    stopAllSpeech({ silent: true });
    clearAlerts();
    setLoading(true);
    try {
      const res = await fetch('/api/chat/end', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId }),
      });

      if (!res.ok && res.status !== 404) {
        const data = await res.json().catch(() => ({}));
        showAlert(data.error || 'Could not end chat. Please retry.', 'danger');
        return;
      }

      // Archive succeeded (or no active chat) — start a fresh session like a new visit.
      resetChatSession();
      messageInput.focus();
    } catch (err) {
      console.error(err);
      showAlert('Network error while ending chat. Please retry.', 'danger');
    } finally {
      setLoading(false);
    }
  });

  appendMessage('assistant', WELCOME_MESSAGE);
  // Warm greeting TTS in the background so Speak starts faster
  prefetchGreetings();
})();
