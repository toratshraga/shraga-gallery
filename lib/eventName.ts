// Event names become S3 folder names, so drop characters that break paths or links.
export function cleanEventName(v: unknown) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\\/?#%*:|"<>{}^~`[\]\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '').trim().slice(0, 100);
}
