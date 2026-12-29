(function () {
  'use strict';

  const E = window.TaktEngine;
  const D = E.DEC;
  const NS = 'http://www.w3.org/2000/svg';

  const form = document.getElementById('calc-form');
  const $ = function (id) { return document.getElementById(id); };
  const btnCsv = $('btn-csv');
  const btnPrint = $('btn-print');

  const state = { config: null, mode: 'pcs_shift', lastResult: null };

  const FIELD_NAMES = [
    'targetValue', 'piecesPerCarton', 'cartonsPerLayer', 'layersPerPallet', 'shiftHours', 'oeePercent',
    'bufferMin', 'maxCyclesPerMin', 'cartonsPerCycle', 'maxLoadKg', 'cartonMassKg',
  ];

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  const n = function (x, d, trim) { return E.fmtNumber(x, d, { trim: !!trim }); };
  const pct = function (x) { return E.fmtPercent(x); };

  // ---------- odczyt formularza ----------

  function field(name) {
    return form.elements[name];
  }

  function readRaw() {
    const raw = {};
    raw.targetMode = form.querySelector('input[name="targetMode"]:checked').value;
    raw.shifts = form.querySelector('input[name="shifts"]:checked').value;
    FIELD_NAMES.forEach(function (name) {
      const el = field(name);
      // Pole type=number zwraca '' także dla tekstu niebędącego liczbą — rozróżniamy to przez badInput.
      raw[name] = el.validity && el.validity.badInput ? 'niepoprawna' : el.value;
    });
    return raw;
  }

  function writeDefaults(d) {
    form.querySelector('input[name="targetMode"][value="' + d.targetMode + '"]').checked = true;
    form.querySelector('input[name="shifts"][value="' + d.shifts + '"]').checked = true;
    FIELD_NAMES.forEach(function (name) {
      const v = d[name];
      field(name).value = v === undefined || v === null ? '' : String(v);
    });
    $('oee-range').value = d.oeePercent;
    state.mode = d.targetMode;
  }

  // ---------- SVG ----------

  function svgEl(tag, attrs, text) {
    const el = document.createElementNS(NS, tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function toneClass(t) {
    return 'svg-' + (t || 'info');
  }

  /** Etykieta wartości słupka: bardzo duże liczby skracamy (mln, mld), by mieściły się w słupku. */
  function valueLabel(v, isPercent, full) {
    if (!full && v >= 1e6) return E.fmtCompact(v, 1) + (isPercent ? ' %' : '');
    return isPercent ? pct(v) : n(v, D.perMin);
  }

  function renderChart(res) {
    const model = E.chartModel(res);
    const host = $('chart-host');
    host.textContent = '';
    if (!model) return;
    const W = 640;
    const H = 350;
    const m = { l: 62, r: model.limit != null ? 118 : 22, t: 40, b: 96 };
    const pw = W - m.l - m.r;
    const ph = H - m.t - m.b;
    const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-labelledby': 'chart-title chart-desc' });
    svg.appendChild(svgEl('title', { id: 'chart-title' }, model.title));
    const desc = model.bars.map(function (b) {
      return E.shiftNom(b.shifts) + ': ' + (b.value == null ? 'niedostępne' : valueLabel(b.value, model.mode === 'load', true) + (model.mode === 'load' ? '' : ' ' + model.unit));
    }).join('; ');
    svg.appendChild(svgEl('desc', { id: 'chart-desc' }, desc + (model.limit ? '. Linia graniczna: 100%.' : '.')));

    const y = function (v) { return m.t + ph * (1 - v / model.axisMax); };
    svg.appendChild(svgEl('text', { x: m.l, y: 22, class: 'svg-text-bold' }, model.title));

    // Podziałki liczy silnik: najwyżej 6, niezależnie od skali (ochrona przed tysiącami elementów SVG).
    model.ticks.forEach(function (v) {
      svg.appendChild(svgEl('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: 'svg-grid' }));
      svg.appendChild(svgEl('text', { x: m.l - 8, y: y(v) + 4, 'text-anchor': 'end', class: 'svg-text-muted' },
        E.fmtCompact(v, model.axisMax < 10 ? 2 : model.axisMax < 100 ? 1 : 0)));
    });
    svg.appendChild(svgEl('line', { x1: m.l, x2: m.l, y1: m.t, y2: m.t + ph, class: 'svg-axis' }));
    svg.appendChild(svgEl('line', { x1: m.l, x2: W - m.r, y1: m.t + ph, y2: m.t + ph, class: 'svg-axis' }));
    svg.appendChild(svgEl('text', { x: 14, y: m.t + ph / 2, transform: 'rotate(-90 14 ' + (m.t + ph / 2) + ')', 'text-anchor': 'middle', class: 'svg-text-muted' },
      model.mode === 'load' ? 'Obciążenie stanowiska [%]' : 'Wymagane tempo [kartonów/min]'));

    const slot = pw / model.bars.length;
    const bw = Math.min(110, slot * 0.55);
    model.bars.forEach(function (b, i) {
      const cx = m.l + slot * i + slot / 2;
      if (b.value != null) {
        const top = y(Math.min(b.value, model.axisMax));
        svg.appendChild(svgEl('rect', { x: cx - bw / 2, y: top, width: bw, height: m.t + ph - top, rx: 3, class: toneClass(b.tone) }));
        if (b.isCurrent) {
          svg.appendChild(svgEl('rect', { x: cx - bw / 2 - 3, y: top - 3, width: bw + 6, height: m.t + ph - top + 3, rx: 4, class: 'svg-current' }));
        }
        svg.appendChild(svgEl('text', { x: cx, y: top - 8, 'text-anchor': 'middle', class: 'svg-text-bold' },
          valueLabel(b.value, model.mode === 'load')));
      } else {
        svg.appendChild(svgEl('text', { x: cx, y: m.t + ph - 10, 'text-anchor': 'middle', class: 'svg-text-muted' }, 'niedostępne'));
      }
      svg.appendChild(svgEl('text', { x: cx, y: m.t + ph + 20, 'text-anchor': 'middle', class: 'svg-text-bold' },
        E.shiftNom(b.shifts) + (b.isCurrent ? ' (bieżące)' : '')));
      svg.appendChild(svgEl('text', { x: cx, y: m.t + ph + 38, 'text-anchor': 'middle', class: 'svg-text-muted' }, b.statusLabel));
      if (b.extraLabel) {
        svg.appendChild(svgEl('text', { x: cx, y: m.t + ph + 54, 'text-anchor': 'middle', class: 'svg-text-limit' }, b.extraLabel));
      }
    });

    if (model.limit != null) {
      const yl = y(model.limit);
      const yb = y(model.borderline);
      const lx = W - m.r + 8;
      // Linie przez cały wykres; opisy w prawym marginesie, limit nad linią, próg pod linią — nie nachodzą na siebie.
      svg.appendChild(svgEl('line', { x1: m.l, x2: W - m.r + 4, y1: yb, y2: yb, class: 'svg-border' }));
      svg.appendChild(svgEl('line', { x1: m.l, x2: W - m.r + 4, y1: yl, y2: yl, class: 'svg-limit' }));
      svg.appendChild(svgEl('text', { x: lx, y: Math.min(yl - 5, yb - 14), class: 'svg-text-limit' }, 'Limit 100%'));
      svg.appendChild(svgEl('text', { x: lx, y: Math.max(yb + 15, yl + 15), class: 'svg-text-border' }, 'Próg ' + n(model.borderline, 0) + '%'));
      svg.appendChild(svgEl('line', { x1: m.l, x2: m.l + 28, y1: H - 26, y2: H - 26, class: 'svg-limit' }));
      svg.appendChild(svgEl('text', { x: m.l + 34, y: H - 22, class: 'svg-text-muted' }, 'limit wydajności stanowiska (100%)'));
      svg.appendChild(svgEl('line', { x1: m.l + 250, x2: m.l + 278, y1: H - 26, y2: H - 26, class: 'svg-border' }));
      svg.appendChild(svgEl('text', { x: m.l + 284, y: H - 22, class: 'svg-text-muted' }, 'próg „na granicy” (' + n(model.borderline, 0) + '%)'));
    } else {
      svg.appendChild(svgEl('text', { x: W - m.r, y: 22, 'text-anchor': 'end', class: 'svg-text-muted' }, 'Podaj wydajność stanowiska, aby zobaczyć limit 100%'));
    }
    svg.appendChild(svgEl('text', { x: m.l, y: H - 6, class: 'svg-text-muted' }, 'Ten sam cel dobowy rozłożony równo na 1, 2 i 3 zmiany'));
    host.appendChild(svg);
  }

  function gaugeRow(svg, y0, label, value, tone, detail, W, m) {
    const axisMax = Math.max(120, Math.ceil((value * 1.1) / 20) * 20);
    const bw = W - m.l - m.r;
    const x = function (v) { return m.l + bw * Math.min(v, axisMax) / axisMax; };
    svg.appendChild(svgEl('text', { x: m.l, y: y0 - 6, class: 'svg-text-bold' }, label));
    svg.appendChild(svgEl('text', { x: W - m.r, y: y0 - 6, 'text-anchor': 'end', class: 'svg-text' }, detail));
    svg.appendChild(svgEl('rect', { x: m.l, y: y0, width: bw, height: 22, rx: 4, class: 'svg-track' }));
    svg.appendChild(svgEl('rect', { x: m.l, y: y0, width: Math.max(2, x(value) - m.l), height: 22, rx: 4, class: toneClass(tone) }));
    svg.appendChild(svgEl('line', { x1: x(100), x2: x(100), y1: y0 - 3, y2: y0 + 26, class: 'svg-limit' }));
    svg.appendChild(svgEl('text', { x: x(100), y: y0 + 40, 'text-anchor': 'middle', class: 'svg-text-limit' }, '100%'));
    // Krótki pasek nie pomieści białego napisu — wtedy ciemna etykieta stoi na prawo od paska.
    const barEnd = x(value);
    const valText = valueLabel(value, true);
    if (barEnd - m.l < 80) {
      svg.appendChild(svgEl('text', { x: barEnd + 8, y: y0 + 16, 'text-anchor': 'start', class: 'svg-text-bold' }, valText));
    } else {
      svg.appendChild(svgEl('text', { x: Math.min(barEnd - 6, W - m.r - 4), y: y0 + 16, 'text-anchor': 'end', class: 'svg-text-white' }, valText));
    }
  }

  function renderGauge(res) {
    const host = $('gauge-host');
    host.textContent = '';
    const W = 640;
    const m = { l: 20, r: 20 };
    const rows = 2;
    const H = 20 + rows * 78;
    const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'Obciążenie wydajności cykli i wykorzystanie udźwigu względem limitu 100%' });
    const cap = res.capacity;
    const pay = res.payload;
    if (cap.checked) {
      gaugeRow(svg, 34, 'Wydajność cykli stanowiska', cap.loadPercent, E.STATUS[cap.status].tone,
        n(res.takt.cyclesPerMin, D.cycles) + ' z ' + n(cap.maxCyclesPerMin, D.cycles, true) + ' cykli/min', W, m);
    } else {
      svg.appendChild(svgEl('text', { x: m.l, y: 40, class: 'svg-text-muted' }, 'Wydajność cykli: limit nie został sprawdzony (brak maksymalnej wydajności stanowiska).'));
    }
    if (pay.checked) {
      gaugeRow(svg, 112, 'Udźwig stanowiska', pay.loadPercent, pay.status === 'overload' ? 'bad' : 'ok',
        n(pay.massPerCycleKg, pay.decimals, true) + ' z ' + n(pay.limitKg, pay.decimals, true) + ' kg w cyklu', W, m);
    } else {
      svg.appendChild(svgEl('text', { x: m.l, y: 120, class: 'svg-text-muted' }, 'Udźwig: limit nie został sprawdzony (podaj udźwig stanowiska i masę kartonu).'));
    }
    host.appendChild(svg);
  }

  // ---------- sekcje wyników ----------

  function palletSub(p, cartonsPerPallet) {
    const full = n(p.full, 0);
    if (p.fraction <= 0) return full + ' pełnych palet, bez reszty';
    return full + ' pełnych + ułamek ' + n(p.fraction, D.pallets) + ' palety (≈ ' + n(p.remainderCartons, D.count, true) + ' z ' + n(cartonsPerPallet, 0) + ' kartonów)';
  }

  function kpi(label, value, sub, tone) {
    return '<div class="kpi' + (tone ? ' tone-' + tone : '') + '"><div class="label">' + esc(label) + '</div><div class="value">' +
      esc(value) + '</div>' + (sub ? '<div class="sub">' + esc(sub) + '</div>' : '') + '</div>';
  }

  function renderKpis(res) {
    const cap = res.capacity;
    const capTone = cap.checked ? E.STATUS[cap.status].tone : 'info';
    const k = res.input.cartonsPerCycle;
    const html = [
      kpi('Wymagany takt linii', n(res.takt.secPerCarton, D.takt) + ' s/karton', 'czas cyklu: ' + n(res.takt.secPerCycle, D.takt) + ' s/cykl (' + k + ' kart./cykl)'),
      kpi('Wymagane tempo', n(res.takt.cartonsPerMin, D.perMin) + ' kart./min', n(res.takt.cyclesPerMin, D.cycles) + ' cykli/min'),
      kpi('Palety na zmianę', n(res.pallets.perShift.exact, D.pallets), palletSub(res.pallets.perShift, res.pallets.cartonsPerPallet)),
      kpi('Palety na dobę', n(res.pallets.perDay.exact, D.pallets), palletSub(res.pallets.perDay, res.pallets.cartonsPerPallet)),
      kpi(cap.checked && cap.reservePercent < 0 ? 'Deficyt wydajności' : 'Zapas wydajności',
        cap.checked ? pct(cap.reservePercent) : 'nie sprawdzono',
        cap.checked ? 'zapas (+) / deficyt (−) = 100% − obciążenie' : 'podaj maks. wydajność stanowiska', capTone),
      kpi('Obciążenie stanowiska', cap.checked ? pct(cap.loadPercent) : 'nie sprawdzono',
        cap.checked ? 'wymagane ' + n(res.takt.cyclesPerMin, D.cycles) + ' / maks. ' + n(cap.maxCyclesPerMin, D.cycles, true) + ' cykli/min' : 'limit wydajności nie został podany', capTone),
    ];
    $('kpi-grid').innerHTML = html.join('');
  }

  function renderStatus(res) {
    const pills = res.statuses.map(function (s) {
      return '<span class="pill tone-' + s.tone + '">' + esc(s.label) + '</span>';
    });
    $('status-row').innerHTML = pills.join('') +
      '<span class="pill tone-' + (res.bottleneck.code === 'none' ? 'ok' : res.bottleneck.code === 'unchecked' ? 'info' : res.bottleneck.code === 'borderline' ? 'warn' : 'bad') + '">' +
      esc(res.bottleneck.label) + '</span>';
  }

  function renderDecision(res) {
    const tone = res.decision.action === 'add_shift' || res.decision.action === 'speed_up' ? 'bad'
      : res.decision.action === 'margin' ? 'warn'
        : res.decision.action === 'check_limits' ? '' : 'ok';
    const payTone = res.payload.status === 'overload';
    let html = '<p>' + esc(res.decision.text) + '</p>';
    if (res.decision.payloadNote) html += '<p>' + esc(res.decision.payloadNote) + '</p>';
    const el = $('decision');
    el.className = 'decision' + (payTone || tone ? ' tone-' + (payTone ? 'bad' : tone) : '');
    el.innerHTML = html + res.warnings.map(function (w) { return '<p class="warnings">' + esc(w) + '</p>'; }).join('');
  }

  function renderCompare(res) {
    const c = res.conversions;
    const dailyText = n(c.cartonsPerDay, D.count, true) + ' kartonów (' + n(c.piecesPerDay, D.count, true) + ' szt.) na dobę';
    const modeNote = res.input.targetMode === 'pcs_shift'
      ? ' W trybie szt./zmianę cel wpisujesz na jedną zmianę, więc zmiana liczby zmian w ustawieniach zmienia też cel dobowy (cel na zmianę × liczba zmian); porównanie zawsze rozkłada ten bieżący cel dobowy.'
      : ' W trybie kartony/dobę cel dobowy nie zależy od liczby zmian.';
    $('compare-note').textContent = 'Porównanie rozkłada ten sam cel dobowy — ' + dailyText + ', wynikający z bieżących ustawień — równo na 1, 2 i 3 zmiany. Czas pracy na zmianę, OEE i bufor pozostają bez zmian.' + modeNote;

    const head = '<tr><th scope="col">Liczba zmian</th><th scope="col">Takt [s/karton]</th><th scope="col">Kartony/min</th><th scope="col">Palety/zmianę</th>' +
      '<th scope="col">Obciążenie [%]</th><th scope="col">Zapas / deficyt [%]</th><th scope="col">Wskaźnik</th><th scope="col">Rekomendacja</th></tr>';
    $('compare-table').querySelector('thead').innerHTML = head;
    const rows = res.comparison.map(function (r) {
      const cls = r.isCurrent ? ' class="current-row"' : '';
      const label = '<th scope="row">' + esc(E.shiftNom(r.shifts)) + (r.isCurrent ? ' <small>(bieżące)</small>' : '') + '</th>';
      if (!r.available) {
        return '<tr' + cls + '>' + label + '<td colspan="6">niedostępne (suma czasu zmian powyżej 24 h)</td><td class="advice">' + esc(r.advice) + '</td></tr>';
      }
      const tone = r.statusTone;
      return '<tr' + cls + '>' + label +
        '<td>' + n(r.taktSec, D.takt) + '</td>' +
        '<td>' + n(r.cartonsPerMin, D.perMin) + '</td>' +
        '<td>' + n(r.palletsPerShift, D.pallets) + '</td>' +
        '<td>' + (r.loadPercent == null ? 'nie sprawdzono' : E.fmtPct(r.loadPercent)) + '</td>' +
        '<td class="tone-' + tone + '">' + (r.reservePercent == null ? 'nie sprawdzono' : E.fmtPct(r.reservePercent)) + '</td>' +
        '<td class="tone-' + (r.payloadOverload ? 'bad' : tone) + '">' + esc(r.indicator) + '</td>' +
        '<td class="advice">' + esc(r.advice) + '</td></tr>';
    });
    $('compare-table').querySelector('tbody').innerHTML = rows.join('');
  }

  function renderRecs(res) {
    $('recommendations').innerHTML = res.recommendations.map(function (r, i) {
      return '<li class="tone-' + r.tone + (i >= 4 ? ' rec-minor' : '') + '">' + esc(r.text) + '</li>';
    }).join('');
  }

  function renderAssumptions(res) {
    const v = res.input;
    const c = res.conversions;
    const row = function (k, val) { return '<div><dt>' + esc(k) + '</dt><dd>' + esc(val) + '</dd></div>'; };
    const opt = function (x, d, unit) { return x == null ? 'nie podano' : n(x, d, true) + ' ' + unit; };
    $('assumptions-summary').innerHTML = [
      row('Cel', n(v.targetValue, D.count, true) + ' ' + E.TARGET_MODES[v.targetMode].unit),
      row('Kartony na zmianę', n(c.cartonsPerShift, D.count, true) + ' kart.'),
      row('Kartony na dobę', n(c.cartonsPerDay, D.count, true) + ' kart.'),
      row('Sztuki na zmianę', n(c.piecesPerShift, D.count, true) + ' szt.'),
      row('Sztuki na dobę', n(c.piecesPerDay, D.count, true) + ' szt.'),
      row('Sztuk w kartonie', n(v.piecesPerCarton, 0)),
      row('Kartonów w warstwie', n(v.cartonsPerLayer, 0)),
      row('Warstw na palecie', n(v.layersPerPallet, 0)),
      row('Kartonów na palecie', n(v.cartonsPerPallet, 0)),
      row('Liczba zmian', String(v.shifts)),
      row('Czas pracy na zmianę', n(v.shiftHours, D.hours, true) + ' h'),
      row('OEE', n(v.oeePercent, D.percent, true) + ' %'),
      row('Bufor', n(v.bufferMin, D.count, true) + ' min/zmianę'),
      row('Czas dostępny na zmianę', n(res.time.availableSec, D.seconds, true) + ' s'),
      row('Kartonów w cyklu', n(v.cartonsPerCycle, 0)),
      row('Maks. wydajność', opt(v.maxCyclesPerMin, D.cycles, 'cykli/min')),
      row('Maks. udźwig', opt(v.maxLoadKg, D.kg, 'kg')),
      row('Masa kartonu', opt(v.cartonMassKg, D.kg, 'kg')),
    ].join('');
  }

  function renderTimeNote(res) {
    const t = res.time;
    $('time-note').textContent = 'Czas dostępny na zmianę = (' + n(res.input.shiftHours, D.hours, true) + ' h × 3600 − ' + n(res.input.bufferMin, D.count, true) +
      ' min × 60) × ' + n(res.input.oeePercent, D.percent, true) + '% = ' + n(t.availableSec, D.seconds) + ' s (' + n(t.availableSec / 60, 1) + ' min). Bufor to tylko straty niewliczone w OEE.';
  }

  // ---------- pola i walidacja ----------

  function renderLive(raw) {
    const c = E.liveConversion(raw);
    const row = function (k, v, u) { return '<dt>' + esc(k) + '</dt><dd>' + (v == null ? '—' : n(v, D.count, true) + ' ' + u) + '</dd>'; };
    $('conversion').innerHTML =
      row('Sztuki na zmianę', c.piecesPerShift, 'szt.') +
      row('Kartony na zmianę', c.cartonsPerShift, 'kart.') +
      row('Sztuki na dobę', c.piecesPerDay, 'szt.') +
      row('Kartony na dobę', c.cartonsPerDay, 'kart.');
    $('pallet-hint').textContent = c.cartonsPerPallet == null
      ? 'Kartonów na palecie: — (uzupełnij liczbę kartonów w warstwie i warstw).'
      : 'Kartonów na palecie: ' + n(c.cartonsPerPallet, 0) + (c.piecesPerPallet != null ? ' (' + n(c.piecesPerPallet, 0) + ' szt.)' : '') + '.';
    $('target-note').textContent = raw.targetMode === 'pcs_shift'
      ? 'Cel dotyczy jednej zmiany; cel dobowy = cel × liczba zmian.'
      : 'Cel dobowy jest dzielony równo na wybraną liczbę zmian.';
    $('target-unit').textContent = E.TARGET_MODES[raw.targetMode] ? E.TARGET_MODES[raw.targetMode].unit : '';
  }

  function markInvalid(errors) {
    form.querySelectorAll('[aria-invalid]').forEach(function (el) { el.removeAttribute('aria-invalid'); });
    errors.forEach(function (e) {
      if (!e.field) return;
      const el = field(e.field);
      if (el && el.setAttribute) el.setAttribute('aria-invalid', 'true');
    });
  }

  function showErrors(errors) {
    const box = $('validation-errors');
    if (!errors.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = '<strong>Popraw dane:</strong><ul>' + errors.map(function (e) { return '<li>' + esc(e.message) + '</li>'; }).join('') + '</ul>';
  }

  // ---------- render główny ----------

  function render() {
    const raw = readRaw();
    renderLive(raw);
    const res = E.compute(raw, state.config || {});
    state.lastResult = res;
    markInvalid(res.valid ? [] : res.errors);
    showErrors(res.valid ? [] : res.errors);
    const panel = $('results-panel');
    if (!res.valid) {
      panel.classList.add('results-outdated');
      $('results-stale').hidden = false;
      $('results-body').hidden = true;
      btnCsv.disabled = true;
      btnPrint.disabled = true;
      return;
    }
    panel.classList.remove('results-outdated');
    $('results-stale').hidden = true;
    $('results-body').hidden = false;
    btnCsv.disabled = false;
    btnPrint.disabled = false;
    renderDecision(res);
    renderStatus(res);
    renderKpis(res);
    renderTimeNote(res);
    renderGauge(res);
    renderCompare(res);
    renderChart(res);
    renderRecs(res);
    renderAssumptions(res);
    updatePrintDate();
  }

  function updatePrintDate() {
    const el = $('print-date');
    el.textContent = 'Karta wygenerowana: ' + new Date().toLocaleString('pl-PL', { dateStyle: 'long', timeStyle: 'short' });
    el.hidden = false;
  }

  // ---------- zdarzenia ----------

  function currentValidResult() {
    const res = E.compute(readRaw(), state.config || {});
    return res.valid ? res : null;
  }

  function onCsv() {
    const res = currentValidResult();
    if (!res) { render(); return; }
    const csv = E.buildCsv(res);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'takt-i-oblozenie-zmianowe.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function onPrint() {
    if (!currentValidResult()) { render(); return; }
    updatePrintDate();
    window.print();
  }

  function onModeChange() {
    const newMode = form.querySelector('input[name="targetMode"]:checked').value;
    if (newMode !== state.mode) {
      const raw = readRaw();
      const converted = E.convertTarget(Object.assign({}, raw, { targetMode: state.mode }), newMode);
      if (converted !== null) field('targetValue').value = String(converted);
      state.mode = newMode;
    }
  }

  function bind() {
    form.addEventListener('submit', function (ev) { ev.preventDefault(); });
    form.addEventListener('change', function (ev) {
      if (ev.target.name === 'targetMode') onModeChange();
      render();
    });
    form.addEventListener('input', function (ev) {
      if (ev.target.id === 'oee-range') {
        field('oeePercent').value = ev.target.value;
      } else if (ev.target.name === 'oeePercent') {
        const v = parseFloat(ev.target.value);
        if (isFinite(v)) $('oee-range').value = Math.max(0, Math.min(100, v));
      }
      render();
    });
    btnCsv.addEventListener('click', onCsv);
    btnPrint.addEventListener('click', onPrint);
    window.addEventListener('beforeprint', function () {
      // Przy poprawnych danych odśwież datę; przy błędnych CSS ukrywa treść karty.
      if (state.lastResult && state.lastResult.valid) updatePrintDate();
    });
  }

  function renderFooter(config) {
    const lines = (config.texts && config.texts.footer) || [];
    $('site-footer').innerHTML = lines.map(function (t, i) {
      return '<p' + (i >= 2 ? ' class="footer-extra"' : '') + '>' + esc(t) + '</p>';
    }).join('');
  }

  function init(config) {
    state.config = config;
    if (config.app) {
      $('app-title').textContent = config.app.title;
      $('app-tagline').textContent = config.app.tagline;
    }
    writeDefaults(config.defaults);
    renderFooter(config);
    bind();
    render();
  }

  fetch((window.location && window.location.pathname && window.location.pathname.includes('/web/')) ? '../config.json' : './config.json', { cache: 'no-cache' })
    .then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(
      init,
      function () {
        const box = $('validation-errors');
        box.hidden = false;
        box.textContent = 'Nie udało się wczytać konfiguracji (config.json). Uruchom aplikację przez lokalny serwer: python3 server.py.';
      }
    );
})();
