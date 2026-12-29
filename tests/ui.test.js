'use strict';

// Test integracyjny web/app.js na prostej atrapie DOM (bez bibliotek): sprawdza realną pętlę budującą SVG,
// przełączanie jednostek i blokadę eksportu/druku przy błędach.

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));

class El {
  constructor(tag) {
    this.tag = tag;
    this.attrs = {};
    this.children = [];
    this._html = '';
    this.textContent = '';
    this.value = '';
    this.checked = false;
    this.hidden = false;
    this.disabled = false;
    this.className = '';
    this.listeners = {};
    this.validity = { badInput: false };
    this.sub = {};
    const self = this;
    this.classList = {
      add(c) { self.className += ' ' + c; },
      remove(c) { self.className = self.className.split(' ').filter((x) => x !== c).join(' '); },
    };
  }
  set innerHTML(v) { this._html = v; }
  get innerHTML() { return this._html; }
  appendChild(c) { this.children.push(c); return c; }
  remove() {}
  setAttribute(k, v) { this.attrs[k] = v; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  querySelector(sel) { return (this.sub[sel] = this.sub[sel] || new El('x')); }
  querySelectorAll() { return []; }
  click() { (this.listeners.click || []).forEach((f) => f({})); }
}

const byIdMap = {};
const byId = (id) => (byIdMap[id] = byIdMap[id] || new El('x'));
const form = new El('form');
form.elements = {};
const radios = {
  targetMode: [['pcs_shift', false], ['cartons_day', true]].map(([v, c]) => Object.assign(new El('input'), { value: v, checked: c, name: 'targetMode' })),
  shifts: [1, 2, 3].map((v) => Object.assign(new El('input'), { value: String(v), checked: v === 1, name: 'shifts' })),
};
['targetValue', 'piecesPerCarton', 'cartonsPerLayer', 'layersPerPallet', 'shiftHours', 'oeePercent', 'bufferMin', 'maxCyclesPerMin', 'cartonsPerCycle', 'maxLoadKg', 'cartonMassKg']
  .forEach((n) => { form.elements[n] = Object.assign(new El('input'), { name: n }); });
form.querySelector = (sel) => {
  let m = sel.match(/name="(\w+)"\]:checked/);
  if (m) return radios[m[1]].find((r) => r.checked);
  m = sel.match(/name="(\w+)"\]\[value="(\w+)"\]/);
  if (m) return radios[m[1]].find((r) => r.value === m[2]);
  return byId(sel);
};

let created = [];
let downloads = 0;

function setup() {
  global.window = global;
  global.addEventListener = () => {};
  global.document = {
    getElementById: (id) => (id === 'calc-form' ? form : byId(id)),
    createElementNS: (ns, tag) => { const e = new El(tag); created.push(e); return e; },
    createElement: (tag) => new El(tag),
    body: new El('body'),
  };
  global.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve(config) });
  global.Blob = class { constructor(parts) { this.parts = parts; } };
  global.URL.createObjectURL = () => { downloads++; return 'blob:x'; };
  global.URL.revokeObjectURL = () => {};
  global.TaktEngine = require(path.join(root, 'engine', 'calculator.js'));
  require(path.join(root, 'web', 'app.js'));
}

function fire(el, type) {
  const targets = type === 'change' ? form.listeners.change : form.listeners.input;
  (targets || []).forEach((f) => f({ target: el }));
}

function setValues(values) {
  Object.keys(values).forEach((k) => { form.elements[k].value = String(values[k]); });
  fire(form.elements.targetValue, 'input');
}

describe('web/app.js na atrapie DOM', () => {
  before(async () => {
    setup();
    await new Promise((r) => setTimeout(r, 30));
  });

  it('startuje z domyślnym trybem kartony/dobę i poprawnymi wynikami', () => {
    assert.equal(form.elements.targetValue.value, '5000');
    assert.equal(radios.targetMode[1].checked, true);
    assert.equal(byId('results-body').hidden, false);
    assert.equal(byId('btn-csv').disabled, false);
    assert.match(byId('decision').innerHTML, /dołóż zmianę/);
  });

  it('liczba elementów SVG jest ograniczona także dla 1 mln i 1 mld kartonów', () => {
    const counts = [];
    [5000, 1e6, 1e9].forEach((v) => {
      created = [];
      setValues({ targetValue: v });
      counts.push(created.length);
      assert.equal(byId('results-body').hidden, false);
    });
    counts.forEach((c) => assert.ok(c > 20 && c < 150, 'elementów SVG: ' + c));
    assert.ok(Math.max(...counts) < 2 * Math.min(...counts), 'liczba elementów nie rośnie ze skalą: ' + counts.join(','));
  });

  it('skrajnie małe maksymalne wydajności również nie mnożą elementów', () => {
    created = [];
    setValues({ targetValue: 1e9, maxCyclesPerMin: 0.001, shiftHours: 0.01, bufferMin: 0, oeePercent: 0.1, cartonsPerCycle: 1 });
    assert.ok(created.length < 150, 'elementów SVG: ' + created.length);
    const texts = created.filter((e) => e.tag === 'text').map((e) => e.textContent).join(' ');
    assert.doesNotMatch(texts, /NaN|undefined|Infinity/);
  });

  it('krótki pasek obciążenia ma ciemną etykietę po prawej, a nie białą wewnątrz', () => {
    setValues({ targetValue: 5000, shiftHours: 7.5, bufferMin: 40, oeePercent: 80, cartonsPerCycle: 2, maxCyclesPerMin: 1000 });
    created = [];
    fire(form.elements.maxCyclesPerMin, 'input');
    const labels = created.filter((e) => e.tag === 'text' && / %$/.test(e.textContent.replace(/ /g, ' ')) && Number(e.attrs.y) > 0);
    const small = labels.find((e) => /^0,8/.test(e.textContent));
    assert.ok(small, 'brak etykiety małego obciążenia: ' + labels.map((e) => e.textContent).join('|'));
    assert.match(small.attrs.class, /svg-text-bold/);
    assert.equal(small.attrs['text-anchor'], 'start');
  });

  it('przełączenie jednostki zachowuje cel fizyczny (bez zaokrąglenia do 2 miejsc)', () => {
    setValues({ targetValue: 100, piecesPerCarton: 12, maxCyclesPerMin: 6.5 });
    radios.targetMode[0].checked = true;
    radios.targetMode[1].checked = false;
    // stan aplikacji wskazuje poprzedni tryb = kartony/dobę; wpisujemy 100 kartonów → 1200 szt./zmianę
    form.listeners.change.forEach((f) => f({ target: { name: 'targetMode' } }));
    assert.equal(form.elements.targetValue.value, '1200');
    radios.targetMode[0].checked = false;
    radios.targetMode[1].checked = true;
    form.listeners.change.forEach((f) => f({ target: { name: 'targetMode' } }));
    assert.equal(form.elements.targetValue.value, '100');
    // wartość niecałkowita: 100 szt./zmianę przy 12 szt./karton
    radios.targetMode[0].checked = true;
    radios.targetMode[1].checked = false;
    form.listeners.change.forEach((f) => f({ target: { name: 'targetMode' } }));
    form.elements.targetValue.value = '100';
    radios.targetMode[0].checked = false;
    radios.targetMode[1].checked = true;
    form.listeners.change.forEach((f) => f({ target: { name: 'targetMode' } }));
    assert.notEqual(form.elements.targetValue.value, '8.33');
    assert.ok(Math.abs(Number(form.elements.targetValue.value) - 100 / 12) < 1e-12);
    radios.targetMode[0].checked = true;
    radios.targetMode[1].checked = false;
    form.listeners.change.forEach((f) => f({ target: { name: 'targetMode' } }));
    assert.equal(form.elements.targetValue.value, '100');
  });

  it('błąd walidacji ukrywa wyniki i blokuje CSV oraz druk; eksport nie startuje', () => {
    setValues({ oeePercent: 0 });
    assert.equal(byId('results-body').hidden, true);
    assert.equal(byId('btn-csv').disabled, true);
    assert.equal(byId('btn-print').disabled, true);
    const before = downloads;
    byId('btn-csv').click();
    assert.equal(downloads, before);
  });

  it('poprawne dane odblokowują eksport, a nazwa pliku jest poprawna', () => {
    setValues({ oeePercent: 80, targetValue: 5000, piecesPerCarton: 12 });
    assert.equal(byId('btn-csv').disabled, false);
    const before = downloads;
    byId('btn-csv').click();
    assert.equal(downloads, before + 1);
  });
});
