import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatResetCountdown } from '../public/plan-usage-panel.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

test('formatResetCountdown rounds days up from one day onward', () => {
  assert.equal(formatResetCountdown(DAY), 'in 1 day');
  assert.equal(formatResetCountdown(DAY + MINUTE), 'in 2 days');
  assert.equal(formatResetCountdown(2 * DAY), 'in 2 days');
  assert.equal(formatResetCountdown(6 * DAY + HOUR), 'in 7 days');
});

test('formatResetCountdown rounds hours up under a day', () => {
  assert.equal(formatResetCountdown(DAY - MINUTE), 'in less than 24 hours');
  assert.equal(formatResetCountdown(11 * HOUR + MINUTE), 'in less than 12 hours');
  assert.equal(formatResetCountdown(HOUR + MINUTE), 'in less than 2 hours');
  assert.equal(formatResetCountdown(HOUR), 'in less than 1 hour');
});

test('formatResetCountdown steps by 5 minutes under an hour', () => {
  assert.equal(formatResetCountdown(HOUR - MINUTE), 'in less than 1 hour');
  assert.equal(formatResetCountdown(16 * MINUTE), 'in less than 20 minutes');
  assert.equal(formatResetCountdown(30_000), 'in less than 5 minutes');
});

test('formatResetCountdown reports a reset time that has passed as due', () => {
  assert.equal(formatResetCountdown(0), 'due now');
  assert.equal(formatResetCountdown(-HOUR), 'due now');
});
