import { describe, expect, it } from 'vitest';
import { verifiedCloseTrigger } from './CloseAccounting';

describe('verifiedCloseTrigger (testnet N4)', () => {
  it("is STOP when a settled close order is the executed order of the bot's stop", () => {
    expect(
      verifiedCloseTrigger(
        { microBurstStopCloseOrderIds: ['16900747662'] },
        { closeOrderIds: ['16900747662'] },
      ),
    ).toBe('STOP');
  });

  it('is EXTERNAL for a close attributed outside the bot, else unknown', () => {
    expect(verifiedCloseTrigger({ microBurstExternalClose: true }, { closeOrderIds: ['9'] })).toBe(
      'EXTERNAL',
    );
    expect(
      verifiedCloseTrigger({ microBurstStopCloseOrderIds: ['1'] }, { closeOrderIds: ['2'] }),
    ).toBeUndefined();
  });
});
