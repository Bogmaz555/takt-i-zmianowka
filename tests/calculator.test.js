'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const E = require(path.join(__dirname, '..', 'engine', 'calculator.js'));
const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));

function input(overrides) {
  return Object.assign({}, config.defaults, overrides || {});
}
function run(overrides) {
  return E.compute(input(overrides), config);
}
const near = (a, b, eps) => assert.ok(Math.abs(a - b) <= (eps || 1e-9), `${a} ≠ ${b}`);

describe('model czasu i taktu', () => {
  it('czas dostępny = (czas × 3600 − bufor × 60) × OEE/100', () => {
    const r = run({ shiftHours: 8, bufferMin: 30, oeePercent: 75 });
    near(r.time.availableSec, (8 * 3600 - 30 * 60) * 0.75);
  });

  it('takt = czas dostępny / kartony; kartony/min = 60 / takt', () => {
    const r = run({ targetMode: 'cartons_day', targetValue: 3000, shifts: 1, shiftHours: 8, bufferMin: 0, oeePercent: 100 });
    near(r.takt.secPerCarton, 28800 / 3000);
    near(r.takt.cartonsPerMin, 60 / r.takt.secPerCarton);
    near(r.takt.cartonsPerMin, 6.25);
  });

  it('OEE wpływa na takt odwrotnie proporcjonalnie (jednokrotnie)', () => {
    const a = run({ oeePercent: 80 });
    const b = run({ oeePercent: 40 });
    near(b.takt.secPerCarton, a.takt.secPerCarton / 2);
    near(b.takt.cartonsPerMin, a.takt.cartonsPerMin * 2);
  });

  it('bufor skraca czas dostępny przed zastosowaniem OEE', () => {
    const a = run({ bufferMin: 0 });
    const b = run({ bufferMin: 60 });
    near(a.time.availableSec - b.time.availableSec, 3600 * 0.8);
  });

  it('wydajność stanowiska nie jest mnożona przez OEE drugi raz', () => {
    const r = run({ maxCyclesPerMin: 10, cartonsPerCycle: 1 });
    near(r.capacity.loadPercent, (r.takt.cartonsPerMin / 10) * 100);
  });
});

describe('tryby celu i przeliczenia', () => {
  it('szt./zmianę: cel dobowy = cel × liczba zmian', () => {
    const r = run({ targetMode: 'pcs_shift', targetValue: 12000, piecesPerCarton: 12, shifts: 3 });
    near(r.conversions.piecesPerShift, 12000);
    near(r.conversions.cartonsPerShift, 1000);
    near(r.conversions.cartonsPerDay, 3000);
    near(r.conversions.piecesPerDay, 36000);
  });

  it('kartony/dobę: cel dobowy stały, na zmianę dzielony przez liczbę zmian', () => {
    const r = run({ targetMode: 'cartons_day', targetValue: 3000, piecesPerCarton: 10, shifts: 2 });
    near(r.conversions.cartonsPerDay, 3000);
    near(r.conversions.cartonsPerShift, 1500);
    near(r.conversions.piecesPerShift, 15000);
    near(r.conversions.piecesPerDay, 30000);
  });

  it('convertTarget zachowuje cel fizyczny przy zmianie jednostki', () => {
    const base = input({ targetMode: 'pcs_shift', targetValue: 24000, piecesPerCarton: 12, shifts: 2 });
    const asDay = E.convertTarget(base, 'cartons_day');
    near(asDay, 4000);
    const back = E.convertTarget(Object.assign({}, base, { targetMode: 'cartons_day', targetValue: asDay }), 'pcs_shift');
    near(back, 24000);
    assert.equal(E.convertTarget(base, 'pcs_shift'), null);
  });

  it('liveConversion działa tolerancyjnie na niepełnych danych', () => {
    const c = E.liveConversion(input({ targetValue: '' }));
    assert.equal(c.cartonsPerDay, null);
    assert.equal(c.cartonsPerPallet, 48);
    const ok = E.liveConversion(input());
    near(ok.cartonsPerDay, 5000);
  });
});

describe('porównanie 1 vs 2 vs 3 zmiany', () => {
  it('rozkłada ten sam cel dobowy równo na zmiany (tryb szt./zmianę)', () => {
    const r = run({ shifts: 2, targetMode: 'pcs_shift', targetValue: 30000 });
    const day = r.conversions.cartonsPerDay;
    r.comparison.forEach((row) => near(row.cartonsPerShift * row.shifts, day));
    assert.equal(r.comparison.find((x) => x.isCurrent).shifts, 2);
  });

  it('rozkłada ten sam cel dobowy równo na zmiany (tryb kartony/dobę)', () => {
    const r = run({ shifts: 3, targetMode: 'cartons_day', targetValue: 6000 });
    r.comparison.forEach((row) => near(row.cartonsPerShift * row.shifts, 6000));
  });

  it('więcej zmian → dłuższy takt, mniejsze obciążenie, mniej palet na zmianę', () => {
    const r = run();
    const [a, b, c] = r.comparison;
    assert.ok(a.taktSec < b.taktSec && b.taktSec < c.taktSec);
    assert.ok(a.loadPercent > b.loadPercent && b.loadPercent > c.loadPercent);
    near(a.palletsPerShift, b.palletsPerShift * 2);
    near(a.palletsPerShift, c.palletsPerShift * 3);
  });

  it('dane przykładowe: deficyt na 1 zmianie, zapas na 2 i 3', () => {
    const r = run();
    assert.deepEqual(r.comparison.map((x) => x.status), ['deficit', 'reserve', 'reserve']);
    assert.equal(r.decision.action, 'add_shift');
    assert.match(r.decision.text, /dołóż zmianę/);
    assert.match(r.recommendations.map((x) => x.text).join(' '), /Opcja B/);
  });

  it('warianty przekraczające 24 h na dobę są niedostępne i nie psują reszty', () => {
    const r = run({ shifts: 1, shiftHours: 10 });
    assert.equal(r.valid, true);
    assert.deepEqual(r.comparison.map((x) => x.available), [true, true, false]);
    assert.match(r.comparison[2].advice, /Niedostępne/);
    assert.equal(E.chartModel(r).bars[2].value, null);
  });
});

describe('wąskie gardło wydajności', () => {
  it('zapas mocy, na granicy i deficyt wg progów', () => {
    const base = { shifts: 1, cartonsPerCycle: 1, maxLoadKg: '', cartonMassKg: '' };
    const need = run(base).takt.cartonsPerMin;
    assert.equal(run(Object.assign({}, base, { maxCyclesPerMin: need / 0.5 })).capacity.status, 'reserve');
    assert.equal(run(Object.assign({}, base, { maxCyclesPerMin: need / 0.95 })).capacity.status, 'borderline');
    assert.equal(run(Object.assign({}, base, { maxCyclesPerMin: need / 0.9 })).capacity.status, 'borderline');
    assert.equal(run(Object.assign({}, base, { maxCyclesPerMin: need })).capacity.status, 'borderline');
    assert.equal(run(Object.assign({}, base, { maxCyclesPerMin: need / 1.2 })).capacity.status, 'deficit');
  });

  it('zapas % = 100 − obciążenie; brakujące cykle i skrócenie cyklu', () => {
    const r = run({ shifts: 1 });
    near(r.capacity.reservePercent, 100 - r.capacity.loadPercent);
    near(r.capacity.missingCyclesPerMin, r.takt.cyclesPerMin - 6.5);
    near(r.capacity.requiredCycleSec, 60 / r.takt.cyclesPerMin);
    near(r.capacity.cycleReductionPercent, (1 - 6.5 / r.takt.cyclesPerMin) * 100);
    assert.ok(r.capacity.reservePercent < 0);
  });

  it('obciążenie dokładnie 100% nie jest deficytem (odporność na szum)', () => {
    const need = run({ cartonsPerCycle: 1 }).takt.cartonsPerMin;
    const r = run({ cartonsPerCycle: 1, maxCyclesPerMin: need * (1 - 1e-12) });
    assert.equal(r.capacity.status, 'borderline');
  });

  it('wiele kartonów w cyklu zmniejsza wymagane cykle/min', () => {
    const one = run({ cartonsPerCycle: 1 });
    const two = run({ cartonsPerCycle: 2 });
    near(two.takt.cyclesPerMin * 2, one.takt.cyclesPerMin);
    near(two.takt.secPerCycle, one.takt.secPerCycle * 2);
  });

  it('gdy nawet 3 zmiany nie wystarczą, zaleca przyspieszenie, a nie dokładanie zmian', () => {
    const r = run({ shifts: 1, maxCyclesPerMin: 1 });
    assert.equal(r.decision.action, 'speed_up');
    assert.match(r.recommendations.map((x) => x.text).join(' '), /Samo dołożenie zmian nie wystarczy/);
  });

  it('na granicy: zalecenie podaje potrzebną wydajność dla progu', () => {
    const need = run({ shifts: 1, cartonsPerCycle: 1 }).takt.cartonsPerMin;
    const r = run({ shifts: 1, cartonsPerCycle: 1, maxCyclesPerMin: need / 0.95 });
    assert.equal(r.decision.action, 'margin');
    assert.match(r.recommendations[1].text, /potrzebna wydajność/);
  });

  it('duży zapas na 3 zmianach sugeruje mniejszą liczbę zmian', () => {
    const r = run({ shifts: 3, maxCyclesPerMin: 20 });
    assert.equal(r.decision.action, 'reduce_shift');
  });
});

describe('wąskie gardło udźwigu', () => {
  it('masa w cyklu = masa kartonu × kartony w cyklu; przeciążenie > 100%', () => {
    const r = run({ cartonMassKg: 15, cartonsPerCycle: 2, maxLoadKg: 25 });
    near(r.payload.massPerCycleKg, 30);
    near(r.payload.loadPercent, 120);
    near(r.payload.excessKg, 5);
    assert.equal(r.payload.status, 'overload');
    assert.ok(r.statuses.some((s) => s.label === 'Przeciążenie udźwigu'));
  });

  it('dokładnie na limicie to jeszcze brak przeciążenia', () => {
    const r = run({ cartonMassKg: 12.5, cartonsPerCycle: 2, maxLoadKg: 25 });
    assert.equal(r.payload.status, 'ok');
  });

  it('przeciążenie udźwigu nie znika po dołożeniu zmiany', () => {
    const r = run({ shifts: 1, cartonMassKg: 15, maxLoadKg: 25, maxCyclesPerMin: 6.5 });
    const text = r.recommendations.map((x) => x.text).join(' ');
    assert.match(text, /Dołożenie zmiany tego nie rozwiąże/);
    assert.match(r.decision.payloadNote, /nie zniknie po dołożeniu zmiany/);
    [1, 2, 3].forEach((s) => assert.equal(run({ shifts: s, cartonMassKg: 15, maxLoadKg: 25 }).payload.status, 'overload'));
    assert.match(r.comparison[1].advice, /Przeciążenie udźwigu — stanowisko niegotowe niezależnie/);
  });

  it('przy przeciążeniu decyzja zaczyna się od przeciążenia i nie sugeruje gotowości', () => {
    [{ shifts: 2 }, { shifts: 1 }, { shifts: 3, maxCyclesPerMin: 20 }, { maxCyclesPerMin: '' }].forEach((o) => {
      const r = run(Object.assign({ cartonMassKg: 15, maxLoadKg: 25 }, o));
      assert.match(r.decision.text, /^Przeciążenie udźwigu:/, JSON.stringify(o));
      assert.equal(r.decision.action, 'fix_payload');
      assert.match(r.recommendations[0].text, /^Przeciążenie udźwigu:/);
      assert.equal(r.statuses[0].code, 'overload');
      const all = r.decision.text + ' ' + r.recommendations.map((x) => x.text).join(' ') + ' ' + r.comparison.map((x) => x.advice).join(' ');
      assert.doesNotMatch(all, /stanowisko wyrabia cel/);
      assert.doesNotMatch(all, /Wystarcza:/);
      assert.doesNotMatch(all, /zmniejszenia liczby zmian/);
      assert.ok(r.comparison.filter((x) => x.available).every((x) => /Przeciążenie udźwigu/.test(x.indicator)));
    });
  });

  it('CSV przy przeciążeniu zawiera decyzję główną, wskaźnik i zalecenie przeciążenia jako pierwsze', () => {
    const c = E.buildCsv(run({ shifts: 2, cartonMassKg: 15, maxLoadKg: 25 }));
    assert.match(c, /Wyniki;Decyzja główna;Przeciążenie udźwigu: masa w cyklu/);
    assert.match(c, /Zapas mocy \+ Przeciążenie udźwigu/);
    assert.match(c, /Lp\.;Poziom;Treść\r\n1;problem;Przeciążenie udźwigu:/);
    assert.doesNotMatch(c, /stanowisko wyrabia cel/);
  });

  it('domyślny tryb to kartony/dobę, 5000 kartonów, a zmiana liczby zmian zmienia takt', () => {
    assert.equal(config.defaults.targetMode, 'cartons_day');
    assert.equal(config.defaults.targetValue, 5000);
    const one = run({ shifts: 1 });
    const two = run({ shifts: 2 });
    near(one.conversions.cartonsPerDay, 5000);
    near(two.conversions.cartonsPerDay, 5000);
    near(two.takt.secPerCarton, one.takt.secPerCarton * 2);
  });

  it('jednoczesny deficyt wydajności i przeciążenie udźwigu', () => {
    const r = run({ shifts: 1, cartonMassKg: 15, maxLoadKg: 25 });
    const labels = r.statuses.map((s) => s.label);
    assert.ok(labels.includes('Deficyt wydajności') && labels.includes('Przeciążenie udźwigu'));
    assert.equal(r.bottleneck.code, 'both');
  });

  it('proponuje maksymalną liczbę kartonów w cyklu i pokazuje skutek dla tempa', () => {
    const r = run({ cartonMassKg: 15, cartonsPerCycle: 2, maxLoadKg: 25 });
    assert.match(r.recommendations.map((x) => x.text).join(' '), /najwyżej 1 karton w cyklu/);
  });

  it('pojedynczy karton cięższy niż udźwig', () => {
    const r = run({ cartonMassKg: 40, cartonsPerCycle: 1, maxLoadKg: 25 });
    assert.match(r.recommendations.map((x) => x.text).join(' '), /pojedynczy karton/i);
  });
});

describe('brak parametrów opcjonalnych', () => {
  it('nadal liczy takt i palety; limity oznacza jako niesprawdzone', () => {
    const r = run({ maxCyclesPerMin: '', maxLoadKg: '', cartonMassKg: '' });
    assert.equal(r.valid, true);
    assert.equal(r.capacity.checked, false);
    assert.equal(r.payload.checked, false);
    assert.ok(r.takt.secPerCarton > 0);
    assert.ok(r.pallets.perDay.exact > 0);
    assert.equal(r.bottleneck.code, 'unchecked');
    assert.deepEqual(r.statuses.map((s) => s.code), ['capacity_unchecked', 'payload_unchecked']);
    assert.equal(r.comparison[0].loadPercent, null);
  });

  it('wykres zastępczy pokazuje wymagane tempo bez linii granicznej', () => {
    const m = E.chartModel(run({ maxCyclesPerMin: '' }));
    assert.equal(m.mode, 'rate');
    assert.equal(m.limit, null);
    assert.ok(m.bars.every((b) => b.value > 0));
  });

  it('wykres z limitem ma linię 100% i oś obejmującą słupki', () => {
    const m = E.chartModel(run());
    assert.equal(m.mode, 'load');
    assert.equal(m.limit, 100);
    assert.ok(m.axisMax >= 120);
    assert.ok(m.bars.every((b) => b.value <= m.axisMax));
  });

  it('tylko jedna z wartości udźwigu daje ostrzeżenie, nie błąd', () => {
    const r = run({ maxLoadKg: 25, cartonMassKg: '' });
    assert.equal(r.valid, true);
    assert.equal(r.payload.checked, false);
    assert.equal(r.warnings.length, 1);
  });
});

describe('palety i stabilność numeryczna', () => {
  it('pełne palety, ułamek i pozostałe kartony', () => {
    const r = run({ targetMode: 'cartons_day', targetValue: 1000, shifts: 1, cartonsPerLayer: 8, layersPerPallet: 6 });
    assert.equal(r.pallets.cartonsPerPallet, 48);
    near(r.pallets.perShift.exact, 1000 / 48);
    assert.equal(r.pallets.perShift.full, 20);
    assert.equal(r.pallets.perShift.remainderCartons, 40);
    near(r.pallets.perShift.fraction, 40 / 48);
  });

  it('stableFloor/stableCeil ignorują szum zmiennoprzecinkowy', () => {
    assert.equal(E.stableFloor(2.9999999999999996), 3);
    assert.equal(E.stableCeil(3.0000000000001), 3);
    assert.equal(E.stableCeil(3.0001), 4);
    assert.equal(E.stableFloor(3.0001), 3);
    assert.equal(E.stableFloor(0.1 * 3 * 10), 3);
    assert.equal(E.stableCeil(1e9 + 1e-3), 1e9 + 1);
  });

  it('3,0000000000001 palety nie tworzy dodatkowej palety ani reszty', () => {
    const r = run({ targetMode: 'cartons_day', targetValue: 144.000000000005, shifts: 1, cartonsPerLayer: 8, layersPerPallet: 6 });
    assert.equal(r.pallets.perDay.full, 3);
    assert.equal(r.pallets.perDay.rounded, 3);
    assert.equal(r.pallets.perDay.remainderCartons, 0);
    assert.equal(r.pallets.perDay.fraction, 0);
  });

  it('wielokrotność palety daje dokładnie pełne palety', () => {
    const r = run({ targetMode: 'cartons_day', targetValue: 48 * 7, shifts: 1 });
    assert.equal(r.pallets.perDay.full, 7);
    assert.equal(r.pallets.perDay.remainderCartons, 0);
  });

  it('palety na dobę = na zmianę × liczba zmian', () => {
    const r = run({ shifts: 3, targetMode: 'pcs_shift', targetValue: 12000 });
    near(r.pallets.perDay.exact, r.pallets.perShift.exact * 3);
  });
});

describe('walidacja i przypadki brzegowe', () => {
  const invalid = (overrides, field) => {
    const r = run(overrides);
    assert.equal(r.valid, false, JSON.stringify(overrides));
    if (field) assert.ok(r.errors.some((e) => e.field === field), JSON.stringify(r.errors));
    return r;
  };

  it('cel równy zero', () => invalid({ targetValue: 0 }, 'targetValue'));
  it('OEE = 0', () => {
    const r = invalid({ oeePercent: 0 }, 'oeePercent');
    assert.match(r.errors[0].message, /OEE równe 0%/);
  });
  it('OEE powyżej 100%', () => invalid({ oeePercent: 120 }, 'oeePercent'));
  it('czas pracy = 0', () => invalid({ shiftHours: 0 }, 'shiftHours'));
  it('bufor równy czasowi zmiany', () => {
    const r = invalid({ shiftHours: 8, bufferMin: 480 }, 'bufferMin');
    assert.match(r.errors[0].message, /równy lub większy/);
  });
  it('bufor większy niż czas zmiany', () => invalid({ shiftHours: 2, bufferMin: 500 }, 'bufferMin'));
  it('wydajność stanowiska = 0', () => invalid({ maxCyclesPerMin: 0 }, 'maxCyclesPerMin'));
  it('wartości ujemne', () => {
    ['targetValue', 'piecesPerCarton', 'shiftHours', 'oeePercent', 'bufferMin', 'maxCyclesPerMin', 'maxLoadKg', 'cartonMassKg']
      .forEach((f) => invalid({ [f]: -1 }, f));
  });
  it('puste pola wymagane', () => {
    ['targetValue', 'piecesPerCarton', 'cartonsPerLayer', 'layersPerPallet', 'shiftHours', 'oeePercent', 'bufferMin', 'cartonsPerCycle']
      .forEach((f) => invalid({ [f]: '' }, f));
    invalid({ targetValue: null }, 'targetValue');
    invalid({ targetValue: undefined }, 'targetValue');
  });
  it('NaN, Infinity i tekst', () => {
    [NaN, Infinity, -Infinity, 'abc', '1e999', '12abc', {}, []].forEach((x) => invalid({ targetValue: x }, 'targetValue'));
  });
  it('liczby całkowite wymagane dla opakowania i kartonów w cyklu', () => {
    invalid({ piecesPerCarton: 2.5 }, 'piecesPerCarton');
    invalid({ cartonsPerCycle: 1.5 }, 'cartonsPerCycle');
    invalid({ layersPerPallet: 0 }, 'layersPerPallet');
  });
  it('1 zmiana maks. 24 h', () => {
    invalid({ shifts: 1, shiftHours: 24.5 }, 'shiftHours');
    assert.equal(run({ shifts: 1, shiftHours: 24, bufferMin: 10 }).valid, true);
  });
  it('suma czasu zmian nie przekracza 24 h', () => {
    const r = invalid({ shifts: 3, shiftHours: 9 }, 'shiftHours');
    assert.match(r.errors.map((e) => e.message).join(' '), /przekracza 24 h na dobę/);
    assert.equal(run({ shifts: 3, shiftHours: 8, bufferMin: 20 }).valid, true);
  });
  it('liczba zmian spoza 1–3', () => {
    invalid({ shifts: 4 }, 'shifts');
    invalid({ shifts: 0 }, 'shifts');
    invalid({ shifts: 'x' }, 'shifts');
  });
  it('nieznany tryb celu', () => invalid({ targetMode: 'inny' }, 'targetMode'));
  it('przecinek dziesiętny i spacje w tekście są akceptowane', () => {
    const r = run({ targetValue: '1 200,5', targetMode: 'cartons_day', shifts: 1 });
    assert.equal(r.valid, true);
    near(r.conversions.cartonsPerDay, 1200.5);
  });

  const hasBadToken = (obj) => /NaN|undefined|Infinity/.test(JSON.stringify(obj, (k, v) => (typeof v === 'number' && !isFinite(v) ? 'NaN' : v)));

  it('wyniki zawsze skończone przy skrajnych, ale poprawnych liczbach', () => {
    const cases = [
      { targetValue: 1e9, piecesPerCarton: 1, shiftHours: 0.01, bufferMin: 0, oeePercent: 0.1 },
      { targetValue: 0.001, piecesPerCarton: 1e6, shiftHours: 24, shifts: 1, oeePercent: 100, bufferMin: 0 },
      { targetMode: 'cartons_day', targetValue: 1e9, shifts: 3, shiftHours: 8, cartonsPerLayer: 1e4, layersPerPallet: 1e3 },
      { maxCyclesPerMin: 1e6, maxLoadKg: 1e6, cartonMassKg: 0.001 },
      { maxCyclesPerMin: 0.001 },
    ];
    cases.forEach((c) => {
      const r = run(c);
      if (r.valid) {
        assert.equal(hasBadToken(r), false, JSON.stringify(c));
        const csv = E.buildCsv(r);
        assert.doesNotMatch(csv, /NaN|undefined|Infinity/, JSON.stringify(c));
      } else {
        assert.ok(r.errors.length > 0);
      }
    });
  });

  it('powyżej limitów wejść zwraca błąd, nie wynik', () => {
    invalid({ targetValue: 1e12 }, 'targetValue');
    invalid({ piecesPerCarton: 1e9 }, 'piecesPerCarton');
    invalid({ maxCyclesPerMin: 1e9 }, 'maxCyclesPerMin');
  });

  it('formatowanie nie zwraca NaN/Infinity/undefined', () => {
    [NaN, Infinity, -Infinity, undefined, null, 'x'].forEach((x) => assert.equal(E.fmtNumber(x, 2), '—'));
    assert.equal(E.fmtNumber(1234567.891, 2, { group: false }), '1234567,89');
    assert.equal(E.fmtNumber(1234.5, 1), '1 234,5');
    assert.equal(E.fmtNumber(-0.0001, 1), '0,0');
    assert.equal(E.fmtNumber(0.0004, 2), '< 0,01');
    assert.equal(E.fmtNumber(5, 2, { trim: true }), '5');
  });

  it('błąd walidacji nie zwraca wyników, a eksport CSV jest zablokowany', () => {
    const r = run({ oeePercent: 0 });
    assert.equal(r.valid, false);
    assert.equal(r.takt, undefined);
    assert.equal(E.chartModel(r), null);
    assert.throws(() => E.buildCsv(r), /zablokowany/);
  });
});

describe('eksport CSV', () => {
  const csv = E.buildCsv(run());

  it('zaczyna się BOM-em UTF-8 i używa CRLF', () => {
    assert.equal(csv.charCodeAt(0), 0xfeff);
    assert.ok(csv.includes('\r\n'));
    assert.ok(!/[^\r]\n/.test(csv));
    assert.equal(Buffer.from(csv, 'utf8').slice(0, 3).toString('hex'), 'efbbbf');
  });

  it('ma polskie nagłówki i separator średnik', () => {
    assert.match(csv, /Sekcja;Parametr;Wartość;Jednostka/);
    assert.match(csv, /Liczba zmian;Dostępność;Takt \[s\/karton\];Kartony\/min/);
    assert.match(csv, /Lp\.;Poziom;Treść/);
    assert.match(csv, /Wejścia;Efektywny czas pracy na zmianę;7,5;h/);
  });

  it('zawiera komplet wejść, wyników, porównania i zaleceń spójnych z ekranem', () => {
    const r = run();
    assert.match(csv, new RegExp('Wymagany takt linii;' + E.fmtNumber(r.takt.secPerCarton, E.DEC.takt, { group: false }) + ';s/karton'));
    assert.match(csv, new RegExp('Wymagane tempo linii;' + E.fmtNumber(r.takt.cartonsPerMin, E.DEC.perMin, { group: false })));
    assert.match(csv, new RegExp('Zapas \\(\\+\\) / deficyt \\(−\\) wydajności;' + E.fmtNumber(r.capacity.reservePercent, E.DEC.percent, { group: false })));
    assert.match(csv, /Palety na zmianę \(średnio\);104,17/);
    assert.match(csv, /Pełne palety na zmianę;104;palet/);
    assert.match(csv, /Pozostałe kartony na zmianę;8;kartonów/);
    assert.match(csv, /Deficyt wydajności/);
    assert.match(csv, /Wąskie gardło;/);
    assert.match(csv, /Opcja B/);
    r.comparison.forEach((row) => {
      assert.match(csv, new RegExp('\\r\\n' + row.shifts + ';(bieżące ustawienie|wariant);' + E.fmtNumber(row.taktSec, E.DEC.takt, { group: false })));
    });
    assert.match(csv, /ten sam cel dobowy/);
    assert.doesNotMatch(csv, /NaN|undefined|Infinity/);
  });

  it('liczby ujemne nie są neutralizowane jak formuły', () => {
    assert.match(csv, /;-17,3;/);
    assert.doesNotMatch(csv, /;'-17,3/);
  });

  it('niesprawdzone limity są opisane słownie', () => {
    const c = E.buildCsv(run({ maxCyclesPerMin: '', maxLoadKg: '', cartonMassKg: '' }));
    assert.match(c, /Maksymalna wydajność stanowiska;nie podano/);
    assert.match(c, /Obciążenie stanowiska;nie sprawdzono/);
    assert.match(c, /Wykorzystanie udźwigu;nie sprawdzono/);
  });

  it('wiersze niedostępnych wariantów są oznaczone', () => {
    const c = E.buildCsv(run({ shifts: 1, shiftHours: 10 }));
    assert.match(c, /niedostępne \(limit 24 h\)/);
  });

  it('escapuje średniki, cudzysłowy i nowe linie', () => {
    assert.equal(E.csvEscapeCell('a;b'), '"a;b"');
    assert.equal(E.csvEscapeCell('mówi "tak"'), '"mówi ""tak"""');
    assert.equal(E.csvEscapeCell('a\nb'), '"a\nb"');
    assert.equal(E.csvEscapeCell('a\r\nb'), '"a\r\nb"');
    assert.equal(E.csvEscapeCell('zwykły'), 'zwykły');
    assert.equal(E.csvEscapeCell(null), '');
    assert.equal(E.csvEscapeCell(undefined), '');
  });

  it('liczby: przecinek dziesiętny, brak NaN/Infinity', () => {
    assert.equal(E.csvEscapeCell(1.5), '1,5');
    assert.equal(E.csvEscapeCell(-2.25), '-2,25');
    assert.equal(E.csvEscapeCell({ n: 3.14159, d: 2 }), '3,14');
    assert.equal(E.csvEscapeCell(NaN), '—');
    assert.equal(E.csvEscapeCell(Infinity), '—');
  });

  it('neutralizuje formuły, także po białych i niewidocznych znakach', () => {
    ['=1+1', '+SUMA(A1)', '-2+3', '@WYWOŁAJ', '  =1+1', '\t=1+1', '\r=1', '\n=1', ' =1', '​=1', '   @x', '﻿=1', '\u0001=1']
      .forEach((s) => {
        const out = E.csvEscapeCell(s);
        const inner = out.replace(/^"|"$/g, '');
        assert.ok(inner.startsWith("'"), JSON.stringify(s) + ' → ' + JSON.stringify(out));
      });
    assert.equal(E.csvEscapeCell('=A1;B1'), '"\'=A1;B1"');
  });

  it('nie neutralizuje zwykłego tekstu', () => {
    ['Zapas mocy', 'a=b', '1+1', 'x-y', 'Wejścia'].forEach((s) => assert.equal(E.csvEscapeCell(s), s));
  });

  it('nie ma komórek zaczynających się od formuły w całym pliku (poza liczbami)', () => {
    const body = csv.replace(/^﻿/, '').split('\r\n');
    body.forEach((line) => {
      line.split(';').forEach((cell) => {
        if (/^[=+@]/.test(cell)) assert.fail('formuła: ' + cell);
        if (/^-/.test(cell)) assert.match(cell, /^-\d+(,\d+)?$/, 'ujemna nie-liczba: ' + cell);
      });
    });
  });
});

describe('spójność tekstów', () => {
  it('odmiana „zmiana” i „karton” po polsku', () => {
    assert.equal(E.shiftNom(1), '1 zmiana');
    assert.equal(E.shiftNom(3), '3 zmiany');
    assert.equal(E.shiftLoc(1), '1 zmianie');
    assert.equal(E.shiftLoc(2), '2 zmianach');
  });

  it('wszystkie wskaźniki mają polskie nazwy z wymagań', () => {
    const labels = Object.values(E.STATUS).map((s) => s.label);
    ['Zapas mocy', 'Na granicy', 'Deficyt wydajności', 'Przeciążenie udźwigu'].forEach((l) => assert.ok(labels.includes(l)));
  });

  it('config.json zawiera poprawne dane przykładowe', () => {
    assert.equal(E.compute(config.defaults, config).valid, true);
    assert.equal(config.thresholds.borderlinePercent, 90);
  });
});
