export function localUsageDay(timestamp: number): string {
  const d = new Date(timestamp);
  return [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-');
}
