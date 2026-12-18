import { expect, it } from 'vitest';
import { confirmedPairingQr as classic } from '../src/plugins/remote-mobile/paired-qr';
import { confirmedPairingQr as native } from '../src/plugins/v10-html-native/paired-qr';

it.each([
  { renderer: 'classic', confirmedPairingQr: classic },
  { renderer: 'native', confirmedPairingQr: native },
])('$renderer renders only unexpired v2 invites matching the HTTPS origin and leaf pin', ({ confirmedPairingQr }) => {
  const pin = 'ad'.repeat(32);
  const origin = 'https://desk.example.test:9922';
  const qrUri = 'harnessmate://pair?v=2&c=123456&u=https%3A%2F%2Fdesk.example.test%3A9922&f=' + pin + '&h=HM';
  const invite = { code: '123456', expiresAt: Date.now() + 60_000, qrUri };
  expect(confirmedPairingQr(invite, origin, Array(32).fill('AD').join(':'))).toBe(qrUri);
  for (const url of ['http://desk.example.test', origin + '/other', 'https://different.test', '']) {
    expect(confirmedPairingQr(invite, url, pin)).toBeNull();
  }
  expect(confirmedPairingQr(invite, origin, 'ff'.repeat(32))).toBeNull();
  expect(confirmedPairingQr({ ...invite, qrUri: '' }, origin, pin)).toBeNull();
  expect(confirmedPairingQr({ ...invite, qrUri: qrUri + '&u=other' }, origin, pin)).toBeNull();
  expect(confirmedPairingQr({ ...invite, code: '765432' }, origin, pin)).toBeNull();
  expect(confirmedPairingQr({ ...invite, expiresAt: Date.now() }, origin, pin)).toBeNull();
});
