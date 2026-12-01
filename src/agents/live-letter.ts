// Живое письмо сотрудника сверх обычного разбора: материал встречи уходит агенту протокола,
// цифра показателя за неделю обновляет KPI, приглашение встаёт в календарь «Стенд».
// Имена, показатели и даты берутся из письма и данных руководителя, в коде их нет.
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { kpis } from '../db/schema.ts';
import { callJson, withLlmScope } from '../llm.ts';
import { sendMessage } from '../telegram.ts';
import { calendarConfig, deleteByUid, ensureStandCalendar, eventHrefs, listStandMeetings, putEvent } from '../yandex/calendar.ts';
import { eventFile, meetingStart, readMeetings, standEvent } from './materials.ts';
import { dateWords, shiftDay } from './scene.ts';

export interface LetterSort {
  material: boolean;
  meeting: { title: string; date: string; time: string };
  kpi: { id: string; fact: number | null };
}

const sortSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['вид', 'встреча', 'показатель'],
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
      callJson<{ вид: string; встреча: { название: string; дата: string; время: string }; показатель: { id: string; факт: number | null } }>({
        purpose: `k2-sort:${letterId}`,
        system: [
          'Ты смотришь письмо сотрудника руководителю.',
          'вид: «материал_встречи», если письмо целиком — протокол, итоги или расшифровка прошедшей встречи (кто был, что решили, кто что делает). Иначе «обычное». Просьба, статус или вопрос со ссылкой на встречу — «обычное».',
          'встреча: для материала — название встречи коротко, дата ГГГГ-ММ-ДД и время ЧЧ:ММ, когда она прошла; «сегодня» — это день, указанный ниже. Чего нет — пустая строка. Для обычного письма — пустые строки.',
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
  };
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
