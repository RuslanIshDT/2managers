// Живое письмо сотрудника сверх обычного разбора: материал встречи уходит агенту протокола,
// цифра показателя за неделю обновляет KPI, приглашение встаёт в календарь «Стенд».
// Имена, показатели и даты берутся из письма и данных руководителя, в коде их нет.
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { kpis, meetings } from '../db/schema.ts';
import { callJson, withLlmScope } from '../llm.ts';
import { sendMessage } from '../telegram.ts';
import { calendarConfig, deleteByUid, ensureStandCalendar, eventHrefs, listStandMeetings, putEvent, readEventAt, writeEventAt } from '../yandex/calendar.ts';
import { eventFile, meetingStart, readMeetings, standEvent } from './materials.ts';
import { dateWords, shiftDay } from './scene.ts';

export interface LetterSort {
  material: boolean;
  meeting: { title: string; date: string; time: string };
  kpi: { id: string; fact: number | null };
  move: { title: string; fromDate: string; fromTime: string; toDate: string; toTime: string } | null;
}

const sortSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['вид', 'встреча', 'показатель', 'перенос'],
  properties: {
    вид: { type: 'string', enum: ['обычное', 'материал_встречи'] },
    встреча: {
      type: 'object',
      additionalProperties: false,
      required: ['название', 'дата', 'время'],
      properties: { название: { type: 'string' }, дата: { type: 'string' }, время: { type: 'string' } },
    },
    показатель: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'факт'],
      properties: { id: { type: 'string' }, факт: { type: ['number', 'null'] } },
    },
    перенос: {
      type: 'object',
      additionalProperties: false,
      required: ['есть', 'название', 'было_дата', 'было_время', 'стало_дата', 'стало_время'],
      properties: {
        есть: { type: 'boolean' },
        название: { type: 'string' },
        было_дата: { type: 'string' },
        было_время: { type: 'string' },
        стало_дата: { type: 'string' },
        стало_время: { type: 'string' },
      },
    },
  },
} as const;

// Один короткий вопрос к модели о письме сотрудника: это протокол или расшифровка встречи? Называет ли он факт своего показателя за эту неделю?
export async function sortLetter(
  leaderId: string,
  letterId: string,
  letter: { fromName: string; subject: string; body: string },
  own: { kpiId: string; name: string; unit: string }[],
  today: string,
): Promise<LetterSort> {
  const ids = [...new Set(own.map((row) => row.kpiId))];
  const list = ids.map((id) => {
    const row = own.find((item) => item.kpiId === id)!;
    return `${id} — ${row.name}, ${row.unit}`;
  });
  const result = await withLlmScope(
    { agent: 'k2', leaderId, operationId: `k2-sort:${letterId}`, title: `Вид письма: ${letter.subject}`.slice(0, 180) },
    () =>
      callJson<{
        вид: string;
        встреча: { название: string; дата: string; время: string };
        показатель: { id: string; факт: number | null };
        перенос: { есть: boolean; название: string; было_дата: string; было_время: string; стало_дата: string; стало_время: string };
      }>({
        purpose: `k2-sort:${letterId}`,
        system: [
          'Ты смотришь письмо сотрудника руководителю.',
          'вид: «материал_встречи», если письмо целиком — протокол, итоги или расшифровка прошедшей встречи (кто был, что решили, кто что делает). Иначе «обычное». Просьба, статус или вопрос со ссылкой на встречу — «обычное».',
          'встреча: для материала — название встречи коротко, дата ГГГГ-ММ-ДД и время ЧЧ:ММ, когда она прошла; «сегодня» — это день, указанный ниже. Чего нет — пустая строка. Для обычного письма — пустые строки.',
          'перенос: есть — true, если сотрудник просит перенести существующую встречу на другое время. название — как он её называет; было_дата и стало_дата ГГГГ-ММ-ДД, было_время и стало_время ЧЧ:ММ; день недели и «завтра» считай от дня, указанного ниже; если новая дата не названа — та же, что была. Нет переноса — false и пустые строки.',
          'показатель: если сотрудник прямо называет фактическое значение своего показателя из списка за текущую неделю — id из списка и число. Иначе id «нет» и факт null. Не выводи число из намёков.',
        ].join(' '),
        user: [
          `Сегодня: ${today}.`,
          `Показатели отправителя: ${list.length ? list.join('; ') : 'нет'}.`,
          `От: ${letter.fromName}`,
          `Тема: ${letter.subject}`,
          '',
          letter.body.slice(0, 12_000),
        ].join('\n'),
        schemaName: 'letter_sort',
        schema: sortSchema,
      }),
  );
  const data = result.data;
  const kpiId = ids.includes(data?.показатель?.id) ? data.показатель.id : '';
  const fact = typeof data?.показатель?.факт === 'number' && Number.isFinite(data.показатель.факт) ? data.показатель.факт : null;
  return {
    material: data?.вид === 'материал_встречи',
    meeting: {
      title: (data?.встреча?.название ?? '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80),
      date: /^\d{4}-\d{2}-\d{2}$/.test(data?.встреча?.дата ?? '') ? data.встреча.дата : '',
      time: /^\d{2}:\d{2}$/.test(data?.встреча?.время ?? '') ? data.встреча.время : '',
    },
    kpi: { id: kpiId, fact: kpiId ? fact : null },
    move: moveOf(data?.перенос),
  };
}

function moveOf(raw: { есть: boolean; название: string; было_дата: string; было_время: string; стало_дата: string; стало_время: string } | undefined): LetterSort['move'] {
  if (!raw?.есть) return null;
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const hour = /^\d{2}:\d{2}$/;
  if (!day.test(raw.было_дата) || !hour.test(raw.было_время) || !hour.test(raw.стало_время)) return null;
  return { title: raw.название.trim(), fromDate: raw.было_дата, fromTime: raw.было_время, toDate: day.test(raw.стало_дата) ? raw.стало_дата : raw.было_дата, toTime: raw.стало_время };
}

function localStamp(day: string, time: string): string {
  return `${day.replace(/-/g, '')}T${time.replace(':', '')}00`;
}

// Перенос встречи по просьбе сотрудника: встреча ищется в календаре «Стенд» по дню и времени, новое время не должно пересекаться с другими.
// Получилось — меняется только время события и строка встречи в базе. Нет — причина, и письмо уходит руководителю.
export async function moveMeeting(db: Db, leaderId: string, move: NonNullable<LetterSort['move']>): Promise<{ ok: boolean; text: string }> {
  if (!calendarConfig()) return { ok: false, text: 'календарь не подключён' };
  const href = await ensureStandCalendar();
  const all = await listStandMeetings(href);
  const was = `${move.fromDate}T${move.fromTime}`;
  const words = move.title.toLowerCase().split(/[^a-zа-яё0-9]+/i).filter((word) => word.length > 3);
  const same = all.filter((row) => row.startsAt === was);
  const found = same.find((row) => words.some((word) => row.summary.toLowerCase().includes(word))) ?? (same.length === 1 ? same[0] : undefined);
  if (!found) return { ok: false, text: `встречи ${move.title ? `«${move.title}» ` : ''}${dateWords(move.fromDate)} в ${move.fromTime} в календаре нет` };
  const start = meetingStart(`${move.toDate}T${move.toTime}`).getTime();
  const end = start + found.minutes * 60_000;
  const clash = all
    .filter((row) => row.uid !== found.uid)
    .filter((row) => {
      const s = meetingStart(row.startsAt).getTime();
      return s < end && s + row.minutes * 60_000 > start;
    })
    .map((row) => `${row.summary} (${row.startsAt.slice(11, 16)})`);
  if (clash.length) return { ok: false, text: `в ${move.toTime} ${dateWords(move.toDate)} занято: ${clash.join('; ')}` };
  const hrefs = await eventHrefs(href);
  const at = hrefs.get(found.uid);
  if (!at) return { ok: false, text: 'встреча в календаре не найдена по номеру' };
  const endTime = new Date(end + 3 * 3_600_000).toISOString();
  // Время меняется только внутри VEVENT: в блоке часового пояса тоже есть DTSTART.
  const raw = await readEventAt(at);
  const cut = raw.search(/BEGIN:VEVENT/i);
  if (cut < 0) return { ok: false, text: 'встреча в календаре без времени' };
  const ics =
    raw.slice(0, cut) +
    raw
      .slice(cut)
      .replace(/^DTSTART[^:\r\n]*:.*$/m, `DTSTART;TZID=Europe/Moscow:${localStamp(move.toDate, move.toTime)}`)
      .replace(/^DTEND[^:\r\n]*:.*$/m, `DTEND;TZID=Europe/Moscow:${localStamp(endTime.slice(0, 10), endTime.slice(11, 16))}`);
  await writeEventAt(at, ics);
  const prefix = `${leaderId}:`;
  if (found.uid.startsWith(prefix)) {
    await db
      .update(meetings)
      .set({ startsAt: `${move.toDate}T${move.toTime}`, endsAt: `${endTime.slice(0, 10)}T${endTime.slice(11, 16)}` })
      .where(and(eq(meetings.leaderId, leaderId), eq(meetings.uid, found.uid.slice(prefix.length))));
  }
  return { ok: true, text: `«${found.summary}» перенесена: ${dateWords(move.fromDate)} ${move.fromTime} → ${dateWords(move.toDate)} ${move.toTime}` };
}

// Имя источника протокола из письма — в том же виде, что у файла расшифровки: по нему протокол находит встречу и тему.
export function materialSource(meeting: LetterSort['meeting'], fallbackTitle: string, today: string, received: string): string {
  const title = meeting.title || fallbackTitle.replace(/^(re|fwd?|отв|пересл)\s*:\s*/i, '').replace(/[\\/:*?"<>|]/g, ' ').trim().slice(0, 80) || 'Встреча';
  const date = meeting.date || today;
  const time = meeting.time || (/(\d{2}):(\d{2})/.exec(received.slice(11)) ? received.slice(11, 16) : '10:00');
  return `${date}T${time.replace(':', '-')} ${title}-transcript.txt`;
}

// Понедельник недели дня сцены.
export function weekStart(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return shiftDay(day, -((weekday + 6) % 7));
}

// Факт показателя за неделю сцены из письма: план — тот же, что в последней неделе этого показателя.
export async function applyKpiFact(db: Db, leaderId: string, personId: string, kpiId: string, fact: number, today: string): Promise<string> {
  const rows = (await db.select().from(kpis).where(and(eq(kpis.leaderId, leaderId), eq(kpis.personId, personId), eq(kpis.kpiId, kpiId)))).filter((row) =>
    /^\d{4}-\d{2}-\d{2}$/.test(row.week),
  );
  const last = [...rows].sort((a, b) => a.week.localeCompare(b.week)).at(-1);
  if (!last) return '';
  const week = weekStart(today);
  await db
    .insert(kpis)
    .values({ leaderId, personId, kpiId, name: last.name, unit: last.unit, better: last.better, week, plan: last.plan, fact: String(fact) })
    .onConflictDoUpdate({ target: [kpis.leaderId, kpis.personId, kpis.kpiId, kpis.week], set: { fact: String(fact) } });
  return `${last.name}: неделя с ${dateWords(week)} — ${fact} при плане ${last.plan} ${last.unit}`;
}

// Приглашение: встреча встаёт в календарь «Стенд», руководителю — сообщение в Telegram с пересечениями.
export async function placeInvite(
  leaderId: string,
  invite: string,
  from: { name: string; email: string },
  chatId: string,
): Promise<{ summary: string; note: string }> {
  const [event] = readMeetings(invite);
  if (!event) return { summary: 'Приглашение без даты и времени', note: '' };
  const method = /^METHOD:(.+)$/im.exec(invite)?.[1]?.trim().toUpperCase() ?? 'REQUEST';
  // Ответ участника — не приглашение. Отмена убирает встречу из календаря.
  if (method === 'REPLY') return { summary: `Ответ на приглашение «${event.summary}»`, note: '' };
  if (method === 'CANCEL') {
    let removed = false;
    if (calendarConfig()) {
      const href = await ensureStandCalendar();
      removed = await deleteByUid(await eventHrefs(href), `${leaderId}:invite:${event.uid || `${event.startsAt}-${event.summary}`}`);
    }
    const summary = `Встреча «${event.summary}» отменена${removed ? ', убрана из календаря' : ''}.`;
    if (chatId && removed) await sendMessage(`🗑 ${from.name}: ${summary}`.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'), chatId).catch(() => undefined);
    return { summary, note: '' };
  }
  const organizer = /^ORGANIZER[^:\r\n]*:(?:mailto:)?(.+)$/im.exec(invite.replace(/\r?\n[ \t]/g, ''))?.[1]?.trim() ?? '';
  const when = `${dateWords(event.startsAt.slice(0, 10))}, ${event.startsAt.slice(11, 16)}, ${event.minutes} мин`;
  let clash: string[] = [];
  let placed = false;
  if (calendarConfig()) {
    const href = await ensureStandCalendar();
    const start = meetingStart(event.startsAt).getTime();
    const end = start + event.minutes * 60_000;
    const uid = `${leaderId}:invite:${event.uid || `${event.startsAt}-${event.summary}`}`;
    clash = (await listStandMeetings(href))
      .filter((row) => row.uid !== uid)
      .filter((row) => {
        const s = meetingStart(row.startsAt).getTime();
        return s < end && s + row.minutes * 60_000 > start;
      })
      .map((row) => `${row.summary} (${row.startsAt.slice(11, 16)})`);
    await putEvent(
      href,
      eventFile(uid),
      standEvent({
        uid,
        start: meetingStart(event.startsAt),
        minutes: event.minutes,
        summary: event.summary,
        description: `Приглашение от ${from.name} <${from.email || organizer}>. Поставил ИИ-помощник.${clash.length ? ` Пересекается: ${clash.join('; ')}.` : ''}`,
      }),
    );
    placed = true;
  }
  const summary = `Приглашение «${event.summary}», ${when}. ${placed ? 'Встреча в календаре' : 'Календарь не подключён, встреча не поставлена'}${clash.length ? `, пересекается: ${clash.join('; ')}` : ', пересечений нет'}.`;
  if (chatId) {
    await sendMessage(
      [`📅 ${from.name} приглашает: «${event.summary}»`, when, placed ? 'Поставил в календарь.' : 'Календарь не подключён.', clash.length ? `⚠️ Пересекается: ${clash.join('; ')}. Решите, что важнее.` : 'Пересечений нет.'].join('\n').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
      chatId,
    ).catch((err: unknown) => console.error('Telegram: приглашение', err instanceof Error ? err.message : err));
  }
  return { summary, note: clash.length ? 'пересечение' : '' };
}
