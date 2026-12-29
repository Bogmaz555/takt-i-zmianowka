/**
 * Silnik obliczeń: takt linii, wydajność pakowania/paletyzacji, obłożenie zmianowe.
 * UMD: przeglądarka (TaktEngine) i Node (module.exports). Bez dostępu do DOM.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.TaktEngine = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DASH = '—';
  const NBSP = ' ';
  const EPS = 1e-9;
  const PCT_EPS = 1e-6;
  const REL_TOL = 1e-13; // tolerancja względna zaokrągleń floor/ceil
  let PCT_BOUNDS = [0, 100, 90]; // progi, w pobliżu których procenty pokazujemy z większą precyzją
  const SHIFT_OPTIONS = [1, 2, 3];
  const MAX_DAY_HOURS = 24;

  const DEFAULT_THRESHOLDS = { borderlinePercent: 90 };

  /** Liczba miejsc po przecinku używana identycznie na ekranie i w CSV. */
  const DEC = {
    takt: 2,
    perMin: 2,
    cycles: 2,
    seconds: 1,
    pallets: 2,
    count: 2,
    percent: 1,
    kg: 2,
    hours: 2,
  };

  const STATUS = {
    reserve: { label: 'Zapas mocy', tone: 'ok' },
    borderline: { label: 'Na granicy', tone: 'warn' },
    deficit: { label: 'Deficyt wydajności', tone: 'bad' },
    overload: { label: 'Przeciążenie udźwigu', tone: 'bad' },
    capacity_unchecked: { label: 'Wydajność nie sprawdzona', tone: 'info' },
    payload_ok: { label: 'Udźwig w granicach', tone: 'ok' },
    payload_unchecked: { label: 'Udźwig nie sprawdzony', tone: 'info' },
  };

  const TARGET_MODES = {
    pcs_shift: { label: 'sztuki na zmianę', unit: 'szt./zmianę' },
    cartons_day: { label: 'kartony na dobę', unit: 'kartony/dobę' },
  };

  /** Definicje pól wejściowych: etykiety i zakresy walidacji. */
  const FIELDS = {
    targetValue: { label: 'Cel produkcyjny', min: 0.001, max: 1e9, required: true },
    piecesPerCarton: { label: 'Liczba sztuk w kartonie', min: 1, max: 1e6, integer: true, required: true, unit: 'szt.' },
    cartonsPerLayer: { label: 'Liczba kartonów w warstwie', min: 1, max: 1e4, integer: true, required: true, unit: 'kartonów' },
    layersPerPallet: { label: 'Liczba warstw na palecie', min: 1, max: 1e3, integer: true, required: true, unit: 'warstw' },
    shiftHours: { label: 'Efektywny czas pracy na zmianę', min: 0.01, max: MAX_DAY_HOURS, required: true, unit: 'h' },
    oeePercent: { label: 'Zakładane OEE', min: 0.1, max: 100, required: true, unit: '%' },
    bufferMin: { label: 'Bufor na przezbrojenia i mikroprzestoje', min: 0, max: 1440, required: true, unit: 'min' },
    cartonsPerCycle: { label: 'Liczba kartonów w jednym cyklu', min: 1, max: 1e4, integer: true, required: true, unit: 'kartonów' },
    maxCyclesPerMin: { label: 'Maksymalna wydajność stanowiska', min: 0.001, max: 1e6, required: false, unit: 'cykli/min' },
    maxLoadKg: { label: 'Maksymalny udźwig stanowiska', min: 0.001, max: 1e6, required: false, unit: 'kg' },
    cartonMassKg: { label: 'Masa jednego kartonu', min: 0.001, max: 1e5, required: false, unit: 'kg' },
  };

  // ---------- formatowanie ----------

  function fmtNumber(x, dec, opts) {
    const o = opts || {};
    if (typeof x !== 'number' || !isFinite(x)) return DASH;
    const d = dec == null ? 2 : dec;
    const abs = Math.abs(x);
    // Zapis „dokładny” (CSV) pokazuje wszystkie cyfry; ekran skraca bardzo duże liczby, zachowując znak.
    if (abs >= 1e21 || (abs >= 1e15 && !o.exact)) return (x < 0 ? '< -' : '> ') + '10^15';
    let digits = d;
    let trim = !!o.trim;
    if (abs > 0 && abs < Math.pow(10, -d) / 2) {
      // Mała wartość niezerowa nie może zostać pokazana jako zero: zwiększamy precyzję.
      let k = d + 1;
      while (k < 9 && Number(abs.toFixed(k)) === 0) k++;
      if (Number(abs.toFixed(k)) === 0) {
        return x > 0 ? '<' + NBSP + '0,000000001' : '>' + NBSP + '-0,000000001';
      }
      digits = Math.min(k + 1, 9);
      trim = true;
    }
    const s = abs.toFixed(digits);
    const negative = x < 0 && parseFloat(s) !== 0;
    const parts = s.split('.');
    let intPart = parts[0];
    let frac = parts[1] || '';
    if (trim) frac = frac.replace(/0+$/, '');
    if (o.group !== false) intPart = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
    return (negative ? '-' : '') + intPart + (frac ? ',' + frac : '');
  }

  /** Procent z adaptacyjną precyzją w pobliżu progów (0, 90, 100), by 100,02 nie wyglądało jak 100,0. */
  function fmtPct(x, opts) {
    if (typeof x !== 'number' || !isFinite(x)) return DASH;
    let d = DEC.percent;
    if (Math.abs(x) < 1e15) {
      const near = function (dd) {
        const r = Number(x.toFixed(dd));
        return x !== r && PCT_BOUNDS.indexOf(r) !== -1;
      };
      while (near(d) && d < 6) d++;
    }
    return fmtNumber(x, d, Object.assign({ trim: d > DEC.percent }, opts || {}));
  }

  function fmtPercent(x) {
    const s = fmtPct(x);
    return s === DASH ? s : s + NBSP + '%';
  }

  /** Liczba miejsc po przecinku potrzebna, aby dwie bliskie, ale różne wartości (np. masa i udźwig) wyglądały różnie. */
  function distinctDecimals(a, b, base) {
    let d = base;
    while (d < 6 && a !== b && Number(a.toFixed(d)) === Number(b.toFixed(d))) d++;
    return d;
  }

  /** Skrócony zapis dużych liczb (osie i etykiety wykresu). */
  function fmtCompact(x, d) {
    if (typeof x !== 'number' || !isFinite(x)) return DASH;
    const abs = Math.abs(x);
    if (abs >= 1e12) return fmtNumber(x / 1e12, 1, { trim: true }) + NBSP + 'bln';
    if (abs >= 1e9) return fmtNumber(x / 1e9, 1, { trim: true }) + NBSP + 'mld';
    if (abs >= 1e6) return fmtNumber(x / 1e6, 1, { trim: true }) + NBSP + 'mln';
    return fmtNumber(x, d == null ? 0 : d, { trim: true });
  }

  /** Dokładny zapis liczby (pełna precyzja, przecinek dziesiętny, bez wykładnika) — do CSV. */
  function exactNumber(x) {
    if (typeof x !== 'number' || !isFinite(x)) return DASH;
    let s = String(x);
    if (/e/i.test(s)) {
      s = Math.abs(x) < 1 ? x.toFixed(20).replace(/0+$/, '').replace(/\.$/, '') : x.toFixed(0);
    }
    return s.replace('.', ',');
  }

  function shiftNom(n) {
    return n === 1 ? '1 zmiana' : n + ' zmiany';
  }
  function shiftLoc(n) {
    return n === 1 ? '1 zmianie' : n + ' zmianach';
  }
  function cartonWord(n) {
    if (n === 1) return 'karton';
    const last = n % 10;
    const last2 = n % 100;
    return last >= 2 && last <= 4 && !(last2 >= 12 && last2 <= 14) ? 'kartony' : 'kartonów';
  }
  function shiftAcc(n) {
    return n === 1 ? '1 zmianę' : n + ' zmiany';
  }

  // ---------- liczby: parsowanie i stabilność numeryczna ----------

  /** Zwraca {kind: 'empty'|'ok'|'bad', value}. Akceptuje przecinek dziesiętny. */
  function parseNumber(v) {
    if (v === undefined || v === null) return { kind: 'empty', value: null };
    if (typeof v === 'number') {
      return isFinite(v) ? { kind: 'ok', value: v } : { kind: 'bad', value: NaN };
    }
    if (typeof v === 'string') {
      const t = v.replace(/[\s ]/g, '');
      if (t === '') return { kind: 'empty', value: null };
      if (!/^[+-]?(\d+([.,]\d*)?|[.,]\d+)(e[+-]?\d+)?$/i.test(t)) return { kind: 'bad', value: NaN };
      const n = Number(t.replace(',', '.'));
      return isFinite(n) ? { kind: 'ok', value: n } : { kind: 'bad', value: NaN };
    }
    return { kind: 'bad', value: NaN };
  }

  /** Podłoga odporna na szum zmiennoprzecinkowy (np. 2,9999999999999 → 3). */
  function stableFloor(x) {
    const r = Math.round(x);
    if (Math.abs(x - r) <= Math.abs(x) * REL_TOL) return r;
    return Math.floor(x);
  }

  /** Sufit odporny na szum (np. 3,0000000000001 → 3, a nie 4). */
  function stableCeil(x) {
    const r = Math.round(x);
    if (Math.abs(x - r) <= Math.abs(x) * REL_TOL) return r;
    return Math.ceil(x);
  }

  /** Zeruje różnicę będącą wyłącznie szumem względem wielkości odniesienia (tolerancja względna, nie bezwzględna). */
  function snapZero(x, ref) {
    return Math.abs(x) <= Math.abs(ref || 0) * 1e-12 ? 0 : x;
  }

  // ---------- walidacja ----------

  function validateInput(raw) {
    const input = raw || {};
    const errors = [];
    const warnings = [];
    const values = {};

    const mode = input.targetMode === undefined || input.targetMode === null ? 'pcs_shift' : input.targetMode;
    if (!TARGET_MODES[mode]) {
      errors.push({ field: 'targetMode', message: 'Nieznana jednostka celu — wybierz „szt./zmianę” albo „kartony/dobę”.' });
    }
    values.targetMode = mode;

    const shiftsParsed = parseNumber(input.shifts);
    if (shiftsParsed.kind !== 'ok' || SHIFT_OPTIONS.indexOf(shiftsParsed.value) === -1) {
      errors.push({ field: 'shifts', message: 'Liczba zmian musi wynosić 1, 2 albo 3.' });
    } else {
      values.shifts = shiftsParsed.value;
    }

    Object.keys(FIELDS).forEach(function (key) {
      const f = FIELDS[key];
      let label = f.label;
      let unit = f.unit;
      if (key === 'targetValue') {
        unit = (TARGET_MODES[mode] || TARGET_MODES.pcs_shift).unit;
      }
      const p = parseNumber(input[key]);
      if (p.kind === 'empty') {
        if (f.required) {
          errors.push({ field: key, message: 'Pole „' + label + '” jest puste — wpisz wartość.' });
        }
        values[key] = null;
        return;
      }
      if (p.kind === 'bad') {
        errors.push({ field: key, message: 'Pole „' + label + '” zawiera niepoprawną liczbę.' });
        return;
      }
      const n = p.value;
      if (n < 0) {
        errors.push({ field: key, message: 'Pole „' + label + '” nie może być ujemne.' });
        return;
      }
      if (n === 0 && f.min > 0) {
        let msg = 'Pole „' + label + '” musi być większe od zera.';
        if (key === 'oeePercent') msg = 'OEE równe 0% oznacza brak czasu produkcyjnego — podaj wartość większą od zera.';
        if (key === 'shiftHours') msg = 'Efektywny czas pracy na zmianę równy 0 h uniemożliwia produkcję — podaj wartość większą od zera.';
        if (key === 'maxCyclesPerMin') msg = 'Maksymalna wydajność stanowiska równa 0 oznacza, że stanowisko nie pracuje — wpisz wartość większą od zera albo zostaw pole puste.';
        errors.push({ field: key, message: msg });
        return;
      }
      if (n < f.min) {
        errors.push({ field: key, message: 'Pole „' + label + '” nie może być mniejsze niż ' + fmtNumber(f.min, 3, { trim: true }) + (unit ? ' ' + unit : '') + '.' });
        return;
      }
      if (n > f.max) {
        errors.push({
          field: key,
          message:
            key === 'shiftHours'
              ? 'Jedna zmiana nie może trwać dłużej niż 24 h.'
              : 'Pole „' + label + '” nie może przekraczać ' + fmtNumber(f.max, 0) + (unit ? ' ' + unit : '') + '.',
        });
        return;
      }
      if (f.integer && Math.abs(n - Math.round(n)) > EPS) {
        errors.push({ field: key, message: 'Pole „' + label + '” musi być liczbą całkowitą.' });
        return;
      }
      values[key] = f.integer ? Math.round(n) : n;
    });

    const hasError = function (k) {
      return errors.some(function (e) { return e.field === k; });
    };

    // Reguły łączone.
    if (!hasError('shiftHours') && !hasError('shifts') && values.shiftHours != null && values.shifts != null) {
      const total = values.shifts * values.shiftHours;
      if (total > MAX_DAY_HOURS + EPS) {
        errors.push({
          field: 'shiftHours',
          message:
            'Suma czasu zmian (' + values.shifts + ' × ' + fmtNumber(values.shiftHours, DEC.hours, { trim: true }) + ' h = ' +
            fmtNumber(total, DEC.hours, { trim: true }) + ' h) przekracza 24 h na dobę — skróć zmianę albo zmniejsz liczbę zmian.',
        });
      }
    }
    if (!hasError('shiftHours') && !hasError('bufferMin') && values.shiftHours != null && values.bufferMin != null) {
      const shiftMin = values.shiftHours * 60;
      if (values.bufferMin >= shiftMin - EPS) {
        errors.push({
          field: 'bufferMin',
          message:
            'Bufor (' + fmtNumber(values.bufferMin, 2, { trim: true }) + ' min) jest równy lub większy niż czas zmiany (' +
            fmtNumber(shiftMin, 2, { trim: true }) + ' min) — nie zostaje czas produkcyjny. Zmniejsz bufor albo wydłuż czas pracy.',
        });
      }
    }

    const hasLoad = values.maxLoadKg != null;
    const hasMass = values.cartonMassKg != null;
    if (hasLoad !== hasMass && !hasError('maxLoadKg') && !hasError('cartonMassKg')) {
      warnings.push('Kontrola udźwigu wymaga obu wartości: maksymalnego udźwigu stanowiska i masy kartonu — uzupełnij drugą, aby ją przeprowadzić.');
    }

    return { errors: errors, warnings: warnings, values: values };
  }

  // ---------- przeliczanie celu ----------

  /** Przeliczenie na żywo (tolerancyjne): zwraca null dla wielkości, których nie da się wyznaczyć. */
  function liveConversion(raw) {
    const input = raw || {};
    const out = { piecesPerShift: null, cartonsPerShift: null, piecesPerDay: null, cartonsPerDay: null, cartonsPerPallet: null, piecesPerPallet: null };
    const t = parseNumber(input.targetValue);
    const ppc = parseNumber(input.piecesPerCarton);
    const sh = parseNumber(input.shifts);
    const cpl = parseNumber(input.cartonsPerLayer);
    const lay = parseNumber(input.layersPerPallet);
    if (cpl.kind === 'ok' && lay.kind === 'ok' && cpl.value >= 1 && lay.value >= 1) {
      out.cartonsPerPallet = cpl.value * lay.value;
      if (ppc.kind === 'ok' && ppc.value >= 1) out.piecesPerPallet = out.cartonsPerPallet * ppc.value;
    }
    if (t.kind !== 'ok' || t.value < 0 || ppc.kind !== 'ok' || ppc.value < 1 || sh.kind !== 'ok' || SHIFT_OPTIONS.indexOf(sh.value) === -1) {
      return out;
    }
    const cartonsDay = input.targetMode === 'cartons_day' ? t.value : (t.value / ppc.value) * sh.value;
    out.cartonsPerDay = cartonsDay;
    out.cartonsPerShift = cartonsDay / sh.value;
    out.piecesPerShift = out.cartonsPerShift * ppc.value;
    out.piecesPerDay = cartonsDay * ppc.value;
    return out;
  }

  /** Przelicza wartość celu przy zmianie jednostki tak, aby cel fizyczny pozostał ten sam. */
  function convertTarget(raw, newMode) {
    const input = raw || {};
    if (!TARGET_MODES[newMode] || input.targetMode === newMode) return null;
    const conv = liveConversion(input);
    if (conv.cartonsPerDay == null) return null;
    const value = newMode === 'cartons_day' ? conv.cartonsPerDay : conv.piecesPerShift;
    if (!isFinite(value) || value < 0) return null;
    // Bez zaokrąglania do kilku miejsc: tylko usunięcie szumu na 15. cyfrze znaczącej, aby powrót do pierwotnej jednostki był dokładny.
    return Number(value.toPrecision(15));
  }

  // ---------- scenariusz dla N zmian ----------

  function capacityStatus(loadPercent, th) {
    if (loadPercent > 100 + PCT_EPS) return 'deficit';
    if (loadPercent >= th.borderlinePercent - PCT_EPS) return 'borderline';
    return 'reserve';
  }

  function palletBreakdown(cartons, cartonsPerPallet) {
    const exact = cartons / cartonsPerPallet;
    const full = stableFloor(exact);
    const whole = stableCeil(exact) === full; // wartość równa liczbie całkowitej z dokładnością do szumu
    const fraction = whole ? 0 : Math.max(0, exact - full);
    const remainderCartons = whole ? 0 : Math.max(0, cartons - full * cartonsPerPallet);
    return {
      exact: exact,
      full: full,
      fraction: fraction,
      remainderCartons: remainderCartons,
      rounded: stableCeil(exact),
    };
  }

  function scenarioFor(v, shifts, dailyCartons, availableSec, th, currentShifts) {
    const totalHours = shifts * v.shiftHours;
    const row = {
      shifts: shifts,
      isCurrent: shifts === currentShifts,
      available: totalHours <= MAX_DAY_HOURS + EPS,
      totalHours: totalHours,
    };
    if (!row.available) {
      row.reason = 'Niedostępne: ' + shiftNom(shifts) + ' po ' + fmtNumber(v.shiftHours, DEC.hours, { trim: true }) + ' h to ' +
        fmtNumber(totalHours, DEC.hours, { trim: true }) + ' h na dobę (limit 24 h).';
      return row;
    }
    const cartonsPerShift = dailyCartons / shifts;
    row.cartonsPerShift = cartonsPerShift;
    row.piecesPerShift = cartonsPerShift * v.piecesPerCarton;
    row.taktSec = availableSec / cartonsPerShift;
    row.cartonsPerMin = 60 / row.taktSec;
    row.cyclesPerMin = row.cartonsPerMin / v.cartonsPerCycle;
    row.secPerCycle = row.taktSec * v.cartonsPerCycle;
    row.palletsPerShift = cartonsPerShift / v.cartonsPerPallet;
    row.palletsFullPerShift = stableFloor(row.palletsPerShift);
    if (v.maxCyclesPerMin != null) {
      row.loadPercent = (row.cyclesPerMin / v.maxCyclesPerMin) * 100;
      row.reservePercent = 100 - row.loadPercent;
      row.missingCyclesPerMin = Math.max(0, snapZero(row.cyclesPerMin - v.maxCyclesPerMin, v.maxCyclesPerMin));
      row.status = capacityStatus(row.loadPercent, th);
    } else {
      row.loadPercent = null;
      row.reservePercent = null;
      row.missingCyclesPerMin = null;
      row.status = 'capacity_unchecked';
    }
    row.statusLabel = STATUS[row.status].label;
    row.statusTone = STATUS[row.status].tone;
    return row;
  }

  function rowsFinite(rows) {
    return rows.every(function (r) {
      if (!r.available) return true;
      return ['cartonsPerShift', 'taktSec', 'cartonsPerMin', 'cyclesPerMin', 'secPerCycle', 'palletsPerShift'].every(function (k) {
        return isFinite(r[k]);
      }) && (r.loadPercent == null || isFinite(r.loadPercent));
    });
  }

  // ---------- zalecenia ----------

  /** Minimalna liczba identycznych, równoległych stanowisk (przy idealnym podziale pracy), by obciążenie nie przekraczało 100%. */
  function parallelStations(loadPercent) {
    return Math.max(1, stableCeil(loadPercent / 100));
  }

  function shortRowAdvice(row, payload, rows) {
    let text;
    if (row.status === 'capacity_unchecked') {
      text = 'Limit wydajności nie sprawdzony — wymagane tempo ' + fmtNumber(row.cyclesPerMin, DEC.cycles) + ' cykli/min.';
    } else if (row.status === 'deficit') {
      const reduction = (1 - 100 / row.loadPercent) * 100;
      const later = rows.filter(function (r) { return r.available && r.shifts > row.shifts; });
      const fix = later.find(function (r) { return r.status !== 'deficit'; });
      let tail;
      if (fix) {
        tail = ' albo dołóż zmianę (przy ' + shiftLoc(fix.shifts) + ' obciążenie ' + fmtPercent(fix.loadPercent) + ').';
      } else if (later.length) {
        tail = ' — dołożenie zmian nie wystarczy; potrzebne min. ' + parallelStations(row.loadPercent) + ' równoległe stanowiska (idealny podział pracy).';
      } else {
        tail = ' — nie można dołożyć zmiany (limit 3 zmian i 24 h na dobę); potrzebne min. ' + parallelStations(row.loadPercent) + ' równoległe stanowiska (idealny podział pracy).';
      }
      text = 'Skróć cykl o ' + fmtPercent(reduction) + ' (brakuje ' + fmtNumber(row.missingCyclesPerMin, DEC.cycles) + ' cykli/min)' + (fix ? '' : '') + tail;
    } else if (row.status === 'borderline') {
      text = 'Na granicy: zapas tylko ' + fmtPercent(row.reservePercent) + '; ograniczona odporność na spadek OEE i dłuższe przestoje.';
    } else {
      text = payload.status === 'overload'
        ? 'Wydajność cykli wystarcza (zapas ' + fmtPercent(row.reservePercent) + ').'
        : 'Wystarcza: zapas ' + fmtPercent(row.reservePercent) + '.';
    }
    if (payload.status === 'overload') text = 'Przeciążenie udźwigu — stanowisko niegotowe niezależnie od liczby zmian. ' + text;
    return text;
  }

  function buildAdvice(res, th) {
    const recs = [];
    const cur = res.comparison.find(function (r) { return r.isCurrent; });
    const cap = res.capacity;
    const pay = res.payload;
    const k = res.input.cartonsPerCycle;
    const overloaded = pay.status === 'overload';
    let action = 'keep';
    let text = '';

    if (!cap.checked) {
      action = 'check_limits';
      text = 'Nie podano maksymalnej wydajności stanowiska, więc limit wydajności nie został sprawdzony. Linia wymaga ' +
        fmtNumber(res.takt.cyclesPerMin, DEC.cycles) + ' cykli/min (' + fmtNumber(res.takt.cartonsPerMin, DEC.perMin) +
        ' kartonów/min) przy ' + shiftLoc(res.input.shifts) + '. Wpisz wydajność stanowiska, aby zobaczyć zapas lub deficyt.';
      recs.push({ tone: 'info', text: text });
    } else {
      const avail = res.comparison.filter(function (r) { return r.available; });
      if (cur.status === 'deficit') {
        const reduction = (1 - 100 / cur.loadPercent) * 100;
        const fixer = avail.find(function (r) { return r.shifts > cur.shifts && r.status !== 'deficit'; });
        const comfy = avail.find(function (r) { return r.shifts > cur.shifts && r.status === 'reserve'; });
        const target = comfy || fixer;
        recs.push({
          tone: 'bad',
          text: 'Deficyt wydajności: stanowisko musi wykonać ' + fmtNumber(cur.cyclesPerMin, DEC.cycles) + ' cykli/min, a jego maksimum to ' +
            fmtNumber(cap.maxCyclesPerMin, DEC.cycles) + ' cykli/min — brakuje ' + fmtNumber(cur.missingCyclesPerMin, DEC.cycles) +
            ' cykli/min (obciążenie ' + fmtPercent(cur.loadPercent) + ').',
        });
        recs.push({
          tone: 'info',
          text: 'Opcja A — przyspieszenie: skróć nominalny cykl z ' + fmtNumber(60 / cap.maxCyclesPerMin, DEC.takt) + ' s do ' +
            fmtNumber(60 / cur.cyclesPerMin, DEC.takt) + ' s (o ' + fmtPercent(reduction) + '). Sprawdź, czy mechanika i bezpieczeństwo na to pozwalają.',
        });
        if (target) {
          action = 'add_shift';
          recs.push({
            tone: 'ok',
            text: 'Opcja B — dołożenie zmiany: przy ' + shiftLoc(target.shifts) + ' obciążenie spada do ' + fmtPercent(target.loadPercent) +
              ' (zapas ' + fmtPercent(target.reservePercent) + '), więc deficyt znika bez zmian w stanowisku.' +
              (target.status === 'borderline' ? ' Uwaga: to nadal poziom „Na granicy”.' : ''),
          });
          text = 'Deficyt wydajności: dołóż zmianę (praca na ' + shiftLoc(target.shifts) + ', obciążenie ' + fmtPercent(target.loadPercent) +
            ') albo skróć cykl o ' + fmtPercent(reduction) + '.';
        } else {
          action = 'speed_up';
          const last = avail[avail.length - 1];
          const stationsLast = parallelStations(last.loadPercent);
          const stationsNow = parallelStations(cur.loadPercent);
          const limitNote = last.shifts === cur.shifts
            ? ' Nie można dołożyć kolejnej zmiany (limit 3 zmian i 24 h na dobę).'
            : ' Dołożenie zmian nie wystarczy: nawet przy ' + shiftLoc(last.shifts) + ' obciążenie wynosi ' + fmtPercent(last.loadPercent) +
              (avail.length < 3 ? ' (kolejne zmiany przekroczyłyby 24 h na dobę).' : '.');
          recs.push({ tone: 'bad', text: limitNote.trim() });
          recs.push({
            tone: 'warn',
            text: 'Opcja C — równoległe stanowiska: przy idealnym podziale pracy potrzeba co najmniej ' + stationsLast + ' identycznych stanowisk przy ' +
              shiftLoc(last.shifts) + ' (przy ' + shiftLoc(cur.shifts) + ': ' + stationsNow + '). To dolna granica — łączną przepustowość, układ i udźwig sprawdź osobno.',
          });
          text = 'Deficyt wydajności, którego nie usunie dołożenie zmian: skróć cykl o ' + fmtPercent(reduction) +
            ' albo dodaj równoległe stanowiska (min. ' + stationsLast + ' identyczne przy ' + shiftLoc(last.shifts) + ', idealny podział pracy).';
        }
      } else if (cur.status === 'borderline') {
        const needed = cur.cyclesPerMin / (th.borderlinePercent / 100);
        const speedUp = (needed / cap.maxCyclesPerMin - 1) * 100;
        const next = avail.find(function (r) { return r.shifts > cur.shifts && r.status === 'reserve'; });
        action = 'margin';
        const reserveMin = (res.time.availableSec * cur.reservePercent) / 100 / 60;
        const oeeCritical = (res.input.oeePercent * cur.loadPercent) / 100;
        text = 'Na granicy: obciążenie ' + fmtPercent(cur.loadPercent) + ', zapas tylko ' + fmtPercent(cur.reservePercent) +
          ' (ok. ' + fmtNumber(reserveMin, 1) + ' min czasu dostępnego na zmianę). Deficyt pojawi się, gdy OEE spadnie poniżej ok. ' +
          fmtPercent(oeeCritical) + ' lub gdy dodatkowe straty przekroczą ten zapas czasu.';
        recs.push({ tone: 'warn', text: text });
        recs.push({
          tone: 'info',
          text: 'Aby zejść poniżej progu ' + fmtPercent(th.borderlinePercent) + ' (stan „Zapas mocy”), potrzebna wydajność stanowiska powyżej ' +
            fmtNumber(needed, DEC.cycles) + ' cykli/min (więcej niż o ' + fmtPercent(speedUp) + ')' +
            (next ? ' albo praca na ' + shiftLoc(next.shifts) + ' (obciążenie ' + fmtPercent(next.loadPercent) + ').' : '.'),
        });
      } else {
        const fewer = overloaded ? null : avail.find(function (r) { return r.shifts < cur.shifts && r.status === 'reserve'; });
        action = fewer ? 'reduce_shift' : 'keep';
        if (overloaded) {
          text = 'Wydajność cykli wystarcza (obciążenie ' + fmtPercent(cur.loadPercent) + ', zapas ' + fmtPercent(cur.reservePercent) +
            '), ale nie oznacza to gotowości stanowiska — blokuje je przeciążenie udźwigu.';
          recs.push({ tone: 'warn', text: text });
        } else {
          text = 'Zapas mocy: obciążenie ' + fmtPercent(cur.loadPercent) + ', zapas ' + fmtPercent(cur.reservePercent) + ' — stanowisko wyrabia cel.';
          recs.push({ tone: 'ok', text: text });
        }
        if (fewer) {
          const best = avail.find(function (r) { return r.shifts < cur.shifts && r.status === 'reserve'; });
          recs.push({
            tone: 'info',
            text: 'Cel dobowy można by zrealizować już na ' + shiftLoc(best.shifts) + ' (obciążenie ' + fmtPercent(best.loadPercent) + ') — sprawdź, czy zmniejszenie liczby zmian jest opłacalne.',
          });
        }
      }
    }

    const capCount = recs.length;
    if (pay.checked) {
      if (pay.status === 'overload') {
        const kMax = stableFloor(pay.limitKg / res.input.cartonMassKg);
        recs.push({
          tone: 'bad',
          text: 'Przeciążenie udźwigu: masa w jednym cyklu to ' + fmtNumber(pay.massPerCycleKg, pay.decimals) + ' kg przy limicie ' +
            fmtNumber(pay.limitKg, pay.decimals) + ' kg (' + fmtPercent(pay.loadPercent) + ', nadwyżka ' + fmtNumber(pay.excessKg, pay.decimals) +
            ' kg). Dołożenie zmiany tego nie rozwiąże — masa w cyklu nie zależy od liczby zmian.',
        });
        if (kMax >= 1) {
          const newCpm = res.takt.cartonsPerMin / kMax;
          let follow = '';
          if (cap.checked) {
            const newLoad = (newCpm / cap.maxCyclesPerMin) * 100;
            follow = ' Wtedy wymagane tempo wzrośnie do ' + fmtNumber(newCpm, DEC.cycles) + ' cykli/min (obciążenie ' + fmtPercent(newLoad) + ').';
          } else {
            follow = ' Wtedy wymagane tempo wzrośnie do ' + fmtNumber(newCpm, DEC.cycles) + ' cykli/min.';
          }
          recs.push({
            tone: 'warn',
            text: 'Aby zmieścić się w udźwigu, przenoś najwyżej ' + kMax + ' ' + cartonWord(kMax) +
              ' w cyklu (zamiast ' + k + ') albo zmień chwytak/stanowisko na większy udźwig.' + follow,
          });
        } else {
          recs.push({
            tone: 'bad',
            text: 'Nawet pojedynczy karton (' + fmtNumber(res.input.cartonMassKg, DEC.kg) + ' kg) przekracza udźwig stanowiska — potrzebny jest chwytak lub stanowisko o większym udźwigu.',
          });
        }
        res.decisionPayload = 'Przeciążenie udźwigu nie zniknie po dołożeniu zmiany — ogranicz liczbę kartonów w cyklu lub zwiększ udźwig.';
      } else {
        recs.push({
          tone: 'ok',
          text: 'Udźwig w granicach: ' + fmtNumber(pay.massPerCycleKg, pay.decimals) + ' kg w cyklu przy limicie ' + fmtNumber(pay.limitKg, pay.decimals) +
            ' kg (' + fmtPercent(pay.loadPercent) + ' udźwigu).',
        });
      }
    } else {
      recs.push({
        tone: 'info',
        text: 'Udźwig nie został sprawdzony — podaj maksymalny udźwig stanowiska i masę jednego kartonu, aby porównać je z masą przenoszoną w cyklu.',
      });
    }

    if (overloaded) {
      // Przeciążenie udźwigu ma pierwszeństwo: otwiera decyzję i zalecenia, a stanowisko nie jest uznane za gotowe.
      const lead = 'Przeciążenie udźwigu: masa w cyklu ' + fmtNumber(pay.massPerCycleKg, pay.decimals) + ' kg przekracza udźwig ' +
        fmtNumber(pay.limitKg, pay.decimals) + ' kg o ' + fmtNumber(pay.excessKg, pay.decimals) + ' kg — stanowisko nie jest gotowe do pracy, niezależnie od liczby zmian.';
      let tail = '';
      if (!cap.checked) tail = ' Wydajność cykli nie została sprawdzona.';
      else if (cur.status === 'deficit') tail = ' Dodatkowo występuje deficyt wydajności — ' + text.replace(/^[^:]+: /, '');
      else if (cur.status === 'borderline') tail = ' Dodatkowo wydajność cykli jest na granicy (obciążenie ' + fmtPercent(cur.loadPercent) + ').';
      else tail = ' Wydajność cykli wystarcza (zapas ' + fmtPercent(cur.reservePercent) + '), ale nie usuwa to przeciążenia udźwigu.';
      text = lead + tail;
      action = 'fix_payload';
      recs.push.apply(recs, recs.splice(0, capCount));
    }

    return { action: action, text: text, recommendations: recs };
  }

  // ---------- główne obliczenia ----------

  function compute(rawInput, options) {
    const th = Object.assign({}, DEFAULT_THRESHOLDS, (options && options.thresholds) || {});
    const validation = validateInput(rawInput);
    if (validation.errors.length) {
      return { valid: false, errors: validation.errors, warnings: validation.warnings };
    }
    const v = validation.values;
    v.cartonsPerPallet = v.cartonsPerLayer * v.layersPerPallet;

    let cartonsPerDay;
    let cartonsPerShift;
    if (v.targetMode === 'cartons_day') {
      cartonsPerDay = v.targetValue;
      cartonsPerShift = cartonsPerDay / v.shifts;
    } else {
      cartonsPerShift = v.targetValue / v.piecesPerCarton;
      cartonsPerDay = cartonsPerShift * v.shifts;
    }
    const piecesPerShift = cartonsPerShift * v.piecesPerCarton;
    const piecesPerDay = cartonsPerDay * v.piecesPerCarton;

    const shiftSec = v.shiftHours * 3600;
    const bufferSec = v.bufferMin * 60;
    const netSec = shiftSec - bufferSec;
    const availableSec = (netSec * v.oeePercent) / 100;

    PCT_BOUNDS = [0, 100, th.borderlinePercent];
    const comparison = SHIFT_OPTIONS.map(function (n) {
      return scenarioFor(v, n, cartonsPerDay, availableSec, th, v.shifts);
    });
    const cur = comparison[v.shifts - 1];

    const takt = {
      secPerCarton: cur.taktSec,
      cartonsPerMin: cur.cartonsPerMin,
      cyclesPerMin: cur.cyclesPerMin,
      secPerCycle: cur.secPerCycle,
    };

    const perShiftPallets = palletBreakdown(cartonsPerShift, v.cartonsPerPallet);
    const perDayPallets = palletBreakdown(cartonsPerDay, v.cartonsPerPallet);
    const pallets = {
      cartonsPerPallet: v.cartonsPerPallet,
      piecesPerPallet: v.cartonsPerPallet * v.piecesPerCarton,
      perShift: perShiftPallets,
      perDay: perDayPallets,
    };

    const capacity = { checked: v.maxCyclesPerMin != null, maxCyclesPerMin: v.maxCyclesPerMin };
    if (capacity.checked) {
      capacity.loadPercent = cur.loadPercent;
      capacity.reservePercent = cur.reservePercent;
      capacity.missingCyclesPerMin = cur.missingCyclesPerMin;
      capacity.nominalCycleSec = 60 / v.maxCyclesPerMin;
      capacity.requiredCycleSec = cur.secPerCycle;
      capacity.cycleReductionPercent = cur.status === 'deficit' ? (1 - 100 / cur.loadPercent) * 100 : 0;
      capacity.status = cur.status;
    } else {
      capacity.status = 'capacity_unchecked';
    }

    const payload = { checked: v.maxLoadKg != null && v.cartonMassKg != null };
    if (payload.checked) {
      payload.limitKg = v.maxLoadKg;
      payload.massPerCycleKg = v.cartonMassKg * v.cartonsPerCycle;
      payload.loadPercent = (payload.massPerCycleKg / payload.limitKg) * 100;
      payload.excessKg = Math.max(0, snapZero(payload.massPerCycleKg - payload.limitKg, payload.limitKg));
      // Gdy masa i udźwig po zaokrągleniu wyglądałyby tak samo, pokazujemy więcej miejsc po przecinku.
      payload.decimals = distinctDecimals(payload.massPerCycleKg, payload.limitKg, DEC.kg);
      payload.status = payload.loadPercent > 100 + PCT_EPS ? 'overload' : 'ok';
    } else {
      payload.status = 'unchecked';
    }

    const statuses = [];
    statuses.push(Object.assign({ code: capacity.status }, STATUS[capacity.status]));
    if (payload.status === 'overload') statuses.push(Object.assign({ code: 'overload' }, STATUS.overload));
    else if (payload.status === 'ok') statuses.push(Object.assign({ code: 'payload_ok' }, STATUS.payload_ok));
    else statuses.push(Object.assign({ code: 'payload_unchecked' }, STATUS.payload_unchecked));
    if (payload.status === 'overload') statuses.reverse(); // przeciążenie udźwigu na pierwszym miejscu

    const capBad = capacity.status === 'deficit';
    const payBad = payload.status === 'overload';
    let bottleneck;
    if (capBad && payBad) bottleneck = { code: 'both', label: 'Wąskie gardło: wydajność cykli i udźwig' };
    else if (capBad) bottleneck = { code: 'capacity', label: 'Wąskie gardło: wydajność cykli stanowiska' };
    else if (payBad) bottleneck = { code: 'payload', label: 'Wąskie gardło: udźwig stanowiska' };
    else if (capacity.status === 'borderline') bottleneck = { code: 'borderline', label: 'Stanowisko na granicy wydajności' };
    else if (!capacity.checked && !payload.checked) bottleneck = { code: 'unchecked', label: 'Limity stanowiska nie zostały sprawdzone' };
    else bottleneck = { code: 'none', label: 'Brak wąskiego gardła w sprawdzonych limitach' };

    if (!rowsFinite(comparison) || !isFinite(availableSec) || !isFinite(pallets.perDay.exact) || !isFinite(takt.secPerCarton)) {
      return {
        valid: false,
        errors: [{ field: null, message: 'Wynik wykracza poza zakres liczbowy — zmień dane wejściowe na mniej skrajne.' }],
        warnings: validation.warnings,
      };
    }

    const res = {
      valid: true,
      errors: [],
      warnings: validation.warnings,
      input: v,
      thresholds: th,
      conversions: {
        piecesPerShift: piecesPerShift,
        cartonsPerShift: cartonsPerShift,
        piecesPerDay: piecesPerDay,
        cartonsPerDay: cartonsPerDay,
      },
      time: { shiftSec: shiftSec, bufferSec: bufferSec, netSec: netSec, availableSec: availableSec },
      takt: takt,
      pallets: pallets,
      capacity: capacity,
      payload: payload,
      statuses: statuses,
      bottleneck: bottleneck,
      comparison: comparison,
    };

    const advice = buildAdvice(res, th);
    res.decision = { action: advice.action, text: advice.text, payloadNote: res.decisionPayload || '' };
    delete res.decisionPayload;
    res.recommendations = advice.recommendations;
    comparison.forEach(function (r) {
      if (r.available) {
        r.advice = shortRowAdvice(r, payload, comparison);
        r.payloadOverload = payload.status === 'overload';
        r.indicator = r.statusLabel + (r.payloadOverload ? ' + ' + STATUS.overload.label : '');
      } else {
        r.advice = r.reason;
      }
    });
    return res;
  }

  // ---------- model wykresu ----------

  function niceCeil(x) {
    if (!(x > 0)) return 1;
    const exp = Math.pow(10, Math.floor(Math.log10(x)));
    const m = x / exp;
    const steps = [1, 2, 2.5, 5, 10];
    for (let i = 0; i < steps.length; i++) {
      if (m <= steps[i] + 1e-12) return steps[i] * exp;
    }
    return 10 * exp;
  }

  /** Podziałki osi: najwyżej 6 wartości (0 … ≤ axisMax) niezależnie od skali; twardy limit pętli. */
  function chartTicks(axisMax) {
    if (!(axisMax > 0) || !isFinite(axisMax)) return [0];
    const raw = axisMax / 5;
    const exp = Math.pow(10, Math.floor(Math.log10(raw)));
    const m = raw / exp;
    const step = (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * exp;
    const ticks = [];
    for (let i = 0; i <= 6 && i * step <= axisMax * (1 + 1e-9); i++) ticks.push(i * step);
    return ticks;
  }

  function chartModel(res) {
    if (!res || !res.valid) return null;
    const loadMode = res.capacity.checked;
    const bars = res.comparison.map(function (r) {
      return {
        shifts: r.shifts,
        available: r.available,
        isCurrent: r.isCurrent,
        value: r.available ? (loadMode ? r.loadPercent : r.cartonsPerMin) : null,
        tone: r.available ? (loadMode ? (r.status === 'deficit' ? 'bad' : r.status === 'borderline' ? 'warn' : 'ok') : 'info') : 'muted',
        statusLabel: r.available ? (loadMode ? r.statusLabel : 'Wymagane tempo') : 'Niedostępne (limit 24 h)',
        extraLabel: r.available && r.payloadOverload ? STATUS.overload.label : '',
      };
    });
    const maxVal = bars.reduce(function (m, b) { return b.value != null && b.value > m ? b.value : m; }, 0);
    let axisMax;
    if (loadMode) axisMax = Math.max(120, maxVal * 1.1 < 1000 ? Math.ceil((maxVal * 1.1) / 20) * 20 : niceCeil(maxVal * 1.1));
    else axisMax = niceCeil(maxVal * 1.15);
    return {
      ticks: chartTicks(axisMax),
      mode: loadMode ? 'load' : 'rate',
      title: loadMode
        ? 'Obciążenie stanowiska względem limitu wydajności (100%)'
        : 'Wymagane tempo linii (limit wydajności nie został podany)',
      unit: loadMode ? '%' : 'kartonów/min',
      limit: loadMode ? 100 : null,
      borderline: loadMode ? res.thresholds.borderlinePercent : null,
      axisMax: axisMax,
      bars: bars,
    };
  }

  // ---------- CSV ----------

  /** Neutralizuje formuły (także po białych i niewidocznych znakach na początku). */
  function neutralizeFormula(s) {
    if (/^[\t\r\n]/.test(s)) return "'" + s;
    const stripped = s.replace(/^[\s\u0000-\u001f\u007f-\u009f​-‏⁠﻿]+/, '');
    if (stripped.length && '=+-@'.indexOf(stripped.charAt(0)) !== -1) return "'" + s;
    return s;
  }

  /**
   * Komórka CSV. Liczba lub {n, d, trim} → liczba z przecinkiem (bez neutralizacji);
   * tekst → neutralizacja formuł i escapowanie (średnik, cudzysłów, nowe linie).
   */
  function csvEscapeCell(value) {
    if (value === null || value === undefined) return '';
    let s;
    if (typeof value === 'number') {
      s = exactNumber(value); // liczba „goła” = wartość dokładna (pełna precyzja)
    } else if (typeof value === 'object' && 'pct' in value) {
      s = fmtPct(value.pct, { group: false, exact: true }); // jak na ekranie, z adaptacyjną precyzją przy progach
    } else if (typeof value === 'object' && 'n' in value) {
      s = fmtNumber(value.n, value.d, { group: false, trim: !!value.trim, exact: true }); // jak na ekranie
    } else {
      s = neutralizeFormula(String(value));
    }
    if (/[;"\r\n]/.test(s) || /^\s|\s$/.test(s)) {
      s = '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  }

  const num = function (n, d, trim) { return { n: n, d: d, trim: !!trim }; };
  const pctCell = function (p) { return { pct: p }; };

  function buildCsv(res) {
    if (!res || !res.valid) {
      throw new Error('Brak poprawnych danych — eksport CSV jest zablokowany.');
    }
    const sep = ';';
    const lines = [];
    const push = function (cells) {
      lines.push(cells.map(csvEscapeCell).join(sep));
    };
    const v = res.input;
    const c = res.conversions;
    const cap = res.capacity;
    const pay = res.payload;
    const modeInfo = TARGET_MODES[v.targetMode];
    const notChecked = 'nie sprawdzono';

    push(['Kalkulator taktu linii, wydajności pakowania/paletyzacji i obłożenia zmianowego']);
    push([]);
    push(['Sekcja', 'Parametr', 'Wartość', 'Jednostka']);

    const inRow = function (p, val, unit) { push(['Wejścia', p, val, unit || '']); };
    inRow('Jednostka celu produkcyjnego', modeInfo.label);
    // Wejścia zapisujemy jako dokładne liczby (pełna precyzja), bez zaokrągleń ekranowych.
    inRow('Cel produkcyjny', v.targetValue, modeInfo.unit);
    inRow('Liczba sztuk w kartonie', v.piecesPerCarton, 'szt./karton');
    inRow('Liczba kartonów w warstwie', v.cartonsPerLayer, 'kartonów/warstwa');
    inRow('Liczba warstw na palecie', v.layersPerPallet, 'warstw/paleta');
    inRow('Liczba zmian', v.shifts, 'zmian/dobę');
    inRow('Efektywny czas pracy na zmianę', v.shiftHours, 'h');
    inRow('Zakładane OEE', v.oeePercent, '%');
    inRow('Bufor na przezbrojenia i mikroprzestoje', v.bufferMin, 'min/zmianę');
    inRow('Liczba kartonów przenoszonych w jednym cyklu', v.cartonsPerCycle, 'kartonów/cykl');
    inRow('Maksymalna wydajność stanowiska', v.maxCyclesPerMin == null ? 'nie podano' : v.maxCyclesPerMin, v.maxCyclesPerMin == null ? '' : 'cykli/min');
    inRow('Maksymalny udźwig stanowiska', v.maxLoadKg == null ? 'nie podano' : v.maxLoadKg, v.maxLoadKg == null ? '' : 'kg');
    inRow('Masa jednego kartonu', v.cartonMassKg == null ? 'nie podano' : v.cartonMassKg, v.cartonMassKg == null ? '' : 'kg');

    const out = function (p, val, unit) { push(['Wyniki', p, val, unit || '']); };
    out('Sztuki na zmianę', num(c.piecesPerShift, DEC.count, true), 'szt./zmianę');
    out('Kartony na zmianę', num(c.cartonsPerShift, DEC.count, true), 'kartonów/zmianę');
    out('Sztuki na dobę', num(c.piecesPerDay, DEC.count, true), 'szt./dobę');
    out('Kartony na dobę', num(c.cartonsPerDay, DEC.count, true), 'kartonów/dobę');
    out('Czas dostępny na zmianę', num(res.time.availableSec, DEC.seconds), 's');
    out('Wymagany takt linii', num(res.takt.secPerCarton, DEC.takt), 's/karton');
    out('Wymagane tempo linii', num(res.takt.cartonsPerMin, DEC.perMin), 'kartonów/min');
    out('Wymagane tempo stanowiska', num(res.takt.cyclesPerMin, DEC.cycles), 'cykli/min');
    out('Wymagany czas cyklu', num(res.takt.secPerCycle, DEC.takt), 's/cykl');
    out('Kartonów na palecie', num(res.pallets.cartonsPerPallet, 0), 'kartonów');
    out('Palety na zmianę (średnio)', num(res.pallets.perShift.exact, DEC.pallets), 'palet/zmianę');
    out('Pełne palety na zmianę', num(res.pallets.perShift.full, 0), 'palet');
    out('Ułamek palety na zmianę', num(res.pallets.perShift.fraction, DEC.pallets), 'palety');
    out('Pozostałe kartony na zmianę', num(res.pallets.perShift.remainderCartons, DEC.count, true), 'kartonów');
    out('Palety na dobę (średnio)', num(res.pallets.perDay.exact, DEC.pallets), 'palet/dobę');
    out('Pełne palety na dobę', num(res.pallets.perDay.full, 0), 'palet');
    out('Ułamek palety na dobę', num(res.pallets.perDay.fraction, DEC.pallets), 'palety');
    out('Pozostałe kartony na dobę', num(res.pallets.perDay.remainderCartons, DEC.count, true), 'kartonów');
    out('Obciążenie stanowiska', cap.checked ? pctCell(cap.loadPercent) : notChecked, cap.checked ? '%' : '');
    out('Zapas (+) / deficyt (−) wydajności', cap.checked ? pctCell(cap.reservePercent) : notChecked, cap.checked ? '%' : '');
    out('Brakujące cykle na minutę', cap.checked ? num(cap.missingCyclesPerMin, DEC.cycles) : notChecked, cap.checked ? 'cykli/min' : '');
    out('Masa w jednym cyklu', pay.checked ? num(pay.massPerCycleKg, pay.decimals) : notChecked, pay.checked ? 'kg' : '');
    out('Wykorzystanie udźwigu', pay.checked ? pctCell(pay.loadPercent) : notChecked, pay.checked ? '%' : '');
    out('Wskaźniki', res.statuses.map(function (s) { return s.label; }).join(', '));
    out('Wąskie gardło', res.bottleneck.label);
    out('Decyzja główna', res.decision.text);
    if (res.decision.payloadNote) out('Uwaga o udźwigu', res.decision.payloadNote);

    push([]);
    push(['Porównanie 1 vs 2 vs 3 zmiany — ten sam cel dobowy (' + fmtNumber(c.cartonsPerDay, DEC.count, { group: false, trim: true, exact: true }) + ' kartonów/dobę) rozłożony równo na zmiany']);
    push([
      'Liczba zmian', 'Dostępność', 'Takt [s/karton]', 'Kartony/min', 'Cykle/min', 'Kartony na zmianę', 'Palety na zmianę',
      'Obciążenie [%]', 'Zapas (+) / deficyt (−) [%]', 'Wskaźnik', 'Rekomendacja',
    ]);
    res.comparison.forEach(function (r) {
      if (!r.available) {
        push([num(r.shifts, 0), 'niedostępne (limit 24 h)', '', '', '', '', '', '', '', '', r.advice]);
        return;
      }
      push([
        num(r.shifts, 0),
        r.isCurrent ? 'bieżące ustawienie' : 'wariant',
        num(r.taktSec, DEC.takt),
        num(r.cartonsPerMin, DEC.perMin),
        num(r.cyclesPerMin, DEC.cycles),
        num(r.cartonsPerShift, DEC.count, true),
        num(r.palletsPerShift, DEC.pallets),
        r.loadPercent == null ? notChecked : pctCell(r.loadPercent),
        r.reservePercent == null ? notChecked : pctCell(r.reservePercent),
        r.indicator,
        r.advice,
      ]);
    });

    push([]);
    push(['Zalecenia']);
    push(['Lp.', 'Poziom', 'Treść']);
    const toneLabel = { ok: 'w porządku', warn: 'uwaga', bad: 'problem', info: 'informacja' };
    res.recommendations.forEach(function (r, i) {
      push([num(i + 1, 0), toneLabel[r.tone] || 'informacja', r.text]);
    });
    if (res.warnings && res.warnings.length) {
      res.warnings.forEach(function (w) { push(['', 'uwaga', w]); });
    }

    return '﻿' + lines.join('\r\n') + '\r\n';
  }

  return {
    DEC: DEC,
    FIELDS: FIELDS,
    STATUS: STATUS,
    TARGET_MODES: TARGET_MODES,
    DEFAULT_THRESHOLDS: DEFAULT_THRESHOLDS,
    parseNumber: parseNumber,
    chartTicks: chartTicks,
    fmtPct: fmtPct,
    fmtCompact: fmtCompact,
    exactNumber: exactNumber,
    stableFloor: stableFloor,
    stableCeil: stableCeil,
    validateInput: validateInput,
    liveConversion: liveConversion,
    convertTarget: convertTarget,
    compute: compute,
    chartModel: chartModel,
    buildCsv: buildCsv,
    csvEscapeCell: csvEscapeCell,
    neutralizeFormula: neutralizeFormula,
    fmtNumber: fmtNumber,
    fmtPercent: fmtPercent,
    shiftNom: shiftNom,
    shiftLoc: shiftLoc,
    shiftAcc: shiftAcc,
  };
});
