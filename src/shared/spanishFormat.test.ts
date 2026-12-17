import { describe, expect, it } from 'vitest';
import {
  esDuration,
  esFunding,
  esNumber,
  esPct,
  esSigned,
  esSignedPct,
  esSignedTimes,
  esTimes,
  esUsdt,
} from './spanishFormat';

describe('spanishFormat (es-ES, always grouped)', () => {
  it('formats numbers with comma decimals and dot thousands', () => {
    expect(esNumber(10_000)).toBe('10.000,00');
    expect(esNumber(1_000)).toBe('1.000,00');
    expect(esNumber(1_234_567.891, 1)).toBe('1.234.567,9');
    expect(esNumber(-13.4, 0)).toBe('-13');
    expect(esNumber(-0.001)).toBe('0,00');
    expect(esNumber(Number.NaN)).toBe('n/d');
  });

  it('formats signs, percentages, multiples and USDT', () => {
    expect(esSigned(0)).toBe('+0,00');
    expect(esSigned(-1.5)).toBe('-1,50');
    expect(esPct(0.0123)).toBe('1,23 %');
    expect(esSignedPct(0)).toBe('+0,00 %');
    expect(esSignedPct(-0.0456)).toBe('-4,56 %');
    expect(esTimes(1)).toBe('1,00×');
    expect(esSignedTimes(-0.2)).toBe('-0,20×');
    expect(esUsdt(10_012.5)).toBe('10.012,50 USDT');
  });

  it('names the funding direction and durations in Spanish', () => {
    expect(esFunding(0)).toBe('0,00 USDT');
    expect(esFunding(1.234)).toBe('1,23 USDT pagado');
    expect(esFunding(-2)).toBe('2,00 USDT cobrado');
    expect(esDuration(45_000)).toBe('45 s');
    expect(esDuration(180_000)).toBe('3 min');
    expect(esDuration(3.5 * 3_600_000)).toBe('3,5 h');
    expect(esDuration(3 * 86_400_000)).toBe('3,0 días');
  });
});
