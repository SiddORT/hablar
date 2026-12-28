export function formatSeconds(total: number) {
  const seconds = Math.max(0, Math.floor(total));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours) return `${hours} h ${minutes} min`;
  return minutes ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}

export const STATUS_LABELS = {
  none: 'Nothing assigned', not_started: 'Not started', in_progress: 'In progress', completed: 'Completed',
} as const;

export const TEST_STATUS_LABELS = {
  not_started: 'Not started', submitted: 'Submitted', passed: 'Passed', failed: 'Failed',
} as const;

export function kindLabel(item: { kind: string; provider?: string | null; fileType?: string | null }) {
  if (item.kind === 'document') {
    const type = item.fileType ?? '';
    return type === 'pdf' ? 'PDF document' : type.startsWith('doc') ? 'Word document' : type.startsWith('ppt') ? 'PowerPoint' : 'Document';
  }
  return item.provider === 'youtube' ? 'YouTube video' : item.provider === 'vimeo' ? 'Vimeo video' : 'Video link';
}

export function saveFile(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
