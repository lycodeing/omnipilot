// 基础工具（本地、不依赖设备）：get_time / random / uuid / calc
// 只做纯本地信息读取与计算，不触碰 ctx.device；模型在日期控件、随机数据、唯一 ID、
// 算术核对时使用。非法入参一律返回 { ok:false, error }，不抛异常给模型。

import crypto from 'node:crypto';
import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { textResult } from './perception.js';

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const DAYS_PER_WEEK = 7;
const MAX_TIMEZONE_OFFSET_MINUTES = 14 * 60;
const MAX_UUID_COUNT = 50;
const SHORT_ID_BYTES = 6;
const MAX_RANDOM_STRING_LENGTH = 4096;
const MAX_CALC_PRECISION = 10;
const CALC_SIGNIFICANT_DIGITS = 12;
const DEFAULT_RANDOM_INT_MIN = 0;
const DEFAULT_RANDOM_INT_MAX = 100;
const DEFAULT_RANDOM_STRING_LENGTH = 8;
const DEFAULT_RANDOM_CHARSET = 'alnum';
const FLOAT_DECIMAL_PLACES = 6;

const WEEKDAY_CN = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const WEEKDAY_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const FIXED_OFFSET_RE = /^(?:(?:UTC|GMT)\s*)?([+-])(\d{1,2})(?::?(\d{2}))?$/i;
const TIME_OFFSET_RE = /^([+-]?)(\d+)([mhdwMy])$/;
const NUMBER_TOKEN_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/;

const CHARSETS = {
  alnum: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
  alpha: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',
  lower: 'abcdefghijklmnopqrstuvwxyz',
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  digits: '0123456789',
  hex: '0123456789abcdef',
};

export class BasicToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BasicToolError';
  }
}

const pad2 = (n) => String(n).padStart(2, '0');

// —— 时间 / 时区 ——

const formatterCache = new Map();

function partsFormatter(timeZone) {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function formatOffsetMinutes(minutes) {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/**
 * 解析时区参数：缺省本机时区；支持 IANA 名与固定偏移（UTC+8 / +08:00 / Z）。
 * @returns {{kind:'iana', timeZone:string}|{kind:'fixed', offsetMinutes:number}}
 */
export function parseTimezone(input) {
  const raw = String(input ?? '').trim();
  if (!raw) {
    const host = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    return { kind: 'iana', timeZone: host };
  }
  if (raw.toUpperCase() === 'Z') return { kind: 'fixed', offsetMinutes: 0 };
  const fixed = FIXED_OFFSET_RE.exec(raw);
  if (fixed) {
    const sign = fixed[1] === '-' ? -1 : 1;
    const hours = Number(fixed[2]);
    const minutes = Number(fixed[3] ?? 0);
    if (minutes > 59 || hours > 14 || (hours === 14 && minutes > 0)) {
      throw new BasicToolError(`无效时区 "${input}"：固定偏移范围应在 UTC-14:00 ~ UTC+14:00 之间`);
    }
    const offsetMinutes = sign * (hours * 60 + minutes);
    if (Math.abs(offsetMinutes) > MAX_TIMEZONE_OFFSET_MINUTES) {
      throw new BasicToolError(`无效时区 "${input}"：固定偏移范围应在 UTC-14:00 ~ UTC+14:00 之间`);
    }
    return { kind: 'fixed', offsetMinutes };
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: raw });
    return { kind: 'iana', timeZone: raw };
  } catch {
    throw new BasicToolError(`无效时区 "${input}"：请使用 IANA 时区名（如 Asia/Shanghai）或固定偏移（UTC+8 / +08:00）`);
  }
}

function zonedPartsAt(tz, instant) {
  if (tz.kind === 'fixed') {
    const d = new Date(instant + tz.offsetMinutes * MS_PER_MINUTE);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
    };
  }
  const parts = {};
  for (const { type, value } of partsFormatter(tz.timeZone).formatToParts(new Date(instant))) {
    if (type !== 'literal') parts[type] = Number(value);
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

function offsetMinutesAt(tz, instant) {
  if (tz.kind === 'fixed') return tz.offsetMinutes;
  const p = zonedPartsAt(tz, instant);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const flooredInstant = Math.floor(instant / 1000) * 1000;
  return Math.round((asUtc - flooredInstant) / MS_PER_MINUTE);
}

// 时区墙钟字段 → 时间戳：先按 UTC 猜测，再用两次偏移修正（覆盖夏令时切换）
function wallTimeToInstant(fields, tz) {
  const utcGuess = Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second);
  if (tz.kind === 'fixed') return utcGuess - tz.offsetMinutes * MS_PER_MINUTE;
  const firstOffset = offsetMinutesAt(tz, utcGuess);
  let candidate = utcGuess - firstOffset * MS_PER_MINUTE;
  const refinedOffset = offsetMinutesAt(tz, candidate);
  if (refinedOffset !== firstOffset) candidate = utcGuess - refinedOffset * MS_PER_MINUTE;
  return candidate;
}

/**
 * 解析相对偏移：-1d / +2h / -30m / +1w / -1M / +1y（单位 m=分 h=时 d=天 w=周 M=月 y=年）。
 * @returns {{amount:number, unit:string}|null} 空值返回 null
 */
export function parseTimeOffset(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  const matched = TIME_OFFSET_RE.exec(raw);
  if (!matched) {
    throw new BasicToolError(`无效 offset "${input}"：格式应为 -1d / +2h / -30m / +1w / -1M / +1y（单位 m=分 h=时 d=天 w=周 M=月 y=年）`);
  }
  const sign = matched[1] === '-' ? -1 : 1;
  return { amount: sign * Number(matched[2]), unit: matched[3] };
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// 按墙钟字段做日历加减：月/年对月末夹取（1月31日 +1M → 2月28/29日），
// 其余单位按 UTC 毫秒平移（跨夏令时仍保持墙钟时间）。
function addOffsetToFields(fields, { amount, unit }) {
  if (unit === 'M' || unit === 'y') {
    const months = amount * (unit === 'y' ? 12 : 1);
    const totalMonths = fields.year * 12 + (fields.month - 1) + months;
    const year = Math.floor(totalMonths / 12);
    const month = ((totalMonths % 12) + 12) % 12 + 1;
    return { ...fields, year, month, day: Math.min(fields.day, daysInMonth(year, month)) };
  }
  const unitMs = {
    m: MS_PER_MINUTE,
    h: MS_PER_HOUR,
    d: MS_PER_DAY,
    w: MS_PER_DAY * DAYS_PER_WEEK,
  }[unit];
  const base = Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second);
  const shifted = new Date(base + amount * unitMs);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
  };
}

function isoWeekOfYear(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  const dayNumber = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNumber);
  const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1);
  return Math.ceil(((date.getTime() - yearStart) / MS_PER_DAY + 1) / 7);
}

/**
 * 计算指定时区、可带相对偏移的当前时间信息（纯函数，now 可注入便于测试）。
 * @param {{timezone?:string, offset?:string, now?:number}} options
 * @returns {object} 成功返回完整时间字段；参数非法返回 { ok:false, error }
 */
export function computeTime({ timezone, offset, now = Date.now() } = {}) {
  try {
    const tz = parseTimezone(timezone);
    const parsedOffset = parseTimeOffset(offset);
    const baseInstant = Math.trunc(Number(now));
    if (!Number.isFinite(baseInstant)) throw new BasicToolError('now 必须为有限时间戳');
    const baseMs = ((baseInstant % 1000) + 1000) % 1000;
    const baseFields = zonedPartsAt(tz, baseInstant);
    const fields = parsedOffset ? addOffsetToFields(baseFields, parsedOffset) : baseFields;
    const instant = parsedOffset ? wallTimeToInstant(fields, tz) + baseMs : baseInstant;
    const utcOffsetMinutes = offsetMinutesAt(tz, instant);
    const utcOffset = formatOffsetMinutes(utcOffsetMinutes);
    const timezoneLabel = tz.kind === 'iana' ? tz.timeZone : `UTC${utcOffset}`;
    const date = `${fields.year}-${pad2(fields.month)}-${pad2(fields.day)}`;
    const time = `${pad2(fields.hour)}:${pad2(fields.minute)}:${pad2(fields.second)}`;
    const ms = ((instant % 1000) + 1000) % 1000;
    const weekdayIndex = new Date(Date.UTC(fields.year, fields.month - 1, fields.day)).getUTCDay();
    return {
      ok: true,
      timezone: timezoneLabel,
      utcOffset,
      timestamp: instant,
      iso: `${date}T${time}.${String(ms).padStart(3, '0')}${utcOffset}`,
      utc: new Date(instant).toISOString(),
      date,
      time,
      datetime: `${date} ${time}`,
      year: fields.year,
      month: fields.month,
      day: fields.day,
      hour: fields.hour,
      minute: fields.minute,
      second: fields.second,
      weekday: weekdayIndex === 0 ? 7 : weekdayIndex,
      weekdayCn: WEEKDAY_CN[weekdayIndex],
      weekdayEn: WEEKDAY_EN[weekdayIndex],
      dayOfYear: Math.round((Date.UTC(fields.year, fields.month - 1, fields.day) - Date.UTC(fields.year, 0, 1)) / MS_PER_DAY) + 1,
      weekOfYear: isoWeekOfYear(fields.year, fields.month, fields.day),
      isWeekend: weekdayIndex === 0 || weekdayIndex === 6,
      formats: {
        dateSlash: `${fields.year}/${pad2(fields.month)}/${pad2(fields.day)}`,
        dateCompact: `${fields.year}${pad2(fields.month)}${pad2(fields.day)}`,
        dateCn: `${fields.year}年${fields.month}月${fields.day}日`,
        monthDay: `${pad2(fields.month)}-${pad2(fields.day)}`,
        monthDayCn: `${fields.month}月${fields.day}日`,
        timeShort: `${pad2(fields.hour)}:${pad2(fields.minute)}`,
      },
    };
  } catch (e) {
    if (e instanceof BasicToolError) return { ok: false, error: e.message };
    throw e;
  }
}

// —— 随机 ——

function hashSeed(seed) {
  const text = String(seed);
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

// mulberry32：给定 seed 时结果可复现（测试数据/失败复现）
function mulberry32(seedNumber) {
  let state = seedNumber | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function resolveCharset(charset) {
  const raw = String(charset ?? DEFAULT_RANDOM_CHARSET);
  return CHARSETS[raw] ?? raw;
}

/**
 * 生成随机值（纯函数）。
 * @param {object} params 见 random 工具参数
 * @returns {object} 成功 { ok:true, kind, value, ... }；失败 { ok:false, error }
 */
export function computeRandom(params = {}) {
  try {
    const kind = params.kind ?? 'int';
    const rng = params.seed != null ? mulberry32(hashSeed(params.seed)) : Math.random;
    const seedEcho = params.seed != null ? { seed: params.seed } : {};
    if (kind === 'int') {
      const min = params.min ?? DEFAULT_RANDOM_INT_MIN;
      const max = params.max ?? DEFAULT_RANDOM_INT_MAX;
      if (!Number.isFinite(min) || !Number.isFinite(max)) throw new BasicToolError('min/max 必须为有限数值');
      const low = Math.ceil(min);
      const high = Math.floor(max);
      if (low > high) throw new BasicToolError(`无效区间：min(${min}) 应不大于 max(${max})`);
      return { ok: true, kind, value: Math.floor(rng() * (high - low + 1)) + low, ...seedEcho };
    }
    if (kind === 'float') {
      const min = params.min ?? 0;
      const max = params.max ?? 1;
      if (!Number.isFinite(min) || !Number.isFinite(max)) throw new BasicToolError('min/max 必须为有限数值');
      if (min >= max) throw new BasicToolError(`无效区间：min(${min}) 应小于 max(${max})`);
      const raw = min + rng() * (max - min);
      return { ok: true, kind, value: Number(raw.toFixed(FLOAT_DECIMAL_PLACES)), ...seedEcho };
    }
    if (kind === 'string') {
      const length = params.length ?? DEFAULT_RANDOM_STRING_LENGTH;
      if (!Number.isInteger(length) || length < 1 || length > MAX_RANDOM_STRING_LENGTH) {
        throw new BasicToolError(`length 需为 1..${MAX_RANDOM_STRING_LENGTH} 的整数`);
      }
      const chars = resolveCharset(params.charset);
      if (!chars) throw new BasicToolError('charset 不能为空');
      let value = '';
      for (let i = 0; i < length; i++) value += chars[Math.floor(rng() * chars.length)];
      return { ok: true, kind, value, ...seedEcho };
    }
    if (kind === 'pick') {
      const items = params.items;
      if (!Array.isArray(items) || items.length === 0) throw new BasicToolError('pick 需要非空 items 数组');
      return { ok: true, kind, value: items[Math.floor(rng() * items.length)], ...seedEcho };
    }
    if (kind === 'bool') {
      return { ok: true, kind, value: rng() < 0.5, ...seedEcho };
    }
    throw new BasicToolError(`未知 kind "${kind}"，可选 int/float/string/pick/bool`);
  } catch (e) {
    if (e instanceof BasicToolError) return { ok: false, error: e.message };
    throw e;
  }
}

// —— 计算 ——

/**
 * 安全算术表达式求值（递归下降，不用 eval/new Function）：
 * 支持 + - * / % ( ) 与一元正负号。
 * @param {string} expression 表达式
 * @returns {number} 计算结果
 */
export function evaluateExpression(expression) {
  const source = String(expression ?? '');
  if (!source.trim()) throw new BasicToolError('表达式不能为空');
  let pos = 0;
  const len = source.length;
  const skipSpace = () => { while (pos < len && /\s/.test(source[pos])) pos += 1; };
  const peek = () => { skipSpace(); return source[pos]; };

  function parseNumber() {
    skipSpace();
    const matched = NUMBER_TOKEN_RE.exec(source.slice(pos));
    if (!matched) throw new BasicToolError(`表达式第 ${pos + 1} 个字符处需要数字`);
    pos += matched[0].length;
    return Number(matched[0]);
  }

  function parsePrimary() {
    if (peek() === '(') {
      pos += 1;
      const value = parseExpression();
      if (peek() !== ')') throw new BasicToolError(`表达式第 ${pos + 1} 个字符处缺少右括号`);
      pos += 1;
      return value;
    }
    return parseNumber();
  }

  function parseUnary() {
    const ch = peek();
    if (ch === '+') { pos += 1; return parseUnary(); }
    if (ch === '-') { pos += 1; return -parseUnary(); }
    return parsePrimary();
  }

  function parseTerm() {
    let value = parseUnary();
    for (;;) {
      const ch = peek();
      if (ch !== '*' && ch !== '/' && ch !== '%') break;
      pos += 1;
      const right = parseUnary();
      if (ch === '*') {
        value *= right;
      } else {
        if (right === 0) throw new BasicToolError('除数不能为 0');
        value = ch === '/' ? value / right : value % right;
      }
    }
    return value;
  }

  function parseExpression() {
    let value = parseTerm();
    for (;;) {
      const ch = peek();
      if (ch !== '+' && ch !== '-') break;
      pos += 1;
      const right = parseTerm();
      value = ch === '+' ? value + right : value - right;
    }
    return value;
  }

  const value = parseExpression();
  skipSpace();
  if (pos < len) throw new BasicToolError(`表达式第 ${pos + 1} 个字符无法解析："${source[pos]}"`);
  if (!Number.isFinite(value)) throw new BasicToolError('计算结果不是有限数值');
  return value;
}

// 指定小数位四舍五入：用十进制指数串规避 1.005*100 的二进制误差
function roundToPrecision(value, precision) {
  const abs = Math.abs(value);
  const factor = 10 ** precision;
  const shifted = Number(`${abs}e${precision}`);
  const rounded = Number.isFinite(shifted) ? Math.round(shifted) / factor : Math.round(abs * factor) / factor;
  const signed = value < 0 ? -rounded : rounded;
  return signed === 0 ? 0 : signed;
}

function finalizeCalcValue(value, precision) {
  if (precision != null) return roundToPrecision(value, precision);
  // 缺省消除浮点尾差（0.1+0.2 → 0.3）；整数保持原值避免大整数丢精度
  return Number.isInteger(value) ? value : Number(value.toPrecision(CALC_SIGNIFICANT_DIGITS));
}

export function buildBasicTools(_ctx) {
  const getTime = defineTool({
    name: 'get_time',
    label: 'get_time',
    description: '读取当前时间与时区（年月日时分秒、星期、周数、常用日期格式）。支持指定时区与相对偏移（昨天 -1d、明天 +1d、下月 +1M）；涉及日期/时间/时区时先用它，不要猜。',
    parameters: Type.Object({
      timezone: Type.Optional(Type.String({ description: 'IANA 时区名（Asia/Shanghai）或固定偏移（UTC+8 / +08:00）；缺省本机时区' })),
      offset: Type.Optional(Type.String({ description: '相对当前时间的偏移：-1d / +2h / -30m / +1w / -1M / +1y（m=分 h=时 d=天 w=周 M=月 y=年）' })),
    }),
    execute: async (_id, params = {}) => textResult(computeTime({ timezone: params.timezone, offset: params.offset })),
  });

  const random = defineTool({
    name: 'random',
    label: 'random',
    description: '生成随机值：int（整数区间）/ float（小数区间）/ string（指定长度与字符集）/ pick（从数组抽取）/ bool。可传 seed 让结果可复现。',
    parameters: Type.Object({
      kind: Type.Optional(Type.String({ description: 'int|float|string|pick|bool，缺省 int' })),
      min: Type.Optional(Type.Number({ description: 'int/float 最小值（int 缺省 0，float 缺省 0）' })),
      max: Type.Optional(Type.Number({ description: 'int/float 最大值（int 缺省 100，float 缺省 1）' })),
      length: Type.Optional(Type.Number({ description: 'string 长度，缺省 8' })),
      charset: Type.Optional(Type.String({ description: 'string 字符集：alnum|alpha|lower|upper|digits|hex 或自定义字符，缺省 alnum' })),
      items: Type.Optional(Type.Array(Type.String(), { description: 'pick 候选数组' })),
      seed: Type.Optional(Type.Union([Type.String(), Type.Number()], { description: '随机种子，提供则结果可复现' })),
    }),
    execute: async (_id, params = {}) => textResult(computeRandom(params)),
  });

  const uuid = defineTool({
    name: 'uuid',
    label: 'uuid',
    description: '生成唯一 ID：UUID v4（缺省）或 12 位短 ID，可批量生成（count 1..50）。',
    parameters: Type.Object({
      count: Type.Optional(Type.Number({ description: '生成个数，1..50，缺省 1' })),
      style: Type.Optional(Type.String({ description: 'uuid（标准 UUID v4，缺省）| short（12 位短 ID）' })),
    }),
    execute: async (_id, params = {}) => {
      const count = params.count ?? 1;
      if (!Number.isInteger(count) || count < 1 || count > MAX_UUID_COUNT) {
        return textResult({ ok: false, error: `count 需为 1..${MAX_UUID_COUNT} 的整数` });
      }
      const style = params.style ?? 'uuid';
      if (style !== 'uuid' && style !== 'short') {
        return textResult({ ok: false, error: `未知 style "${style}"，可选 uuid/short` });
      }
      const values = Array.from({ length: count }, () => (style === 'uuid'
        ? crypto.randomUUID()
        : crypto.randomBytes(SHORT_ID_BYTES).toString('hex')));
      return textResult({
        ok: true,
        count,
        style,
        values,
        ...(count === 1 ? { value: values[0] } : {}),
      });
    },
  });

  const calc = defineTool({
    name: 'calc',
    label: 'calc',
    description: '计算算术表达式：支持 + - * / % ( ) 与一元正负号；precision 指定小数位（0-10，四舍五入），缺省消除浮点误差（0.1+0.2=0.3）。',
    parameters: Type.Object({
      expression: Type.String({ description: '算术表达式，如 "(199+299)*0.85"' }),
      precision: Type.Optional(Type.Number({ description: '保留小数位（0-10，四舍五入）；缺省按 12 位有效数字消除浮点误差' })),
    }),
    execute: async (_id, params = {}) => {
      const precision = params.precision;
      if (precision != null && (!Number.isInteger(precision) || precision < 0 || precision > MAX_CALC_PRECISION)) {
        return textResult({ ok: false, error: `precision 需为 0..${MAX_CALC_PRECISION} 的整数` });
      }
      try {
        const value = evaluateExpression(params.expression);
        return textResult({ ok: true, expression: String(params.expression), value: finalizeCalcValue(value, precision) });
      } catch (e) {
        if (e instanceof BasicToolError) return textResult({ ok: false, error: e.message });
        throw e;
      }
    },
  });

  return [getTime, random, uuid, calc];
}
