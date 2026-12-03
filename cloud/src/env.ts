import type { Box } from './box.ts';

export interface Env {
  // One Durable Object, and one container, per box name.
  BOX: DurableObjectNamespace<Box>;
  // The shared secret every route checks.
  PAIRING_TOKEN: string;
  // The model key the outbound handler swaps in for the box's placeholder.
  DEEPSEEK_API_KEY?: string;
  // Each box's latest backups.
  BACKUPS: R2Bucket;
  // Spike only: the claude binary umbel starts in the box, for a run with the
  // fake claude the image carries. Unset, umbel starts the real one.
  UMBEL_CLAUDE_BIN?: string;
}
