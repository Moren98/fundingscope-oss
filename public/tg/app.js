/* Motor de farming — mini app. Vanilla, sin build.
 * Toda llamada a /api/* lleva Telegram.WebApp.initData en x-telegram-init-data; el servidor comprueba la firma.
 * Las acciones que mueven dinero piden Telegram.WebApp.showConfirm y llevan una idempotencyKey que se genera al
 * abrir el formulario y solo se renueva cuando el servidor ha contestado (si la red falla, el reintento usa la misma
 * clave y el servidor no ejecuta dos veces). */
(() => {
  'use strict';
  const TG = window.Telegram?.WebApp;
  const INIT = TG?.initData || '';
  const REFRESH_MS = 3000;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const VENUE_NAME = { risex: 'RISEx', txflow: 'TxFlow' };
  const PAUSE_WHY = {
    external_change: 'cambio en la posición externa',
    op_stuck: 'operación atascada sin recuperar',
    op_contaminated: 'operación que no se pudo retomar',
    op_forced_failed: 'operación forzada a fallida',
  };
  const STATUS = { hedged: 'CUBIERTO', incomplete: 'INCOMPLETO', failed: 'FALLIDO', unwound: 'DESHECHO', done: 'HECHO', error: 'ERROR' };

  const S = { state: null, assets: [], marks: new Map(), busy: false, timer: 0, dev: false };

  // ---------- utilidades ----------
  const uuid = () => {
    if (window.crypto?.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
  // Claves por formulario: solo se renuevan cuando el servidor contesta (ver keys.js).
  const KS = window.FsKeys.createKeyState(uuid);
  const qty = (x) => (x == null ? '—' : (Math.abs(x) < 1e-12 ? '0' : (x > 0 ? '+' : '') + Number(x.toFixed(6))));
  const usd = (x) => (x == null ? '—' : x.toLocaleString('es-ES', { maximumFractionDigits: 0 }) + ' $');
  const ago = (ts) => {
    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h`;
  };
  const haptic = (k) => { try { TG?.HapticFeedback?.notificationOccurred?.(k); } catch (e) { /* sin háptica */ } };

  function say(text) {
    if (TG?.showAlert && INIT) { try { TG.showAlert(text); return; } catch (e) { /* cae al alert */ } }
    window.alert(text);
  }
  function confirmDialog(text) {
    return new Promise((resolve) => {
      if (TG?.showConfirm && INIT) {
        try { TG.showConfirm(text, (ok) => resolve(Boolean(ok))); return; } catch (e) { /* cae al confirm del navegador */ }
      }
      resolve(window.confirm(text)); // solo en modo dev, fuera de Telegram
    });
  }

  // Devuelve { status, json } si el servidor contestó; lanza solo si la red falló.
  async function api(path, { method = 'GET', body } = {}) {
    const headers = {};
    if (INIT) headers['x-telegram-init-data'] = INIT;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store' });
    let json = null;
    try { json = await r.json(); } catch (e) { /* cuerpo vacío */ }
    return { status: r.status, json };
  }

  // ---------- puerta ----------
  function gate(title, text) {
    document.body.dataset.mode = 'gate';
    $('gateTitle').textContent = title;
    $('gateText').textContent = text;
    $('gate').hidden = false;
    $('app').hidden = true;
    $('nav').hidden = true;
  }
  function open() {
    document.body.dataset.mode = 'app';
    $('gate').hidden = true;
    $('app').hidden = false;
    $('nav').hidden = false;
    $('devTag').hidden = !S.dev;
  }

  // ---------- estado ----------
  async function refresh() {
    if (S.busy || document.hidden) return;
    S.busy = true;
    try {
      const r = await api('/api/state');
      if (r.status === 401) return gate('ACCESO DENEGADO', 'La sesión de Telegram no es válida o ha caducado. Cierra y vuelve a abrir el panel.');
      if (r.status !== 200) { $('stateNote').textContent = `Sin estado: ${r.json?.message ?? `HTTP ${r.status}`}`; return; }
      S.state = r.json;
      $('stateNote').textContent = `Actualizado ${new Date().toLocaleTimeString('es-ES')}`;
      drawState();
      drawSettings(false);
      drawManualPos();
      if (document.body.dataset.view === 'estado') refreshOperationHistory();
      if (SPREAD_VIEWS.has(document.body.dataset.view)) refreshSpread();
      if (document.body.dataset.view === 'farmeo') refreshFarming();
      if (document.body.dataset.view === 'carry') refreshCarry();
    } catch (e) {
      $('stateNote').textContent = 'Sin conexión con el motor; reintentando…';
    } finally {
      S.busy = false;
    }
  }

  function drawState() {
    const st = S.state;
    document.querySelectorAll('.makerOpt').forEach((el) => { el.hidden = !st.maker?.enabled; });
    const accounts = Object.values(st.venues);
    const allOk = accounts.every((a) => a.ok);
    const balance = accounts.reduce((sum, a) => sum + (a.accountValue ?? 0), 0);
    const p = st.pnl;
    const money = (x) => `${x > 0 ? '+' : ''}${x.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;
    $('ledger').innerHTML = `
      <div class="${allOk ? '' : 'down'}"><span>BALANCE TOTAL</span><b>${allOk ? esc(usd(balance)) : 'INCOMPLETO'}</b><small>RISEx + TxFlow</small></div>
      <div><span>PNL DEL FARMEO</span><b class="${p && p.totalUsd < 0 ? 'neg' : ''}">${p ? esc(money(p.totalUsd)) : '—'}</b>
      <small>${p?.sinceTs ? `desde ${esc(new Date(p.sinceTs).toLocaleDateString('es-ES'))}` : 'sin operaciones'}${p?.manual?.fills ? ` · incluye ${esc(String(p.manual.fills))} cierre(s) manual(es) de restos del bot` : ''}${p?.openLegs ? ` · ${esc(String(p.openLegs))} pata(s) abierta(s) a mercado` : ''}</small></div>
      <div><span>VOLUMEN DEL FARMEO</span><b>${p ? esc(usd(p.volumeUsd)) : '—'}</b><small>RISEx + TxFlow</small></div>
      <div><span>COSTE POR VOLUMEN</span><b>${p?.costBps == null ? '—' : `${esc(p.costBps.toFixed(2))} pb`}</b><small>negativo = ganancia</small></div>`
      + Object.entries(st.venues).map(([v, a]) => `
      <div class="${a.ok ? '' : 'down'}"><span>${esc(VENUE_NAME[v] ?? v)} · VALOR CUENTA</span>
      <b>${a.ok ? esc(usd(a.accountValue)) : 'SIN RESPUESTA'}</b>
      <small>${a.ok ? `mant. ${esc(usd(a.maintenanceUsed))}` : '✕ no responde'}</small></div>`).join('')
      + Object.entries(st.venues).map(([v, a]) => {
        const r = a.risk;
        const open = r?.unrealizedUsd;
        const pct = (x) => (x == null ? '—' : `${x.toLocaleString('es-ES', { maximumFractionDigits: 1 })} %`);
        const detail = !a.ok ? '✕ no responde' : !r.positions.length ? 'sin posición'
          : `${r.minLiqDistPct == null ? 'liquidación sin dato' : `liquidación a ${pct(r.minLiqDistPct)}`} · margen ${pct(r.marginPct)}${r.alarm ? ' ⚠' : ''}`;
        return `<div class="${a.ok ? '' : 'down'} ${r?.alarm ? 'alarm' : ''}"><span>${esc(VENUE_NAME[v] ?? v)} · PNL ABIERTO</span>
        <b class="${open < 0 ? 'neg' : ''}">${!a.ok ? 'SIN RESPUESTA' : open == null ? '—' : esc(money(open))}${r?.unrealizedPartial && open != null ? '*' : ''}</b>
        <small>${esc(detail)}</small></div>`;
      }).join('')
      + Object.keys(st.venues).map((v) => {
        const q = p?.venues?.[v];
        return `<div><span>${esc(VENUE_NAME[v] ?? v)} · PNL DEL FARMEO</span><b class="${q && q.totalUsd < 0 ? 'neg' : ''}">${q ? esc(money(q.totalUsd)) : '—'}</b>
        <small>${q ? `precio ${esc(money(q.priceUsd))} · comisiones ${esc(money(-q.feesUsd))} · funding ${esc(money(q.fundingUsd))}` : 'sin operaciones'}</small></div>`;
      }).join('');
    const openNow = accounts.map((a) => a.risk?.unrealizedUsd).filter((x) => x != null);
    $('pnlNote').textContent = (allOk && openNow.length === accounts.length ? `Suma de lo abierto: ${money(openNow.reduce((x, y) => x + y, 0))}. Si una pata pierde y la otra gana lo mismo, es normal: el par está cubierto. ` : '') + (p?.sinceTs
      ? `Precio ${money(p.priceUsd)} · comisiones −${p.feesUsd.toFixed(2)} $ · funding ${money(p.fundingUsd)}${p.openLegs ? ' · incluye la posición abierta a mercado' : ''}${p.markEstimated ? ' (sin precio actual de algún activo: usa su último fill)' : ''}. No cuenta depósitos, retiradas ni el valor de los puntos.`
      : '');
    $('boosts').innerHTML = (st.boosts ?? []).length ? `<div class="m-sect"><span>PROMOCIONES DE PUNTOS EN RISEX</span></div>${st.boosts.map((b) => `
      <div class="rem ${b.active ? 'due' : ''}"><b>${esc(b.asset)} +${esc(b.pct)} %</b> · ${b.active ? 'ACTIVA' : `empieza ${esc(new Date(b.startsAt).toLocaleDateString('es-ES'))}`}${b.endsAt ? ` · hasta ${esc(new Date(b.endsAt).toLocaleDateString('es-ES'))}` : ''}</div>`).join('')}` : '';
    $('reminders').innerHTML = (st.reminders ?? []).map((r) => `
      <div class="rem ${r.due ? 'due' : ''}">
        <div class="t">${r.due ? '⏰ ' : ''}<b>${esc(r.title)}</b> · ${esc(new Date(r.dueTs).toLocaleDateString('es-ES'))}</div>
        ${r.due ? `<pre>${esc(r.body)}</pre><div class="act"><button type="button" class="btn-sm" data-remdone="${esc(r.id)}">HECHO</button>
        <button type="button" class="btn-sm ghost" data-remsnooze="${esc(r.id)}">MAÑANA</button></div>` : ''}
      </div>`).join('');

    $('assets').innerHTML = st.assets.length ? st.assets.map(assetCard).join('')
      : '<div class="empty">NINGÚN ACTIVO EN USO</div>';

    $('ops').innerHTML = st.ops.length ? st.ops.map((o) => `
      <div class="op ${o.stuck ? 'stuck' : ''}">
        <div class="t"><b>${esc(o.asset)}</b> · ${esc(o.kind)} · ${esc(o.owner)} · ${o.stuck ? '<b>ATASCADA</b>' : 'en curso'}</div>
        <div class="m">${esc(o.step ?? o.status)} · hace ${esc(ago(o.updatedTs))} · ${esc(o.id)}</div>
        <div class="act">${o.stuck ? `<button type="button" class="btn-sm ghost" data-forcefail="${esc(o.id)}" data-asset="${esc(o.asset)}">FORZAR FALLO</button>` : ''}</div>
      </div>`).join('') : '<div class="empty">NINGUNA</div>';
  }

  let opHistoryAt = 0;
  let opHistoryBusy = false;
  async function refreshOperationHistory() {
    if (opHistoryBusy || Date.now() - opHistoryAt < 15_000) return;
    opHistoryBusy = true;
    try {
      const r = await api('/api/operations?limit=20');
      if (r.status !== 200) throw new Error(r.json?.message ?? `HTTP ${r.status}`);
      opHistoryAt = Date.now();
      const opened = new Set([...$('opHistory').querySelectorAll('details[open]')].map((x) => x.dataset.opId));
      const stamp = (ts) => new Date(ts).toLocaleString('es-ES', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const side = (x) => x === 'buy' ? 'COMPRAR' : 'VENDER';
      $('opHistory').innerHTML = r.json.operations.length ? r.json.operations.map((op) => {
        const events = [
          ...op.orders.map((x) => ({ ...x, label: `ORDEN ${VENUE_NAME[x.venue] ?? x.venue} · ${side(x.side)} ${qty(x.size)}${x.reduceOnly ? ' · solo reducir' : ''} · ${x.status === 'rejected' ? 'RECHAZADA' : 'ENVIADA'}` })),
          ...op.executorFills.map((x) => ({ ...x, label: `FILL EJECUTOR ${VENUE_NAME[x.venue] ?? x.venue} · ${side(x.side)} ${qty(x.qty)} a ${x.px} · comisión ${x.fee.toFixed(4)} $` })),
          ...op.venueFills.map((x) => ({ ...x, label: `FILL VENUE ${VENUE_NAME[x.venue] ?? x.venue} · ${side(x.side)} ${qty(x.qty)} a ${x.px} · comisión ${x.fee.toFixed(4)} $ · enlace ${x.link ?? 'sin dato'}` })),
        ].sort((a, b) => a.ts - b.ts);
        return `<details class="history-op" data-op-id="${esc(op.id)}"><summary><b>${esc(op.asset)}</b> · ${esc(op.kind)} · ${esc(op.status)} · ${esc(stamp(op.createdTs))}</summary>
          <div class="event">${esc(op.owner)} · ${esc(op.id)} · último paso: ${esc(op.step ?? '—')}</div>
          ${events.map((x) => `<div class="event">${esc(stamp(x.ts))} · ${esc(x.label)}</div>`).join('') || '<div class="event">Sin órdenes ni fills registrados</div>'}</details>`;
      }).join('') : '<div class="empty">NINGUNA</div>';
      $('opHistory').querySelectorAll('details').forEach((x) => { x.open = opened.has(x.dataset.opId); });
    } catch (e) {
      $('opHistory').innerHTML = `<div class="empty">SIN CRONOLOGÍA: ${esc(e.message)}</div>`;
    } finally { opHistoryBusy = false; }
  }

  $('reminders').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-remdone],[data-remsnooze]');
    if (!b) return;
    b.disabled = true;
    const done = b.dataset.remdone;
    try {
      const r = await api(`/api/reminders/${done ? 'done' : 'snooze'}`, { method: 'POST', body: { id: done ?? b.dataset.remsnooze } });
      if (r.status === 200 && S.state) { S.state.reminders = r.json.reminders; drawState(); }
      else b.disabled = false;
    } catch (err) {
      b.disabled = false;
    }
  });

  function assetCard(a) {
    const venues = ['risex', 'txflow'];
    const extOn = (v) => a[v].external != null && Math.abs(a[v].external) > 1e-12;
    const rows = venues.map((v) => `<tr><td>${esc(VENUE_NAME[v])}</td><td>${esc(qty(a[v].bot))}</td><td>${esc(qty(a[v].manual))}</td>
      <td class="${extOn(v) ? 'ext-on' : ''}">${esc(qty(a[v].external))}</td><td>${esc(qty(a[v].actual))}</td></tr>`).join('');
    const off = Math.abs(a.imbalance) > 1e-12;
    const offManual = Math.abs(a.imbalanceManual ?? 0) > 1e-12;
    const pause = a.paused ? `<div class="pause"><span class="stamp">EN PAUSA</span>
      <span class="why">${esc(PAUSE_WHY[a.paused.reason] ?? a.paused.reason)}</span>
      <button type="button" class="btn-sm" data-unpause="${esc(a.asset)}">REANUDAR</button></div>` : '';
    return `<div class="card ${a.paused ? 'paused' : ''}">
      <div class="head"><span class="sym">${esc(a.asset)}</span>
        <span class="imb ${off ? 'off' : ''}">DESCUADRE BOT<b>${esc(qty(a.imbalance))}</b></span>
        <span class="imb ${offManual ? 'off' : ''}">DESCUADRE MANUAL<b>${esc(qty(a.imbalanceManual ?? 0))}</b></span></div>
      <table class="pos"><thead><tr><th>VENUE</th><th>BOT</th><th>MANUAL</th><th>EXTERNA</th><th>REAL</th></tr></thead><tbody>${rows}</tbody></table>
      ${pause}</div>`;
  }

  // ---------- resultados ----------
  // money: acción que mueve dinero. Un 5xx no dice si se ejecutó: se pide revisar el estado, no se da por fallida.
  function showResult(box, r, okText, money = false) {
    const el = $(box);
    el.hidden = false;
    if (r.status === 200) {
      const res = r.json.result ?? r.json;
      const st = res?.status;
      let lines = okText;
      if (st) lines = `${okText}\nEstado: ${STATUS[st] ?? st}`;
      if (res?.filled != null) lines += `\nEjecutado: ${typeof res.filled === 'object' ? Object.entries(res.filled).map(([v, q]) => `${VENUE_NAME[v] ?? v} ${qty(q)}`).join(' · ') : qty(res.filled)}`;
      if (res?.remaining) lines += `\nQueda: ${Object.entries(res.remaining).map(([v, q]) => `${VENUE_NAME[v] ?? v} ${q}`).join(' · ')}`;
      if (res?.unhedged) lines += `\nDescubierto: ${VENUE_NAME[res.unhedged.venue] ?? res.unhedged.venue} ${res.unhedged.qty}`;
      const bad = st && st !== 'hedged' && st !== 'done';
      el.className = `result${bad ? ' err' : ''}`;
      el.innerHTML = `<span class="stamp">${bad ? 'REVISAR' : 'OK'}</span>${esc(lines)}`;
      haptic(bad ? 'warning' : 'success');
    } else if (money && r.status >= 500) {
      el.className = 'result err';
      el.innerHTML = `<span class="stamp">REVISAR</span>${esc(`Mira el estado: puede haberse ejecutado en parte.
${r.json?.message ?? `HTTP ${r.status}`}`)}`;
    } else {
      el.className = 'result err';
      el.innerHTML = `<span class="stamp">NO</span>${esc(r.json?.message ?? `HTTP ${r.status}`)}`;
      haptic('error');
    }
  }
  function netError(box) {
    const el = $(box);
    el.hidden = false;
    el.className = 'result err';
    el.innerHTML = '<span class="stamp">¿?</span>Sin respuesta del motor. Puede que se haya ejecutado: mira el estado antes de repetir (si repites, no se ejecuta dos veces).';
    haptic('error');
  }

  // ---------- acciones del estado ----------
  document.addEventListener('click', async (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    if (b.dataset.unpause) {
      const asset = b.dataset.unpause;
      if (!(await confirmDialog(`¿Reanudar ${asset}? Se acepta la posición externa actual como nueva referencia.`))) return;
      b.disabled = true;
      try {
        const r = await api('/api/unpause', { method: 'POST', body: { asset } });
        if (r.status !== 200) say(r.json?.message ?? `HTTP ${r.status}`);
      } catch (e) { /* el refresco mostrará el estado */ }
      b.disabled = false;
      refresh();
    } else if (b.dataset.forcefail) {
      const id = b.dataset.forcefail;
      if (!(await confirmDialog(`¿Marcar como FALLIDA la operación ${id.slice(0, 8)}… de ${b.dataset.asset}? No se envía ninguna orden; el activo queda en pausa hasta que lo revises y lo reanudes. OJO: si su orden pendiente llega a ejecutarse, al REANUDAR esa posición se acepta como EXTERNA (ni del bot ni manual).`))) return;
      const form = `ff:${id}`;
      const k = KS.begin(form);
      b.disabled = true;
      try {
        const r = await api('/api/op/force-fail', { method: 'POST', body: { opId: id, idempotencyKey: k } });
        KS.answered(form);
        if (r.status !== 200) say(r.status >= 500 ? `REVISAR · mira el estado. ${r.json?.message ?? `HTTP ${r.status}`}` : (r.json?.message ?? `HTTP ${r.status}`));
      } catch (e) {
        KS.failed(form); // se conserva la clave para el reintento
      }
      b.disabled = false;
      refresh();
    }
  });

  $('closeAll').addEventListener('click', async () => {
    if (!(await confirmDialog('¿CERRAR TODO LO DEL BOT? Se cierran todas las posiciones del bot en RISEx y TxFlow. Las manuales y las externas no se tocan.'))) return;
    const b = $('closeAll');
    b.disabled = true;
    b.textContent = 'CERRANDO…';
    try {
      const r = await api('/api/close-all', { method: 'POST', body: { idempotencyKey: KS.begin('closeAll') } });
      KS.answered('closeAll');
      let text;
      if (r.status === 200) {
        text = r.json.results.length
          ? r.json.results.map((x) => `${x.asset} ${x.owner}: ${STATUS[x.status] ?? x.status}${x.message ? ` (${x.message})` : ''}`).join('\n')
          : 'El bot no tenía posiciones abiertas.';
      } else if (r.status >= 500) text = `REVISAR · mira el estado: puede haberse cerrado en parte.
${r.json?.message ?? `HTTP ${r.status}`}`;
      else text = r.json?.message ?? `HTTP ${r.status}`;
      say(text);
    } catch (e) {
      KS.failed('closeAll');
      const t = 'Sin respuesta del motor. Mira el estado; si repites no se ejecuta dos veces.';
      say(t);
    }
    b.disabled = false;
    b.textContent = '■ CERRAR TODO LO DEL BOT';
    refresh();
  });

  // ---------- manual ----------
  const FORMS = { pair: 'fPair', leg: 'fLeg', close: 'fClose' };
  function showForm(m) {
    for (const [k, id] of Object.entries(FORMS)) $(id).hidden = k !== m;
    document.querySelectorAll('#mSeg button').forEach((x) => x.classList.toggle('on', x.dataset.m === m));
    KS.open(m); // clave nueva al abrir el formulario, salvo que haya una petición suya sin respuesta
    if (KS.isPending(m)) showPending(m);
    else $('mResult').hidden = true;
    notional();
  }
  $('mSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) showForm(b.dataset.m); });

  async function loadAssets() {
    try {
      const r = await api('/api/assets');
      if (r.status !== 200) return;
      S.assets = r.json.assets.map((a) => a.asset);
      for (const a of r.json.assets) S.marks.set(a.asset, a.risex.mark ?? a.txflow.mark);
      const opts = S.assets.map((a) => `<option value="${esc(a)}"${a === 'XAU' ? ' selected' : ''}>${esc(a)}</option>`).join('');
      document.querySelectorAll('.assetSel').forEach((s) => { s.innerHTML = opts; });
      notional();
      drawManualPos();
    } catch (e) { /* se reintenta al volver a la pestaña */ }
  }

  function notional() {
    for (const id of ['fPair', 'fLeg']) {
      const f = $(id);
      const mark = S.marks.get(f.asset.value);
      const size = Number(f.size.value);
      f.querySelector('[data-notional]').textContent = mark && size > 0 ? `≈ ${usd(size * mark)} por pata (precio ${mark.toFixed(2)})` : '';
    }
  }
  function drawManualPos() {
    const f = $('fClose');
    const a = S.state?.assets.find((x) => x.asset === f.asset.value);
    f.querySelector('[data-manualpos]').textContent = a
      ? `Manual: RISEx ${qty(a.risex.manual)} · TxFlow ${qty(a.txflow.manual)}` : 'Sin posición manual en este activo.';
  }
  for (const id of ['fPair', 'fLeg']) $(id).addEventListener('input', notional);
  $('fClose').addEventListener('change', drawManualPos);

  function showPending(m) {
    const el = $('mResult');
    el.hidden = false;
    el.className = 'result err';
    el.innerHTML = '<span class="stamp">PENDIENTE</span>La última petición de este formulario no tuvo respuesta. Mira el estado: si ya se ejecutó, al reenviar el servidor la rechaza como repetida; si no llegó, se ejecuta una sola vez.';
  }

  async function submitMoney(form, path, body, question, okText) {
    const m = form.dataset.form;
    if (!(await confirmDialog(question))) return;
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const r = await api(path, { method: 'POST', body: { ...body, idempotencyKey: KS.begin(m) } });
      KS.answered(m); // el servidor contestó (cualquier estado): la próxima es otra orden
      showResult('mResult', r, okText, true);
    } catch (e) {
      KS.failed(m); // sin respuesta: se conserva la clave aunque se cambie de pestaña o de formulario
      netError('mResult');
    }
    btn.disabled = false;
    refresh();
  }

  $('fPair').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    const size = Number(f.size.value);
    const longVenue = f.longVenue.value;
    const short = longVenue === 'risex' ? 'txflow' : 'risex';
    const maker = Boolean(f.maker?.checked) && Boolean(S.state?.maker?.enabled);
    submitMoney(f, maker ? '/api/manual/pair-maker' : '/api/manual/pair', { asset: f.asset.value, size, longVenue },
      `¿Abrir par ${f.asset.value} de ${size}? Largo en ${VENUE_NAME[longVenue]}, corto en ${VENUE_NAME[short]}.${maker ? ' Con pata MAKER en RISEx (post-only): puede tardar hasta ~1 min; lo que no se ejecute se cancela y lo ejecutado queda cubierto.' : ''}`, `Par ${f.asset.value} enviado${maker ? ' (maker)' : ''}.`);
  });
  $('fLeg').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    const body = { asset: f.asset.value, venue: f.venue.value, side: f.side.value, size: Number(f.size.value), tif: 'Ioc', reduceOnly: f.reduceOnly.checked };
    const what = `${body.side === 'buy' ? 'COMPRAR' : 'VENDER'} ${body.size} ${body.asset} en ${VENUE_NAME[body.venue]}`;
    submitMoney(f, '/api/manual/leg', body,
      `¿${what} (IOC)${body.reduceOnly ? ' (solo reducir)' : ''}? Pata suelta, sin cobertura.`, `Pata enviada: ${what}.`);
  });
  $('fClose').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    const maker = Boolean(f.maker?.checked) && Boolean(S.state?.maker?.enabled);
    submitMoney(f, maker ? '/api/manual/close-maker' : '/api/manual/close', { asset: f.asset.value },
      `¿Cerrar la posición MANUAL de ${f.asset.value} en los dos venues?${maker ? ' Con pata MAKER en RISEx primero; lo que no se ejecute se cierra a taker. Puede tardar hasta ~1 min.' : ''}`, `Cierre manual de ${f.asset.value} enviado${maker ? ' (maker)' : ''}.`);
  });

  // ---------- ajustes ----------
  let settingsDirty = false;
  function drawSettings(force) {
    const s = S.state?.settings;
    if (!s || (settingsDirty && !force)) return;
    const f = $('fSettings');
    const maxLev = S.state?.maxLeverage ?? 25;
    f.leverage.max = String(maxLev);
    const lbl = f.querySelector('[data-maxlev]');
    if (lbl) lbl.textContent = String(maxLev);
    f.leverage.value = s.leverage ?? '';
    f.maxLegNotionalUsd.value = s.maxLegNotionalUsd ?? '';
  }
  $('fSettings').addEventListener('input', () => { settingsDirty = true; });
  $('fSettings').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const btn = f.querySelector('button');
    btn.disabled = true;
    try {
      const r = await api('/api/settings', { method: 'POST', body: { leverage: Number(f.leverage.value), maxLegNotionalUsd: Number(f.maxLegNotionalUsd.value) } });
      if (r.status === 200) { settingsDirty = false; if (S.state) S.state.settings = r.json.settings; drawSettings(true); }
      showResult('sResult', r, 'Ajustes guardados.');
    } catch (err) {
      netError('sResult');
    }
    btn.disabled = false;
  });

  // ---------- oro: estrategia de arbitraje de spread ----------
  const WHY = {
    parada: 'PARADA · no abre nada', vigilando: 'VIGILANDO · espera que el spread entre en zona', ciclo_abierto: 'CICLO ABIERTO',
    en_pausa: 'ACTIVO EN PAUSA · no abre', libro_rest: 'LIBRO DE RISEx SIN CONFIRMAR (REST) · no abre ni cierra por banda hasta que vuelva el WebSocket', pausa_volatilidad: 'PAUSA POR VOLATILIDAD · libro ancho o salto de precio; no abre ni cierra por banda', mantenimiento: 'VENUE EN MANTENIMIENTO · no abre', datos_no_frescos: 'DATOS NO FRESCOS · no abre',
    datos_insuficientes: 'DATOS INSUFICIENTES · aún no hay horas mínimas', posicion_sin_ciclo: 'HAY POSICIÓN SIN CICLO REGISTRADO · no abre',
    ejecutor_ocupado: 'EJECUTOR OCUPADO · hay otra operación en el activo', espera_tras_fallo: 'ESPERA TRAS UN FALLO DE APERTURA', funding_en_contra: 'FUNDING EN CONTRA · no abre', ev_insuficiente: 'VALOR ESPERADO INSUFICIENTE · no abre', tope_diario: 'TOPE DIARIO DE COSTE ALCANZADO · no abre hasta mañana (UTC)',
  };
  const REASON = {
    objetivo: 'OBJETIVO', banda: 'BANDA', tope_perdida: 'TOPE PÉRDIDA', max_horas: 'MÁX. HORAS', parada: 'PARADA', cierre_externo: 'CIERRE EXTERNO',
    apertura_incompleta: 'APERTURA INCOMPLETA',
  };
  const DIR = { buyRisex: 'COMPRA RISEX / VENDE TXFLOW', sellRisex: 'VENDE RISEX / COMPRA TXFLOW' };
  const num = (x, d = 3) => (Number.isFinite(x) ? Number(x).toFixed(d) : '—');
  const pct = (x, d = 3) => (Number.isFinite(x) ? `${x > 0 ? '+' : ''}${Number(x).toFixed(d)} %` : '—');
  const dur = (sec) => {
    if (!Number.isFinite(sec)) return '—';
    if (sec < 90) return `${Math.round(sec)} s`;
    if (sec < 5400) return `${Math.round(sec / 60)} min`;
    return `${(sec / 3600).toFixed(1)} h`;
  };
  const when = (ts) => new Date(ts).toLocaleString('es-ES', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const SPREAD_VIEWS = new Set(['oro', 'control']);
  S.sp = null;
  S.spAsset = null;
  S.spBusy = false;

  async function refreshSpread() {
    if (S.spBusy) return;
    S.spBusy = true;
    try {
      const r = await api(`/api/spread${S.spAsset ? `?asset=${encodeURIComponent(S.spAsset)}` : ''}`);
      if (r.status === 404) { $('oroNote').textContent = 'La estrategia de spread no está activa en este motor.'; return; }
      if (r.status !== 200) { $('oroNote').textContent = `Sin estado de la estrategia: ${r.json?.message ?? `HTTP ${r.status}`}`; return; }
      S.sp = r.json.spread;
      S.spAsset = S.sp.asset;
      drawAssetPick(r.json.assets);
      drawOro();
      drawControl(false);
    } catch (e) {
      $('oroNote').textContent = 'Sin conexión con el motor; reintentando…';
    } finally {
      S.spBusy = false;
    }
  }

  function drawAssetPick(list) {
    const box = $('oroPick');
    box.hidden = list.length < 2;
    const sel = $('spAsset');
    if (list.length >= 2 && sel.options.length !== list.length) sel.innerHTML = list.map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('');
    sel.value = S.spAsset;
  }
  $('spAsset').addEventListener('change', (e) => { S.spAsset = e.target.value; S.sp = null; refreshSpread(); });

  // Histograma 24 h: barras + umbral de entrada + spread ahora. Todo con atributos SVG (la CSP no admite style en línea).
  function histSvg(h, thr, now) {
    if (!h) return '';
    const W = 320; const H = 90; const n = h.counts.length; const bw = W / n;
    const max = Math.max(1, ...h.counts);
    const x = (v) => Math.min(W, Math.max(0, (v - h.lo) / (h.hi - h.lo) * W));
    const bars = h.counts.map((c, i) => {
      const bh = c / max * (H - 6);
      const hot = Number.isFinite(thr) && h.lo + (i + 0.5) * (h.hi - h.lo) / n >= thr;
      return `<rect class="bar${hot ? ' hot' : ''}" x="${(i * bw + 0.5).toFixed(1)}" y="${(H - bh).toFixed(1)}" width="${(bw - 1).toFixed(1)}" height="${bh.toFixed(1)}"/>`;
    }).join('');
    const t = Number.isFinite(thr) ? `<line class="thr" x1="${x(thr).toFixed(1)}" x2="${x(thr).toFixed(1)}" y1="0" y2="${H}"/>` : '';
    const nowL = Number.isFinite(now) ? `<line class="nowline" x1="${x(now).toFixed(1)}" x2="${x(now).toFixed(1)}" y1="0" y2="${H}"/>` : '';
    return bars + t + nowL;
  }
  function sparkSvg(pts) {
    if (!pts || pts.length < 2) return '';
    const W = 320; const H = 96;
    const vals = pts.flatMap((p) => [p.buy, p.sell]);
    const lo = Math.min(...vals); const hi = Math.max(...vals);
    const span = hi > lo ? hi - lo : 1;
    const t0 = pts[0].ts; const tN = pts[pts.length - 1].ts; const dt = tN > t0 ? tN - t0 : 1;
    const line = (k) => pts.map((p) => `${((p.ts - t0) / dt * W).toFixed(1)},${(H - 4 - (p[k] - lo) / span * (H - 8)).toFixed(1)}`).join(' ');
    const zero = lo < 0 && hi > 0 ? `<line class="gridline" x1="0" x2="${W}" y1="${(H - 4 - (0 - lo) / span * (H - 8)).toFixed(1)}" y2="${(H - 4 - (0 - lo) / span * (H - 8)).toFixed(1)}"/>` : '';
    return `${zero}<polyline class="poly" points="${line('buy')}"/><polyline class="poly dash" points="${line('sell')}"/>`;
  }
  function progressSvg(cap, target) {
    const W = 320; const H = 14;
    const scale = Math.max(target * 1.25, cap ?? 0, 1e-9);
    const w = cap == null ? 0 : Math.min(W, Math.abs(cap) / scale * W);
    const tx = Math.min(W - 2, target / scale * W);
    return `<rect class="prog-bg" x="0.5" y="0.5" width="${W - 1}" height="${H - 1}"/>`
      + `<rect class="prog-fg${cap != null && cap < 0 ? ' neg' : ''}" x="1" y="1" width="${w.toFixed(1)}" height="${H - 2}"/>`
      + `<line class="prog-tgt" x1="${tx.toFixed(1)}" x2="${tx.toFixed(1)}" y1="0" y2="${H}"/>`;
  }

  function drawOro() {
    const sp = S.sp;
    if (!sp) return;
    const last = sp.last;
    const bd = sp.band;
    $('oroLive').innerHTML = bd ? `
      <div class="${sp.data.fresh ? '' : 'down'}"><span>DIFERENCIA RISEX − TXFLOW</span><b>${esc(num(bd.gap, 2))} USD</b><small>centro ${esc(num(bd.center, 2))} · horquilla ${esc(num(bd.widthBps, 1))} pb (máx. ${esc(sp.cfg.bandMaxWidthBps)})</small></div>
      <div class="${sp.data.fresh ? '' : 'down'}"><span>BANDAS</span><b>${esc(num(bd.low, 2))} / ${esc(num(bd.high, 2))}</b><small>bajo: largo RISEx · sobre: corto RISEx · resultado estimado del ciclo tras comisiones: ${esc(num(bd.expectedNetBps?.buyRisex, 1))} / ${esc(num(bd.expectedNetBps?.sellRisex, 1))} pb (abre desde −${esc(num(sp.cfg?.bandMaxCostBps, 1))})</small></div>
      <div><span>FUNDING (SESGO ${bd.bias ? 'ACTIVO' : 'apagado'})</span><b>${bd.fundedDirection ? (bd.fundedDirection === 'buyRisex' ? '▲RX financiada' : '▼RX financiada') : 'ninguna financiada'}</b><small>coste APR % ▲RX / ▼RX: ${esc(num(bd.fundingAprUsed?.buyRisex, 1))} / ${esc(num(bd.fundingAprUsed?.sellRisex, 1))} (negativo = cobramos)</small></div>` : `
      <div class="${sp.data.fresh ? '' : 'down'}"><span>COMPRAR RISEX / VENDER TXFLOW</span><b>${esc(pct(last?.buyRisexPct))}</b><small>umbral p${esc(sp.zones.percentile)}: ${esc(pct(sp.zones.buy))}</small></div>
      <div class="${sp.data.fresh ? '' : 'down'}"><span>VENDER RISEX / COMPRAR TXFLOW</span><b>${esc(pct(last?.sellRisexPct))}</b><small>umbral p${esc(sp.zones.percentile)}: ${esc(pct(sp.zones.sell))}</small></div>`;
    $('oroWhy').textContent = `${sp.asset} · ${WHY[sp.why] ?? sp.why} · datos ${num(sp.data.hours, 1)} h (${sp.data.fresh ? 'frescos' : 'NO frescos'})${sp.message ? ` · ${sp.message}` : ''}`;
    const fu = sp.funding;
    if (fu?.ok) {
      const c = fu.costAprPct;
      const side = (v) => `${v > 0 ? 'pagamos' : 'cobramos'} ${num(Math.abs(v), 1)} %`;
      $('oroFunding').textContent = `FUNDING (APR): RISEx ${pct(fu.risex.aprPct, 1)} (${num(fu.risex.perHourPct, 4)} %/h) · TxFlow ${pct(fu.txflow.aprPct, 1)} (${num(fu.txflow.perHourPct, 4)} %/h). Comprar RISEx: ${side(c.buyRisex)} · Vender RISEx: ${side(c.sellRisex)} · límite en contra ${fu.maxAdverseAprPct} %${fu.blocked ? ' · BLOQUEA LA ENTRADA' : ''}`;
    } else {
      $('oroFunding').textContent = `FUNDING: ${fu?.error ?? 'sin leer todavía'}${fu?.blocked ? ' · no abre sin conocerlo' : ''}`;
    }
    $('svgSpark').innerHTML = sparkSvg(sp.spark);
    $('svgHistBuy').innerHTML = histSvg(sp.zones.histogram.buy, sp.zones.buy, last?.buyRisexPct);
    $('svgHistSell').innerHTML = histSvg(sp.zones.histogram.sell, sp.zones.sell, last?.sellRisexPct);
    const ax = (h) => (h ? `<span>${esc(pct(h.lo, 2))}</span><span>${esc(pct(h.hi, 2))}</span>` : '');
    $('axisBuy').innerHTML = ax(sp.zones.histogram.buy);
    $('axisSell').innerHTML = ax(sp.zones.histogram.sell);

    const c = sp.cycle;
    $('oroCycle').innerHTML = c ? `<div class="cyc open">
        <div class="row"><span>${esc(DIR[c.direction] ?? c.direction)}</span><span>${c.status === 'closing' ? 'CERRANDO…' : esc(dur(c.ageS))}</span></div>
        <div class="row"><span>ENTRADA</span><span>${esc(pct(c.entrySpread))}</span></div>
        <div class="row"><span>SPREAD DE CIERRE AHORA</span><span>${esc(pct(c.closeSpread))}</span></div>
        <div class="row"><span>CAPTURADO → OBJETIVO</span><span>${esc(pct(c.capturedPp))} → ${esc(pct(c.targetCapturedPp))}</span></div>
        <svg viewBox="0 0 320 14" preserveAspectRatio="none" aria-hidden="true">${progressSvg(c.capturedPp, c.targetCapturedPp)}</svg>
        <div class="row"><span>RESULTADO SI CIERRA YA (con comisiones ${esc(num(sp.feesPct, 2))} %)</span><span>${esc(pct(c.pnlPct))}</span></div>
        <div class="row"><span>TAMAÑO</span><span>${esc(num(c.size, 4))} ${esc(sp.asset)}</span></div>
      </div>` : `<div class="empty">SIN CICLO ABIERTO${sp.nextSide ? ` · espera ${esc(sp.nextSide === 'buyRisex' ? 'COMPRAR RISEX' : 'VENDER RISEX')}` : ''}</div>`;

    const rs = sp.realSummary;
    $('oroRealSum').hidden = !rs || rs.cycles === 0;
    if (rs && rs.cycles) {
      $('oroRealSum').innerHTML = `<div class="row"><span>CICLOS REALES</span><span>${esc(rs.cycles)}</span></div>
        <div class="row"><span>PNL REAL (fills) · ESTIMADO</span><span>${esc(num(rs.realPnlUsd, 2))} $ · ${esc(num(rs.estPnlUsd, 2))} $</span></div>
        <div class="row"><span>PP REAL MEDIO · % COMISIONES</span><span>${esc(num(rs.avgRealCapturedPp))} · ${esc(num(rs.avgRealRecoveredPct, 0))}</span></div>
        <div class="row"><span>DESVÍO MEDIO REAL VS ESTIMADO</span><span>${esc(num(rs.avgSlippageBps, 1))} pb</span></div>`;
    }
    $('oroHistory').innerHTML = sp.cycles.length ? `<table class="tbl"><thead><tr><th>FIN</th><th>DIR.</th><th>PP REAL</th><th>PP EST.</th><th>PNL $ REAL</th><th>% COM.</th><th>DUR.</th><th>MOTIVO</th></tr></thead><tbody>${
      sp.cycles.map((x) => `<tr><td>${esc(when(x.exitTs))}</td><td>${x.direction === 'buyRisex' ? '▲RX' : '▼RX'}</td><td>${esc(num(x.realCapturedPp))}${x.realSource === 'executor' ? '*' : ''}</td><td>${esc(num(x.capturedPp))}</td><td>${esc(num(x.realPnlUsd, 2))}${x.realSource === 'executor' ? '*' : ''}</td><td>${esc(num(x.realRecoveredPct, 0))}</td><td>${esc(dur(x.durationS))}</td><td>${esc(REASON[x.reason] ?? x.reason)}</td></tr>`).join('')
    }</tbody></table><p class="m-note">PP = puntos porcentuales capturados sin comisiones: REAL con los fills registrados (px y comisión del ejecutor), EST. con el libro al decidir. PNL $ y % COM. son reales (comisiones incluidas).</p>` : '<div class="empty">AÚN SIN CICLOS</div>';

    const paperTable = (rows) => `<table class="tbl"><thead><tr><th>OBJ.</th><th>CICLOS</th><th>PP MEDIO</th><th>% COM.</th><th>DUR.</th><th>NETO PP</th></tr></thead><tbody>${
      (rows ?? []).map((r) => `<tr class="${r.open ? 'openrow' : ''}"><td>${esc(r.targetPct)} %${r.open ? ' ●' : ''}</td><td>${esc(r.cycles)}</td><td>${esc(num(r.avgCapturedPp))}</td><td>${esc(num(r.avgRecoveredPct, 0))}</td><td>${esc(dur(r.avgDurationS))}</td><td class="${r.netPp < 0 ? 'neg' : ''}">${esc(num(r.netPp, 2))}</td></tr>`).join('')
    }</tbody></table>`;
    const ev = sp.ev;
    const evLine = (d) => (d ? `${num(d.entry, 3)} + ${num(d.exitP, 3)} = ${num(d.expected, 3)} ${d.ok ? '≥' : '<'} ${num(ev.required, 3)}` : '—');
    const bandPaperTable = (rows) => (rows?.length ? `<div class="m-note">PAPER DE BANDAS (con latencia; SYM = simétrico, FUND = solo la dirección con funding)</div><div class="scrollx"><table class="tbl"><thead><tr><th>MODO</th><th>±PB</th><th>CICLOS</th><th>CIC./DÍA</th><th>NETO PB/CIC.</th><th>NETO PB/DÍA</th><th>VOL ×/DÍA</th><th>▲RX %</th><th>▼RX %</th></tr></thead><tbody>${
      rows.map((r) => `<tr class="${r.open ? 'openrow' : ''}"><td>${esc(r.mode)}${r.open ? ' ●' : ''}</td><td>${esc(r.halfBps)}</td><td>${esc(r.cycles)}</td><td>${esc(num(r.cyclesPerDay, 1))}</td><td class="${r.netBpsPerCycle < 0 ? 'neg' : ''}">${esc(num(r.netBpsPerCycle, 2))}</td><td class="${r.netBpsPerDay < 0 ? 'neg' : ''}">${esc(num(r.netBpsPerDay, 1))}</td><td>${esc(num(r.volumeXPerDay, 1))}</td><td>${esc(num(r.heldPct?.buyRisex, 0))}</td><td>${esc(num(r.heldPct?.sellRisex, 0))}</td></tr>`).join('')
    }</tbody></table></div>` : '');
    $('oroPaper').innerHTML = `<div class="m-note">REGLA PERCENTIL (SOLO ZONA)</div>${paperTable(sp.paper)}<div class="m-note">REGLA VALOR ESPERADO (ZONA + EV)</div>${paperTable(sp.paperEv)}${bandPaperTable(sp.bandPaper)}${ev ? `<div class="m-note">Valor esperado ahora (filtro ${ev.enabled ? 'ACTIVO' : 'apagado'}, P${esc(ev.percentile)} de salida, ${esc(ev.mode)}): ▲RX ${esc(evLine(ev.buy))} · ▼RX ${esc(evLine(ev.sell))}</div>` : ''}`;
    $('oroNote').textContent = `Paper: 5 objetivos × 2 reglas de entrada (percentil / percentil + valor esperado), sin órdenes, sin órdenes (● = ciclo virtual abierto). NETO PP = capturado − comisiones. Actualizado ${new Date().toLocaleTimeString('es-ES')}`;
  }

  // ---------- control de la estrategia ----------
  let spDirty = false;
  function drawControl(force) {
    const sp = S.sp;
    if (!sp) return;
    // useMaker solo vale si el motor lo tiene activado (FS_MAKER_ENABLED=1): si no, opera a taker y se dice
    const modeLabel = sp.cfg.useMaker && !sp.makerAvailable ? 'maker (desactivada en el motor) · opera a taker' : (sp.feeMode === 'maker' ? 'maker (RISEx post-only + cobertura taker en TxFlow)' : 'taker');
    $('ctlState').innerHTML = `<div class="big">${sp.enabled ? 'ACTIVA' : 'PARADA'} · ${esc(sp.asset)}</div>
      <div>${esc(WHY[sp.why] ?? sp.why)}</div>
      <div class="dim">Modo de ejecución: <b>${esc(modeLabel)}</b></div>
      <div class="dim">Comisiones ida y vuelta: ${esc(num(sp.feesPct, 4))} % (RISEx ${esc(sp.feeMode === 'maker' ? `maker ${sp.fees.risexMakerBps}` : `taker ${sp.fees.risexTakerBps}`)} pb + TxFlow taker ${esc(sp.fees.txflowTakerBps)} pb, ×2)${sp.cycle ? ' · las del ciclo abierto' : ''}</div>
      <div class="dim">Apalancamiento ${esc(sp.limits.leverage)}x · tope por pata ${esc(sp.limits.maxLegNotionalUsd ?? '—')} USD</div>
      ${sp.cycle ? `<div><b>Ciclo abierto:</b> ${esc(DIR[sp.cycle.direction])} · ${esc(dur(sp.cycle.ageS))}</div>` : ''}`;
    $('spStart').disabled = sp.enabled;
    $('spStop').disabled = !sp.enabled && !sp.cycle;
    if (spDirty && !force) return;
    const f = $('fSpread');
    for (const k of ['size', 'targetPct', 'percentile', 'minHours', 'maxCycleHours', 'maxLossPct', 'slippageAlertBps', 'maxAdverseFundingApr', 'bandWindowH', 'bandHalfBps', 'bandMaxWidthBps', 'bandTolBps', 'bandPersistS', 'bandMaxCostBps', 'bandFundingMinApr', 'bandUnfundedHalfBps']) f[k].value = sp.cfg[k] ?? '';
    f.bandFundingBias.checked = Boolean(sp.cfg.bandFundingBias);
    f.rule.value = sp.cfg.rule === 'bands' ? 'bands' : 'percentile';
    $('spRuleHint').textContent = sp.band ? 'Regla de bandas activa: objetivo, percentil de entrada, filtro de valor esperado y pata maker no se usan.' : 'Regla de percentiles activa: los cuatro campos de bandas no se usan.';
    f.closeOnMaxHours.checked = Boolean(sp.cfg.closeOnMaxHours);
    f.maxDailyCostUsd.value = sp.cfg.maxDailyCostUsd ?? 0;
    f.evFilter.checked = Boolean(sp.cfg.evFilter);
    f.evPercentile.value = sp.cfg.evPercentile;
    f.useMaker.checked = Boolean(sp.cfg.useMaker && sp.makerAvailable); // nunca «activo» con el motor desactivado
    f.useMaker.disabled = !sp.makerAvailable;
    $('spMakerHint').textContent = sp.makerAvailable ? (sp.cfg.rule === 'bands' ? 'Con bandas: al abrir y al cerrar por banda, orden post-only en RISEx (1 pb en vez de 3) cubierta a taker en TxFlow, viva mientras siga la banda; lo que no se cierre espera a la siguiente banda. ' : 'Al abrir y al cerrar al objetivo: orden post-only en RISEx cubierta a taker en TxFlow. ') + 'El tope de pérdida, el máximo de horas y «Parar» cierran siempre a taker.' : (sp.cfg.useMaker ? 'maker (desactivada en el motor, FS_MAKER_ENABLED=0): la estrategia opera a taker; tu preferencia queda guardada.' : 'Desactivada en el motor (FS_MAKER_ENABLED=0): la estrategia opera a taker.');
    updateNotional();
  }
  function updateNotional() {
    const mid = S.sp?.last?.mid;
    const size = Number($('fSpread').size.value);
    $('spNotional').textContent = mid && size > 0 ? `≈ ${usd(size * mid)} por pata · margen ≈ ${usd(size * mid / (S.sp.limits.leverage || 1))} por venue` : '';
  }
  $('fSpread').addEventListener('input', () => { spDirty = true; updateNotional(); });

  function spResult(r, okText, money = false) {
    showResult('ctlResult', r, okText, money);
    if (r.status === 200 && r.json?.spread) { S.sp = r.json.spread; drawOro(); drawControl(true); }
  }
  $('spStart').addEventListener('click', async () => {
    const sp = S.sp;
    if (!sp) return;
    if (!(await confirmDialog(`¿ARRANCAR la estrategia de spread de ${sp.asset}? Abrirá pares de ${sp.cfg.size} ${sp.asset} (≈ ${usd(sp.cfg.size * (sp.last?.mid ?? 0))} por pata) cuando el spread entre en zona, hasta que la pares.`))) return;
    const b = $('spStart');
    b.disabled = true;
    try {
      const r = await api('/api/spread/start', { method: 'POST', body: { asset: sp.asset, idempotencyKey: KS.begin('spStart') } });
      KS.answered('spStart');
      spResult(r, `Estrategia ${sp.asset} arrancada.`);
    } catch (e) {
      KS.failed('spStart');
      netError('ctlResult');
    }
    refreshSpread();
  });
  $('spStop').addEventListener('click', async () => {
    const sp = S.sp;
    if (!sp) return;
    const hasCycle = Boolean(sp.cycle);
    if (!(await confirmDialog(`¿PARAR la estrategia de ${sp.asset}? ${hasCycle ? 'PARAR = CERRAR: se cierra el ciclo abierto en los dos venues por el ejecutor.' : 'No hay ciclo abierto; solo se desactiva.'}`))) return;
    const b = $('spStop');
    b.disabled = true;
    try {
      const r = await api('/api/spread/stop', { method: 'POST', body: { asset: sp.asset, idempotencyKey: KS.begin('spStop') } });
      KS.answered('spStop');
      spResult(r, `Estrategia ${sp.asset} parada.`, true);
    } catch (e) {
      KS.failed('spStop');
      netError('ctlResult');
    }
    refreshSpread();
  });
  $('fSpread').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const btn = f.querySelector('button[type=submit]');
    btn.disabled = true;
    const body = { asset: S.spAsset, rule: f.rule.value, closeOnMaxHours: f.closeOnMaxHours.checked, evFilter: f.evFilter.checked, bandFundingBias: f.bandFundingBias.checked };
    if (S.sp?.makerAvailable) body.useMaker = f.useMaker.checked; // con el motor desactivado no se envía (se rechazaría y se perdería la preferencia)
    for (const k of ['bandWindowH', 'bandHalfBps', 'bandMaxWidthBps', 'bandTolBps', 'bandPersistS', 'bandMaxCostBps', 'bandFundingMinApr', 'bandUnfundedHalfBps', 'size', 'targetPct', 'percentile', 'minHours', 'maxCycleHours', 'maxLossPct', 'slippageAlertBps', 'maxAdverseFundingApr', 'evPercentile', 'maxDailyCostUsd']) body[k] = Number(f[k].value);
    try {
      const r = await api('/api/spread/config', { method: 'POST', body });
      if (r.status === 200) spDirty = false;
      showResult('cfgResult', r, 'Parámetros guardados.');
      if (r.status === 200 && r.json?.spread) { S.sp = r.json.spread; drawOro(); drawControl(true); }
    } catch (err) {
      netError('cfgResult');
    }
    btn.disabled = false;
  });

  // ---------- farmeo: fills y funding reales ----------
  S.farm = null;
  S.farmBusy = false;
  const money = (x, d = 2) => (Number.isFinite(x) ? `${x.toLocaleString('es-ES', { minimumFractionDigits: d, maximumFractionDigits: d })} $` : '—');
  const day = (ts) => (ts ? new Date(ts).toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit' }) : '—');

  async function refreshFarming() {
    if (S.farmBusy) return;
    S.farmBusy = true;
    try {
      const r = await api('/api/farming');
      if (r.status !== 200) { $('farmNote').textContent = `Sin datos de farmeo: ${r.json?.message ?? `HTTP ${r.status}`}`; return; }
      S.farm = r.json.farming;
      drawFarming();
    } catch (e) {
      $('farmNote').textContent = 'Sin conexión con el motor; reintentando…';
    } finally {
      S.farmBusy = false;
    }
  }

  function drawFarming() {
    const f = S.farm;
    if (!f) return;
    const per10k = (x) => (Number.isFinite(x) ? money(x) : '—');
    const t7 = f.total.d7;
    const tD = f.total.today;
    $('farmTotal').innerHTML = `
      <div><span>VOLUMEN HOY · 7 D</span><b>${esc(usd(tD.volume))}</b><small>7 d: ${esc(usd(t7.volume))}</small></div>
      <div><span>COSTE / 10 K$ · 7 D</span><b>${esc(per10k(t7.costPer10k))}</b><small>comisiones − funding · hoy ${esc(per10k(tD.costPer10k))}</small></div>
      <div><span>COSTE REAL / 10 K$ · 7 D</span><b>${esc(per10k(t7.realCostPer10k))}</b><small>con el PnL de precio · hoy ${esc(per10k(tD.realCostPer10k))}</small></div>
      <div><span>PNL DE PRECIO · 7 D</span><b>${esc(money(t7.pricePnl))}</b><small>${esc(t7.cycles.withReal)} ciclos con fills reales${t7.cycles.withoutReal ? ` · ${esc(t7.cycles.withoutReal)} sin cifras` : ''}</small></div>`;
    const row = (label, a, b, fmt) => `<tr><td>${esc(label)}</td><td>${esc(fmt(a))}</td><td>${esc(fmt(b))}</td></tr>`;
    $('farmVenues').innerHTML = Object.entries(f.venues).map(([v, x]) => `<div class="card">
      <div class="head"><span class="sym">${esc(VENUE_NAME[v] ?? v)}</span>
        <span class="imb">FILLS 7 D<b>${esc(x.d7.fills)}</b></span></div>
      <table class="pos"><thead><tr><th>CONCEPTO</th><th>HOY</th><th>7 D</th></tr></thead><tbody>
        ${row('VOLUMEN', x.today.volume, x.d7.volume, (n) => money(n, 0))}
        ${row('COMISIONES', x.today.fees, x.d7.fees, (n) => money(n))}
        ${x.fundingAvailable ? row('FUNDING (+cobrado)', x.today.funding, x.d7.funding, (n) => money(n)) : '<tr><td>FUNDING</td><td colspan="2" class="dim">sin endpoint en este venue</td></tr>'}
        ${row('COSTE NETO', x.today.netCost, x.d7.netCost, (n) => money(n))}
        ${row('COSTE / 10 K$', x.today.costPer10k, x.d7.costPer10k, (n) => (Number.isFinite(n) ? money(n) : '—'))}
      </tbody></table></div>`).join('');
    const cy = f.carry;
    $('farmCarry').innerHTML = cy ? `<div class="head"><span class="sym">CARRY DE FUNDING</span><span class="imb">ROTACIONES 7 D<b>${esc(cy.d7.rotations)}</b></span></div>
      <table class="pos"><thead><tr><th>CONCEPTO</th><th>HOY</th><th>7 D</th></tr></thead><tbody>
        ${row('POSICIONES CERRADAS', cy.today.positions, cy.d7.positions, (n) => String(n))}
        ${row('VOLUMEN', cy.today.volumeUsd, cy.d7.volumeUsd, (n) => money(n, 0))}
        ${row('FUNDING REAL (RISEX)', cy.today.fundingRealUsd, cy.d7.fundingRealUsd, (n) => money(n, 3))}
        ${row('FUNDING ESTIMADO', cy.today.fundingEstUsd, cy.d7.fundingEstUsd, (n) => `${money(n, 3)} est.`)}
        ${row('COMISIONES', cy.today.feesUsd, cy.d7.feesUsd, (n) => money(n, 3))}
        ${row('PNL DE PRECIO', cy.today.pricePnlUsd, cy.d7.pricePnlUsd, (n) => money(n, 3))}
        ${row('NETO DEL CARRY', cy.today.netUsd, cy.d7.netUsd, (n) => money(n, 3))}
      </tbody></table>` : '';
    const v = f.vip;
    $('farmVip').innerHTML = `
      <div class="row"><span>VOLUMEN 14 D (TXFLOW)</span><span>${esc(usd(v.volume14d))} / ${esc(usd(v.targetUsd))}</span></div>
      <svg class="vip-bar" viewBox="0 0 320 14" preserveAspectRatio="none" aria-hidden="true"><rect class="prog-bg" x="0.5" y="0.5" width="319" height="13"/><rect class="prog-fg" x="1" y="1" width="${(v.progress * 318).toFixed(1)}" height="12"/></svg>
      <div class="row"><span>PROGRESO · QUEDAN</span><span>${esc((v.progress * 100).toFixed(1))} % · ${esc(usd(v.remaining))}</span></div>
      ${v.partial ? `<div class="row"><span>HISTORIAL INCOMPLETO</span><span>desde ${esc(day(v.dataSince))}: la cifra es un mínimo</span></div>` : ''}`;
    $('farmNote').textContent = `Hoy = desde las 00:00 UTC. Volumen = todos los fills de la cuenta (también los hechos a mano en las webs). Coste neto = comisiones − funding cobrado. Coste real = coste neto − PnL de precio de los ciclos de spread con fills reales (una pérdida de precio lo sube, una ganancia lo baja). TxFlow solo entrega sus últimos 300 fills: el historial empieza cuando empezó el sondeo (${day(f.dataSince)}). Actualizado ${new Date().toLocaleTimeString('es-ES')}`;
  }

  // ---------- navegación ----------
  $('nav').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    document.body.dataset.view = b.dataset.view;
    document.querySelectorAll('#nav button').forEach((x) => x.classList.toggle('on', x === b));
    try { TG?.HapticFeedback?.selectionChanged?.(); } catch (err) { /* sin háptica */ }
    if (b.dataset.view === 'manual') { if (!S.assets.length) loadAssets(); showForm(document.querySelector('#mSeg .on')?.dataset.m ?? 'pair'); }
    if (b.dataset.view === 'ajustes') { settingsDirty = false; drawSettings(true); }
    if (SPREAD_VIEWS.has(b.dataset.view)) { spDirty = false; refreshSpread(); }
    if (b.dataset.view === 'farmeo') refreshFarming();
    if (b.dataset.view === 'estado') refreshOperationHistory();
    if (b.dataset.view === 'carry') { cyDirty = false; refreshCarry(); }
  });


  // ---------- carry de funding ----------
  S.cy = null;
  S.cyAsset = null;
  S.cyBusy = false;
  let cyDirty = false;
  const CY_WHY = {
    parada: 'PARADO · no abre nada', vigilando: 'VIGILANDO · espera carry suficiente', posicion_abierta: 'POSICIÓN ABIERTA', cerrando: 'CERRANDO LA POSICIÓN',
    en_pausa: 'ACTIVO EN PAUSA · no abre', mantenimiento: 'VENUE EN MANTENIMIENTO · no abre', datos_no_frescos: 'DATOS NO FRESCOS · no abre',
    datos_insuficientes: 'DATOS DE FUNDING INSUFICIENTES · aún no hay una hora de muestras', funding_ilegible: 'FUNDING ILEGIBLE · sin lectura de un venue desde hace más de 15 min',
    posicion_sin_estado: 'HAY POSICIÓN SIN ESTADO DE CARRY · no abre', ejecutor_ocupado: 'EJECUTOR OCUPADO · hay otra operación en el activo',
    espera_tras_fallo: 'ESPERA TRAS UN FALLO DE APERTURA', tope_diario: 'TOPE DIARIO DE COSTE ALCANZADO · no abre hasta mañana (UTC)',
    exclusion_spread: 'EXCLUSIÓN · la estrategia de spread está usando este activo',
  };
  const CY_ENTRY_WHY = {
    datos_insuficientes: 'faltan muestras', carry_bajo: 'media de 24 h por debajo del mínimo', carry_actual_en_contra: 'el carry actual va en contra',
    spread_entrada_malo: 'spread de entrada demasiado en contra', carry_insuficiente: 'el carry esperado no paga las comisiones', sin_spread: 'sin spread', otra_direccion: 'rotación: solo la misma dirección',
  };
  const CY_REASON = {
    rotacion: 'ROTACIÓN', giro_carry: 'GIRO DEL CARRY', tope_perdida_precio: 'TOPE PÉRDIDA PRECIO', max_dias: 'MÁX. DÍAS', parada: 'PARADA', cierre_externo: 'CIERRE EXTERNO',
    apertura_incompleta: 'APERTURA INCOMPLETA',
  };
  const CY_DIR = { buyRisex: 'LARGO RISEX / CORTO TXFLOW', sellRisex: 'CORTO RISEX / LARGO TXFLOW' };
  const apr = (x) => (Number.isFinite(x) ? `${x > 0 ? '+' : ''}${Number(x).toFixed(1)} %` : '—');
  const hhmm = (ts) => (ts ? new Date(ts).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }) : '—');
  const usd4 = (x) => (Number.isFinite(x) ? `${x.toLocaleString('es-ES', { minimumFractionDigits: 3, maximumFractionDigits: 3 })} $` : '—');

  async function refreshCarry() {
    if (S.cyBusy) return;
    S.cyBusy = true;
    try {
      const r = await api(`/api/carry${S.cyAsset ? `?asset=${encodeURIComponent(S.cyAsset)}` : ''}`);
      if (r.status === 404) { $('cyNote').textContent = 'La estrategia de carry no está activa en este motor.'; return; }
      if (r.status !== 200) { $('cyNote').textContent = `Sin estado del carry: ${r.json?.message ?? `HTTP ${r.status}`}`; return; }
      S.cy = r.json.carry;
      S.cyAsset = S.cy.asset;
      const list = r.json.assets;
      $('cyPick').hidden = list.length < 2;
      const sel = $('cyAssetSel');
      if (list.length >= 2 && sel.options.length !== list.length) sel.innerHTML = list.map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('');
      sel.value = S.cyAsset;
      drawCarry(false);
    } catch (e) {
      $('cyNote').textContent = 'Sin conexión con el motor; reintentando…';
    } finally {
      S.cyBusy = false;
    }
  }
  $('cyAssetSel').addEventListener('change', (e) => { S.cyAsset = e.target.value; S.cy = null; refreshCarry(); });

  function drawCarry(force) {
    const c = S.cy;
    if (!c) return;
    const f = c.funding;
    const modeLabel = c.cfg.useMaker && !c.makerAvailable ? 'maker (desactivada en el motor) · opera a taker' : (c.feeMode === 'maker' ? 'salidas no urgentes con pata maker' : 'taker');
    $('cyState').innerHTML = `<div class="big">${c.enabled ? 'ACTIVO' : 'PARADO'} · ${esc(c.asset)}</div>
      <div>${esc(CY_WHY[c.why] ?? c.why)}</div>
      ${c.message ? `<div class="dim">${esc(c.message)}</div>` : ''}
      <div class="dim">Ejecución: <b>${esc(modeLabel)}</b> · comisiones ida y vuelta ${esc(num(c.feesPct, 4))} %</div>
      <div class="dim">Próximo cobro de funding: RISEx ${esc(hhmm(f.nextRisex))} · TxFlow ${esc(hhmm(f.nextTxflow))}${f.windowOpen ? ' · <b>ventana de cierre abierta</b>' : ''}</div>
      ${c.exclusion ? '<div class="dim">Este activo está en uso por la estrategia de spread: páralas antes de arrancar el carry (y al revés).</div>' : ''}
      <div class="dim">APR ahora: RISEx ${esc(apr(f.risexApr))} · TxFlow ${esc(apr(f.txflowApr))} (positivo = los largos pagan)</div>`;
    const dirRows = ['buyRisex', 'sellRisex'].map((d) => {
      const x = f.directions[d];
      const e = c.entry?.[d];
      return `<tr><td>${esc(d === 'buyRisex' ? '▲ LARGO RX / CORTO TX' : '▼ CORTO RX / LARGO TX')}</td><td>${esc(apr(x.cur))}</td><td>${esc(apr(x.h24))}</td><td>${esc(apr(x.d7))}</td><td>${esc(apr(x.flip))}</td>
        <td>${e ? (e.ok ? 'CUMPLE' : esc(CY_ENTRY_WHY[e.why] ?? e.why ?? '—')) : '—'}</td></tr>`;
    }).join('');
    $('cyFunding').innerHTML = `<div class="scrollx"><table class="tbl"><thead><tr><th>CARRY NETO (APR)</th><th>AHORA</th><th>24 H</th><th>7 D</th><th>${esc(c.cfg.flipH)} H</th><th>ENTRADA</th></tr></thead><tbody>${dirRows}</tbody></table></div>
      <p class="m-note">Carry = lo que cobra el corto − lo que paga el largo. Decide con la media de 24 h (mín. ${esc(c.cfg.minApr)} %), nunca con el valor de ahora solo. ${esc(f.samples24)} muestras en 24 h.</p>`;
    const ev = c.entry && ['buyRisex', 'sellRisex'].map((d) => c.entry[d]).filter((e) => e && e.expected != null);
    $('cyEntry').innerHTML = ev?.length ? `<div class="cyc">${['buyRisex', 'sellRisex'].map((d) => {
      const e = c.entry[d];
      return e?.expected == null ? '' : `<div class="row"><span>${esc(d === 'buyRisex' ? '▲ RX' : '▼ RX')} · ESPERADO ${esc(c.cfg.expectedHoldH)} H</span><span>${esc(num(e.expected, 3))} % ${e.expected >= e.need ? '≥' : '<'} ${esc(num(e.need, 3))} % (spread entrada ${esc(num(e.entry, 3))} %)</span></div>`;
    }).join('')}</div>` : '';
    const p = c.position;
    $('cyPos').innerHTML = p ? `<div class="card">
      <div class="head"><span class="sym">${esc(CY_DIR[p.direction])}</span><span class="imb">${esc(p.status === 'closing' ? 'CERRANDO' : 'ABIERTA')}<b>${esc(dur(p.hours * 3600))}</b></span></div>
      <table class="pos"><tbody>
        <tr><td>TAMAÑO</td><td>${esc(p.size)} ${esc(c.asset)} · rotaciones ${esc(p.rotations)}</td></tr>
        <tr><td>FUNDING REAL RISEX</td><td>${p.fundingRealRisexAvailable ? `${esc(usd4(p.fundingRealRisexUsd))}` : 'aún sin pagos del venue'}</td></tr>
        <tr><td>FUNDING REAL TXFLOW</td><td>${p.fundingRealTxflowAvailable ? `${esc(usd4(p.fundingRealTxflowUsd))}` : 'sin pagos del venue (se estima)'}</td></tr>
        <tr><td>FUNDING ESTIMADO</td><td>${esc(usd4(p.fundingEstUsd))} <span class="dim">(solo donde el venue no da pagos: tipo × tamaño × mark · ESTIMADO)</span></td></tr>
        <tr><td>COMISIONES</td><td>${esc(usd4(p.feesUsd))}</td></tr>
        <tr><td>PNL DE PRECIO</td><td class="${p.pricePnlUsd < 0 ? 'neg' : ''}">${esc(usd4(p.pricePnlUsd))}</td></tr>
        <tr><td>NETO</td><td class="${p.netUsd < 0 ? 'neg' : ''}"><b>${esc(usd4(p.netUsd))}</b></td></tr>
        <tr><td>CUBIERTO</td><td>${esc(num(p.coveredPct, 0))} % de las comisiones de ida y vuelta${p.covered ? ' · <b>cubierto</b>' : ''}</td></tr>
        ${p.closing ? `<tr><td>CIERRE</td><td>${esc(CY_REASON[p.closing.reason] ?? p.closing.reason)}${p.closing.urgent ? ' (urgente)' : ''}</td></tr>` : ''}
      </tbody></table></div>` : '<div class="empty">SIN POSICIÓN ABIERTA</div>';
    const t = c.totals;
    $('cyTotals').innerHTML = `<div class="row"><span>POSICIONES CERRADAS · ROTACIONES</span><span>${esc(t.positions)} · ${esc(t.rotations)}</span></div>
      <div class="row"><span>VOLUMEN GENERADO</span><span>${esc(usd(t.volumeUsd))}</span></div>
      <div class="row"><span>FUNDING REAL · ESTIMADO</span><span>${esc(usd4(t.fundingRealUsd))} · ${esc(usd4(t.fundingEstUsd))}</span></div>
      <div class="row"><span>COMISIONES · PRECIO · NETO</span><span>${esc(usd4(t.feesUsd))} · ${esc(usd4(t.pricePnlUsd))} · <b>${esc(usd4(t.netUsd))}</b></span></div>`;
    $('cyHistory').innerHTML = c.history.length ? `<div class="scrollx"><table class="tbl"><thead><tr><th>FIN</th><th>DIR.</th><th>H</th><th>FUND. R/E</th><th>COM.</th><th>PRECIO</th><th>NETO</th><th>MOTIVO</th></tr></thead><tbody>${
      c.history.map((x) => `<tr><td>${esc(when(x.exitTs))}</td><td>${x.direction === 'buyRisex' ? '▲RX' : '▼RX'}</td><td>${esc(num(x.hours, 1))}</td><td>${esc(num(x.fundingRealUsd, 3))}/${esc(num(x.fundingEstUsd, 3))}</td><td>${esc(num(x.feesUsd, 3))}</td><td>${esc(num(x.pricePnlUsd, 3))}</td><td class="${x.netUsd < 0 ? 'neg' : ''}">${esc(num(x.netUsd, 3))}</td><td>${esc(CY_REASON[x.reason] ?? x.reason)}</td></tr>`).join('')
    }</tbody></table></div>` : '<div class="empty">AÚN SIN POSICIONES CERRADAS</div>';
    $('cyPaper').innerHTML = `<div class="scrollx"><table class="tbl"><thead><tr><th>VARIANTE</th><th>POS.</th><th>HORAS</th><th>FUNDING</th><th>COM.</th><th>PRECIO</th><th>NETO</th><th>VOLUMEN</th></tr></thead><tbody>${
      c.paper.map((x) => `<tr class="${x.open ? 'openrow' : ''}"><td>${esc(x.label)}${x.open ? ' ●' : ''}</td><td>${esc(x.positions)}</td><td>${esc(num(x.hours, 1))}</td><td>${esc(num(x.fundingUsd, 3))}</td><td>${esc(num(x.feesUsd, 3))}</td><td>${esc(num(x.pricePnlUsd, 3))}</td><td class="${x.netUsd < 0 ? 'neg' : ''}">${esc(num(x.netUsd, 3))}</td><td>${esc(usd(x.volumeUsd))}</td></tr>`).join('')
    }</tbody></table></div>`;
    $('cyNote').textContent = `ESTIMADO = pago de funding calculado con tipo × tamaño × mark, solo donde el venue no da los pagos reales. Paper: 3 variantes virtuales con comisiones taker, sin órdenes. Actualizado ${new Date().toLocaleTimeString('es-ES')}`;
    $('cyStart').disabled = c.enabled;
    $('cyStop').disabled = !c.enabled && !c.position;
    if (cyDirty && !force) return;
    const g = $('fCarry');
    for (const k of ['size', 'minApr', 'expectedHoldH', 'feeSafety', 'maxEntryCostBps', 'flipH', 'flipApr', 'flipTakerApr', 'maxPriceLossPct', 'maxHoldD', 'maxDailyCostUsd']) g[k].value = c.cfg[k];
    g.rotate.checked = Boolean(c.cfg.rotate);
    g.closeOnMaxHold.checked = Boolean(c.cfg.closeOnMaxHold);
    g.useMaker.checked = Boolean(c.cfg.useMaker && c.makerAvailable);
    g.useMaker.disabled = !c.makerAvailable;
  }
  $('fCarry').addEventListener('input', () => { cyDirty = true; });
  function cyResult(r, okText) {
    showResult('cyResult', r, okText, true);
    if (r.status === 200 && r.json?.carry) { S.cy = r.json.carry; drawCarry(true); }
  }
  $('cyStart').addEventListener('click', async () => {
    const c = S.cy;
    if (!c) return;
    if (!(await confirmDialog(`¿ARRANCAR el carry de ${c.asset}? Abrirá un par de ${c.cfg.size} ${c.asset} cuando el carry medio de 24 h supere ${c.cfg.minApr} % APR y mantendrá la posición cobrando funding.`))) return;
    $('cyStart').disabled = true;
    try {
      const r = await api('/api/carry/start', { method: 'POST', body: { asset: c.asset, idempotencyKey: KS.begin('cyStart') } });
      KS.answered('cyStart');
      cyResult(r, `Carry ${c.asset} arrancado.`);
    } catch (e) {
      KS.failed('cyStart');
      netError('cyResult');
    }
    refreshCarry();
  });
  $('cyStop').addEventListener('click', async () => {
    const c = S.cy;
    if (!c) return;
    const hasPos = Boolean(c.position);
    if (!(await confirmDialog(`¿PARAR el carry de ${c.asset}? ${hasPos ? 'PARAR = CERRAR: se cierra la posición abierta en los dos venues por el ejecutor (a taker, sin esperar al cobro de funding) y se pierde el pago de la hora si aún no ha cobrado.' : 'No hay posición abierta.'}`))) return;
    $('cyStop').disabled = true;
    try {
      const r = await api('/api/carry/stop', { method: 'POST', body: { asset: c.asset, idempotencyKey: KS.begin('cyStop') } });
      KS.answered('cyStop');
      cyResult(r, `Carry ${c.asset} parado.`);
    } catch (e) {
      KS.failed('cyStop');
      netError('cyResult');
    }
    refreshCarry();
  });
  $('fCarry').addEventListener('submit', async (e) => {
    e.preventDefault();
    const g = e.target;
    const btn = g.querySelector('button[type=submit]');
    btn.disabled = true;
    const body = { asset: S.cyAsset, rotate: g.rotate.checked, closeOnMaxHold: g.closeOnMaxHold.checked };
    if (S.cy?.makerAvailable) body.useMaker = g.useMaker.checked;
    for (const k of ['size', 'minApr', 'expectedHoldH', 'feeSafety', 'maxEntryCostBps', 'flipH', 'flipApr', 'flipTakerApr', 'maxPriceLossPct', 'maxHoldD', 'maxDailyCostUsd']) body[k] = Number(g[k].value);
    try {
      const r = await api('/api/carry/config', { method: 'POST', body });
      if (r.status === 200) cyDirty = false;
      showResult('cyCfgResult', r, 'Parámetros guardados.');
      if (r.status === 200 && r.json?.carry) { S.cy = r.json.carry; drawCarry(true); }
    } catch (err) {
      netError('cyCfgResult');
    }
    btn.disabled = false;
  });

  setInterval(() => { $('clock').textContent = new Date().toLocaleTimeString('es-ES'); }, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

  // ---------- arranque ----------
  async function boot() {
    try { TG?.ready(); TG?.expand(); TG?.disableVerticalSwipes?.(); } catch (e) { /* fuera de Telegram */ }
    try { TG?.setHeaderColor?.('#100d08'); TG?.setBackgroundColor?.('#100d08'); } catch (e) { /* versión antigua */ }
    let r;
    try {
      r = await api('/api/state');
    } catch (e) {
      return gate(INIT ? 'SIN CONEXIÓN' : 'Ábrelo desde Telegram', INIT ? 'No se pudo contactar con el motor. Vuelve a abrir el panel.' : 'Este panel solo funciona dentro del Telegram del operador.');
    }
    if (r.status === 401 || r.status === 403) {
      return INIT
        ? gate('ACCESO DENEGADO', 'Este panel solo se abre desde el Telegram del operador.')
        : gate('Ábrelo desde Telegram', 'Este panel solo funciona dentro del Telegram del operador.');
    }
    if (r.status !== 200) return gate('MOTOR NO DISPONIBLE', r.json?.message ?? `HTTP ${r.status}`);
    S.dev = Boolean(r.json.dev) && !INIT;
    S.state = r.json;
    open();
    drawState();
    drawSettings(true);
    $('stateNote').textContent = `Actualizado ${new Date().toLocaleTimeString('es-ES')}`;
    S.timer = setInterval(refresh, REFRESH_MS);
    await loadAssets();
    // #farmeo / #oro / #control / #manual / #ajustes: solo una vista conocida; el hash nunca entra en un selector
    const view = location.hash.slice(1);
    const start = [...document.querySelectorAll('#nav button[data-view]')].find((b) => b.dataset.view === view);
    if (start) start.click();
  }
  boot();
})();
