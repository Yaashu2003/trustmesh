const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const money = n => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const num = n => Number(n || 0).toLocaleString('en-IN');
const short = s => (s || '').length > 20 ? `${s.slice(0, 10)}…${s.slice(-6)}` : (s || '—');
const riskPct = v => `${Math.round(Number(v || 0) * 100)}%`;

const state = {
  focus: '',
  tab: 'decisions',
  graph: null,
  selected: null,
  searchTimer: 0,
  searchResults: [],
  umiEnabled: false,
  umiReachable: false,
  lastSim: null,
  lastReplay: null,
  lastDecision: null,
  trailRoot: '',
  trailHtml: '',
  decisionsById: new Map(),
  drunixEnabled: false,
  zoom: 1,
  panX: 0,
  panY: 0,
  isPanning: false,
  panStartX: 0,
  panStartY: 0,
  svgWidth: 780,
  svgHeight: 490,
};

async function api(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => element.classList.remove('show'), 3200);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function renderOverview(o) {
  state.drunixEnabled = !!o.ledger?.enabled;
  $('#service-status').textContent = `${o.umi?.enabled ? 'UMI gate enabled' : 'UMI settlement examples'} · ${state.drunixEnabled ? 'DRUNIX ledger live' : 'DRUNIX preview (local mode)'}`;
  $('#dataset-count').textContent = `${num(o.transactionCount)} payments indexed`;
  $('#metric-transactions').textContent = num(o.transactionCount);
  $('#metric-accounts').textContent = num(o.accountCount);
  $('#metric-screened').textContent = num(o.counters.screened);
  $('#metric-blocked').textContent = num(o.counters.blocked);
  $('#metric-stopped-amount').textContent = `${money(o.counters.stoppedAmount)} protected`;
  $('#review-tab-count').textContent = o.reviewCount;

  const driftBadge = $('#drift-tab-badge');
  if (driftBadge && o.drift) {
    driftBadge.textContent = o.drift.overallStatus === 'DRIFT_ALERT' ? 'DRIFT' : o.drift.overallStatus === 'MODERATE_SHIFT' ? 'SHIFT' : 'OK';
    driftBadge.style.background = o.drift.overallStatus === 'DRIFT_ALERT' ? '#fef2f2' : o.drift.overallStatus === 'MODERATE_SHIFT' ? '#fffbeb' : '#ecfdf5';
    driftBadge.style.color = o.drift.overallStatus === 'DRIFT_ALERT' ? '#b91c1c' : o.drift.overallStatus === 'MODERATE_SHIFT' ? '#b45309' : '#047857';
  }
}

function setOptions(results) {
  const list = $('#accounts-list');
  list.replaceChildren();
  for (const item of results) {
    const option = document.createElement('option');
    option.value = item.id;
    option.label = `${item.label} · ${item.bank} · ${item.vpa || item.type}`;
    list.append(option);
  }
}

const verdictClass = v => v === 'APPROVE' ? 'approve' : v === 'HOLD' ? 'hold' : 'block';
const verdictVerb = v => v === 'APPROVE' ? 'APPROVED (Cleared Before Settlement)' : v === 'HOLD' ? 'HELD FOR ANALYST REVIEW' : 'BLOCKED BEFORE SETTLEMENT';

/* ==================== INTERACTIVE KNOWLEDGE GRAPH ==================== */

function colorFor(n) {
  if (n.type === 'merch') return '#10b981';
  if (n.type === 'dev' || n.type === 'sim') return '#8b5cf6';
  const risk = Number(n.risk || 0);
  return risk > 0.72 ? '#dc2626' : risk > 0.38 ? '#f59e0b' : '#3b82f6';
}

function layoutNodes(data, width, height) {
  const nodes = data.nodes || [];
  const focus = nodes.find(n => n.id === data.focus) || nodes[0];
  const cx = width / 2;
  const cy = height / 2;
  const pos = new Map();
  if (!focus) return pos;

  pos.set(focus.id, { x: cx, y: cy });
  const linked = new Map();
  for (const e of [...data.edges, ...data.relationships]) {
    if (!linked.has(e.source)) linked.set(e.source, []);
    if (!linked.has(e.target)) linked.set(e.target, []);
    linked.get(e.source).push(e.target);
    linked.get(e.target).push(e.source);
  }

  const remaining = nodes.filter(n => n.id !== focus.id);
  const isPeripheral = n => n.type === 'dev' || n.type === 'sim';
  const core = remaining.filter(n => !isPeripheral(n));
  const peripheral = remaining.filter(isPeripheral);

  const bankCenter = {
    SBI: [cx - width * 0.25, cy - height * 0.22],
    HDFC: [cx + width * 0.25, cy - height * 0.22],
    ICICI: [cx - width * 0.25, cy + height * 0.22],
    Axis: [cx + width * 0.25, cy + height * 0.22],
  };

  const bankCounts = new Map();
  for (const n of core) {
    const bank = n.bank || 'SBI';
    const center = bankCenter[bank] || [cx, cy];
    const count = bankCounts.get(bank) || 0;
    bankCounts.set(bank, count + 1);
    const angle = count * 2.39996;
    const r = 38 + Math.sqrt(count) * 28;
    pos.set(n.id, {
      x: Math.max(46, Math.min(width - 46, center[0] + Math.cos(angle) * r)),
      y: Math.max(36, Math.min(height - 40, center[1] + Math.sin(angle) * r)),
    });
  }

  for (let i = 0; i < peripheral.length; i++) {
    const n = peripheral[i];
    const anchor = (linked.get(n.id) || []).map(id => pos.get(id)).find(Boolean);
    const a = i * 2.15;
    pos.set(n.id, anchor
      ? { x: Math.max(34, Math.min(width - 34, anchor.x + Math.cos(a) * 44)), y: Math.max(30, Math.min(height - 34, anchor.y + Math.sin(a) * 38)) }
      : { x: cx + Math.cos(a) * 140, y: cy + Math.sin(a) * 110 });
  }

  // Lightweight collision-repulsion pass so nodes never stack on top of one another
  const ids = [...pos.keys()];
  const minDist = 42;
  for (let iter = 0; iter < 26; iter++) {
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = pos.get(ids[i]);
        const b = pos.get(ids[j]);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 0.5;
        if (dist < minDist) {
          const push = (minDist - dist) * 0.35;
          const ux = dx / dist;
          const uy = dy / dist;
          if (ids[i] !== focus.id) { a.x -= ux * push; a.y -= uy * push; }
          if (ids[j] !== focus.id) { b.x += ux * push; b.y += uy * push; }
        }
      }
    }
    for (const id of ids) {
      if (id === focus.id) continue;
      const p = pos.get(id);
      p.x = Math.max(38, Math.min(width - 38, p.x));
      p.y = Math.max(30, Math.min(height - 36, p.y));
    }
  }
  return pos;
}

function applyViewportTransform() {
  const vp = $('#graph-viewport');
  if (vp) {
    vp.setAttribute('transform', `translate(${state.panX.toFixed(1)}, ${state.panY.toFixed(1)}) scale(${state.zoom.toFixed(3)})`);
  }
  const readout = $('#zoom-level');
  if (readout) readout.textContent = `${Math.round(state.zoom * 100)}%`;
  const svg = $('#knowledge-graph');
  if (svg) svg.classList.toggle('show-all-labels', state.zoom >= 1.35);
}

function zoomBy(factor, anchorX = state.svgWidth / 2, anchorY = state.svgHeight / 2) {
  const prevZoom = state.zoom;
  const nextZoom = Math.max(0.55, Math.min(3.5, prevZoom * factor));
  const scaleChange = nextZoom / prevZoom;
  state.panX = anchorX - (anchorX - state.panX) * scaleChange;
  state.panY = anchorY - (anchorY - state.panY) * scaleChange;
  state.zoom = nextZoom;
  applyViewportTransform();
}

function resetView() {
  state.zoom = 1;
  state.panX = 0;
  state.panY = 0;
  applyViewportTransform();
}

function renderGraph(data) {
  state.graph = data;
  state.focus = data.focus;
  const svg = $('#knowledge-graph');
  const wrap = $('#graph-wrap');
  const box = wrap.getBoundingClientRect();
  const width = Math.max(420, box.width || 780);
  const height = box.height || 490;
  state.svgWidth = width;
  state.svgHeight = height;

  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.replaceChildren();

  const pos = layoutNodes(data, width, height);
  const ns = 'http://www.w3.org/2000/svg';

  const defs = document.createElementNS(ns, 'defs');
  const marker = document.createElementNS(ns, 'marker');
  marker.setAttribute('id', 'arrow');
  marker.setAttribute('viewBox', '0 0 8 8');
  marker.setAttribute('refX', '7');
  marker.setAttribute('refY', '4');
  marker.setAttribute('markerWidth', '5.5');
  marker.setAttribute('markerHeight', '5.5');
  marker.setAttribute('orient', 'auto');
  const arrowPath = document.createElementNS(ns, 'path');
  arrowPath.setAttribute('d', 'M 0 0.5 L 7.5 4 L 0 7.5 z');
  arrowPath.setAttribute('fill', '#3b82f6');
  marker.append(arrowPath);
  defs.append(marker);
  svg.append(defs);

  const viewport = document.createElementNS(ns, 'g');
  viewport.setAttribute('id', 'graph-viewport');
  svg.append(viewport);

  // Build adjacency & stats per node for hover physics + rich tooltip info
  const neighborMap = new Map();
  const degreeStats = new Map();
  for (const n of data.nodes) {
    neighborMap.set(n.id, new Set());
    degreeStats.set(n.id, { inCount: 0, outCount: 0, links: 0, volume: 0 });
  }
  for (const e of data.edges) {
    neighborMap.get(e.source)?.add(e.target);
    neighborMap.get(e.target)?.add(e.source);
    if (degreeStats.has(e.source)) { degreeStats.get(e.source).outCount++; degreeStats.get(e.source).volume += Number(e.amount || 0); }
    if (degreeStats.has(e.target)) { degreeStats.get(e.target).inCount++; degreeStats.get(e.target).volume += Number(e.amount || 0); }
  }
  for (const r of data.relationships) {
    neighborMap.get(r.source)?.add(r.target);
    neighborMap.get(r.target)?.add(r.source);
    if (degreeStats.has(r.source)) degreeStats.get(r.source).links++;
    if (degreeStats.has(r.target)) degreeStats.get(r.target).links++;
  }

  const edgeLayer = document.createElementNS(ns, 'g');
  const edgeElements = [];
  const drawEdge = (e, kind) => {
    const a = pos.get(e.source);
    const b = pos.get(e.target);
    if (!a || !b) return;
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} L ${b.x.toFixed(1)} ${b.y.toFixed(1)}`);
    path.setAttribute('class', kind === 'payment' ? `edge-payment ${e.truth === 'fraud' ? 'fraud' : ''}` : 'edge-identity');
    if (kind === 'payment') path.setAttribute('marker-end', 'url(#arrow)');
    edgeLayer.append(path);
    edgeElements.push({ el: path, source: e.source, target: e.target });
  };
  for (const rel of data.relationships) drawEdge(rel, 'relationship');
  for (const edge of data.edges) drawEdge(edge, 'payment');
  viewport.append(edgeLayer);

  const nodeLayer = document.createElementNS(ns, 'g');
  const nodeGroups = new Map();

  for (const n of data.nodes) {
    const p = pos.get(n.id);
    if (!p) continue;
    const g = document.createElementNS(ns, 'g');
    g.setAttribute('class', `node ${state.selected === n.id ? 'selected' : ''}`);
    g.setAttribute('transform', `translate(${p.x.toFixed(1)}, ${p.y.toFixed(1)})`);
    g.dataset.id = n.id;

    const isEntity = n.type === 'acct' || n.type === 'merch';
    const isMajor = n.id === data.focus || n.type === 'merch' || n.flagged || Number(n.risk || 0) > 0.65;

    if (n.flagged || n.risk > 0.78) {
      const halo = document.createElementNS(ns, 'circle');
      halo.setAttribute('r', n.id === data.focus ? '19' : '13');
      halo.setAttribute('class', 'risk-halo');
      g.append(halo);
    }

    let shape;
    if (n.type === 'merch') {
      shape = document.createElementNS(ns, 'rect');
      shape.setAttribute('x', '-7.5');
      shape.setAttribute('y', '-7.5');
      shape.setAttribute('width', '15');
      shape.setAttribute('height', '15');
      shape.setAttribute('rx', '3');
    } else {
      shape = document.createElementNS(ns, 'circle');
      shape.setAttribute('r', n.id === data.focus ? '11' : isEntity ? '7.5' : '5.8');
    }
    shape.setAttribute('fill', colorFor(n));
    g.append(shape);

    if (n.id === data.focus) {
      const ring = document.createElementNS(ns, 'circle');
      ring.setAttribute('r', '15.5');
      ring.setAttribute('fill', 'none');
      ring.setAttribute('stroke', '#1d4ed8');
      ring.setAttribute('stroke-width', '1.6');
      g.append(ring);
    }

    const label = document.createElementNS(ns, 'text');
    label.setAttribute('x', '12');
    label.setAttribute('y', '4');
    label.setAttribute('class', `node-label ${isMajor ? '' : 'label-minor'}`);
    label.textContent = (n.label || n.id).slice(0, 22);
    g.append(label);

    g.addEventListener('click', ev => {
      ev.stopPropagation();
      inspect(n.id);
    });
    g.addEventListener('mouseenter', ev => handleNodeHover(n, ev));
    g.addEventListener('mousemove', ev => positionTooltip(ev));
    g.addEventListener('mouseleave', handleNodeLeave);

    nodeLayer.append(g);
    nodeGroups.set(n.id, { g, basePos: p, shape });
  }
  viewport.append(nodeLayer);

  function handleNodeHover(n) {
    const neighbors = neighborMap.get(n.id) || new Set();
    const center = pos.get(n.id);

    for (const [id, info] of nodeGroups.entries()) {
      info.g.classList.remove('is-hovered', 'is-neighbor', 'is-dimmed');
      if (id === n.id) {
        info.g.classList.add('is-hovered');
        info.g.setAttribute('transform', `translate(${info.basePos.x.toFixed(1)}, ${(info.basePos.y - 3).toFixed(1)}) scale(1.22)`);
      } else if (neighbors.has(id)) {
        info.g.classList.add('is-neighbor');
        const dx = info.basePos.x - center.x;
        const dy = info.basePos.y - center.y;
        const d = Math.hypot(dx, dy) || 1;
        const nudge = 8;
        const nx = info.basePos.x + (dx / d) * nudge;
        const ny = info.basePos.y + (dy / d) * nudge;
        info.g.setAttribute('transform', `translate(${nx.toFixed(1)}, ${ny.toFixed(1)}) scale(1.08)`);
      } else {
        info.g.classList.add('is-dimmed');
        info.g.setAttribute('transform', `translate(${info.basePos.x.toFixed(1)}, ${info.basePos.y.toFixed(1)})`);
      }
    }

    for (const edgeObj of edgeElements) {
      const connected = edgeObj.source === n.id || edgeObj.target === n.id;
      edgeObj.el.classList.toggle('is-active', connected);
      edgeObj.el.classList.toggle('is-dimmed', !connected);
    }

    const st = degreeStats.get(n.id) || { inCount: 0, outCount: 0, links: 0, volume: 0 };
    const riskScore = Math.round((n.risk || 0) * 100);
    const riskBand = riskScore >= 70 ? 'high' : riskScore >= 38 ? 'med' : 'low';
    const tt = $('#graph-tooltip');
    tt.innerHTML = `
      <div class="gt-head">
        <span class="gt-name">${escapeHtml(n.label || n.id)}</span>
        <span class="gt-risk ${riskBand}">Risk ${riskScore}%</span>
      </div>
      <div class="gt-meta">${escapeHtml(n.id)} · ${escapeHtml(n.bank || n.type.toUpperCase())}${n.flagged ? ' · REGISTRY FLAGGED' : ''}</div>
      <div>Txns in view: <b>${st.outCount} out</b> / <b>${st.inCount} in</b> · Device/SIM links: <b>${st.links}</b></div>
      ${n.average ? `<div>Baseline avg payment: <b>${money(n.average)}</b> · Age: <b>${Math.round(n.age || 0)}d</b></div>` : ''}
      <div class="gt-hint">Click node to inspect or autofill form</div>
    `;
    tt.hidden = false;
  }

  function handleNodeLeave() {
    for (const [, info] of nodeGroups.entries()) {
      info.g.classList.remove('is-hovered', 'is-neighbor', 'is-dimmed');
      info.g.setAttribute('transform', `translate(${info.basePos.x.toFixed(1)}, ${info.basePos.y.toFixed(1)})`);
    }
    for (const edgeObj of edgeElements) {
      edgeObj.el.classList.remove('is-active', 'is-dimmed');
    }
    $('#graph-tooltip').hidden = true;
  }

  function positionTooltip(ev) {
    const tt = $('#graph-tooltip');
    if (tt.hidden) return;
    const rect = wrap.getBoundingClientRect();
    let x = ev.clientX - rect.left + 16;
    let y = ev.clientY - rect.top + 14;
    if (x + 260 > rect.width) x = ev.clientX - rect.left - 260;
    if (y + 130 > rect.height) y = ev.clientY - rect.top - 120;
    tt.style.left = `${Math.max(8, x)}px`;
    tt.style.top = `${Math.max(8, y)}px`;
  }

  applyViewportTransform();
  $('#graph-stats').textContent = `${num(data.counts.nodes)} nodes · ${num(data.counts.payments)} payments · ${num(data.counts.relationships)} identity links`;
  $('#graph-empty').hidden = true;
  $('#focus-caption').textContent = `Focused neighborhood: ${data.center} (${data.focus})`;
}

async function loadGraph(focus = state.focus, depth = $('#graph-depth').value) {
  try {
    const data = await api(`/api/graph?focus=${encodeURIComponent(focus || '')}&hops=${depth}`);
    renderGraph(data);
  } catch (e) {
    toast(e.message);
  }
}

async function inspect(id) {
  state.selected = id;
  try {
    const n = await api(`/api/entities/${encodeURIComponent(id)}`);
    $('#focus-caption').textContent = `${n.label} · ${n.bank || n.type} · ${n.id}`;
    $('#entity-strip').innerHTML = `
      <div class="entity-detail">
        <strong>${escapeHtml(n.label)}</strong>
        <span class="entity-id">${escapeHtml(n.id)}</span>
        <span class="entity-risk">Risk ${riskPct(n.risk)}${n.flagged ? ' · REGISTRY FLAGGED' : ''}</span>
      </div>
      <div class="entity-actions">
        <button data-use="from">Use as sender</button>
        ${n.type === 'merch' ? '<button data-use="to">Use as merchant payee</button>' : '<button data-use="to">Use as payee</button>'}
        <button data-refocus="${escapeHtml(n.id)}">Center graph</button>
      </div>`;
    $('#entity-strip').querySelector('[data-use="from"]')?.addEventListener('click', () => {
      $('#sender').value = n.id;
      toast(`${n.label} set as sender`);
    });
    $('#entity-strip').querySelector('[data-use="to"]')?.addEventListener('click', () => {
      $('#receiver').value = n.id;
      toast(`${n.label} set as payee`);
    });
    $('#entity-strip').querySelector('[data-refocus]')?.addEventListener('click', () => loadGraph(n.id));
    if (n.type === 'acct') {
      setOptions([{ id: n.id, label: n.label, bank: n.bank, vpa: n.vpa, type: n.type }, ...state.searchResults]);
      $('#sender').value = $('#sender').value || n.id;
    }
  } catch (e) {
    toast(e.message);
  }
}

/* ==================== REASON CODE & VERDICT EXPLAINER ==================== */

function renderSpotlight(d) {
  const box = $('#verdict-spotlight');
  if (!box || !d) return;
  const vCls = verdictClass(d.verdict);
  const topCodes = (d.reasonCodes || []).slice(0, 3)
    .map(c => `<button type="button" class="code-pill" data-explain-id="${escapeHtml(d.id)}">${escapeHtml(c.code)} <b>${c.logitDelta >= 0 ? '+' : ''}${Number(c.logitDelta).toFixed(2)}</b></button>`)
    .join('');

  box.className = `verdict-spotlight ${vCls}`;
  box.innerHTML = `
    <div class="spotlight-main">
      <span class="spotlight-badge ${vCls}">${escapeHtml(d.verdict)} · ${riskPct(d.score)}</span>
      <div class="spotlight-copy">
        <strong>${escapeHtml(d.fromLabel || d.from)} → ${escapeHtml(d.toLabel || d.to)} (${money(d.amount)}) · ${escapeHtml(verdictVerb(d.verdict))}</strong>
        <span>${escapeHtml(d.reason || 'Evaluated cleanly')} ${d.latencyMs ? `· ${d.latencyMs}ms` : ''} ${d.ledger?.verified ? '· DRUNIX peer verified' : '· Local DRUNIX preview mode'}</span>
      </div>
    </div>
    <div class="spotlight-actions">
      ${topCodes}
      <button type="button" class="explain-trigger" data-explain-id="${escapeHtml(d.id)}">Explain why ${escapeHtml(d.verdict)} →</button>
    </div>
  `;
  box.hidden = false;
}

function openExplanationModal(txId) {
  const d = state.decisionsById.get(txId) || state.lastDecision;
  if (!d) {
    toast('Decision details not loaded yet.');
    return;
  }
  const modal = $('#explain-modal');
  const body = $('#explain-body');
  const vCls = verdictClass(d.verdict);

  const policyRuleText = d.verdict === 'BLOCK'
    ? 'Blocked pre-settlement because either a shared FraudRegistry entry matched (R13) or the highest agent risk crossed the 85% veto threshold (`max > 0.85`).'
    : d.verdict === 'HOLD'
      ? 'Held before settlement because blended risk (`0.6 × max + 0.4 × mean`) exceeded 60% without triggering an immediate 85% auto-block veto.'
      : 'Approved at Tier 1 Fast Gate because no registry match occurred and both peak and blended scores stayed within safe pre-settlement thresholds (`<= 60%`).';

  const scores = d.agentScores || {
    tvp: d.agents?.tvp?.score ?? 0,
    behavior: d.agents?.behavior?.score ?? 0,
    graph: d.agents?.graph?.score ?? 0,
  };
  const barColor = v => v > 0.85 ? 'high' : v > 0.55 ? 'med' : 'low';

  const codes = d.reasonCodes || [];
  const codesHtml = codes.length
    ? codes.map(c => `
        <div class="rc-item">
          <div>
            <strong>${escapeHtml(c.code)} ${c.title ? `· ${escapeHtml(c.title)}` : ''}</strong>
            <span>${escapeHtml(c.detail || 'Active additive risk factor')} (${escapeHtml(c.agent || 'policy')}${c.category ? ` / ${escapeHtml(c.category)}` : ''})</span>
          </div>
          <span class="rc-delta ${Number(c.logitDelta) <= 0 ? 'safe' : ''}">${Number(c.logitDelta) >= 0 ? '+' : ''}${Number(c.logitDelta).toFixed(2)} logit</span>
        </div>`).join('')
    : `<div class="rc-item">
        <div>
          <strong>NO ELEVATED RISK SIGNALS TRIGGERED</strong>
          <span>Amount fits sender history, device &amp; SIM match known profile, and 4-hop DFS graph found no mule ring, fan-in, or pass-through relay.</span>
        </div>
        <span class="rc-delta safe">Baseline safe</span>
      </div>`;

  const briefHtml = d.brief ? `
    <div class="exp-box">
      <h4>Grounded Analyst Brief (${escapeHtml(d.brief.source || 'TrustMesh')})</h4>
      ${(d.brief.primaryDrivers || []).map(x => `<div>• ${escapeHtml(x)}</div>`).join('')}
      ${d.brief.mitigatingFactors?.length ? `<div style="margin-top:6px"><b>Mitigating factors:</b> ${escapeHtml(d.brief.mitigatingFactors.join(' · '))}</div>` : ''}
      ${d.brief.layaNote ? `<div style="margin-top:6px"><b>Laya NLP:</b> ${escapeHtml(d.brief.layaNote)}</div>` : ''}
      ${d.brief.challengerNote ? `<div style="margin-top:6px"><b>MLflow EBM Shadow:</b> ${escapeHtml(d.brief.challengerNote)}</div>` : ''}
      ${d.brief.narrative ? `<div style="margin-top:6px"><b>Advisory Summary:</b> ${escapeHtml(d.brief.narrative)}</div>` : ''}
      <div style="margin-top:8px"><b>Recommended action:</b> ${escapeHtml(d.brief.recommendation || '')}</div>
    </div>` : '';

  body.innerHTML = `
    <div class="exp-verdict ${vCls}">
      <h3>${escapeHtml(d.fromLabel || d.from)} → ${escapeHtml(d.toLabel || d.to)} · ${money(d.amount)} · <b>${escapeHtml(d.verdict)} (${riskPct(d.score)})</b></h3>
      <p><b>Decision rule:</b> ${escapeHtml(d.reason || '')} — ${escapeHtml(policyRuleText)}</p>
      ${d.remark ? `<p style="margin-top:6px"><b>UPI Remark scanned:</b> "${escapeHtml(d.remark)}"</p>` : ''}
    </div>

    <div class="exp-grid">
      <div class="exp-box">
        <h4>Parallel Risk Agents &amp; ML Benchmark</h4>
        ${[
          ['Transaction Pattern (TVP)', scores.tvp],
          ['Behavioral / Biometric + Laya NLP', scores.behavior],
          ['DFS Graph Network (4-hop)', scores.graph],
          ...(d.challenger ? [[`Shadow EBM (${d.challenger.verdict})`, d.challenger.score]] : []),
        ].map(([label, val]) => `
          <div class="agent-meter">
            <div class="agent-meter-head"><span>${escapeHtml(label)}</span><span>${riskPct(val)}</span></div>
            <div class="agent-track"><div class="agent-fill ${barColor(val)}" style="width:${Math.max(4, Math.round((val || 0) * 100))}%"></div></div>
          </div>
        `).join('')}
        <div class="mono" style="margin-top:8px">Resolution tier: <b>${escapeHtml(d.resolutionTier || 'TIER_1_FAST_GATE')}</b> · Policy: <b>${escapeHtml(d.policyVersion || 'v2')}</b></div>
      </div>

      <div class="exp-box">
        <h4>DPDP Privacy, DRUNIX &amp; Audit Proof</h4>
        <div class="mono" style="margin-bottom:6px">Sender Hash: ${escapeHtml((d.senderHash || 'sha256:hashed-offchain').slice(0, 28))}…</div>
        <div class="mono" style="margin-bottom:6px">Payee Hash: ${escapeHtml((d.receiverHash || 'sha256:hashed-offchain').slice(0, 28))}…</div>
        <div class="mono" style="margin-bottom:8px">Snapshot Hash: ${escapeHtml((d.snapshotHash || '—').slice(0, 28))}…</div>
        <div style="font-size:12.5px;color:#334155;margin-bottom:10px">
          ${d.ledger?.verified
            ? `<b>Verified on DRUNIX Fabric (${escapeHtml(d.ledger.channel)}/${escapeHtml(d.ledger.chaincode)})</b> via TransactionGate:Evaluate + AuditTrail:Read.`
            : '<b>DRUNIX Mode Off (Local Preview):</b> Exact attestation &amp; SHA-256 snapshot generated cleanly; switch <code>TRUSTMESH_DRUNIX_MODE=required</code> on a Fabric peer host to commit across Org1 &amp; Org2.'}
        </div>
        <button type="button" class="small-button explain-btn" data-replay-from-modal="${escapeHtml(d.id)}">Run Deterministic Audit Replay 1:1</button>
      </div>
    </div>

    <div class="exp-box">
      <h4>Additive Reason Codes Waterfall (${codes.length} ${codes.length === 1 ? 'signal' : 'signals'} fired)</h4>
      <div class="rc-list">${codesHtml}</div>
    </div>

    ${briefHtml}
  `;

  body.querySelector('[data-replay-from-modal]')?.addEventListener('click', async () => {
    modal.hidden = true;
    state.tab = 'audit';
    $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === 'audit'));
    await replayAudit(d.id);
  });

  modal.hidden = false;
}

/* ==================== TABLES & TABS ==================== */

function tierLabel(tier) {
  if (tier === 'TIER_2_LAYA_NLP') return '<span class="tier-badge laya">T2 · LAYA NLP</span>';
  if (tier === 'TIER_3_ANALYST_HOLD') return '<span class="tier-badge hold">T3 · ANALYST</span>';
  if (tier === 'TIER_1_REGISTRY_VETO') return '<span class="tier-badge">T1 · REGISTRY</span>';
  return '<span class="tier-badge">T1 · FAST GATE</span>';
}

function renderReasonCodes(codes, txId) {
  if (!codes || !codes.length) {
    return `<button type="button" class="code-pill" data-explain-id="${escapeHtml(txId)}">Baseline safe · Why? →</button>`;
  }
  const pills = codes.slice(0, 2).map(c =>
    `<button type="button" class="code-pill" data-explain-id="${escapeHtml(txId)}" title="${escapeHtml(c.detail || c.title)}">${escapeHtml(c.code)} <b>${c.logitDelta >= 0 ? '+' : ''}${Number(c.logitDelta).toFixed(2)}</b></button>`
  ).join('');
  const extra = codes.length > 2 ? `<button type="button" class="code-pill" data-explain-id="${escapeHtml(txId)}">+${codes.length - 2} more</button>` : '';
  return pills + extra;
}

function renderBriefHtml(b) {
  if (!b) return '';
  const drivers = (b.primaryDrivers || []).map(d => `<div>• ${escapeHtml(d)}</div>`).join('');
  const mit = (b.mitigatingFactors || []).length ? `<div><strong>Mitigating:</strong> ${escapeHtml(b.mitigatingFactors.join(' · '))}</div>` : '';
  const laya = b.layaNote ? `<div><strong>Laya NLP:</strong> ${escapeHtml(b.layaNote)}</div>` : '';
  const chal = b.challengerNote ? `<div><strong>Shadow ML:</strong> ${escapeHtml(b.challengerNote)}</div>` : '';
  const llm = b.narrative ? `<div><strong>Advisory Summary:</strong> ${escapeHtml(b.narrative)}</div>` : '';
  return `<div class="brief-box"><strong>Analyst Brief (${escapeHtml(b.source)})</strong>${drivers}${mit}${laya}${chal}${llm}<div><strong>Action:</strong> ${escapeHtml(b.recommendation)}</div></div>`;
}

function renderShapeBars(scores) {
  if (!scores || !scores.length) return '';
  const maxAbs = Math.max(0.5, ...scores.map(v => Math.abs(v)));
  return `<div class="shape-bars">${scores.map(v => {
    const h = Math.max(4, Math.round((Math.abs(v) / maxAbs) * 26));
    return `<div class="shape-bar ${v >= 0 ? 'pos' : 'neg'}" style="height:${h}px" title="Logit ${v.toFixed(3)}"></div>`;
  }).join('')}</div>`;
}

function table(headers, rows) {
  return `<table class="data-table"><thead><tr>${headers.map(h => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead><tbody>${rows.length ? rows.join('') : `<tr><td class="empty-row" colspan="${headers.length}">No records in this view yet — screen a payment below to populate it live.</td></tr>`}</tbody></table>`;
}

function decisionRow(d) {
  state.decisionsById.set(d.id, d);
  const date = new Date(d.at);
  const chal = d.challenger ? `<span class="pill ${verdictClass(d.challenger.verdict)}">${escapeHtml(d.challenger.verdict)} ${riskPct(d.challenger.score)}</span>` : '—';
  return `<tr>
    <td class="mono">${date.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td>
    <td class="decision-id-cell"><span class="mono">${escapeHtml(d.id)}</span><button type="button" class="copy-tx-id" data-copy-tx="${escapeHtml(d.id)}" title="Copy transaction ID">Copy</button></td>
    <td><button class="entity-link" data-entity="${escapeHtml(d.from)}">${escapeHtml(d.fromLabel || short(d.from))}</button></td>
    <td><button class="entity-link" data-entity="${escapeHtml(d.to)}">${escapeHtml(d.toLabel || short(d.to))}</button></td>
    <td class="mono">${money(d.amount)}</td>
    <td><span class="pill ${verdictClass(d.verdict)}">${escapeHtml(d.verdict)}</span></td>
    <td class="mono">${riskPct(d.score)}</td>
    <td>${tierLabel(d.resolutionTier)}</td>
    <td>${renderReasonCodes(d.reasonCodes, d.id)}</td>
    <td>${chal}</td>
    <td><button type="button" class="small-button explain-btn" data-explain-id="${escapeHtml(d.id)}">Explain →</button></td>
  </tr>`;
}

async function renderMoneyTrailCase(el) {
  const focus=state.moneySelected||'mule_01_a';
  const [graphData,overview]=await Promise.all([api(`/api/graph?focus=${encodeURIComponent(focus)}&hops=2`),api('/api/overview')]);
  const nodes=(graphData.nodes||[]).filter(n=>['acct','merch'].includes(n.type)).slice(0,28), ids=new Set(nodes.map(n=>n.id));
  const edges=(graphData.edges||[]).filter(e=>ids.has(e.source)&&ids.has(e.target)).slice(0,42);
  const accountById=new Map(nodes.map(n=>[n.id,n]));
  const layers=new Map([[focus,0]]); for(let pass=0;pass<4;pass++) for(const e of edges){if(layers.has(e.source)&&!layers.has(e.target))layers.set(e.target,Math.min(3,layers.get(e.source)+1));if(layers.has(e.target)&&!layers.has(e.source))layers.set(e.source,Math.max(0,layers.get(e.target)-1));}
  for(const n of nodes)if(!layers.has(n.id))layers.set(n.id,2);
  const byLayer=[0,1,2,3].map(l=>nodes.filter(n=>layers.get(n.id)===l));
  const pos={};byLayer.forEach((list,l)=>list.forEach((n,i)=>pos[n.id]={x:55+l*235,y:65+(i+1)*(390/(list.length+1))}));
  const color={UPI:'#2563eb',IMPS:'#7c3aed',NEFT:'#0f766e',ATM:'#dc2626'};
  state.moneyHeld ||= new Set(); const held=state.moneyHeld;
  const volume=edges.reduce((n,e)=>n+Number(e.amount||0),0), flagged=edges.filter(e=>e.truth==='fraud'||e.verdict==='BLOCK').reduce((n,e)=>n+Number(e.amount||0),0);
  const scale=Math.min(30,Math.max(4,6000/Math.max(1,volume)));
  const bands=edges.map(e=>{const a=pos[e.source],b=pos[e.target];if(!a||!b)return '';const blocked=held.has(e.source),w=Math.max(2,Math.sqrt(Number(e.amount||1))*scale/5);return `<g><path d="M${a.x+7} ${a.y} C${(a.x+b.x)/2} ${a.y},${(a.x+b.x)/2} ${b.y},${b.x-7} ${b.y}" fill="none" stroke="${color[String(e.rail||'UPI').toUpperCase()]||'#64748b'}" stroke-width="${w}" stroke-opacity="${blocked?'.12':'.42'}" ${blocked?'stroke-dasharray="7 6"':''}/><text class="sankey-label" x="${(a.x+b.x)/2}" y="${(a.y+b.y)/2-4}" text-anchor="middle">${money(e.amount)} ${escapeHtml(e.rail||'UPI')}</text></g>`;}).join('');
  const marks=nodes.map(n=>{const p=pos[n.id];return `<g class="sankey-account ${focus===n.id?'selected':''}" data-money-node="${escapeHtml(n.id)}" tabindex="0" role="button" aria-label="Inspect ${escapeHtml(n.label)}"><rect x="${p.x-7}" y="${p.y-20}" width="14" height="40" rx="4"/><text class="sankey-node-label" x="${p.x}" y="${p.y-28}" text-anchor="middle">${escapeHtml(n.label||n.id)}</text></g>`;}).join('');
  const selected=accountById.get(focus)||nodes[0];
  const transactions=edges.slice().sort((a,b)=>String(a.at).localeCompare(String(b.at)));
  el.innerHTML=`<div class="money-case"><header class="money-case-head"><div><b>Money trail</b><span>Trace the selected entity through its actual seeded payment neighborhood.</span></div><label>Focus account <select id="trail-focus">${nodes.filter(n=>n.type==='acct').map(n=>`<option value="${escapeHtml(n.id)}" ${n.id===focus?'selected':''}>${escapeHtml(n.id)} · ${escapeHtml(n.label)}</option>`).join('')}</select></label><div><small>Current graph view</small><b>${nodes.length} entities · ${edges.length} transfers</b></div></header><section class="money-kpis"><div><b>${money(volume)}</b><span>Transfer value in view</span></div><div class="red"><b>${money(flagged)}</b><span>Flagged transfer value</span></div><div class="amber"><b>${nodes.length}</b><span>Connected entities</span></div><div class="green"><b>${overview.transactionCount.toLocaleString('en-IN')}</b><span>Network payments indexed</span></div></section><section class="money-layout"><article class="money-card sankey-card"><div class="money-card-head"><div><h3>Payment flow around ${escapeHtml(focus)}</h3><p>Each band is an existing payment edge in this account’s graph. Width scales with amount; color marks rail.</p></div></div><div class="sankey-wrap"><svg viewBox="0 0 790 500" role="img" aria-label="Sankey of existing payments linked to selected account">${bands}${marks}</svg></div><div class="rail-legend"><span><i style="background:${color.UPI}"></i>UPI</span><span><i style="background:${color.IMPS}"></i>IMPS</span><span><i style="background:${color.NEFT}"></i>NEFT</span><span>Dashed band = local hold what-if</span></div></article><aside class="money-card money-detail"><h3>${escapeHtml(selected?.label||focus)}</h3><p class="holder-name">${escapeHtml(focus)} · ${escapeHtml(selected?.bank||'Bank unavailable')}</p><dl><dt>Account age</dt><dd>${selected?.age??'—'} days</dd><dt>Risk profile</dt><dd>${selected?.archetype||'Standard'}</dd><dt>Connected transfers</dt><dd>${edges.filter(e=>e.source===focus||e.target===focus).length}</dd></dl><div class="risk-head"><span>Risk score</span><b>${Math.round((selected?.risk||0)*100)}/100</b></div><div class="risk-track"><i style="width:${Math.round((selected?.risk||0)*100)}%;background:${(selected?.risk||0)>.75?'#dc2626':'#d97706'}"></i></div><p class="risk-reason">${selected?.flagged?'This account is flagged in the seeded network. Inspect neighboring transfers and rails before deciding.':'Review the connected transfers and account profile together; graph context alone is not proof of misconduct.'}</p><button class="hold-account-btn" data-hold-account="${escapeHtml(focus)}">${held.has(focus)?'Hold requested ✓':'Request hold (what-if)'}</button><small class="detail-note">What-if hold marks outgoing edges in this view; it does not change payment processing.</small></aside></section><section class="money-card hop-ledger"><div class="ledger-head"><div><h3>Transfer ledger</h3><p>Sorted from the payment edges currently visible in the graph.</p></div></div><div class="ops-table-scroll"><table class="ops-table"><thead><tr><th>#</th><th>Transfer</th><th>Amount</th><th>Rail</th><th>Time</th><th>Observed label</th></tr></thead><tbody>${transactions.map((e,i)=>`<tr><td>${i+1}</td><td>${escapeHtml(e.source)} → ${escapeHtml(e.target)}</td><td>${money(e.amount)}</td><td>${escapeHtml(e.rail||'UPI')}</td><td>${escapeHtml(new Date(e.at).toLocaleTimeString('en-IN'))}</td><td>${escapeHtml(e.truth==='fraud'?'Flagged pattern':e.verdict||'Observed')}</td></tr>`).join('')}</tbody></table></div></section></div>`;
  el.querySelector('#trail-focus')?.addEventListener('change',ev=>{state.moneySelected=ev.target.value;renderMoneyTrailCase(el);});
  el.querySelectorAll('[data-money-node]').forEach(g=>{g.addEventListener('click',()=>{state.moneySelected=g.dataset.moneyNode;renderMoneyTrailCase(el);});g.addEventListener('keydown',ev=>{if(ev.key==='Enter'||ev.key===' '){ev.preventDefault();state.moneySelected=g.dataset.moneyNode;renderMoneyTrailCase(el);}});});
  el.querySelector('[data-hold-account]')?.addEventListener('click',()=>{held.add(focus);toast(`What-if hold applied to ${focus}`);renderMoneyTrailCase(el);});
}
async function loadTable() {
  const el = $('#table-container');
  try {
    if (state.tab === 'decisions') {
      const d = await api('/api/transactions?limit=30');
      $('#decision-tab-count').textContent = d.decisions.length;
      if (d.decisions.length && !state.lastDecision) {
        state.lastDecision = d.decisions[0];
        renderSpotlight(state.lastDecision);
      }
      el.innerHTML = table(['TIME', 'TRANSACTION ID', 'SENDER', 'PAYEE', 'AMOUNT', 'DECISION', 'RISK', 'TIER', 'REASON CODES (CLICK FOR WHY)', 'EBM SHADOW', 'DETAILS'], d.decisions.map(decisionRow));
    } else if (state.tab === 'reviews') {
      const d = await api('/api/reviews');
      $('#review-tab-count').textContent = d.reviews.length;
      d.reviews.forEach(r => state.decisionsById.set(r.id, r));
      el.innerHTML = table(['TIME', 'SENDER', 'PAYEE', 'AMOUNT', 'RISK', 'EVIDENCE & ANALYST BRIEF', 'ACTION'], d.reviews.map(row => `<tr>
        <td class="mono">${new Date(row.at).toLocaleTimeString('en-IN')}</td>
        <td>${escapeHtml(row.fromLabel)}</td>
        <td>${escapeHtml(row.toLabel)}</td>
        <td class="mono">${money(row.amount)}</td>
        <td class="mono">${riskPct(row.score)}</td>
        <td>${renderReasonCodes(row.reasonCodes, row.id)}${renderBriefHtml(row.brief)}${row.umiIntent ? '<br><span class="mono">UMI settlement paused pending review</span>' : ''}</td>
        <td><div class="review-actions">
          <button class="small-button allow" data-review="${escapeHtml(row.id)}" data-action="approve">${row.umiIntent ? 'Approve + stage UMI' : 'Approve'}</button>
          <button class="small-button" data-review="${escapeHtml(row.id)}" data-action="reject">Reject</button>
          <button class="small-button explain-btn" data-explain-id="${escapeHtml(row.id)}">Why?</button>
        </div></td>
      </tr>`));
    } else if (state.tab === 'governance') {
      const g = await api('/api/governance/overview');
      const m = g.challenger?.metrics || {};
      const drift = g.drift || {};
      const layaStatus = g.laya?.reachable ? `<span class="pill approve">LAYA ONLINE (${escapeHtml(g.laya.defaultLane || 'multilingual')})</span>` : `<span class="pill hold">LAYA STANDBY (start laya:serve)</span>`;
      const shapeHtml = (g.challenger?.topShapeCurves || []).slice(0, 4).map(s => `<div style="margin-top:8px"><div class="mono" style="display:flex;justify-content:space-between"><span>${escapeHtml(s.feature)}</span><span>imp ${Number(s.importance).toFixed(3)}</span></div>${renderShapeBars(s.scores)}</div>`).join('');
      const ixHtml = (g.challenger?.interactions || []).map(ix => `<span class="code-pill">${escapeHtml(ix.name)}</span>`).join('');
      const simHtml = state.lastSim ? `<div class="brief-box" style="max-width:100%;margin-top:10px"><strong>Simulation: ${escapeHtml(state.lastSim.scenario)} (${state.lastSim.simulatedCount} txns)</strong> · Champion approve rate: ${state.lastSim.comparison?.championApproveRate ?? 0}% vs EBM Challenger: ${state.lastSim.comparison?.challengerApproveRate ?? 0}% · Max PSI: <b>${state.lastSim.drift?.maxPsi}</b> (${escapeHtml(state.lastSim.drift?.overallStatus)})${state.lastSim.ledgerEvent ? ` · DRUNIX ModelGovernance: ${state.lastSim.ledgerEvent.verified ? 'Verified on-chain' : 'Local preview'}` : ''}</div>` : '';
      el.innerHTML = `<div class="gov-grid">
        <div class="gov-card">
          <h3>Champion Policy vs. MLflow EBM Challenger</h3>
          <p>Champion (<b>${escapeHtml(g.champion?.policyVersion)}</b>) mirrors DRUNIX's deterministic on-chain verification. Shadow Challenger (<b>${escapeHtml(g.challenger?.modelVersion || 'unavailable')}</b>) is an <b>Explainable Boosting Machine</b> tracked in MLflow giving native shape curves without SHAP.</p>
          <div class="mono">PR-AUC: <b>${m.prAuc ?? '—'}</b> · ROC-AUC: <b>${m.rocAuc ?? '—'}</b> · F1: <b>${m.f1At50 ?? '—'}</b> · Brier: <b>${m.brierScore ?? '—'}</b></div>
          <div class="mono" style="margin-top:5px">MLflow: <b>${escapeHtml(g.challenger?.mlflow?.modelUri || 'local artifact')}</b> (run ${escapeHtml((g.challenger?.mlflow?.runId || '').slice(0, 8))})</div>
          <div style="margin-top:9px">${layaStatus}</div>
          <div style="margin-top:9px"><div class="mono"><b>Learned Pairwise Interactions:</b></div>${ixHtml || '<span class="mono">None</span>'}</div>
          ${shapeHtml}
          <div class="gov-actions"><button id="gov-register-model" class="primary">Register EBM on DRUNIX</button></div>
        </div>
        <div class="gov-card">
          <h3>Live PSI Drift Monitor &amp; Stress Lab</h3>
          <p>Tracks Population Stability Index across live decisions (&lt;0.10 Stable · 0.10–0.25 Shift · ≥0.25 <b>DRIFT_ALERT</b> triggers <code>ModelGovernance:RecordDriftEvent</code>).</p>
          <div class="mono">Window: <b>${drift.windowSize || 0}</b> txns · Max PSI: <b>${drift.maxPsi || 0}</b> · <span class="pill ${drift.overallStatus === 'DRIFT_ALERT' ? 'block' : drift.overallStatus === 'MODERATE_SHIFT' ? 'hold' : 'approve'}">${escapeHtml(drift.overallStatus || 'STABLE')}</span> · Agreement: <b>${drift.agreementRate ?? 100}%</b></div>
          <div class="gov-actions">
            <button data-drift-sim="festival_spike">Simulate Festival Spike (Covariate)</button>
            <button data-drift-sim="slow_mule_split">Simulate Slow-Mule Split (Adversarial)</button>
            <button data-drift-sim="reset">Reset Window</button>
          </div>
          ${simHtml}
          <div style="margin-top:10px">${table(['FEATURE', 'PSI', 'STATUS'], (drift.features || []).map(f => `<tr><td>${escapeHtml(f.label)}</td><td class="mono">${f.psi}</td><td><span class="pill ${f.status === 'DRIFT_ALERT' ? 'block' : f.status === 'MODERATE_SHIFT' ? 'hold' : 'approve'}">${escapeHtml(f.status)}</span></td></tr>`))}</div>
        </div>
      </div>`;
    } else if (state.tab === 'umi') {
      const d = await api('/api/umi/pending');
      const demoUmi = [
        { transactionId: 'DEMO-750-APPROVE', settlementId: 'SETTLE-DEMO-001', assetType: 'T2BOND', status: 'READY' },
        { transactionId: 'DEMO-1500-REVIEW', settlementId: 'SETTLE-DEMO-002', assetType: 'T2BOND', status: 'REVIEW' },
        { transactionId: 'DEMO-MULE-BLOCK', settlementId: 'SETTLE-DEMO-003', assetType: 'T2BOND', status: 'BLOCKED' },
      ];
      const settlements = d.settlements.length ? d.settlements : (!d.enabled ? demoUmi : []);
      el.innerHTML = `<section class="umi-flow"><div class="umi-flow-title"><span class="case-eyebrow">SETTLEMENT DECISION FLOW</span><h2>Risk decision determines the next step</h2><p>APPROVE can continue to settlement preparation. REVIEW waits for analyst resolution. BLOCK stops before the settlement step.</p></div><div class="umi-flow-track"><div class="umi-stage"><b>1 · TrustMesh risk gate</b><span>Screen payment and supporting evidence</span></div><i>→</i><div class="umi-outcomes"><div class="umi-outcome ready"><b>APPROVE</b><span>Continue to UMI settlement preparation</span></div><div class="umi-outcome review"><b>REVIEW</b><span>Pause and request analyst decision</span></div><div class="umi-outcome blocked"><b>BLOCK</b><span>Stop the settlement path</span></div></div><i>→</i><div class="umi-stage"><b>2 · UMI settlement</b><span>ReqSettle workflow for an eligible approval</span></div></div></section><p style="padding:12px 16px 0;margin:0;color:#475569;font-size:13px">${d.enabled ? '<b>UMI Pre-Settlement Gate Active:</b> Only APPROVED transactions can be submitted to live Nfinite UMI ReqSettle.' : '<b>Settlement cases:</b> compare how APPROVE, REVIEW, and BLOCK lead to different next steps.'}</p>`
        + table(['TRUSTMESH DECISION', 'UMI SETTLEMENT', 'ASSET', 'STATUS', 'ACTION'], settlements.map(row => `<tr>
          <td class="mono">${escapeHtml(row.transactionId)}</td>
          <td class="mono">${escapeHtml(row.settlementId)}</td>
          <td>${escapeHtml(row.assetType)}</td>
          <td>${escapeHtml(row.status)}${row.lastError ? `<br><span class="mono">${escapeHtml(row.lastError)}</span>` : ''}</td>
          <td>${['READY', 'ERROR'].includes(row.status) && d.enabled ? `<button class="small-button allow" data-umi-submit="${escapeHtml(row.transactionId)}">Submit ReqSettle</button>` : row.status === 'SUBMITTING' ? 'Processing' : row.status === 'SUBMITTED' ? 'Accepted' : row.status === 'REVIEW' ? 'Analyst review' : row.status === 'BLOCKED' ? 'Stopped at risk gate' : 'Settlement path'}</td>
        </tr>`));
    } else if (state.tab === 'registry') {
      const d = await api('/api/registry');
      el.innerHTML = `<div class="freshness-badge ${d.freshness?.isStale ? 'stale' : 'fresh'}">Consortium cache ${d.freshness?.isStale ? 'STALE' : 'FRESH'} · checkpoint ${escapeHtml(d.freshness?.checkpoint || '—')}</div>` + table(['ENTITY', 'BANK', 'REASON', 'SOURCE', 'FIRST FLAGGED'], d.records.map(r => `<tr>
        <td><button class="entity-link" data-entity="${escapeHtml(r.id)}">${escapeHtml(r.label)} <span class="mono">${escapeHtml(r.id)}</span></button></td>
        <td>${escapeHtml(r.bank || '—')}</td>
        <td>${escapeHtml(r.reason)}</td>
        <td>${escapeHtml(r.source)}</td>
        <td class="mono">${new Date(r.at).toLocaleString('en-IN')}</td>
      </tr>`));
    } else if (state.tab === 'money-trail') {
      await renderMoneyTrailCase(el);
      return;
      el.innerHTML = `<section class="case-hero"><div><span class="case-eyebrow">INVESTIGATION WORKSPACE</span><h2>Follow value across payment hops</h2><p>Trace settled transfers, compare total value with its estimated tainted share, and inspect which institution and rail recorded each hop.</p></div><div class="case-stat"><b>4 hops</b><span>bounded local trace</span></div></section><section class="case-search"><label for="trail-root">Transaction or event ID</label><div class="trail-controls"><input id="trail-root" placeholder="Paste an APPROVED transaction ID"><button class="small-button allow" data-trail-load>Trace funds</button></div><small>Blocked and held attempts are not settled events. Screen an approved payment first.</small></section><section class="case-grid"><article class="case-card"><h3>Fund flow</h3><div id="trail-results"><div class="empty-guide"><b>What you will see here</b><p>Each hop shows the recorded transfer value, estimated tainted amount, bank, rail, and evidence source.</p></div></div></article><aside class="case-card"><h3>Evidence guide</h3><div class="explain-step"><i>1</i><span><b>Root case</b><small>Starting transaction that introduced the tracked value.</small></span></div><div class="explain-step"><i>2</i><span><b>Hop and rail</b><small>Subsequent settled transfer. IMPS/NEFT are simulated here.</small></span></div><div class="explain-step"><i>3</i><span><b>Proportional attribution</b><small>Risk-accounting estimate, not legal tracing of specific currency.</small></span></div><div class="case-note">Local preview · no live bank settlement.</div></aside></section>`;
      el.querySelector('[data-trail-load]').addEventListener('click', async () => {
        const root=el.querySelector('#trail-root').value.trim(), target=el.querySelector('#trail-results');
        try { const d=await api(`/api/trail?root=${encodeURIComponent(root)}`);
          if(!d.rows?.length){target.innerHTML='<div class="empty-guide"><b>No settled trail found</b><p>Use an APPROVED payment ID. The local event trail contains screened payments, not all seeded graph history.</p></div>';return;}
          const rows=d.rows, total=rows.reduce((n,r)=>n+Number(r.amountPaise||0),0), tainted=rows.reduce((n,r)=>n+Number(r.taintedAmountPaise||0),0);
          const pct=total?Math.round(tainted/total*100):0, ending=rows[rows.length-1];
          target.innerHTML=`<div class="trail-summary"><div><small>HOPS</small><b>${rows.length}</b></div><div><small>TRANSFER VALUE</small><b>${num(total)} paise</b></div><div><small>EST. TAINTED</small><b>${num(tainted)} paise</b></div></div><div class="trail-decision"><b>Case readout</b><p>${pct>0?'Risk-attributed value appears across the traced path.':'No tainted share is recorded for this path.'} The latest observed recipient is <strong>${escapeHtml(ending?.toToken||'the last hop')}</strong>. Review the final hop and confirm the underlying case before taking action.</p><span>Suggested analyst action: verify the latest recipient and escalate only if corroborating evidence supports it.</span></div><div class="flow-diagram">${rows.map((r,i)=>`<div class="flow-node"><small>HOP ${i+1} · ${escapeHtml(r.bank||'Bank')}</small><b>${escapeHtml(r.toToken||'Recipient')}</b><span>${num(r.amountPaise)} paise · ${escapeHtml(r.rail||'UPI')}</span></div>${i<rows.length-1?'<div class="flow-arrow">→</div>':''}`).join('')}</div><div class="flow-list">${rows.map(r=>`<div class="flow-hop"><div class="flow-hop-index">HOP ${r.hop}</div><div class="flow-hop-main"><b>${escapeHtml(r.bank||'Local bank')} · ${escapeHtml(r.rail||'UPI')}</b><span class="mono">${escapeHtml(r.fromToken||'—')} → ${escapeHtml(r.toToken||'—')}</span><small>${escapeHtml(r.provenance||'LOCAL_BANK')}</small></div><div class="flow-hop-value"><b>${num(r.amountPaise)} paise</b><span>${num(r.taintedAmountPaise)} attributed</span></div></div>`).join('')}</div>`;
        } catch(e){target.innerHTML=`<div class="empty-guide"><b>Trace unavailable</b><p>${escapeHtml(e.message)}</p></div>`;}
      });
    } else if (state.tab === 'attestations') {
      const [d,c]=await Promise.all([api('/api/attestations'),api('/api/consumer/status').catch(()=>({isStale:true,checkpoint:''}))]);
      const demoRows=[{entityToken:'LOCAL-DEMO-TOKEN-01',rootEventId:'DEMO-ROOT-001',hopIndex:1,rail:'UPI',taintedAmountPaise:600000,muleRole:'COLLECTOR',status:'ACTIVE',expiresAt:'Illustrative · 24h TTL',version:1},{entityToken:'LOCAL-DEMO-TOKEN-02',rootEventId:'DEMO-ROOT-001',hopIndex:2,rail:'IMPS (simulated)',taintedAmountPaise:400000,muleRole:'DISTRIBUTOR',status:'DISPUTED',expiresAt:'Illustrative · paused for review',version:2},{entityToken:'LOCAL-DEMO-TOKEN-03',rootEventId:'DEMO-ROOT-002',hopIndex:1,rail:'NEFT (simulated)',taintedAmountPaise:250000,muleRole:'RELAY',status:'CLEARED',expiresAt:'Illustrative · root cleared',version:2}];
      const rows=d.attestations||[], illustrative=!d.enabled&&!rows.length, shown=illustrative?demoRows:rows;
      el.innerHTML=`<section class="case-hero"><div><span class="case-eyebrow">CONSORTIUM GOVERNANCE</span><h2>Risk alerts with review and expiry</h2><p>Attestations share a pseudonymous entity, root case, hop, amount-at-risk, status, and validity. Disputes pause enforcement; clearing a root cascades to linked alerts.</p></div><div class="case-stat"><b>${shown.length}</b><span>${illustrative?'illustrative examples':'attestation records'}</span></div></section><div class="case-note ${illustrative?'preview-note':''}">${illustrative?'LOCAL ILLUSTRATION · NOT LEDGER DATA':`DRUNIX cache ${c.isStale?'STALE':'FRESH'} · checkpoint ${escapeHtml(c.checkpoint||'—')}`}</div><section class="lifecycle-strip"><div class="life-node active"><b>ACTIVE</b><span>Visible until expiry.</span></div><div class="life-node disputed"><b>DISPUTED</b><span>Challenge pauses hard veto.</span></div><div class="life-node cleared"><b>CLEARED</b><span>Root resolution clears linked alerts.</span></div><div class="life-node expired"><b>EXPIRED</b><span>TTL ends alert validity.</span></div></section><section class="case-grid"><article class="case-card"><h3>Case register</h3>${table(['ENTITY TOKEN','ROOT CASE','HOP / RAIL','AMOUNT AT RISK','ROLE','STATUS','VALIDITY','VERSION'],shown.map(a=>`<tr><td class="mono">${escapeHtml(a.entityToken)}</td><td class="mono">${escapeHtml(a.rootEventId)}</td><td>${a.hopIndex} · ${escapeHtml(a.rail)}</td><td>${num(a.taintedAmountPaise)} paise</td><td>${escapeHtml(a.muleRole)}</td><td><span class="pill ${a.status==='ACTIVE'?'block':a.status==='DISPUTED'?'hold':'approve'}">${escapeHtml(a.status)}</span></td><td>${escapeHtml(a.expiresAt)}</td><td>${a.version}</td></tr>`))}</article><aside class="case-card"><h3>Analyst checklist</h3><div class="explain-step"><i>A</i><span><b>Privacy</b><small>Shared pseudonym; no raw account ID.</small></span></div><div class="explain-step"><i>B</i><span><b>Proportionality</b><small>Amount is estimated risk attribution.</small></span></div><div class="explain-step"><i>C</i><span><b>Freshness</b><small>Stale cache must not be treated as current evidence.</small></span></div></aside></section>`;    } else if (state.tab === 'ledger') {
      const [d, txData] = await Promise.all([api('/api/ledger'), api('/api/transactions?limit=15')]);
      txData.decisions.forEach(item => state.decisionsById.set(item.id, item));
      const overviewHtml = `
        <div class="drunix-overview">
          <div class="drunix-banner">
            <div>
              <strong style="font-size:14px;color:#0f172a">How NPCI DRUNIX Powers TrustMesh (4 Go Smart Contracts in <code>chaincode/trustmesh/</code>)</strong>
              <div style="font-size:12.5px;color:#475569;margin-top:2px">
                ${d.enabled
                  ? 'Connected to live DRUNIX Fabric peers (Org1MSP + Org2MSP) with mandatory readback verification.'
                  : 'Running in <b>Windows Local Preview Mode</b> (<code>TRUSTMESH_DRUNIX_MODE=off</code>) — displaying exact privacy-preserving DRUNIX contract payloads generated for each screening. Live Fabric commits require Docker/Linux DRUNIX peers.'}
              </div>
            </div>
            <span class="pill ${d.enabled ? 'approve' : 'hold'}">${d.enabled ? 'DRUNIX PEER VERIFIED' : 'ATTESTATION PREVIEW MODE'}</span>
          </div>
          <div class="drunix-contracts">
            <div class="contract-card"><strong>1. TransactionGate.go</strong><span>Independently re-verifies 0.85/0.60 policy math across banks before settlement &amp; resolves HOLD queues.</span></div>
            <div class="contract-card"><strong>2. FraudRegistry.go</strong><span>Consortium-wide hashed blocklist — any bank blocking a mule automatically protects every other bank.</span></div>
            <div class="contract-card"><strong>3. AuditTrail.go</strong><span>Immutable decision &amp; <code>:review</code> audit entries stamped with MSP org identity and snapshotHash.</span></div>
            <div class="contract-card"><strong>4. ModelGovernance.go</strong><span>Anchors MLflow EBM manifests, PSI DRIFT_ALERT events, and challenger promotions on-chain.</span></div>
          </div>
        </div>
      `;
      if (d.enabled && d.records.length) {
        el.innerHTML = overviewHtml + table(['VERIFIED AT', 'CONTRACT ACTION', 'APP TRANSACTION', 'TRANSFER', 'AMOUNT', 'VERDICT', 'CHANNEL / PROOF'], d.records.map(r => `<tr>
          <td class="mono">${new Date(r.verifiedAt || r.at).toLocaleString('en-IN')}</td>
          <td class="mono">${escapeHtml(r.action || 'TransactionGate:Evaluate')}</td>
          <td class="mono">${escapeHtml(r.transactionId)}</td>
          <td class="mono">${escapeHtml(short(r.from))} → ${escapeHtml(short(r.to))}</td>
          <td class="mono">${money(r.amount)}</td>
          <td><span class="pill ${verdictClass(r.verdict)}">${escapeHtml(r.verdict)}</span></td>
          <td>${escapeHtml(r.channel || '')} / ${escapeHtml(r.chaincode || '')} · ${escapeHtml(r.auditId || 'AuditTrail verified')}</td>
        </tr>`));
      } else {
        el.innerHTML = overviewHtml + table(['TIME', 'DRUNIX CONTRACTS INVOKED', 'HASHED SENDER → PAYEE', 'VERDICT', 'SNAPSHOT HASH', 'PAYLOAD'], txData.decisions.map(item => `<tr>
          <td class="mono">${new Date(item.at).toLocaleTimeString('en-IN')}</td>
          <td class="mono">${item.verdict === 'BLOCK' ? 'Evaluate → FraudRegistry:Register' : item.verdict === 'HOLD' ? 'Evaluate → Hold Queue' : 'Evaluate → AuditTrail:Read'}</td>
          <td class="mono">${escapeHtml(short(item.senderHash || item.from))} → ${escapeHtml(short(item.receiverHash || item.to))}</td>
          <td><span class="pill ${verdictClass(item.verdict)}">${escapeHtml(item.verdict)}</span></td>
          <td class="mono">${escapeHtml((item.snapshotHash || '—').slice(0, 18))}…</td>
          <td><button type="button" class="small-button explain-btn" data-explain-id="${escapeHtml(item.id)}">Inspect Payload →</button></td>
        </tr>`));
      }
    } else {
      const d = await api('/api/audit');
      const replayHtml = state.lastReplay ? `<div class="replay-banner ${state.lastReplay.ok ? '' : 'fail'}"><div><b>Deterministic Audit Replay (${escapeHtml(state.lastReplay.transactionId)})</b> · Policy <code>${escapeHtml(state.lastReplay.policyVersion || 'legacy')}</code> · Chain Hash: ${state.lastReplay.chainHashValid ? '✓' : '✗'} · Snapshot Hash: ${state.lastReplay.snapshotValid ? '✓' : '✗'} · Verdict Match: ${state.lastReplay.matchesRecorded ? '✓' : '✗'} (${escapeHtml(state.lastReplay.replayedVerdict)})</div><button class="small-button" id="close-replay">Dismiss</button></div>` : '';
      el.innerHTML = replayHtml + table(['SEQ', 'TIME', 'TRANSACTION', 'POLICY', 'REASON CODES', 'DECISION', 'SNAPSHOT HASH', 'REPLAY'], d.records.map(r => `<tr>
        <td class="mono">${r.sequence}</td>
        <td class="mono">${new Date(r.at).toLocaleTimeString('en-IN')}</td>
        <td class="mono">${escapeHtml(short(r.transactionId))}</td>
        <td class="mono">${escapeHtml(r.policyVersion || 'v1')}</td>
        <td>${(r.reasonCodes || []).slice(0, 2).map(c => `<span class="code-pill">${escapeHtml(c)}</span>`).join('') || '<span class="mono">Baseline</span>'}</td>
        <td><span class="pill ${verdictClass(r.verdict)}">${escapeHtml(r.verdict)}</span></td>
        <td class="mono">${escapeHtml((r.snapshotHash || r.hash || '').slice(0, 16))}…</td>
        <td><button class="small-button" data-replay="${escapeHtml(r.transactionId)}">Replay &amp; Verify</button></td>
      </tr>`));
    }

    el.querySelectorAll('[data-entity]').forEach(b => b.addEventListener('click', () => {
      const id = b.dataset.entity;
      loadGraph(id);
      inspect(id);
      $('#knowledge-graph')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }));
    el.querySelectorAll('[data-explain-id]').forEach(b => b.addEventListener('click', () => openExplanationModal(b.dataset.explainId)));
    el.querySelectorAll('[data-copy-tx]').forEach(b => b.addEventListener('click', async () => { try { await navigator.clipboard.writeText(b.dataset.copyTx); b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1200); } catch { toast(`Transaction ID: ${b.dataset.copyTx}`); } }));
    el.querySelectorAll('[data-review]').forEach(b => b.addEventListener('click', () => review(b.dataset.review, b.dataset.action)));
    el.querySelectorAll('[data-umi-submit]').forEach(b => b.addEventListener('click', () => submitUmi(b.dataset.umiSubmit, b)));
    el.querySelectorAll('[data-replay]').forEach(b => b.addEventListener('click', () => replayAudit(b.dataset.replay)));
    el.querySelectorAll('[data-drift-sim]').forEach(b => b.addEventListener('click', () => simulateDrift(b.dataset.driftSim, b)));
    $('#gov-register-model')?.addEventListener('click', registerModelOnDrunix);
    $('#close-replay')?.addEventListener('click', () => { state.lastReplay = null; loadTable(); });
  } catch (e) {
    el.textContent = e.message;
  }
}

async function refresh() {
  try {
    renderOverview(await api('/api/overview'));
    // Keep investigator workspace content in place during the background refresh.
    if (!['money-trail', 'attestations', 'umi'].includes(state.tab)) await loadTable();
  } catch (e) {
    toast(e.message);
  }
}

async function review(id, action) {
  try {
    const result = await api(action === 'approve' ? `/api/reviews/${encodeURIComponent(id)}` : '/api/reviews/reject', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    toast(result.umi?.status === 'READY' ? 'Review approved. UMI settlement staged for submission.' : `Review ${result.verdict}: ${result.ledger?.verified ? 'DRUNIX ledger verified' : 'local preview'}`);
    await refresh();
  } catch (e) {
    toast(e.message);
  }
}

async function submitUmi(transactionId, button) {
  button.disabled = true;
  button.textContent = 'Submitting…';
  try {
    const result = await api('/api/umi/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transactionId }),
    });
    toast(`UMI ReqSettle submitted for ${result.settlementId}`);
    await loadTable();
  } catch (e) {
    toast(e.message);
    await loadTable();
  } finally {
    button.disabled = false;
  }
}

async function replayAudit(transactionId) {
  try {
    state.lastReplay = await api(`/api/audit/${encodeURIComponent(transactionId)}/replay`);
    toast(state.lastReplay.ok ? `Replay verified 1:1 for ${short(transactionId)}` : `Replay mismatch for ${short(transactionId)}`);
    await loadTable();
  } catch (e) {
    toast(e.message);
  }
}

async function simulateDrift(scenario, button) {
  button.disabled = true;
  try {
    const res = await api('/api/governance/drift-simulate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scenario }),
    });
    state.lastSim = scenario === 'reset' ? null : res;
    toast(scenario === 'reset' ? 'Drift window reset.' : `Simulated ${scenario}: max PSI ${res.drift?.maxPsi} (${res.drift?.overallStatus})`);
    await refresh();
  } catch (e) {
    toast(e.message);
  } finally {
    button.disabled = false;
  }
}

async function registerModelOnDrunix() {
  try {
    const res = await api('/api/governance/register-model', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    toast(res.ledger?.verified ? `EBM ${res.manifest.modelId} registered on DRUNIX` : `EBM ${res.manifest.modelId} logged locally (DRUNIX off)`);
    await refresh();
  } catch (e) {
    toast(e.message);
  }
}

async function checkUmi() {
  const status = $('#umi-connection-status');
  const button = $('#umi-preflight-button');
  try {
    const [config, health] = await Promise.all([api('/api/umi/status'), api('/api/umi/health')]);
    state.umiEnabled = !!(config.enabled && config.mappedParties >= 2);
    state.umiReachable = !!health.reachable;
    if (!config.enabled) {
      status.textContent = `UMI gate disabled; ${config.mappedParties} risk-party mappings configured`;
      status.classList.add('umi-status-off');
    } else if (config.mappedParties < 2) {
      status.textContent = 'Configure at least two UMI wallet mappings in UMI_RISK_PARTY_MAP.';
      status.classList.add('umi-status-off');
    } else if (health.reachable) {
      status.textContent = 'UMI sandbox reachable · risk gate enabled';
      status.classList.add('umi-status-ready');
    } else {
      status.textContent = 'UMI endpoint unreachable from this server. Screening works; ReqSettle needs outbound access.';
      status.classList.add('umi-status-off');
    }
    button.disabled = !state.umiEnabled;
  } catch (e) {
    state.umiEnabled = false;
    state.umiReachable = false;
    status.textContent = e.message;
    button.disabled = true;
  }
}

async function preflightUmi() {
  const button = $('#umi-preflight-button');
  button.disabled = true;
  button.firstElementChild.textContent = 'Screening UMI payment…';
  try {
    const request = JSON.parse($('#umi-request').value);
    const result = await api('/api/umi/preflight', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settlementId: $('#umi-settlement-id').value,
        assetType: $('#umi-asset-type').value,
        useCaseId: $('#umi-use-case').value,
        request,
        newDevice: $('#new-device').checked,
        newSim: $('#new-sim').checked,
        impossibleTravel: $('#impossible-travel').checked,
        scriptedInput: $('#scripted-input').checked,
      }),
    });
    state.decisionsById.set(result.id, result);
    state.lastDecision = result;
    renderSpotlight(result);
    toast(result.umi?.message || `${result.verdict}: ${result.reason}`);
    state.tab = result.verdict === 'HOLD' ? 'reviews' : 'umi';
    $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === state.tab));
    await loadGraph(result.from, 2);
    await refresh();
  } catch (e) {
    toast(e.message);
  } finally {
    button.disabled = !state.umiEnabled;
    button.firstElementChild.textContent = 'Run risk gate';
  }
}

async function resolveEntity(value) {
  const q = value.trim();
  if (!q) return null;
  const d = await api(`/api/search?q=${encodeURIComponent(q)}`);
  state.searchResults = d.results;
  setOptions(d.results);
  return d.results.find(n => n.id.toLowerCase() === q.toLowerCase() || n.vpa?.toLowerCase() === q.toLowerCase() || n.label.toLowerCase() === q.toLowerCase()) || null;
}

$('#screen-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const button = $('#screen-button');
  button.disabled = true;
  button.firstElementChild.textContent = 'Screening…';
  try {
    let from = $('#sender').value;
    let to = $('#receiver').value;
    const [fromMatch, toMatch] = await Promise.all([resolveEntity(from), resolveEntity(to)]);
    if (fromMatch) from = fromMatch.id;
    if (toMatch) to = toMatch.id;
    const result = await api('/api/transactions/analyze', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        from,
        to,
        amount: $('#amount').value,
        remark: $('#remark')?.value || '',
        newDevice: $('#new-device').checked,
        newSim: $('#new-sim').checked,
        impossibleTravel: $('#impossible-travel').checked,
        scriptedInput: $('#scripted-input').checked,
      }),
    });
    state.decisionsById.set(result.id, result);
    state.lastDecision = result;
    renderSpotlight(result);
    toast(`${result.verdict} (${result.resolutionTier}): ${result.reason}`);
    state.tab = 'decisions';
    $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === 'decisions'));
    await loadGraph(result.from, 2);
    await inspect(result.from);
    await refresh();
  } catch (e) {
    toast(e.message);
  } finally {
    button.disabled = false;
    button.firstElementChild.textContent = 'Screen transaction';
  }
});

$('#umi-preflight-button').addEventListener('click', preflightUmi);
$('#umi-load-sample')?.addEventListener('click', () => {
  const id = `SETTLE-T2BOND-${Date.now().toString().slice(-6)}`;
  $('#umi-settlement-id').value = id;
  $('#umi-asset-type').value = 'T2BOND';
  $('#umi-use-case').value = 'dvp-t2bond-001';
  $('#umi-request').value = JSON.stringify({
    context: { contractName: 'InterLedgerContract', action: 'STT3', subtype: 'T2BOND', requestId: `req-${Date.now()}` },
    payload: { interLedger: { settlement: { id, settlementType: 'STT3', idempotencyKey: `idem-${Date.now()}`, instructions: [{ instructionType: 'SI13', sender: 'org2@wcbdc.in', receiver: 'org1@wcbdc.in', meta: { paymentAmount: 750 } }] } } },
  }, null, 2);
  toast('Loaded sample STT3 payload for UMI preflight');
});

/* Graph Pan / Zoom / Controls */
$('#zoom-in')?.addEventListener('click', () => zoomBy(1.25));
$('#zoom-out')?.addEventListener('click', () => zoomBy(0.8));
$('#zoom-reset')?.addEventListener('click', resetView);

const graphWrap = $('#graph-wrap');
graphWrap.addEventListener('wheel', ev => {
  ev.preventDefault();
  const rect = graphWrap.getBoundingClientRect();
  zoomBy(ev.deltaY < 0 ? 1.15 : 0.87, ev.clientX - rect.left, ev.clientY - rect.top);
}, { passive: false });
graphWrap.addEventListener('mousedown', ev => {
  if (ev.target.closest('.node')) return;
  state.isPanning = true;
  state.panStartX = ev.clientX - state.panX;
  state.panStartY = ev.clientY - state.panY;
  graphWrap.classList.add('is-panning');
});
window.addEventListener('mousemove', ev => {
  if (!state.isPanning) return;
  state.panX = ev.clientX - state.panStartX;
  state.panY = ev.clientY - state.panStartY;
  applyViewportTransform();
});
window.addEventListener('mouseup', () => {
  if (!state.isPanning) return;
  state.isPanning = false;
  graphWrap.classList.remove('is-panning');
});

$('#verdict-spotlight')?.addEventListener('click', ev => {
  const btn = ev.target.closest('[data-explain-id]');
  if (btn) openExplanationModal(btn.dataset.explainId);
});

$('#explain-close')?.addEventListener('click', () => { $('#explain-modal').hidden = true; });
$('#explain-modal')?.addEventListener('click', ev => {
  if (ev.target === $('#explain-modal')) $('#explain-modal').hidden = true;
});
window.addEventListener('keydown', ev => {
  if (ev.key === 'Escape' && !$('#explain-modal').hidden) $('#explain-modal').hidden = true;
});

$('#entity-search').addEventListener('input', ev => {
  clearTimeout(state.searchTimer);
  const query = ev.target.value.trim();
  if (query.length < 2) { $('#graph-empty').hidden = true; return; }
  state.searchTimer = setTimeout(async () => {
    try {
      const d = await api(`/api/search?q=${encodeURIComponent(query)}`);
      state.searchResults = d.results;
      setOptions(d.results);
      if (d.results.length) {
        $('#graph-empty').hidden = true;
        resetView();
        await loadGraph(d.results[0].id);
      } else {
        $('#graph-empty').hidden = false;
        $('#graph-empty').textContent = 'No matching accounts, merchants, or VPAs.';
      }
    } catch (e) { toast(e.message); }
  }, 220);
});

$('#entity-search').addEventListener('keydown', ev => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    const item = state.searchResults[0];
    if (item) { resetView(); loadGraph(item.id); inspect(item.id); }
  }
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
    ev.preventDefault();
    ev.currentTarget.focus();
  }
});

$('#graph-depth').addEventListener('change', () => { resetView(); loadGraph(); });
$('#network-home').addEventListener('click', () => {
  state.selected = null;
  resetView();
  loadGraph('');
  $('#entity-strip').innerHTML = '<span class="entity-placeholder">Hover or click any node in the graph to inspect details and autofill transfers.</span>';
});
$('#refresh-data').addEventListener('click', refresh);

$$('.tab').forEach(tab => tab.addEventListener('click', () => {
  state.tab = tab.dataset.tab;
  $$('.tab').forEach(t => t.classList.toggle('active', t === tab));
  loadTable();
}));

window.addEventListener('resize', () => { if (state.graph) renderGraph(state.graph); });

Promise.all([api('/api/overview'), api('/api/graph')]).then(([overviewData, graphData]) => {
  renderOverview(overviewData);
  renderGraph(graphData);
  state.focus = graphData.focus;
}).catch(e => toast(e.message));

loadTable();
setInterval(() => { refresh(); }, 12000);
checkUmi();
