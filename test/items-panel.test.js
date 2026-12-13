import { describe, it, expect } from 'vitest';
import {
  DATE_PRESETS,
  datePresetRange,
  activeDatePresetId,
  cloudTone,
  coverageTone,
  formatLocalDate,
} from '../src/ui/items-panel.js';

describe('date presets', () => {
  const fixedNow = Date.UTC(2026, 11, 14, 12, 0, 0); // 2026-12-14

  it('exposes Last week, Last month, and Last 3 months presets', () => {
    expect(DATE_PRESETS.map((p) => p.id)).toEqual(['7d', '30d', '90d']);
    expect(datePresetRange(7, fixedNow)).toEqual({ dateFrom: '2026-12-07', dateTo: '2026-12-14' });
    expect(datePresetRange(30, fixedNow)).toEqual({ dateFrom: '2026-11-14', dateTo: '2026-12-14' });
    expect(datePresetRange(90, fixedNow)).toEqual({ dateFrom: '2026-09-15', dateTo: '2026-12-14' });
  });

  it('identifies active preset or returns null for custom ranges', () => {
    expect(activeDatePresetId('2026-12-07', '2026-12-14', fixedNow)).toBe('7d');
    expect(activeDatePresetId('2026-11-14', '2026-12-14', fixedNow)).toBe('30d');
    expect(activeDatePresetId('2026-09-15', '2026-12-14', fixedNow)).toBe('90d');
    expect(activeDatePresetId('2026-01-01', '2026-02-01', fixedNow)).toBeNull();
  });
});

describe('metric badge tones', () => {
  it('scores cloud cover (lower is better)', () => {
    expect(cloudTone(0)).toBe('ok');
    expect(cloudTone(7)).toBe('ok');
    expect(cloudTone(15)).toBe('ok');
    expect(cloudTone(16)).toBe('warn');
    expect(cloudTone(45)).toBe('warn');
    expect(cloudTone(46)).toBe('danger');
    expect(cloudTone(91)).toBe('danger');
    expect(cloudTone(null)).toBe('neutral');
    expect(cloudTone(undefined)).toBe('neutral');
  });

  it('scores coverage (higher is better)', () => {
    expect(coverageTone(100)).toBe('ok');
    expect(coverageTone(95)).toBe('ok');
    expect(coverageTone(94)).toBe('warn');
    expect(coverageTone(50)).toBe('warn');
    expect(coverageTone(49)).toBe('danger');
    expect(coverageTone(0)).toBe('danger');
    expect(coverageTone(null)).toBe('neutral');
  });
});

describe('formatLocalDate', () => {
  it('formats local-midnight Dates without UTC shift', () => {
    expect(formatLocalDate(new Date(2026, 9, 1, 0, 0, 0))).toBe('2026-10-01');
  });

  it('zero-pads single-digit months and days', () => {
    expect(formatLocalDate(new Date(2026, 0, 5, 0, 0, 0))).toBe('2026-01-05');
  });

  it('formats end-of-year late-evening Dates using local calendar date', () => {
    expect(formatLocalDate(new Date(2026, 11, 31, 23, 59, 59))).toBe('2026-12-31');
  });
});
