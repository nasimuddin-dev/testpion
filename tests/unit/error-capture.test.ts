import { describe, expect, it, vi } from 'vitest';
import { isEditorCancel } from '../../apps/desktop/src/lib/error-capture.js';

vi.mock('../../apps/desktop/src/api.js', () => ({ call: vi.fn() }));

const named = (name: string, message: string) => Object.assign(new Error(message), { name });

describe('isEditorCancel', () => {
  it("is only the code editor's own cancellation", () => {
    expect(isEditorCancel(named('Canceled', 'Canceled'))).toBe(true);
    expect(isEditorCancel(new Error('Canceled'))).toBe(false);
    expect(isEditorCancel(named('Canceled', 'The run was cancelled'))).toBe(false);
    expect(isEditorCancel({ name: 'Canceled', message: 'Canceled' })).toBe(false);
    expect(isEditorCancel(undefined)).toBe(false);
  });
});
