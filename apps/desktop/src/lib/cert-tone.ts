/** How a certificate's days left look, everywhere: red under 14 days, amber under 30 (a monitor's alert starts at 14 too). */
export function certTone(daysLeft: number | undefined): 'ok' | 'warn' | 'bad' | undefined {
  return daysLeft === undefined ? undefined : daysLeft < 14 ? 'bad' : daysLeft < 30 ? 'warn' : 'ok';
}
