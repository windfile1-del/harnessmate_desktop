export function mount({ container, bridge }) {
  if (!container) return () => {};
  const root = document.createElement('div');
  root.setAttribute('data-testid', 'remote-lite-page');
  root.style.cssText = 'padding:20px;font-family:system-ui,sans-serif;color:var(--text-primary,#e5e7eb);';
  container.appendChild(root);

  let disposed = false;

  const callRoute = async (routePath, method = 'GET', body) => {
    const base = `/api/v1/plugin-instances/${encodeURIComponent(bridge.instanceId)}/routes`;
    const res = await fetch(`${base}${routePath}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  };

  const render = async () => {
    if (disposed) return;
    try {
      const status = await callRoute('/status');
      if (disposed) return;
      const activeDevices = (status.pairedDevices || []).filter((d) => !d.revokedAt);
      root.innerHTML = `
        <h2 style="margin:0 0 8px;font-size:16px;">Remote Lite (External Peer Plugin)</h2>
        <p style="margin:0 0 14px;font-size:12px;opacity:0.75;">
          Instance: <code>${bridge.instanceId}</code> · Uses public ctx.auth + ctx.routes + remote.access.v1
        </p>
        <div style="margin-bottom:14px;">
          <button id="rl-create-pair" type="button" style="padding:6px 12px;border-radius:8px;cursor:pointer;">
            生成一次性配对码
          </button>
          ${
            status.activePairing
              ? `<span data-testid="remote-lite-code" style="margin-left:12px;font-family:monospace;font-size:18px;font-weight:700;">${status.activePairing.code}</span>`
              : ''
          }
        </div>
        <div>
          <h3 style="margin:0 0 8px;font-size:13px;">已配对设备 (${activeDevices.length})</h3>
          <ul style="list-style:none;padding:0;margin:0;display:grid;gap:8px;">
            ${
              activeDevices.length === 0
                ? '<li style="font-size:12px;opacity:0.65;">暂无已配对设备</li>'
                : activeDevices
                    .map(
                      (d) => `
                  <li style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;border:1px solid rgba(148,163,184,0.25);border-radius:8px;">
                    <span><strong>${d.deviceName}</strong> (${d.platform}) · <code>${d.id}</code></span>
                    <button data-revoke-id="${d.id}" type="button" style="padding:4px 8px;border-radius:6px;cursor:pointer;">撤销</button>
                  </li>`,
                    )
                    .join('')
            }
          </ul>
        </div>
      `;
      root.querySelector('#rl-create-pair')?.addEventListener('click', async () => {
        await callRoute('/pair/create', 'POST', {});
        await render();
      });
      for (const btn of root.querySelectorAll('[data-revoke-id]')) {
        btn.addEventListener('click', async () => {
          const id = btn.getAttribute('data-revoke-id');
          if (id) {
            await callRoute(`/devices/${encodeURIComponent(id)}`, 'DELETE');
            await render();
          }
        });
      }
    } catch (err) {
      if (!disposed) {
        root.textContent = `Remote Lite error: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  };

  void render();

  return () => {
    disposed = true;
    root.remove();
  };
}
