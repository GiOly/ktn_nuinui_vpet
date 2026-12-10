/**
 * Overhead Todo Bubble Panel (exact dsh-pet interaction model):
 *   - Anchored above the pet and moves with it
 *   - Add todo with optional due date & 5-min step time picker
 *   - Incomplete first, nearest due first; completed turns green + strikethrough
 *   - Two-click delete confirmation to prevent accidental clicks
 */

export function createTodoPanel({ container, api, petId = 'main', onVisibilityChange, onFocusRequest }) {
  let open = false;
  let todos = [];
  let pendingDeleteId = null;
  let deleteConfirmTimer = null;
  let submitting = false;

  container.innerHTML = `
    <div class="todo-header">
      <span>📋 待办事项</span>
      <button type="button" class="todo-close" title="关闭">✕</button>
    </div>
    <form class="todo-form">
      <input type="text" class="todo-input" placeholder="记点什么，制作人？" maxlength="100" />
      <div class="todo-due-row">
        <input type="datetime-local" class="todo-due" step="300" />
        <button type="button" class="todo-clear-due" title="清除截止时间">无期限</button>
        <button type="submit" class="todo-add-btn">添加</button>
      </div>
    </form>
    <div class="todo-error" hidden></div>
    <ul class="todo-list"></ul>
  `;

  const closeBtn = container.querySelector('.todo-close');
  const form = container.querySelector('.todo-form');
  const input = container.querySelector('.todo-input');
  const dueInput = container.querySelector('.todo-due');
  const clearDueBtn = container.querySelector('.todo-clear-due');
  const addBtn = container.querySelector('.todo-add-btn');
  const errEl = container.querySelector('.todo-error');
  const listEl = container.querySelector('.todo-list');

  function formatDue(iso, done = false) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const overdue = !done && d.getTime() < Date.now();
    return `${overdue ? '⚠️ ' : '⏰ '}${m}-${day} ${hh}:${mm}`;
  }

  function showError(msg) {
    if (!msg) {
      errEl.hidden = true;
      errEl.textContent = '';
      return;
    }
    errEl.hidden = false;
    errEl.textContent = msg;
  }

  function disarmDeleteButtons() {
    if (deleteConfirmTimer) {
      clearTimeout(deleteConfirmTimer);
      deleteConfirmTimer = null;
    }
    pendingDeleteId = null;
    listEl.querySelectorAll('.todo-del[data-armed="true"]').forEach((btn) => {
      btn.dataset.armed = 'false';
      btn.classList.remove('armed');
      btn.textContent = '×';
    });
  }

  function render() {
    const prevScrollTop = listEl.scrollTop;
    listEl.innerHTML = '';
    if (!todos.length) {
      const empty = document.createElement('li');
      empty.className = 'todo-empty';
      empty.textContent = '目前没有待办，轻松一下吧♪';
      listEl.appendChild(empty);
      return;
    }

    for (const item of todos) {
      const li = document.createElement('li');
      li.className = `todo-item${item.done ? ' is-done' : ''}`;

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = Boolean(item.done);
      cb.addEventListener('change', async () => {
        await api.updateTodo(item.id, { done: cb.checked });
        await reload();
      });

      const body = document.createElement('div');
      body.className = 'todo-item-body';
      const txt = document.createElement('span');
      txt.className = 'todo-item-text';
      txt.textContent = item.text;
      body.appendChild(txt);
      if (item.dueAt) {
        const due = document.createElement('span');
        due.className = 'todo-item-due';
        due.textContent = formatDue(item.dueAt, Boolean(item.done));
        body.appendChild(due);
      }

      const isArmed = pendingDeleteId === item.id;
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.dataset.armed = isArmed ? 'true' : 'false';
      delBtn.className = `todo-del${isArmed ? ' armed' : ''}`;
      delBtn.textContent = isArmed ? '确认?' : '×';
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (delBtn.dataset.armed !== 'true' || pendingDeleteId !== item.id) {
          disarmDeleteButtons();
          pendingDeleteId = item.id;
          delBtn.dataset.armed = 'true';
          delBtn.classList.add('armed');
          delBtn.textContent = '确认?';
          deleteConfirmTimer = setTimeout(() => {
            disarmDeleteButtons();
          }, 2600);
          return;
        }
        disarmDeleteButtons();
        await api.deleteTodo(item.id);
        await reload();
      });

      li.append(cb, body, delBtn);
      listEl.appendChild(li);
    }

    listEl.scrollTop = prevScrollTop;
  }

  async function reload() {
    try {
      todos = (await api.listTodos()) || [];
      render();
    } catch {
      // Ignore transient errors
    }
  }

  async function requestFocus(opts = {}) {
    if (typeof onFocusRequest === 'function') {
      await onFocusRequest(opts);
      return;
    }
    if (typeof api.setFocusable === 'function') {
      await api.setFocusable({ petId, focusable: true, focus: true, ...opts });
      return;
    }
    api.requestKeyboardFocus?.(petId);
  }

  async function focusInputAfterReady() {
    try {
      await requestFocus();
    } catch {
      // Ignore focus errors
    }
    if (!open) return;
    input.focus();
    requestAnimationFrame(() => {
      if (open && document.activeElement !== input) input.focus();
    });
  }

  function setOpen(next) {
    const nextOpen = Boolean(next);
    if (nextOpen === open) {
      if (open) {
        focusInputAfterReady();
      }
      return;
    }
    open = nextOpen;
    container.hidden = !open;
    showError('');
    if (!open) {
      disarmDeleteButtons();
    } else {
      reload();
    }
    onVisibilityChange?.(open);
    if (open) {
      focusInputAfterReady();
    }
  }

  // dsh-pet parity: click outside closes todo panel, EXCEPT clicking/dragging the pet keeps it open!
  document.addEventListener('pointerdown', (e) => {
    if (!open) return;
    if (container.contains(e.target)) return;
    if (typeof e.target?.closest === 'function' && e.target.closest('.pet-hitbox')) return;
    setOpen(false);
  });

  window.addEventListener('keydown', (e) => {
    if (open && e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    }
  });

  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(false);
  });

  clearDueBtn.addEventListener('click', () => {
    dueInput.value = '';
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submitting) return;
    showError('');
    const text = input.value.trim();
    if (!text) return;
    let dueAt = null;
    if (dueInput.value) {
      const dt = new Date(dueInput.value);
      if (dt.getTime() < Date.now() - 30_000) {
        showError('截止时间不能早于当前时刻哦！');
        return;
      }
      dueAt = dt.toISOString();
    }
    submitting = true;
    if (addBtn) addBtn.disabled = true;
    try {
      await api.addTodo({ text, dueAt });
      input.value = '';
      dueInput.value = '';
      await reload();
    } catch (err) {
      showError(err?.message || '添加失败');
    } finally {
      submitting = false;
      if (addBtn) addBtn.disabled = false;
    }
  });

  container.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    if (open && !e.target?.closest?.('.todo-close')) {
      requestFocus().catch(() => {});
    }
  });
  container.addEventListener('focusin', () => {
    if (open) requestFocus().catch(() => {});
  });

  return {
    isOpen: () => open,
    setOpen,
    toggle: () => setOpen(!open),
    focusInput: () => {
      if (open) input.focus();
    },
    setTodos(next) {
      todos = Array.isArray(next) ? next : [];
      if (open) render();
    }
  };
}
