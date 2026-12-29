// A rough count of tokens, for where no provider counts them: English takes about four characters per token, Chinese,
// Japanese and Korean a little less than one token per character.
const WIDE = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

export function estimateTokens(text: string): number {
  const wide = text.match(WIDE)?.length ?? 0;
  return Math.ceil(wide * 0.8 + (text.length - wide) / 4);
}
