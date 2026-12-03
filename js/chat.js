(function () {
  var API_URL = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
    ? 'http://localhost:3000/api/chat'
    : '/api/chat';

  // Safely render markdown bold/italic/newlines to HTML (HTML-escaped first to prevent XSS)
  function renderMarkdown(text) {
    var escaped = text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
    // Bold: **text**
    escaped = escaped.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    // Italic: *text* (single asterisk, not part of **)
    escaped = escaped.replace(/(?<!\*)\*(?!\*)([^*]+)(?<!\*)\*(?!\*)/g, '<em>$1</em>');
    // Newlines to <br>
    escaped = escaped.replace(/\n/g, '<br>');
    return escaped;
  }

  var sessionId = sessionStorage.getItem('chatSessionId');
  if (!sessionId) {
    sessionId = crypto.randomUUID();
    sessionStorage.setItem('chatSessionId', sessionId);
  }

  var history = [];

  var chatMessages = document.getElementById('chat-messages');
  var userInput = document.getElementById('user-input');
  var sendButton = document.getElementById('send-button');

  function scrollToBottom() {
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }

  function addMessage(content, isUser) {
    var messageDiv = document.createElement('div');
    messageDiv.className = 'message ' + (isUser ? 'user' : 'assistant');

    var messageContent = document.createElement('div');
    messageContent.className = 'message-content';

    var text = document.createElement('p');
    if (isUser) {
      text.textContent = content;
    } else {
      text.innerHTML = renderMarkdown(content);
    }
    messageContent.appendChild(text);

    messageDiv.appendChild(messageContent);
    chatMessages.appendChild(messageDiv);

    // iMessage-style read receipt: "Delivered" under the latest user bubble only
    if (isUser) {
      var old = chatMessages.querySelectorAll('.delivered');
      for (var i = 0; i < old.length; i++) old[i].remove();
      var delivered = document.createElement('div');
      delivered.className = 'delivered';
      delivered.textContent = 'Delivered';
      chatMessages.appendChild(delivered);
    }
    scrollToBottom();

    return text;
  }

  function createStreamingBubble() {
    var messageDiv = document.createElement('div');
    messageDiv.className = 'message assistant';

    var messageContent = document.createElement('div');
    messageContent.className = 'message-content';

    var text = document.createElement('p');
    messageContent.appendChild(text);
    messageDiv.appendChild(messageContent);
    chatMessages.appendChild(messageDiv);
    scrollToBottom();

    return text;
  }

  function addTypingIndicator() {
    var typingDiv = document.createElement('div');
    typingDiv.className = 'message assistant typing-indicator';
    typingDiv.id = 'typing-indicator';

    var typingContent = document.createElement('div');
    typingContent.className = 'message-content';

    var dots = document.createElement('div');
    dots.className = 'typing-dots';
    dots.innerHTML = '<span></span><span></span><span></span>';

    typingContent.appendChild(dots);
    typingDiv.appendChild(typingContent);
    chatMessages.appendChild(typingDiv);
    scrollToBottom();
  }

  function removeTypingIndicator() {
    var indicator = document.getElementById('typing-indicator');
    if (indicator) indicator.remove();
  }

  function setInputEnabled(enabled) {
    userInput.disabled = !enabled;
    sendButton.disabled = !enabled;
    if (enabled) userInput.focus();
  }

  function getLastMessages(count) {
    return history.slice(-count);
  }

  async function handleSend() {
    var message = userInput.value.trim();
    if (!message) return;

    if (handoff.drafting) {
      userInput.value = '';
      startHandoff(message);
      return;
    }
    if (handoff.active) {
      userInput.value = '';
      sendToOwner(message);
      return;
    }

    addMessage(message, true);
    userInput.value = '';
    history.push({ role: 'user', content: message });

    setInputEnabled(false);
    addTypingIndicator();

    try {
      var response = await fetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: sessionId,
          message: message,
          history: getLastMessages(8)
        })
      });

      if (response.status === 429) {
        removeTypingIndicator();
        addMessage("I'm getting a lot of questions right now. Please wait a moment and try again.", false);
        setInputEnabled(true);
        return;
      }

      if (!response.ok) {
        removeTypingIndicator();
        addMessage("Sorry, something went wrong. Please try again later.", false);
        setInputEnabled(true);
        return;
      }

      var contentType = response.headers.get('content-type') || '';

      if (contentType.includes('text/event-stream')) {
        var reader = response.body.getReader();
        var decoder = new TextDecoder();
        var bubble = null;
        var fullText = '';
        var buffer = '';

        while (true) {
          var result = await reader.read();
          if (result.done) break;

          buffer += decoder.decode(result.value, { stream: true });
          var lines = buffer.split('\n');
          buffer = lines.pop();

          for (var i = 0; i < lines.length; i++) {
            var line = lines[i].trim();
            if (!line.startsWith('data: ')) continue;

            var payload = line.slice(6);
            if (payload === '[DONE]') break;

            try {
              var parsed = JSON.parse(payload);
              if (parsed.text) {
                if (!bubble) {
                  removeTypingIndicator();
                  bubble = createStreamingBubble();
                }
                fullText += parsed.text;
                bubble.innerHTML = renderMarkdown(fullText);
                scrollToBottom();
              }
            } catch (e) {
              // Skip malformed SSE chunks
            }
          }
        }

        if (!bubble) {
          removeTypingIndicator();
          addMessage("Sorry, I couldn't generate a response. Please try again.", false);
        } else {
          history.push({ role: 'assistant', content: fullText });
          if (WANTS_UJJWAL_RE.test(message) && !/ping ujjwal live/i.test(fullText)) offerHandoff();
        }
      } else {
        var data = await response.json();
        removeTypingIndicator();
        var responseText = data.text || "Sorry, I couldn't generate a response.";
        addMessage(responseText, false);
        history.push({ role: 'assistant', content: responseText });
      }
    } catch (error) {
      console.error('Chat error:', error);
      removeTypingIndicator();
      addMessage("Sorry, I'm having trouble connecting. Please try again later.", false);
    } finally {
      setInputEnabled(true);
    }
  }

  // -------------------------------------------------------------------------
  // Live handoff: an agent summarizes the chat, emails Ujjwal a private reply
  // link, and his replies stream into this chat. Uses /api/handoff.
  // -------------------------------------------------------------------------

  var HANDOFF_URL = API_URL.replace(/\/api\/chat$/, '/api/handoff');
  var WANTS_UJJWAL_RE = /\b(talk|speak|chat|connect|get in touch)\b.*\b(ujjwal|him|human|real person|directly)\b|\b(is ujjwal (around|available|online)|can i (reach|contact) (him|ujjwal))\b/i;
  var POLL_FAST_MS = 3000;
  var POLL_SLOW_MS = 10000;
  var AWAY_AFTER_MS = 8 * 60 * 1000;
  var GIVE_UP_AFTER_MS = 30 * 60 * 1000;

  var handoffButton = document.getElementById('handoff-button');
  var handoffEnd = document.getElementById('handoff-end');

  var handoff = {
    active: false,
    id: null,
    lastId: 0,
    startedAt: 0,
    ownerJoined: false,
    awayNoted: false,
    timer: null,
    offered: false,
    drafting: false
  };

  var handoffBanner = document.getElementById('handoff-banner');
  var handoffBannerText = document.getElementById('handoff-banner-text');
  var BANNER = {
    idle: "<strong>Need Ujjwal right now?</strong> Tap <strong>Ping</strong> and send your name plus what it's about. He gets it instantly, and if he's free he'll jump into this chat live.",
    drafting: "<strong>You're messaging Ujjwal directly.</strong> Send your name and what it's about. Tap <strong>Cancel</strong> to go back to the assistant.",
    waiting: "<strong>Ujjwal has your message.</strong> Stay here and he'll pop in if he's free. Feel free to add more details meanwhile."
  };

  function setHandoffUi(state) {
    if (!handoffButton) return;
    handoffButton.classList.remove('drafting', 'waiting', 'live');
    handoffButton.disabled = state !== 'idle';
    handoffEnd.hidden = state === 'idle';
    handoffEnd.textContent = state === 'drafting' ? 'Cancel' : 'End';
    var label = { idle: 'Ping', drafting: 'Ping', starting: 'Pinging…', waiting: 'Waiting…', live: 'Ujjwal is here' }[state];
    handoffButton.querySelector('.handoff-label').textContent = label;
    if (state === 'drafting') handoffButton.classList.add('drafting');
    if (state === 'waiting' || state === 'starting') handoffButton.classList.add('waiting');
    if (state === 'live') handoffButton.classList.add('live');
    userInput.placeholder = { idle: 'iMessage', drafting: 'Your name + what it\'s about' }[state] || 'Message Ujjwal';

    var bannerState = state === 'starting' ? 'waiting' : state;
    if (handoffBanner) {
      handoffBanner.hidden = state === 'live';
      handoffBanner.classList.toggle('drafting', state === 'drafting');
      if (BANNER[bannerState]) handoffBannerText.innerHTML = BANNER[bannerState];
    }
  }

  function enterDraft() {
    if (handoff.active || handoff.drafting) return;
    handoff.drafting = true;
    setHandoffUi('drafting');
    userInput.disabled = false;
    sendButton.disabled = false;
    userInput.focus();
  }

  function cancelDraft() {
    handoff.drafting = false;
    setHandoffUi('idle');
    userInput.focus();
  }

  function addSystemNote(text) {
    var note = document.createElement('div');
    note.className = 'system-note';
    note.textContent = text;
    chatMessages.appendChild(note);
    scrollToBottom();
  }

  function createTrace() {
    var box = document.createElement('div');
    box.className = 'agent-trace';
    var head = document.createElement('div');
    head.className = 'trace-head';
    head.textContent = 'agent · reaching Ujjwal';
    box.appendChild(head);
    chatMessages.appendChild(box);
    scrollToBottom();
    return {
      step: function (text, state, ms) {
        var row = document.createElement('div');
        row.className = 'trace-step ' + state;
        var icon = document.createElement('span');
        icon.className = 'trace-icon';
        icon.textContent = state === 'done' ? '✓' : state === 'fail' ? '✕' : '●';
        var label = document.createElement('span');
        label.textContent = text;
        row.appendChild(icon);
        row.appendChild(label);
        if (ms != null) {
          var t = document.createElement('span');
          t.className = 'trace-ms';
          t.textContent = (ms / 1000).toFixed(1) + 's';
          row.appendChild(t);
        }
        box.appendChild(row);
        scrollToBottom();
        return row;
      },
      update: function (row, text, state) {
        row.className = 'trace-step ' + state;
        row.firstChild.textContent = state === 'done' ? '✓' : state === 'fail' ? '✕' : '●';
        row.children[1].textContent = text;
      }
    };
  }

  function addOwnerMessage(body) {
    var label = document.createElement('div');
    label.className = 'live-label';
    label.textContent = 'Ujjwal · live';
    chatMessages.appendChild(label);
    var bubble = addMessage(body, false);
    bubble.parentNode.parentNode.classList.add('owner');
    history.push({ role: 'assistant', content: '[Ujjwal, live] ' + body });
  }

  function offerHandoff() {
    if (handoff.active || handoff.offered || !handoffButton) return;
    handoff.offered = true;
    addSystemNote('Want the real Ujjwal? Tap "Ping" at the top right and send your name plus what it\'s about.');
  }

  async function startHandoff(firstMessage) {
    if (handoff.active) return;
    handoff.drafting = false;
    addMessage(firstMessage, true);
    setHandoffUi('starting');
    var trace = createTrace();
    var working = trace.step('Reading your message and emailing it to Ujjwal', 'pending');
    try {
      var res = await fetch(HANDOFF_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'start', sessionId: sessionId, history: history.slice(-20), message: firstMessage })
      });
      history.push({ role: 'user', content: firstMessage });
      var data = await res.json().catch(function () { return {}; });
      working.remove();
      (data.steps || []).forEach(function (s) {
        trace.step(s.step, s.ok === false ? 'fail' : 'done', s.ms);
      });
      if (!res.ok || !data.handoffId) {
        trace.step(data.error || "Couldn't reach Ujjwal right now", 'fail');
        setHandoffUi('idle');
        return;
      }
      if (data.resumed && firstMessage) {
        // Already had an open chat: deliver this message into it
        handoff.id = data.handoffId;
        sendToOwner(firstMessage, true);
      }
      if (data.resumed) trace.step('Reconnected to your open live chat', 'done');
      var wait = trace.step('Waiting for Ujjwal to join', 'pending');
      beginLive(data.handoffId, wait, trace);
    } catch (e) {
      working.remove();
      trace.step("Couldn't reach Ujjwal right now. Try again in a bit.", 'fail');
      setHandoffUi('idle');
    }
  }

  function beginLive(id, waitRow, trace) {
    handoff.active = true;
    handoff.id = id;
    handoff.lastId = 0;
    handoff.startedAt = Date.now();
    handoff.ownerJoined = false;
    handoff.awayNoted = false;
    handoff.waitRow = waitRow || null;
    handoff.trace = trace || null;
    sessionStorage.setItem('handoffId', id);
    setHandoffUi('waiting');
    userInput.disabled = false;
    sendButton.disabled = false;
    pollHandoff();
  }

  function stopLive(note) {
    clearTimeout(handoff.timer);
    handoff.active = false;
    handoff.id = null;
    sessionStorage.removeItem('handoffId');
    setHandoffUi('idle');
    if (note) addSystemNote(note);
  }

  async function pollHandoff() {
    if (!handoff.active) return;
    var elapsed = Date.now() - handoff.startedAt;
    try {
      var res = await fetch(HANDOFF_URL + '?h=' + encodeURIComponent(handoff.id) + '&after=' + handoff.lastId, {
        headers: { 'X-Session-Id': sessionId },
        cache: 'no-store'
      });
      if (res.status === 404) return stopLive('That live chat expired. You can ping Ujjwal again anytime.');
      var data = await res.json();
      (data.messages || []).forEach(function (m) {
        handoff.lastId = Math.max(handoff.lastId, m.id);
        if (m.author === 'owner') addOwnerMessage(m.body);
      });
      if (data.ownerOnline && !handoff.ownerJoined) {
        handoff.ownerJoined = true;
        if (handoff.waitRow && handoff.trace) handoff.trace.update(handoff.waitRow, 'Ujjwal joined the chat', 'done');
        else addSystemNote('Ujjwal joined the chat');
        setHandoffUi('live');
      } else if (!data.ownerOnline && handoff.ownerJoined) {
        setHandoffUi('waiting');
      } else if (data.ownerOnline) {
        setHandoffUi('live');
      }
      if (data.status === 'ended') return stopLive('Ujjwal ended the live chat. The assistant is back.');
    } catch (e) {
      // network blip: keep polling
    }
    if (!handoff.ownerJoined && !handoff.awayNoted && elapsed > AWAY_AFTER_MS) {
      handoff.awayNoted = true;
      addSystemNote("He might be away from his phone. Drop your email here and he'll get back to you, or keep waiting.");
    }
    if (!handoff.ownerJoined && elapsed > GIVE_UP_AFTER_MS) {
      return stopLive("Looks like Ujjwal couldn't make it live. Anything you sent here still reached him.");
    }
    var delay = document.hidden || (!handoff.ownerJoined && elapsed > AWAY_AFTER_MS) ? POLL_SLOW_MS : POLL_FAST_MS;
    handoff.timer = setTimeout(pollHandoff, delay);
  }

  async function sendToOwner(text, alreadyShown) {
    if (!alreadyShown) {
      addMessage(text, true);
      history.push({ role: 'user', content: text });
    }
    try {
      var res = await fetch(HANDOFF_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'message', handoffId: handoff.id, sessionId: sessionId, body: text })
      });
      if (res.status === 410 || res.status === 404) {
        stopLive('That live chat has ended. The assistant is back.');
      } else if (!res.ok) {
        var data = await res.json().catch(function () { return {}; });
        addSystemNote(data.error || "That didn't send. Try again.");
      } else {
        var data2 = await res.json();
        if (data2.message) handoff.lastId = Math.max(handoff.lastId, data2.message.id);
      }
    } catch (e) {
      addSystemNote("That didn't send. Check your connection and try again.");
    }
  }

  if (handoffButton) {
    handoffButton.addEventListener('click', enterDraft);
    handoffEnd.addEventListener('click', async function () {
      if (handoff.drafting) return cancelDraft();
      var id = handoff.id;
      stopLive('You ended the live chat. The assistant is back.');
      if (id) {
        fetch(HANDOFF_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'end', handoffId: id, sessionId: sessionId })
        }).catch(function () {});
      }
    });
    // Resume an open live chat after a page refresh
    var savedHandoff = sessionStorage.getItem('handoffId');
    if (savedHandoff) {
      addSystemNote('Reconnecting to your live chat with Ujjwal…');
      beginLive(savedHandoff);
    }
  }

  sendButton.addEventListener('click', handleSend);

  userInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  });

  window.addEventListener('load', function () {
    setTimeout(function () {
      addMessage("Hey! I'm Ujjwal's assistant. Ask me about his projects, experience, or what he's building. Need the real Ujjwal? Tap **Ping** at the top right.", false);
    }, 1000);
  });
})();
