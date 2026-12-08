document.addEventListener('DOMContentLoaded', () => {
  // Support Tab indentation inside code editor textarea
  document.querySelectorAll('textarea.code-editor').forEach((editor) => {
    editor.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        editor.value = editor.value.substring(0, start) + '  ' + editor.value.substring(end);
        editor.selectionStart = editor.selectionEnd = start + 2;
      }
    });
  });

  // Copy webhook URL button
  document.querySelectorAll('[data-copy-target]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.getAttribute('data-copy-target');
      const el = document.getElementById(targetId);
      if (!el) return;
      const text = el.value || el.textContent || '';
      try {
        await navigator.clipboard.writeText(text.trim());
        const prev = btn.textContent;
        btn.textContent = 'Đã copy!';
        setTimeout(() => { btn.textContent = prev; }, 1400);
      } catch {
        // Ignore clipboard errors
      }
    });
  });

  // Confirm delete forms
  document.querySelectorAll('form[data-confirm]').forEach((form) => {
    form.addEventListener('submit', (e) => {
      const msg = form.getAttribute('data-confirm') || 'Bạn có chắc chắn?';
      if (!window.confirm(msg)) {
        e.preventDefault();
      }
    });
  });

  // Live Test Simulator on bot-detail page
  const simForm = document.getElementById('simulator-form');
  if (simForm) {
    simForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const botId = simForm.getAttribute('data-bot-id');
      const text = document.getElementById('sim-text').value;
      const senderId = document.getElementById('sim-sender').value;
      const codeEl = document.getElementById('bot-code-editor');
      const outEl = document.getElementById('sim-output');

      outEl.textContent = 'Đang chạy trong VM Sandbox...';
      try {
        const resp = await fetch(`/bots/${botId}/test`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            text,
            senderId,
            codeOverride: codeEl ? codeEl.value : undefined,
          }),
        });
        const data = await resp.json();
        outEl.textContent = JSON.stringify(data, null, 2);
      } catch (err) {
        outEl.textContent = 'Lỗi kết nối: ' + err.message;
      }
    });
  }
});
