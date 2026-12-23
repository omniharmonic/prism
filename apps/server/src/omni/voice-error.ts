/** Shared by the voice registry and provider adapters (kept separate to avoid an import cycle). */
export class VoiceError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}
/** ID3-tagged or frame-synced MPEG audio. */
export function looksLikeMp3(audio: Uint8Array): boolean {
  return (audio[0] === 0x49 && audio[1] === 0x44 && audio[2] === 0x33) || (audio[0] === 0xff && (audio[1]! & 0xe0) === 0xe0);
}
