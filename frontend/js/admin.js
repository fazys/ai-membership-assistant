(() => {
  const AUTH_KEY = 'membership_admin_basic';

  const loginView = document.getElementById('loginView');
  const adminView = document.getElementById('adminView');
  const loginForm = document.getElementById('loginForm');
  const loginError = document.getElementById('loginError');
  const adminAlert = document.getElementById('adminAlert');
  const refreshBtn = document.getElementById('refreshBtn');
  const logoutBtn = document.getElementById('logoutBtn');
  const editAppointmentForm = document.getElementById('editAppointmentForm');
  const editAppointmentError = document.getElementById('editAppointmentError');
  const viewToEditBtn = document.getElementById('viewToEditBtn');

  const viewModal = new bootstrap.Modal(document.getElementById('viewAppointmentModal'));
  const editModal = new bootstrap.Modal(document.getElementById('editAppointmentModal'));
  const viewChatModal = new bootstrap.Modal(document.getElementById('viewChatModal'));
  const viewErrorModal = new bootstrap.Modal(document.getElementById('viewErrorModal'));
  const resetErrorsBtn = document.getElementById('resetErrorsBtn');
  const errorsPrevBtn = document.getElementById('errorsPrevBtn');
  const errorsNextBtn = document.getElementById('errorsNextBtn');
  const errorsPagination = document.getElementById('errorsPagination');
  const errorsPageInfo = document.getElementById('errorsPageInfo');

  /** @type {Map<string, object>} */
  const appointmentsById = new Map();
  /** @type {Map<string, object>} */
  const chatHistoryById = new Map();
  /** @type {Map<string, object>} */
  const errorsById = new Map();
  /** @type {object[]} */
  let allErrors = [];
  let errorsPage = 1;
  const ERRORS_PAGE_SIZE = 20;
  let activeAppointmentId = null;

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getAuthHeader() {
    return sessionStorage.getItem(AUTH_KEY);
  }

  function setAuthHeader(username, password) {
    const token = btoa(`${username}:${password}`);
    sessionStorage.setItem(AUTH_KEY, `Basic ${token}`);
  }

  function clearAuth() {
    sessionStorage.removeItem(AUTH_KEY);
  }

  function showLogin(message) {
    adminView.classList.add('d-none');
    loginView.classList.remove('d-none');
    if (message) {
      loginError.textContent = message;
      loginError.classList.remove('d-none');
    } else {
      loginError.classList.add('d-none');
      loginError.textContent = '';
    }
  }

  function showAdmin() {
    loginView.classList.add('d-none');
    adminView.classList.remove('d-none');
    adminAlert.classList.add('d-none');
  }

  function cell(text) {
    const td = document.createElement('td');
    td.textContent = text == null || text === '' ? '—' : String(text);
    return td;
  }

  function statusBadge(status) {
    const span = document.createElement('span');
    const key = String(status || 'unknown').replace(/\s+/g, '_');
    span.className = `badge badge-status badge-${key}`;
    span.textContent = status || '—';
    return span;
  }

  function emptyRow(colspan, label) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = colspan;
    td.className = 'text-muted text-center';
    td.textContent = label;
    tr.appendChild(td);
    return tr;
  }

  function displayValue(value) {
    return value == null || value === '' ? '—' : String(value);
  }

  async function adminFetch(url, options = {}) {
    const auth = getAuthHeader();
    if (!auth) {
      throw Object.assign(new Error('Not authenticated'), { status: 401 });
    }

    const headers = {
      Authorization: auth,
      ...(options.headers || {}),
    };
    if (options.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(url, {
      ...options,
      headers,
    });

    if (res.status === 401) {
      throw Object.assign(new Error('Invalid credentials'), { status: 401 });
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    if (res.status === 204) return null;
    return res.json();
  }

  function appendDetailRow(container, label, value) {
    const dt = document.createElement('dt');
    dt.className = 'col-sm-4 text-muted';
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.className = 'col-sm-8';
    dd.textContent = displayValue(value);
    container.appendChild(dt);
    container.appendChild(dd);
  }

  function openViewModal(appointment) {
    activeAppointmentId = appointment.id;
    const body = document.getElementById('viewAppointmentBody');
    body.replaceChildren();
    appendDetailRow(body, 'ID', appointment.id);
    appendDetailRow(body, 'Name', appointment.name);
    appendDetailRow(body, 'Phone', appointment.phone);
    appendDetailRow(body, 'Email', appointment.email);
    appendDetailRow(body, 'Appointment date', appointment.appointmentDate || appointment.preferredDate);
    appendDetailRow(body, 'Language', appointment.language);
    appendDetailRow(body, 'Status', appointment.status);
    appendDetailRow(body, 'CRM status', appointment.crmStatus);
    appendDetailRow(body, 'CRM lead ID', appointment.crmLeadId);
    appendDetailRow(body, 'Conversation ID', appointment.conversationId);
    appendDetailRow(body, 'Created', appointment.createdAt);
    appendDetailRow(body, 'Updated', appointment.updatedAt);
    viewModal.show();
  }

  function openEditModal(appointment) {
    activeAppointmentId = appointment.id;
    editAppointmentError.classList.add('d-none');
    editAppointmentError.textContent = '';

    document.getElementById('editAppointmentId').value = appointment.id || '';
    document.getElementById('editName').value = appointment.name || '';
    document.getElementById('editPhone').value = appointment.phone || '';
    document.getElementById('editEmail').value = appointment.email || '';
    document.getElementById('editAppointmentDate').value =
      appointment.appointmentDate || appointment.preferredDate || '';
    document.getElementById('editLanguage').value = appointment.language || 'english';
    document.getElementById('editStatus').value = appointment.status || 'new';
    document.getElementById('editCrmStatus').value = appointment.crmStatus || '';
    document.getElementById('editCrmLeadId').value = appointment.crmLeadId || '';
    document.getElementById('editConversationId').value = appointment.conversationId || '';
    document.getElementById('editCreatedAt').value = appointment.createdAt || '';
    document.getElementById('editUpdatedAt').value = appointment.updatedAt || '';

    editModal.show();
  }

  async function handleDelete(appointment) {
    const ok = window.confirm(`Delete appointment for ${appointment.name || appointment.id}?`);
    if (!ok) return;

    try {
      await adminFetch(`/api/admin/appointments/${encodeURIComponent(appointment.id)}`, {
        method: 'DELETE',
      });
      await loadDashboard();
    } catch (err) {
      if (err.status === 401) {
        clearAuth();
        showLogin('Authentication failed. Please sign in again.');
        return;
      }
      adminAlert.textContent = err.message || 'Failed to delete appointment';
      adminAlert.classList.remove('d-none');
    }
  }

  function renderAppointments(appointments) {
    const body = document.getElementById('appointmentsBody');
    body.replaceChildren();
    appointmentsById.clear();

    if (!appointments?.length) {
      body.appendChild(emptyRow(4, 'No appointments yet'));
      return;
    }

    for (const a of appointments.slice().reverse()) {
      appointmentsById.set(a.id, a);
      const tr = document.createElement('tr');
      tr.appendChild(cell(a.name));
      tr.appendChild(cell(a.appointmentDate || a.preferredDate));
      const statusTd = document.createElement('td');
      statusTd.appendChild(statusBadge(a.status));
      tr.appendChild(statusTd);

      const actionsTd = document.createElement('td');
      actionsTd.className = 'text-end text-nowrap';
      actionsTd.innerHTML = `
        <div class="btn-group btn-group-sm" role="group" aria-label="Appointment actions">
          <button type="button" class="btn btn-outline-secondary" data-action="view" data-id="${escapeHtml(a.id)}">View</button>
          <button type="button" class="btn btn-outline-primary" data-action="edit" data-id="${escapeHtml(a.id)}">Edit</button>
          <button type="button" class="btn btn-outline-danger" data-action="delete" data-id="${escapeHtml(a.id)}">Delete</button>
        </div>
      `;
      tr.appendChild(actionsTd);
      body.appendChild(tr);
    }
  }

  function openViewChatModal(chat) {
    document.getElementById('viewChatMeta').textContent = chat.conversationId || chat.id || '';

    const details = document.getElementById('viewChatDetails');
    details.replaceChildren();
    appendDetailRow(details, 'Chat ID', chat.id);
    appendDetailRow(details, 'Conversation ID', chat.conversationId);
    appendDetailRow(details, 'Language', chat.language);
    appendDetailRow(details, 'Status', chat.status);
    appendDetailRow(details, 'Appointment ID', chat.appointmentId);
    appendDetailRow(details, 'Started', chat.startedAt);
    appendDetailRow(details, 'Ended', chat.endedAt);
    appendDetailRow(details, 'Messages', chat.messages?.length ?? 0);

    const thread = document.getElementById('viewChatMessages');
    thread.replaceChildren();

    const messages = Array.isArray(chat.messages) ? chat.messages : [];
    if (!messages.length) {
      const empty = document.createElement('p');
      empty.className = 'text-muted text-center mb-0';
      empty.textContent = 'No messages in this chat.';
      thread.appendChild(empty);
    } else {
      for (const msg of messages) {
        const bubble = document.createElement('div');
        const role = msg.role === 'assistant' ? 'assistant' : 'user';
        bubble.className = `admin-chat-bubble admin-chat-${role}`;
        bubble.textContent = msg.content || '';

        const meta = document.createElement('span');
        meta.className = 'admin-chat-meta';
        const bits = [role];
        if (msg.action) bits.push(msg.action);
        if (msg.createdAt) bits.push(msg.createdAt);
        meta.textContent = bits.join(' · ');
        bubble.appendChild(meta);
        thread.appendChild(bubble);
      }
    }

    viewChatModal.show();
  }

  async function handleDeleteChat(chat) {
    const ok = window.confirm(`Delete chat history for ${chat.conversationId || chat.id}?`);
    if (!ok) return;

    try {
      await adminFetch(`/api/admin/chat-history/${encodeURIComponent(chat.id)}`, {
        method: 'DELETE',
      });
      await loadDashboard();
    } catch (err) {
      if (err.status === 401) {
        clearAuth();
        showLogin('Authentication failed. Please sign in again.');
        return;
      }
      adminAlert.textContent = err.message || 'Failed to delete chat history';
      adminAlert.classList.remove('d-none');
    }
  }

  function renderChatHistory(chatHistory) {
    const body = document.getElementById('chatHistoryBody');
    body.replaceChildren();
    chatHistoryById.clear();

    if (!chatHistory?.length) {
      body.appendChild(emptyRow(4, 'No completed chats yet'));
      return;
    }

    for (const chat of chatHistory.slice().reverse()) {
      chatHistoryById.set(chat.id, chat);
      const tr = document.createElement('tr');
      tr.appendChild(cell(chat.conversationId || chat.id));
      tr.appendChild(cell(chat.messages?.length ?? 0));
      tr.appendChild(cell(chat.endedAt || chat.startedAt));

      const actionsTd = document.createElement('td');
      actionsTd.className = 'text-end text-nowrap';
      actionsTd.innerHTML = `
        <div class="btn-group btn-group-sm" role="group" aria-label="Chat history actions">
          <button type="button" class="btn btn-outline-secondary" data-action="view" data-id="${escapeHtml(chat.id)}">View</button>
          <button type="button" class="btn btn-outline-danger" data-action="delete" data-id="${escapeHtml(chat.id)}">Delete</button>
        </div>
      `;
      tr.appendChild(actionsTd);
      body.appendChild(tr);
    }
  }

  function openViewErrorModal(error) {
    const body = document.getElementById('viewErrorBody');
    body.replaceChildren();
    appendDetailRow(body, 'ID', error.id);
    appendDetailRow(body, 'Source', error.source);
    appendDetailRow(body, 'Message', error.message);
    appendDetailRow(body, 'Conversation ID', error.conversationId);
    appendDetailRow(body, 'Created', error.createdAt);

    const detailsBlock = document.getElementById('viewErrorDetailsBlock');
    const detailsEl = document.getElementById('viewErrorDetails');
    if (error.details != null && error.details !== '') {
      detailsBlock.classList.remove('d-none');
      detailsEl.textContent =
        typeof error.details === 'string' ? error.details : JSON.stringify(error.details, null, 2);
    } else {
      detailsBlock.classList.add('d-none');
      detailsEl.textContent = '';
    }

    viewErrorModal.show();
  }

  async function handleDeleteError(error) {
    const ok = window.confirm(`Delete error ${error.id}?`);
    if (!ok) return;

    try {
      await adminFetch(`/api/admin/errors/${encodeURIComponent(error.id)}`, {
        method: 'DELETE',
      });
      await loadDashboard();
    } catch (err) {
      if (err.status === 401) {
        clearAuth();
        showLogin('Authentication failed. Please sign in again.');
        return;
      }
      adminAlert.textContent = err.message || 'Failed to delete error';
      adminAlert.classList.remove('d-none');
    }
  }

  async function handleResetErrors() {
    if (!allErrors.length) {
      adminAlert.textContent = 'There are no errors to reset.';
      adminAlert.classList.remove('d-none');
      return;
    }

    const ok = window.confirm(`Reset all errors? This will permanently delete ${allErrors.length} records.`);
    if (!ok) return;

    try {
      await adminFetch('/api/admin/errors', { method: 'DELETE' });
      errorsPage = 1;
      await loadDashboard();
    } catch (err) {
      if (err.status === 401) {
        clearAuth();
        showLogin('Authentication failed. Please sign in again.');
        return;
      }
      adminAlert.textContent = err.message || 'Failed to reset errors';
      adminAlert.classList.remove('d-none');
    }
  }

  function updateErrorsPagination() {
    const total = allErrors.length;
    const totalPages = Math.max(1, Math.ceil(total / ERRORS_PAGE_SIZE));
    if (errorsPage > totalPages) errorsPage = totalPages;

    if (total <= ERRORS_PAGE_SIZE) {
      errorsPagination.classList.add('d-none');
      return;
    }

    errorsPagination.classList.remove('d-none');
    const start = (errorsPage - 1) * ERRORS_PAGE_SIZE + 1;
    const end = Math.min(errorsPage * ERRORS_PAGE_SIZE, total);
    errorsPageInfo.textContent = `Showing ${start}–${end} of ${total}`;
    errorsPrevBtn.disabled = errorsPage <= 1;
    errorsNextBtn.disabled = errorsPage >= totalPages;
  }

  function renderErrorsPage() {
    const body = document.getElementById('errorsBody');
    body.replaceChildren();
    errorsById.clear();

    if (!allErrors.length) {
      body.appendChild(emptyRow(3, 'No errors logged'));
      updateErrorsPagination();
      return;
    }

    const ordered = allErrors.slice().reverse();
    const start = (errorsPage - 1) * ERRORS_PAGE_SIZE;
    const pageItems = ordered.slice(start, start + ERRORS_PAGE_SIZE);

    for (const err of pageItems) {
      errorsById.set(err.id, err);
      const tr = document.createElement('tr');
      tr.appendChild(cell(err.source));
      tr.appendChild(cell(err.createdAt));

      const actionsTd = document.createElement('td');
      actionsTd.className = 'text-end text-nowrap';
      actionsTd.innerHTML = `
        <div class="btn-group btn-group-sm" role="group" aria-label="Error actions">
          <button type="button" class="btn btn-outline-secondary" data-action="view" data-id="${escapeHtml(err.id)}">View</button>
          <button type="button" class="btn btn-outline-danger" data-action="delete" data-id="${escapeHtml(err.id)}">Delete</button>
        </div>
      `;
      tr.appendChild(actionsTd);
      body.appendChild(tr);
    }

    updateErrorsPagination();
  }

  function renderErrors(errors) {
    allErrors = Array.isArray(errors) ? errors : [];
    const totalPages = Math.max(1, Math.ceil(allErrors.length / ERRORS_PAGE_SIZE));
    if (errorsPage > totalPages) errorsPage = totalPages;
    renderErrorsPage();
  }

  async function loadDashboard() {
    adminAlert.classList.add('d-none');
    try {
      const [appointmentsRes, historyRes, errorsRes] = await Promise.all([
        adminFetch('/api/admin/appointments'),
        adminFetch('/api/admin/chat-history'),
        adminFetch('/api/admin/errors'),
      ]);

      renderAppointments(appointmentsRes.appointments);
      renderChatHistory(historyRes.chatHistory);
      renderErrors(errorsRes.errors);
      showAdmin();
    } catch (err) {
      if (err.status === 401) {
        clearAuth();
        showLogin('Authentication failed. Please sign in again.');
        return;
      }
      adminAlert.textContent = err.message || 'Failed to load admin data';
      adminAlert.classList.remove('d-none');
      showAdmin();
    }
  }

  document.getElementById('appointmentsBody').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const appointment = appointmentsById.get(btn.dataset.id);
    if (!appointment) return;

    if (btn.dataset.action === 'view') openViewModal(appointment);
    if (btn.dataset.action === 'edit') openEditModal(appointment);
    if (btn.dataset.action === 'delete') handleDelete(appointment);
  });

  document.getElementById('chatHistoryBody').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const chat = chatHistoryById.get(btn.dataset.id);
    if (!chat) return;

    if (btn.dataset.action === 'view') openViewChatModal(chat);
    if (btn.dataset.action === 'delete') handleDeleteChat(chat);
  });

  document.getElementById('errorsBody').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const error = errorsById.get(btn.dataset.id);
    if (!error) return;

    if (btn.dataset.action === 'view') openViewErrorModal(error);
    if (btn.dataset.action === 'delete') handleDeleteError(error);
  });

  errorsPrevBtn.addEventListener('click', () => {
    if (errorsPage <= 1) return;
    errorsPage -= 1;
    renderErrorsPage();
  });

  errorsNextBtn.addEventListener('click', () => {
    const totalPages = Math.max(1, Math.ceil(allErrors.length / ERRORS_PAGE_SIZE));
    if (errorsPage >= totalPages) return;
    errorsPage += 1;
    renderErrorsPage();
  });

  resetErrorsBtn.addEventListener('click', () => handleResetErrors());

  viewToEditBtn.addEventListener('click', () => {
    const appointment = appointmentsById.get(activeAppointmentId);
    if (!appointment) return;
    viewModal.hide();
    openEditModal(appointment);
  });

  editAppointmentForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('editAppointmentId').value;
    if (!id) return;

    const saveBtn = document.getElementById('saveAppointmentBtn');
    saveBtn.disabled = true;
    editAppointmentError.classList.add('d-none');

    try {
      await adminFetch(`/api/admin/appointments/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: document.getElementById('editName').value.trim(),
          phone: document.getElementById('editPhone').value.trim(),
          email: document.getElementById('editEmail').value.trim(),
          appointmentDate: document.getElementById('editAppointmentDate').value,
          language: document.getElementById('editLanguage').value,
          status: document.getElementById('editStatus').value,
          crmStatus: document.getElementById('editCrmStatus').value.trim(),
          crmLeadId: document.getElementById('editCrmLeadId').value.trim(),
        }),
      });
      editModal.hide();
      await loadDashboard();
    } catch (err) {
      if (err.status === 401) {
        clearAuth();
        showLogin('Authentication failed. Please sign in again.');
        return;
      }
      editAppointmentError.textContent = err.message || 'Failed to save appointment';
      editAppointmentError.classList.remove('d-none');
    } finally {
      saveBtn.disabled = false;
    }
  });

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = document.getElementById('username').value.trim();
    const password = document.getElementById('password').value;
    setAuthHeader(username, password);
    try {
      await adminFetch('/api/admin/appointments');
      showAdmin();
      await loadDashboard();
    } catch (err) {
      clearAuth();
      showLogin(err.message || 'Invalid credentials');
    }
  });

  refreshBtn.addEventListener('click', () => loadDashboard());
  logoutBtn.addEventListener('click', () => {
    clearAuth();
    showLogin();
  });

  if (getAuthHeader()) {
    loadDashboard();
  } else {
    showLogin();
  }
})();
