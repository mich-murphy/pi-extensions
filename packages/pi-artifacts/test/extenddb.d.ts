declare module "@extenddb/dev" {
  export function start(options: { readonly memory: boolean }): Promise<{
    readonly endpoint: string;
    readonly region: string;
    readonly credentials: { readonly accessKeyId: string; readonly secretAccessKey: string };
    readonly stop: () => Promise<void>;
  }>;
}
