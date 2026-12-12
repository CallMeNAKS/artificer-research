const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../artificer-research/notebook.js'), 'utf8');

function fixture(initial) {
  const gm = { id: 'gm', isGM: true, can: () => true };
  const editor = { id: 'editor' }, observer = { id: 'observer' }, outsider = { id: 'outsider' };
  const permissions = new Map([[gm, 3], [editor, 3], [observer, 2]]);
  let grants = initial === undefined ? {} : { character: initial };
  let projects = [{ id: 'kept' }], confirm = true, writes = 0, renders = 0, tab;
  const actor = {
    id: 'character', name: 'PC', type: 'character',
    testUserPermission: (user, level) => (permissions.get(user) ?? 0) >= (level === 'OWNER' ? 3 : 2),
    canUserModify: (user) => (permissions.get(user) ?? 0) === 3,
    getFlag: () => projects, setFlag: async (_module, _flag, value) => { projects = value; writes++; },
  };
  const other = { ...actor, id: 'other' };
  const hooks = new Map(), hooksOnce = new Map();
  class ApplicationV2 {}
  class ActorSheetV2 {
    constructor() { this.actor = actor; this.rendered = true; }
    async render() { renders++; }
  }
  const sheet = new ActorSheetV2();
  const game = { user: gm, actors: new Map([[actor.id, actor], [other.id, other]]), settings: {
    register: () => {}, get: () => grants, set: async (_module, _setting, value) => { grants = value; }
  } };
  const instances = new Map([['sheet', sheet]]);
  const sandbox = { document: { querySelector: () => null }, structuredClone, console, game,
    foundry: { applications: { instances, sheets: { ActorSheetV2 }, api: {
      ApplicationV2, HandlebarsApplicationMixin: (base) => base, DialogV2: { confirm: async () => confirm }
    } } },
    ui: { notifications: { info: () => {}, error: (message) => { throw new Error(message); } } },
    Hooks: { on: (name, fn) => hooks.set(name, fn), once: (name, fn) => hooksOnce.set(name, fn) }
  };
  vm.runInNewContext(source.replace('  Hooks.once("init", () => {',
    '  globalThis.exposed={readNotebook, updateNotebook, canEditLaboratory, setNotebookMarkup, planRowsMarkup, timePercent, removeQuickHour};\n  Hooks.once("init", () => {'), sandbox);
  hooksOnce.get('tidy5e-sheet.ready')({
    isTidy5eSheet: (app) => app.tidy === true,
    models: { HtmlTab: class { constructor(opts) { Object.assign(this, opts); } } },
    registerCharacterTab: (entry) => { tab = entry; },
  });
  const setUser = (user) => { game.user = user; };
  const controls = (user, forSheet = sheet) => {
    setUser(user);
    const entries = [];
    hooks.get('getHeaderControlsActorSheetV2')(forSheet, entries);
    return entries;
  };
  return { gm, editor, observer, outsider, actor, other, tab, hooks, controls, setUser, ...sandbox.exposed,
    grants: () => grants, projects: () => projects, writes: () => writes, renders: () => renders,
    async toggle(ok = true) {
      confirm = ok;
      await controls(gm).find((entry) => entry.action === 'ar-configure-access').onClick();
    }
  };
}

test('GM grants a laboratory to one character, not to an account or every actor', async () => {
  const f = fixture();
  for (const user of [f.gm, f.editor, f.observer]) {
    f.setUser(user);
    assert.equal(f.tab.enabled({actor: f.actor}), false);
  }
  assert.equal(f.controls(f.editor).length, 0);
  await f.toggle(false);
  assert.equal(f.grants().character, undefined);
  await f.toggle();
  assert.equal(f.grants().character, true);
  for (const user of [f.gm, f.editor, f.observer]) {
    f.setUser(user);
    assert.equal(f.tab.enabled({actor: f.actor}), true);
    assert.equal(f.tab.enabled({actor: f.other}), false);
  }
  f.setUser(f.outsider);
  assert.equal(f.tab.enabled({actor: f.actor}), false);
});

test('legacy grants still show the tab, including on Tidy sheets with custom tab lists', () => {
  for (const grant of ['old-user', ['old-user']]) {
    const f = fixture(grant);
    assert.equal(f.controls(f.observer, {actor:f.actor, tidy:true}).length, 0);
    const ctx = {tabs:[{id:'journal'}]};
    const prepare = f.hooks.get('tidy5e-sheet.prepareSheetContext');
    prepare(f.actor, {tidy:true}, ctx);
    prepare(f.actor, {tidy:true}, ctx);
    assert.deepEqual(ctx.tabs.map((tab) => tab.id), ['journal', f.tab.tabId]);
    f.setUser(f.outsider);
    const disabled = {tabs:[{id:'journal'}]};
    prepare(f.actor, {tidy:true}, disabled);
    assert.deepEqual(disabled.tabs.map((tab) => tab.id), ['journal']);
  }
});

test('owners edit the same actor journal, observers see it read-only, revocation preserves records', async () => {
  const f = fixture(true);
  f.setUser(f.editor);
  await f.updateNotebook(f.actor, (projects) => projects.push({id:'new'}));
  f.setUser(f.observer);
  assert.equal(f.canEditLaboratory(f.actor), false);
  assert.deepEqual(f.readNotebook(f.actor).map((p) => p.id), ['kept','new']);
  await assert.rejects(() => f.updateNotebook(f.actor, () => {}), {name:'RangeError'});
  assert.equal(f.writes(), 1);
  await f.toggle();
  assert.equal(f.grants().character, undefined);
  assert.deepEqual(f.projects().map((p) => p.id), ['kept','new']);
  f.hooks.get('updateActor')(f.actor, {ownership: {}});
  assert.equal(f.renders(), 1);
});

test('form markup is parsed in a detached template before inserting it in a Foundry sheet', () => {
  const f = fixture(true);
  const template = { content: { form: true } };
  const host = {
    ownerDocument: { createElement: (tag) => { assert.equal(tag, 'template'); return template; } },
    replaceChildren: (node) => assert.equal(node, template.content),
    set innerHTML(_) { throw new Error('Do not parse a nested form directly in the sheet'); },
  };
  f.setNotebookMarkup(host, '<dialog><form></form></dialog>');
  assert.equal(template.innerHTML, '<dialog><form></form></dialog>');
});

test('plan supports logging time for a project and all its subtasks regardless of the budget', () => {
  const f = fixture(true);
  const project = { id: 'p', title: 'Build', status: 'active', targetMinutes: 120, entries: [],
    items: [{ id:'first', text:'Start', targetMinutes:60, checked:false }, { id:'done', text:'Earlier', targetMinutes:15, checked:true }] };
  const markup = f.planRowsMarkup([project], 1, true);
  assert.match(markup, /class="ar-plan-card"/);
  assert.match(markup, /Записать время в проект/);
  assert.doesNotMatch(markup, /<details class="ar-plan-task-time"/);
  assert.match(markup, /data-ar="plan-add-time"\s*data-id="p" data-task-id=""/);
  assert.match(markup, /data-ar="plan-add-time"\s*data-id="p" data-task-id="first"/);
  assert.match(markup, /data-ar="plan-add-time"\s*data-id="p" data-task-id="done"/);
  assert.doesNotMatch(f.planRowsMarkup([project], 1, false), /plan-add-time/);
  assert.doesNotMatch(f.planRowsMarkup([{...project, status:'archived'}], 1, true), /plan-add-time/);
});

test('time percentages keep overruns and omit a zero plan', () => {
  const f = fixture(true);
  assert.equal(f.timePercent(30,60),50);
  assert.equal(f.timePercent(0,60),0);
  assert.equal(f.timePercent(75,60),125);
  assert.equal(f.timePercent(45,0),null);
  const html = f.planRowsMarkup([{id:'p',title:'P',status:'active',targetMinutes:60,
    entries:[{taskId:'first',minutes:30}],items:[{id:'first',text:'Task',checked:true,targetMinutes:40,
      conditionId:'chosen',conditions:[{id:'chosen',minutes:20}]}]}],null,true);
  assert.match(html,/50%/);
  assert.match(html,/150%/);
});

test('minus one hour removes only the newest quick entry for that exact row', () => {
  const f = fixture(true);
  const project = { status:'active', entries:[
    { id:'manual', taskId:'a', minutes:60 },
    { id:'different', taskId:'b', minutes:60, quickHour:true },
    { id:'quick-new', taskId:'a', minutes:60, quickHour:true },
    { id:'quick-old', taskId:'a', minutes:60, quickHour:true },
    { id:'general', taskId:'', minutes:60, quickHour:true },
  ]};
  f.removeQuickHour(project,'a');
  assert.deepEqual(project.entries.map((entry) => entry.id), ['manual','different','quick-old','general']);
  f.removeQuickHour(project,'a');
  assert.throws(() => f.removeQuickHour(project,'a'), {name:'RangeError'});
  assert.deepEqual(project.entries.map((entry) => entry.id), ['manual','different','general']);
});
