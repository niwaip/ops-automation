const MIME_TYPE_LABEL_MAP: Record<string, string> = {
  'text/markdown': 'MD',
  'text/html': 'HTML',
  'text/plain': 'TXT',
  'text/csv': 'CSV',
  'application/pdf': 'PDF',
  'application/json': 'JSON',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'PPTX',
};

export function extractFileExtension(name: string): string {
  const trimmed = name.trim();
  const lastDotIdx = trimmed.lastIndexOf('.');
  if (lastDotIdx <= 0 || lastDotIdx >= trimmed.length - 1) {
    return '';
  }
  const ext = trimmed.slice(lastDotIdx + 1).trim();
  return /^[a-zA-Z0-9]{1,10}$/.test(ext) ? ext.toLowerCase() : '';
}

export function resolveFileTypeLabel(name: string, mimeType?: string | null): string {
  const ext = extractFileExtension(name);
  if (ext) {
    return ext.toUpperCase();
  }
  if (mimeType) {
    const normalizedMime = mimeType.split(';')[0].trim().toLowerCase();
    if (MIME_TYPE_LABEL_MAP[normalizedMime]) {
      return MIME_TYPE_LABEL_MAP[normalizedMime];
    }
  }
  return '文件';
}

export function formatBytes(bytesStr: string | number): string {
  const bytes = Number(bytesStr);
  if (!bytes || isNaN(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}
