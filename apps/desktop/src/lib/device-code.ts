import { on } from '../api';
import { ask } from '../store';
import { copyText } from './clipboard';

interface DeviceCodeNotice {
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresInSec: number;
  opened: boolean;
}

/**
 * An OAuth 2.0 device code grant waits for a person: the code and where to enter it are shown here. The request (or
 * Get token) goes on by itself once the code is approved; closing the box does not stop it.
 */
export function watchDeviceCodes(): () => void {
  return on<DeviceCodeNotice>('auth.deviceCode', (n) => {
    const minutes = Math.max(1, Math.round(n.expiresInSec / 60));
    void ask({
      title: 'Approve the sign-in in your browser',
      message: `${n.opened ? 'Your browser opened' : 'Open'} ${n.verificationUri} and enter this code:\n\n${n.userCode}\n\nThe request goes on by itself when the code is approved (within ${minutes} min). You can close this box.`,
      tone: 'question',
      buttons: [
        { id: 'close', label: 'Close' },
        { id: 'copy', label: 'Copy the code', variant: 'primary' },
      ],
      cancelId: 'close',
    }).then((id) => (id === 'copy' ? copyText(n.userCode, 'Code') : undefined));
  });
}
