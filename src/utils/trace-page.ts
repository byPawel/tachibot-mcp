/**
 * Single-file trace page served by trace-server.ts. Inlined as a string so the
 * plain `tsc` build ships it without an asset-copy step.
 *
 * All event data is inserted with textContent — model output is untrusted.
 */

export const TRACE_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TachiBot Trace</title>
<style>
  :root {
    --bg: #f7f7f5; --panel: #ffffff; --text: #1d1d1b; --muted: #6b6b66; --line: #e2e2dc;
    --tool: #3b5bdb; --model: #0c8a6c; --thought: #9c5a00; --err: #c92a2a; --warn: #b8860b;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #141413; --panel: #1e1e1c; --text: #ecece8; --muted: #9a9a93; --line: #33332f;
      --tool: #8ea4ff; --model: #4fd1a5; --thought: #f0b354; --err: #ff6b6b; --warn: #e6c35c;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text);
         font: 14px/1.45 ui-sans-serif, system-ui, -apple-system, sans-serif; }
  header { position: sticky; top: 0; z-index: 1; display: flex; gap: 12px; align-items: center;
           padding: 12px 16px; background: var(--bg); border-bottom: 1px solid var(--line); }
  header h1 { font-size: 15px; margin: 0; }
  #status { color: var(--muted); font-size: 12px; }
  #status.live::before { content: "● "; color: var(--model); }
  header button { margin-left: auto; background: none; color: var(--muted); border: 1px solid var(--line);
                  border-radius: 6px; padding: 4px 10px; cursor: pointer; font: inherit; font-size: 12px; }
  main { max-width: 1100px; margin: 0 auto; padding: 16px; }
  .empty { color: var(--muted); padding: 40px 0; text-align: center; }
  .node { background: var(--panel); border: 1px solid var(--line); border-left: 3px solid var(--line);
          border-radius: 8px; margin: 8px 0; padding: 8px 12px; }
  .node.tool { border-left-color: var(--tool); }
  .node.model { border-left-color: var(--model); }
  .node.thought { border-left-color: var(--thought); }
  .node.error { border-left-color: var(--err); }
  .children { margin-left: 14px; }
  .head { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }
  .kind { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
  .name { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 600; overflow-wrap: anywhere; }
  .meta { margin-left: auto; color: var(--muted); font-size: 12px; white-space: nowrap; }
  .running { color: var(--warn); }
  .badge { font-size: 11px; padding: 1px 6px; border-radius: 4px; border: 1px solid currentColor; }
  .badge.warn { color: var(--warn); } .badge.err { color: var(--err); }
  details { margin-top: 4px; }
  summary { cursor: pointer; color: var(--muted); font-size: 12px; }
  pre { margin: 4px 0 0; padding: 8px; max-height: 360px; overflow: auto; white-space: pre-wrap;
        overflow-wrap: anywhere; background: var(--bg); border-radius: 6px;
        font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
</style>
</head>
<body>
<header><h1>TachiBot trace</h1><span id="status">connecting…</span><button id="clear">Clear</button></header>
<main id="root"><div class="empty" id="empty">Waiting for tool calls…</div></main>
<script>
  const root = document.getElementById('root');
  const statusEl = document.getElementById('status');
  const nodes = new Map();

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function block(label, text, open) {
    const d = el('details');
    if (open) d.open = true;
    d.append(el('summary', '', label), el('pre', '', text));
    return d;
  }
  function container(parentId) {
    const p = parentId && nodes.get(parentId);
    return p ? p.children : root;
  }
  function add(ev) {
    const empty = document.getElementById('empty');
    if (empty) empty.remove();
    const kind = ev.type === 'thought' ? 'thought' : ev.kind;
    const box = el('div', 'node ' + kind);
    const head = el('div', 'head');
    const meta = el('span', 'meta' + (ev.type === 'span.start' ? ' running' : ''),
      ev.type === 'span.start' ? 'running…' : new Date(ev.ts).toLocaleTimeString());
    head.append(el('span', 'kind', kind), el('span', 'name', ev.type === 'thought'
      ? ev.name + (ev.model ? ' · ' + ev.model : '') : ev.name), meta);
    box.append(head);
    if (ev.input) box.append(block(ev.type === 'thought' ? 'thought' : 'input', ev.input, ev.type === 'thought'));
    if (ev.output) box.append(block('model response', ev.output, false));
    const children = el('div', 'children');
    box.append(children);
    container(ev.parentId).append(box);
    nodes.set(ev.id, { box, head, meta, children });
    prune();
  }
  // A long session must not grow the page without limit: keep the newest top-level calls.
  const MAX_TOP_LEVEL = 300;
  function prune() {
    if (root.children.length <= MAX_TOP_LEVEL) return;
    while (root.children.length > MAX_TOP_LEVEL) root.firstElementChild.remove();
    for (const [id, n] of nodes) if (!n.box.isConnected) nodes.delete(id);
  }
  function end(ev) {
    const n = nodes.get(ev.id);
    if (!n) {
      add(Object.assign({}, ev, { type: 'span.start' }));
      return nodes.has(ev.id) ? end(ev) : undefined;
    }
    n.meta.className = 'meta';
    n.meta.textContent = (ev.ms / 1000).toFixed(1) + 's · ' + new Date(ev.ts).toLocaleTimeString();
    if (ev.degradedTo) n.head.insertBefore(el('span', 'badge warn', 'fell back → ' + ev.degradedTo), n.meta);
    if (ev.error) {
      n.box.classList.add('error');
      n.head.insertBefore(el('span', 'badge err', 'error'), n.meta);
      n.box.insertBefore(block('error', ev.error, true), n.children);
    } else if (ev.output) {
      n.box.insertBefore(block('output', ev.output, false), n.children);
    }
  }
  // A reconnect replays the server's whole buffer — skip what is already on screen.
  const seen = new Set();
  function usage(ev) {
    const n = nodes.get(ev.parentId);
    if (!n) return;
    const num = (v) => (typeof v === 'number' ? v : '?');
    const text = num(ev.tokensIn) + ' in / ' + num(ev.tokensOut) + ' out'
      + (typeof ev.tokensReasoning === 'number' ? ' (' + ev.tokensReasoning + ' reasoning)' : '');
    n.head.insertBefore(el('span', 'badge', text), n.meta);
  }
  function swap(ev) {
    const n = nodes.get(ev.parentId);
    if (!n) return;
    const b = el('span', 'badge warn', 'sent ' + ev.sentModel + ' (attempt ' + ev.attempt + ')');
    b.title = ev.reason || '';
    n.head.insertBefore(b, n.meta);
  }
  function handle(ev) {
    const key = ev.type + ':' + ev.id;
    if (seen.has(key)) return;
    seen.add(key);
    if (ev.type === 'usage') usage(ev);
    else if (ev.type === 'swap') swap(ev);
    else if (ev.type === 'span.end') end(ev);
    else add(ev);
  }

  document.getElementById('clear').onclick = () => {
    nodes.clear(); // "seen" is kept on purpose: a later reconnect must not bring cleared history back
    root.replaceChildren(el('div', 'empty', 'Cleared — waiting for tool calls…'));
    root.firstChild.id = 'empty';
  };

  const token = new URLSearchParams(location.search).get('t') || '';
  const es = new EventSource('/events?t=' + encodeURIComponent(token));
  es.onopen = () => { statusEl.textContent = 'live'; statusEl.className = 'live'; };
  es.onerror = () => { statusEl.textContent = 'disconnected — retrying'; statusEl.className = ''; };
  es.onmessage = (m) => { try { handle(JSON.parse(m.data)); } catch (e) { console.error(e); } };
</script>
</body>
</html>
`;
