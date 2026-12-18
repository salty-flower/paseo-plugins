/**
 * Decides which presses count as answering a section. Only a press that sent
 * the agent a message does: OpenUrl, Copy, Set and Queue buttons send nothing,
 * so they must not mark the section answered. genui reports the press before
 * it runs the button's actions and calls `send` only for a message, so the
 * press label waits here until a send for it succeeds.
 */
export function trackAnswers(record: (label: string) => void, fallback = "Reply") {
  let pending: string | null = null;
  return {
    /** A button in the section was pressed; it may or may not send. */
    pressed(label: string): void {
      pending = label;
    },
    /** A message from the section reached the agent. */
    delivered(label?: string): void {
      record(label ?? pending ?? fallback);
      pending = null;
    },
  };
}
