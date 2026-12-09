// Helpers for posts that run on a schedule (/digest, /wrapped).

import { UserFacingError } from "./discord.js";

/** "8am", "8:30 pm", "18:00" → { hour, minute }. */
export function parseTime(text) {
  const m = String(text ?? "").trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!m) throw new UserFacingError(`🤔 I couldn't read "${text}" as a time. Try "8am", "6:30pm" or "18:00".`);
  let hour = Number(m[1]);
  const minute = Number(m[2] ?? 0);
  if (m[3]) {
    if (hour < 1 || hour > 12) throw new UserFacingError(`🤔 "${text}" isn't a valid time.`);
    hour = (hour % 12) + (m[3] === "pm" ? 12 : 0);
  }
  if (hour > 23 || minute > 59) throw new UserFacingError(`🤔 "${text}" isn't a valid time.`);
  return { hour, minute };
}

/** Scheduled posts are checked every 5 minutes, so round down to a time a run will reach. */
export function parseScheduleTime(text) {
  const { hour, minute } = parseTime(text);
  return { hour, minute: minute - (minute % 5) };
}

export function formatTime({ hour, minute }) {
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${h}${minute ? `:${String(minute).padStart(2, "0")}` : ""}${hour < 12 ? "am" : "pm"}`;
}

export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** The date, weekday and time right now in a time zone. */
export function localNow(timeZone, now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "long",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    day: Number(parts.day),
    weekday: WEEKDAYS.indexOf(parts.weekday.toLowerCase()),
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

/**
 * How long after its time a post due late the previous day (or week, or month)
 * can still go out once the local date has changed. Runs post a capped number
 * of each kind, so posts due at 11:50 or 11:55pm can spill past midnight;
 * without this they'd be skipped until their next date. Longer gaps (an
 * outage) still wait for the next scheduled time, as before.
 */
export const OVERDUE_GRACE_MINUTES = 60;

/** "2026-11-15" moved by `days` calendar days. */
function shiftDate(date, days) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 86400000);

/**
 * The local date of the most recent time a post scheduled for `hour:minute`
 * (on `weekday`, or the 1st of the month when monthly) came up, at or before
 * now, and how many minutes ago that was.
 */
export function lastOccurrence(schedule, now) {
  const at = schedule.hour * 60 + schedule.minute;
  let date;
  if (schedule.frequency === "weekly") {
    const back = (now.weekday - schedule.weekday + 7) % 7 || (now.minutes >= at ? 0 : 7);
    date = shiftDate(now.date, -back);
  } else if (schedule.frequency === "monthly") {
    date = now.day > 1 || now.minutes >= at ? shiftDate(now.date, 1 - now.day) : `${shiftDate(now.date, -1).slice(0, 8)}01`;
  } else {
    date = now.minutes >= at ? now.date : shiftDate(now.date, -1);
  }
  return { date, minutesAgo: daysBetween(date, now.date) * 1440 + now.minutes - at };
}

/**
 * The local date a post is due for, or null if it isn't due. It's due once its
 * time has come today (on its day) and it hasn't been sent for that date, and
 * it stays due past midnight, up to OVERDUE_GRACE_MINUTES after its time, so a post that didn't
 * fit in the last runs of the day isn't dropped. Save this date as last_sent.
 */
export function dueDate(schedule, now) {
  const { date, minutesAgo } = lastOccurrence(schedule, now);
  if (schedule.last_sent && schedule.last_sent >= date) return null;
  if (date !== now.date && minutesAgo > OVERDUE_GRACE_MINUTES) return null;
  return date;
}

/**
 * Is a post scheduled for `hour:minute` (on `weekday`, or the 1st of the month
 * when monthly) due now, and not already sent for that date?
 */
export function isDue(schedule, now) {
  return dueDate(schedule, now) !== null;
}

/**
 * The rows that are due, as { row, date }, most overdue first, so a post left
 * over from just before midnight goes before ones that only just came due.
 * `toSchedule` fills in fields a table doesn't store (e.g. frequency).
 */
export function dueInOrder(rows, now, toSchedule = (row) => row) {
  return rows
    .map((row) => ({ row, date: dueDate(toSchedule(row), now), ago: lastOccurrence(toSchedule(row), now).minutesAgo }))
    .filter((d) => d.date)
    .sort((a, b) => b.ago - a.ago)
    .map(({ row, date }) => ({ row, date }));
}

/**
 * When setting up a schedule whose time already passed (today, or just before
 * midnight), mark that date as sent so it doesn't fire the moment it's created.
 */
export function initialLastSent(schedule, now) {
  return dueDate({ ...schedule, last_sent: null }, now);
}
