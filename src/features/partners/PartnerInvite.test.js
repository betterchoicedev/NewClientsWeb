import { appInviteUrl, inviteCodeFrom } from './PartnerInvite';

jest.mock('../../context/LanguageContext', () => ({ useLanguage: () => ({ language: 'english' }) }));
jest.mock('../../components/brand/AuthShell', () => ({ AuthShell: () => null }));
jest.mock('../../components/brand/StoreBadges', () => () => null);

test('reads the code from the fragment or the query, any case', () => {
  expect(inviteCodeFrom('#c=dana')).toBe('DANA');
  expect(inviteCodeFrom('#c=HOME4SPORT&s=qr-wall')).toBe('HOME4SPORT');
  expect(inviteCodeFrom('#s=qr&c=elads-gym')).toBe('ELADS-GYM');
  expect(inviteCodeFrom('', '?c=dana')).toBe('DANA');
});

test('old #d= links and bad codes are not partner codes', () => {
  for (const hash of ['#d=YWJj', '', '#c=', '#c=ab', '#c=<script>', `#c=${'A'.repeat(30)}`, undefined, null]) {
    expect(inviteCodeFrom(hash)).toBeNull();
  }
});

test('the app link keeps the code and a clean label', () => {
  expect(appInviteUrl('#c=dana&s=qr-wall')).toBe('betterchoicemobile://signup#c=DANA&s=qr-wall');
  expect(appInviteUrl('#c=dana')).toBe('betterchoicemobile://signup#c=DANA');
  expect(appInviteUrl('#c=dana&s=<b>X</b>')).toBe('betterchoicemobile://signup#c=DANA&s=bxb');
  expect(appInviteUrl('', '?c=dana&s=flyer')).toBe('betterchoicemobile://signup#c=DANA&s=flyer');
  expect(appInviteUrl('#d=abc')).toBeNull();
});
