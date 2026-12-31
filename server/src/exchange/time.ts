import { DateTime } from 'luxon';
import { unescapeFormula } from './csv.ts';

export type TimeResult =
  | { ok: true; value: Date | null }
  | { ok: false; message: string; raw: string };

/** 12/05/2026 这类写法里，日在前还是月在前。不指定时，分不清的报错 */
export type DateOrder = 'dmy' | 'mdy';

const inYearRange = (year: number) => year >= 2000 && year < 2100;

/**
 * 解析导入表格里的日期时间：
 * - Excel Date：先四舍五入到分钟，再按系统时区解释 UTC 分量，避免 00:15 变成 00:14
 * - 字符串：支持 ISO 带时区、YYYY-MM-DD HH:mm(:ss)、YYYY/M/D H:mm、YYYY年M月D日 HH:mm
 * - 25/05/2026 能判断日/月时接受；12/05/2026 有歧义则报错并提示改成 2026-05-12
 * - 2026-02-30 等不存在的日期直接报错
 */
export function parseImportTime(value: unknown, timezone: string, order?: DateOrder): TimeResult {
  if (value === null || value === undefined) return { ok: true, value: null };

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return { ok: false, raw: String(value), message: '日期不存在' };
    }
    const rounded = new Date(Math.round(value.getTime() / 60_000) * 60_000);
    const dt = DateTime.fromObject(
      {
        year: rounded.getUTCFullYear(),
        month: rounded.getUTCMonth() + 1,
        day: rounded.getUTCDate(),
        hour: rounded.getUTCHours(),
        minute: rounded.getUTCMinutes(),
        second: 0,
        millisecond: 0,
      },
      { zone: timezone },
    );
    if (!dt.isValid || !inYearRange(dt.year)) {
      return { ok: false, raw: value.toISOString(), message: '日期不在有效范围内' };
    }
    return { ok: true, value: dt.toJSDate() };
  }

  const raw = unescapeFormula(String(value).trim());
  if (!raw) return { ok: true, value: null };

  // 带显式时区的 ISO 时间
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const dt = DateTime.fromISO(raw, { zone: timezone });
    if (!dt.isValid) return { ok: false, raw, message: '日期不存在' };
    if (!inYearRange(dt.year)) return { ok: false, raw, message: '日期年份不在 2000–2099 范围内' };
    return { ok: true, value: dt.toJSDate() };
  }

  // YYYY-M-D、YYYY/M/D、YYYY.M.D、YYYY年M月D日，可选 H:mm(:ss)
  const ymd = /^(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})日?(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(raw);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    const hour = ymd[4] !== undefined ? Number(ymd[4]) : 0;
    const minute = ymd[5] !== undefined ? Number(ymd[5]) : 0;
    const second = ymd[6] !== undefined ? Number(ymd[6]) : 0;
    const dt = DateTime.fromObject({ year, month, day, hour, minute, second }, { zone: timezone });
    if (!dt.isValid || dt.year !== year || dt.month !== month || dt.day !== day) {
      return { ok: false, raw, message: '日期不存在' };
    }
    if (!inYearRange(dt.year)) return { ok: false, raw, message: '日期年份不在 2000–2099 范围内' };
    return { ok: true, value: dt.toJSDate() };
  }

  // A/B/YYYY 或 A-B-YYYY：区分日/月
  const dmy = /^(\d{1,2})([/-])(\d{1,2})\2(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(raw);
  if (dmy) {
    const a = Number(dmy[1]);
    const b = Number(dmy[3]);
    const year = Number(dmy[4]);
    const hour = dmy[5] !== undefined ? Number(dmy[5]) : 0;
    const minute = dmy[6] !== undefined ? Number(dmy[6]) : 0;
    const second = dmy[7] !== undefined ? Number(dmy[7]) : 0;
    let month: number;
    let day: number;
    if (order) {
      // 指定了顺序就严格按它读，读不出来说明顺序选错了
      [day, month] = order === 'dmy' ? [a, b] : [b, a];
      if (month > 12) return { ok: false, raw, message: `按“${order === 'dmy' ? '日在前' : '月在前'}”读不出来，请检查日期顺序` };
    } else if (a > 12 && b >= 1 && b <= 12) {
      day = a;
      month = b;
    } else if (b > 12 && a >= 1 && a <= 12) {
      month = a;
      day = b;
    } else if (a >= 1 && a <= 12 && b >= 1 && b <= 12 && a !== b) {
      const hint = `${year}-${String(b).padStart(2, '0')}-${String(a).padStart(2, '0')}`;
      return { ok: false, raw, message: `分不清日和月，请改成 ${hint} 的写法` };
    } else if (a >= 1 && a <= 12 && a === b) {
      month = a;
      day = b;
    } else {
      return { ok: false, raw, message: '日期不存在' };
    }
    const dt = DateTime.fromObject({ year, month, day, hour, minute, second }, { zone: timezone });
    if (!dt.isValid || dt.year !== year || dt.month !== month || dt.day !== day) {
      return { ok: false, raw, message: '日期不存在' };
    }
    if (!inYearRange(dt.year)) return { ok: false, raw, message: '日期年份不在 2000–2099 范围内' };
    return { ok: true, value: dt.toJSDate() };
  }

  return { ok: false, raw, message: '无法识别日期时间格式，请改成 YYYY-MM-DD HH:mm 的写法' };
}
