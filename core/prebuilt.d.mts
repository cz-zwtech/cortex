export declare const STAMP: string
export type Stamp = { repo: string; dir: string; builtAt: string; inputs: Record<string, string>; outputs: Record<string, string> }
export type Freshness = { fresh: true; root: string } | { fresh: false; why: string }
export declare const distDir: (repo: string) => string
export declare const hookModulesDir: (env?: NodeJS.ProcessEnv) => string
export declare const fileSig: (file: string) => string
export declare const readStamp: (repo: string) => Stamp | undefined
export declare const freshness: (repo: string, modulesDir: string) => Freshness
export declare const usePrebuilt: (repo: string, root: string) => void
export declare const noteFallback: (why: string) => void
export declare const runnableFile: (file: string) => string
export declare const runner: () => string | undefined
