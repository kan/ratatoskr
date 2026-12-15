// cloudflare.config.ts から型付きで呼ぶための宣言（実装は prod-vars.mjs）
export function prodVars(options: { fromFile: boolean }): (name: string) => string | undefined;
