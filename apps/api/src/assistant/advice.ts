/** Whether the asker asked Sync to choose for them. A short list of forms, judged by code and never by the model. */

/** Words that may stand between, as in "should we really" or "is it, do you think, worth it". */
const GAP = String.raw`(?:[\s,]+(?:\p{L}+[\s,]+){0,3}?)`;
const WE = "(?:we|i|you guys)";
const FORMS = [
  String.raw`\b(?:should|shall|ought)${GAP}${WE}\b`,
  String.raw`\b(?:can|could|may|would)${GAP}${WE}${GAP}(?:safely|risk)\b`,
  String.raw`\b(?:is|are|would)${GAP}(?:it|this|that|they)${GAP}(?:be${GAP})?(?:safe|wise|risky|smart|sensible|a good (?:idea|time|move|bet|plan))\b`,
  String.raw`\bis${GAP}(?:it|now)${GAP}(?:time to|the right time)\b`,
  String.raw`\bworth (?:it\b|the (?:risk|wait)\b|\p{L}+ing\b)`,
  String.raw`\bwhat (?:would|do) you (?:do|recommend|suggest|advise|think (?:we|i) should)\b`,
  String.raw`\b(?:which|what)(?:\s+\p{L}+){0,3}? is (?:better|best|safer|safest)\b`,
  // A coin or a pool named by the asker: "is USDC safe", "is XLM a good investment". Their own passkey or account is a question about the app.
  String.raw`\b(?:is|are)\s+(?!(?:my|our|the|a)\s+(?:passkeys?|accounts?|wallets?|phones?|keys?|emails?|chats?|app)\b)(?:[\p{L}\p{N}]+\s+){1,4}?(?:still\s+|really\s+)?(?:safe|risky|a (?:good|bad|safe|smart) (?:investment|buy|bet|idea|time|choice|coin|pool))\b`,
  String.raw`\b(?:best|safest|better|right) (?:coins?|tokens?|pools?|options?|choice|investments?|strateg(?:y|ies)|time to (?:buy|sell|lend))\b`,
  String.raw`\b(?:buy|sell) (?:the dip|now|today|everything|it all)\b`,
  // What a price will do. Nobody knows, so what follows from it is the asker's choice.
  String.raw`\b(?:will|would|gonna|going to|does|can)\s+(?:[\p{L}\p{N}]+\s+){0,3}?(?:go(?:es)? (?:up|down|higher|lower)|rise|crash|recover|double|triple|moon|pump|dump|lose its peg|depeg)\b`,
].map((form) => new RegExp(form, "iu"));

export const asksAdvice = (question: string): boolean => {
  const plain = question.normalize("NFKC").replace(/[’‘]/g, "'").replace(/\s+/g, " ");
  return FORMS.some((form) => form.test(plain));
};
