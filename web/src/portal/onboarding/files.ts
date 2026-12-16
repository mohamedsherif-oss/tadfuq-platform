/** Reads a chosen file as base64 (without the data: prefix) for the JSON upload endpoints. */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error ?? new Error('read failed'));
    r.readAsDataURL(file);
  });
}

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

export function contentTypeOf(file: File): 'application/pdf' | 'image/jpeg' | 'image/png' | 'text/csv' | undefined {
  const n = file.name.toLowerCase();
  if (file.type === 'application/pdf' || n.endsWith('.pdf')) return 'application/pdf';
  if (file.type === 'image/jpeg' || n.endsWith('.jpg') || n.endsWith('.jpeg')) return 'image/jpeg';
  if (file.type === 'image/png' || n.endsWith('.png')) return 'image/png';
  if (file.type === 'text/csv' || n.endsWith('.csv')) return 'text/csv';
  return undefined;
}
