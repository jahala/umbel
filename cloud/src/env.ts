import type { Box } from './box.ts';

export interface Env {
  // One Durable Object, and one container, per box name.
  BOX: DurableObjectNamespace<Box>;
  // The shared secret every route checks.
  PAIRING_TOKEN: string;
  // Each box's latest backups.
  BACKUPS: R2Bucket;
  // Every other Worker secret is a credential the outbound handler may swap in,
  // by the names the swap table lists (src/core/cloud-secrets.ts). They are
  // read by name, so they are not declared here.
}
