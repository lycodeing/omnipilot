export function stripCodeFence(value) {
  const source = String(value ?? '');
  const start = source.indexOf('```');
  if (start < 0) return source;
  let bodyStart = start + 3;
  if (source.slice(bodyStart, bodyStart + 4).toLowerCase() === 'json') bodyStart += 4;
  const end = source.indexOf('```', bodyStart);
  if (end < 0) return source;
  return source.slice(bodyStart, end).trim() || source;
}
