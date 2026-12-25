'use strict';

const { performance } = require('node:perf_hooks');

const probes = ['snapshot1', 'user', 'snapshot2', 'records', 'snapshot3'];
const fields = ['v', 'epoch', 'attempt', 'leg', 'legId', 'seq', 'op', 'pageEpoch', 'phase', 'probe'];

// Compare these references locally, before Playwright serializes the function.
const evaluations = Object.freeze({
  monitor: g => g?.loss ?? false,
  active: g => g?.active(),
  presentation: g => g.presentation(),
  read: (g, probe) => g.read(probe),
  facts: g => g.facts(),
  close: g => g?.close(),
});

function requirePage(ok) {
  if (!ok) throw new Error('HA page rejected');
}

function exact(value, names) {
  requirePage(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k)));
}

function id(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

function uint(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function account(value, userId) {
  exact(value, ['id', 'is_admin', 'is_owner']);
  requirePage(value.id === userId && value.is_admin === false && value.is_owner === false);
}

function validateResult(probe, value, userId, expectedUrl = 'http://homeassistant:8123/guition-proof/proof') {
  if (probe === 'records') {
    requirePage(Array.isArray(value) && value.length > 0 && value.length <= 64);
    const seen = new Set();
    let current = 0;
    for (const pair of value) {
      requirePage(Array.isArray(pair) && pair.length === 2 && id(pair[0]) &&
        !seen.has(pair[0]) && typeof pair[1] === 'boolean');
      seen.add(pair[0]);
      if (pair[1]) current++;
    }
    requirePage(current === 1);
  } else if (probe === 'user' || probe === 'liveUser') {
    account(value, userId);
  } else {
    exact(value, ['connected', 'readyState', 'visible', 'width', 'height', 'url', 'socketUrl', 'user']);
    requirePage(value.connected === true && value.readyState === 1 && value.visible === true &&
      value.width === 1280 && value.height === 800 &&
      value.url === expectedUrl &&
      value.socketUrl === 'ws://homeassistant:8123/api/websocket');
    account(value.user, userId);
  }
}

function ceiling(scope) {
  const { profile, max_stage, evidence_scope } = scope;
  if (profile === 'r1-display-v1') {
    exact(scope, ['profile']);
    return 'live';
  }
  exact(scope, ['profile', 'max_stage', 'evidence_scope']);
  requirePage(profile === 'r1-feasibility-v1' && (
    (max_stage === 'b' && evidence_scope === 'b-summary') ||
    (max_stage === 'paint' && evidence_scope === 'paint-check') ||
    (max_stage === 'd' && evidence_scope === 'd-check')));
  return max_stage;
}

// Each end independently checks the page sub-sequence. The owner IPC sequencer
// owns the intervening arm/finish/drain commands and all wire framing.
function sequence({ epoch, attempt, legId, pageEpoch, userId, scope }) {
  const ids = [epoch, attempt, legId, pageEpoch];
  requirePage(ids.every(id) && new Set(ids).size === 4 && id(userId) && scope);
  const limit = ceiling(scope);
  let index = 0;
  let last = 0;
  let retired = false;
  let inspected = false;
  let display;
  let challenge = 0;
  let firstDeadline;
  let postchecked = false;

  function accept(c, deadline) {
    const extra = c.phase === 'live' ?
      ['F', 'challengeSeq', ...(c.postWrite === true ? ['postWrite'] : [])] :
      c.phase === 'D-bound' ? ['F'] : [];
    exact(c, [...fields, 'remainingMs', ...extra]);
    requirePage(c.v === 1 && c.op === 'check' && c.epoch === epoch && c.attempt === attempt &&
      c.pageEpoch === pageEpoch && uint(c.seq) && c.seq > last &&
      Number.isInteger(c.remainingMs) && c.remainingMs > 0 && c.remainingMs <= 30000);
    if (!retired) {
      requirePage(c.leg === 'B' && c.legId === legId && c.phase === 'B-verified' &&
        index < probes.length && c.probe === probes[index] && (!last || c.seq === last + 1));
      index++;
    } else {
      requirePage(limit !== 'b' && c.probe === 'liveUser');
      if (c.phase === 'pre-D') {
        requirePage(!display && c.leg === 'B' && c.legId === legId);
        inspected = true;
      } else {
        requirePage(inspected && limit !== 'paint' && c.leg === 'D' && id(c.legId) &&
          !ids.includes(c.legId) && uint(c.F));
        if (display) requirePage(c.legId === display.legId && c.F === display.F);
        if (c.phase === 'D-bound') {
          requirePage(challenge === 0);
          display = { legId: c.legId, F: c.F };
        } else {
          requirePage(display && limit === 'live' && c.phase === 'live' && uint(c.challengeSeq) &&
            c.remainingMs <= 2000);
          if (c.postWrite === true) {
            requirePage(challenge === 1 && c.challengeSeq === 1 && !postchecked &&
              deadline === firstDeadline);
            postchecked = true;
          } else {
            requirePage(c.challengeSeq === challenge + 1 &&
              (challenge === 0 || postchecked));
            challenge++;
            if (challenge === 1) firstDeadline = deadline;
          }
        }
      }
    }
    last = c.seq;
    requirePage(Buffer.byteLength(JSON.stringify(c)) < 4096);
  }

  return {
    accept,
    retireB() {
      requirePage(!retired && index === probes.length);
      retired = true;
      return limit === 'b';
    }
  };
}

// watch must synchronously subscribe to an already armed, sticky loss source.
// guard(null) covers setup; guard(check) additionally confirms the current
// generation, stage, registered tuple, quiescence and layout at each boundary.
function createPageSession(options, cleanup) {
  const { signal, watch, guard, fail, now = () => performance.now(), userId } = options;
  const { guardFacts, subscribed, deadline: generationDeadline } = options;
  const order = sequence(options);
  const bOnly = options.scope.max_stage === 'b';
  requirePage(signal instanceof AbortSignal && !signal.aborted &&
    [watch, guard, fail, now].every(fn => typeof fn === 'function'));
  let previous = -Infinity;
  let lost = false;
  let terminal = false;
  let closed = false;
  let busy = false;
  let cancel;
  let notify;
  let pending;
  let disposal;

  function lose() {
    if (lost || closed) return;
    lost = true;
    cancel?.();
    notify?.();
    fail();
  }

  let stop;
  try {
    stop = watch(lose);
  } catch {
    requirePage(false);
  }
  requirePage(typeof stop === 'function');
  signal.addEventListener('abort', lose, { once: true });
  if (signal.aborted) lose();

  function time() {
    const current = now();
    requirePage(Number.isFinite(current) && current >= previous);
    previous = current;
    return current;
  }

  function active() {
    requirePage(!lost && !closed && !terminal && !signal.aborted);
  }

  // Reject the caller promptly on loss. Keep ownership of any uncancellable
  // Playwright/IPC work so disposal cannot certify a drain before it settles.
  async function execute(budget, build, operation, facts) {
    let timer;
    let entered = false;
    try {
      active();
      requirePage(!busy && budget.signal === signal && Number.isFinite(budget.deadline));
      busy = true;
      entered = true;
      const start = time();
      let until = budget.deadline;
      if (facts) {
        requirePage(bOnly && typeof guardFacts === 'function' && typeof subscribed === 'function');
        if (generationDeadline !== undefined) {
          requirePage(Number.isFinite(generationDeadline));
          until = Math.min(until, generationDeadline);
        }
      }
      const remaining = Math.floor(until - start);
      requirePage(remaining > 0);
      const command = build && Object.freeze({ ...build(Math.min(remaining, 30000)) });
       if (command) order.accept(command, until);
      const deadline = Math.min(until, start + (command?.remainingMs ?? 30000));
      function current() {
        active();
        requirePage(time() < deadline);
        if (facts) requirePage(subscribed(lose) === true && guardFacts() === true);
        else requirePage(guard(command) === true);
        active();
        requirePage(time() < deadline);
      }
      current();
      const interrupted = new Promise((_, reject) => { cancel = reject; });
      timer = setTimeout(lose, Math.ceil(deadline - previous));
      pending = Promise.resolve().then(() => {
        current();
        return operation(command, { signal, deadline }, current);
      });
      const settled = () => { pending = undefined; };
      pending.then(settled, settled);
      const reply = await Promise.race([pending, interrupted]);
      current();
      if (facts) {
        validateResult('facts', reply, userId);
        current();
        return reply;
      }
      if (!command) return;
      const { remainingMs, ...echo } = command;
      exact(reply, [...Object.keys(echo), 'result']);
      for (const key of Object.keys(echo)) {
        requirePage(reply[key] === (key === 'op' ? 'current' : echo[key]));
      }
      validateResult(command.probe, reply.result, userId);
      requirePage(Buffer.byteLength(JSON.stringify(reply)) < 4096);
      current();
      return reply;
    } catch {
      lose();
      requirePage(false);
    } finally {
      if (entered) {
        clearTimeout(timer);
        cancel = undefined;
        busy = false;
      }
    }
  }

  function run(budget, build, operation) {
    return execute(budget, build, operation, false);
  }

  function runFacts(budget, operation) {
    return execute(budget, undefined, operation, true);
  }

  function retireB() {
    try {
      active();
      requirePage(!busy);
      terminal = order.retireB();
    } catch {
      lose();
      requirePage(false);
    }
  }

  function dispose() {
    if (!disposal) {
      // Stop new work immediately, but do not mute a queued page fault while
      // awaiting the loss monitor, handle disposal and external unsubscription.
      terminal = true;
      disposal = Promise.resolve().then(async () => {
        try {
          await pending?.catch(() => {});
          await cleanup?.();
        } finally {
          stop();
        }
      }).catch(() => {
        lose();
        requirePage(false);
      }).finally(() => {
        signal.removeEventListener('abort', lose);
        closed = true;
      });
      if (busy) lose();
    }
    return disposal;
  }

  function subscribe(onLoss) {
    requirePage(!notify && typeof onLoss === 'function');
    notify = onLoss;
    if (lost || closed || terminal) onLoss();
    return () => { notify = undefined; };
  }

  return { run, runFacts, lose, retireB, dispose, subscribe };
}

// One handle per main document. Keep DOM references in the page across SPA
// epoch changes: sampling the old view *after* pushState can miss the commit.
// `visit` is the current address: when it was entered, what was on the page
// before it and, once known, the proof that the page is new. It outlives
// stop() and arm(), so a reconnect does not need new proof.
function trackOutlet() {
  const root = document.querySelector('home-assistant');
  const limit = 3000;
  // Monotonic in every browser, so a corrected system clock cannot stretch 3 s.
  const clock = () => window.performance ? window.performance.now() : Date.now();
  let active, visit, pending;
  const visible = node => {
    if (!node.isConnected || node.closest('[hidden],[inert],[aria-hidden=true]')) return false;
    const style = window.getComputedStyle(node);
    return style.display !== 'none' && style.visibility === 'visible' && Number(style.opacity) > 0;
  };
  function find(parent, selector) {
    return [parent, parent?.shadowRoot].flatMap(tree =>
      Array.from(tree?.querySelectorAll?.(selector) ?? []).filter(visible));
  }
  function one(parent, selector) {
    const nodes = find(parent, selector);
    if (nodes.length === 1) return nodes[0];
  }
  function laidOut(node) {
    if (!node || !visible(node)) return false;
    return inViewport(node.getBoundingClientRect());
  }
  function inViewport(box) {
    return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 &&
      box.top < window.innerHeight && box.left < window.innerWidth;
  }
  // A sized layout or skeleton alone says nothing about the destination.
  function renderedNode(node, path) {
    if (node.nodeType === 3 && node.textContent.trim()) {
      const range = document.createRange();
      range.selectNodeContents(node);
      if (inViewport(range.getBoundingClientRect())) return node;
    }
    if (node.nodeType !== 1 || !visible(node) ||
        node.matches('script,style,template,ha-spinner,ha-circular-progress,[role=progressbar],[aria-busy=true]'))
      return;
    if (node.localName === 'img' && node.complete && node.naturalWidth && laidOut(node)) return node;
    // Keep each slot and shadow host on the successful branch. Flattening
    // or walking parentNode from the leaf can lose intervening components.
    const assigned = node.localName === 'slot' ? node.assignedNodes() : null;
    const children = assigned?.length ? assigned : (node.shadowRoot ?? node).childNodes;
    for (const child of children) {
      const rendered = renderedNode(child, path);
      if (rendered) {
        path?.push(node);
        return rendered;
      }
    }
  }
  function activePanel() {
    const main = one(root, 'home-assistant-main');
    const resolver = one(main, 'partial-panel-resolver');
    if (!resolver) return;
    const panels = find(resolver, '*').filter(node => node.localName.startsWith('ha-panel-'));
    if (panels.length === 1) return panels[0];
  }
  const gone = nodes => nodes.every(node => !node.isConnected);
  const layoutsOf = view => [view, view?.shadowRoot].flatMap(tree =>
    Array.from(tree?.children ?? []).filter(node => node.localName.endsWith('-view')));
  const cardsOf = config => [...(config?.cards ?? []),
    ...(config?.sections ?? []).flatMap(section => section.cards ?? [])];
  const isDashboard = panel => panel.localName === 'ha-panel-lovelace' || panel.localName === 'ha-panel-home';
  // What is on the page, finished or not. `matches`: the active panel and the
  // selected view fit the address, whatever they contain. `conflicts`: one of
  // them does not. A dashboard still without a view does neither.
  function structure() {
    const panel = activePanel();
    if (!panel) return { layouts: [], cards: [], configs: [], matches: false, conflicts: false };
    const { prefix, path } = panel.route ?? {};
    let matches = typeof prefix === 'string' && typeof path === 'string' &&
      (prefix + path).replace(/\/$/, '') === window.location.pathname.replace(/\/$/, '');
    if (!isDashboard(panel)) {
      const content = one(panel, 'main, [role=main], #content') ??
        one(panel, ':scope > :not(style,script,link,header,ha-top-app-bar-fixed)');
      return { panel, layouts: content ? [content] : [], cards: [], configs: [], matches,
        conflicts: !matches };
    }
    const hui = one(panel, 'hui-root'), view = one(hui, 'hui-view');
    const index = view?.index ?? hui?.lovelace?.current_view;
    const config = hui?.lovelace?.config?.views?.[index];
    const target = path?.replace(/^\//, '') || '0';
    const routed = matches;
    matches &&= !!view && Number.isInteger(index) && !!config &&
      (hui.lovelace.current_view === undefined || hui.lovelace.current_view === index) &&
      (target === String(index) || target === config.path);
    const layouts = layoutsOf(view);
    return { panel, hui, view, layouts, matches, conflicts: !routed || (!!view && !matches),
      configs: cardsOf(config),
      cards: layouts.flatMap(layout => find(layout, 'hui-card')) };
  }
  function selection() {
    const panel = activePanel();
    if (!panel) return;
    const { prefix, path } = panel.route ?? {};
    if (typeof prefix !== 'string' || typeof path !== 'string' ||
        (prefix + path).replace(/\/$/, '') !== window.location.pathname.replace(/\/$/, '')) return;
    let hui, view = panel, content, index, config;
    if (isDashboard(panel)) {
      hui = one(panel, 'hui-root');
      view = one(hui, 'hui-view');
      if (!view) return;
      index = view.index ?? hui.lovelace?.current_view;
      config = hui.lovelace?.config?.views?.[index];
      const target = path.replace(/^\//, '') || '0';
      if (!Number.isInteger(index) || !config || (hui.lovelace.current_view !== undefined &&
          hui.lovelace.current_view !== index) ||
          (target !== String(index) && target !== config.path)) return;
      const layouts = layoutsOf(view).filter(visible);
      if (layouts.length !== 1) return;
      content = layouts[0];
    } else {
      content = one(panel, 'main, [role=main], #content') ??
        one(panel, ':scope > :not(style,script,link,header,ha-top-app-bar-fixed)');
    }
    if (!laidOut(content) || /spinner|progress|loading/.test(content.localName) ||
        content.matches('[aria-busy=true]') ||
        find(content, 'ha-spinner, ha-circular-progress, [role=progressbar], [aria-busy=true]').length) return;
    const renderPath = [];
    const rendered = renderedNode(content, renderPath);
    if (!rendered) return;
    const cards = find(content, 'hui-card').filter(laidOut);
    return { panel, hui, view, content, rendered, renderPath, index, cards, configs: cardsOf(config),
      bindings: cards.map(card => card.config) };
  }
  // The view being left, also when it never finished. Undefined: unknown.
  function leaving() {
    const selected = selection(), shape = structure();
    const roots = selected ? [selected.content] :
      shape.layouts.length ? shape.layouts : shape.view ? [shape.view] :
        shape.panel && !isDashboard(shape.panel) ? [shape.panel] : [];
    // A view from before this one may still be on the page too.
    const earlier = visit?.prior?.roots.filter(node => node.isConnected) ?? [];
    if (!roots.length && !earlier.length) return;
    return { roots: Array.from(new Set([...roots, ...earlier])), content: selected?.content,
      rendered: selected?.rendered, cards: selected?.cards ?? shape.cards,
      configs: selected?.configs ?? shape.configs };
  }
  function committed(selected, prior) {
    if (!prior) return false;
    // `roots` also holds views from before the one being left.
    if (prior.content ? !prior.roots.includes(selected.content) : gone(prior.roots)) return true;
    // On layout reuse require an actual mount bound to the selected view's
    // card configuration, not a sensor update or replacement in the old view.
    return !prior.rendered?.isConnected && selected.cards.length > 0 &&
      selected.cards.every(card => !prior.cards.includes(card) && renderedNode(card) &&
        selected.configs.includes(card.config) && !prior.configs.includes(card.config));
  }
  function same(a, b) {
    return !!a && !!b && a.panel === b.panel && a.view === b.view &&
      a.content === b.content && a.rendered === b.rendered && a.index === b.index &&
      a.renderPath.length === b.renderPath.length &&
      a.renderPath.every((node, i) => node === b.renderPath[i]) &&
      a.cards.length === b.cards.length &&
      a.cards.every((card, i) => card === b.cards[i] && a.bindings[i] === b.bindings[i]);
  }
  function current(state) {
    arrive();
    return state === active && state.visit === visit && window.location.href === state.url && root.isConnected;
  }
  function stop() {
    if (!active) return;
    const state = active;
    active = undefined;
    window.clearInterval(state.timer);
    state.end();
    state.broke(false);
  }
  // HA replaces a dashboard root with its configured first view between
  // removing the old panel and mounting hui-view. This gap is not a commit.
  function defaultViewRedirect(event) {
    if (event.navigationType !== 'replace' || !visit?.prior || !gone(visit.prior.roots)) return false;
    const panel = activePanel();
    if (!panel || !isDashboard(panel)) return false;
    const { prefix, path } = panel.route ?? {};
    if (path !== '' || !/^\/[^/]+$/.test(prefix) ||
        window.location.pathname.replace(/\/$/, '') !== prefix) return false;
    const hui = one(panel, 'hui-root');
    const first = hui?.lovelace?.config?.views?.[0]?.path;
    return typeof first === 'string' && /^[^/?#]+$/.test(first) &&
      event.destination.url === window.location.origin + prefix + '/' + first &&
      !hui.querySelector('hui-view') && !hui.shadowRoot?.querySelector('hui-view');
  }
  // An announced address counts only once it is really the address.
  function arrive() {
    if (pending?.url === window.location.href) visit = pending;
    if (visit?.url === window.location.href) pending = undefined;
  }
  // Chromium fires navigate synchronously before history changes. The
  // document handle survives epoch retirement: even two pushStates in one
  // task must snapshot the intervening outlet before its route is replaced.
  window.navigation?.addEventListener('navigate', event => {
    if (event.destination.url === window.location.href) return;
    arrive();
    pending = { url: event.destination.url, since: clock(),
      prior: defaultViewRedirect(event) ? visit.prior : leaving() };
  });
  // What was there at the proof is still there, and fits the address. Cards may
  // change and scroll away, but none may belong to the previous view.
  function holds(proof) {
    if (!proof) return false;
    const { prior } = visit, shape = structure();
    if (shape.conflicts) return false;
    for (const part of ['panel', 'hui', 'view'])
      if (proof[part] && proof[part] !== shape[part]) return false;
    if (proof.content && !shape.layouts.includes(proof.content)) return false;
    return !shape.layouts.some(node => node !== proof.content && prior?.roots.includes(node)) &&
      !shape.cards.some(card => prior?.configs.includes(card.config) && !shape.configs.includes(card.config));
  }
  const proven = () => visit?.url === window.location.href && holds(visit.proof);
  function arm({ url, version, fresh }) {
    stop();
    arrive();
    if (visit?.url !== url) visit = { url, since: clock() };
    if (fresh) visit.fresh = true;
    const state = active = { url, version, visit };
    state.ended = new Promise(resolve => { state.end = resolve; });
    state.broken = new Promise(resolve => { state.broke = resolve; });
    function observe() {
      if (!current(state)) return stop();
      // Tell the monitor, but keep tracking: a later paint may succeed.
      if (state.watched && !proven()) {
        state.broke(false);
        state.watched = false;
      }
    }
    state.timer = window.setInterval(observe, 100);
    observe();
  }
  // Never wait for animation frames alone: a display that hangs stops them.
  const pause = (state, ms, work) => new Promise(resolve => {
    const timer = window.setTimeout(resolve, ms);
    for (const event of [state.ended, work]) event?.then(() => {
      window.clearTimeout(timer);
      resolve();
    });
  });
  // The selected view has finished its components and kept its place for two frames.
  async function finished(state, selected, until) {
    const waiting = () => current(state) && clock() < until && same(selected, selection());
    async function during(work) {
      let done = false;
      const settled = work.then(() => { done = true; });
      while (!done && waiting()) await pause(state, 50, settled);
      return done && waiting();
    }
    const components = new Set([selected.panel, selected.hui, selected.view, selected.content,
      selected.rendered, ...selected.renderPath, ...selected.cards]);
    let complete = false;
    const updates = Promise.all(Array.from(components, node => node?.updateComplete))
      .then(results => { complete = !results.includes(false); }, () => {});
    const frame = () => new Promise(resolve => window.requestAnimationFrame(resolve));
    return await during(updates) && complete && await during(frame()) && await during(frame());
  }
  // true: this is certainly the new page. 'reload': 3 s passed without proof.
  // false: stopped, armed again or moved to another address.
  async function paint(version) {
    const state = active;
    if (state?.version !== version || !current(state)) return false;
    if (proven()) return true;
    const { proof: earlier, prior, fresh, since } = visit;
    // This address was proven before but its view changed: give it 3 s from now.
    const until = (earlier ? clock() : since) + limit;
    const recognized = selected => earlier ?
      !selected.cards.some(card => prior?.configs.includes(card.config) && !selected.configs.includes(card.config)) &&
        !(prior?.roots.includes(selected.content) && selected.content !== earlier.content) :
      fresh || committed(selected, prior);
    function accept({ panel, hui, view, content }) {
      visit.proof = { panel, hui, view, content };
      return true;
    }
    while (current(state)) {
      if (earlier && proven()) return true;
      const selected = selection();
      const known = selected && recognized(selected);
      if (clock() >= until) {
        if (known) return accept(selected);
        const shape = structure();
        if (!earlier && (fresh ? !shape.conflicts : prior && gone(prior.roots) && shape.matches))
          return accept({ ...shape, content: shape.layouts[0] });
        return 'reload';
      }
      if (known && await finished(state, selected, until)) return accept(selected);
      if (current(state)) await pause(state, Math.min(50, Math.max(0, until - clock())));
    }
    return false;
  }
  return { arm, paint, stop,
    monitor: version => {
      if (active?.version !== version || !current(active) || !proven()) return false;
      if (!active.watched) active.broken = new Promise(resolve => { active.broke = resolve; });
      active.watched = true;
      return active.broken;
    },
    verify: version => active?.version === version && current(active) && proven() };
}

// Serialized by Playwright into the existing main world. Nothing outside this
// function is in scope there. Keep HA objects and unprojected results here.
function install(identity) {
  const navigating = identity?.navigation === true;
  // The proof owner passes its ID alone; Playwright accepts one page argument.
  const userId = typeof identity === 'string' ? identity : identity.userId;
  const expectedUrl = typeof identity === 'string' ?
    'http://homeassistant:8123/guition-proof/proof' : identity.expectedUrl;
  const removers = [];
  let resolve;
  const loss = new Promise(done => { resolve = done; });
  let lost = false;
  function fault() {
    lost = true;
    resolve(false);
  }
  function transition() {
    lost = true;
    resolve('transition');
  }
  function listen(target, events, handler = fault) {
    for (const event of events) {
      target.addEventListener(event, handler);
      removers.push(() => target.removeEventListener(event, handler));
    }
  }
  function close() {
    const clean = !lost;
    lost = true;
    resolve(clean);
    for (const remove of removers) remove();
  }
  function check(ok) {
    if (!ok) throw new Error();
  }
  function account(value) {
    const { id, is_admin, is_owner } = value;
    check(id === userId && is_admin === false && is_owner === false);
    return { id, is_admin, is_owner };
  }
  function records(rows) {
    check(Array.isArray(rows) && rows.length > 0 && rows.length <= 64);
    const seen = new Set();
    const result = [];
    let current = 0;
    for (const { id, is_current } of rows) {
      check(typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) &&
        !seen.has(id) && typeof is_current === 'boolean');
      seen.add(id);
      if (is_current) current++;
      result.push([id, is_current]);
    }
    check(current === 1);
    return result;
  }
  try {
    const doc = document;
    const root = doc.querySelector('home-assistant');
    const connection = root.hass.connection;
    const socket = connection.socket;
    let launch;
    let ready = false;
    if (navigating) {
      listen(window, ['pagehide'], transition);
      listen(doc, ['freeze'], transition);
      listen(connection, ['disconnected', 'reconnect-error'], transition);
      listen(socket, ['close', 'error'], transition);
      listen(window, ['popstate', 'hashchange', 'resize', 'location-changed'], observe);
      listen(doc, ['visibilitychange'], observe);
      listen(connection, ['ready'], observe);
      for (const name of ['pushState', 'replaceState']) {
        const previous = window.history[name];
        function change(...args) {
          const value = previous.apply(this, args);
          observe();
          return value;
        }
        window.history[name] = change;
        removers.push(() => {
          if (window.history[name] === change) window.history[name] = previous;
        });
      }
      const timer = window.setInterval(observe, 100);
      removers.push(() => window.clearInterval(timer));
    } else {
      listen(window, ['pagehide', 'popstate', 'hashchange', 'resize']);
      listen(doc, ['visibilitychange', 'freeze']);
      listen(connection, ['disconnected', 'ready', 'reconnect-error']);
      listen(socket, ['close', 'error']);
    }
    function observe() {
      if (lost) return;
      try { sample(true); } catch { fault(); }
    }
    function absent() {
      const node = doc.getElementById('ha-launch-screen');
      if (node === null) {
        check(!launch || (launch.ownerDocument === doc && launch.isConnected === false));
        return true;
      }
      check(!ready && node.nodeType === 1 && node.ownerDocument === doc &&
        node.isConnected === true && (!launch || node === launch));
      launch = node;
      return false;
    }
    function sample(presenting = false) {
      check(!lost && doc === document && doc === window.document);
      const currentRoot = doc.querySelector('home-assistant');
      if (navigating && (currentRoot !== root || currentRoot?.hass?.connection !== connection ||
          connection.socket !== socket || socket.readyState !== 1 || !connection.connected ||
          !currentRoot?.hass?.connected || doc.visibilityState !== 'visible' ||
          doc.readyState === 'loading' ||
          window.location.href !== expectedUrl || (ready && doc.getElementById('ha-launch-screen'))))
        transition();
      if (presenting || ready) check(currentRoot === root);
      const hass = currentRoot.hass;
      const { innerWidth: width, innerHeight: height, location: { href: url } } = window;
      const { readyState, url: socketUrl } = socket;
      const visible = doc.visibilityState === 'visible';
      const connected = hass.connected === true && connection.connected === true;
      check(!lost && connection === hass.connection &&
        socket === connection.socket && connected && readyState === 1 && visible &&
        typeof hass.callWS === 'function' && width === 1280 && height === 800 &&
        url === expectedUrl &&
        socketUrl === 'ws://homeassistant:8123/api/websocket');
      if (ready) check(absent());
      return { hass, snapshot: { connected, readyState, visible, width, height, url, socketUrl,
        user: account(hass.user) } };
    }
    async function presentation() {
      try {
        sample(true);
        if (ready) return 'absent';
        if (absent()) {
          ready = true;
          return 'absent';
        }
        // Yield one frame only. The owner must authorize the next lookup.
        if (!navigating) await new Promise(resolve => window.requestAnimationFrame(resolve));
        return 'present';
      } catch {
        fault();
        return null;
      }
    }
    async function read(probe) {
      try {
        const { hass, snapshot } = sample();
        if (probe === 'snapshot1' || probe === 'snapshot2' || probe === 'snapshot3') return snapshot;
        check(probe === 'records' || probe === 'user' || (probe === 'liveUser' && ready));
        const type = probe === 'records' ? 'auth/refresh_tokens' : 'auth/current_user';
        const request = hass.callWS({ type });
        const value = navigating ? await Promise.race([request, loss]) : await request;
        sample();
        return probe === 'records' ? records(value) : account(value);
      } catch {
        fault();
        return null;
      }
    }
    function facts() {
      try { return sample().snapshot; }
      catch {
        fault();
        return null;
      }
    }
    sample();
    return { read, facts, presentation, loss, close, active: () => !lost };
  } catch {
    fault();
    close();
    return null;
  }
}

function createHaPage(options) {
  const { page, userId } = options;
  let handle;
  let monitor;
  const session = createPageSession(options, async () => {
    if (!handle) return;
    try {
      await handle.evaluate(evaluations.close);
      await monitor;
    } finally {
      await handle.dispose();
    }
  });

  function start(budget) {
    return session.run(budget, null, async (_, __, current) => {
      requirePage(!handle);
      handle = await page.evaluateHandle(install, userId);
      current();
      monitor = handle.evaluate(evaluations.monitor).then(clean => {
        if (clean !== true) session.lose();
      }, session.lose);
      requirePage(await handle.evaluate(evaluations.active) === true);
    });
  }

  function check(command, budget) {
    return session.run(budget, () => command, async ({ remainingMs, ...echo }, _, current) => {
      if (echo.phase === 'pre-D') {
        for (;;) {
          const status = await handle.evaluate(evaluations.presentation);
          current();
          if (status === 'absent') break;
          requirePage(status === 'present');
        }
      }
      const result = await handle.evaluate(evaluations.read, echo.probe);
      return { ...echo, op: 'current', result };
    });
  }

  function facts(budget) {
    return session.runFacts(budget, () => handle.evaluate(evaluations.facts));
  }

  return Object.freeze({ start, facts, check, retireB: session.retireB, dispose: session.dispose });
}

module.exports = { createHaPage, createPageSession, requirePage, exact, evaluations, trackOutlet,
  install, validateResult };
