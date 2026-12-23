// Self-contained read-only dashboard page served by gui.ts. No CDN, vanilla JS.
// Note: the inline script avoids backticks and "${" so it can live in this template literal.
export const guiPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>factory</title>
<style>
  :root { --bg:#0e1116; --panel:#161b22; --line:#262d36; --text:#d6dde6; --muted:#7d8896; --accent:#4cc9f0;
          --ok:#5bd68a; --warn:#f5c056; --err:#ff6b6b; --ele:#d07cf0; --gold:#ff9f43; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:14px/1.45 ui-sans-serif, system-ui, -apple-system, sans-serif; }
  header { display:flex; align-items:center; gap:16px; padding:14px 22px; border-bottom:1px solid var(--line); background:var(--panel); position:sticky; top:0; }
  .brand { font-weight:700; letter-spacing:.04em; background:linear-gradient(90deg,var(--accent),var(--ele)); -webkit-background-clip:text; color:transparent; font-size:18px; }
  select { background:var(--bg); color:var(--text); border:1px solid var(--line); border-radius:6px; padding:5px 8px; max-width:420px; }
  .grow { flex:1; }
  .pill { padding:3px 10px; border-radius:999px; border:1px solid var(--line); font-size:12px; color:var(--muted); }
  .pill.running { color:var(--accent); border-color:var(--accent); } .pill.done { color:var(--ok); border-color:var(--ok); }
  .pill.failed { color:var(--err); border-color:var(--err); } .pill.paused { color:var(--warn); border-color:var(--warn); }
  .cost { font-variant-numeric:tabular-nums; color:var(--warn); font-weight:600; }
  main { padding:20px 22px; display:grid; gap:18px; max-width:1200px; margin:0 auto; }
  .phases { display:flex; flex-wrap:wrap; gap:8px; }
  .phase { padding:6px 12px; border-radius:6px; background:var(--panel); border:1px solid var(--line); color:var(--muted); }
  .phase.running { color:var(--accent); border-color:var(--accent); } .phase.done { color:var(--ok); } .phase.failed { color:var(--err); }
  .gate { display:none; padding:12px 16px; border:1px solid var(--warn); border-radius:8px; color:var(--warn); background:rgba(245,192,86,.07); }
  .agents { display:grid; grid-template-columns:repeat(auto-fill,minmax(260px,1fr)); gap:12px; }
  .card { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:12px 14px; }
  .card .name { font-weight:600; display:flex; justify-content:space-between; }
  .card .role { font-size:12px; color:var(--muted); font-weight:400; }
  .card .act { color:var(--muted); font-size:13px; margin-top:6px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .card.running { border-color:var(--accent); } .card.failed { border-color:var(--err); }
  .card.elephant .name span:first-child { color:var(--ele); } .card.goldfish .name span:first-child { color:var(--gold); }
  h2 { font-size:12px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); margin:0 0 8px; }
  .log { background:var(--panel); border:1px solid var(--line); border-radius:8px; font:12.5px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace; max-height:52vh; overflow:auto; padding:8px 12px; }
  .log div { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .t { color:var(--muted); } .a { color:var(--accent); display:inline-block; width:12ch; } .k { font-weight:600; display:inline-block; width:8ch; } .x { color:var(--muted); }
  .empty { color:var(--muted); }
</style>
</head>
<body>
<header>
  <span class="brand">factory</span>
  <select id="runs"></select>
  <span class="grow"></span>
  <span id="status" class="pill">-</span>
  <span id="cost" class="cost">$0.00</span>
</header>
<main>
  <div id="gate" class="gate"></div>
  <section><h2>Phases</h2><div id="phases" class="phases"><span class="empty">waiting for events…</span></div></section>
  <section><h2>Agents</h2><div id="agents" class="agents"></div></section>
  <section><h2>Activity</h2><div id="log" class="log"></div></section>
</main>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var es = null, S;
  function reset() { S = { phases: [], agents: {}, cost: 0, gate: null, status: "" }; $("log").innerHTML = ""; render(); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function money(n) { return "$" + (n || 0).toFixed(2); }
  function describe(e) {
    var d = e.data || {};
    if (e.type === "tool_use") return [d.tool || "tool", d.summary || ""];
    if (e.type === "agent_text") return ["say", String(d.text || "").split("\\n")[0]];
    if (e.type === "agent_end") return d.ok === false ? ["failed", d.error || ""] : ["done", money(d.costUsd)];
    if (e.type === "phase_start" || e.type === "phase_end") return [e.type === "phase_start" ? "phase" : "phase\\u2713", e.phase || ""];
    if (e.type === "review") { var f = d.findings || []; return ["review", d.verdict + " \\u00b7 " + f.filter(function (x) { return x.severity === "P0" || x.severity === "P1"; }).length + " blocking"]; }
    if (e.type === "problem") return d.status === "open" ? ["problem", d.title] : ["answer", d.action + " " + (d.message || "")];
    return [e.type, d.message || d.title || d.text || (e.data ? JSON.stringify(e.data) : "")];
  }
  function apply(e) {
    var d = e.data || {}, D = describe(e);
    if (e.type === "phase_start" || e.type === "phase_end") {
      var p = S.phases.find(function (x) { return x.id === e.phase; });
      if (!p) { p = { id: e.phase }; S.phases.push(p); }
      p.status = e.type === "phase_start" ? "running" : (d.ok === false ? "failed" : "done");
      if (d.round) p.round = d.round + (d.maxRounds ? "/" + d.maxRounds : "");
    }
    if (e.agent && ["agent_start", "tool_use", "agent_text", "agent_end", "review"].indexOf(e.type) >= 0) {
      var key = d.taskId ? e.agent + " \u00b7 " + d.taskId : e.agent;
      var a = S.agents[key] || (S.agents[key] = { name: key, cost: 0, status: "running", act: "" });
      if (d.role) a.role = d.role;
      a.ts = e.ts;
      if (e.type === "agent_start") { a.status = "running"; a.act = "starting\\u2026"; }
      else if (e.type === "agent_end") { a.cost += d.costUsd || 0; S.cost += d.costUsd || 0; a.status = d.ok === false ? "failed" : "done"; if (d.ok === false) a.act = d.error || "failed"; }
      else a.act = (e.type === "tool_use" ? D[0] + " " : "") + D[1];
    }
    if (e.type === "gate") S.gate = d.decision || d.action ? null : "approval: " + (d.title || "gate") + (d.path ? " \\u00b7 " + d.path : "");
    if (e.type === "problem") S.gate = d.status === "open" ? "problem: " + d.title : null;
    if (e.type === "run_start") { S.status = "running"; S.gate = null; }
    if (e.type === "run_end") S.status = d.status || "done";
    var row = el("div");
    row.append(el("span", "t", new Date(e.ts).toTimeString().slice(0, 8) + " "), el("span", "a", e.agent || ""), el("span", "k", D[0]), el("span", "x", D[1]));
    var log = $("log"), stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
    log.append(row);
    while (log.childNodes.length > 500) log.removeChild(log.firstChild);
    if (stick) log.scrollTop = log.scrollHeight;
  }
  var SYM = { done: "\\u2714", running: "\\u25d0", failed: "\\u2716", pending: "\\u25cb" };
  function render() {
    var ph = $("phases"); ph.innerHTML = "";
    S.phases.forEach(function (p) { ph.append(el("span", "phase " + p.status, SYM[p.status] + " " + p.id + (p.round && p.status === "running" ? " r" + p.round : ""))); });
    if (!S.phases.length) ph.append(el("span", "empty", "waiting for events\\u2026"));
    var ag = $("agents"); ag.innerHTML = "";
    Object.values(S.agents).sort(function (a, b) { return (b.status === "running") - (a.status === "running") || String(b.ts).localeCompare(String(a.ts)); })
      .forEach(function (a) {
        var c = el("div", "card " + a.status + " " + (a.role || "")), n = el("div", "name");
        var left = el("span", null, (a.role === "goldfish" ? "\\u25c7 " : "\\u25c6 ") + a.name + " ");
        if (a.role) left.append(el("span", "role", "(" + a.role + ")"));
        n.append(left, el("span", "x", SYM[a.status] + " " + money(a.cost)));
        c.append(n, el("div", "act", a.act)); ag.append(c);
      });
    $("cost").textContent = money(S.cost);
    var g = $("gate"); g.style.display = S.gate ? "block" : "none"; g.textContent = S.gate ? "\\u23f8 Waiting for you in the CLI: " + S.gate : "";
    if (S.status) { $("status").textContent = S.status; $("status").className = "pill " + S.status; }
  }
  var pending = false;
  function schedule() { if (!pending) { pending = true; requestAnimationFrame(function () { pending = false; render(); }); } }
  function open(id) {
    if (es) es.close();
    reset();
    es = new EventSource("/api/events" + (id ? "?run=" + encodeURIComponent(id) : ""));
    es.onmessage = function (m) { try { apply(JSON.parse(m.data)); schedule(); } catch (err) {} };
  }
  function loadRuns() {
    fetch("/api/runs").then(function (r) { return r.json(); }).then(function (runs) {
      var sel = $("runs"), cur = sel.value;
      sel.innerHTML = "";
      runs.forEach(function (r) { var o = el("option", null, r.id + " \\u00b7 " + r.status + " \\u00b7 " + String(r.requirement || "").slice(0, 60)); o.value = r.id; sel.append(o); });
      if (!runs.length) sel.append(el("option", null, "no runs yet"));
      if (cur && runs.some(function (r) { return r.id === cur; })) sel.value = cur;
      var r = runs.find(function (x) { return x.id === sel.value; });
      if (r) { S.status = r.status; render(); }
      if (!es && runs.length) open(sel.value);
    });
  }
  $("runs").onchange = function () { open(this.value); };
  reset(); loadRuns(); setInterval(loadRuns, 5000);
})();
</script>
</body>
</html>
`;
