import { describe, it, expect } from 'vitest';
import { PlusNewBodySchema } from '../../src/util/api/plus/schemas';

describe('Plus checkout trial length', () => {
  it.each([0, 7, 14])('accepts a %i-day trial', (trialPeriodDays) => {
    expect(PlusNewBodySchema.safeParse({ trialPeriodDays }).success).toBe(true);
  });

  it.each([1, 3, 5, 30])('rejects a %i-day trial', (trialPeriodDays) => {
    expect(PlusNewBodySchema.safeParse({ trialPeriodDays }).success).toBe(false);
  });
});
