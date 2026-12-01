import { describe, expect, it } from 'vitest';
import { parseMailboxSource } from '../src/mail.ts';
import { realRecipient } from '../src/agents/intake.ts';
import { materialSource, weekStart } from '../src/agents/live-letter.ts';
import { readMeetings } from '../src/agents/materials.ts';

const ics = ['BEGIN:VCALENDAR', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:abc-1', 'SUMMARY:Встреча с поставщиком', 'DTSTART;TZID=Europe/Moscow:20261215T150000', 'DTEND;TZID=Europe/Moscow:20261215T160000', 'ORGANIZER;CN=Анна:mailto:anna@example.org', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');

describe('живое письмо', () => {
  it('приглашение достаётся из части text/calendar', () => {
    const source = [
      'From: Анна <anna@example.org>',
      'To: boss@example.org',
      'Subject: Приглашение',
      'Message-ID: <x1@example.org>',
      'Content-Type: multipart/mixed; boundary="b1"',
      '',
      '--b1',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Приглашаю на встречу',
      '--b1',
      'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
      'Content-Disposition: attachment; filename="invite.ics"',
      '',
      ics,
      '--b1--',
      '',
    ].join('\r\n');
    const letter = parseMailboxSource(source);
    expect(letter?.body).toBe('Приглашаю на встречу');
    expect(letter?.invite).toContain('BEGIN:VEVENT');
    const [event] = readMeetings(letter!.invite!);
    expect(event).toMatchObject({ summary: 'Встреча с поставщиком', startsAt: '2026-12-15T15:00', minutes: 60 });
  });
  it('обычное письмо без приглашения', () => {
    const letter = parseMailboxSource('From: a@b.ru\nSubject: Тема\n\nтекст');
    expect(letter?.invite).toBeUndefined();
  });
  it('по-настоящему — только адреса из списка', () => {
    expect(realRecipient('A@B.ru', 'x@y.ru, a@b.ru')).toBe(true);
    expect(realRecipient('c@b.ru', 'x@y.ru, a@b.ru')).toBe(false);
    expect(realRecipient('a@b.ru', '')).toBe(false);
  });
  it('неделя и имя источника протокола', () => {
    expect(weekStart('2026-12-11')).toBe('2026-12-07');
    expect(weekStart('2026-12-07')).toBe('2026-12-07');
    expect(materialSource({ title: 'Созвон с партнёром', date: '2026-12-10', time: '16:00' }, 'Итоги', '2026-12-11', '')).toBe('2026-12-10T16-00 Созвон с партнёром-transcript.txt');
    expect(materialSource({ title: '', date: '', time: '' }, 'Re: Итоги встречи', '2026-12-11', '2026-12-11 09:30')).toBe('2026-12-11T09-30 Итоги встречи-transcript.txt');
  });
});
