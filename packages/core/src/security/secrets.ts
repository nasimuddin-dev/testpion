/** SEC-1, the one secret detector: in @testpion/shared (secrets.ts), because the window asks it too (Hide secrets). */
export {
  SECRET_VALUE_PATTERNS,
  mayHoldSecretShape,
  confidenceAtLeast,
  isSecretReference,
  findSecretValues,
  valueConfidence,
  replaceSecretValues,
  isNonSecretKey,
  secretKeyFields,
  matchSecretKey,
  isSecretKey,
  classifySecret,
  type SecretConfidence,
  type SecretKeyFields,
} from '@testpion/shared';
